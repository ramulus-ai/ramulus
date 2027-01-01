import type {
  AccountBindingPreview,
  AccountPool,
  AccountPoolMember,
  AccountPoolMemberTarget,
  AccountPoolPolicy,
  AccountSummary,
  AgentProfile,
  ExecutorBinding,
  ExecutorBindingTarget,
  HostCredential,
  QuotaWindowMetadata,
} from "./accounts.ts";
import { quotaSubjectMatches } from "./accounts.ts";
import type { ExecutorInfo } from "./agent-protocol.ts";
import type { AgentPoolLease } from "./model.ts";
import { getProviderCatalogEntry, isExecutorCompatibleWithProvider, resolveProviderBaseUrl } from "./providers.ts";
import { stripTrailingSlashes } from "./text-bounds.ts";

export const SCHEDULE_ACCOUNT_REVIEW = "Review the conversation account and transfer permissions before resuming.";

/** Verify identity separately from quota so an exhausted pin cannot look like a missing observation. */
export function verifiedNativePin(
  info: Pick<ExecutorInfo, "auth" | "readiness"> | null | undefined,
  pin: Omit<Extract<ExecutorBindingTarget, { kind: "native_account" }>, "kind">,
  now: number,
) {
  if (
    !pin.accountId.trim() ||
    !pin.provider?.trim() ||
    !info?.auth?.canPinAccount ||
    info.auth.state !== "authenticated" ||
    info.readiness.catalogFallback ||
    info.readiness.probeFailure
  )
    return null;
  const matches = info.auth.accounts.filter(
    (account) =>
      account.source === "native_store" &&
      account.id === pin.accountId &&
      account.provider === pin.provider &&
      (account.organizationId ?? null) === (pin.organizationId ?? null) &&
      (account.workspaceAccountId ?? null) === (pin.workspaceAccountId ?? null),
  );
  const account = matches.length === 1 ? matches[0] : null;
  return account?.stableIdentity &&
    (account.status === "active" || account.status === "available" || account.status === "rate_limited") &&
    (account.expiresAt == null || account.expiresAt > now)
    ? account
    : null;
}

/** A direct choice is still subject to the selected account's applicable limits. */
export function accountQuotaDenied(
  account: AccountSummary | null | undefined,
  model: string | null | undefined,
  now: number,
) {
  const limits = account?.rateLimits;
  return Boolean(
    account?.stableIdentity &&
      (account.status === "rate_limited" ||
        (limits && quotaSubjectMatches(limits, account) && quotaHeadroom(limits, now, model).exhausted)),
  );
}

// Optional on older Host projections. A successful model-list request only
// establishes that the endpoint is readable, never who pays for a turn.
type MeteredCredential = HostCredential & {
  billingEvidence: { kind: "metered"; subject: string; revision: string };
};

export function isVerifiedMeteredCredential(credential: HostCredential): credential is MeteredCredential {
  const evidence = credential.billingEvidence;
  if (
    credential.kind !== "api_key" ||
    evidence?.kind !== "metered" ||
    typeof evidence.subject !== "string" ||
    !evidence.subject.trim() ||
    evidence.subject.trim() !== evidence.subject ||
    evidence.revision !== credential.configRevision ||
    credential.verifyStatus !== "ok" ||
    !Number.isSafeInteger(credential.lastVerifiedAt) ||
    (credential.lastVerifiedAt ?? 0) <= 0 ||
    !credential.configRevision ||
    !["openai", "anthropic", "google", "gemini", "xai", "deepseek"].includes(
      getProviderCatalogEntry(credential.provider)?.id ?? "",
    )
  )
    return false;
  const endpoint = resolveProviderBaseUrl(credential.provider);
  return Boolean(
    endpoint && (!credential.baseUrl || stripTrailingSlashes(credential.baseUrl) === stripTrailingSlashes(endpoint)),
  );
}

export { selectExecutorBinding as effectiveAccountBinding } from "./accounts.ts";

