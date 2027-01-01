import { CommandOutcomeUnknownError, type HostClient, HostRequestError } from "@ramulus/client";
import type { AccountActionResult, LoginActionOptions } from "@ramulus/client/host-client";
import type { AuthSessionEvent, AuthSessionView, HostCredential, Snapshot } from "@ramulus/core";
import { describe, expect, it, vi } from "vitest";
import {
  type CliIo,
  runAgentsAccountsCommand,
  runAgentsLoginCommand,
  runAgentsLogoutCommand,
  runAgentsProfilesCommand,
  runAgentsSwitchAccountCommand,
  runVaultCommand,
} from "./agents-auth-vault.ts";

function makeIo(stdin = ""): { io: CliIo; logs: string[]; errors: string[]; exitCode: () => number } {
  const logs: string[] = [];
  const errors: string[] = [];
  let code = 0;
  return {
    logs,
    errors,
    exitCode: () => code,
    io: {
      log: (l) => logs.push(l),
      error: (l) => errors.push(l),
      readStdin: async () => stdin,
      setExitCode: (c) => {
        code = c;
      },
    },
  };
}

function fakeSnapshot(): Snapshot {
  return {
    seq: 1,
    host: {
      id: "h1",
      dataEpoch: "e1",
      instanceId: "i1",
      name: "Local",
      kind: "local",
      status: "online",
      version: "0.1.0",
    },
    executors: [
      {
        id: "codex",
        name: "Codex",
        kind: "external",
        protocol: "App Server",
        capabilities: {
          permissionRequests: true,
          permissionModes: ["ask", "auto"],
          questions: true,
          plans: true,
          cancel: true,
          steer: true,
          resume: true,
          fork: true,
          modelCatalog: true,
        },
        readiness: {
          status: "ready",
          version: "0.172.0",
          binary: "/usr/local/bin/codex",
          message: null,
          loginCommand: "codex login",
          models: [],
        },
        auth: {
          topology: "single-account",
          state: "authenticated",
          activeAccountId: "acct-1",
          accounts: [
            {
              id: "acct-1",
              provider: "openai",
              source: "native_store",
              authKind: "subscription_oauth",
              status: "active",
              displayName: "Alice",
              email: "alice@example.com",
              orgOrWorkspace: null,
              plan: "Pro",
              endpoint: null,
              expiresAt: null,
              isActive: true,
              rateLimits: {
                ordinaryUsageAllowed: true,
                spendControlReached: false,
                updatedAt: 1,
                windows: [
                  { id: "5h", label: "5h", usedPercent: 42, resetsAt: null },
                  { id: "7d", label: "7d", usedPercent: 18, resetsAt: null },
                ],
              },
            },
          ],
          methods: [
            {
              id: "chatgpt_device",
              label: "Device Code",
              description: "Sign in with a one-time code",
              channel: "protocol_device_code",
              provider: "openai",
              remoteCompatible: true,
              recommendedForLocal: true,
              recommendedForRemote: true,
              fields: [],
            },
          ],
          canSwitchAccount: false,
          canLogout: true,
          supportsIsolatedProfiles: true,
          manualCommand: "codex login",
          lastCheckedAt: 1,
        },
      },
    ],
    projects: [],
    workspaces: [],
    agents: [],
    library: [],
    schedules: [],
    runs: [],
    companions: [],
    primaryCompanionId: null,
    vaultCredentials: [],
    agentProfiles: [],
    executorBindings: [],
  };
}

function actionSnapshot() {
  const snap = fakeSnapshot();
  const executor = snap.executors[0]!;
  Object.assign(executor, { accountLifecycle: { targetedLogin: true, loginReceipt: true } });
  const auth = executor.auth!;
  auth.canSwitchAccount = true;
  const active = auth.accounts[0]!;
  active.stableIdentity = true;
  active.organizationId = "original-org";
  active.workspaceAccountId = "original-team";
  auth.accounts.push({ ...active, id: "new", organizationId: "org", workspaceAccountId: "team", isActive: false });
  return snap;
}

const writeOptions = expect.objectContaining({
  commandId: expect.stringMatching(/^account-c-[a-f0-9-]{36}$/),
  register: expect.any(Function),
});

