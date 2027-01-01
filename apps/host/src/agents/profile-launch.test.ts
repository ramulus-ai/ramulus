import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAgentAdapters, listAgentManifests } from "@ramulus/agents";
import { afterAll, describe, expect, it } from "vitest";
import { AuthResolver } from "../application/agents/auth-resolver.ts";
import { Executors } from "../application/agents/executors.ts";
import { SecretVault } from "../security/vault.ts";
import { openDb } from "../storage/db.ts";
import { Repo } from "../storage/repo.ts";
import { ProfileService, profileLaunchConfig } from "./profiles.ts";

// Independent expectations for the CLI's store selector, including overrides that
// take precedence over HOME. Adding an adapter requires choosing its contract.
const stores: Record<string, string> = {
  codex: "CODEX_HOME",
  claude: "CLAUDE_CONFIG_DIR",
  gemini: "GEMINI_CLI_HOME",
  opencode: "OPENCODE_CONFIG_DIR",
  pi: "PI_CODING_AGENT_DIR",
  copilot: "COPILOT_HOME",
  cline: "CLINE_DIR",
  grok: "GROK_HOME",
  qoder: "--config-dir",
  goose: "XDG_CONFIG_HOME",
  omp: "OMP_AGENT_DIR",
  "deepseek-harness": "DSH_HOME",
  devin: "XDG_CONFIG_HOME",
  agy: "--gemini-dir",
  kiro: "KIRO_HOME",
  kimi: "KIMI_CODE_HOME",
  codebuddy: "CODEBUDDY_CONFIG_DIR",
  kilo: "KILO_CONFIG_DIR",
  "factory-droid": "HOME",
  "minimax-code": "MINIMAX_DATA_DIR",
  hermes: "HERMES_HOME",
};

