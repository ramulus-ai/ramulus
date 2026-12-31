import { describe, expect, it } from "vitest";
import { type AccountRoutingContext, planAccountPool, previewAccountPool, quotaHeadroom } from "./account-routing.ts";
import {
  type AccountPool,
  AccountPoolCreateInput,
  type AgentProfile,
  type HostCredential,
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
  const key: HostCredential = {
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

  it("deduplicates real identities without merging similar display labels", () => {
    const { first, second, plan, context, pick } = fixture();
    expect(plan().eligible).toHaveLength(2);
    second.id = first.id;
    expect(plan().eligible).toHaveLength(1);
    context.excludeMemberIds = ["C"];
    expect(pick()).toBeUndefined();
  });
});