function loginReply(result: AccountActionResult | "lost") {
  return async (...args: unknown[]) => {
    const { commandId, register } = args.at(-1) as LoginActionOptions;
    await register!({
      commandId: commandId!,
      executor: String(args[0]),
      hostId: "h1",
      dataEpoch: "e1",
      digest: "b".repeat(64),
    });
    if (result === "lost") throw new CommandOutcomeUnknownError(commandId!, new Error("synthetic-private"));
    return result;
  };
}

describe("CLI agents accounts, agents login, and vault commands", () => {
  it.each([
    ["en", "a device grant with admin access"],
    ["zh-CN", "具备 admin 权限的设备授权"],
  ])("names the current account management grant when the client lacks account methods (%s)", async (locale, hint) => {
    vi.stubEnv("RAMULUS_LOCALE", locale);
    try {
      const client = {} as HostClient;
      const { io } = makeIo();
      await expect(runAgentsLoginCommand(["codex"], client, io)).rejects.toThrow(hint);
      await expect(runAgentsSwitchAccountCommand(["codex", "new"], client, io)).rejects.toThrow(hint);
      await expect(runAgentsLogoutCommand(["codex"], client, io)).rejects.toThrow(hint);
      await expect(runAgentsProfilesCommand(["list"], client, io)).rejects.toThrow(hint);
      await expect(runVaultCommand(["list"], client, io)).rejects.toThrow(hint);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("keeps legacy acknowledgements, contradictions and missing receipts distinct from confirmation", async () => {
    const snap = actionSnapshot();
    const actual = { ...snap.executors[0]!.auth!.accounts[0]!, id: "other\nlogin" };
    const client = {
      snapshot: async () => snap,
      agentAuth: {
        confirmLogin: vi.fn(),
        switchAccount: vi
          .fn()
          .mockImplementationOnce(loginReply({ ok: true }))
          .mockImplementationOnce(loginReply({ ok: false, readback: "mismatch", actual }))
          .mockImplementationOnce(loginReply("lost")),
        logout: vi.fn(loginReply({ ok: true, readback: "observed" })),
      },
    } as unknown as HostClient;
    const legacy = makeIo();
    await runAgentsSwitchAccountCommand(["codex", "new", "--json"], client, legacy.io);
    expect(legacy.exitCode()).toBe(6);
    expect(JSON.parse(legacy.logs[0]!)).toEqual({
      ok: false,
      readback: "unknown",
      commandId: expect.stringMatching(/^account-c-/),
      loginReference: expect.stringMatching(/^[A-Za-z0-9_-]+$/),
      nextAction: expect.stringContaining("--login-reference"),
    });
    expect(legacy.errors.join("")).toContain("CLI");
    const changed = makeIo();
    await runAgentsSwitchAccountCommand(["codex", "new"], client, changed.io);
    expect(changed.exitCode()).toBe(1);
    expect(changed.errors[0]).toContain("other\\u000alogin");
    expect(changed.errors[0]).toContain("executors refresh codex");
    expect(changed.logs).toHaveLength(1);
    expect(changed.logs[0]).toContain("CLI");
    const lost = makeIo();
    await runAgentsSwitchAccountCommand(["codex", "new", "--json"], client, lost.io);
    expect(lost.exitCode()).toBe(6);
    expect(JSON.parse(lost.logs[0]!)).toMatchObject({
      ok: false,
      readback: "unknown",
      commandId: expect.stringMatching(/^account-c-/),
      nextAction: expect.stringContaining("--login-reference"),
    });
    expect(lost.logs.join("")).not.toContain("synthetic-private");
    const logout = makeIo();
    await runAgentsLogoutCommand(["codex", "--json"], client, logout.io);
    expect(JSON.parse(logout.logs[0]!)).toEqual({
      ok: true,
      readback: "observed",
      commandId: expect.stringMatching(/^account-c-/),
    });
    expect(client.agentAuth!.logout).toHaveBeenCalledWith(
      "codex",
      "openai",
      "acct-1",
      null,
      expect.objectContaining({ expectedBindingRevision: null, activeAccountId: "acct-1" }),
      writeOptions,
    );
  });

  it("uses the isolated default and carries both identities and revisions through switch and logout", async () => {
    const snap = actionSnapshot();
    const active = snap.executors[0]!.auth!.accounts[0]!;
    snap.agentProfiles = [
      {
        id: "work",
        executor: "codex",
        name: "Work",
        mode: "managed",
        configRevision: "v2",
        directory: "/work",
        clonedFromDefault: false,
        envOverrides: {},
        createdAt: 1,
        updatedAt: 2,
        lastAccountSummary: { ...active, source: "isolated_profile" },
      },
    ];
    snap.executorBindings = [
      {
        id: "binding",
        executor: "codex",
        scope: { kind: "executor_default" },
        target: { kind: "isolated_profile", profileId: "work" },
        envOverrides: {},
        customBinary: null,
        updatedAt: 4,
      },
    ];
    const logout = vi.fn(loginReply({ ok: false, readback: "unknown" }));
    const switchAccount = vi.fn(loginReply({ ok: true, readback: "observed" }));
    const client = {
      snapshot: async () => snap,
      agentAuth: { confirmLogin: vi.fn(), logout, switchAccount },
    } as unknown as HostClient;
    const io = makeIo();
    await runAgentsLogoutCommand(["codex"], client, io.io);
    expect(io.exitCode()).toBe(6);
    expect(io.errors[0]).toContain("--login-reference");
    expect(io.errors[0]).not.toContain("probe work");
    expect(io.logs).toEqual([]);
    const review = {
      activeAccountId: "acct-1",
      activeProvider: "openai",
      expectedBindingRevision: 4,
      expectedProfileRevision: "v2",
      expectedCredentialRevision: null,
      organizationId: "original-org",
      workspaceAccountId: "original-team",
    };
    expect(logout).toHaveBeenCalledWith(
      "codex",
      "openai",
      "acct-1",
      "work",
      {
        ...review,
        targetOrganizationId: "original-org",
        targetWorkspaceAccountId: "original-team",
      },
      writeOptions,
    );
    await runAgentsSwitchAccountCommand(["codex", "new", "--organization", "org"], client, makeIo().io);
    expect(switchAccount).toHaveBeenCalledWith(
      "codex",
      {
        accountId: "new",
        provider: "openai",
        profileId: "work",
        organizationId: "org",
        workspaceAccountId: "team",
        expectedActiveAccountId: "acct-1",
        expectedActiveProvider: "openai",
        expectedActiveOrganizationId: "original-org",
        expectedActiveWorkspaceAccountId: "original-team",
        review,
      },
      writeOptions,
    );
    active.workspaceAccountId = "other";
    await expect(runAgentsLogoutCommand(["codex"], client, io.io)).rejects.toMatchObject({ code: "account_changed" });
    snap.agentProfiles[0]!.loginUnconfirmed = true;
    await expect(runAgentsLogoutCommand(["codex", "--profile", "work"], client, io.io)).rejects.toThrow();
    expect(logout).toHaveBeenCalledTimes(1);
  });

  it("rejects ambiguous, unsupported and conflicting targets before mutation", async () => {
    let snap = fakeSnapshot();
    const logout = vi.fn();
    const switchAccount = vi.fn();
    const client = {
      snapshot: async () => snap,
      agentAuth: { confirmLogin: vi.fn(), logout, switchAccount },
    } as unknown as HostClient;
    const run = (...args: string[]) => runAgentsLogoutCommand(["codex", ...args], client, makeIo().io);
    await expect(run()).rejects.toMatchObject({ code: "unsupported" });
    snap = actionSnapshot();
    await expect(run("--profile", "deleted")).rejects.toThrow();
    await expect(run("--profile", "")).rejects.toThrow();
    await expect(run("--profile", "work", "--profile", "other")).rejects.toThrow();
    await expect(run("openai", "--provider", "other")).rejects.toThrow();
    await expect(run("--account-id", "new")).rejects.toThrow();
    await expect(run("--workspace-account", "other")).rejects.toThrow();
    const auth = snap.executors[0]!.auth!;
    auth.accounts[1]!.isActive = true;
    await expect(run()).rejects.toMatchObject({ code: "account_changed" });
    auth.accounts[1]!.isActive = false;
    auth.accounts[1]!.stableIdentity = false;
    await expect(runAgentsSwitchAccountCommand(["codex", "new"], client, makeIo().io)).rejects.toThrow();
    auth.accounts[1]!.stableIdentity = true;
    auth.accounts.push({ ...auth.accounts[1]!, workspaceAccountId: "different" });
    await expect(runAgentsSwitchAccountCommand(["codex", "new"], client, makeIo().io)).rejects.toThrow();
    expect(logout).not.toHaveBeenCalled();
    expect(switchAccount).not.toHaveBeenCalled();
  });

  it("targets the reviewed OpenCode connection even when a different one appears first", async () => {
    const snap = actionSnapshot();
    const exec = snap.executors[0]!;
    exec.id = "opencode";
    exec.auth!.topology = "multi-provider";
    exec.auth!.accounts[1]!.provider = "other";
    exec.auth!.accounts.reverse();
    const logout = vi.fn(loginReply({ ok: true, readback: "observed" }));
    const client = {
      snapshot: async () => snap,
      agentAuth: { confirmLogin: vi.fn(), logout },
    } as unknown as HostClient;
    const listed = makeIo();
    await runAgentsAccountsCommand(["opencode", "--json"], client, listed.io);
    expect(JSON.parse(listed.logs[0]!)[0].activeAccountId).toBe("acct-1");
    await runAgentsLogoutCommand(["opencode"], client, makeIo().io);
    expect(logout).toHaveBeenLastCalledWith("opencode", "openai", "acct-1", null, expect.any(Object), writeOptions);
    await runAgentsLogoutCommand(["opencode", "other", "--account-id", "new"], client, makeIo().io);
    expect(logout).toHaveBeenLastCalledWith(
      "opencode",
      "other",
      "new",
      null,
      expect.objectContaining({ activeAccountId: "acct-1", targetWorkspaceAccountId: "team" }),
      writeOptions,
    );
  });

  it("handles only the reviewed Magpie binding and requires confirmation of its local scope", async () => {
    const snap = actionSnapshot();
    const exec = snap.executors[0]!;
    exec.id = "factory-droid";
    exec.auth!.state = "unauthenticated";
    snap.executorBindings = [
      {
        id: "gateway",
        executor: exec.id,
        scope: { kind: "executor_default" },
        target: { kind: "host_credential", credentialId: "cred-gw" },
        envOverrides: {},
        customBinary: null,
        updatedAt: 7,
      },
    ];
    snap.vaultCredentials = [
      { id: "cred-gw", provider: "magpie", kind: "custom_gateway", configRevision: "v3" } as HostCredential,
    ];
    const logout = vi
      .fn()
      .mockImplementationOnce(loginReply({ ok: true, readback: "observed", localOnly: true }))
      .mockImplementationOnce(loginReply({ ok: true, readback: "observed" }));
    const client = {
      snapshot: async () => snap,
      agentAuth: { confirmLogin: vi.fn(), logout },
    } as unknown as HostClient;
    const io = makeIo();
    const run = (...args: string[]) => runAgentsLogoutCommand([exec.id, "magpie", ...args], client, io.io);
    await expect(run("--account-id", "other")).rejects.toThrow();
    exec.auth!.accounts[0]!.provider = "magpie";
    await expect(run()).rejects.toThrow();
    exec.auth!.accounts = [];
    expect(logout).not.toHaveBeenCalled();
    await run();
    expect(logout).toHaveBeenCalledWith(
      exec.id,
      "magpie",
      "cred-gw",
      null,
      expect.objectContaining({
        expectedBindingRevision: 7,
        expectedCredentialRevision: "v3",
        activeAccountId: "cred-gw",
      }),
      writeOptions,
    );
    expect(io.logs[0]).toContain("Magpie");
    expect(io.logs[0]).toContain("Host");
    await run("--json");
    expect(io.exitCode()).toBe(6);
    expect(JSON.parse(io.logs[1]!)).toMatchObject({ ok: false, readback: "unknown" });
  });

  it("prints accounts in text and JSON formats", async () => {
    const client = { snapshot: vi.fn(async () => fakeSnapshot()) } as unknown as HostClient;

    const text = makeIo();
    await runAgentsAccountsCommand([], client, text.io);
    expect(text.logs.join("\n")).toContain("Alice (Pro)");
    expect(text.logs.join("\n")).toContain("5h 42%");

    const json = makeIo();
    await runAgentsAccountsCommand(["codex", "--json"], client, json.io);
    const parsed = JSON.parse(json.logs.join("\n")) as Array<{ executor: string; authState: string }>;
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toMatchObject({ executor: "codex", authState: "authenticated" });
  });

  it("uses the advertised local Magpie URL and keeps optional Factory login input out of the report", async () => {
    const snapshot = fakeSnapshot();
    const exec = snapshot.executors[0]!;
    exec.id = "factory-droid";
    const baseUrl = "http://127.0.0.1:3425/v1";
    exec.auth!.methods = [
      {
        id: "magpie_gateway",
        description: "Use local models",
        label: "Magpie",
        provider: "magpie",
        channel: "api_key",
        recommendedForLocal: false,
        recommendedForRemote: false,
        remoteCompatible: true,
        fields: [
          { key: "baseUrl", kind: "url", label: "URL", required: true, defaultValue: baseUrl },
          { key: "factoryApiKey", kind: "secret", label: "Factory", required: false },
        ],
      },
    ];
    const start = vi.fn(async () => ({ state: "succeeded", requiresLogin: true, modelCount: 3 }));
    const client = { snapshot: async () => snapshot, agentAuth: { start } } as unknown as HostClient;
    const out = makeIo("fk-fixture-secret");
    const args = ["factory-droid", "--method", "magpie_gateway"];
    await runAgentsLoginCommand(args, client, out.io);
    expect(start).toHaveBeenLastCalledWith(expect.objectContaining({ inputs: { baseUrl } }));
    await runAgentsLoginCommand([...args, "--secret-stdin"], client, out.io);
    expect(start).toHaveBeenLastCalledWith(
      expect.objectContaining({ inputs: { baseUrl, factoryApiKey: "fk-fixture-secret" } }),
    );
    expect(out.logs.join(" ")).toContain("Factory Droid");
    expect(out.logs.join(" ")).not.toContain("fk-fixture-secret");
  });

  it("resumes an interrupted device login by session ID without creating another session or replaying a terminal code", async () => {
    const current = {
      executor: "codex",
      id: "auth-resume",
      deviceCode: { verificationUrl: "https://example.invalid", userCode: "private-device-code" },
      state: "awaiting_device_code",
    };
    const get = vi
      .fn()
      .mockResolvedValueOnce(current)
      .mockResolvedValue({ ...current, state: "succeeded" });
    const auth = {
      get,
      start: vi.fn(),
      events: vi.fn(async function* (): AsyncGenerator<AuthSessionEvent> {
        yield { type: "auth.state", session: current as AuthSessionView };
        throw new Error("stream interrupted");
      }),
    };
    const client = { agentAuth: auth } as unknown as HostClient;
    const first = makeIo();
    await runAgentsLoginCommand(["codex", "--resume", current.id], client, first.io);
    expect(get).toHaveBeenCalledTimes(2);
    expect(first.exitCode()).toBe(0);
    const second = makeIo();
    await runAgentsLoginCommand(["codex", "--resume", current.id], client, second.io);
    expect(second.logs.join(" ")).not.toContain("private-device-code");
    expect(auth.start).not.toHaveBeenCalled();
    expect(auth.events).toHaveBeenCalledTimes(1);
    await expect(runAgentsLoginCommand(["claude", "--resume", current.id], client, second.io)).rejects.toThrow();
  });

  it("streams device code auth session events until succeeded", async () => {
    const initial: AuthSessionView = {
      id: "auth-1",
      executor: "codex",
      profileId: null,
      methodId: "chatgpt_device",
      channel: "protocol_device_code",
      state: "awaiting_device_code",
      browserUrl: null,
      deviceCode: { verificationUrl: "https://auth.example.invalid/device", userCode: "ABCD-1234", expiresAt: null },
      detectedAssist: null,
      account: null,
      modelCount: null,
      error: null,
      createdAt: 1,
      updatedAt: 1,
    };
    const done: AuthSessionView = {
      ...initial,
      state: "succeeded",
      account: {
        id: "a1",
        provider: "openai",
        source: "native_store",
        authKind: "subscription_oauth",
        status: "active",
        email: "alice@example.com",
        displayName: "Alice",
        orgOrWorkspace: null,
        plan: "Pro",
        endpoint: null,
        expiresAt: null,
        rateLimits: null,
        isActive: true,
      },
      modelCount: 5,
    };
    const client = {
      snapshot: vi.fn(async () => fakeSnapshot()),
      agentAuth: {
        start: vi.fn(async () => initial),
        async *events(): AsyncGenerator<AuthSessionEvent> {
          yield { type: "auth.state", session: done };
        },
        cancel: vi.fn(),
      },
    } as unknown as HostClient;

    const prevLocale = process.env.RAMULUS_LOCALE;
    process.env.RAMULUS_LOCALE = "en";
    try {
      const out = makeIo();
      await runAgentsLoginCommand(["codex"], client, out.io);
      expect(out.logs.join("\n")).toContain("ABCD-1234");
      expect(out.logs.join("\n")).toContain("signed in");
      expect(out.exitCode()).toBe(0);

      process.env.RAMULUS_LOCALE = "zh-CN";
      const outZh = makeIo();
      await runAgentsLoginCommand(["codex"], client, outZh.io);
      expect(outZh.logs.join("\n")).toContain("登录成功");
      expect(outZh.exitCode()).toBe(0);
    } finally {
      if (prevLocale === undefined) delete process.env.RAMULUS_LOCALE;
      else process.env.RAMULUS_LOCALE = prevLocale;
    }
  });

  it("reads vault secrets strictly from stdin, never echoes plaintext, and surfaces 409 credential_in_use", async () => {
    const secret = "sk-live-never-echo-this-secret-9999";
    const created: HostCredential = {
      id: "cred-1",
      label: "Primary Key",
      kind: "api_key",
      provider: "openai",
      hint: "sk-l…9999",
      baseUrl: null,
      region: null,
      headerNames: [],
      verifyStatus: "unverified",
      lastVerifiedAt: null,
      lastVerifyError: null,
      usedBy: [],
      createdAt: 1,
      updatedAt: 1,
    };
    const remove = vi.fn(async (_id: string, opts?: { force?: boolean }) => {
      if (!opts?.force) {
        throw new HostRequestError(409, "credential_in_use", "in use", [
          { kind: "executor", id: "codex", label: "codex 默认" },
        ]);
      }
    });
    const client = {
      vault: {
        create: vi.fn(async () => created),
        status: vi.fn(async () => ({ state: "ready" })),
        remove,
      },
    } as unknown as HostClient;

    // Rejects plaintext secret in argv
    const bad = makeIo();
    await expect(
      runVaultCommand(["add", "--label", "Bad", "--provider", "openai", "--secret", secret], client, bad.io),
    ).rejects.toThrow("--secret-stdin");

    // Reads from stdin & prints only redacted hint
    const ok = makeIo(`${secret}\n`);
    await runVaultCommand(["add", "--label", "Primary Key", "--provider", "openai", "--secret-stdin"], client, ok.io);
    expect(client.vault?.create).toHaveBeenCalledWith(
      expect.objectContaining({ label: "Primary Key", provider: "openai", secrets: { apiKey: secret } }),
    );
    expect(ok.logs.join("\n")).toContain("sk-l…9999");
    expect(ok.logs.join("\n")).not.toContain(secret);

    // 409 credential_in_use prints refs & sets exitCode=1; --force succeeds
    const blocked = makeIo();
    await runVaultCommand(["remove", "cred-1"], client, blocked.io);
    expect(blocked.exitCode()).toBe(1);
    expect(blocked.errors.join("\n")).toContain("codex 默认");

    const forced = makeIo();
    await expect(runVaultCommand(["remove", "cred-1", "--force"], client, forced.io)).rejects.toThrow(
      "--review-version",
    );
    await runVaultCommand(["remove", "cred-1", "--force", "--review-version", "a".repeat(64)], client, forced.io);
    expect(forced.exitCode()).toBe(0);
    expect(remove).toHaveBeenLastCalledWith("cred-1", { force: true, referenceVersion: "a".repeat(64) });
  });
});
