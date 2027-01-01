import { spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { createAgentAdapters } from "@ramulus/agents";
import { createHostClient } from "@ramulus/client";
import { AccountVaultRoutes, type ProfileProbeResult } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProfileDiscoveryService } from "./agents/profile-discovery.ts";
import { ProfileImportService } from "./agents/profile-import.ts";
import { PROFILE_OAUTH_VAULT_NAMESPACE, ProfileService, profileLaunchConfig } from "./agents/profiles.ts";
import { Executors } from "./application/agents/executors.ts";
import { createHost } from "./host.ts";
import { SecretVault } from "./security/vault.ts";
import { createApp } from "./server.ts";
import { openDb } from "./storage/db.ts";
import { Repo } from "./storage/repo.ts";
import { type ControlledAdapter, createControlledAdapter } from "./testing/controlled-adapter.ts";

const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

function makeFakeJwt(claims: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${header}.${body}.sig`;
}

function makeAdapterWithProbe(
  id: "codex" | "claude" | "agy",
  probeFn: (env: NodeJS.ProcessEnv, extraArgs?: string[]) => Promise<ProfileProbeResult>,
): ControlledAdapter {
  const base = createControlledAdapter(id);
  return {
    ...base,
    auth: {
      canVerifyProfileIdentity: true,
      probeProfile: (env, extraArgs) => probeFn(env, extraArgs),
    },
  };
}

async function startMultiAccountFixture(
  opts: {
    home?: string;
    probes?: Partial<
      Record<"codex" | "claude" | "agy", (env: NodeJS.ProcessEnv, extraArgs?: string[]) => Promise<ProfileProbeResult>>
    >;
  } = {},
) {
  const home = opts.home ?? mkdtempSync(join(tmpdir(), "ramulus-multi-acct-"));
  if (!opts.home) cleanup.push(() => rm(home, { recursive: true, force: true, maxRetries: 5 }));
  const env: NodeJS.ProcessEnv = {
    PATH: "",
    HOME: home,
    RAMULUS_VAULT_FILE_ONLY: "1",
  };
  const makeDefaultProbe =
    (exec: "codex" | "claude" | "agy") =>
    async (pEnv: NodeJS.ProcessEnv): Promise<ProfileProbeResult> => ({
      state: "authenticated",
      account: {
        id: `${exec}-verified`,
        provider: exec === "codex" ? "openai" : exec === "claude" ? "anthropic" : "google",
        source: "isolated_profile",
        authKind: "subscription_oauth",
        status: "active",
        email: pEnv.CLAUDE_CODE_OAUTH_TOKEN ? "setup@example.com" : `${exec}@example.com`,
        displayName: `${exec} verified`,
        orgOrWorkspace: null,
        plan: "Pro",
        endpoint: null,
        expiresAt: null,
        rateLimits: null,
        stableIdentity: true,
        isActive: true,
      },
    });

  const adapters = (["codex", "claude", "agy"] as const).map((id) =>
    makeAdapterWithProbe(id, opts.probes?.[id] ?? makeDefaultProbe(id)),
  );

  const host = createHost(
    {
      home,
      dataDir: join(home, "host"),
      personalDir: join(home, "personal"),
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Multi-Account Fixture",
    },
    {
      adapters,
      probeOnStart: false,
      env,
    },
  );
  cleanup.push(() => host.close());
  await host.executors.refresh();

  const app = createApp(host);
  const server = createServer(getRequestListener(app.fetch, { overrideGlobalObjects: false }));
  server.listen(0, "127.0.0.1");
  cleanup.push(() => {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    return closed;
  });
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
  const origin = `http://127.0.0.1:${addr.port}`;
  const client = createHostClient({ baseUrl: origin, token: host.token });
  return { home, host, origin, client, env, adapters };
}