export function accountBindingPreview(
  binding: ExecutorBinding | null,
  context: Pick<AccountRoutingContext, "profile" | "credential"> & {
    pool: (id: string) => AccountPool | null | undefined;
    accounts?: readonly AccountSummary[] | undefined;
  },
): AccountBindingPreview {
  const target = binding?.target;
  const record =
    target?.kind === "isolated_profile"
      ? context.profile(target.profileId)
      : target?.kind === "host_credential"
        ? context.credential(target.credentialId)
        : target?.kind === "account_pool"
          ? context.pool(target.poolId)
          : null;
  const active = context.accounts?.filter((item) => item.source === "native_store" && item.isActive);
  const shared = (!target || target.kind === "native_default") && active?.length === 1 ? active[0] : null;
  return {
    bindingId: binding?.id ?? null,
    updatedAt: binding?.updatedAt ?? null,
    targetRevision: record?.configRevision ?? null,
    sharedIdentity: shared?.stableIdentity
      ? JSON.stringify([shared.provider, shared.id, shared.workspaceAccountId, shared.organizationId])
      : null,
  };
}

export function accountPoolMemberTargetKey(target: AccountPoolMemberTarget): string {
  switch (target.kind) {
    case "isolated_profile":
      return `profile:${target.profileId}`;
    case "host_credential":
      return `cred:${target.credentialId}`;
    case "native_default":
      return "native_default";
  }
}

export type AccountExclusion =
  | "disabled"
  | "missing"
  | "invalid"
  | "cooling_down"
  | "exhausted"
  | "shared_login"
  | "unknown_billing"
  | "unknown_quota"
  | "paid_consent"
  | "subscription_unconfirmed"
  | "duplicate"
  | "tried"
  | "changed"
  | "scope"
  | "transfer_consent"
  | "organization"
  | "switch_disabled";

export interface AccountCandidate {
  member: AccountPoolMember;
  targetKey: string;
  revision: string | null;
  identity: string | null;
  organization: string | null;
  billing: "subscription" | "metered" | "unknown";
  remaining: number | null;
  excluded: AccountExclusion | null;
  resetAt: number | null;
}

export interface AccountRoutingContext {
  now: number;
  workspaceId?: string | undefined;
  projectId?: string | undefined;
  profile: (id: string) => AgentProfile | null | undefined;
  credential: (id: string) => HostCredential | null | undefined;
  native?: AccountSummary | null | undefined;
  currentLease?: AgentPoolLease | null | undefined;
  excludeMemberIds?: readonly string[] | undefined;
  excludeIdentities?: readonly string[] | undefined;
  failure?: "rate_limited" | "auth_required" | "billing_required" | undefined;
  activeLeaseCounts?: ReadonlyMap<string, number> | undefined;
  /** One-based order of each member's latest pending dispatch, after all persisted uses. */
  pendingDispatchOrder?: ReadonlyMap<string, number> | undefined;
  /** An admitted first dispatch may keep its place when another request stops or finishes. */
  reservedMemberId?: string | undefined;
  manualMemberId?: string | undefined;
  confirmTransfer?: boolean | undefined;
  model?: string | null | undefined;
}

/** Runtime denials with a known model stay separate from account-wide health. */
export type PoolModelCooldown = NonNullable<AccountPool["modelCooldowns"]>[number];

export function poolModelCooldowns(pool: AccountPool, memberId?: string, revision?: string | null) {
  return (pool.modelCooldowns ?? []).filter(
    (entry) =>
      (memberId === undefined || entry.memberId === memberId) &&
      (revision === undefined || entry.revision === revision),
  );
}

function modelCooldown(pool: AccountPool, candidate: AccountCandidate, context: AccountRoutingContext) {
  return poolModelCooldowns(pool, candidate.member.id, candidate.revision).find(
    (entry) => entry.model === (context.model ?? null),
  );
}

export interface QuotaObservation {
  windows: readonly (Omit<QuotaWindowMetadata, "modelIds"> & {
    label: string;
    group?: string | null | undefined;
    usedPercent: number;
    resetsAt?: number | null | undefined;
    textOnly?: boolean | undefined;
    displayValue?: string | null | undefined;
    modelIds?: readonly string[] | undefined;
  })[];
  ordinaryUsageAllowed?: boolean | null | undefined;
  spendControlReached?: boolean | null | undefined;
  balanceDisplay?: string | null | undefined;
  stale?: boolean | undefined;
}

