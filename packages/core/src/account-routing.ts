import type {
  AccountBindingPreview,
  AccountPool,
  AccountPoolMember,
  AccountPoolMemberTarget,
  AccountPoolPolicy,
  AccountSummary,
  AgentProfile,
  ExecutorBinding,
  HostCredential,
} from "./accounts.ts";
import type { AgentPoolLease } from "./model.ts";
import { getProviderCatalogEntry, isExecutorCompatibleWithProvider, resolveProviderBaseUrl } from "./providers.ts";
import { stripTrailingSlashes } from "./text-bounds.ts";

export const SCHEDULE_ACCOUNT_REVIEW = "Review the conversation account and transfer permissions before resuming.";

export function isVerifiedMeteredCredential(credential: HostCredential): boolean {
  if (
    credential.kind !== "api_key" ||
    credential.verifyStatus !== "ok" ||
    credential.lastVerifiedAt == null ||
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
  activeLeaseCounts?: ReadonlyMap<string, number> | undefined;
  manualMemberId?: string | undefined;
  confirmTransfer?: boolean | undefined;
  model?: string | null | undefined;
}

export interface QuotaObservation {
  windows: readonly {
    label: string;
    usedPercent: number;
    resetsAt?: number | null | undefined;
    textOnly?: boolean | undefined;
    displayValue?: string | null | undefined;
    modelIds?: readonly string[] | undefined;
  }[];
  ordinaryUsageAllowed?: boolean | null | undefined;
  spendControlReached?: boolean | null | undefined;
  balanceDisplay?: string | null | undefined;
  stale?: boolean | undefined;
}

export function quotaHeadroom(limits: QuotaObservation | null, now: number, model?: string | null) {
  const windows =
    limits?.windows.filter(
      (window) => !window.textOnly && (!window.modelIds?.length || !model || window.modelIds.includes(model)),
    ) ?? [];
  const current = windows.filter((window) => window.resetsAt == null || window.resetsAt > now);
  const expired = Boolean(limits?.stale || current.length !== windows.length);
  const tightest = expired
    ? null
    : current.reduce<(typeof current)[number] | null>(
        (prior, window) => (!prior || window.usedPercent > prior.usedPercent ? window : prior),
        null,
      );
  const limiting = current.filter((window) => window.usedPercent >= 100);
  const exhausted = Boolean(limits?.ordinaryUsageAllowed === false || limits?.spendControlReached || limiting.length);
  const resets = (limiting.length ? limiting : current).flatMap((window) =>
    window.resetsAt == null ? [] : [window.resetsAt],
  );
  return {
    expired,
    tightest,
    remaining: tightest ? 100 - tightest.usedPercent : null,
    exhausted,
    resetAt: exhausted && resets.length ? Math.max(...resets) : null,
  };
}

function scopeMatches(policy: AccountPoolPolicy, context: AccountRoutingContext) {
  const scope = policy.scope;
  if (scope.kind === "executor_default") return true;
  return scope.kind === "workspace" ? scope.workspaceId === context.workspaceId : scope.projectId === context.projectId;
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
    candidate.excluded ??= reason;
  };
  if (!member.enabled) block("disabled");
  if (health?.status === "invalid") block("invalid");
  if (health?.status === "cooling_down") {
    block("cooling_down");
    if (health.cooldownUntil && health.cooldownUntil > context.now) candidate.resetAt = health.cooldownUntil;
  }
  const policy = pool.policy;
  if (target.kind === "host_credential") {
    const credential = context.credential(target.credentialId);
    if (!credential || !isExecutorCompatibleWithProvider(pool.executor, credential.provider, credential.kind)) {
      block("missing");
      return candidate;
    }
    candidate.revision = credential.configRevision ?? null;
    candidate.identity = candidate.targetKey;
    if (credential.organizationId)
      candidate.organization = JSON.stringify([credential.provider, credential.organizationId]);
    if (credential.verifyStatus === "invalid") block("invalid");
    if (!isVerifiedMeteredCredential(credential)) block("unknown_billing");
    else candidate.billing = "metered";
    if (
      !candidate.revision ||
      !policy?.paidFallbacks.some(
        (entry) => entry.credentialId === credential.id && entry.revision === candidate.revision,
      )
    )
      block("paid_consent");
    else if (!scopeMatches(policy, context)) block("scope");
    return candidate;
  }
  const profile = target.kind === "isolated_profile" ? context.profile(target.profileId) : null;
  if (profile?.loginUnconfirmed) block("invalid");
  if (target.kind === "isolated_profile" && (!profile || profile.executor !== pool.executor)) block("missing");
  candidate.revision = profile?.configRevision ?? null;
  const account = target.kind === "native_default" ? context.native : profile?.lastAccountSummary;
  if (
    target.kind === "native_default" &&
    (pool.members.length > 1 || pool.autoSwitchOnAuthFailure || pool.autoSwitchOnRateLimit)
  )
    block("shared_login");
  if (!account?.id || (pool.members.length > 1 && !account.stableIdentity)) {
    block("unknown_billing");
    return candidate;
  }
  candidate.identity = JSON.stringify([
    account.provider,
    account.id,
    account.workspaceAccountId,
    account.organizationId,
  ]);
  if (account.organizationId) candidate.organization = JSON.stringify([account.provider, account.organizationId]);
  if (
    account.status === "expired" ||
    account.status === "invalid" ||
    (account.expiresAt !== null && account.expiresAt <= context.now)
  )
    block("invalid");
  if (account.authKind !== "subscription_oauth") block("unknown_billing");
  else candidate.billing = "subscription";
  const headroom = quotaHeadroom(account.rateLimits, context.now, context.model);
  candidate.remaining = headroom.remaining;
  if (account.status === "rate_limited" || headroom.exhausted) {
    block("exhausted");
    candidate.resetAt ??= headroom.resetAt;
  }
  if (headroom.remaining === null) {
    if (!policy?.allowUnknownQuota) block("unknown_quota");
    else if (!scopeMatches(policy, context)) block("scope");
  }
  return candidate;
}