describe("Local account discovery and credential import", () => {
  it("handles UTF-8 BOMs and folder aliases without enrolling a shared credential twice", async () => {
    const { home, host, env } = await startMultiAccountFixture();
    const work = join(home, ".codex-研发 team");
    const other = join(home, ".claude_personal");
    mkdirSync(work);
    mkdirSync(other);
    const codex = `\uFEFF${JSON.stringify({ tokens: { refresh_token: "fixture-aa" }, email: "work@example.test" })}`;
    writeFileSync(join(work, "auth.json"), codex);
    symlinkSync(work, join(home, ".codex-alias"), process.platform === "win32" ? "junction" : "dir");
    writeFileSync(join(other, ".credentials.json"), JSON.stringify({ claudeAiOauth: { refreshToken: "fixture-bb" } }));
    writeFileSync(
      join(other, ".claude.json"),
      `\uFEFF${JSON.stringify({ oauthAccount: { emailAddress: "personal@example.test" } })}`,
    );
    for (const [base, file] of [
      [".codex", "auth.json"],
      [".claude", ".credentials.json"],
    ] as const) {
      const shared = join(home, base);
      const alias = join(home, `${base}-linked`);
      mkdirSync(shared);
      mkdirSync(alias);
      const raw = base === ".codex" ? codex : readFileSync(join(other, file), "utf8");
      writeFileSync(join(shared, file), raw);
      linkSync(join(shared, file), join(alias, file));
    }
    const discovery = new ProfileDiscoveryService({ repo: host.repo, baseEnv: env });
    const { candidates } = await discovery.discover();
    expect(candidates.map((item) => item.email).sort()).toEqual(["personal@example.test", "work@example.test"]);
    expect(await host.profileImport.addLocalAccounts(new AbortController().signal)).toBe(2);
    expect(await host.profileImport.addLocalAccounts(new AbortController().signal)).toBe(0);
    expect(host.repo.executorBindings()).toEqual([]);
    expect(readFileSync(join(work, "auth.json"), "utf8")).toBe(codex);
  });

  it("recognizes separate CLI folders with the same email without inferring a new backup", async () => {
    const email = "codex@example.com";
    const { host, home } = await startMultiAccountFixture({
      probes: {
        codex: async (env) => {
          const org = env.CODEX_HOME?.endsWith("_personal") ? "Personal" : "Studio";
          return {
            state: "authenticated",
            account: {
              id: "codex",
              provider: "openai",
              source: "isolated_profile",
              authKind: "subscription_oauth",
              status: "active",
              email,
              displayName: email,
              orgOrWorkspace: org,
              workspaceAccountId: org,
              plan: "Pro",
              endpoint: null,
              expiresAt: null,
              rateLimits: null,
              stableIdentity: true,
              isActive: true,
            },
          };
        },
      },
    });
    const { signal } = new AbortController();
    const add = (name: string) => {
      const dir = join(home, name);
      mkdirSync(dir);
      writeFileSync(
        join(dir, "auth.json"),
        JSON.stringify({
          email,
          tokens: { refresh_token: `synthetic_${name}`, account_id: name },
        }),
      );
    };
    add(".codex-studio");
    expect(await host.profileImport.addLocalAccounts(signal)).toBe(1);
    add(".codex_personal");
    const folder = join(home, ".claude_personal");
    mkdirSync(folder);
    writeFileSync(
      join(folder, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "synthetic_at",
          refreshToken: "synthetic_claude_refresh",
          expiresAt: Date.now() + 3600_000,
        },
      }),
    );
    expect(await host.profileImport.addLocalAccounts(signal)).toBe(2);
    expect(await host.profileImport.addLocalAccounts(signal)).toBe(0);
    expect(
      host.repo
        .agentProfiles("codex")
        .map((p) => p.lastAccountSummary?.orgOrWorkspace)
        .sort(),
    ).toEqual(["Personal", "Studio"]);
    expect(host.repo.agentProfiles("claude")).toHaveLength(1);
    expect(host.repo.executorBindings()).toEqual([]);
    expect(host.repo.accountPools()).toEqual([]);
  });

  it("adds accounts without a client scan, bounds a hung probe and retries only its own unchanged login", async () => {
    const { host, home, client, adapters, env } = await startMultiAccountFixture();
    const retire = vi.spyOn(host.runtime, "invalidateIdleSessionsForExecutor");
    const probe = vi.spyOn(adapters[0]!.auth!, "probeProfile").mockImplementationOnce(() => new Promise(() => {}));
    const addSource = (name: string) => {
      const dir = join(home, `.codex-${name}`);
      mkdirSync(dir);
      writeFileSync(
        join(dir, "auth.json"),
        JSON.stringify({ tokens: { refresh_token: `rt_synthetic_discovery_${name}` } }),
      );
    };
    addSource("first");
    addSource("second");
    const { signal } = new AbortController();
    const pass = host.profileImport.addLocalAccounts(signal, 100);
    await vi.waitFor(() => expect(probe).toHaveBeenCalled());
    expect(await pass).toBe(2);
    const profiles = await client.profiles!.list();
    expect(profiles).toHaveLength(2);
    expect(profiles.filter((p) => p.loginUnconfirmed)).toHaveLength(1);
    expect(probe).toHaveBeenCalledTimes(2);
    expect(probe.mock.calls[0]?.[2]?.aborted).toBe(true);
    const reopened = new ProfileImportService({
      repo: host.repo,
      profiles: host.profiles,
      vault: host.vault,
      baseEnv: env,
      discovery: new ProfileDiscoveryService({ repo: host.repo, baseEnv: env }),
    });
    expect(await reopened.addLocalAccounts(signal)).toBe(0);
    expect(probe).toHaveBeenCalledTimes(3);
    expect((await client.profiles!.list()).every((p) => !p.loginUnconfirmed)).toBe(true);
    addSource("later");
    probe.mockResolvedValueOnce({ state: "unknown", account: null });
    expect(await host.profileImport.addLocalAccounts(signal)).toBe(1);
    const pending = (await client.profiles!.list()).find((p) => p.loginUnconfirmed)!;
    host.profiles.update(pending.id, { name: "Changed" });
    expect(await host.profileImport.addLocalAccounts(signal)).toBe(0);
    expect(probe).toHaveBeenCalledTimes(4);
    probe.mockRejectedValueOnce(new Error("Agent process exited"));
    await expect(client.profiles!.probe(pending.id)).resolves.toEqual({ state: "unknown", account: null });
    expect(host.profiles.get(pending.id)?.loginUnconfirmed).toBe(true);
    await host.profiles.remove(pending.id);
    expect(await host.profileImport.addLocalAccounts(signal)).toBe(0);
    expect(await client.profiles!.list()).toHaveLength(2);
    expect(retire).not.toHaveBeenCalled();
    expect(host.repo.executorBindings()).toEqual([]);
    expect(host.repo.accountPools()).toEqual([]);
  });

  it("gives each pending login a turn even when every maintenance pass ends during its first retry", async () => {
    const { host, home, adapters } = await startMultiAccountFixture();
    for (const name of ["first", "second", "third"]) {
      const dir = join(home, `.codex-${name}`);
      mkdirSync(dir);
      writeFileSync(join(dir, "auth.json"), JSON.stringify({ tokens: { refresh_token: `synthetic_${name}` } }));
    }
    const probe = vi.spyOn(adapters[0]!.auth!, "probeProfile").mockResolvedValue({ state: "unknown", account: null });
    expect(await host.profileImport.addLocalAccounts(new AbortController().signal)).toBe(3);
    const expected = host.profiles
      .list()
      .map((p) => p.directory)
      .sort();
    probe.mockClear();
    for (let pass = 0; pass < 3; pass++) {
      const stop = new AbortController();
      probe.mockImplementationOnce(async () => {
        stop.abort();
        return { state: "unknown", account: null };
      });
      expect(await host.profileImport.addLocalAccounts(stop.signal)).toBe(0);
    }
    expect(probe.mock.calls.map(([env]) => env.CODEX_HOME).sort()).toEqual(expected);
    expect(host.repo.executorBindings()).toEqual([]);
    probe.mockRestore();
    expect(await host.profileImport.addLocalAccounts(new AbortController().signal)).toBe(0);
    expect(host.profiles.list().every((p) => !p.loginUnconfirmed)).toBe(true);
  });

  it("sends with the default login while discovery hangs and cancels without Keychain access", async () => {
    const { host, home, client, adapters, env } = await startMultiAccountFixture();
    const keychain = vi.fn(async () => true);
    const discovery = new ProfileDiscoveryService({
      repo: host.repo,
      baseEnv: env,
      probeAgyKeychainPresence: keychain,
    });
    const service = new ProfileImportService({
      repo: host.repo,
      vault: host.vault,
      profiles: host.profiles,
      discovery,
      baseEnv: env,
    });
    for (const name of ["one", "two"]) {
      const dir = join(home, `.codex-${name}`);
      mkdirSync(dir);
      writeFileSync(
        join(dir, "auth.json"),
        JSON.stringify({ tokens: { refresh_token: "rt_synthetic_test_for_abort" } }),
      );
    }
    const stop = new AbortController();
    const probe = vi.spyOn(adapters[0]!.auth!, "probeProfile").mockImplementation(() => new Promise(() => {}));
    const pass = service.addLocalAccounts(stop.signal, 60_000);
    try {
      await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(1));
      const created = await client.command("agent.create", {
        workspaceId: host.repo.workspaces()[0]!.id,
        executor: "codex",
        model: null,
        effort: null,
        permissionMode: "ask",
        parentId: null,
        text: "Continue",
        mentions: [],
      });
      expect(created.status).toBe("accepted");
      const session = await adapters[0]!.waitForSend(1);
      expect(session.options.env?.CODEX_HOME).toBeUndefined();
      expect(session.sent).toHaveLength(1);
      session.emit({ type: "turn.done", status: "completed", message: null });
      await expect.poll(() => host.repo.agent(created.result!.agentId!)?.state).toBe("idle");
      expect(probe.mock.calls[0]?.[2]?.aborted).toBe(false);
    } finally {
      stop.abort();
      await pass;
    }
    expect(host.profiles.list()).toHaveLength(1);
    expect(probe.mock.calls[0]?.[2]?.aborted).toBe(true);
    expect(keychain).not.toHaveBeenCalled();
  });

  it.each(["external_dir", "codexbar_export"] as const)(
    "adds a %s login once across clients and remembers an explicit removal",
    async (kind) => {
      const { host, home, client, env } = await startMultiAccountFixture();
      const folder = join(home, kind === "external_dir" ? ".codex-team" : ".codexbar");
      mkdirSync(folder);
      const auth = { tokens: { refresh_token: "rt_demo_discovery_refresh_token" } };
      const file = join(folder, kind === "external_dir" ? "auth.json" : "config.json");
      const contents = JSON.stringify(kind === "external_dir" ? auth : { codex: [{ label: "Team", auth }] });
      writeFileSync(file, contents);
      const api = client.profiles!;
      const scan = await api.discover();
      const candidate = scan.candidates.find((c) => c.sourceKind === kind)!;
      const input = {
        kind: "discovered" as const,
        automatic: true,
        candidateId: candidate.id,
        mode: candidate.recommendedMode,
        forceOverwrite: false,
        allowKeychainRead: false,
        cloneBaseConfig: true,
        skipProbe: false,
      };
      expect(await api.list()).toHaveLength(0);
      await expect(api.import({ ...input, allowKeychainRead: true })).rejects.toMatchObject({
        code: "profile_changed",
      });
      const retire = vi.spyOn(host.runtime, "invalidateIdleSessionsForExecutor");
      const results = await Promise.allSettled([api.import(input), api.import(input)]);
      expect(retire).not.toHaveBeenCalled();
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const profiles = await api.list();
      expect(profiles).toHaveLength(1);
      const profile = profiles[0]!;
      expect(profile).toMatchObject({ origin: "discovered", mode: candidate.recommendedMode });
      expect(profile.loginUnconfirmed).not.toBe(true);
      expect(host.repo.executorBindings()).toEqual([]);
      expect(host.repo.accountPools()).toEqual([]);
      await expect(api.import(input)).rejects.toMatchObject({ code: "profile_exists" });
      await api.remove(profile.id);
      await expect(api.import(input)).rejects.toMatchObject({ code: "profile_removed" });
      const reopened = new ProfileDiscoveryService({ repo: host.repo, baseEnv: env });
      expect((await reopened.discover()).candidates.find((c) => c.id === candidate.id)).toMatchObject({
        previouslyRemoved: true,
        alreadyManagedProfileId: null,
      });
      expect(await api.list()).toHaveLength(0);
      const restored = await api.import({ ...input, automatic: false });
      expect(restored.profile.id).not.toBe(profile.id);
      expect((await api.discover()).candidates[0]?.alreadyManagedProfileId).toBe(restored.profile.id);
      expect(readFileSync(file, "utf8")).toBe(contents);
    },
  );

  it("discovers allowlisted Codex, Claude, CodexBar, cswap, and agy accounts without leaking secrets or escaping $HOME", async () => {
    const home = mkdtempSync(join(tmpdir(), "ramulus-discover-"));
    const outside = mkdtempSync(join(tmpdir(), "ramulus-outside-"));
    cleanup.push(() => rm(home, { recursive: true, force: true, maxRetries: 5 }));
    cleanup.push(() => rm(outside, { recursive: true, force: true, maxRetries: 5 }));

    const secretCodexRt = "rt_super_secret_codex_refresh_token_123456";
    const secretClaudeRt = "claude_super_secret_refresh_token_abcdef";
    const secretAgyRt = "1//0g_super_secret_google_refresh_token_999";
    const secretCodexbarRt = "rt_super_secret_codexbar_token_777888";

    // 1. ~/.codex-work
    mkdirSync(join(home, ".codex-work"), { recursive: true });
    const idToken = makeFakeJwt({
      email: "work@openai.test",
      name: "Work User",
      "https://api.openai.com/auth": { chatgpt_plan_type: "plus", chatgpt_account_id: "acct_work_1" },
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    writeFileSync(
      join(home, ".codex-work", "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: {
          id_token: idToken,
          access_token: "at_work_short",
          refresh_token: secretCodexRt,
          account_id: "acct_work_1",
        },
        last_refresh: new Date().toISOString(),
      }),
    );

    // 2. ~/.codex-profiles/personal
    mkdirSync(join(home, ".codex-profiles", "personal"), { recursive: true });
    writeFileSync(
      join(home, ".codex-profiles", "personal", "auth.json"),
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: { refresh_token: "rt_personal_refresh_token_12345678" },
      }),
    );

    // 3. ~/.claude-team
    mkdirSync(join(home, ".claude-team"), { recursive: true });
    writeFileSync(
      join(home, ".claude-team", ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "at_claude_team",
          refreshToken: secretClaudeRt,
          expiresAt: Date.now() + 3600_000,
          subscriptionType: "claude_max",
        },
      }),
    );
    writeFileSync(
      join(home, ".claude-team", ".claude.json"),
      JSON.stringify({
        oauthAccount: {
          emailAddress: "team@anthropic.test",
          organizationName: "Team Org",
          subscriptionType: "claude_max",
        },
      }),
    );

    // 4. ~/.codexbar/config.json
    mkdirSync(join(home, ".codexbar"), { recursive: true });
    writeFileSync(
      join(home, ".codexbar", "config.json"),
      JSON.stringify({
        accounts: [
          {
            provider: "codex",
            label: "CodexBar Backup",
            auth: {
              tokens: {
                refresh_token: secretCodexbarRt,
                id_token: makeFakeJwt({ email: "backup@codexbar.test" }),
              },
            },
          },
        ],
      }),
    );

    // 5. ~/.cswap/alt.json
    mkdirSync(join(home, ".cswap"), { recursive: true });
    writeFileSync(
      join(home, ".cswap", "alt.json"),
      JSON.stringify({
        claudeAiOauth: {
          refreshToken: "claude_cswap_refresh_token_12345678",
          expiresAt: Date.now() + 7200_000,
          subscriptionType: "claude_pro",
        },
        oauthAccount: { emailAddress: "alt@cswap.test" },
      }),
    );

    // 6. ~/.gemini/antigravity-cli/antigravity-oauth-token
    mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
    writeFileSync(
      join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token"),
      JSON.stringify({
        refresh_token: secretAgyRt,
        email: "dev@google.test",
        expiry_date: Date.now() + 3600_000,
      }),
    );

    // 7. Symlink escaping $HOME MUST be ignored
    writeFileSync(
      join(outside, "auth.json"),
      JSON.stringify({ tokens: { refresh_token: "rt_escaped_outside_home_999999" } }),
    );
    symlinkSync(outside, join(home, ".codex-escape"), process.platform === "win32" ? "junction" : "dir");

    // 8. Oversized file (> 1 MiB) MUST be ignored
    mkdirSync(join(home, ".codex-huge"), { recursive: true });
    writeFileSync(join(home, ".codex-huge", "auth.json"), " ".repeat(1_100_000));

    const { client } = await startMultiAccountFixture({ home });
    const discovered = await client.profiles!.discover();
    const serialized = JSON.stringify(discovered);

    // Security invariant: zero raw tokens in discovery payload!
    expect(serialized).not.toContain(secretCodexRt);
    expect(serialized).not.toContain(secretClaudeRt);
    expect(serialized).not.toContain(secretAgyRt);
    expect(serialized).not.toContain(secretCodexbarRt);
    expect(serialized).not.toContain("rt_escaped_outside_home");

    expect(
      discovered.candidates.some(
        (c) =>
          c.executor === "codex" &&
          c.pathHint === "~/.codex-work" &&
          c.recommendedMode === "external" &&
          c.email === "work@openai.test" &&
          c.plan === "Plus",
      ),
    ).toBe(true);
    expect(
      discovered.candidates.some(
        (c) =>
          c.executor === "codex" && c.pathHint === "~/.codex-profiles/personal" && c.recommendedMode === "external",
      ),
    ).toBe(true);
    expect(
      discovered.candidates.some(
        (c) =>
          c.executor === "claude" &&
          c.pathHint === "~/.claude-team" &&
          c.email === "team@anthropic.test" &&
          c.plan === "Max",
      ),
    ).toBe(true);
    expect(
      discovered.candidates.some(
        (c) =>
          c.sourceKind === "codexbar_export" &&
          c.recommendedMode === "managed" &&
          c.warnings.includes("single_use_rt_shared"),
      ),
    ).toBe(true);
    expect(discovered.candidates.some((c) => c.sourceKind === "cswap_export" && c.email === "alt@cswap.test")).toBe(
      true,
    );
    expect(
      discovered.candidates.some(
        (c) => c.executor === "agy" && c.sourceKind === "agy_current_file" && c.email === "dev@google.test",
      ),
    ).toBe(true);
    expect(discovered.candidates.some((c) => c.pathHint.includes("escape") || c.pathHint.includes("huge"))).toBe(false);

    // Adopt ~/.codex-work in external mode (zero copy; delete must NOT touch disk)
    const workCand = discovered.candidates.find((c) => c.pathHint === "~/.codex-work")!;
    const adopted = await client.profiles!.import({
      kind: "discovered",
      candidateId: workCand.id,
      mode: "external",
      forceOverwrite: false,
      allowKeychainRead: false,
      cloneBaseConfig: true,
      skipProbe: false,
    });
    expect(adopted.profile.mode).toBe("external");
    expect(adopted.profile.origin).toBe("discovered");
    expect(adopted.probe.state).toBe("authenticated");

    // Re-running discovery now marks ~/.codex-work as alreadyManagedProfileId
    const discoveredAgain = await client.profiles!.discover();
    expect(discoveredAgain.candidates.find((c) => c.pathHint === "~/.codex-work")?.alreadyManagedProfileId).toBe(
      adopted.profile.id,
    );

    // Removing the external profile never deletes files on disk
    await client.profiles!.remove(adopted.profile.id);
    expect(existsSync(join(home, ".codex-work", "auth.json"))).toBe(true);
  });

  it("encrypts Claude sk-ant-oat… setup-token in Host SecretVault, injects CLAUDE_CODE_OAUTH_TOKEN via AuthResolver, and rejects AT-only OAuth", async () => {
    let seenProbeToken: string | undefined;
    const { host, client } = await startMultiAccountFixture({
      probes: {
        claude: async (pEnv) => {
          seenProbeToken = pEnv.CLAUDE_CODE_OAUTH_TOKEN;
          return {
            state: seenProbeToken ? "authenticated" : "unauthenticated",
            account: seenProbeToken
              ? {
                  id: "claude-setup",
                  provider: "anthropic",
                  source: "isolated_profile",
                  authKind: "subscription_oauth",
                  status: "active",
                  email: "setup-user@anthropic.test",
                  displayName: "Setup User",
                  orgOrWorkspace: null,
                  plan: "Max",
                  endpoint: null,
                  expiresAt: null,
                  rateLimits: null,
                  stableIdentity: true,
                  isActive: true,
                }
              : null,
          };
        },
      },
    });

    // 1. Reject pure short-lived AT without refreshToken
    const badPreview = await client.profiles!.previewImport({
      kind: "payload",
      executor: "claude",
      format: "auto",
      rawPayload: JSON.stringify({
        claudeAiOauth: { accessToken: "at_only_short_lived", expiresAt: Date.now() + 3600_000 },
      }),
    });
    expect(badPreview.ok).toBe(false);
    expect(badPreview.errorCode).toBe("missing_refresh_token");

    await expect(
      client.profiles!.import({
        kind: "payload",
        executor: "claude",
        format: "auto",
        rawPayload: JSON.stringify({ claudeAiOauth: { accessToken: "at_only_short_lived" } }),
        forceOverwrite: false,
        cloneBaseConfig: true,
        skipProbe: false,
      }),
    ).rejects.toMatchObject({ status: 422, code: "missing_refresh_token" });

    // 2. Accept bare sk-ant-oat... setup-token into encrypted SecretVault
    const setupToken = "sk-ant-oat01-secretSetupTokenValue1234567890abcd";
    const preview = await client.profiles!.previewImport({
      kind: "payload",
      executor: "claude",
      format: "auto",
      rawPayload: setupToken,
    });
    expect(preview.ok).toBe(true);
    expect(preview.isSetupToken).toBe(true);
    expect(preview.detectedFormat).toBe("claude_setup_token");
    expect(JSON.stringify(preview)).not.toContain(setupToken);

    const imported = await client.profiles!.import({
      kind: "payload",
      executor: "claude",
      format: "auto",
      rawPayload: setupToken,
      name: "Claude Setup Pro",
      forceOverwrite: false,
      cloneBaseConfig: true,
      skipProbe: false,
    });
    expect(imported.profile.vaultSecretBacked).toBe(true);
    expect(() => profileLaunchConfig(imported.profile)).toThrow(/unavailable/);
    const missing = vi.spyOn(host.vault, "readInternalSecret").mockReturnValueOnce(null);
    expect(() => profileLaunchConfig(imported.profile, host.vault)).toThrow(/unavailable/);
    missing.mockRestore();
    expect(imported.profile.envOverrides).toEqual({});
    expect(seenProbeToken).toBe(setupToken);

    // Verify ZERO plaintext token in SQLite snapshot or returned profile
    const snapJson = JSON.stringify(host.snapshot());
    expect(snapJson).not.toContain(setupToken);
    expect(host.vault.readInternalSecret(PROFILE_OAUTH_VAULT_NAMESPACE, imported.profile.id)).toBe(setupToken);

    // Verify AuthResolver injects CLAUDE_CODE_OAUTH_TOKEN
    const resolved = host.authResolver.resolveForTarget(
      {
        workspaceId: "",
        executor: "claude",
        authBindingOverride: { kind: "isolated_profile", profileId: imported.profile.id },
      },
      null,
    );
    expect(resolved.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(setupToken);

    // Deleting profile wipes encrypted Vault secret
    await client.profiles!.remove(imported.profile.id);
    expect(host.vault.readInternalSecret(PROFILE_OAUTH_VAULT_NAMESPACE, imported.profile.id)).toBeNull();
  });

  it("enforces anti-rollback on older expiresAt, rolls back atomically on failed verification, and retains unverified on timeout", async () => {
    let probeMode: "ok" | "unauthenticated" | "timeout" = "ok";
    const { host, client } = await startMultiAccountFixture({
      probes: {
        codex: async () => {
          if (probeMode === "unauthenticated") return { state: "unauthenticated", account: null };
          if (probeMode === "timeout") throw new Error("ETIMEDOUT network unreachable");
          return {
            state: "authenticated",
            account: {
              id: "codex-acct",
              provider: "openai",
              source: "isolated_profile",
              authKind: "subscription_oauth",
              status: "active",
              email: "user@openai.test",
              displayName: "Codex User",
              orgOrWorkspace: null,
              plan: "Plus",
              endpoint: null,
              expiresAt: null,
              rateLimits: null,
              stableIdentity: true,
              isActive: true,
            },
          };
        },
      },
    });

    const newerTs = Date.now() + 7200_000;
    const olderTs = Date.now() + 1800_000;
    const makeCodexJson = (ts: number, rt: string) =>
      JSON.stringify({
        auth_mode: "chatgpt",
        tokens: {
          id_token: makeFakeJwt({ email: "user@openai.test", exp: Math.floor(ts / 1000) }),
          refresh_token: rt,
        },
        last_refresh: new Date(ts).toISOString(),
      });

    // Import newer credential first
    const created = await client.profiles!.import({
      kind: "payload",
      executor: "codex",
      format: "codex_auth_json",
      rawPayload: makeCodexJson(newerTs, "rt_newer_token_1234567890"),
      name: "Codex Main",
      forceOverwrite: false,
      cloneBaseConfig: true,
      skipProbe: false,
    });
    expect(created.updatedExisting).toBe(false);

    // Preview older credential targeting same profile -> warns older_than_existing
    const olderPreview = await client.profiles!.previewImport({
      kind: "payload",
      executor: "codex",
      format: "codex_auth_json",
      rawPayload: makeCodexJson(olderTs, "rt_older_token_1234567890"),
      targetProfileId: created.profile.id,
    });
    expect(olderPreview.isOlderThanExisting).toBe(true);
    expect(olderPreview.warnings).toContain("older_than_existing");

    // Import older credential without forceOverwrite -> 409 older_credential
    await expect(
      client.profiles!.import({
        kind: "payload",
        executor: "codex",
        format: "codex_auth_json",
        rawPayload: makeCodexJson(olderTs, "rt_older_token_1234567890"),
        targetProfileId: created.profile.id,
        overwriteVersion: olderPreview.overwriteReview!.version,
        forceOverwrite: false,
        cloneBaseConfig: true,
        skipProbe: false,
      }),
    ).rejects.toMatchObject({ status: 409, code: "older_credential" });

    // Import older credential WITH forceOverwrite: true -> succeeds
    const overwritten = await client.profiles!.import({
      kind: "payload",
      executor: "codex",
      format: "codex_auth_json",
      rawPayload: makeCodexJson(olderTs, "rt_older_token_1234567890"),
      overwriteVersion: olderPreview.overwriteReview!.version,
      targetProfileId: created.profile.id,
      forceOverwrite: true,
      cloneBaseConfig: true,
      skipProbe: false,
    });
    expect(overwritten.updatedExisting).toBe(true);
    expect(readFileSync(join(created.profile.directory, "auth.json"), "utf8")).toContain("rt_older_token_1234567890");

    // Definite 401/unauthenticated -> atomic rollback (no profile left in DB, no dir on disk)
    probeMode = "unauthenticated";
    const beforeCount = host.profiles.list("codex").length;
    await expect(
      client.profiles!.import({
        kind: "payload",
        executor: "codex",
        format: "codex_auth_json",
        rawPayload: makeCodexJson(newerTs, "rt_revoked_token_1234567890"),
        name: "Codex Revoked",
        forceOverwrite: false,
        cloneBaseConfig: true,
        skipProbe: false,
      }),
    ).rejects.toMatchObject({ status: 422, code: "credential_invalid" });
    expect(host.profiles.list("codex").length).toBe(beforeCount);

    // Network timeout -> retains profile with verify_deferred warning
    probeMode = "timeout";
    const deferred = await client.profiles!.import({
      kind: "payload",
      executor: "codex",
      format: "codex_auth_json",
      rawPayload: makeCodexJson(newerTs, "rt_timeout_token_1234567890"),
      name: "Codex Offline",
      forceOverwrite: false,
      cloneBaseConfig: true,
      skipProbe: false,
    });
    expect(deferred.warnings).toContain("verify_deferred");
    expect(deferred.probe.state).toBe("unknown");
    expect(host.profiles.get(deferred.profile.id)).not.toBeNull();
  });

  it("discovers CLI sign-ins in both Windows homes without confusing the same folder name or scanning twice", async () => {
    const { host, home } = await startMultiAccountFixture();
    const profile = join(home, "windows");
    const shell = join(home, "shell");
    for (const root of [profile, shell]) {
      const folder = join(root, ".codex_personal");
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, "auth.json"), JSON.stringify({ tokens: { refresh_token: "synthetic_login" } }));
    }
    const claude = join(profile, ".claude-work");
    mkdirSync(claude);
    writeFileSync(
      join(claude, ".credentials.json"),
      JSON.stringify({
        claudeAiOauth: {
          accessToken: "synthetic_access",
          refreshToken: "synthetic_login",
          expiresAt: Date.now() + 3600_000,
        },
      }),
    );
    const scan = (home: string) =>
      new ProfileDiscoveryService({
        repo: host.repo,
        baseEnv: { HOME: home, USERPROFILE: profile },
      }).scan();
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    try {
      const { found } = await scan(shell);
      expect(found.map(({ candidate }) => candidate.pathHint).sort()).toEqual([
        "%USERPROFILE%/.claude-work",
        "%USERPROFILE%/.codex_personal",
        "~/.codex_personal",
      ]);
      expect(new Set(found.map(({ candidate }) => candidate.id)).size).toBe(3);
      expect(JSON.stringify(found.map(({ candidate }) => candidate))).not.toContain("synthetic_login");
      for (const sameOrMissing of [profile, join(home, "missing")]) {
        const retry = await scan(sameOrMissing);
        expect(retry.found.map(({ candidate }) => candidate.id).sort()).toEqual(
          found
            .filter(({ candidate }) => candidate.pathHint.startsWith("%USERPROFILE%"))
            .map(({ candidate }) => candidate.id)
            .sort(),
        );
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("finds Windows Antigravity accounts under USERPROFILE even with a separate shell HOME", async () => {
    const { host, home } = await startMultiAccountFixture();
    const profile = join(home, "windows");
    const app = join(profile, ".gemini", "antigravity-cli");
    mkdirSync(app, { recursive: true });
    writeFileSync(
      join(app, "antigravity-oauth-token"),
      JSON.stringify({ refresh_token: "test-only-refresh-token", email: "dev@google.test" }),
    );
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    try {
      for (const shellHome of [home, join(home, "missing")]) {
        const discovery = new ProfileDiscoveryService({
          repo: host.repo,
          baseEnv: { HOME: shellHome, USERPROFILE: profile },
        });
        const { candidates } = await discovery.discover();
        expect(candidates.find((c) => c.executor === "agy")).toMatchObject({
          sourceKind: "agy_current_file",
          email: "dev@google.test",
        });
        expect(JSON.stringify(candidates)).not.toContain("test-only-refresh-token");
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("protects the actual inherited profile after rebinding until the last native reference is released", async () => {
    const { host, client, adapters } = await startMultiAccountFixture();
    const adapter = adapters.find((a) => a.id === "codex")!;
    const input = {
      kind: "payload" as const,
      executor: "codex" as const,
      format: "auto" as const,
      rawPayload: JSON.stringify({ refresh_token: "synthetic-first" }),
      cloneBaseConfig: false,
      forceOverwrite: false,
      skipProbe: false,
    };
    const { profile: a } = await host.profileImport.import(input);
    const { profile: b } = await host.profileImport.import({
      ...input,
      rawPayload: JSON.stringify({ refresh_token: "synthetic-second" }),
    });
    const bind = (profileId: string, updatedAt: number) =>
      host.repo.write(() =>
        host.repo.saveExecutorBinding({
          id: "default-profile",
          executor: "codex",
          scope: { kind: "executor_default" },
          target: { kind: "isolated_profile", profileId },
          envOverrides: {},
          customBinary: null,
          updatedAt,
        }),
      );
    bind(a.id, 10);
    const created = await client.command("agent.create", {
      workspaceId: host.repo.workspaces()[0]!.id,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "ask",
      parentId: null,
      text: "Inspect",
      mentions: [],
    });
    expect(created.status).toBe("accepted");
    const agentId = created.result!.agentId!;
    const session = await adapter.waitForSend(1);
    expect(session.options.env?.CODEX_HOME).toBe(a.directory);
    expect(host.repo.latestTurn(agentId)?.accountAttempts?.at(-1)?.reference).toBe(a.id);
    bind(b.id, 11);
    const replacement = {
      ...input,
      targetProfileId: a.id,
      rawPayload: JSON.stringify({ refresh_token: "replacement" }),
      forceOverwrite: true,
    };
    const file = join(a.directory, "auth.json");
    const before = readFileSync(file);
    const protectedProfile = async () => {
      await expect(client.profiles!.references!(a.id)).resolves.toMatchObject({
        blocked: true,
        bindings: [],
        memberships: [],
        visibleSessions: [{ agentId, source: "retained", archived: false, leased: false }],
      });
      expect(host.profiles.referenceView(a, { scope: () => false, agent: () => false })).toEqual({
        id: a.id,
        kind: "profile",
        blocked: true,
        bindings: [],
        memberships: [],
        visibleSessions: [],
      });
      const preview = await host.profileImport.preview(replacement);
      expect(preview.overwriteReview).toMatchObject({ conversations: 1, bindings: 0, pools: 0 });
      const request = { ...replacement, overwriteVersion: preview.overwriteReview!.version };
      await expect(host.profileImport.import(request)).rejects.toMatchObject({ code: "profile_changed" });
      await expect(host.profiles.remove(a.id)).rejects.toMatchObject({ code: "account_referenced" });
      expect(readFileSync(file)).toEqual(before);
      return request;
    };
    await protectedProfile();
    session.emit({ type: "turn.done", status: "completed", message: null });
    await expect.poll(() => host.repo.agent(agentId)?.state).toBe("idle");
    const agent = host.repo.agent(agentId)!;
    const native = {
      executor: "codex",
      nativeId: "retained",
      authTargetKey: `profile:${a.id}`,
      lastSyncedTurnIndex: 1,
      updatedAt: 12,
    };
    host.repo.write(() => host.repo.saveAgent({ ...agent, nativeRef: null, nativeSessions: [native] }));
    const retained = await protectedProfile();
    host.repo.write(() =>
      host.repo.saveAgent({ ...agent, nativeRef: null, nativeSessions: [{ ...native, resumable: false }] }),
    );
    await expect(host.profileImport.import(retained)).rejects.toMatchObject({ code: "profile_changed" });
    const preview = await host.profileImport.preview(replacement);
    expect(preview.overwriteReview?.conversations).toBe(0);
    await expect(client.profiles!.references!(a.id)).resolves.toMatchObject({ blocked: false, visibleSessions: [] });
    const updated = await host.profileImport.import({
      ...replacement,
      overwriteVersion: preview.overwriteReview!.version,
    });
    expect(updated.updatedExisting).toBe(true);
    await expect(host.profiles.remove(a.id)).resolves.toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(host.profiles.get(b.id)).toEqual(b);
  });

  it("blocks unsupported Antigravity imports before writes or Keychain access and keeps pending imports recoverable", async () => {
    const { host, env } = await startMultiAccountFixture();
    const request = {
      kind: "payload" as const,
      executor: "agy" as const,
      format: "auto" as const,
      rawPayload: JSON.stringify({ refresh_token: "synthetic-first" }),
      cloneBaseConfig: false,
      forceOverwrite: false,
      skipProbe: false,
    };
    const { profile } = await host.profileImport.import(request);
    const target = {
      ...request,
      rawPayload: JSON.stringify({ refresh_token: "synthetic-next" }),
      targetProfileId: profile.id,
      skipProbe: true,
    };
    const preview = await host.profileImport.preview(target);
    const overwrite = { ...target, overwriteVersion: preview.overwriteReview!.version };
    const adapter = host.executors.adapter("agy")!;
    const verified = adapter.auth!;
    const builtIn = createAgentAdapters({ env }).find((a) => a.id === "agy")!.auth!;
    expect(builtIn.canVerifyProfileIdentity).toBe(false);
    adapter.auth = builtIn;
    const file = join(profile.directory, "antigravity-cli", "antigravity-oauth-token");
    const before = readFileSync(file);
    for (const input of [request, overwrite]) {
      const blocked = await host.profileImport.preview(input);
      expect(blocked).toMatchObject({ ok: false, errorCode: "profile_identity_unsupported" });
      expect(blocked.overwriteReview).toBeUndefined();
      await expect(host.profileImport.import(input)).rejects.toMatchObject({ code: "profile_identity_unsupported" });
    }
    expect(host.profiles.list("agy")).toEqual([profile]);
    expect(readFileSync(file)).toEqual(before);
    const discovery = new ProfileDiscoveryService({
      repo: host.repo,
      baseEnv: env,
      probeAgyKeychainPresence: async () => true,
    });
    const keychain = vi.fn(async () => null);
    const importer = new ProfileImportService({
      repo: host.repo,
      profiles: host.profiles,
      vault: host.vault,
      discovery,
      baseEnv: env,
      readAgyKeychainSecret: keychain,
    });
    const candidate = (await discovery.discover()).candidates.find((c) => c.sourceKind === "agy_current_keychain")!;
    const discovered = {
      kind: "discovered" as const,
      candidateId: candidate.id,
      allowKeychainRead: true,
      forceOverwrite: false,
      cloneBaseConfig: false,
      skipProbe: false,
    };
    await expect(importer.preview(discovered)).resolves.toMatchObject({
      ok: false,
      errorCode: "profile_identity_unsupported",
    });
    await expect(importer.import(discovered)).rejects.toMatchObject({ code: "profile_identity_unsupported" });
    expect(keychain).not.toHaveBeenCalled();

    // An earlier capable adapter might have published an overwrite before an update or restart.
    adapter.auth = verified;
    const pending = await host.profileImport.import(overwrite);
    adapter.auth = {
      ...builtIn,
      probeProfile: async () => ({
        state: "authenticated",
        account: { ...profile.lastAccountSummary!, id: "agy-account", stableIdentity: true },
      }),
    };
    await expect(host.profiles.probe(profile.id)).resolves.toMatchObject({ state: "unknown", account: null });
    expect(() =>
      host.authResolver.resolveForTarget(
        {
          executor: "agy",
          workspaceId: host.repo.workspaces()[0]!.id,
          authBindingOverride: {
            kind: "isolated_profile",
            profileId: profile.id,
            expectedRevision: pending.profile.configRevision!,
          },
        },
        null,
      ),
    ).toThrow();
    const restored = importer.rollback(profile.id, pending.profile.importRecovery!.id);
    expect(restored.lastAccountSummary).toEqual(profile.lastAccountSummary);
    expect(readFileSync(file)).toEqual(before);
  });

  it("expires pool choices made before and during a login replacement without changing the membership", async () => {
    const { host, client } = await startMultiAccountFixture();
    const input = {
      kind: "payload" as const,
      executor: "codex" as const,
      format: "auto" as const,
      rawPayload: JSON.stringify({ refresh_token: "synthetic-original" }),
      cloneBaseConfig: false,
      forceOverwrite: false,
      skipProbe: false,
    };
    const { profile } = await host.profileImport.import(input);
    const member = { target: { kind: "isolated_profile" as const, profileId: profile.id } };
    const create = (name: string) => host.accountPools.create({ executor: "codex", name, members: [member] });
    const a = create("One");
    const b = create("Two");
    const other = host.accountPools.create({
      executor: "codex",
      name: "Shared",
      members: [{ target: { kind: "native_default" } }],
    });
    const pool = () => host.repo.accountPool(a.id)!;
    const unchanged = () => {
      expect(pool().members).toEqual(a.members);
      expect(host.repo.accountPool(b.id)?.members).toEqual(b.members);
      expect(host.repo.accountPool(other.id)).toEqual(other);
    };
    host.profiles.update(profile.id, { name: "Renamed" });
    await host.profiles.probe(profile.id);
    expect(pool().configRevision).toBe(a.configRevision);
    const replace = {
      ...input,
      targetProfileId: profile.id,
      rawPayload: JSON.stringify({ refresh_token: "synthetic-replacement" }),
      skipProbe: true,
    };
    const review = await host.profileImport.preview(replace);
    expect(review.overwriteReview?.pools).toBe(2);
    const overwritten = await host.profileImport.import({
      ...replace,
      overwriteVersion: review.overwriteReview!.version,
    });
    const pending = pool();
    expect(pending.configRevision).not.toBe(a.configRevision);
    expect(host.repo.accountPool(b.id)?.configRevision).not.toBe(b.configRevision);
    unchanged();
    const read = vi.spyOn(host.executors.adapter("codex")!.auth!, "probeProfile");
    read.mockResolvedValueOnce({
      state: "authenticated",
      account: { ...profile.lastAccountSummary!, id: "replacement" },
    });
    await host.profiles.probe(overwritten.profile.id);
    expect(host.profiles.get(profile.id)?.loginUnconfirmed).toBe(false);
    expect(pool().configRevision).not.toBe(pending.configRevision);
    unchanged();
    for (const stale of [a, pending]) {
      const result = await client.command("agent.create", {
        workspaceId: host.repo.workspaces()[0]!.id,
        executor: "codex",
        authBindingOverride: { kind: "account_pool", poolId: a.id, expectedRevision: stale.configRevision! },
        model: null,
        effort: null,
        permissionMode: "ask",
        parentId: null,
        text: "Stale choice",
        mentions: [],
      });
      expect(result.error?.code).toBe("account_changed");
    }
  });

  it.each(["codex", "claude", "agy"] as const)(
    "fences an old %s probe and preserves pending identity and undo across restarts",
    async (executor) => {
      const { host, env } = await startMultiAccountFixture();
      const raw = (name: string) => JSON.stringify({ refresh_token: `synthetic-${name}` });
      const initial = {
        kind: "payload" as const,
        executor,
        format: "auto" as const,
        rawPayload: raw("first"),
        cloneBaseConfig: false,
        forceOverwrite: false,
        skipProbe: false,
      };
      const restart = () =>
        new ProfileImportService({
          repo: host.repo,
          profiles: host.profiles,
          vault: host.vault,
          discovery: host.profileDiscovery,
          baseEnv: env,
        });
      const { profile } = await host.profileImport.import(initial);
      expect(profile.loginUnconfirmed).toBe(false);
      const old = profile.lastAccountSummary!;
      const auth = host.executors.adapter(executor)!.auth!;
      const read = vi.spyOn(auth, "probeProfile");
      let finish!: (result: ProfileProbeResult) => void;
      const delayed = new Promise<ProfileProbeResult>((resolve) => {
        finish = resolve;
      });
      read.mockImplementationOnce(() => delayed);
      const stale = host.profiles.probe(profile.id);
      const input = { ...initial, targetProfileId: profile.id, rawPayload: raw("second"), skipProbe: true };
      const preview = await host.profileImport.preview(input);
      expect(preview.overwriteReview).toMatchObject({ bindings: 0, pools: 0, conversations: 0 });
      const approved = { ...input, overwriteVersion: preview.overwriteReview!.version };
      await expect(host.profileImport.import(input)).rejects.toMatchObject({ code: "profile_changed" });
      await expect(host.profileImport.import({ ...approved, rawPayload: raw("unreviewed") })).rejects.toMatchObject({
        code: "profile_changed",
      });
      const deferred = await host.profileImport.import(approved);
      finish({ state: "authenticated", account: old });
      await expect(stale).rejects.toMatchObject({ code: "profile_changed" });
      expect(deferred.warnings).toContain("verify_deferred");
      expect(deferred.profile.configRevision).not.toBe(profile.configRevision);
      expect(deferred.profile).toMatchObject({
        loginUnconfirmed: true,
        lastAccountSummary: null,
        importRecovery: { phase: "published", canRollback: true },
      });
      expect(() =>
        host.authResolver.resolveForTarget(
          {
            workspaceId: "",
            executor,
            authBindingOverride: {
              kind: "isolated_profile",
              profileId: profile.id,
              expectedRevision: profile.configRevision!,
            },
          },
          null,
        ),
      ).toThrow();
      const operation = deferred.profile.importRecovery!.id;
      const afterRestart = restart();
      expect(host.profiles.get(profile.id)?.lastAccountSummary).toBeNull();
      expect(() => afterRestart.rollback(profile.id, "other")).toThrow();
      const restored = afterRestart.rollback(profile.id, operation);
      expect(restored.lastAccountSummary).toEqual(old);
      expect(restored.configRevision).not.toBe(profile.configRevision);
      expect(() => afterRestart.rollback(profile.id, operation)).toThrow();

      read.mockRejectedValueOnce(new Error("timeout"));
      const review = await afterRestart.preview(input);
      const timed = await afterRestart.import({
        ...input,
        skipProbe: false,
        overwriteVersion: review.overwriteReview!.version,
      });
      expect(timed.profile.loginUnconfirmed).toBe(true);
      restart();
      read.mockResolvedValueOnce({
        state: "authenticated",
        account: { ...old, id: "unverified", stableIdentity: false },
      });
      await expect(host.profiles.probe(profile.id)).resolves.toEqual({ state: "unknown", account: null });
      expect(host.profiles.get(profile.id)?.lastAccountSummary).toBeNull();
      read.mockResolvedValueOnce({ state: "authenticated", account: { ...old, id: "second" } });
      await host.profiles.probe(profile.id);
      expect(host.profiles.get(profile.id)).toMatchObject({
        loginUnconfirmed: false,
        lastAccountSummary: { id: "second" },
      });
      expect(host.profiles.get(profile.id)?.importRecovery).toBeUndefined();
      read.mockRestore();
    },
  );

  it.each([true, false])("rolls back a failed second Claude rename (prior credentials: %s)", async (existing) => {
    const { host } = await startMultiAccountFixture();
    const profile = await host.profiles.create({
      executor: "claude",
      mode: "managed",
      name: "test",
      cloneBaseConfig: false,
    });
    const config = join(profile.directory, ".claude.json");
    const credentials = join(profile.directory, ".credentials.json");
    const previous = '{"theme":"dark","mcpServers":{"local":{}},"custom":42}\n';
    const original = '{"claudeAiOauth":{"refreshToken":"old"},"extra":true}\n';
    writeFileSync(config, previous);
    chmodSync(config, 0o640);
    if (existing) {
      writeFileSync(credentials, original);
      chmodSync(credentials, 0o600);
    }
    const input = {
      kind: "payload" as const,
      executor: "claude" as const,
      format: "auto" as const,
      targetProfileId: profile.id,
      rawPayload: JSON.stringify({ refreshToken: "synthetic", oauthAccount: { displayName: "new" } }),
      forceOverwrite: false,
      cloneBaseConfig: false,
      skipProbe: true,
    };
    const review = async () => ({
      ...input,
      overwriteVersion: (await host.profileImport.preview(input)).overwriteReview!.version,
    });
    const save = host.repo.saveAgentProfile.bind(host.repo);
    let journal = "";
    let firstConsumed = false;
    const fault = vi.spyOn(host.repo, "saveAgentProfile").mockImplementation((p, opts) => {
      const result = save(p, opts);
      if (p.id === profile.id && p.importRecovery?.phase === "prepared" && !journal) {
        // Remove only the second staged source. Both target files and the journal stay intact.
        journal = join(host.profiles.rootDir(), `.${p.importRecovery.id}`);
        const manifest = JSON.parse(readFileSync(join(journal, "manifest.json"), "utf8"));
        expect(manifest.files).toMatchObject([{ name: ".credentials.json" }, { name: ".claude.json" }]);
        expect(existsSync(join(journal, "new-0"))).toBe(true);
        renameSync(join(journal, "new-1"), join(journal, "held-1"));
      } else if (p.id === profile.id && !p.importRecovery && journal) {
        // Rollback saves the restored profile before discarding the staging directory.
        firstConsumed = !existsSync(join(journal, "new-0")) && existsSync(join(journal, "held-1"));
      }
      return result;
    });
    try {
      await expect(host.profileImport.import(await review())).rejects.toMatchObject({ code: "import_failed" });
    } finally {
      fault.mockRestore();
    }
    expect(firstConsumed).toBe(true);
    expect(readFileSync(config, "utf8")).toBe(previous);
    expect(existsSync(credentials)).toBe(existing);
    if (existing) expect(readFileSync(credentials, "utf8")).toBe(original);
    if (process.platform !== "win32") {
      expect(statSync(config).mode & 0o777).toBe(0o640);
      if (existing) expect(statSync(credentials).mode & 0o777).toBe(0o600);
    }
    expect(host.profiles.get(profile.id)?.importRecovery).toBeUndefined();
    expect(existsSync(journal)).toBe(false);
    const retry = await host.profileImport.import(await review());
    expect(retry.profile.importRecovery?.phase).toBe("published");
    expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({
      ...JSON.parse(previous),
      oauthAccount: { displayName: "new" },
    });
    expect(JSON.parse(readFileSync(credentials, "utf8")).claudeAiOauth.refreshToken).toBe("synthetic");
  });

  it("merges only Claude auth keys, checks the reviewed files and restores interrupted multi-file writes", async () => {
    const { host, env } = await startMultiAccountFixture();
    const profile = await host.profiles.create({
      executor: "claude",
      mode: "managed",
      name: "test",
      cloneBaseConfig: false,
    });
    const config = join(profile.directory, ".claude.json");
    const credentials = join(profile.directory, ".credentials.json");
    const previous = JSON.stringify({
      theme: "dark",
      mcpServers: { custom: { enabled: true } },
      extra: 42,
      oauthAccount: { displayName: "old", organizationUuid: "old-org", custom: "keep" },
    });
    const input = {
      kind: "payload" as const,
      executor: "claude" as const,
      format: "auto" as const,
      targetProfileId: profile.id,
      rawPayload: JSON.stringify({ refreshToken: "synthetic", oauthAccount: { displayName: "new" } }),
      forceOverwrite: false,
      cloneBaseConfig: false,
      skipProbe: true,
    };
    const review = async () => ({
      ...input,
      overwriteVersion: (await host.profileImport.preview(input)).overwriteReview!.version,
    });
    writeFileSync(config, "malformed");
    await expect(host.profileImport.import(await review())).rejects.toMatchObject({ code: "invalid_configuration" });
    expect(readFileSync(config, "utf8")).toBe("malformed");
    expect(existsSync(credentials)).toBe(false);
    writeFileSync(config, previous);
    chmodSync(config, 0o640);
    const stale = await review();
    writeFileSync(config, "{}");
    await expect(host.profileImport.import(stale)).rejects.toMatchObject({ code: "profile_changed" });
    expect(readFileSync(config, "utf8")).toBe("{}");
    writeFileSync(config, previous);
    const save = host.repo.saveAgentProfile.bind(host.repo);
    const failed = vi.spyOn(host.repo, "saveAgentProfile").mockImplementation((p, opts) => {
      if (p.importRecovery?.phase === "published") throw new Error("publication interrupted");
      return save(p, opts);
    });
    await expect(host.profileImport.import(await review())).rejects.toMatchObject({ code: "import_failed" });
    failed.mockRestore();
    expect(readFileSync(config, "utf8")).toBe(previous);
    expect(existsSync(credentials)).toBe(false);
    const imported = await host.profileImport.import(await review());
    expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({
      ...JSON.parse(previous),
      oauthAccount: { displayName: "new", custom: "keep" },
    });
    if (process.platform !== "win32") expect(statSync(config).mode & 0o777).toBe(0o640);

    // Simulate a cut after the first rename and before the published transaction.
    writeFileSync(config, previous);
    host.repo.write(() =>
      save({ ...imported.profile, importRecovery: { ...imported.profile.importRecovery!, phase: "prepared" } }),
    );
    const restart = () =>
      new ProfileImportService({
        repo: host.repo,
        profiles: host.profiles,
        vault: host.vault,
        discovery: host.profileDiscovery,
        baseEnv: env,
      });
    const recovered = restart();
    expect(existsSync(credentials)).toBe(false);
    expect(readFileSync(config, "utf8")).toBe(previous);
    expect(host.profiles.get(profile.id)?.importRecovery).toBeUndefined();

    const next = await recovered.import({
      ...input,
      overwriteVersion: (await recovered.preview(input)).overwriteReview!.version,
    });
    const journal = join(host.profiles.rootDir(), `.${next.profile.importRecovery!.id}`);
    if (process.platform !== "win32") {
      chmodSync(config, 0o600);
      await expect(host.profiles.probe(profile.id)).rejects.toMatchObject({ code: "import_recovery" });
      expect(existsSync(join(journal, "conflict-1"))).toBe(false);
      chmodSync(config, 0o640);
    }
    writeFileSync(config, '{"external":true}');
    expect(() => recovered.rollback(profile.id, next.profile.importRecovery!.id)).toThrow();
    expect(readFileSync(join(journal, "conflict-1"), "utf8")).toBe('{"external":true}');
    const interrupted = restart();
    expect(readFileSync(config, "utf8")).toBe('{"external":true}');
    expect(readFileSync(join(journal, "old-1"), "utf8")).toBe(previous);
    expect(existsSync(credentials)).toBe(false);
    expect(host.profiles.get(profile.id)).toMatchObject({
      loginUnconfirmed: true,
      importRecovery: { phase: "restoring" },
    });
    await expect(host.profiles.probe(profile.id)).rejects.toMatchObject({ code: "import_recovery" });

    // Once the operator restores the original, the same operation can finish and retire its private copies.
    writeFileSync(config, previous);
    const restored = interrupted.rollback(profile.id, next.profile.importRecovery!.id);
    expect(restored.importRecovery).toBeUndefined();
    expect(readFileSync(config, "utf8")).toBe(previous);
    expect(existsSync(journal)).toBe(false);
  });

  function interruptClaudeImport(at: "prepared" | "published" | "retired") {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-import-cut-"));
    cleanup.push(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
    const previous = '{"theme":"dark","mcpServers":{"test":{}},"unknown":42}\n';
    const program = `
      import { chmodSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { ProfileDiscoveryService } from "${new URL("./agents/profile-discovery.ts", import.meta.url).href}";
      import { ProfileImportService } from "${new URL("./agents/profile-import.ts", import.meta.url).href}";
      import { ProfileService } from "${new URL("./agents/profiles.ts", import.meta.url).href}";
      import { Executors } from "${new URL("./application/agents/executors.ts", import.meta.url).href}";
      import { SecretVault } from "${new URL("./security/vault.ts", import.meta.url).href}";
      import { openDb } from "${new URL("./storage/db.ts", import.meta.url).href}";
      import { Repo } from "${new URL("./storage/repo.ts", import.meta.url).href}";
      const dir = process.argv[1];
      const baseEnv = { HOME: dir, PATH: "", RAMULUS_VAULT_FILE_ONLY: "1" };
      const repo = new Repo(openDb(join(dir, "host.db")), () => null);
      const vault = new SecretVault(dir, "local", repo, baseEnv);
      const profiles = new ProfileService(dir, repo, new Executors([], repo), baseEnv, vault);
      const discovery = new ProfileDiscoveryService({ repo, baseEnv });
      const service = new ProfileImportService({ repo, profiles, discovery, vault, baseEnv });
      const profile = await profiles.create({
        executor: "claude", mode: "managed", name: "cut", cloneBaseConfig: false,
      });
      const path = join(profile.directory, ".claude.json");
      writeFileSync(path, ${JSON.stringify(previous)});
      chmodSync(path, 0o640);
      const input = {
        kind: "payload", executor: "claude", format: "auto", targetProfileId: profile.id,
        rawPayload: JSON.stringify({ refreshToken: "synthetic", oauthAccount: { displayName: "new" } }),
        forceOverwrite: false, cloneBaseConfig: false, skipProbe: true,
      };
      const save = repo.saveAgentProfile.bind(repo);
      repo.saveAgentProfile = (next, options) => {
        save(next, options);
        if (next.importRecovery?.phase === process.argv[2]) repo.beforeCommit(() => process.exit(81));
        if (!next.importRecovery && process.argv[2] === "retired") repo.afterCommit(() => process.exit(82));
      };
      const result = await service.import({ ...input, overwriteVersion: (await service.preview(input)).overwriteReview.version });
      if (process.argv[2] === "retired") service.rollback(profile.id, result.profile.importRecovery.id);
    `;
    const cut = spawnSync(process.execPath, ["--input-type=module", "-e", program, dir, at], {
      encoding: "utf8",
      timeout: 15000,
    });
    expect(cut.status, cut.stderr).toBe(at === "retired" ? 82 : 81);
    return { dir, previous };
  }

  it.each(["prepared", "retired"] as const)(
    "retires owned import copies across two reopens at the %s boundary",
    async (at) => {
      const { dir, previous } = interruptClaudeImport(at);
      const baseEnv = { HOME: dir, PATH: "", RAMULUS_VAULT_FILE_ONLY: "1" };
      for (const first of [true, false]) {
        const db = openDb(join(dir, "host.db"));
        const repo = new Repo(db, () => ({
          unavailable: null,
          git: null,
          branch: null,
          primary: true,
          worktree: false,
        }));
        const vault = new SecretVault(dir, "local", repo, baseEnv);
        const executors = new Executors([], repo);
        try {
          const profiles = new ProfileService(dir, repo, executors, baseEnv, vault);
          const discovery = new ProfileDiscoveryService({ repo, baseEnv });
          const reopen = () => new ProfileImportService({ repo, profiles, discovery, vault, baseEnv });
          const profile = profiles.list("claude")[0]!;
          const root = profiles.rootDir();
          const unknown = join(root, ".import-000000000000");
          expect(profile.importRecovery).toBeUndefined();
          expect(repo.unusedProfileImportStages()).toHaveLength(first ? 1 : 0);
          if (first) {
            mkdirSync(unknown);
            writeFileSync(join(unknown, "old-0"), "untracked");
            const stage = repo.unusedProfileImportStages()[0]!;
            const journal = join(root, `.${stage.id}`);
            const backup = join(journal, "old-1");
            expect(readFileSync(backup, "utf8")).toBe(previous);
            writeFileSync(backup, "changed");
            reopen();
            expect(readFileSync(backup, "utf8")).toBe("changed");
            expect(repo.unusedProfileImportStages()).toEqual([stage]);
            writeFileSync(backup, previous);
            // A matching name cannot transfer ownership to a replacement directory.
            const moved = join(root, "moved");
            renameSync(journal, moved);
            mkdirSync(journal);
            reopen();
            expect(existsSync(journal)).toBe(true);
            expect(repo.unusedProfileImportStages()).toEqual([stage]);
            rmSync(journal, { recursive: true });
            renameSync(moved, journal);
          }
          reopen();
          expect(repo.unusedProfileImportStages()).toEqual([]);
          expect(readdirSync(root).sort()).toEqual([".import-000000000000", "claude"]);
          expect(readFileSync(join(unknown, "old-0"), "utf8")).toBe("untracked");
          expect(readFileSync(join(profile.directory, ".claude.json"), "utf8")).toBe(previous);
          expect(existsSync(join(profile.directory, ".credentials.json"))).toBe(false);
          expect(profiles.get(profile.id)).toEqual(profile);
        } finally {
          await executors.close();
          vault.close();
          db.close();
        }
      }
    },
    25000,
  );

  it("keeps both Claude versions across two reopens after a process exits before publication commits", async () => {
    const { dir, previous } = interruptClaudeImport("published");
    const external = '{"theme":"light","edited":1}\n';
    const later = '{"theme":"light","edited":2}\n';
    const baseEnv = { HOME: dir, PATH: "", RAMULUS_VAULT_FILE_ONLY: "1" };
    for (const edit of [external, later]) {
      const db = openDb(join(dir, "host.db"));
      const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));
      const vault = new SecretVault(dir, "local", repo, baseEnv);
      const executors = new Executors([], repo);
      try {
        const profiles = new ProfileService(dir, repo, executors, baseEnv, vault);
        const profile = profiles.list("claude")[0]!;
        const config = join(profile.directory, ".claude.json");
        const credentials = join(profile.directory, ".credentials.json");
        const journal = join(profiles.rootDir(), `.${profile.importRecovery!.id}`);
        expect(profile.importRecovery?.phase).toBe("prepared");
        expect(repo.unusedProfileImportStages()).toEqual([]);
        if (edit === external) {
          expect(JSON.parse(readFileSync(config, "utf8")).oauthAccount.displayName).toBe("new");
          expect(existsSync(credentials)).toBe(true);
        }
        writeFileSync(config, edit);
        const discovery = new ProfileDiscoveryService({ repo, baseEnv });
        const recovery = new ProfileImportService({ repo, profiles, discovery, vault, baseEnv });
        expect(profiles.get(profile.id)).toEqual(profile);
        expect(profile.loginUnconfirmed).toBe(true);
        expect(() => profileLaunchConfig(profile)).toThrow();
        expect(existsSync(credentials)).toBe(false);
        expect(() => recovery.rollback(profile.id, profile.importRecovery!.id)).toThrow(
          expect.objectContaining({ code: "import_recovery" }),
        );
        expect(readFileSync(config, "utf8")).toBe(edit);
        expect(readFileSync(join(journal, "old-1"), "utf8")).toBe(previous);
        expect(readFileSync(join(journal, "conflict-1"), "utf8")).toBe(external);
        expect(readdirSync(journal).sort()).toEqual(["conflict-1", "manifest.json", "old-1"]);
        if (process.platform !== "win32") {
          expect(statSync(config).mode & 0o777).toBe(0o640);
          expect(statSync(join(journal, "conflict-1")).mode & 0o777).toBe(0o600);
        }
      } finally {
        await executors.close();
        vault.close();
        db.close();
      }
    }
  }, 25000);

  it("requires explicit consent for macOS Keychain-only agy login and blocks Ramulus-Agent tokens on all discovery/import routes", async () => {
    const { host, origin, client } = await startMultiAccountFixture();

    // Unit test Keychain-only agy candidate gating
    const discovery = new ProfileDiscoveryService({
      repo: host.repo,
      baseEnv: { HOME: host.repo.workspaces()[0]?.path ?? tmpdir() },
      probeAgyKeychainPresence: async () => true,
    });
    const importer = new ProfileImportService({
      repo: host.repo,
      profiles: host.profiles,
      vault: host.vault,
      discovery,
      readAgyKeychainSecret: async () =>
        JSON.stringify({ refresh_token: "1//0g_keychain_secret_1234567890", email: "kc@google.test" }),
    });

    const scan = await discovery.discover();
    const kcCand = scan.candidates.find((c) => c.sourceKind === "agy_current_keychain");
    expect(kcCand).toBeDefined();
    expect(kcCand?.warnings).toContain("keychain_requires_consent");

    // Without allowKeychainRead -> rejected 400
    await expect(
      importer.import({
        kind: "discovered",
        candidateId: kcCand!.id,
        allowKeychainRead: false,
        forceOverwrite: false,
        cloneBaseConfig: true,
        skipProbe: false,
      }),
    ).rejects.toMatchObject({ status: 400, code: "keychain_consent_required" });

    await expect(
      importer.import({
        kind: "discovered",
        automatic: true,
        candidateId: kcCand!.id,
        allowKeychainRead: true,
        forceOverwrite: false,
        cloneBaseConfig: true,
        skipProbe: false,
      }),
    ).rejects.toMatchObject({ code: "profile_changed" });

    // With allowKeychainRead: true -> succeeds
    const importedKc = await importer.import({
      kind: "discovered",
      candidateId: kcCand!.id,
      allowKeychainRead: true,
      forceOverwrite: false,
      cloneBaseConfig: true,
      skipProbe: false,
    });
    expect(importedKc.profile.executor).toBe("agy");
    expect(importedKc.probe.state).toBe("authenticated");

    // Security redline: Ramulus-Agent token MUST receive 403 on all discovery/import endpoints
    const ws = host.repo.workspaces()[0]!;
    const receipt = await client.command("agent.create", {
      workspaceId: ws.id,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "full",
      parentId: null,
      text: "hello",
      mentions: [],
    });
    expect(receipt.status).toBe("accepted");
    const agentId = receipt.result?.agentId;
    expect(agentId).toBeTruthy();
    const agentToken = host.agentAccess.issueSessionToken(agentId!)!;
    expect(agentToken).toBeTruthy();
    for (const path of [
      AccountVaultRoutes.profileDiscover,
      AccountVaultRoutes.profileImportPreview,
      AccountVaultRoutes.profileImport,
    ]) {
      const res = await fetch(`${origin}${path}`, {
        method: "POST",
        headers: {
          Authorization: `Ramulus-Agent ${agentToken}`,
          "Content-Type": "application/json",
        },
        body: "{}",
      });
      expect(res.status).toBe(403);
    }
  });
});
