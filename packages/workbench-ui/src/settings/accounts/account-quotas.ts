import type { HostSourceSummary, HostStore } from "@ramulus/client";
import {
  type AccountExclusion,
  type AccountSummary,
  type AgentProfile,
  type ExecutorInfo,
  type QuotaObservation,
  quotaHeadroom,
  quotaSubjectMatches,
  quotaWindowsForModel,
  type UsageExecutorQuota,
  type UsageQuotaRecheckRequest,
  type UsageSourceScope,
} from "@ramulus/core";
import type { T } from "../../i18n.tsx";

export function exclusionLabel(reason: AccountExclusion, t: T) {
  switch (reason) {
    case "disabled":
      return t("accounts.poolStatusDisabled");
    case "invalid":
      return t("accounts.poolStatusInvalid");
    case "cooling_down":
      return t("conv.poolCoolingDownTag");
    case "exhausted":
      return t("accountChoice.exhausted");
    case "shared_login":
      return t("accounts.poolMemberNativeDefault");
    case "unknown_billing":
      return t("accountChoice.noBillingProof");
    case "unknown_quota":
      return t("accountChoice.quotaMissing");
    case "paid_consent":
      return t("accountChoice.cost");
    case "duplicate":
      return t("accountChoice.duplicate");
    case "scope":
      return t("accountChoice.scope");
    case "organization":
      return t("accountChoice.org");
    case "transfer_consent":
      return t("accountChoice.transfer");
    default:
      return t("accountChoice.unavailable");
  }
}

export function quotaWindowLabel(t: T, label: string) {
  switch (label) {
    case "5-hour window":
      return t("usage.quotasWindow5h");
    case "24-hour window":
      return t("usage.quotasWindow24h");
    case "7-day window":
      return t("usage.quotasWindow7d");
    case "30-day window":
      return t("usage.quotasWindow30d");
    default:
      return label;
  }
}

export function accountStatus(account?: AccountSummary | null, profile?: AgentProfile, now = Date.now()) {
  if (profile?.loginUnconfirmed) return "invalid";
  if (account?.expiresAt != null && account.expiresAt <= now) return "expired";
  return account?.status;
}

// The shortcut only describes saved logins. An installed tool can need setup
// without having an account, and a pending import needs verification first.
export function countExpiredLogins(
  executors: readonly ExecutorInfo[] | undefined,
  profiles: readonly AgentProfile[] | undefined,
  now: number,
) {
  const needsLogin = (account?: AccountSummary | null) => {
    if (!account?.id || account.authKind !== "subscription_oauth") return false;
    const status = accountStatus(account, undefined, now);
    return status === "invalid" || status === "expired";
  };
  let count = 0;
  for (const executor of executors ?? []) {
    if (executor.kind !== "external") continue;
    for (const account of executor.auth?.accounts ?? []) {
      if (account.source === "native_store" && needsLogin(account)) count++;
    }
  }
  for (const profile of profiles ?? []) {
    if (!profile.loginUnconfirmed && !profile.importRecovery && needsLogin(profile.lastAccountSummary)) count++;
  }
  return count;
}

export function accountLimits(
  account: AccountSummary | null | undefined,
  quota?: UsageExecutorQuota | null,
  profile?: AgentProfile,
) {
  // A refused observation also invalidates any percentage in a profile or native summary.
  if (quota === null || quota?.readError === "access_denied" || quota?.readError === "identity_changed") return null;
  const limits = account?.rateLimits && !quotaSubjectMatches(account.rateLimits, account) ? null : account?.rateLimits;
  if (profile?.loginUnconfirmed) return null;
  if (quota?.profileId && !matchesProfileAccount(quota, account, profile)) return limits;
  if (!quota || (limits && limits.updatedAt > (quota.updatedAt ?? 0))) return limits;
  return quota;
}

