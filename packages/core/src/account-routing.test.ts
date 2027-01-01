import { describe, expect, it } from "vitest";
import {
  type AccountRoutingContext,
  accountQuotaDenied,
  isVerifiedMeteredCredential,
  planAccountPool,
  previewAccountPool,
  quotaHeadroom,
  verifiedNativePin,
} from "./account-routing.ts";
import {
  AccountPool,
  AccountPoolCreateInput,
  type AgentProfile,
  type HostCredential,
  probesSharedLogin,
  type RateLimitSummary,
} from "./accounts.ts";

function quota(...remaining: number[]): RateLimitSummary {
  return {
    updatedAt: 1000,
    spendControlReached: false,
    ordinaryUsageAllowed: true,
    windows: remaining.map((value, index) => ({
      id: String(index),
      label: String(index),
      usedPercent: 100 - value,
      resetsAt: 5000,
    })),
  };
}

function fixture() {
  const profiles = ["C", "D"].map(
    (id): AgentProfile => ({
      id,
      configRevision: id,
      executor: "codex",
      name: "same",
      mode: "managed",
      directory: id,
      clonedFromDefault: false,
      envOverrides: {},
      createdAt: 1000,
      updatedAt: 1000,
      lastAccountSummary: {
        id,
        provider: "openai",
        source: "isolated_profile",
        authKind: "subscription_oauth",
        status: "active",
        email: "same@example.invalid",
        displayName: "same",
        orgOrWorkspace: "same",
        organizationId: "team",
        stableIdentity: true,
        plan: "Team",
        endpoint: null,
        expiresAt: null,
        isActive: true,
        rateLimits: quota(39),
      },
    }),
  );
  const key: HostCredential & { billingEvidence?: { kind: "metered"; subject: string; revision: string } } = {
    billingEvidence: { kind: "metered", subject: "fixture-billing-account", revision: "rev" },
    id: "K",
    provider: "openai",
    kind: "api_key",
    configRevision: "rev",
    label: "test",
    hint: "",
    region: null,
    baseUrl: null,
    verifyStatus: "ok",
    lastVerifiedAt: 1000,
    headerNames: [],
    usedBy: [],
    createdAt: 1000,
    updatedAt: 1000,
  };
  const pool: AccountPool = {
    id: "P",
    executor: "codex",
    name: "Team",
    strategy: "highest_headroom",
    createdAt: 1000,
    updatedAt: 1000,
    autoSwitchOnAuthFailure: false,
    autoSwitchOnRateLimit: true,
    maxSwitchesPerTurn: 2,
    members: [
      { id: "K", priority: 0, enabled: true, target: { kind: "host_credential", credentialId: "K" } },
      { id: "G", priority: 1, enabled: true, target: { kind: "host_credential", credentialId: "G" } },
      { id: "C", priority: 2, enabled: true, target: { kind: "isolated_profile", profileId: "C" } },
      { id: "D", priority: 3, enabled: true, target: { kind: "isolated_profile", profileId: "D" } },
    ],
    policy: {
      scope: { kind: "workspace", workspaceId: "W1" },
      allowUnknownQuota: false,
      paidFallbacks: [],
      contextTransfer: [],
    },
  };
  const context: AccountRoutingContext = {
    now: 1000,
    workspaceId: "W1",
    profile: (id) => profiles.find((profile) => profile.id === id),
    credential: (id) => (id === "K" ? key : { ...key, id: "G", kind: "custom_gateway", provider: "magpie" }),
  };
  const plan = () => planAccountPool(pool, context);
  const pick = () => plan().selected?.member.id;
  const lease = { poolId: "P", memberId: "C", targetKey: "profile:C", revision: "C", pinnedAt: 1000 };
  return {
    pool,
    policy: pool.policy!,
    context,
    key,
    plan,
    pick,
    lease,
    first: profiles[0]!.lastAccountSummary!,
    second: profiles[1]!.lastAccountSummary!,
  };
}

