import {
  type AccountPool,
  type AccountSummary,
  type AgentProfile,
  type ExecutorBinding,
  type ProfileProbeResult,
  previewAccountPool,
  quotaHeadroom,
  type RateLimitSummary,
  UsageExecutorQuota,
} from "@ramulus/core";
import { describe, expect, it, vi } from "vitest";
import { AccountPoolService } from "../agents/account-pools.ts";
import { ProfileService } from "../agents/profiles.ts";
import type { SecretVault } from "../security/vault.ts";
import type { Db } from "../storage/db.ts";
import type { Repo } from "../storage/repo.ts";
import type { Executors } from "./agents/executors.ts";
import { UsageAnalyticsService } from "./usage.ts";

function limits(usedPercent: number, subject?: string): RateLimitSummary {
  return {
    ...(subject ? { accountId: subject } : {}),
    ordinaryUsageAllowed: true,
    spendControlReached: null,
    updatedAt: 1000,
    windows: [{ id: "5h", label: "5h", usedPercent, resetsAt: null }],
  };
}

function deferredRead() {
  let resolve!: (value: RateLimitSummary) => void;
  const promise = new Promise<RateLimitSummary>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture() {
  const account = (id: string): AccountSummary => ({
    id,
    provider: "openai",
    source: "native_store",
    authKind: "subscription_oauth",
    isActive: true,
    status: "active",
    stableIdentity: true,
    organizationId: "org",
    email: "same@example.invalid",
    displayName: null,
    orgOrWorkspace: null,
    plan: null,
    endpoint: null,
    expiresAt: null,
    rateLimits: null,
  });
  const login = (id: string) => ({
    activeAccountId: id,
    state: "authenticated",
    accounts: [account(id)],
    lastCheckedAt: 1000,
  });
  let auth = login("A");
  const bindings: ExecutorBinding[] = [];
  const profiles: AgentProfile[] = [];
  const probeProfile = vi.fn(async (): Promise<ProfileProbeResult> => ({ state: "unknown", account: null }));
  const read = vi.fn(
    async (env: NodeJS.ProcessEnv): Promise<RateLimitSummary | null> =>
      limits(env.CODEX_HOME ? 50 : auth.activeAccountId === "A" ? 21 : 87),
  );
  let now = 1000;
  const emitProfilesUpdated = vi.fn();
  const repo = {
    agentProfiles: () => structuredClone(profiles),
    agentProfile: (id: string) => structuredClone(profiles.find((profile) => profile.id === id)),
    executorBindings: () => bindings,
    vaultCredentials: () => [],
    getKv: () => null,
    workspace: () => null,
    write: (write: () => void) => write(),
    saveAgentProfile: (profile: AgentProfile) => {
      profiles[profiles.findIndex((item) => item.id === profile.id)] = profile;
    },
    emitProfilesUpdated,
  } as unknown as Repo;
  const publish = vi.fn((updates: Parameters<Executors["publishQuotaObservations"]>[0]) => {
    const previous = auth;
    const update = updates.get("codex")!;
    auth = {
      ...auth,
      accounts: auth.accounts.map((item) =>
        item === update.account ? { ...item, rateLimits: update.rateLimits, status: update.status } : item,
      ),
    };
    return new Map([[previous, auth]]);
  });
  const executors = {
    runtimeEnv: () => ({ RAMULUS_DISABLE_LOCAL_DISCOVERY: "1" }),
    list: () => [{ id: "codex", name: "Codex", readiness: { status: "ready" }, auth }],
    info: () => ({ auth }),
    adapter: () => ({ auth: { readRateLimits: read, probeProfile } }),
    publishQuotaObservations: publish,
  } as unknown as Executors;
  const usage = new UsageAnalyticsService({
    now: () => now,
    db: { stmt: () => ({ all: () => [] }) } as unknown as Db,
    enableNativeScan: false,
    repo,
    executors,
  });
  const select = (id: string) => {
    auth = login(id);
  };
  const observe = async (refresh = false) => {
    const rows = await usage.getQuotas(undefined, refresh);
    expect(rows).toHaveLength(1);
    return UsageExecutorQuota.parse(rows[0]);
  };
  return {
    usage,
    observe,
    probeProfile,
    read,
    select,
    profiles,
    bindings,
    account,
    active: () => auth,
    repo,
    executors,
    publish,
    emitProfilesUpdated,
    now: () => now,
    advance: () => ++now,
  };
}

function poolFixture() {
  const f = fixture();
  const pool: AccountPool = {
    id: "team",
    configRevision: "team-rev",
    executor: "codex",
    name: "Team",
    createdAt: 1,
    updatedAt: 1,
    strategy: "priority",
    maxSwitchesPerTurn: 1,
    autoSwitchOnRateLimit: false,
    autoSwitchOnAuthFailure: false,
    members: ["one", "two"].map((id, priority) => ({
      id,
      priority,
      enabled: true,
      target: { kind: "isolated_profile", profileId: id },
    })),
  };
  for (const id of ["one", "two"]) {
    f.profiles.push({
      id,
      executor: "codex",
      name: id,
      mode: "managed",
      directory: `/test/${id}`,
      clonedFromDefault: false,
      envOverrides: {},
      createdAt: 1,
      updatedAt: 1,
      configRevision: `rev-${id}`,
      lastAccountSummary: {
        ...f.account(id),
        source: "isolated_profile",
        rateLimits: { ...limits(61, id), updatedAt: 900 },
      },
    });
  }
  f.bindings.push({
    id: "default",
    executor: "codex",
    scope: { kind: "executor_default" },
    target: { kind: "account_pool", poolId: pool.id },
    customBinary: null,
    envOverrides: {},
    updatedAt: 1,
  });
  f.repo.accountPool = () => pool;
  const profileService = new ProfileService("/test", f.repo, f.executors, {}, null, (id) =>
    f.usage.beginProfileQuotaProbe(id),
  );
  const service = new AccountPoolService({
    repo: f.repo,
    executors: f.executors,
    profiles: profileService,
    vault: {} as SecretVault,
    now: f.now,
  });
  const selection = (model?: string) => {
    const preview = previewAccountPool(pool, {
      now: f.now(),
      profile: (id) => f.repo.agentProfile(id),
      credential: () => null,
      model,
    });
    const result = service.selectMember(pool.id, { model });
    return [preview.selected?.member.id, result?.kind === "selected" ? result.member.id : undefined];
  };
  return { ...f, selection, profileService, pool, service, first: () => f.profiles[0]!.lastAccountSummary! };
}

describe("usage quota publishing", () => {
  it("reports a default pool's profile once and keeps other logins in its directory private to that profile", async () => {
    const { usage, active, profiles, account } = poolFixture();
    active().activeAccountId = "one";
    active().accounts = [
      profiles[0]!.lastAccountSummary!,
      { ...account("other"), source: "isolated_profile", isActive: false },
    ];
    const rows = await usage.getQuotas();
    expect(rows.map((row) => row.profileId).sort()).toEqual(["one", "two"]);
    expect(rows.some((row) => row.nativeAccountId)).toBe(false);
  });

  it("publishes the same profile observations for preview and allocation, including model-specific recovery", async () => {
    const { usage, read, selection, first, emitProfilesUpdated, advance, profiles } = poolFixture();
    expect(selection()).toEqual(["one", "one"]);
    const exhausted = limits(100, "one");
    exhausted.windows[0]!.scope = "ordinary";
    exhausted.windows.push({ ...exhausted.windows[0]!, id: "spark", modelFamily: "spark", usedPercent: 10 });
    read.mockImplementation(async (env) => (env.CODEX_HOME === "/test/one" ? exhausted : limits(55, "two")));
    const [a, b] = await Promise.all([usage.getQuotas(undefined, true), usage.getQuotas(undefined, true)]);
    expect(a).toEqual(b);
    expect(read).toHaveBeenCalledTimes(2);
    expect(emitProfilesUpdated).toHaveBeenCalledTimes(1);
    expect(first().status).toBe("active");
    expect(selection()).toEqual(["two", "two"]);
    expect(selection("spark")).toEqual(["one", "one"]);
    expect(profiles[0]).toMatchObject({ configRevision: "rev-one", updatedAt: 1 });
    await usage.getQuotas();
    expect(read).toHaveBeenCalledTimes(2);
    exhausted.updatedAt = advance();
    await usage.getQuotas(undefined, true);
    expect(emitProfilesUpdated).toHaveBeenCalledTimes(1);
    expect(first().rateLimits?.updatedAt).toBe(exhausted.updatedAt);
    exhausted.updatedAt = advance();
    exhausted.windows[0]!.usedPercent = 11;
    const report = await usage.getSummary("7d", { refresh: true });
    expect(report.quotas.find((row) => row.profileId === "one")?.windows[0]?.usedPercent).toBe(11);
    expect(selection()).toEqual(["one", "one"]);
    expect(emitProfilesUpdated).toHaveBeenCalledTimes(2);
  });

  it("keeps a failed read stale with the prior time and never promotes a retained full window to exhaustion", async () => {
    const { usage, read, first, selection, emitProfilesUpdated } = poolFixture();
    read.mockResolvedValueOnce(limits(100, "one"));
    await usage.getQuotas(undefined, true);
    expect(selection()).toEqual(["two", "two"]);
    for (const result of [null, { ...limits(100), stale: true }, limits(100, "unrelated")]) {
      read.mockResolvedValueOnce(result);
      const rows = await usage.getQuotas(undefined, true);
      expect(rows.find((row) => row.profileId === "one")?.stale).toBe(true);
      expect(first().rateLimits).toMatchObject({ accountId: "one", updatedAt: 1000, stale: true });
      expect(quotaHeadroom(first().rateLimits, 1000)).toMatchObject({
        expired: true,
        exhausted: false,
        remaining: null,
      });
      expect(selection()).toEqual(["two", "two"]);
    }
    expect(emitProfilesUpdated).toHaveBeenCalledTimes(2);
    read.mockResolvedValueOnce(limits(8, "one"));
    await usage.getQuotas(undefined, true);
    expect(selection()).toEqual(["one", "one"]);
  });

  it("requires a confirmed recovery after a global refusal and ignores an older upstream snapshot", async () => {
    const { usage, read, first, selection, emitProfilesUpdated } = poolFixture();
    const refresh = async (value: RateLimitSummary) => {
      read.mockResolvedValueOnce(value);
      return (await usage.getQuotas(undefined, true)).find((row) => row.profileId === "one");
    };
    await refresh({ ...limits(19, "one"), ordinaryUsageAllowed: false });
    expect(first().status).toBe("rate_limited");
    expect(selection("spark")).toEqual(["two", "two"]);
    await refresh({ ...limits(5, "one"), updatedAt: 999 });
    expect(emitProfilesUpdated).toHaveBeenCalledTimes(1);
    expect(first().rateLimits?.stale).toBeUndefined();
    expect(await refresh({ ...limits(5, "one"), ordinaryUsageAllowed: null })).toMatchObject({
      stale: true,
      readError: "unavailable",
      updatedAt: 1000,
      windows: [{ usedPercent: 19 }],
    });
    expect(first().rateLimits).toMatchObject({ stale: true, ordinaryUsageAllowed: false });
    expect(first().status).toBe("rate_limited");
    await refresh(limits(8, "one"));
    expect(first().status).toBe("active");
    expect(selection()).toEqual(["one", "one"]);
  });

  it("keeps a newer Host observation if it changes while a read is waiting for authorization", async () => {
    const { usage, read, first, selection } = poolFixture();
    read.mockResolvedValueOnce(limits(15, "one"));
    const rows = await usage.getQuotas(undefined, true, "check", false, async () => {
      first().rateLimits = limits(100, "one");
      return true;
    });
    expect(rows.find((row) => row.profileId === "one")?.windows[0]?.usedPercent).toBe(100);
    expect(selection()).toEqual(["two", "two"]);
  });

  it.each(["profile", "usage"] as const)("keeps the later observation when the %s read returns last", async (late) => {
    const { usage, read, probeProfile, profileService, profiles, first, selection } = poolFixture();
    const pending = deferredRead();
    const original = structuredClone(first());
    const profileRead = () => profileService.probe("one", undefined, { force: true });
    const usageRead = () => usage.getQuotas(undefined, true);
    // Both readings have the same timestamp. Arrival order cannot break the tie.
    probeProfile.mockImplementationOnce(async () => ({
      state: "authenticated",
      account: {
        ...original,
        rateLimits: late === "profile" ? await pending.promise : limits(100, "one"),
      },
    }));
    read.mockImplementationOnce(async () => (late === "usage" ? pending.promise : limits(100, "one")));
    const older = late === "profile" ? profileRead() : usageRead();
    await (late === "profile" ? usageRead() : profileRead());
    expect(selection()).toEqual(["two", "two"]);
    const latest = structuredClone(profiles[0]);
    pending.resolve(limits(61, "one"));
    await older;
    expect(profiles[0]).toEqual(latest);
    expect(first().rateLimits?.windows[0]?.usedPercent).toBe(100);
    expect(selection()).toEqual(["two", "two"]);
    expect((await usage.getQuotas()).find((row) => row.profileId === "one")?.windows[0]?.usedPercent).toBe(100);
  });

  it("prevents a slower profile probe from changing generation while a newer read still awaits permission", async () => {
    const { usage, read, probeProfile, profileService, first, profiles, selection } = poolFixture();
    const pending = deferredRead();
    const previous = structuredClone(first());
    probeProfile.mockImplementationOnce(async () => ({
      state: "authenticated",
      account: { ...previous, rateLimits: await pending.promise },
    }));
    const old = profileService.probe("one");
    read.mockResolvedValueOnce({ ...limits(61, "one"), ordinaryUsageAllowed: false });
    await usage.getQuotas(undefined, true, "owner", false, async () => {
      pending.resolve(limits(5, "one"));
      expect((await old).account).toEqual(previous);
      expect(profiles[0]?.updatedAt).toBe(1);
      return true;
    });
    expect(first().status).toBe("rate_limited");
    expect(selection("spark")).toEqual(["two", "two"]);
  });

  it("orders native member probes with Usage, including A → B → A and a same-clock refresh", async () => {
    const { usage, active, observe, select, publish, read, account, now } = fixture();
    const candidate = { ...account("A"), rateLimits: limits(100, "A") };
    const start = () => usage.beginNativeQuotaProbe("codex")!;
    const beforeLogin = start();
    select("B");
    select("A");
    expect(beforeLogin.publish(candidate, now())).toBe(false);
    const beforeUsage = start();
    await observe(true);
    expect(beforeUsage.publish(candidate, now())).toBe(false);
    expect(active().accounts[0]?.rateLimits?.windows[0]?.usedPercent).toBe(21);
    const delayed = deferredRead();
    read.mockImplementationOnce(() => delayed.promise);
    const older = observe(true);
    const beforeMember = start();
    expect(start().publish(candidate, now())).toBe(true);
    expect(beforeMember.publish({ ...candidate, rateLimits: limits(4, "A") }, now())).toBe(false);
    delayed.resolve(limits(6, "A"));
    expect((await older).windows[0]?.usedPercent).toBe(100);
    expect((await observe()).windows[0]?.usedPercent).toBe(100);
    expect(read).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(active().accounts[0]?.status).toBe("active");
  });

  it.each(["success", "failure"] as const)(
    "ignores a late member %s after a newer profile quota denial",
    async (outcome) => {
      const { service, pool, usage, read, probeProfile, first, repo, selection, emitProfilesUpdated } = poolFixture();
      const pending = deferredRead();
      const original = structuredClone(first());
      repo.saveAccountPoolMemberHealth = vi.fn();
      probeProfile.mockImplementationOnce(async () => {
        const rateLimits = await pending.promise;
        if (outcome === "failure") throw new Error("old read failed");
        return { state: "authenticated", account: { ...original, rateLimits } };
      });
      const older = service.probeAll(pool.id, undefined, { memberId: "one", expectedRevision: pool.configRevision });
      expect(probeProfile).toHaveBeenCalledTimes(1);
      read.mockResolvedValueOnce({ ...limits(61, "one"), ordinaryUsageAllowed: false });
      await usage.getQuotas(undefined, true);
      pending.resolve(limits(20, "one"));
      await older;
      expect(first().status).toBe("rate_limited");
      expect(first().rateLimits?.ordinaryUsageAllowed).toBe(false);
      expect(repo.saveAccountPoolMemberHealth).not.toHaveBeenCalled();
      expect(emitProfilesUpdated).toHaveBeenCalledTimes(1);
      expect(selection("spark")).toEqual(["two", "two"]);
    },
  );

  it("tracks a single shared login behind a default pool and fences a changed pool revision", () => {
    const { usage, pool, account, active, now } = poolFixture();
    expect(usage.beginNativeQuotaProbe("codex")).toBeUndefined();
    pool.members = [{ id: "native", target: { kind: "native_default" }, enabled: true, priority: 0 }];
    const old = usage.beginNativeQuotaProbe("codex")!;
    pool.configRevision = "replaced";
    const current = { ...account("A"), rateLimits: limits(100, "A") };
    expect(old.publish(current, now())).toBe(false);
    expect(usage.beginNativeQuotaProbe("codex")!.publish(current, now())).toBe(true);
    expect(active().accounts[0]?.rateLimits).toEqual(current.rateLimits);
  });

  it("refuses unrelated, delayed, stale or unconfirmed native member evidence", () => {
    const { usage, active, account, publish, now } = fixture();
    const denied = { ...limits(100, "A"), ordinaryUsageAllowed: false };
    Object.assign(active().accounts[0]!, { status: "rate_limited", rateLimits: denied });
    for (const value of [
      limits(3, "B"),
      { ...limits(3), updatedAt: 999 },
      { ...limits(3), updatedAt: 1001 },
      { ...limits(3), stale: true },
      { ...limits(3), ordinaryUsageAllowed: null },
    ]) {
      const check = usage.beginNativeQuotaProbe("codex")!;
      expect(check.publish({ ...account("A"), rateLimits: value }, now())).toBe(false);
    }
    const check = usage.beginNativeQuotaProbe("codex")!;
    expect(check.publish({ ...account("A"), organizationId: "other", rateLimits: limits(3) }, now())).toBe(false);
    expect(publish).not.toHaveBeenCalled();
    expect(active().accounts[0]).toMatchObject({ status: "rate_limited", rateLimits: denied });
  });

  it("keeps a current model window when a different lane resets during the read", async () => {
    const { usage, read, selection, advance, first, now } = poolFixture();
    const value = limits(100, "one");
    value.windows[0]!.scope = "ordinary";
    value.windows[0]!.resetsAt = 1001;
    value.windows.push({ id: "spark", label: "Spark", modelFamily: "spark", usedPercent: 100, resetsAt: 2000 });
    read.mockResolvedValueOnce(value);
    await usage.getQuotas(undefined, true, "owner", false, async () => {
      advance();
      return true;
    });
    expect(quotaHeadroom(first().rateLimits, now())).toMatchObject({ expired: true, exhausted: false });
    expect(quotaHeadroom(first().rateLimits, now(), "spark")).toMatchObject({ expired: false, exhausted: true });
    expect(selection("spark")).toEqual(["two", "two"]);
  });

  it("fences a slower grant, a replaced profile and a revoked authorization before publishing", async () => {
    const { usage, read, first, profiles, selection, emitProfilesUpdated } = poolFixture();
    const old = deferredRead();
    read.mockImplementationOnce(() => old.promise);
    const late = usage.getQuotas(undefined, true, "other");
    read.mockResolvedValueOnce(limits(100, "one"));
    await usage.getQuotas(undefined, true, "current");
    old.resolve(limits(5, "one"));
    expect((await late).find((row) => row.profileId === "one")?.windows[0]?.usedPercent).toBe(100);
    expect(selection()).toEqual(["two", "two"]);
    read.mockResolvedValueOnce(limits(5, "one"));
    await usage.getQuotas(undefined, true, "changed", false, async () => {
      profiles[0]!.configRevision = "replacement";
      return true;
    });
    expect(first().rateLimits?.windows[0]?.usedPercent).toBe(100);
    read.mockResolvedValueOnce(limits(5, "one"));
    await expect(usage.getQuotas(undefined, true, "revoked", false, async () => false)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(selection()).toEqual(["two", "two"]);
    expect(emitProfilesUpdated).toHaveBeenCalledTimes(1);
  });

  it("publishes only to the selected native login and keeps its generation across quota-only updates", async () => {
    const { read, observe, active, publish, select } = fixture();
    const old = active();
    old.accounts[0]!.rateLimits = limits(61);
    read.mockResolvedValueOnce(limits(100));
    await observe(true);
    expect(active().accounts[0]?.rateLimits?.windows[0]?.usedPercent).toBe(100);
    expect(old.accounts[0]?.rateLimits?.windows[0]?.usedPercent).toBe(61);
    await observe();
    expect(read).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(1);
    const wait = deferredRead();
    read.mockImplementationOnce(() => wait.promise);
    const oldRead = observe(true);
    select("B");
    select("A");
    wait.resolve(limits(99, "A"));
    await oldRead;
    expect(active().accounts[0]?.rateLimits).toBeNull();
    expect(publish).toHaveBeenCalledTimes(1);
  });
});

describe("usage quota ownership", () => {
  it("shares one report across quota and summary reads for one grant and rejects another grant's selection", async () => {
    const fetchFn = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      Response.json({ object: "list", data: [{ provider: "codex", user: "example", windows: [{ used: 25 }] }] }),
    );
    const usage = new UsageAnalyticsService({
      db: { stmt: () => ({ all: () => [] }) } as unknown as Db,
      repo: {
        agentProfiles: () => [],
        executorBindings: () => [],
        vaultCredentials: () => [],
        getKv: () => null,
      } as unknown as Repo,
      env: { RAMULUS_ENABLE_LOCAL_DISCOVERY: "1" },
      enableNativeScan: false,
      fetchFn,
    });
    const read = (key: string, allow = true) => usage.getQuotas(undefined, false, key, allow);
    const [[one], combined, [two], [readonly]] = await Promise.all([
      read("one"),
      usage.getSummary("30d", {
        quotaAuthorizationKey: "one",
        allowQuotaRecheck: true,
        allowedWorkspaceIds: new Set(["workspace"]),
      }),
      read("two"),
      read("reader", false),
    ]);
    expect(combined.quotas).toEqual([one]);
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(readonly?.gateway?.recheckId).toBeUndefined();
    expect(one?.gateway?.recheckId).toBeTruthy();
    expect(two?.gateway?.recheckId).not.toBe(one?.gateway?.recheckId);
    const request = {
      gatewayKey: one!.gateway!.key,
      quotaId: one!.id,
      recheckId: one!.gateway!.recheckId!,
      authorize: () => true,
    };
    expect(await usage.recheckGatewayQuota(request, undefined, "two")).toBe("unsupported");
    expect(await usage.recheckGatewayQuota(request, undefined, "reader")).toBe("unsupported");
    expect(await usage.recheckGatewayQuota(request, undefined, "one")).toBe("requested");
    expect(await usage.recheckGatewayQuota({ ...request, recheckId: two!.gateway!.recheckId! }, undefined, "two")).toBe(
      "throttled",
    );
    usage.forgetQuotaAuthorization("one");
    expect(await usage.recheckGatewayQuota(request, undefined, "one")).toBe("unsupported");
    expect(fetchFn.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });

  it("keeps totals available when quota inventory fails, without swallowing cancellation", async () => {
    const usage = new UsageAnalyticsService({
      db: { stmt: () => ({ all: () => [] }) } as unknown as Db,
      repo: {
        agentProfiles: () => {
          throw Error("private inventory details");
        },
        getKv: () => null,
      } as unknown as Repo,
      env: { RAMULUS_DISABLE_LOCAL_DISCOVERY: "1" },
      enableNativeScan: false,
    });
    const result = await usage.getSummary("7d");
    expect(result).toMatchObject({ quotaReadFailed: true, quotas: [], totals: { turns: 0 } });
    expect(JSON.stringify(result)).not.toContain("private inventory details");
    await expect(usage.getSummary("7d", { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("shares same-login reads, isolates switches and reads the default profile exactly once in its directory", async () => {
    const { read, observe, select, profiles, bindings, account } = fixture();
    const [first, second] = await Promise.all([observe(), observe()]);
    expect(first).toMatchObject({ nativeAccountId: "A", windows: [{ usedPercent: 21 }] });
    expect(second).toEqual(first);
    expect(await observe()).toEqual(first);
    expect(read).toHaveBeenCalledTimes(1);
    select("B");
    expect(await observe()).toMatchObject({ nativeAccountId: "B", windows: [{ usedPercent: 87 }] });
    expect(read).toHaveBeenCalledTimes(2);
    await Promise.all([observe(true), observe(true)]);
    expect(read).toHaveBeenCalledTimes(3);
    profiles.push({
      id: "p",
      executor: "codex",
      name: "isolated",
      mode: "managed",
      directory: "/test/profile",
      clonedFromDefault: false,
      envOverrides: {},
      createdAt: 10,
      updatedAt: 10,
      configRevision: "one",
      lastAccountSummary: { ...account("isolated"), source: "isolated_profile" },
    });
    bindings.push({
      id: "b",
      executor: "codex",
      scope: { kind: "executor_default" },
      target: { kind: "isolated_profile", profileId: "p" },
      envOverrides: {},
      customBinary: null,
      updatedAt: 10,
    });
    select("isolated");
    read.mockClear();
    expect(await observe()).toMatchObject({ profileId: "p", configRevision: "one", windows: [{ usedPercent: 50 }] });
    expect(await observe(true)).toMatchObject({ profileAccountId: "isolated", windows: [{ usedPercent: 50 }] });
    expect(read.mock.calls.map(([env]) => env.CODEX_HOME)).toEqual(["/test/profile", "/test/profile"]);
    const waiting = deferredRead();
    read.mockImplementationOnce(() => waiting.promise);
    const old = observe(true);
    profiles[0]!.configRevision = "two";
    profiles[0]!.lastAccountSummary!.rateLimits = null;
    read.mockResolvedValueOnce(limits(60));
    await observe();
    waiting.resolve(limits(90));
    expect(await old).toMatchObject({ configRevision: "two", windows: [{ usedPercent: 60 }] });
    profiles[0]!.lastAccountSummary!.rateLimits = limits(99);
    select("different");
    expect(await observe()).toMatchObject({ readError: "identity_changed", windows: [] });
  });

  it("isolates grants, ignores unversioned seeds, and checks the bound account before probing", async () => {
    const { usage, read, bindings, active } = fixture();
    const byGrant = (id: string) => usage.getQuotas(undefined, false, id);
    const [a, b, c] = await Promise.all([byGrant("grant-1"), byGrant("grant-1"), byGrant("grant-2")]);
    expect(a).toEqual(b);
    expect(a).toEqual(c);
    expect(read).toHaveBeenCalledTimes(2);
    usage.seedExecutorRateLimit("codex", limits(99, "A"));
    expect((await byGrant("grant-1"))[0]?.windows[0]?.usedPercent).toBe(21);
    bindings.push({
      id: "b",
      executor: "codex",
      scope: { kind: "executor_default" },
      envOverrides: {},
      customBinary: null,
      target: { kind: "native_account", accountId: "A", organizationId: "different" },
      updatedAt: 1,
    });
    read.mockClear();
    expect((await byGrant("grant-1"))[0]?.windows).toEqual([]);
    expect(read).not.toHaveBeenCalled();
    bindings.length = 0;
    active().accounts[0]!.rateLimits = limits(99, "B");
    expect((await byGrant("grant-1"))[0]?.windows[0]?.usedPercent).toBe(21);
  });

  it("discards delayed A after B, A → B → A without an intermediate read, and a newer explicit read", async () => {
    const { read, observe, select } = fixture();
    for (const kind of ["switch", "return", "refresh"]) {
      select("A");
      const waiting = deferredRead();
      read.mockImplementationOnce(() => waiting.promise);
      const late = observe();
      if (kind !== "refresh") select("B");
      if (kind === "return") select("A");
      read.mockResolvedValueOnce(limits(66));
      const current = await observe(kind === "refresh");
      expect(current.windows[0]?.usedPercent).toBe(66);
      waiting.resolve(limits(21));
      expect(await late).toEqual(current);
      expect(await observe()).toEqual(current);
    }
    expect(read).toHaveBeenCalledTimes(6);
  });

  it("rejects conflicting subjects and ambiguous selection, and preserves stale values only on a transient failure", async () => {
    const { read, observe, active, usage, account } = fixture();
    await observe();
    read.mockRejectedValueOnce(new Error("private upstream failure"));
    const stale = await observe(true);
    expect(stale).toMatchObject({
      readError: "unavailable",
      updatedAt: 1000,
      stale: true,
      windows: [{ usedPercent: 21 }],
    });
    expect(JSON.stringify(stale)).not.toContain("private");
    for (const conflicting of [limits(98, "B"), { ...limits(98, "A"), organizationId: "other" }]) {
      read.mockResolvedValueOnce(conflicting);
      expect(await observe(true)).toMatchObject({ readError: "identity_changed", stale: true, windows: [] });
    }
    usage.seedExecutorRateLimit("codex", limits(99, "B"));
    usage.seedExecutorRateLimit("codex", limits(99));
    expect((await observe(true)).windows[0]?.usedPercent).toBe(21);
    active().accounts.push(account("B"));
    read.mockClear();
    const rows = await usage.getQuotas();
    expect(rows.every((row) => row.windows.length === 0)).toBe(true);
    expect(read).not.toHaveBeenCalled();
  });
});
