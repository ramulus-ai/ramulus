import type { HostSourceSummary } from "@ramulus/client";
import {
  type AccountExclusion,
  type AccountSummary,
  type AgentProfile,
  type QuotaObservation,
  quotaHeadroom,
  type UsageExecutorQuota,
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
      return t("accountChoice.billing");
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

export function accountLimits(account: AccountSummary | null | undefined, quota?: UsageExecutorQuota) {
  const limits = account?.rateLimits;
  if (quota?.profileId && !matchesProfileAccount(quota, account)) return limits;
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
    return { text: t("accountChoice.unknownQuota"), remaining: null, reset: null, expired: false, exhausted: false };
  }
  const { remaining, tightest, expired, exhausted } = quotaHeadroom(limits ?? null, now, model);
  if (expired) {
    const text = [t("usage.quotasStatusStale"), exhausted && t("usage.quotasStatusLimited")]
      .filter(Boolean)
      .join(" · ");
    return { text, remaining, reset: null, expired, exhausted };
  }
  const text = tightest
    ? `${quotaWindowLabel(t, tightest.label)} · ${remainingQuota(t, locale, remaining)}`
    : limits?.balanceDisplay ||
      limits?.windows.find(
        (window) => window.textOnly && (!model || !window.modelIds?.length || window.modelIds.includes(model)),
      )?.displayValue ||
      t("accountChoice.unknownQuota");
  const resetsAt = tightest?.resetsAt;
  const reset = resetsAt ? quotaResetTime(locale, resetsAt) : null;
  return {
    text: exhausted && remaining !== 0 ? `${t("usage.quotasStatusLimited")} · ${text}` : text,
    remaining,
    reset,
    expired,
    exhausted,
  };
}

export function quotaPercent(value: number, locale: string) {
  const clamped = Math.max(0, Math.min(100, value));
  const formatter = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 1 });
  return clamped > 0 && clamped < 1 ? `<${formatter.format(0.01)}` : formatter.format(clamped / 100);
}

export function remainingQuota(t: T, locale: string, remaining: number | null) {
  return remaining === null
    ? t("accountChoice.unknownQuota")
    : t("accountChoice.remaining", { value: quotaPercent(remaining, locale) });
}

export function accountQuotaResource(source?: HostSourceSummary) {
  const scope = JSON.stringify([
    source?.host?.id,
    source?.host?.dataEpoch,
    source?.authorization?.device,
    source?.authorization?.scope,
    source?.authorization?.expiresAt,
    source?.authorization?.workspaces,
    source?.capabilities,
  ]);
  return { key: `accountQuotas:${source?.reference ?? source?.key ?? "local"}:${scope}`, staleTimeMs: 30_000 };
}

type ProfileQuota = Pick<UsageExecutorQuota, "profileId" | "profileName" | "executor" | "source"> &
  Partial<Pick<UsageExecutorQuota, "provider" | "email" | "organizationId" | "workspaceAccountId">>;

export function matchesProfileAccount(quota: ProfileQuota, account?: AccountSummary | null) {
  if (!account) return true;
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
    return profile && q.source !== "gateway_live" && matchesProfileAccount(q, profile.lastAccountSummary)
      ? profile
      : null;
  }
  return q.profileName || q.source === "isolated_profile" ? null : undefined;
}

export function nativeQuotaKey(entry: AccountSummary | UsageExecutorQuota) {
  const native =
    "executor" in entry
      ? !entry.profileId && entry.source !== "gateway_live" && entry.nativeAccountId
      : entry.source === "native_store" && entry.id;
  return native ? JSON.stringify([entry.provider, native, entry.workspaceAccountId, entry.organizationId]) : null;
}

export function quotaNativeAccount(quota: UsageExecutorQuota, accounts: readonly AccountSummary[]) {
  const identity = nativeQuotaKey(quota);
  if (!identity) return undefined;
  const matches = accounts.filter((account) => nativeQuotaKey(account) === identity);
  return matches.length === 1 ? matches[0] : undefined;
}