/** Filter within a single kind of observation. Counts and balances must never change percentage ranking. */
export function quotaWindowsForModel(all: QuotaObservation["windows"], model?: string | null) {
  const slug = model?.split("/").at(-1)?.toLowerCase() ?? "";
  const spark = /^(?:spark|(?:gpt-[\d.]+-)?codex[-_]spark)(?:-|$)/.test(slug);
  const matchesModel = (window: (typeof all)[number]) => {
    if (!model) return false;
    if (window.modelIds) return window.modelIds.includes(model);
    switch (window.modelFamily) {
      case "spark":
        return spark;
      case "gemini":
        return /^gemini(?:[-.]|$)/.test(slug);
      case "claude_opus":
        return /^(?:claude[-.](?:[\d.]+-)?)?opus(?:[-.]|$)/.test(slug);
      case "claude_sonnet":
        return /^(?:claude[-.](?:[\d.]+-)?)?sonnet(?:[-.]|$)/.test(slug);
      case "claude_gpt":
        return /^(?:claude|gpt)(?:[-.]|$)/.test(slug);
      default:
        return false;
    }
  };
  const specialized = spark || all.some((window) => window.scope !== "unknown" && matchesModel(window));
  return all.filter((window) => {
    if (window.scope === "unknown") return false;
    if (window.modelIds || window.modelFamily) return matchesModel(window);
    if (window.scope === "ordinary") return !specialized;
    // Grouped legacy readings have no machine-readable applicability.
    return window.scope === "global" || !window.group;
  });
}

export function quotaHeadroom(limits: QuotaObservation | null, now: number, model?: string | null) {
  const all = limits?.windows ?? [];
  const comparable = all.filter(
    (window) =>
      !(
        window.textOnly ||
        window.aside ||
        window.credits ||
        window.unlimited ||
        window.scope === "unknown" ||
        window.balance != null ||
        window.amount != null ||
        window.limit != null ||
        window.unit ||
        window.pool ||
        !Number.isFinite(window.usedPercent) ||
        window.usedPercent < 0 ||
        window.usedPercent > 100
      ),
  );
  const windows = quotaWindowsForModel(comparable, model);
  const current = windows.filter(
    (window) => window.notReadSince == null && (window.resetsAt == null || window.resetsAt > now),
  );
  const expired = Boolean(limits?.stale || current.length !== windows.length);
  const tightest = expired
    ? null
    : current.reduce<(typeof current)[number] | null>(
        (prior, window) => (!prior || window.usedPercent > prior.usedPercent ? window : prior),
        null,
      );
  const limiting = limits?.stale ? [] : current.filter((window) => window.usedPercent >= 100);
  const exhausted = Boolean(limits?.ordinaryUsageAllowed === false || limits?.spendControlReached || limiting.length);
  const resets = limiting.flatMap((window) => (window.resetsAt == null ? [] : [window.resetsAt]));
  return {
    expired,
    tightest,
    remaining: tightest ? 100 - tightest.usedPercent : null,
    exhausted,
    resetAt: resets.length && resets.length === limiting.length ? Math.max(...resets) : null,
  };
}

type PoolScope = Pick<AccountRoutingContext, "workspaceId" | "projectId">;

function scopeMatches(policy: AccountPoolPolicy, context: PoolScope) {
  const scope = policy.scope;
  if (scope.kind === "executor_default") return true;
  return scope.kind === "workspace" ? scope.workspaceId === context.workspaceId : scope.projectId === context.projectId;
}

/** A metered lease has to satisfy the same policy as a fresh assignment, including after an upgrade. */
export function paidFallbackExclusion(
  policy: AccountPool["policy"],
  credentialId: string,
  revision: string | null,
  context: PoolScope,
): "paid_consent" | "scope" | null {
  const grants = policy?.paidFallbacks.filter((entry) => entry.credentialId === credentialId);
  const approval = grants?.[0];
  // Unknown fields may require a spend cap or another condition this Host cannot enforce.
  if (
    !policy ||
    !revision ||
    !approval ||
    approval.revision !== revision ||
    grants?.length !== 1 ||
    Object.keys(approval).some((key) => key !== "credentialId" && key !== "revision") ||
    Object.keys(policy).some((key) => !["scope", "paidFallbacks", "contextTransfer", "allowUnknownQuota"].includes(key))
  )
    return "paid_consent";
  return scopeMatches(policy, context) ? null : "scope";
}