describe("account launch on the Host OS", () => {
  const home = mkdtempSync(join(tmpdir(), "ramulus 登录 "));
  const env = { HOME: home, USERPROFILE: home, PATH: "", RAMULUS_VAULT_FILE_ONLY: "1" };
  const db = openDb(join(home, "host.db"));
  const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));
  const adapters = createAgentAdapters({ env });
  const vault = new SecretVault(home, "local", repo, env);
  const profiles = new ProfileService(home, repo, new Executors(adapters, repo), env, vault);
  const resolver = new AuthResolver(repo, vault);
  const manifests = listAgentManifests();
  afterAll(() => {
    vault.close();
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("covers every registered adapter and its manifest", () => {
    const ids = Object.keys(stores).sort();
    expect(adapters.map((adapter) => adapter.id).sort()).toEqual(ids);
    expect(manifests.map((entry) => entry.id).sort()).toEqual(ids);
  });

  it.each(manifests)("launches $id with the selected store, never the shell's API key", async (entry) => {
    const executor = entry.id;
    const selector = stores[executor]!;
    const profile = await profiles.create({ executor, mode: "managed", name: "Work", cloneBaseConfig: false });
    const target = {
      workspaceId: "",
      executor,
      authBindingOverride: { kind: "isolated_profile" as const, profileId: profile.id },
    };
    expect(() => resolver.resolveForTarget(target, null)).toThrow(/sign in/i);
    // Supply a verified fixture identity. This exercises real launch resolution,
    // without signing in to a provider or inheriting the runner's credentials.
    repo.write(() =>
      repo.saveAgentProfile({
        ...profile,
        lastAccountSummary: {
          id: "work",
          provider: executor,
          source: "isolated_profile",
          status: "active",
          authKind: "subscription_oauth",
          stableIdentity: true,
          isActive: true,
          email: null,
          displayName: null,
          orgOrWorkspace: null,
          plan: null,
          endpoint: null,
          expiresAt: null,
          rateLimits: null,
        },
      }),
    );
    const launch = resolver.resolveForTarget(target, null);
    expect(launch.resolvedProfileId).toBe(profile.id);
    const inherited: Record<string, string> = {};
    for (const key of entry.nativeEnv.apiKeyEnvVars) inherited[key] = "wrong-shell-key";
    if (!selector.startsWith("--")) inherited[selector] = home;
    const observed = JSON.parse(
      execFileSync(
        process.execPath,
        [
          "-e",
          `
      const [selector, ...args] = process.argv.slice(1);
      const selected = selector.startsWith("--") ? args[args.indexOf(selector) + 1] : process.env[selector];
      const leaked = Object.values(process.env).includes("wrong-shell-key");
      process.stdout.write(JSON.stringify({ selected, leaked }));
    `,
          "--",
          selector,
          ...launch.extraArgs,
        ],
        {
          env: { SystemRoot: process.env.SystemRoot, ...env, ...inherited, ...launch.env },
          encoding: "utf8",
          timeout: 5000,
        },
      ),
    );
    const subdir: Record<string, string[]> = {
      opencode: ["config", "opencode"],
      copilot: ["config", "copilot"],
      kilo: ["config", "kilo"],
      goose: ["config"],
      devin: ["config"],
    };
    expect(observed).toEqual({ selected: join(profile.directory, ...(subdir[executor] ?? [])), leaked: false });
    if (entry.profile.usesXdg) expect(launch.env.XDG_DATA_HOME).toBe(join(profile.directory, "data"));
    if (executor === "kiro") expect(launch.env.KIRO_DATA_DIR).toBe(join(profile.directory, "data"));
    if (executor === "agy") expect(launch.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE).toBe("true");
    if (executor === "omp") expect(launch.env.PI_CODING_AGENT_DIR).toBe(profile.directory);
    if (executor === "claude") expect(launch.env.CLAUDE_CODE_OAUTH_TOKEN).toBe("");
    if (executor === "gemini") expect(launch.env.GOOGLE_GENAI_USE_VERTEXAI).toBe("");
    expect(resolver.resolveForTarget({ workspaceId: "", executor }, null).env).toEqual({});
  });

  it("keeps account-specific overrides without modifying the shared login", async () => {
    const profile = await profiles.create({
      executor: "kimi",
      mode: "managed",
      name: "Custom",
      cloneBaseConfig: false,
      envOverrides: { KIMI_API_KEY: "fixture-key", HTTPS_PROXY: "http://proxy.test" },
    });
    expect(profileLaunchConfig(profile).env).toMatchObject({
      KIMI_API_KEY: "fixture-key",
      MOONSHOT_API_KEY: "",
      HTTPS_PROXY: "http://proxy.test",
    });
  });

  it("keeps credentials and runtime locks out of newly created accounts", async () => {
    for (const executor of ["codex", "claude"] as const) {
      const source = join(home, `.${executor}`);
      mkdirSync(source);
      const config = executor === "codex" ? "config.toml" : "settings.json";
      const original =
        executor === "codex"
          ? 'model = "fixture"'
          : `\uFEFF${JSON.stringify({ theme: "dark", env: { ANTHROPIC_AUTH_TOKEN: "old" }, apiKeyHelper: "old" })}`;
      writeFileSync(join(source, config), original);
      const privateFiles = [
        "auth.json",
        ".credentials.json",
        ".sqlite-maintenance.lock",
        "state.sqlite-wal",
        "state.sqlite-shm",
      ];
      for (const file of privateFiles) writeFileSync(join(source, file), "native-only");
      const profile = await profiles.create({ executor, mode: "managed", name: "New", cloneBaseConfig: true });
      expect(profile.clonedFromDefault).toBe(true);
      for (const file of privateFiles) {
        expect(() => readFileSync(join(profile.directory, file))).toThrow(/ENOENT/);
        expect(readFileSync(join(source, file), "utf8")).toBe("native-only");
      }
      const copy = readFileSync(join(profile.directory, config), "utf8");
      if (executor === "claude") expect(JSON.parse(copy)).toEqual({ theme: "dark" });
      else expect(copy).toBe(original);
      expect(readFileSync(join(source, config), "utf8")).toBe(original);
    }
  });
});