export function planAccountPool(pool: AccountPool, context: AccountRoutingContext) {
  const candidates = pool.members.map((member) => assessMember(pool, member, context));
  const lease = context.currentLease?.poolId === pool.id ? context.currentLease : null;
  const previous =
    lease && candidates.find((item) => item.member.id === lease.memberId && item.targetKey === lease.targetKey);
  const tried = new Set(context.excludeMemberIds);
  const triedIdentities = new Set(candidates.filter((item) => tried.has(item.member.id)).map((item) => item.identity));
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
    else if (
      context.currentLease &&
      (!lease || !previous || (lease.revision !== undefined && previous.revision !== lease.revision))
    )
      item.excluded = "changed";
    else if (previous && item !== previous) {
      const failedAuth = pool.health?.[previous.member.id]?.status === "invalid" || previous.excluded === "invalid";
      const enabled = failedAuth ? pool.autoSwitchOnAuthFailure : pool.autoSwitchOnRateLimit;
      if (!enabled && !context.manualMemberId) item.excluded = "switch_disabled";
      else if (!previous.organization || previous.organization !== item.organization) item.excluded = "organization";
      else if (
        !context.confirmTransfer &&
        (!policy || !scopeMatches(policy, context) || !authorized(previous) || !authorized(item))
      )
        item.excluded = "transfer_consent";
    }
    if (!item.excluded) seen.add(item.identity);
  }
  const eligible = candidates.filter((item) => !item.excluded);
  const tier = (item: AccountCandidate) => (item.billing === "metered" ? 2 : item.remaining === null ? 1 : 0);
  const load = (item: AccountCandidate) => context.activeLeaseCounts?.get(item.member.id) ?? 0;
  eligible.sort((left, right) => {
    const tierDiff = tier(left) - tier(right);
    if (tierDiff) return tierDiff;
    if (pool.strategy === "highest_headroom") {
      const diff = (right.remaining ?? 0) - (left.remaining ?? 0) || load(left) - load(right);
      if (diff) return diff;
    } else if (pool.strategy === "round_robin") {
      const diff =
        (pool.health?.[left.member.id]?.lastUsedAt ?? 0) - (pool.health?.[right.member.id]?.lastUsedAt ?? 0) ||
        load(left) - load(right);
      if (diff) return diff;
    }
    return left.member.priority - right.member.priority;
  });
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
  return { candidates, eligible, selected, sticky: Boolean(selected && selected === previous) };
}

export function previewAccountPool(pool: AccountPool, context: AccountRoutingContext) {
  const plan = planAccountPool(pool, context);
  const first = plan.selected;
  const backup =
    first && (pool.autoSwitchOnRateLimit || pool.autoSwitchOnAuthFailure)
      ? planAccountPool(
          { ...pool, autoSwitchOnRateLimit: true },
          {
            ...context,
            currentLease: {
              poolId: pool.id,
              memberId: first.member.id,
              targetKey: first.targetKey,
              revision: first.revision,
              pinnedAt: context.now,
            },
            excludeMemberIds: [first.member.id],
          },
        )
      : null;
  return { ...plan, backup };
}
