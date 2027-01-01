import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { binaryOverrideVar, createAgentAdapters, listAgentManifests } from "@ramulus/agents";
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

// The probes recognize secondary login methods too. Keep these independent of
// the manifest so an omitted key can't silently disappear from the test.
const secondaryLogins: Record<string, string[]> = {
  pi: ["ANTHROPIC_OAUTH_TOKEN", "HF_TOKEN", "GOOGLE_API_KEY", "GH_TOKEN", "AWS_SESSION_TOKEN", "ZAI_CODING_CN_API_KEY"],
  cline: ["GEMINI_API_KEY", "TOGETHER_API_KEY", "OLLAMA_HOST", "AWS_ACCESS_KEY_ID"],
  goose: ["GEMINI_API_KEY", "AWS_PROFILE", "AWS_SECRET_ACCESS_KEY", "GOOSE_PROVIDER"],
  grok: ["GROK_AUTH_PROVIDER_COMMAND", "GROK_OIDC_ISSUER"],
  omp: ["GEMINI_API_KEY", "DASHSCOPE_API_KEY", "ZHIPU_API_KEY", "XAI_API_KEY"],
  codebuddy: ["CODEBUDDY_AUTH_TOKEN"],
  hermes: [
    "GOOGLE_API_KEY",
    "MISTRAL_API_KEY",
    "MOONSHOT_API_KEY",
    "DASHSCOPE_API_KEY",
    "AWS_PROFILE",
    "OLLAMA_HOST",
    "HERMES_TUI_GATEWAY_URL",
    "HERMES_PROFILE",
  ],
  opencode: ["AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN"],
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
    for (const key of secondaryLogins[executor] ?? []) inherited[key] = "wrong-shell-key";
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

  it("keeps Hermes dependencies available without linking the login or deleting the installation", async () => {
    const root = join(home, "Hermes 安装");
    const selected = join(root, "profiles", "work");
    const install = join(root, "installs", "1234567890abcdef");
    mkdirSync(selected, { recursive: true });
    mkdirSync(install, { recursive: true });
    writeFileSync(join(install, "facts.json"), "{}");
    for (const dir of [root, selected]) {
      writeFileSync(join(dir, ".env"), "NOUS_API_KEY=fixture");
      writeFileSync(join(dir, "state.db"), "private");
    }
    const service = new ProfileService(home, repo, new Executors(adapters, repo), { ...env, HERMES_HOME: selected });
    const managed = await service.create({ executor: "hermes", mode: "managed", name: "New", cloneBaseConfig: false });
    expect(managed.clonedFromDefault).toBe(false);
    expect(readdirSync(managed.directory)).toEqual(["installs"]);
    // Simulate a profile created before the native CLI was installed.
    rmSync(join(managed.directory, "installs"), { recursive: true });
    await service.prepareHermesLogin(managed);
    expect(readFileSync(join(managed.directory, "installs", "1234567890abcdef", "facts.json"), "utf8")).toBe("{}");
    expect(await service.remove(managed.id)).toBe(true);
    expect(readFileSync(join(install, "facts.json"), "utf8")).toBe("{}");
    expect(readFileSync(join(selected, ".env"), "utf8")).toBe("NOUS_API_KEY=fixture");
    const external = join(root, "external");
    mkdirSync(external);
    const existing = await service.create({
      executor: "hermes",
      mode: "external",
      name: "Existing",
      directory: external,
    });
    await service.prepareHermesLogin(existing);
    expect(readdirSync(external)).toEqual([]);
  });

  it("does not follow a redirected Hermes dependency store into another login", async () => {
    const root = join(home, "Hermes link");
    const other = join(root, "other");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, ".env"), "NOUS_API_KEY=fixture");
    symlinkSync(other, join(root, "installs"), process.platform === "win32" ? "junction" : "dir");
    const service = new ProfileService(home, repo, new Executors(adapters, repo), { ...env, HERMES_HOME: root });
    const managed = await service.create({ executor: "hermes", mode: "managed", name: "Blank", cloneBaseConfig: true });
    expect(readdirSync(managed.directory)).toEqual([]);
  });

  it("does not verify an empty CodeBuddy account using the shell's token", async () => {
    const shell = { ...env, [binaryOverrideVar("codebuddy")]: process.execPath, CODEBUDDY_AUTH_TOKEN: "fixture" };
    const clients = createAgentAdapters({ env: shell });
    const service = new ProfileService(home, repo, new Executors(clients, repo), shell, vault);
    const auth = clients.find((client) => client.id === "codebuddy")!.auth!;
    const fresh = await service.create({
      executor: "codebuddy",
      mode: "managed",
      name: "Empty",
      cloneBaseConfig: false,
    });
    expect(await service.probe(fresh.id)).toEqual({ state: "unauthenticated", account: null });
    expect(service.get(fresh.id)?.lastAccountSummary).toBeFalsy();
    const own = await service.create({
      executor: "codebuddy",
      mode: "managed",
      name: "Own",
      cloneBaseConfig: false,
      envOverrides: {
        [process.platform === "win32" ? "CodeBuddy_Auth_Token" : "CODEBUDDY_AUTH_TOKEN"]: "fixture-override",
      },
    });
    expect(profileLaunchConfig(own).env.CODEBUDDY_AUTH_TOKEN).toBe("fixture-override");
    const result = await auth.probeProfile!({ ...shell, ...profileLaunchConfig(own).env }, []);
    expect(result.account?.id).toBe("codebuddy-auth-token");
    // A usable shell token is not proof of a stable profile identity.
    expect(await service.probe(own.id)).toEqual({ state: "unknown", account: null });
    expect(shell.CODEBUDDY_AUTH_TOKEN).toBe("fixture");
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

  it("never edits the shared model file or follows links while copying account preferences", async () => {
    const src = join(home, ".pi", "agent");
    const outside = join(home, "shared-settings");
    mkdirSync(src, { recursive: true });
    mkdirSync(outside);
    const original = JSON.stringify({ providers: { test: { apiKey: "fixture-secret" } } });
    writeFileSync(join(outside, "source.json"), original);
    if (process.platform === "win32") linkSync(join(outside, "source.json"), join(src, "models.json"));
    else symlinkSync(join(outside, "source.json"), join(src, "models.json"));
    symlinkSync(outside, join(src, "skills"), process.platform === "win32" ? "junction" : "dir");
    writeFileSync(join(src, "AGENTS.md"), "ok");
    const copy = await profiles.create({ executor: "pi", mode: "managed", name: "Links", cloneBaseConfig: true });
    expect(readFileSync(join(outside, "source.json"), "utf8")).toBe(original);
    expect(existsSync(join(copy.directory, "models.json"))).toBe(false);
    expect(existsSync(join(copy.directory, "skills"))).toBe(false);
    expect(readFileSync(join(copy.directory, "AGENTS.md"), "utf8")).toBe("ok");
  });

  it("skips linked parent directories, nested credentials and unreadable settings without losing other files", async () => {
    const base = join(home, ".cline");
    const outside = join(home, "elsewhere");
    mkdirSync(join(outside, "settings"), { recursive: true });
    writeFileSync(join(outside, "settings", "ui.json"), '{"shared":true}');
    mkdirSync(join(base, "rules", "demo"), { recursive: true });
    symlinkSync(outside, join(base, "data"), process.platform === "win32" ? "junction" : "dir");
    const rule = join(base, "rules", "demo");
    for (const item of ["auth.json", ".env.local", "data.sqlite-wal", "lock.db", "bad.json"]) {
      writeFileSync(join(rule, item), '{"apiKey":"fixture"');
    }
    writeFileSync(join(rule, "oversized.md"), Buffer.alloc(1024 * 1024 + 1));
    writeFileSync(join(rule, "README.md"), "Guide");
    const profile = await profiles.create({
      executor: "cline",
      mode: "managed",
      name: "Linked",
      cloneBaseConfig: true,
    });
    expect(existsSync(join(profile.directory, "data", "settings", "ui.json"))).toBe(false);
    expect(readdirSync(join(profile.directory, "rules", "demo"))).toEqual(["README.md"]);
  });

  it.each([
    [
      "opencode",
      ".config/opencode",
      "config/opencode",
      "opencode.jsonc",
      '{"model":"demo","provider":{"demo":{"options":{"apiKey":"old-login", "headers":{"Authorization":"old-login"},}}}}',
    ],
    ["codebuddy", ".codebuddy", "", "models.json", '[{"id":"demo","apiKey":"old-login"}]'],
    ["omp", ".omp/agent", "", "models.yml", "providers: {demo: {api_key: old-login, model: demo}}"],
    [
      "hermes",
      process.platform === "win32" ? "AppData/Local/hermes" : ".hermes",
      "",
      "config.yaml",
      "model: demo\nOPENAI_API_KEY: old-login\n",
    ],
    ["kimi", ".kimi-code", "", "config.toml", 'model = "demo"\n[providers.example]\napi_key = "old-login"'],
    [
      "gemini",
      ".gemini",
      ".gemini",
      "settings.json",
      '{"theme":"demo","security":{"auth":{"selectedType":"old-login"}}}',
    ],
  ] as const)("copies %s preferences without the previous login", async (executor, native, dest, file, raw) => {
    const source = join(home, native);
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, file), raw);
    if (executor === "hermes") {
      for (const name of ["USER.md", "MEMORY.md"]) writeFileSync(join(source, name), "Personal");
    }
    const profile = await profiles.create({ executor, mode: "managed", name: "Second", cloneBaseConfig: true });
    expect(profile.clonedFromDefault).toBe(true);
    expect(readFileSync(join(source, file), "utf8")).toBe(raw);
    const copy = readFileSync(join(profile.directory, dest, file), "utf8");
    expect(copy).toContain("demo");
    expect(copy).not.toContain("old-login");
    if (executor === "hermes") {
      for (const name of ["USER.md", "MEMORY.md"]) expect(existsSync(join(profile.directory, name))).toBe(false);
    }
  });
});