function assessMember(pool: AccountPool, member: AccountPoolMember, context: AccountRoutingContext): AccountCandidate {
  const { target } = member;
  const health = pool.health?.[member.id];
  const candidate: AccountCandidate = {
    member,
    targetKey: accountPoolMemberTargetKey(target),
    revision: null,
    identity: null,
    organization: null,
    billing: "unknown",
    remaining: null,
    excluded: null,
    resetAt: null,
  };
  const block = (reason: AccountExclusion) => {
    // Waiting out a rate window cannot restore a login or grant billing consent.
    if (reason !== "cooling_down" && reason !== "exhausted") candidate.resetAt = null;
    candidate.excluded ??= reason;
  };
  const checkCooldown = () => {
    const scoped = modelCooldown(pool, candidate, context);
    if (health?.status !== "cooling_down" && !scoped) return;
    block("cooling_down");
    const until = Math.max(health?.cooldownUntil ?? 0, scoped?.cooldownUntil ?? 0);
    if (candidate.excluded === "cooling_down" && until > context.now) candidate.resetAt = until;
  };
  if (!member.enabled) block("disabled");
  if (health?.status === "invalid") block("invalid");
  const policy = pool.policy;
  if (target.kind === "host_credential") {
    const credential = context.credential(target.credentialId);
    if (
      !credential ||
      !isExecutorCompatibleWithProvider(pool.executor, credential.provider, credential.kind, credential.baseUrl)
    ) {
      block("missing");
      return candidate;
    }
    candidate.revision = credential.configRevision ?? null;
    checkCooldown();
    if (credential.verifyStatus === "invalid") block("invalid");
    if (!isVerifiedMeteredCredential(credential)) block("unknown_billing");
    else {
      candidate.billing = "metered";
      candidate.identity = JSON.stringify([credential.provider, credential.billingEvidence.subject]);
      if (credential.organizationId?.trim())
        candidate.organization = JSON.stringify([credential.provider, credential.organizationId]);
    }
    const exclusion = paidFallbackExclusion(policy, credential.id, candidate.revision, context);
    if (exclusion) block(exclusion);
    return candidate;
  }
  const profile = target.kind === "isolated_profile" ? context.profile(target.profileId) : null;
  if (profile?.loginUnconfirmed) block("invalid");
  if (target.kind === "isolated_profile" && (!profile || profile.executor !== pool.executor)) block("missing");
  candidate.revision = profile?.configRevision ?? null;
  checkCooldown();
  const account = target.kind === "native_default" ? context.native : profile?.lastAccountSummary;
  if (
    target.kind === "native_default" &&
    (pool.members.length > 1 || pool.autoSwitchOnAuthFailure || pool.autoSwitchOnRateLimit)
  )
    block("shared_login");
  if (!account?.id.trim() || !account.provider.trim() || !account.stableIdentity || (profile && !candidate.revision)) {
    block("unknown_billing");
    return candidate;
  }
  candidate.identity = JSON.stringify([
    account.provider,
    account.id,
    account.workspaceAccountId,
    account.organizationId,
  ]);
  if (account.organizationId?.trim())
    candidate.organization = JSON.stringify([account.provider, account.organizationId]);
  if (
    account.status === "expired" ||
    account.status === "invalid" ||
    (account.expiresAt !== null && account.expiresAt <= context.now)
  )
    block("invalid");
  if (account.authKind !== "subscription_oauth") block("unknown_billing");
  else candidate.billing = "subscription";
  const limits = account.rateLimits;
  const attributed = !limits || quotaSubjectMatches(limits, account);
  const headroom = quotaHeadroom(attributed ? limits : null, context.now, context.model);
  if (
    !attributed ||
    limits?.stale ||
    (headroom.expired && !headroom.exhausted) ||
    (health?.lastErrorCode === "probe_unconfirmed" && headroom.remaining === null)
  )
    block("unknown_quota");
  candidate.remaining = headroom.remaining;
  if (account.status === "rate_limited" || headroom.exhausted) {
    block("exhausted");
    if (
      (candidate.excluded === "exhausted" || candidate.resetAt !== null) &&
      headroom.resetAt &&
      headroom.resetAt > (candidate.resetAt ?? context.now)
    )
      candidate.resetAt = headroom.resetAt;
  }
  if (headroom.remaining === null) {
    if (!policy?.allowUnknownQuota) block("unknown_quota");
    else if (!scopeMatches(policy, context)) block("scope");
  }
  return candidate;
}