export function quotaResetTime(locale: string, timestamp: number) {
  return new Intl.DateTimeFormat(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(
    timestamp,
  );
}

export function quotaSummary(
  t: T,
  locale: string,
  limits: QuotaObservation | null | undefined,
  model?: string | null,
  now = Date.now(),
) {
  if (limits && "status" in limits && (limits.status === "expired" || limits.status === "error")) {
    return {
      missing: true,
      text: t("accountChoice.unknownQuota"),
      remaining: null,
      reset: null,
      expired: false,
      exhausted: false,
    };
  }
  const { remaining, tightest, expired, exhausted, resetAt } = quotaHeadroom(limits ?? null, now, model);
  if (expired) {
    const text = [t("usage.quotasStatusStale"), exhausted && t("usage.quotasStatusLimited")]
      .filter(Boolean)
      .join(" · ");
    return { text, remaining, reset: resetAt ? quotaResetTime(locale, resetAt) : null, expired, exhausted };
  }
  let text = tightest
    ? `${quotaWindowLabel(t, tightest.label)} · ${remainingQuota(t, locale, remaining)}`
    : limits?.balanceDisplay;
  let resetsAt = tightest?.resetsAt;
  let stale = false;
  if (!text) {
    let unread = false;
    for (const window of quotaWindowsForModel(limits?.windows ?? [], model)) {
      const value = quotaWindowValue(t, locale, window);
      if (!value) continue;
      if (window.notReadSince != null || (window.resetsAt != null && window.resetsAt <= now)) {
        unread ||= window.notReadSince != null;
        stale = true;
        continue;
      }
      text = [quotaWindowLabel(t, window.label), quotaWindowScope(t, window), value].filter(Boolean).join(" · ");
      resetsAt = window.resetsAt;
      stale = false;
      break;
    }
    if (!text && !stale && !exhausted)
      return {
        missing: true,
        text: t("accountChoice.unknownQuota"),
        remaining,
        reset: null,
        expired: false,
        exhausted,
      };
    text ||= unread
      ? t("quotaObservation.unread")
      : stale
        ? t("usage.quotasStatusStale")
        : t("accountChoice.unknownQuota");
  }
  if (exhausted) resetsAt = resetAt;
  const reset = resetsAt ? quotaResetTime(locale, resetsAt) : null;
  return {
    text: exhausted && remaining !== 0 ? `${t("usage.quotasStatusLimited")} · ${text}` : text,
    remaining,
    reset,
    expired: stale,
    exhausted,
  };
}

export function quotaPercent(value: number, locale: string) {
  const clamped = Math.max(0, Math.min(100, value));
  const formatter = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
  if (clamped >= 99.95 && clamped < 100) return `>${formatter.format(0.999)}`;
  return clamped > 0 && clamped < 1 ? `<${formatter.format(0.01)}` : formatter.format(clamped / 100);
}

type Window = QuotaObservation["windows"][number];

// Older readers may omit textOnly and still supply a placeholder usedPercent.
export function isPercentageWindow(window: Window) {
  return (
    !window.textOnly &&
    window.notReadSince == null &&
    !window.unlimited &&
    window.amount == null &&
    window.limit == null &&
    window.balance == null &&
    !window.unit &&
    !window.pool
  );
}

export function quotaWindowValue(t: T, locale: string, window: Window) {
  if (window.notReadSince != null) return t("quotaObservation.unread");
  if (window.unlimited) return t("quotaObservation.unlimited");
  if (window.displayValue && window.textOnly) return window.displayValue;
  const value = window.balance ?? window.amount;
  if (value == null && window.limit == null) return null;
  const number = new Intl.NumberFormat(locale, { maximumSignificantDigits: 15 });
  const amount = value == null ? "—" : number.format(value);
  const count = window.limit != null && window.balance == null ? `${amount} / ${number.format(window.limit)}` : amount;
  return [count, window.unit].filter(Boolean).join(" ");
}

export function quotaWindowScope(t: T, window: Window) {
  return [
    window.modelIds?.join(", "),
    (window.scope === "unknown" || window.modelIds?.length === 0) && t("quotaObservation.unknownScope"),
    window.aside && t("quotaObservation.extra"),
    window.credits && t("quotaObservation.credits"),
    window.pool,
  ]
    .filter(Boolean)
    .join(" · ");
}

export function quotaReadNote(t: T, quota?: UsageExecutorQuota) {
  if (quota?.readError === "access_denied") return t("quotaObservation.denied");
  if (quota?.readError === "identity_changed") return t("quotaObservation.changed");
  if (quota?.readError === "throttled") return t("quotaObservation.throttled");
  if (quota?.readError) return t("quotaObservation.failed");
  if (quota?.readDeferred) return t("quotaObservation.deferred");
  return null;
}

export function sharedBalanceLabel(t: T, quota?: UsageExecutorQuota) {
  if (quota?.sharedBalance || quota?.creditsPool) return t("quotaObservation.shared");
  return quota?.maybeShared ? t("quotaObservation.possiblyShared") : null;
}

export function remainingQuota(t: T, locale: string, remaining: number | null) {
  return remaining === null
    ? t("accountChoice.unknownQuota")
    : t("accountChoice.remaining", { value: quotaPercent(remaining, locale) });
}

export function accountQuotasFromReport(source: UsageSourceScope, quotas: readonly UsageExecutorQuota[]) {
  if (source !== "ramulus") return null;
  // Retain the Host cursor attached to an unmodified quota projection.
  return quotas.some((row) => row.source === "native_log")
    ? quotas.filter((row) => row.source !== "native_log")
    : quotas;
}

export function accountReadScope(source?: HostSourceSummary, host?: Pick<HostStore, "scopeForResource">) {
  // Directory references already encode the grant. Standalone clients expose it via the store scope.
  const standalone = source ? null : host?.scopeForResource?.();
  const scope = JSON.stringify([
    source?.host?.id ?? standalone?.hostId,
    source?.host?.dataEpoch ?? standalone?.dataEpoch,
    standalone?.grantId,
    source?.authorization?.device,
    source?.authorization?.scope,
    source?.authorization?.expiresAt,
    source?.authorization?.workspaces,
    source?.capabilities,
  ]);
  return `${source?.reference ?? source?.key ?? "local"}:${scope}`;
}

export function accountQuotaResource(source?: HostSourceSummary, host?: Pick<HostStore, "scopeForResource">) {
  return { key: `accountQuotas:${accountReadScope(source, host)}`, staleTimeMs: 30_000, retryOnReconnect: true };
}

export function accountVaultResource(source?: HostSourceSummary, host?: Pick<HostStore, "scopeForResource">) {
  return {
    key: `vault:status:${accountReadScope(source, host)}`,
    staleTimeMs: 30_000,
    retryOnReconnect: true,
    tags: ["vault:status"],
  };
}

export function gatewayRecheckRequest(quota?: UsageExecutorQuota): UsageQuotaRecheckRequest | null {
  if (quota?.source !== "gateway_live" || !quota.gateway?.recheckId) return null;
  return {
    gatewayKey: quota.gateway.key,
    quotaId: quota.id,
    recheckId: quota.gateway.recheckId,
    ...(quota.configRevision ? { configRevision: quota.configRevision } : {}),
  };
}

type ProfileQuota = Pick<UsageExecutorQuota, "profileId" | "profileName" | "executor" | "source"> &
  Partial<
    Pick<
      UsageExecutorQuota,
      "provider" | "email" | "organizationId" | "workspaceAccountId" | "profileAccountId" | "configRevision"
    >
  >;

export function matchesProfileAccount(quota: ProfileQuota, account?: AccountSummary | null, profile?: AgentProfile) {
  if (quota.source === "native_log" || quota.source === "gateway_live") return false;
  if (quota.configRevision && profile && quota.configRevision !== profile.configRevision) return false;
  if (!account) return !quota.profileAccountId;
  if (quota.profileAccountId) {
    return (
      quota.profileAccountId === account.id &&
      quota.provider === account.provider &&
      quota.organizationId === account.organizationId &&
      quota.workspaceAccountId === account.workspaceAccountId
    );
  }
  return (
    (!quota.provider || quota.provider === account.provider) &&
    (!quota.email || !account.email || quota.email.toLowerCase() === account.email.toLowerCase()) &&
    (!quota.organizationId || !account.organizationId || quota.organizationId === account.organizationId) &&
    (!quota.workspaceAccountId ||
      !account.workspaceAccountId ||
      quota.workspaceAccountId === account.workspaceAccountId)
  );
}

// Undefined is native. Null is an isolated row whose target is missing or ambiguous.
export function quotaProfile(q: ProfileQuota, profiles: readonly AgentProfile[]): AgentProfile | null | undefined {
  if (q.profileId) {
    const profile = profiles.find((item) => item.id === q.profileId && item.executor === q.executor);
    return profile && matchesProfileAccount(q, profile.lastAccountSummary, profile) ? profile : null;
  }
  return q.profileName || q.source === "isolated_profile" ? null : undefined;
}

export function nativeQuotaKey(entry: AccountSummary | UsageExecutorQuota) {
  const native =
    "executor" in entry
      ? !entry.profileId &&
        (entry.source === "native_account" || entry.source === "live_probe") &&
        entry.nativeAccountId
      : entry.source === "native_store" && entry.id;
  return native ? JSON.stringify([entry.provider, native, entry.workspaceAccountId, entry.organizationId]) : null;
}

export function quotaNativeAccount(quota: UsageExecutorQuota, accounts: readonly AccountSummary[]) {
  const identity = nativeQuotaKey(quota);
  if (!identity) return undefined;
  const matches = accounts.filter((account) => nativeQuotaKey(account) === identity);
  return matches.length === 1 ? matches[0] : undefined;
}
