import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createAcpAdapter, geminiConfig, opencodeConfig } from "./acp.ts";
import { additionalAcpAgents } from "./acp-agents.ts";
import { claudeAuthMethods, createClaudeAdapter } from "./claude.ts";
import { codexAuthMethods, createCodexAdapter } from "./codex.ts";
import { AGY_API_KEY_MODE_ENV } from "./internal/acp-discovery.ts";
import { hermesHome } from "./internal/hermes-home.ts";
import { discoverNativeLoopbackGateways } from "./internal/native-gateways.ts";
import { binaryOverrideVar } from "./internal/process.ts";
import { profileConfigText, stripJsonProviderSecrets, stripYamlInlineApiKeys } from "./internal/profile-config.ts";
import { createPiAdapter, piAuthMethods } from "./pi.ts";
import { inspectNativeEnvironment } from "./software/provenance.ts";
import { fixtureEnv } from "./testing/harness.ts";

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

describe("account preferences", () => {
  it("resolves Hermes platform defaults, release suffixes and explicit homes consistently", () => {
    const env = { HOME: "home", LocalAppData: "local", HERMES_DATA_DIR_SUFFIX: "-beta" };
    expect(hermesHome(env, undefined, "win32")).toBe(join("local", "hermes-beta"));
    expect(hermesHome({ USERPROFILE: "user" }, undefined, "win32")).toBe(join("user", "AppData", "Local", "hermes"));
    expect(hermesHome(env, undefined, "darwin")).toBe(join("home", ".hermes-beta"));
    expect(hermesHome({ ...env, HERMES_HOME: "selected" }, undefined, "win32")).toBe("selected");
  });

  it("does not claim login from a different Hermes data directory", async () => {
    const root = makeTempDir("hermes-login-");
    const env = { HOME: root, LOCALAPPDATA: join(root, "local"), XDG_CONFIG_HOME: join(root, "xdg") };
    const stale = join(env.XDG_CONFIG_HOME, "hermes");
    mkdirSync(stale, { recursive: true });
    writeFileSync(join(stale, ".env"), "NOUS_API_KEY=other-account");
    const probe = additionalAcpAgents.find((agent) => agent.id === "hermes")!.probeLogin!;
    expect((await probe("hermes", env)).state).toBe("needs-login");
    const active = hermesHome(env);
    mkdirSync(active, { recursive: true });
    writeFileSync(join(active, ".env"), "OPENROUTER_API_KEY=active-account");
    const result = await probe("hermes", env);
    expect(result.auth?.accounts.map((entry) => entry.provider)).toEqual(["openrouter"]);
  });

  it("retains provider and model names without carrying over auth helpers or embedded credentials", () => {
    const sanitized = profileConfigText(
      "settings.json",
      JSON.stringify({
        theme: "light",
        apiKeyHelper: "shared-command",
        env: { CUSTOM_LOGIN: "shared-login" },
        providers: [{ name: "demo", options: { api_key: "shared-login", headers: { "X-Service": "shared-login" } } }],
        models: [{ id: "model", max_tokens: 1024, accessToken: "shared-login" }],
      }),
      "claude",
    );
    expect(JSON.parse(sanitized!)).toEqual({
      theme: "light",
      providers: [{ name: "demo", options: {} }],
      models: [{ id: "model", max_tokens: 1024 }],
    });
  });

  it("preserves Codex login restrictions while stripping inline maps, command credentials and comments", () => {
    const raw = [
      'model = "demo" # old-login',
      'forced_chatgpt_workspace_id = "required-workspace"',
      "[shell_environment_policy]",
      'inherit = "none"',
      'set = { CUSTOM = "old-login" }',
      "[model_providers.work]",
      'experimental_bearer_token = "old-login"',
      'http_headers = { Authorization = "old-login" }',
      "[mcp_servers.docs]",
      'command = "docs"',
      'env = { CUSTOM = "old-login" }',
    ].join("\n");
    const result = profileConfigText("config.toml", raw, "codex");
    expect(result).toContain('model = "demo"');
    expect(result).toContain('forced_chatgpt_workspace_id = "required-workspace"');
    expect(result).toContain('inherit = "none"');
    expect(result).toContain('command = "docs"');
    expect(result).not.toContain("old-login");
  });

  it("accepts JSONC comments and multiline YAML and strips nested key values before serialization", () => {
    expect(JSON.parse(stripJsonProviderSecrets('\uFEFF[{"id":"demo",/* private */"apiKey":"old-login",}]'))).toEqual([
      { id: "demo" },
    ]);
    const yaml = stripYamlInlineApiKeys(
      "providers:\n  demo:\n    api_key: |\n      old-login\n    headers: {custom: old-login}\n    model: default\n",
    );
    expect(yaml).toContain("model: default");
    expect(yaml).not.toContain("old-login");
  });

  it.each([
    ["models.json", '{"apiKey":"old-login"'],
    ["mcp.json", '{"args":["--token","old-login"]}'],
    ["opencode.jsonc", '{"url":"https://user:old-login@example.test"}'],
    ["config.toml", 'api_key = "old-login'],
    ["models.yml", "token: [old-login"],
    ["settings.yaml", "theme: blue\n---\napi_key: old-login"],
    ["settings.yaml", "api_key: &login old-login\nmodel: *login"],
  ])("omits unsafe or malformed %s instead of copying raw text", (name, raw) => {
    expect(profileConfigText(name, raw)).toBeNull();
  });
});