export function planAccountPool(pool: AccountPool, context: AccountRoutingContext) {
  return rankMembers(
    pool,
    context,
    pool.members.map((member) => assessMember(pool, member, context)),
  );
}

function rankMembers(pool: AccountPool, context: AccountRoutingContext, candidates: AccountCandidate[]) {
  const lease = context.currentLease?.poolId === pool.id ? context.currentLease : null;
  const previous =
    lease && candidates.find((item) => item.member.id === lease.memberId && item.targetKey === lease.targetKey);
  const tried = new Set(context.excludeMemberIds);
  const triedIdentities = new Set(candidates.filter((item) => tried.has(item.member.id)).map((item) => item.identity));
  for (const identity of context.excludeIdentities ?? []) triedIdentities.add(identity);
  const seen = new Set<string>();
  const policy = pool.policy;
  const authorized = (candidate: AccountCandidate) =>
    candidate.revision &&
    policy?.contextTransfer.some(
      (entry) => entry.targetKey === candidate.targetKey && entry.revision === candidate.revision,
    );
  for (const item of candidates) {
    if (item.excluded || !item.identity) continue;
    const memberId = item.member.id;
    if (tried.has(memberId) || triedIdentities.has(item.identity)) item.excluded = "tried";
    else if (seen.has(item.identity) || (previous && item !== previous && previous.identity === item.identity))
      item.excluded = "duplicate";
    else if (context.currentLease && (!lease || !previous || (previous.revision ?? null) !== (lease.revision ?? null)))
      item.excluded = "changed";
    else if (previous && item !== previous) {
      const failedAuth = context.failure ? context.failure === "auth_required" : previous.excluded === "invalid";
      const enabled = failedAuth ? pool.autoSwitchOnAuthFailure : pool.autoSwitchOnRateLimit;
      if (tried.size > pool.maxSwitchesPerTurn && !context.manualMemberId) item.excluded = "switch_disabled";
      else if (
        !context.manualMemberId &&
        !context.failure &&
        previous.excluded &&
        !["exhausted", "cooling_down", "invalid", "tried"].includes(previous.excluded)
      )
        item.excluded = "changed";
      else if (!enabled && !context.manualMemberId) item.excluded = "switch_disabled";
      else if (!previous.organization || previous.organization !== item.organization) item.excluded = "organization";
      else if (
        !context.confirmTransfer &&
        (!policy || !scopeMatches(policy, context) || !authorized(previous) || !authorized(item))
      )
        item.excluded = "transfer_consent";
    }
    if (!item.excluded) seen.add(item.identity);
  }
  // A missing observation, a pending check, or a transfer restriction does not
  // prove that paying is necessary. An explicit denial can justify fallback.
  const uncertainSubscription = candidates.some((item) => {
    if (item.member.target.kind === "host_credential" || !item.member.enabled) return false;
    const health = pool.health?.[item.member.id];
    if (health?.lastErrorCode === "probe_unconfirmed" || health?.lastErrorCode === "recheck_pending") return true;
    // An expired model denial is waiting for evidence even on a retry of the
    // previous lease. A failure on that lease cannot serve as a recheck.
    const scoped = modelCooldown(pool, item, context);
    if (scoped && scoped.cooldownUntil <= context.now) return true;
    if (!item.excluded || item.excluded === "duplicate" || item.excluded === "shared_login") return false;
    if (item === previous && context.failure && tried.has(item.member.id)) return false;
    if (item.excluded === "exhausted") return false;
    if (item.excluded === "invalid" && health?.lastErrorCode === "auth_required" && item.identity) return false;
    if (item.excluded === "cooling_down" && health?.status !== "cooling_down") return !scoped;
    if (
      item.excluded === "cooling_down" &&
      health?.cooldownUntil &&
      health.cooldownUntil > context.now &&
      (health.lastErrorCode === "rate_limited" || health.lastErrorCode === "billing_required")
    )
      return false;
    return true;
  });
  if (uncertainSubscription) {
    for (const item of candidates) {
      if (!item.excluded && item.billing === "metered") item.excluded = "subscription_unconfirmed";
    }
  }
  const eligible = candidates.filter((item) => !item.excluded);
  const tier = (item: AccountCandidate) => (item.billing === "metered" ? 2 : item.remaining === null ? 1 : 0);
  const load = (item: AccountCandidate) => context.activeLeaseCounts?.get(item.member.id) ?? 0;
  const compareBeforeLoad = (left: AccountCandidate, right: AccountCandidate) => {
    const tierDiff = tier(left) - tier(right);
    if (tierDiff) return tierDiff;
    if (pool.strategy === "highest_headroom") {
      const difference = (right.remaining ?? 0) - (left.remaining ?? 0);
      if (difference) return difference;
    }
    // Retain the admitted choice only across changes to load or rotation. Eligibility,
    // subscription precedence and a higher applicable quota still take priority.
    if (pool.strategy !== "priority" && context.reservedMemberId && !context.currentLease) {
      const reserved = context.reservedMemberId;
      if (left.member.id !== right.member.id) {
        if (left.member.id === reserved) return -1;
        if (right.member.id === reserved) return 1;
      }
    }
    if (pool.strategy === "round_robin") {
      const pending = context.pendingDispatchOrder;
      return (
        (pending?.get(left.member.id) ?? 0) - (pending?.get(right.member.id) ?? 0) ||
        (pool.health?.[left.member.id]?.lastUsedAt ?? 0) - (pool.health?.[right.member.id]?.lastUsedAt ?? 0)
      );
    }
    return 0;
  };
  const usesLoad = pool.strategy !== "priority";
  eligible.sort(
    (left, right) =>
      compareBeforeLoad(left, right) ||
      (usesLoad ? load(left) - load(right) : 0) ||
      left.member.priority - right.member.priority,
  );
  const selected = context.manualMemberId
    ? eligible.find(
        (item) =>
          item.member.id === context.manualMemberId &&
          (item === previous ||
            item.billing !== "metered" ||
            !eligible.some((other) => other.billing === "subscription")),
      )
    : previous && !previous.excluded
      ? previous
      : eligible[0];
  const sticky = Boolean(selected && selected === previous);
  // The runtime supplies a complete sparse map (missing entry = idle). An absent map
  // conveys no such evidence. Keep the deterministic selection for admission, but
  // do not advertise that tie-break as the next assignment, including in simulations.
  const runnerUp = eligible[1];
  const loadTie =
    usesLoad &&
    !context.activeLeaseCounts &&
    !sticky &&
    !context.manualMemberId &&
    selected &&
    runnerUp &&
    compareBeforeLoad(selected, runnerUp) === 0;
  return { candidates, eligible, selected, sticky, predicted: loadTie ? undefined : selected };
}