describe("Account routing eligibility and consent", () => {
  it("does not promise recovery at a quota reset for a member with an invalid login", () => {
    const { first, second, plan } = fixture();
    first.status = "invalid";
    first.rateLimits = quota(0);
    second.rateLimits = quota(0);
    const { candidates } = plan();
    expect(candidates.find(({ member }) => member.id === "C")).toMatchObject({ excluded: "invalid", resetAt: null });
    expect(candidates.find(({ member }) => member.id === "D")).toMatchObject({ excluded: "exhausted", resetAt: 5000 });
  });

  it("distinguishes shared catalog probes from delegated login locations", () => {
    const { pool } = fixture();
    const target = { kind: "account_pool" as const, poolId: pool.id };
    const native = { id: "local", priority: 0, enabled: true, target: { kind: "native_default" as const } };
    expect(probesSharedLogin(undefined, () => null)).toBe(true);
    expect(probesSharedLogin(native.target, () => null)).toBe(true);
    expect(probesSharedLogin({ kind: "native_account", accountId: "A" }, () => null)).toBe(true);
    expect(probesSharedLogin({ kind: "isolated_profile", profileId: "P" }, () => null)).toBe(false);
    expect(probesSharedLogin({ kind: "host_credential", credentialId: "K" }, () => null)).toBe(false);
    expect(probesSharedLogin(target, () => null)).toBe(false);
    expect(probesSharedLogin(target, () => pool)).toBe(false);
    expect(probesSharedLogin(target, () => ({ ...pool, members: [native] }))).toBe(true);
    expect(probesSharedLogin(target, () => ({ ...pool, members: [{ ...native, enabled: false }] }))).toBe(false);
    expect(probesSharedLogin(target, () => ({ ...pool, members: [native, ...pool.members] }))).toBe(false);
  });

  it("keeps identity and eligibility separate for a native pin without a shared login", () => {
    const { first } = fixture();
    const account = { ...first, source: "native_store" as const, status: "available" as const, isActive: false };
    const pin = { provider: first.provider, accountId: first.id, organizationId: first.organizationId };
    const readiness = {
      status: "needs-login" as const,
      binary: null,
      message: null,
      models: [],
      loginCommand: null,
      version: null,
    };
    const auth = {
      topology: "single-account" as const,
      state: "authenticated" as const,
      activeAccountId: null,
      canPinAccount: true,
      canSwitchAccount: false,
      canLogout: false,
      supportsIsolatedProfiles: false,
      methods: [],
      manualCommand: null,
      lastCheckedAt: 1000,
      accounts: [account],
    };
    const info = { readiness, auth };
    const verified = verifiedNativePin(info, pin, 1001);
    expect(verified).toBe(account);
    expect(accountQuotaDenied(verified, null, 1001)).toBe(false);
    for (const accounts of [
      [account, account],
      [{ ...account, stableIdentity: false }],
      [{ ...account, expiresAt: 1001 }],
      [{ ...account, workspaceAccountId: "other" }],
      [{ ...account, organizationId: "other" }],
      [{ ...account, provider: "other" }],
    ])
      expect(verifiedNativePin({ readiness, auth: { ...auth, accounts } }, pin, 1001)).toBeNull();
    expect(verifiedNativePin({ readiness, auth: { ...auth, canPinAccount: false } }, pin, 1001)).toBeNull();
    expect(verifiedNativePin({ auth, readiness: { ...readiness, probeFailure: "catalog" } }, pin, 1001)).toBeNull();
    expect(
      verifiedNativePin(
        { auth, readiness: { ...readiness, catalogFallback: { reason: "rechecking", verifiedAt: 1000 } } },
        pin,
        1001,
      ),
    ).toBeNull();
    const limited = { ...account, status: "rate_limited" as const, rateLimits: null };
    const match = verifiedNativePin({ readiness, auth: { ...auth, accounts: [limited] } }, pin, 1001);
    expect(match).toBe(limited);
    expect(accountQuotaDenied(match, null, 1001)).toBe(true);
    expect(accountQuotaDenied({ ...account, rateLimits: quota(0) }, null, 1001)).toBe(true);
  });

  it("rejects a paid lease with only model-list success or evidence for another generation", () => {
    const { first, second, key, policy, plan, pick } = fixture();
    first.rateLimits = second.rateLimits = quota(0);
    policy.paidFallbacks = [{ credentialId: key.id, revision: "rev" }];
    delete key.billingEvidence;
    key.organizationId = "team";
    expect(key.verifyStatus).toBe("ok");
    expect(isVerifiedMeteredCredential(key)).toBe(false);
    expect(plan().candidates[0]).toMatchObject({
      billing: "unknown",
      identity: null,
      organization: null,
      excluded: "unknown_billing",
    });
    expect(pick()).toBeUndefined();
    key.billingEvidence = { kind: "metered", subject: "   ", revision: "rev" };
    expect(pick()).toBeUndefined();
    key.billingEvidence = { kind: "metered", subject: "account-A", revision: "old" };
    expect(pick()).toBeUndefined();
    key.billingEvidence.revision = "rev";
    expect(pick()).toBe("K");
    Object.assign(policy.paidFallbacks[0]!, { spendCap: 5 });
    expect(pick()).toBeUndefined();
  });

  it("previews each source once, including a paid key that cannot receive history", () => {
    const { pool, policy, context, first, second } = fixture();
    policy.paidFallbacks = [{ credentialId: "K", revision: "rev" }];
    policy.contextTransfer = ["C", "D"].map((revision) => ({ targetKey: `profile:${revision}`, revision }));
    const read = context.profile;
    let reads = 0;
    const preview = previewAccountPool(pool, {
      ...context,
      profile: (id) => {
        reads++;
        return read(id);
      },
    });
    expect(reads).toBe(2);
    expect(preview.canSwitchOnRateLimit).toBe(true);
    expect(
      preview.sources.map(({ source, rateLimit, authFailure, billingFailure }) => [
        source.member.id,
        rateLimit.selected?.member.id,
        authFailure.eligible.length,
        billingFailure.eligible.length,
      ]),
    ).toEqual([
      ["C", "D", 1, 1],
      ["D", "C", 1, 1],
      ["K", undefined, 0, 0],
    ]);
    expect(preview.sources[0]?.rateLimit.candidates[0]?.excluded).toBe("organization");
    second.organizationId = "another";
    expect(previewAccountPool(pool, context)).toMatchObject({
      canSwitchOnRateLimit: false,
      canSwitchOnAuthFailure: false,
    });
    first.rateLimits = second.rateLimits = quota(0);
    expect(planAccountPool(pool, context).selected?.member.id).toBe("K");
    expect(pool.health).toBeUndefined();
  });

  it("pauses automatic spending on missing, stale or unconfirmed subscriptions and denied transfers", () => {
    const { first, second, key, lease, context, pool, policy, pick, plan } = fixture();
    key.organizationId = "team";
    policy.paidFallbacks = [{ credentialId: "K", revision: "rev" }];
    policy.contextTransfer = [
      { targetKey: "profile:C", revision: "C" },
      { targetKey: "cred:K", revision: "rev" },
    ];
    first.rateLimits = quota(0);
    second.rateLimits = null;
    expect(pick()).toBeUndefined();
    second.rateLimits = Object.assign(quota(0), { stale: true });
    expect(pick()).toBeUndefined();
    second.rateLimits = quota(25);
    context.currentLease = lease;
    expect(pick()).toBeUndefined();
    expect(plan().candidates[0]?.excluded).toBe("subscription_unconfirmed");
    context.currentLease = null;
    pool.health = {
      D: {
        poolId: pool.id,
        memberId: "D",
        status: "cooling_down",
        cooldownUntil: context.now,
        lastErrorCode: "rate_limited",
        lastErrorMessage: null,
        lastRateLimitedAt: 1,
        consecutiveFailures: 1,
        lastUsedAt: null,
        updatedAt: 1,
      },
    };
    expect(pick()).toBeUndefined();
    delete pool.health;
    second.rateLimits = quota(0);
    expect(pick()).toBe("K");
    context.profile("D")!.loginUnconfirmed = true;
    expect(pick()).toBeUndefined();
  });

  it("keeps runtime cooldowns local to their model and login revision, including after the deadline", () => {
    const { pool, context, lease, policy, second } = fixture();
    context.currentLease = lease;
    second.rateLimits = quota(0);
    policy.paidFallbacks = [{ credentialId: "K", revision: "rev" }];
    const scoped = {
      ...pool,
      modelCooldowns: [
        { memberId: "C", model: "spark", revision: "C", cooldownUntil: 2000, updatedAt: 999 },
        { memberId: "C", model: "standard", revision: "old", cooldownUntil: 3000, updatedAt: 999 },
      ],
    };
    const received = AccountPool.shape.modelCooldowns.parse(scoped.modelCooldowns);
    expect(received).toEqual(scoped.modelCooldowns);
    const plan = (model: string, now = 1000) =>
      planAccountPool({ ...scoped, modelCooldowns: received }, { ...context, model, now });
    expect(plan("standard").selected?.member.id).toBe("C");
    expect(plan("standard").sticky).toBe(true);
    expect(plan("spark").candidates[2]).toMatchObject({ excluded: "cooling_down", resetAt: 2000 });
    expect(plan("spark", 2001).candidates[2]).toMatchObject({ excluded: "cooling_down", resetAt: null });
    expect(plan("standard", 2001).selected?.member.id).toBe("C");
    expect(previewAccountPool(scoped, { ...context, model: "spark" }).candidates[2]?.excluded).toBe("cooling_down");
    context.currentLease = null;
    expect(plan("spark").selected?.billing).toBe("metered");
    expect(plan("spark", 2001).candidates[0]?.excluded).toBe("subscription_unconfirmed");
  });

  it("a failed recheck overrides even a current retry and an active cooldown for paid eligibility", () => {
    const { pool, context, lease, policy, key, second, plan } = fixture();
    second.rateLimits = quota(0);
    key.organizationId = "team";
    policy.paidFallbacks = [{ credentialId: "K", revision: "rev" }];
    policy.contextTransfer = [
      { targetKey: "profile:C", revision: "C" },
      { targetKey: "cred:K", revision: "rev" },
    ];
    context.currentLease = lease;
    context.failure = "rate_limited";
    context.excludeMemberIds = ["C"];
    expect(plan().selected?.billing).toBe("metered");
    pool.health = {
      C: {
        poolId: pool.id,
        memberId: "C",
        status: "cooling_down",
        cooldownUntil: 2000,
        lastErrorCode: "probe_unconfirmed",
        lastErrorMessage: null,
        lastRateLimitedAt: 900,
        consecutiveFailures: 1,
        lastUsedAt: 800,
        updatedAt: 999,
      },
    };
    expect(plan().candidates[0]?.excluded).toBe("subscription_unconfirmed");
    expect(plan().selected).toBeUndefined();
  });

  it("requires independent evidence for other models and keeps an unconfirmed model off paid fallback", () => {
    const { first, second, pool, policy, context, key, lease, plan } = fixture();
    key.organizationId = "team";
    policy.allowUnknownQuota = true;
    policy.paidFallbacks = [{ credentialId: "K", revision: "rev" }];
    policy.contextTransfer = [
      { targetKey: "profile:C", revision: "C" },
      { targetKey: "cred:K", revision: "rev" },
    ];
    second.rateLimits = quota(0);
    first.rateLimits = quota(39, 88);
    first.rateLimits.windows[0]!.scope = "ordinary";
    first.rateLimits.windows[1]!.modelFamily = "spark";
    pool.modelCooldowns = [{ memberId: "C", model: "spark", revision: "C", cooldownUntil: 1000, updatedAt: 500 }];
    context.model = "spark";
    context.failure = "rate_limited";
    context.currentLease = lease;
    context.excludeMemberIds = ["C"];
    expect(plan().selected).toBeUndefined();
    expect(plan().candidates[0]?.excluded).toBe("subscription_unconfirmed");
    delete context.failure;
    delete context.currentLease;
    delete context.excludeMemberIds;
    pool.health = {
      C: {
        poolId: pool.id,
        memberId: "C",
        status: "healthy",
        cooldownUntil: null,
        lastErrorCode: "probe_unconfirmed",
        lastErrorMessage: null,
        lastRateLimitedAt: null,
        consecutiveFailures: 0,
        lastUsedAt: null,
        updatedAt: 1000,
      },
    };
    expect(plan().selected).toBeUndefined();
    context.model = "standard";
    expect(plan().selected).toMatchObject({ remaining: 39, billing: "subscription" });
    expect(previewAccountPool(pool, context).selected?.member.id).toBe("C");
    const valid = first.rateLimits;
    for (const limits of [
      null,
      { ...valid, stale: true },
      { ...valid, accountId: "other" },
      { ...valid, windows: [valid.windows[1]!] },
      { ...valid, windows: [{ ...valid.windows[0]!, resetsAt: context.now }] },
      { ...valid, ordinaryUsageAllowed: false },
    ]) {
      first.rateLimits = limits;
      expect(plan().selected).toBeUndefined();
      expect(plan().candidates[0]?.excluded).toBe("subscription_unconfirmed");
    }
  });

  it.each(["priority", "highest_headroom", "round_robin"] as const)(
    "holds a valid lease before ranking with %s",
    (strategy) => {
      const { first, second, context, lease, pool, pick, policy } = fixture();
      pool.strategy = strategy;
      policy.allowUnknownQuota = true;
      first.rateLimits = null;
      second.rateLimits = quota(26);
      context.activeLeaseCounts = new Map([["C", 5]]);
      expect(pick()).toBe("D");
      context.currentLease = lease;
      expect(pick()).toBe("C");
      context.currentLease = { ...lease, revision: "old" };
      expect(pick()).toBeUndefined();
    },
  );

  it.each(["highest_headroom", "round_robin"] as const)(
    "keeps a load-sensitive %s tie anonymous until the runtime supplies the counts",
    (strategy) => {
      const { pool, context, lease, pick } = fixture();
      pool.strategy = strategy;
      const preview = () => previewAccountPool(pool, context);
      expect(pick()).toBe("C");
      expect(preview().predicted).toBeUndefined();
      expect(preview().eligible.map((item) => item.member.id)).toEqual(["C", "D"]);
      context.activeLeaseCounts = new Map();
      expect(preview().predicted?.member.id).toBe("C");
      context.activeLeaseCounts = new Map([["C", 1]]);
      expect(preview().predicted?.member.id).toBe("D");
      expect(pick()).toBe("D");
      context.activeLeaseCounts = undefined;
      context.currentLease = lease;
      expect(preview().predicted?.member.id).toBe("C");
      context.currentLease = null;
      context.manualMemberId = "D";
      expect(preview().predicted?.member.id).toBe("D");
      context.manualMemberId = undefined;
      pool.members.find((row) => row.id === "C")!.enabled = false;
      expect(preview().predicted?.member.id).toBe("D");
      expect(pool.health).toBeUndefined();
    },
  );

  it("orders pending rotation after recorded uses and keeps the current lease ahead of both", () => {
    const { pool, context, pick, lease } = fixture();
    pool.strategy = "round_robin";
    context.activeLeaseCounts = new Map([["D", 4]]);
    context.pendingDispatchOrder = new Map([["C", 1]]);
    expect(pick()).toBe("D");
    context.pendingDispatchOrder = new Map([
      ["C", 3],
      ["D", 2],
    ]);
    expect(pick()).toBe("D");
    context.currentLease = lease;
    expect(pick()).toBe("C");
    context.currentLease = null;
    pool.strategy = "highest_headroom";
    expect(pick()).toBe("C");
    expect(pool.health).toBeUndefined();
  });

  it("keeps an admitted member across load changes without overriding eligibility or subscription ranking", () => {
    const { pool, context, pick, second, policy } = fixture();
    context.activeLeaseCounts = new Map([["D", 3]]);
    context.reservedMemberId = "D";
    expect(pick()).toBe("D");
    second.rateLimits = quota(38);
    expect(pick()).toBe("C");
    pool.strategy = "round_robin";
    expect(pick()).toBe("D");
    policy.allowUnknownQuota = true;
    second.rateLimits = null;
    expect(pick()).toBe("C");
    second.rateLimits = quota(0);
    expect(pick()).toBe("C");
    second.rateLimits = quota(39);
    pool.members.find((m) => m.id === "D")!.enabled = false;
    expect(pick()).toBe("C");
  });

  it("checks ties only in the leading tier and compares exact quota and last use before load", () => {
    const { pool, context, first, second, policy } = fixture();
    const predicted = () => previewAccountPool(pool, context).predicted?.member.id;
    pool.strategy = "priority";
    pool.members[2]!.priority = 10;
    expect(predicted()).toBe("D");
    pool.strategy = "highest_headroom";
    first.rateLimits = quota(39.01);
    expect(predicted()).toBe("C");
    policy.allowUnknownQuota = true;
    second.rateLimits = null;
    expect(predicted()).toBe("C");
    first.rateLimits = null;
    expect(predicted()).toBeUndefined();
    pool.strategy = "round_robin";
    pool.health = {};
    expect(predicted()).toBeUndefined();
    const health = {
      poolId: pool.id,
      memberId: "D",
      status: "healthy" as const,
      cooldownUntil: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      lastRateLimitedAt: null,
      consecutiveFailures: 0,
      lastUsedAt: 900,
      updatedAt: 900,
    };
    pool.health.D = health;
    expect(predicted()).toBe("C");
    pool.health.C = { ...health, memberId: "C" };
    expect(predicted()).toBeUndefined();
  });

  it("does not infer a first backup from priority when two reachable backups tie", () => {
    const { pool, context, policy, first } = fixture();
    const read = context.profile;
    const extra = {
      ...read("D")!,
      id: "E",
      configRevision: "E",
      lastAccountSummary: { ...first, id: "E" },
    };
    first.rateLimits = quota(80);
    context.profile = (id) => (id === "E" ? extra : read(id));
    pool.members.push({ id: "E", priority: 4, enabled: true, target: { kind: "isolated_profile", profileId: "E" } });
    policy.contextTransfer = ["C", "D", "E"].map((revision) => ({ targetKey: `profile:${revision}`, revision }));
    const preview = previewAccountPool(pool, context);
    expect(preview.predicted?.member.id).toBe("C");
    expect(preview.backup?.eligible).toHaveLength(2);
    expect(preview.backup?.predicted).toBeUndefined();
    expect(preview.canSwitchOnRateLimit).toBe(true);
  });

  it("previews only authorized backups without changing the next allocation", () => {
    const { pool, context, policy, pick, second } = fixture();
    const preview = () => previewAccountPool(pool, context);
    expect(preview().eligible).toHaveLength(2);
    expect(preview().backup?.eligible).toHaveLength(0);
    policy.contextTransfer = [
      { targetKey: "profile:C", revision: "C" },
      { targetKey: "profile:D", revision: "D" },
    ];
    expect(preview().backup?.selected?.member.id).toBe("D");
    expect(pick()).toBe("C");
    expect(context.currentLease).toBeUndefined();
    second.organizationId = "other";
    expect(preview().backup?.selected).toBeUndefined();
    pool.autoSwitchOnRateLimit = false;
    expect(preview().backup).toBeNull();
  });

  it("requires a confirmed login and independent identities even with unknown quota allowed", () => {
    const { first, second, context, policy, plan, pick } = fixture();
    policy.allowUnknownQuota = true;
    first.stableIdentity = false;
    context.profile("D")!.loginUnconfirmed = true;
    expect(pick()).toBeUndefined();
    expect(plan().candidates.at(-1)?.excluded).toBe("invalid");
    context.profile("D")!.loginUnconfirmed = false;
    second.expiresAt = context.now;
    expect(pick()).toBeUndefined();
    second.expiresAt = null;
    expect(pick()).toBe("D");
  });
  it("rejects unverified, redirected or unknown billing even after a key was authorized", () => {
    const { key, policy, first, second, pick, plan } = fixture();
    policy.paidFallbacks = [{ credentialId: key.id, revision: key.configRevision! }];
    first.rateLimits = second.rateLimits = quota(0);
    expect(pick()).toBe("K");
    key.baseUrl = `https://api.openai.com/v1${"/".repeat(16_384)}`;
    expect(pick()).toBe("K");
    key.baseUrl += "other";
    expect(pick()).toBeUndefined();
    key.baseUrl = "https://gateway.invalid/v1";
    expect(pick()).toBeUndefined();
    key.baseUrl = null;
    key.lastVerifiedAt = null;
    expect(plan().candidates[0]?.excluded).toBe("unknown_billing");
    key.provider = "unknown-service";
    expect(pick()).toBeUndefined();
  });
  it("defaults both automatic switches off without changing the saved pool", () => {
    const { pool } = fixture();
    const input = AccountPoolCreateInput.parse({ executor: pool.executor, name: pool.name, members: pool.members });
    expect(input).toMatchObject({ autoSwitchOnRateLimit: false, autoSwitchOnAuthFailure: false });
    expect(pool.autoSwitchOnRateLimit).toBe(true);
  });

  it("expires the aggregate at the first reset while respecting other limits and explicit denials", () => {
    const limits = quota(0, 70);
    limits.windows[0]!.resetsAt = 2000;
    expect(quotaHeadroom(limits, 1999)).toMatchObject({ remaining: 0, exhausted: true, resetAt: 2000 });
    expect(quotaHeadroom(limits, 2000)).toMatchObject({ remaining: null, expired: true, exhausted: false });
    expect(quotaHeadroom({ ...limits, ordinaryUsageAllowed: false }, 2000).exhausted).toBe(true);
    expect(quotaHeadroom({ ...limits, spendControlReached: true }, 2000).exhausted).toBe(true);
    limits.windows[1]!.usedPercent = 100;
    expect(quotaHeadroom(limits, 2000)).toMatchObject({ remaining: null, exhausted: true, resetAt: 5000 });
  });

  it("does not invent headroom for missing, text-only or elapsed observations", () => {
    const { first, second, pick, policy } = fixture();
    second.rateLimits = null;
    expect(pick()).toBe("C");
    first.rateLimits = quota(0);
    expect(pick()).toBeUndefined();
    policy.allowUnknownQuota = true;
    expect(pick()).toBe("D");
    second.rateLimits = { ...quota(), ordinaryUsageAllowed: false };
    expect(pick()).toBeUndefined();
    const text = quota(100);
    text.windows[0]!.textOnly = true;
    expect(quotaHeadroom(text, 1000).remaining).toBeNull();
    expect(quotaHeadroom(quota(12), 5000).remaining).toBeNull();
    expect(quotaHeadroom(quota(0.3), 1000).remaining).toBeCloseTo(0.3);
  });

  it("plans independently for ordinary and specialist models and rejects a global denial", () => {
    const { first, second, context, pick } = fixture();
    first.rateLimits = quota(88, 0, 0);
    first.rateLimits.windows[0]!.scope = "ordinary";
    first.rateLimits.windows[1]!.modelFamily = "spark";
    first.rateLimits.windows[2]!.group = "Unknown lane";
    second.rateLimits = quota(40);
    context.model = "standard";
    expect(pick()).toBe("C");
    context.model = "openai/gpt-5.3-codex-spark";
    expect(pick()).toBe("D");
    first.rateLimits.windows[0]!.usedPercent = 100;
    first.rateLimits.windows[1]!.usedPercent = 12;
    expect(pick()).toBe("C");
    first.rateLimits.ordinaryUsageAllowed = false;
    expect(pick()).toBe("D");
  });

  it("skips non-comparable and unknown windows and preserves raw precision", () => {
    const base = { label: "5h", usedPercent: 100 };
    const windows = [
      { ...base, aside: true },
      { ...base, balance: 0 },
      { ...base, credits: true },
      { ...base, unit: "credits", limit: 100 },
      { ...base, textOnly: true },
      { ...base, scope: "unknown" as const },
      { ...base, modelIds: [] },
      { ...base, modelIds: ["x"] },
    ];
    expect(quotaHeadroom({ windows }, 1)).toMatchObject({ remaining: null, exhausted: false });
    const partial = { ...base, usedPercent: 99.96 };
    expect(quotaHeadroom({ windows: [...windows, partial] }, 1, "y").remaining).toBeCloseTo(0.04);
    expect(quotaHeadroom({ windows: [...windows, partial] }, 1, "x").exhausted).toBe(true);
    expect(quotaHeadroom({ windows: [{ ...partial, notReadSince: 1 }] }, 1)).toMatchObject({
      remaining: null,
      exhausted: false,
      expired: true,
    });
    expect(quotaHeadroom({ windows: [base, { ...base, resetsAt: 20 }] }, 1).resetAt).toBeNull();
    expect(quotaHeadroom({ windows: [base], stale: true }, 1)).toMatchObject({
      remaining: null,
      exhausted: false,
      expired: true,
    });
    expect(quotaHeadroom({ windows: [base], stale: true, ordinaryUsageAllowed: false }, 1).exhausted).toBe(true);
    expect(
      quotaHeadroom(
        {
          windows: [
            { ...partial, scope: "ordinary" },
            { ...base, modelIds: ["x"], aside: true },
          ],
        },
        1,
        "x",
      ).remaining,
    ).toBeCloseTo(0.04);
  });

  it("uses the smallest relevant model window and honors sticky leases before load", () => {
    const { first, second, pick, context, lease } = fixture();
    first.rateLimits = quota(70, 12);
    second.rateLimits = quota(30);
    expect(pick()).toBe("D");
    context.currentLease = lease;
    expect(pick()).toBe("C");
    context.currentLease = null;
    context.model = "one";
    first.rateLimits.windows[1]!.modelIds = ["two"];
    expect(pick()).toBe("C");
    second.rateLimits = quota(70);
    context.activeLeaseCounts = new Map([["C", 1]]);
    expect(pick()).toBe("D");
  });

  it.each(["priority", "highest_headroom", "round_robin"] as const)(
    "keeps paid access last and scope-bound for %s",
    (strategy) => {
      const { pool, first, second, pick, plan, policy, key, context } = fixture();
      pool.strategy = strategy;
      second.rateLimits = quota(0);
      for (const value of [20, 25, 26]) {
        first.rateLimits = quota(value);
        expect(pick()).toBe("C");
      }
      first.rateLimits = quota(0);
      expect(pick()).toBeUndefined();
      expect(plan().candidates[1]?.excluded).toBe("unknown_billing");
      policy.paidFallbacks = [{ credentialId: "K", revision: "rev" }];
      expect(pick()).toBe("K");
      first.rateLimits = quota(20);
      expect(pick()).toBe("C");
      first.rateLimits = quota(0);
      context.workspaceId = "W2";
      expect(pick()).toBeUndefined();
      context.workspaceId = "W1";
      context.currentLease = { poolId: "P", memberId: "K", targetKey: "cred:K", revision: "rev", pinnedAt: 1000 };
      policy.paidFallbacks = [];
      expect(pick()).toBeUndefined();
      policy.paidFallbacks = [{ credentialId: "K", revision: "rev" }];
      key.configRevision = "rotated";
      expect(pick()).toBeUndefined();
    },
  );

  it("requires separate handoff approval and stable organization evidence even on a manual retry", () => {
    const { context, lease, policy, first, second, pick, plan, pool } = fixture();
    context.currentLease = lease;
    first.rateLimits = quota(0);
    expect(pick()).toBeUndefined();
    expect(plan().candidates.at(-1)?.excluded).toBe("transfer_consent");
    policy.contextTransfer = [
      { targetKey: "profile:C", revision: "C" },
      { targetKey: "profile:D", revision: "D" },
    ];
    expect(pick()).toBe("D");
    pool.autoSwitchOnRateLimit = false;
    expect(pick()).toBeUndefined();
    context.manualMemberId = "D";
    context.confirmTransfer = true;
    expect(pick()).toBe("D");
    second.organizationId = "other";
    expect(pick()).toBeUndefined();
    delete second.organizationId;
    expect(pick()).toBeUndefined();
  });

  it("remembers a tried identity after its member id changes and the cooldown is cleared", () => {
    const { pool, plan, context, pick } = fixture();
    const previous = plan().selected!;
    context.excludeMemberIds = [previous.member.id];
    context.excludeIdentities = [previous.identity!];
    pool.members[2]!.id = "renamed";
    expect(pick()).toBe("D");
    expect(plan().candidates[2]?.excluded).toBe("tried");
  });

  it("deduplicates real identities without merging similar display labels", () => {
    const { first, second, plan, context, pick } = fixture();
    expect(plan().eligible).toHaveLength(2);
    second.id = first.id;
    expect(plan().eligible).toHaveLength(1);
    context.excludeMemberIds = ["C"];
    expect(pick()).toBeUndefined();
  });
});