describe("Built-in Agent Auth Method Descriptors & Native Mock Flows", () => {
  it("exposes complete auth method metadata across Codex, Claude, Pi, Gemini, OpenCode, and additional ACP agents", () => {
    expect(codexAuthMethods.map((m) => m.id)).toEqual(["chatgpt_oauth", "chatgpt_device_code", "api_key", "auth_pty"]);
    expect(claudeAuthMethods.map((m) => m.id)).toEqual(["claudeai_oauth", "console_oauth", "sso_oauth", "api_key"]);
    expect(claudeAuthMethods.find((m) => m.id === "sso_oauth")?.fields.some((f) => f.key === "email")).toBe(true);

    expect(piAuthMethods.map((m) => m.id)).toEqual(["auth_pty", "pi_device_code", "api_key"]);
    expect(piAuthMethods.find((m) => m.id === "auth_pty")?.fields.find((f) => f.key === "provider")?.required).toBe(
      true,
    );
    expect(piAuthMethods.find((m) => m.id === "pi_device_code")?.channel).toBe("cli_device_code");

    const geminiApiKey = geminiConfig.authMethods?.find((m) => m.id === "api_key");
    expect(geminiApiKey?.fields.some((f) => f.key === "baseUrl")).toBe(true);

    const byId = new Map(additionalAcpAgents.map((c) => [c.id, c]));
    expect(byId.get("copilot")?.authMethods?.map((m) => m.id)).toEqual([
      "copilot_device_code",
      "copilot_web",
      "api_key",
    ]);
    expect(byId.get("grok")?.logoutArgs).toEqual(["logout"]);
    expect(byId.get("grok")?.authMethods?.map((m) => m.id)).toEqual(["grok_oauth", "grok_device_code", "api_key"]);
    expect(
      byId
        .get("grok")
        ?.authMethods?.find((m) => m.id === "api_key")
        ?.fields.some((f) => f.key === "baseUrl"),
    ).toBe(true);
    expect(byId.get("devin")?.authMethods?.map((m) => m.id)).toEqual(["auth_pty", "devin_manual_token", "api_key"]);
    expect(byId.get("deepseek-harness")?.authMethods?.find((m) => m.id === "api_key")?.recommendedForLocal).toBe(true);
    expect(
      byId
        .get("cline")
        ?.authMethods?.find((m) => m.id === "api_key")
        ?.fields.some((f) => f.key === "provider"),
    ).toBe(true);
    expect(
      byId
        .get("goose")
        ?.authMethods?.find((m) => m.id === "api_key")
        ?.fields.some((f) => f.key === "provider"),
    ).toBe(true);
    expect(
      byId
        .get("omp")
        ?.authMethods?.find((m) => m.id === "api_key")
        ?.fields.some((f) => f.key === "provider"),
    ).toBe(true);
  });

  function probeStatus(id: "claude" | "codex", flags: NodeJS.ProcessEnv) {
    const fx = fixtureEnv(id, `fake-${id}.mjs`);
    temps.push(fx.dir);
    const key = binaryOverrideVar(id);
    const env = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: fx.dir,
      USERPROFILE: fx.dir,
      CODEX_HOME: fx.dir,
      CLAUDE_CONFIG_DIR: fx.dir,
      [key]: fx.env[key],
      FAKE_LOG: fx.env.FAKE_LOG,
      FAKE_LOGIN_STATUS_ONLY: "1",
      ...flags,
    };
    const adapter = id === "claude" ? createClaudeAdapter({ env }) : createCodexAdapter({ env });
    return adapter.probe();
  }

  it("keeps Claude's configured CLI directory on the shared login and identifies shell keys separately", async () => {
    const shared = await probeStatus("claude", {});
    expect(shared.auth?.accounts).toMatchObject([{ source: "native_store", isActive: true }]);
    const shell = await probeStatus("claude", { ANTHROPIC_API_KEY: "fixture-key" });
    expect(shell.auth?.accounts).toMatchObject([{ source: "host_env", isActive: true }]);
  }, 20_000);

  it("keeps Pi's configured CLI directory on the shared login", async () => {
    const fx = fixtureEnv("pi", "fake-pi.mjs");
    temps.push(fx.dir);
    const dir = fx.env.PI_CODING_AGENT_DIR!;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "auth.json"), JSON.stringify({ prov: { type: "api_key", key: "fixture-key" } }));
    const result = await createPiAdapter({ env: fx.env }).probe();
    expect(result.auth?.accounts).toContainEqual(
      expect.objectContaining({ provider: "prov", source: "native_store", isActive: true }),
    );
  }, 20_000);

  it("keeps Gemini OAuth in a configured CLI home on the shared login", async () => {
    const home = makeTempDir("gemini-shared-");
    mkdirSync(join(home, ".gemini"));
    writeFileSync(join(home, ".gemini", "oauth_creds.json"), "{}");
    const result = await geminiConfig.probeLogin!("gemini", { GEMINI_CLI_HOME: home });
    expect(result.auth?.accounts).toMatchObject([
      { source: "native_store", authKind: "subscription_oauth", isActive: true },
    ]);
  });

  it.each(["claude", "codex"] as const)(
    "treats Windows logged-out exit 1 as a sign-in request for %s",
    async (id) => {
      const status = await probeStatus(id, { FAKE_LOGGED_OUT: "1" });
      expect(status.status).toBe("needs-login");
      expect(status.auth).toMatchObject({ state: "unauthenticated", accounts: [] });
    },
    20_000,
  );

  it.each(["claude", "codex"] as const)(
    "ignores Windows login output from a failed %s status command",
    async (id) => {
      const status = await probeStatus(id, { FAKE_STATUS_EXIT: "23" });
      expect(status).toMatchObject({ status: "error", probeFailure: "handshake", models: [] });
      expect(status.auth?.state).not.toBe("authenticated");
      expect(status.auth?.accounts ?? []).toHaveLength(0);
    },
    20_000,
  );

  it("supports Codex protocol OAuth, device code, API key login, account switch, and logout against fake-codex", async () => {
    const dir = makeTempDir("ramulus-codex-auth-");
    const stateFile = join(dir, "codex-auth.json");
    const fx = fixtureEnv("codex", "fake-codex.mjs", { FAKE_CODEX_AUTH_STATE_FILE: stateFile });
    temps.push(fx.dir);
    const adapter = createCodexAdapter({ env: fx.env });

    const oauth = await adapter.auth!.startProtocolLogin!({
      methodId: "chatgpt_oauth",
      inputs: {},
      env: fx.env,
    });
    expect(oauth.browserUrl).toContain("https://auth.openai.com/oauth/authorize");
    await expect(oauth.completed).resolves.toEqual({ success: true, error: null });

    const dev = await adapter.auth!.startProtocolLogin!({
      methodId: "chatgpt_device_code",
      inputs: {},
      env: fx.env,
    });
    expect(dev.deviceCode?.userCode).toBe("CDEX-9042");
    await expect(dev.completed).resolves.toEqual({ success: true, error: null });

    await adapter.auth!.switchAccount!({ accountId: "work-org", env: fx.env });
    expect(JSON.parse(readFileSync(stateFile, "utf8"))).toMatchObject({ accountId: "work-org" });

    const { account } = await adapter.auth!.probeProfile!(fx.env);
    expect(account?.id).toBe("work-org");
    const start = fx.inbound().length;
    await adapter.auth!.logout!({
      env: fx.env,
      provider: "openai",
      accountId: "work-org",
      expectedAccount: account!,
    });
    expect(
      fx
        .inbound()
        .slice(start)
        .map((frame) => frame.method),
    ).toEqual(["initialize", "initialized", "accountSession/list", "account/read", "account/logout"]);
    expect(fx.inbound().at(-2)?.params).toEqual({ refreshToken: false });
    expect(fx.inbound().at(-1)?.params).toEqual({});
    expect(JSON.parse(readFileSync(stateFile, "utf8"))).toMatchObject({ loggedIn: false });
  });

  it("refuses a changed or unverified Codex login after preflight without issuing either logout command", async () => {
    const fx = fixtureEnv("codex", "fake-codex.mjs");
    temps.push(fx.dir);
    const state = join(fx.dir, "isolated.json");
    const env = { ...fx.env, FAKE_CODEX_AUTH_STATE_FILE: state };
    const auth = createCodexAdapter({ env }).auth!;
    const original = { loggedIn: true, accountId: "B", organizationId: "org", workspaceAccountId: "team" };
    writeFileSync(state, JSON.stringify(original));
    const { account } = await auth.probeProfile!(env);
    expect(account).toMatchObject({ id: "B", organizationId: "org", workspaceAccountId: "team" });
    const params = { env, provider: "openai", accountId: "B", expectedAccount: account! };
    await expect(auth.logout!({ env })).resolves.toBe("account_changed");
    for (const change of [
      { accountId: "C" },
      { workspaceAccountId: "other" },
      { organizationId: "other" },
      { accountId: undefined },
      { accountId: undefined, sessions: [{ ...original, active: true }] },
      { workspaceAccountId: undefined, sessions: [{ ...original, active: true }] },
      { loggedIn: false },
      { type: "apiKey" },
      {
        sessions: [
          { ...original, active: true },
          { ...original, active: false },
        ],
      },
      { sessions: [{ ...original, accountId: "C", active: true }] },
    ]) {
      const next = JSON.stringify({ ...original, ...change });
      writeFileSync(state, next);
      await expect(auth.logout!(params)).resolves.toBe("account_changed");
      expect(readFileSync(state, "utf8")).toBe(next);
    }
    // The fixture returns method-not-found for account/read with no state.
    rmSync(state);
    await expect(auth.logout!(params)).resolves.toBe("account_changed");
    expect(fx.inbound().filter((frame) => frame.method === "account/logout")).toHaveLength(0);
    expect(fx.log().some((entry) => entry.cmd === "codex-logout")).toBe(false);

    // Restoring the reviewed login permits exactly one request even if the reply is lost.
    writeFileSync(state, JSON.stringify({ ...original, sessions: [{ ...original, active: true }] }));
    await expect(auth.logout!({ ...params, env: { ...env, FAKE_CODEX_DROP_LOGOUT_REPLY: "1" } })).rejects.toThrow();
    expect(fx.inbound().filter((frame) => frame.method === "account/logout")).toHaveLength(1);
    expect(fx.log().some((entry) => entry.cmd === "codex-logout")).toBe(false);
    expect(JSON.parse(readFileSync(state, "utf8"))).toEqual({ loggedIn: false });
  });

  it("supports OpenCode multi-account isActive detection, switchAccount, and targeted logout against fake-acp", async () => {
    const dir = makeTempDir("ramulus-oc-auth-");
    const stateFile = join(dir, "oc-auth.json");
    writeFileSync(
      stateFile,
      JSON.stringify({
        providers: [
          {
            provider: "openai",
            name: "OpenAI",
            connections: [
              { id: "acct-personal", email: "me@example.com", method: "oauth", active: false },
              { id: "acct-work", email: "work@example.com", method: "oauth", active: true },
            ],
          },
        ],
      }),
    );
    const fx = fixtureEnv("opencode", "fake-acp.mjs", {
      FAKE_ACP_AUTH_MODE: "1",
      FAKE_ACP_AUTH_STATE_FILE: stateFile,
    });
    const bin = fx.env[binaryOverrideVar("opencode")]!;
    const adapter = createAcpAdapter(opencodeConfig, { env: fx.env });

    const probe1 = await adapter.auth!.probeProfile!(fx.env);
    expect(probe1.state).toBe("authenticated");
    expect(probe1.account).toMatchObject({ id: "acct-work", isActive: true, stableIdentity: true });

    const rawReport = await opencodeConfig.probeLogin!(bin, fx.env);
    expect(rawReport.auth?.activeAccountId).toBe("acct-work");
    expect(rawReport.auth?.canSwitchAccount).toBe(true);

    await adapter.auth!.switchAccount!({ accountId: "acct-personal", provider: "openai", env: fx.env });
    const rawAfterSwitch = await opencodeConfig.probeLogin!(bin, fx.env);
    expect(rawAfterSwitch.auth?.activeAccountId).toBe("acct-personal");

    await adapter.auth!.logout!({ provider: "openai", accountId: "acct-work", env: fx.env });
    const rawAfterLogout = await opencodeConfig.probeLogin!(bin, fx.env);
    expect(rawAfterLogout.auth?.accounts.map((a) => a.id)).toEqual(["acct-personal"]);
  });

  it("keeps Antigravity file presence and placeholder IDs out of verified profile identities", async () => {
    const fx = fixtureEnv("agy", "fake-acp.mjs", { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" });
    const config = additionalAcpAgents.find((agent) => agent.id === "agy")!;
    const home = join(fx.dir, "isolated");
    const dir = join(home, "antigravity-cli");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "antigravity-oauth-token"),
      JSON.stringify({ refresh_token: "synthetic", email: "hint@example.invalid" }),
    );
    const args = ["--gemini-dir", home, "--app-data-dir", "antigravity-cli"];
    const env = { ...fx.env, GEMINI_API_KEY: "", GOOGLE_API_KEY: "", ANTIGRAVITY_APP_DATA_DIR: dir };
    const auth = createAcpAdapter(config, { env }).auth!;
    expect(auth.canVerifyProfileIdentity).toBe(false);
    expect((await config.probeLogin!("agy", env, undefined, args)).auth?.accounts[0]).toMatchObject({
      id: "agy-account",
      stableIdentity: false,
    });
    await expect(auth.probeProfile!(env, args)).resolves.toEqual({ state: "unknown", account: null });
    expect(fx.inbound()).toEqual([]);
  });

  it("requires one consistent OpenCode connection on disk and in CLI responses", async () => {
    const home = makeTempDir("ramulus-oc-identity-");
    const data = join(home, "opencode");
    mkdirSync(data);
    const state = join(home, "fake.json");
    const fx = fixtureEnv("opencode", "fake-acp.mjs", {
      FAKE_ACP_AUTH_MODE: "1",
      FAKE_ACP_AUTH_STATE_FILE: state,
    });
    const adapter = createAcpAdapter(opencodeConfig, { env: fx.env });
    const bin = fx.env[binaryOverrideVar("opencode")]!;
    const first = { id: "one", active: false, method: "oauth", access: "test" };
    const second = { id: "two", active: true, method: "oauth", access: "test", workspaceAccountId: "space-2" };
    for (const [connections, expected] of [
      [[first, second], "two"],
      [[second, first], "two"],
      [[first], null],
      [[{ ...first, active: true }, second], null],
      [[first, { ...second, isActive: false }], null],
      [[first, { ...second, id: "" }], null],
      [[first, { ...second, id: "one" }], null],
    ] as const) {
      writeFileSync(state, JSON.stringify({ providers: [{ provider: "openai", connections }] }));
      writeFileSync(join(data, "auth.json"), JSON.stringify({ openai: { connections } }));
      const native = await opencodeConfig.probeLogin!(bin, fx.env);
      const disk = await opencodeConfig.probeLogin!(bin, { HOME: home, XDG_DATA_HOME: home });
      for (const report of [native, disk]) {
        expect(report.auth).toMatchObject({
          state: "authenticated",
          activeAccountId: expected,
          canPinAccount: false,
          canSwitchAccount: Boolean(expected),
          canLogout: Boolean(expected),
        });
        if (!expected) expect(report.auth?.accounts.every((a) => a.stableIdentity === false)).toBe(true);
      }
      const result = await adapter.auth!.probeProfile!(fx.env);
      if (expected) expect(result.account).toMatchObject({ id: expected, workspaceAccountId: "space-2" });
      else expect(result.account).toBeNull();
    }
    const single = { id: "one", method: "oauth", access: "test" };
    const metadata = { id: "two", method: "oauth", active: true };
    for (const entries of [
      [single, metadata],
      [metadata, single],
    ]) {
      writeFileSync(state, JSON.stringify({ providers: [{ provider: "openai", connections: entries }] }));
      writeFileSync(join(data, "auth.json"), JSON.stringify({ openai: { connections: entries } }));
      const native = await opencodeConfig.probeLogin!(bin, fx.env);
      expect(native.auth?.activeAccountId).toBe("two");
      const disk = await opencodeConfig.probeLogin!(bin, { HOME: home, XDG_DATA_HOME: home });
      expect(disk.auth).toMatchObject({
        state: "authenticated",
        activeAccountId: null,
        canPinAccount: false,
        canSwitchAccount: false,
        canLogout: false,
        accounts: [{ id: "one", isActive: false, stableIdentity: false }],
      });
    }
    const connections = [single, { ...single, id: "two" }];
    for (const [provider, expected] of [
      [{ active: false, activeConnectionId: "two", connections }, null],
      [{ isActive: false, connections: [single] }, null],
      [{ active: false, connections: [first, second] }, null],
      [{ connections: [single] }, "one"],
      [{ active: true, activeConnectionId: "two", connections }, "two"],
    ] as const) {
      writeFileSync(state, JSON.stringify({ providers: [{ provider: "openai", ...provider }] }));
      writeFileSync(join(data, "auth.json"), JSON.stringify({ openai: provider }));
      const native = await opencodeConfig.probeLogin!(bin, fx.env);
      const disk = await opencodeConfig.probeLogin!(bin, { HOME: home, XDG_DATA_HOME: home });
      for (const result of [native, disk]) {
        expect(result.auth).toMatchObject({
          activeAccountId: expected,
          canSwitchAccount: expected === "two",
          canLogout: !!expected,
        });
        expect(result.auth?.accounts.filter((a) => a.isActive).map((a) => a.id)).toEqual(expected ? [expected] : []);
      }
      expect((await adapter.auth!.probeProfile!(fx.env)).account?.id ?? null).toBe(expected);
    }
    for (const providers of [
      { openai: { connections: [single, { id: "two" }] } },
      {
        openai: {
          connections: [
            { ...single, active: true },
            { ...metadata, selected: false },
          ],
        },
      },
      { openai: { connections: [first, second], activeAccountId: "one" } },
      { openai: { connections: [second] }, anthropic: { connections: [second] } },
    ]) {
      writeFileSync(join(data, "auth.json"), JSON.stringify(providers));
      const result = await opencodeConfig.probeLogin!(bin, { HOME: home, XDG_DATA_HOME: home });
      expect(result.auth?.activeAccountId).toBeNull();
      expect(result.auth?.canLogout).toBe(false);
    }
    await expect(
      adapter.auth!.logout!({ env: fx.env, provider: "openai", accountId: "opencode:openai:1" }),
    ).rejects.toThrow();
  });

  it("scopes OpenCode connection selections to their provider in both the native list and fast file probe", async () => {
    const fx = fixtureEnv("opencode", "fake-acp.mjs");
    temps.push(fx.dir);
    const data = join(fx.dir, "opencode");
    mkdirSync(data);
    const state = join(fx.dir, "list.json");
    const bin = fx.env[binaryOverrideVar("opencode")]!;
    const env: NodeJS.ProcessEnv = {
      HOME: fx.dir,
      PATH: fx.env.PATH,
      [binaryOverrideVar("opencode")]: bin,
      FAKE_ACP_AUTH_MODE: "1",
      FAKE_ACP_AUTH_STATE_FILE: state,
    };
    const adapter = createAcpAdapter(opencodeConfig, { env });
    const check = async (
      groups: Record<string, object>,
      expected: string | null,
      root: Record<string, string> = {},
    ) => {
      const providers = Object.entries(groups).map(([provider, group]) => ({ provider, ...group }));
      // The fake CLI emits the value of the providers field as its complete JSON response.
      const response = Object.keys(root).length ? { ...root, providers } : providers;
      writeFileSync(state, JSON.stringify({ providers: response }));
      writeFileSync(join(data, "auth.json"), JSON.stringify({ ...root, ...groups }));
      const native = await opencodeConfig.probeLogin!(bin, env);
      const disk = await opencodeConfig.probeLogin!(join(fx.dir, "no-cli"), { HOME: fx.dir, XDG_DATA_HOME: fx.dir });
      for (const { auth } of [native, disk]) {
        expect(auth).toMatchObject({
          state: "authenticated",
          activeAccountId: expected ? "shared" : null,
          canPinAccount: false,
          canSwitchAccount: !!expected,
          canLogout: !!expected,
        });
        expect(auth?.accounts.map((a) => [a.provider, a.id, a.isActive, a.stableIdentity])).toEqual(
          Object.keys(groups).map((provider) => [provider, "shared", provider === expected, !!expected]),
        );
      }
    };

    const connection = { id: "shared", method: "oauth", access: "synthetic" };
    const unmarked = { connections: [connection] };
    const selected = { ...unmarked, activeConnectionId: "shared" };
    const contradicted = { ...selected, connections: [{ ...connection, active: false }] };
    await check({ openai: contradicted, anthropic: unmarked }, null);
    expect((await adapter.auth!.probeProfile!(env)).account).toBeNull();
    await check({ anthropic: unmarked, openai: contradicted }, null);
    const marked = { connections: [{ ...connection, active: true }] };
    await check({ openai: selected, anthropic: marked }, null);
    await check({ openai: selected, anthropic: { ...marked, selectedAccountId: "shared" } }, null);
    await check({ openai: selected, anthropic: unmarked }, null, { activeProvider: "anthropic" });
    await check({ openai: { connections: [{ ...connection, active: false }] }, anthropic: unmarked }, null, {
      activeConnectionId: "shared",
    });

    await check({ openai: unmarked, anthropic: marked }, "anthropic");
    await check({ openai: selected, anthropic: unmarked }, "openai");
    await check({ anthropic: unmarked, openai: selected }, "openai");
    expect((await adapter.auth!.probeProfile!(env)).account).toMatchObject({ provider: "openai", id: "shared" });
    await check({ openai: unmarked, anthropic: unmarked }, "anthropic", {
      activeProviderId: "anthropic",
      activeAccountId: "shared",
    });
  });

  it("supports Grok Build native logout and Pi provider-targeted logout against fake CLIs", async () => {
    const dir = makeTempDir("ramulus-grok-pi-auth-");
    const grokHome = join(dir, ".grok");
    mkdirSync(grokHome, { recursive: true });
    writeFileSync(
      join(grokHome, "auth.json"),
      JSON.stringify({ "https://accounts.x.ai/sign-in": { key: "tok_grok", email: "grok@example.com" } }),
    );
    const grokState = join(dir, "grok-auth-state.json");
    writeFileSync(grokState, JSON.stringify({ loggedIn: true, email: "grok@example.com" }));
    const grokConfig = additionalAcpAgents.find((c) => c.id === "grok")!;
    const grokFx = fixtureEnv("grok", "fake-acp.mjs", {
      GROK_HOME: grokHome,
      FAKE_ACP_AUTH_MODE: "1",
      FAKE_ACP_AUTH_STATE_FILE: grokState,
    });
    const grokBin = grokFx.env[binaryOverrideVar("grok")]!;
    const grokAdapter = createAcpAdapter(grokConfig, { env: grokFx.env });
    const before = await grokConfig.probeLogin!(grokBin, grokFx.env);
    expect(before.state).toBe("ready");
    expect(before.auth?.canLogout).toBe(true);
    await grokAdapter.auth!.logout!({ env: grokFx.env });
    expect(JSON.parse(readFileSync(grokState, "utf8"))).toMatchObject({ loggedIn: false });

    const piState = join(dir, "pi-auth.json");
    writeFileSync(piState, JSON.stringify({ providers: { anthropic: "oauth", openai: "api_key" } }));
    const piFx = fixtureEnv("pi", "fake-pi.mjs", { FAKE_PI_AUTH_STATE_FILE: piState });
    const piAdapter = createPiAdapter({ env: piFx.env });
    await piAdapter.auth!.logout!({ provider: "anthropic", env: piFx.env });
    expect(JSON.parse(readFileSync(piState, "utf8"))).toEqual({ providers: { openai: "api_key" } });

    const claudeState = join(dir, "claude-auth.json");
    writeFileSync(claudeState, JSON.stringify({ loggedIn: true, email: "claude@example.com" }));
    const claudeFx = fixtureEnv("claude", "fake-claude.mjs", { FAKE_CLAUDE_AUTH_STATE_FILE: claudeState });
    const claudeAdapter = createClaudeAdapter({ env: claudeFx.env });
    await claudeAdapter.auth!.logout!({ env: claudeFx.env });
    expect(JSON.parse(readFileSync(claudeState, "utf8"))).toMatchObject({ loggedIn: false });
  });

  it("configures liveModeFallback arrays, slow-start timeouts, and hermes defaultEnv accurately", () => {
    const byId = new Map(additionalAcpAgents.map((c) => [c.id, c]));
    expect(byId.get("kiro")?.launchModes?.full?.liveModeFallback).toEqual(["trust-all", "yolo", "bypass", "full"]);
    expect(byId.get("kiro")?.launchModes?.full?.preferLiveOverLaunch).toBe(true);
    expect(byId.get("codebuddy")?.launchModes?.full?.liveModeFallback).toEqual([
      "bypassPermissions",
      "bypass_permissions",
      "fullAccess",
      "yolo",
    ]);
    expect(byId.get("qoder")?.catalogTimeoutMs).toBe(45_000);
    expect(byId.get("qoder")?.loginTimeoutMs).toBe(58_000);
    expect(byId.get("deepseek-harness")?.catalogTimeoutMs).toBe(26_000);
    expect(byId.get("hermes")?.catalogTimeoutMs).toBe(55_000);
    expect(byId.get("hermes")?.loginTimeoutMs).toBe(65_000);
    expect(byId.get("hermes")?.defaultEnv).toEqual({ HERMES_DISABLE_LAZY_INSTALLS: "1" });
    expect(byId.get("kiro")?.authMethods?.find((m) => m.id === "kiro_device_code")?.channel).toBe("auth_pty");
    expect(byId.get("kimi")?.authMethods?.find((m) => m.id === "auth_pty")?.channel).toBe("auth_pty");
  });

  it("passes extraArgs before subcommands in qoder/devin probeLogin, sets canLogout=false on env API key, and tolerates JSON banners", {
    timeout: 15_000,
  }, async () => {
    const dir = makeTempDir("ramulus-qoder-devin-extra-");
    const qoderCfg = additionalAcpAgents.find((c) => c.id === "qoder")!;
    const devinCfg = additionalAcpAgents.find((c) => c.id === "devin")!;

    const qoderApiKey = await qoderCfg.probeLogin!(process.execPath, { QODER_API_KEY: "qdr_test" });
    expect(qoderApiKey.state).toBe("ready");
    expect(qoderApiKey.auth?.canLogout).toBe(false);

    const devinApiKey = await devinCfg.probeLogin!(process.execPath, { DEVIN_API_KEY: "apk_test" });
    expect(devinApiKey.state).toBe("ready");
    expect(devinApiKey.auth?.canLogout).toBe(false);

    const fakeQoder = join(dir, "qodercli.mjs");
    writeFileSync(
      fakeQoder,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] !== "--config-dir" || args[1] !== ${JSON.stringify(join(dir, "q-prof"))} || args[2] !== "status" || args[3] !== "-o" || args[4] !== "json") {
  console.error("bad argv:", JSON.stringify(args));
  process.exit(2);
}
console.log("[warn] update notice {non-json}");
console.log(JSON.stringify({ logged_in: true, email: "qoder@example.com", plan: "Pro" }));
`,
      "utf8",
    );
    chmodSync(fakeQoder, 0o755);

    const qoderReport = await qoderCfg.probeLogin!(fakeQoder, { HOME: dir, PATH: process.env.PATH }, undefined, [
      "--config-dir",
      join(dir, "q-prof"),
    ]);
    expect(qoderReport.state).toBe("ready");
    expect(qoderReport.auth?.canLogout).toBe(true);
    expect(qoderReport.auth?.accounts[0]).toMatchObject({ email: "qoder@example.com", plan: "Pro" });

    const fakeDevin = join(dir, "devin.mjs");
    writeFileSync(
      fakeDevin,
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] !== "--config" || args[1] !== ${JSON.stringify(join(dir, "d-prof", "config.json"))} || args[2] !== "auth" || args[3] !== "status") {
  console.error("bad argv:", JSON.stringify(args));
  process.exit(2);
}
console.log("Logged in (via Devin).\\n  Email: devin@example.com\\n  Tier: Devin Pro");
`,
      "utf8",
    );
    chmodSync(fakeDevin, 0o755);

    const devinReport = await devinCfg.probeLogin!(fakeDevin, { HOME: dir, PATH: process.env.PATH }, undefined, [
      "--config",
      join(dir, "d-prof", "config.json"),
    ]);
    expect(devinReport.state).toBe("ready");
    expect(devinReport.auth?.accounts[0]).toMatchObject({ email: "devin@example.com", plan: "Devin Pro" });
  });

  it("prevents isolated profile leakage and cloned non-secret false-ready across copilot, omp, cline, goose, dsh, kimi, codebuddy, and agy", async () => {
    const byId = new Map(additionalAcpAgents.map((c) => [c.id, c]));
    const dir = makeTempDir("ramulus-isolation-");
    const hostHome = join(dir, "host-home");
    mkdirSync(hostHome, { recursive: true });

    // 1. Copilot: host ~/.copilot has login; isolated COPILOT_HOME / XDG_CONFIG_HOME must NOT leak it.
    mkdirSync(join(hostHome, ".copilot"), { recursive: true });
    writeFileSync(join(hostHome, ".copilot", "hosts.json"), JSON.stringify({ "github.com": { oauth_token: "gho_1" } }));
    writeFileSync(
      join(hostHome, ".copilot", "config.json"),
      JSON.stringify({ last_logged_in_user: { login: "alice" } }),
    );
    const copilotCfg = byId.get("copilot")!;
    const isoCopilotHome = join(dir, "iso-copilot-home");
    const isoCopilotXdg = join(dir, "iso-copilot-xdg");
    mkdirSync(isoCopilotHome, { recursive: true });
    mkdirSync(isoCopilotXdg, { recursive: true });
    expect((await copilotCfg.probeLogin!("copilot", { HOME: hostHome, COPILOT_HOME: isoCopilotHome })).state).toBe(
      "needs-login",
    );
    expect((await copilotCfg.probeLogin!("copilot", { HOME: hostHome, XDG_CONFIG_HOME: isoCopilotXdg })).state).toBe(
      "needs-login",
    );
    writeFileSync(join(isoCopilotXdg, "hosts.json"), JSON.stringify({ "github.com": { oauth_token: "gho_2" } }));
    expect((await copilotCfg.probeLogin!("copilot", { HOME: hostHome, XDG_CONFIG_HOME: isoCopilotXdg })).state).toBe(
      "ready",
    );
    writeFileSync(join(isoCopilotHome, "oauth.json"), JSON.stringify({ token: "gho_3" }));
    expect((await copilotCfg.probeLogin!("copilot", { HOME: hostHome, COPILOT_HOME: isoCopilotHome })).state).toBe(
      "ready",
    );

    // 2. OMP: host ~/.omp/agent/auth.json exists; isolated OMP_AGENT_DIR with cloned models.yml must NOT be ready.
    mkdirSync(join(hostHome, ".omp", "agent"), { recursive: true });
    writeFileSync(join(hostHome, ".omp", "agent", "auth.json"), JSON.stringify({ openai: { key: "sk-host" } }));
    const isoOmp = join(dir, "iso-omp");
    mkdirSync(isoOmp, { recursive: true });
    writeFileSync(join(isoOmp, "models.yml"), "providers:\n  magpie:\n    baseUrl: http://127.0.0.1:4100/v1\n");
    const ompCfg = byId.get("omp")!;
    expect((await ompCfg.probeLogin!("omp", { HOME: hostHome, PI_CODING_AGENT_DIR: isoOmp })).state).toBe(
      "needs-login",
    );
    expect((await ompCfg.probeLogin!("omp", { HOME: hostHome, OMP_AGENT_DIR: isoOmp })).state).toBe("needs-login");
    expect(
      (await ompCfg.probeLogin!("omp", { HOME: hostHome, OMP_AGENT_DIR: isoOmp, GEMINI_API_KEY: "AIza-omp" })).state,
    ).toBe("ready");
    writeFileSync(join(isoOmp, "auth.json"), JSON.stringify({}));
    expect((await ompCfg.probeLogin!("omp", { HOME: hostHome, OMP_AGENT_DIR: isoOmp })).state).toBe("needs-login");
    writeFileSync(join(isoOmp, "auth.json"), JSON.stringify({ anthropic: { key: "sk-ant" } }));
    expect((await ompCfg.probeLogin!("omp", { HOME: hostHome, OMP_AGENT_DIR: isoOmp })).state).toBe("ready");

    // 3. Cline: globalState.json without secrets -> unknown (not ready); GEMINI_API_KEY & secrets.json -> ready.
    const isoCline = join(dir, "iso-cline");
    mkdirSync(join(isoCline, "data"), { recursive: true });
    writeFileSync(join(isoCline, "data", "globalState.json"), JSON.stringify({ apiProvider: "openrouter" }));
    const clineCfg = byId.get("cline")!;
    expect((await clineCfg.probeLogin!("cline", { HOME: hostHome, CLINE_DIR: isoCline })).state).toBe("unknown");
    expect(
      (await clineCfg.probeLogin!("cline", { HOME: hostHome, CLINE_DIR: isoCline, GEMINI_API_KEY: "AIza-cline" }))
        .state,
    ).toBe("ready");
    writeFileSync(join(isoCline, "data", "secrets.json"), JSON.stringify({ openRouterApiKey: "sk-or-1" }));
    expect((await clineCfg.probeLogin!("cline", { HOME: hostHome, CLINE_DIR: isoCline })).state).toBe("ready");

    // 4. Goose: cloned config.yaml with cloud provider and no secrets.yaml -> unknown; ollama/secrets/GEMINI_API_KEY -> ready.
    const isoGooseXdg = join(dir, "iso-goose-xdg");
    mkdirSync(join(isoGooseXdg, "goose"), { recursive: true });
    writeFileSync(join(isoGooseXdg, "goose", "config.yaml"), "GOOSE_PROVIDER: openai\nGOOSE_MODEL: gpt-4o\n");
    const gooseCfg = byId.get("goose")!;
    expect((await gooseCfg.probeLogin!("goose", { HOME: hostHome, XDG_CONFIG_HOME: isoGooseXdg })).state).toBe(
      "unknown",
    );
    expect(
      (
        await gooseCfg.probeLogin!("goose", {
          HOME: hostHome,
          XDG_CONFIG_HOME: isoGooseXdg,
          GEMINI_API_KEY: "AIza-goose",
        })
      ).state,
    ).toBe("ready");
    writeFileSync(join(isoGooseXdg, "goose", "config.yaml"), "GOOSE_PROVIDER: ollama\nGOOSE_MODEL: qwen2.5\n");
    expect((await gooseCfg.probeLogin!("goose", { HOME: hostHome, XDG_CONFIG_HOME: isoGooseXdg })).state).toBe("ready");
    writeFileSync(join(isoGooseXdg, "goose", "config.yaml"), "GOOSE_PROVIDER: openai\n");
    writeFileSync(join(isoGooseXdg, "goose", "secrets.yaml"), "OPENAI_API_KEY: sk-goose\n");
    expect((await gooseCfg.probeLogin!("goose", { HOME: hostHome, XDG_CONFIG_HOME: isoGooseXdg })).state).toBe("ready");

    // 5. DeepSeek Harness: cloned non-secret settings.yaml & config.json -> needs-login; inline apiKey -> ready.
    const isoDsh = join(dir, "iso-dsh");
    mkdirSync(isoDsh, { recursive: true });
    const placeholder = `$${"{DEEPSEEK_API_KEY}"}`;
    writeFileSync(
      join(isoDsh, "settings.yaml"),
      `providers:\n  deepseek:\n    baseURL: https://api.deepseek.com\n    apiKey: "${placeholder}"\n`,
    );
    writeFileSync(join(isoDsh, "config.json"), JSON.stringify({ theme: "dark", maxTokens: 4096 }));
    const dshCfg = byId.get("deepseek-harness")!;
    expect((await dshCfg.probeLogin!("dsh", { HOME: hostHome, DSH_HOME: isoDsh })).state).toBe("needs-login");
    writeFileSync(join(isoDsh, "config.json"), JSON.stringify({ apiKey: "sk-dsh-inline" }));
    expect((await dshCfg.probeLogin!("dsh", { HOME: hostHome, DSH_HOME: isoDsh })).state).toBe("ready");

    // 6. Kimi: cloned config.toml without api_key/oauth must NOT be ready (even when `kimi provider list` echoes it);
    //    legacy ~/.kimi fallback works when KIMI_CODE_HOME is unset.
    const isoKimi = join(dir, "iso-kimi");
    mkdirSync(isoKimi, { recursive: true });
    writeFileSync(
      join(isoKimi, "config.toml"),
      '[providers."managed:kimi-code"]\ntype = "kimi"\napi_key = ""\n\n[providers."managed:kimi-code".oauth]\nstorage = "file"\nkey = "oauth/kimi-code"\n',
    );
    const fakeKimi = join(dir, "kimi.mjs");
    writeFileSync(
      fakeKimi,
      `#!/usr/bin/env node
console.log("managed:kimi-code  type=kimi  models=0  source=oauth");
`,
      "utf8",
    );
    chmodSync(fakeKimi, 0o755);
    const kimiCfg = byId.get("kimi")!;
    expect(
      (await kimiCfg.probeLogin!(fakeKimi, { HOME: hostHome, PATH: process.env.PATH, KIMI_CODE_HOME: isoKimi })).state,
    ).toBe("needs-login");

    // Legacy ~/.kimi fallback when KIMI_CODE_HOME is unset
    const legacyHome = join(dir, "legacy-kimi-home");
    mkdirSync(join(legacyHome, ".kimi", "oauth"), { recursive: true });
    writeFileSync(join(legacyHome, ".kimi", "oauth", "kimi-code.json"), JSON.stringify({ access_token: "tok" }));
    expect((await kimiCfg.probeLogin!(fakeKimi, { HOME: legacyHome, PATH: process.env.PATH })).state).toBe("ready");
    // Isolated KIMI_CODE_HOME must NOT leak legacy ~/.kimi credentials
    expect(
      (await kimiCfg.probeLogin!(fakeKimi, { HOME: legacyHome, PATH: process.env.PATH, KIMI_CODE_HOME: isoKimi }))
        .state,
    ).toBe("needs-login");

    // Inline api_key in config.toml IS authenticated
    writeFileSync(
      join(isoKimi, "config.toml"),
      '[providers.custom]\ntype = "kimi"\nbase_url = "https://example.invalid/v1"\napi_key = "sk-kimi-real"\n',
    );
    expect(
      (await kimiCfg.probeLogin!(fakeKimi, { HOME: hostHome, PATH: process.env.PATH, KIMI_CODE_HOME: isoKimi })).state,
    ).toBe("ready");

    // 7. CodeBuddy: cloned non-secret models.json must NOT mark ready; models.json with apiKey -> ready.
    const isoCb = join(dir, "iso-codebuddy");
    mkdirSync(isoCb, { recursive: true });
    writeFileSync(join(isoCb, "models.json"), JSON.stringify({ models: [{ id: "glm-4.5", name: "GLM 4.5" }] }));
    const cbCfg = byId.get("codebuddy")!;
    expect((await cbCfg.probeLogin!("codebuddy", { HOME: hostHome, CODEBUDDY_CONFIG_DIR: isoCb })).state).toBe(
      "needs-login",
    );
    writeFileSync(join(isoCb, "models.json"), JSON.stringify({ models: [{ id: "glm-4.5", apiKey: "cb-key-123" }] }));
    expect((await cbCfg.probeLogin!("codebuddy", { HOME: hostHome, CODEBUDDY_CONFIG_DIR: isoCb })).state).toBe("ready");

    // 8. Agy: unrelated shell GEMINI_API_KEY must NOT mark OAuth-mode agy as ready.
    const isoAgy = join(dir, "iso-agy");
    mkdirSync(join(isoAgy, "antigravity-cli"), { recursive: true });
    writeFileSync(join(isoAgy, "antigravity-cli", "settings.json"), JSON.stringify({ modelProvider: "antigravity" }));
    const agyCfg = byId.get("agy")!;
    const agyArgs = ["--gemini-dir", isoAgy, "--app-data-dir", "antigravity-cli"];
    const isolatedEnv = { HOME: hostHome, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "true" };
    const settings = join(isoAgy, "antigravity-cli", "user_settings.pb");
    writeFileSync(settings, "preferences only");
    expect((await agyCfg.probeLogin!("agy", isolatedEnv, undefined, agyArgs)).state).toBe("needs-login");
    writeFileSync(settings, "");
    expect(
      (await agyCfg.probeLogin!("agy", { HOME: hostHome, GEMINI_API_KEY: "AIza-shell" }, undefined, agyArgs)).state,
    ).toBe("needs-login");
    expect(
      (
        await agyCfg.probeLogin!(
          "agy",
          { HOME: hostHome, GEMINI_API_KEY: "AIza-shell", [AGY_API_KEY_MODE_ENV]: "1" },
          undefined,
          agyArgs,
        )
      ).state,
    ).toBe("ready");
    writeFileSync(join(isoAgy, "antigravity-cli", "settings.json"), JSON.stringify({ modelProvider: "gemini" }));
    const agyGeminiMode = await agyCfg.probeLogin!(
      "agy",
      { HOME: hostHome, GEMINI_API_KEY: "AIza-shell" },
      undefined,
      agyArgs,
    );
    expect(agyGeminiMode.state).toBe("ready");
    expect(agyGeminiMode.auth?.accounts[0]?.authKind).toBe("api_key");
  });

  it("detects OMP models.yml, Goose custom_providers, OpenCode settings.baseURL, Cline loopback gateway, Claude settings.json, Codex config.toml, and provenance detectedGateway", async () => {
    const dir = makeTempDir("ramulus-native-gateways-");
    const home = join(dir, "home");
    const xdg = join(dir, "xdg");
    const byId = new Map(additionalAcpAgents.map((a) => [a.id, a]));

    // 1. OMP: models.yml with Magpie gateway + config.yml default role + empty auth.json -> ready custom_gateway!
    mkdirSync(join(home, ".omp", "agent"), { recursive: true });
    writeFileSync(join(home, ".omp", "agent", "auth.json"), "{}");
    const ompModelsYaml = [
      "providers:",
      "  magpie:",
      "    api: openai-completions",
      "    apiKey: mp_live_secret_12345",
      "    baseUrl: http://127.0.0.1:3425/v1",
      "    models:",
      "      - id: codex/gpt-6-luna",
      "        name: GPT-6 Luna",
      "",
    ].join("\n");
    writeFileSync(join(home, ".omp", "agent", "models.yml"), ompModelsYaml);
    writeFileSync(join(home, ".omp", "agent", "config.yml"), "modelRoles:\n  default: magpie/codex/gpt-6-luna:max\n");
    const ompRes = await byId.get("omp")!.probeLogin!("omp", { HOME: home, XDG_CONFIG_HOME: xdg });
    expect(ompRes.state).toBe("ready");
    expect(ompRes.auth?.accounts[0]).toMatchObject({
      id: "omp:magpie",
      provider: "magpie",
      authKind: "custom_gateway",
      endpoint: "http://127.0.0.1:3425/v1",
      isActive: true,
    });
    // Secret stripping helper keeps isolated profiles credential-free
    const strippedYaml = stripYamlInlineApiKeys(ompModelsYaml);
    expect(strippedYaml).not.toContain("mp_live_secret_12345");
    expect(strippedYaml).toContain("baseUrl: http://127.0.0.1:3425/v1");
    const strippedJson = stripJsonProviderSecrets(
      JSON.stringify({ providers: { magpie: { baseUrl: "http://127.0.0.1:3425/v1", apiKey: "sk-secret" } } }),
    );
    expect(strippedJson).not.toContain("sk-secret");

    // 2. Goose: custom_providers/magpie.json + config.yaml GOOSE_PROVIDER: magpie -> ready custom_gateway!
    mkdirSync(join(xdg, "goose", "custom_providers"), { recursive: true });
    writeFileSync(join(xdg, "goose", "config.yaml"), "GOOSE_PROVIDER: magpie\nGOOSE_MODEL: gpt-6\n");
    writeFileSync(
      join(xdg, "goose", "custom_providers", "magpie.json"),
      JSON.stringify({
        name: "magpie",
        display_name: "Magpie",
        base_url: "http://127.0.0.1:3425/v1",
        requires_auth: false,
        headers: { Authorization: "Bearer mp_test_tok" },
        models: [{ name: "gpt-6" }],
      }),
    );
    const gooseRes = await byId.get("goose")!.probeLogin!("goose", { HOME: home, XDG_CONFIG_HOME: xdg });
    expect(gooseRes.state).toBe("ready");
    expect(gooseRes.auth?.accounts[0]).toMatchObject({
      id: "goose:custom:magpie",
      provider: "magpie",
      authKind: "custom_gateway",
      endpoint: "http://127.0.0.1:3425/v1",
    });

    // 3. OpenCode: providers.magpie.settings.baseURL + model prefix -> detects endpoint and marks active!
    mkdirSync(join(xdg, "opencode"), { recursive: true });
    writeFileSync(
      join(xdg, "opencode", "opencode.json"),
      JSON.stringify({
        model: "magpie/codex/gpt-6",
        providers: {
          magpie: {
            name: "Magpie",
            settings: { baseURL: "http://127.0.0.1:4199/v1" },
          },
        },
      }),
    );
    const ocRes = await opencodeConfig.probeLogin!("opencode", { HOME: home, XDG_CONFIG_HOME: xdg });
    expect(ocRes.state).toBe("ready");
    expect(ocRes.auth?.accounts[0]).toMatchObject({
      provider: "magpie",
      authKind: "custom_gateway",
      endpoint: "http://127.0.0.1:4199/v1",
      isActive: true,
    });

    // 4. Cline: globalState.json with loopback openAiBaseUrl -> ready custom_gateway!
    mkdirSync(join(home, ".cline", "data"), { recursive: true });
    writeFileSync(
      join(home, ".cline", "data", "globalState.json"),
      JSON.stringify({ actModeApiProvider: "openai", openAiBaseUrl: "http://127.0.0.1:3425/v1" }),
    );
    const clineRes = await byId.get("cline")!.probeLogin!("cline", { HOME: home, XDG_CONFIG_HOME: xdg });
    expect(clineRes.state).toBe("ready");
    expect(clineRes.auth?.accounts[0]).toMatchObject({
      authKind: "custom_gateway",
      endpoint: "http://127.0.0.1:3425/v1",
    });

    // 5. Claude settings.json + Codex config.toml -> inspectNativeEnvironment().detectedGateway & loopback discovery!
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(
      join(home, ".claude", "settings.json"),
      `\uFEFF${JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:3425", ANTHROPIC_AUTH_TOKEN: "mp_tok" } })}`,
    );
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(join(home, ".codex", "config.toml"), 'openai_base_url = "http://127.0.0.1:3425/backend-api/codex"\n');

    const env = { HOME: home, XDG_CONFIG_HOME: xdg };
    expect((await inspectNativeEnvironment("omp", env)).detectedGateway).toBe("127.0.0.1:3425");
    expect((await inspectNativeEnvironment("goose", env)).detectedGateway).toBe("127.0.0.1:3425");
    expect((await inspectNativeEnvironment("claude", env)).detectedGateway).toBe("127.0.0.1:3425");
    expect((await inspectNativeEnvironment("codex", env)).detectedGateway).toBe("127.0.0.1:3425");
    expect((await inspectNativeEnvironment("opencode", env)).detectedGateway).toBe("127.0.0.1:4199");

    const loopbacks = await discoverNativeLoopbackGateways(env);
    expect(loopbacks.map((l) => l.baseUrl)).toEqual(
      expect.arrayContaining(["http://127.0.0.1:3425/v1", "http://127.0.0.1:4199/v1"]),
    );
  });
});