export function previewAccountPool(pool: AccountPool, context: AccountRoutingContext) {
  // Resolve each member once. Simulations only compare this snapshot, even
  // when a Host supplies a storage-backed profile or credential lookup.
  const snapshot = pool.members.map((member) => assessMember(pool, member, context));
  const copy = () => snapshot.map((candidate) => ({ ...candidate }));
  const plan = rankMembers(pool, context, copy());
  const simulate = (source: AccountCandidate, failure: NonNullable<AccountRoutingContext["failure"]>) =>
    rankMembers(
      { ...pool, autoSwitchOnRateLimit: true, autoSwitchOnAuthFailure: true },
      {
        ...context,
        failure,
        manualMemberId: undefined,
        confirmTransfer: false,
        currentLease: {
          poolId: pool.id,
          memberId: source.member.id,
          targetKey: source.targetKey,
          revision: source.revision,
          pinnedAt: context.now,
        },
        excludeMemberIds: [...(context.excludeMemberIds ?? []), source.member.id],
      },
      copy(),
    );
  const sources = plan.eligible.map((source) => ({
    source,
    rateLimit: simulate(source, "rate_limited"),
    billingFailure: simulate(source, "billing_required"),
    authFailure: simulate(source, "auth_required"),
  }));
  const first = sources.find(({ source }) => source === plan.selected);
  const backup =
    first && (pool.autoSwitchOnRateLimit || pool.autoSwitchOnAuthFailure)
      ? pool.autoSwitchOnRateLimit
        ? first.rateLimit
        : first.authFailure
      : null;
  return {
    ...plan,
    backup,
    sources,
    canSwitchOnRateLimit: sources.some(({ rateLimit }) => Boolean(rateLimit.selected)),
    canSwitchOnAuthFailure: sources.some(({ authFailure }) => Boolean(authFailure.selected)),
  };
}
