import { getProviderLinks, quotaHeadroom, type UsageExecutorQuota, type UsageQuotaWindow } from "@ramulus/core";
import { useState } from "react";
import { useLocale, useT } from "../../i18n.tsx";
import { ExecLogo, Icon, ProviderLogo } from "../../icons.tsx";
import { openExternalUrl } from "../../platform-io.ts";
import { useShell } from "../../shell/context.ts";
import { triggerHaptic } from "../../shell/environment.ts";
import { safeEndpoint } from "./account-center.ts";
import { quotaPercent, quotaWindowLabel, remainingQuota } from "./account-quotas.ts";
import { GatewayRepair } from "./GatewayRepair.tsx";
import { useAccountClock } from "./use-account-clock.ts";

export interface AccountQuotaCardActions {
  local?: boolean;
  onManageCredentials?: ((quota: UsageExecutorQuota) => void) | undefined;
  recheck?: (() => void) | undefined;
  refreshing?: boolean;
  canRelogin?: (q: UsageExecutorQuota) => boolean;
  onRelogin?: (q: UsageExecutorQuota) => void;
  canSwitch?: (q: UsageExecutorQuota) => boolean;
  onSwitch?: (q: UsageExecutorQuota) => void | Promise<void>;
  canStartChat?: (q: UsageExecutorQuota) => boolean;
  onStartChat?: (q: UsageExecutorQuota) => void;
  busyId?: string | null;
}

type QuotaFilter = "active" | "windows" | "accounts" | "expired" | "all";
type ResetCountdown = { kind: "passed" } | { kind: "soon" } | { kind: "in"; label: string } | null;

function formatResetCountdown(resetsAt: number | null, now: number): ResetCountdown {
  if (resetsAt == null || !Number.isFinite(resetsAt)) return null;
  const diffMs = resetsAt - now;
  if (diffMs <= 0) return { kind: "passed" };
  if (diffMs <= 60_000) return { kind: "soon" };
  const totalMins = Math.round(diffMs / 60_000);
  const days = Math.floor(totalMins / (60 * 24));
  const hours = Math.floor((totalMins % (60 * 24)) / 60);
  const mins = totalMins % 60;
  if (days > 0) return { kind: "in", label: hours > 0 ? `${days}d ${hours}h` : `${days}d` };
  if (hours > 0) return { kind: "in", label: mins > 0 ? `${hours}h ${mins}m` : `${hours}h` };
  return { kind: "in", label: `${mins}m` };
}

function groupQuotaWindows(
  windows: readonly UsageQuotaWindow[],
): Array<{ group: string | null; items: UsageQuotaWindow[] }> {
  const groups = new Map<string, { group: string | null; items: UsageQuotaWindow[] }>();
  for (const w of windows) {
    const key = w.group ?? "";
    const existing = groups.get(key);
    if (existing) {
      existing.items.push(w);
    } else {
      groups.set(key, { group: w.group ?? null, items: [w] });
    }
  }
  return [...groups.values()];
}

function isQuotaAttention(q: UsageExecutorQuota): boolean {
  return q.status === "expired" || q.status === "error";
}

function hasNumericQuotaWindow(q: UsageExecutorQuota): boolean {
  return q.windows.some((w) => !w.textOnly);
}

export function relativeTimeLabel(ts: number, now: number): string {
  const diffSec = Math.max(0, Math.round((now - ts) / 1000));
  if (diffSec < 60) return "<1m";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return `${days}d`;
  return new Date(ts).toISOString().slice(0, 10);
}

function AccountQuotaCard({
  q,
  nowTs,
  actions,
}: {
  q: UsageExecutorQuota;
  nowTs: number;
  actions?: AccountQuotaCardActions | undefined;
}) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const localizeWindowLabel = (label: string) => quotaWindowLabel(t, label);

  const localizeGroupLabel = (group: string) =>
    group === "Gemini Models"
      ? t("usage.quotasGroupGemini")
      : group === "Claude and GPT models"
        ? t("usage.quotasGroupThirdParty")
        : group;

  const authKindLabel = (kind: UsageExecutorQuota["authKind"]) => {
    switch (kind) {
      case "subscription_oauth":
        return t("usage.quotasAuthSubscription");
      case "api_key":
        return t("usage.quotasAuthApiKey");
      case "custom_gateway":
        return t("usage.quotasAuthGateway");
      case "cloud_iam":
        return t("usage.quotasAuthCloud");
      case "local_model":
        return t("usage.quotasAuthLocal");
      default:
        return null;
    }
  };

  const sourceLabel = (q: UsageExecutorQuota) => {
    if (q.source === "native_log") {
      return q.stale ? t("usage.quotasSourceLogStale") : t("usage.quotasSourceLog");
    }
    if (q.source === "gateway_live") {
      return t("usage.quotasSourceGateway", { gateway: q.gatewayLabel || "Magpie" });
    }
    if (q.source === "live_probe") return t("usage.quotasSourceLive");
    if (q.source === "isolated_profile") return t("usage.quotasSourceProfile");
    if (q.source === "host_vault") return t("usage.quotasSourceVault");
    return t("usage.quotasSourceNative");
  };

  const noWindowNote = (q: UsageExecutorQuota) => {
    if (q.status === "expired" || q.status === "error") {
      return q.statusDetail || t("usage.quotasExpiredNote");
    }
    if (q.status === "unknown") return t("usage.quotasUnknownNote");
    if (q.authKind === "api_key") return t("usage.quotasApiKeyNote");
    if (q.authKind === "custom_gateway") return t("usage.quotasGatewayNote");
    if (q.authKind === "cloud_iam") return t("usage.quotasCloudNote");
    if (q.authKind === "local_model") return t("usage.quotasLocalNote");
    return t("usage.quotasPlanOnly");
  };

  const { expired, exhausted } = quotaHeadroom(q, nowTs);
  const statusMeta = (q: UsageExecutorQuota): { cls: string; text: string } => {
    if (q.source === "host_vault") {
      if (isQuotaAttention(q)) return { cls: "err", text: t("accounts.vaultInvalid") };
      if (q.status === "unknown") return { cls: "", text: t("accounts.vaultUnverified") };
    }
    if (q.status === "expired") return { cls: "att", text: t("usage.quotasStatusExpired") };
    if (q.status === "error") return { cls: "err", text: t("usage.quotasStatusError") };
    if (expired) return { cls: "att", text: t("usage.quotasStatusStale") };
    if (q.status === "rate_limited" || exhausted) {
      return { cls: "err", text: t("usage.quotasStatusLimited") };
    }
    if (q.status === "available") return { cls: "", text: t("usage.quotasStatusStandby") };
    if (q.status === "unknown") return { cls: "", text: t("usage.quotasStatusUnknown") };
    return { cls: "ok", text: t("usage.quotasStatusActive") };
  };

  const st = statusMeta(q);
  const attention = isQuotaAttention(q);
  const groups = groupQuotaWindows(q.windows);
  const identity = [
    q.email,
    ...(q.accountLabel?.split(" · ") ?? []).map((part) =>
      q.source === "host_vault" ? safeEndpoint(part) || part : part,
    ),
    q.orgOrWorkspace,
    safeEndpoint(q.gateway?.origin),
  ];
  const kind = authKindLabel(q.authKind);
  if (!identity.some(Boolean)) identity.push(q.provider);
  if (kind && (!q.windows.length || q.authKind !== "subscription_oauth")) identity.push(kind);
  const seen = new Set([q.executorLabel.trim().toLowerCase()]);
  const parts = identity.flatMap((value) => {
    const part = value?.trim();
    if (!part || seen.has(part.toLowerCase())) return [];
    seen.add(part.toLowerCase());
    return [part];
  });
  const subtitle = parts.join(" · ");

  const updatedLabel =
    q.updatedAt && q.updatedAt > 0
      ? nowTs - q.updatedAt < 60_000
        ? t("usage.quotasUpdatedJustNow")
        : t("usage.quotasUpdatedAgo", { time: relativeTimeLabel(q.updatedAt, nowTs) })
      : null;

  return (
    <article
      data-account-id={q.id}
      tabIndex={q.source === "gateway_live" ? -1 : undefined}
      className={`usage-quota-card${attention ? " is-expired" : ""}${expired ? " is-stale" : ""}`}
    >
      <div className="usage-quota-head">
        <span className="usage-icon-tile" aria-hidden="true">
          {q.source === "host_vault" && q.provider ? (
            <ProviderLogo provider={q.provider} kind={q.authKind === "custom_gateway" ? "custom_gateway" : "api_key"} />
          ) : (
            <ExecLogo executor={q.executor} />
          )}
        </span>
        <div className="usage-quota-title-row">
          <strong className="ell">{q.executorLabel}</strong>
          {q.plan ? <span className="usage-pill">{q.plan}</span> : null}
          {q.profileName ? (
            <span className="usage-pill is-sub">{q.profileName}</span>
          ) : q.gatewayLabel ? (
            <span className="usage-pill is-sub">{q.gatewayLabel}</span>
          ) : null}
        </div>
        <span className={`set-status${st.cls ? ` ${st.cls}` : ""}`}>{st.text}</span>
        {subtitle ? <small className="usage-quota-identity">{subtitle}</small> : null}
      </div>

      {(q.source === "gateway_live" || q.source === "host_vault") && attention ? null : q.windows.length > 0 ? (
        <div className="usage-quota-windows">
          {groups.map((grp, gIdx) => (
            <div key={grp.group ?? `grp-${gIdx}`} className="usage-quota-group">
              {grp.group ? <span className="usage-quota-group-h">{localizeGroupLabel(grp.group)}</span> : null}
              {grp.items.map((w) => {
                const reset = formatResetCountdown(w.resetsAt, nowTs);
                const winLabel = localizeWindowLabel(w.label);
                const resetText =
                  reset?.kind === "in"
                    ? t("usage.quotasResetIn", { time: reset.label })
                    : reset?.kind === "soon"
                      ? t("usage.quotasResetSoon")
                      : reset?.kind === "passed"
                        ? t("usage.quotasResetPassed")
                        : null;
                if (w.textOnly) {
                  return (
                    <div key={w.id} className="usage-quota-kv">
                      <span className="usage-quota-win-lbl">{winLabel}</span>
                      <span className="usage-quota-win-meta num">
                        <strong>{w.displayValue ?? "—"}</strong>
                        {resetText ? <small className="dim">{resetText}</small> : null}
                      </span>
                    </div>
                  );
                }
                const pct = Math.max(0, Math.min(100, w.usedPercent));
                const remaining = remainingQuota(t, locale, 100 - pct);
                const original = t("accountChoice.used", { value: quotaPercent(pct, locale) });
                const resetAt = w.resetsAt
                  ? new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(w.resetsAt)
                  : null;
                const historical = q.stale || reset?.kind === "passed";
                const tone = pct >= 90 ? "is-crit" : pct >= 75 ? "is-high" : "";
                return (
                  <div key={w.id} className="usage-quota-win">
                    <div className="usage-quota-win-row">
                      <span className="usage-quota-win-lbl">{winLabel}</span>
                      <span className="usage-quota-win-meta num">
                        <strong title={original}>{historical ? original : remaining}</strong>
                        {resetText ? (
                          <small className="dim">
                            <span>{resetText}</span>
                            {resetAt ? ` · ${resetAt}` : null}
                          </small>
                        ) : null}
                      </span>
                    </div>
                    {!historical && (
                      <div className="usage-quota-track">
                        <meter
                          className="sr-only"
                          aria-label={winLabel}
                          min={0}
                          max={100}
                          value={100 - pct}
                          aria-valuetext={remaining}
                        />
                        <span className={`usage-quota-fill ${tone}`.trim()} style={{ width: `${100 - pct}%` }} />
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      ) : q.balanceDisplay ? (
        <div className="usage-quota-kv">
          <span className="usage-quota-win-lbl">{t("usage.quotasBalance")}</span>
          <strong className="num">{q.balanceDisplay}</strong>
        </div>
      ) : (
        <p
          className={`usage-quota-note${attention ? " is-warn" : " dim"}${q.statusDetail ? " has-detail" : ""}`}
          title={q.statusDetail ?? undefined}
        >
          {noWindowNote(q)}
        </p>
      )}

      <div className="usage-quota-foot-row">
        <small className="usage-quota-foot dim">{sourceLabel(q)}</small>
        <div className="usage-quota-foot-badges">
          {q.windows.length > 0 && q.balanceDisplay ? (
            <span className="usage-quota-badge num">
              {t("usage.quotasBalance")} · {q.balanceDisplay}
            </span>
          ) : null}
          {(q.resetCreditsAvailable ?? 0) > 0 ? (
            <span className="usage-quota-badge num">
              {t("usage.quotasResetCredits", { n: q.resetCreditsAvailable ?? 0 })}
            </span>
          ) : null}
          {updatedLabel ? <small className="usage-quota-foot dim">{updatedLabel}</small> : null}
        </div>
      </div>

      {(() => {
        const recheck = actions?.recheck && (
          <button className="btn xs" type="button" disabled={actions.refreshing} onClick={actions.recheck}>
            {t(actions.refreshing ? "common.loading" : "accountChoice.refresh")}
          </button>
        );
        if (q.source === "host_vault" && (attention || q.status === "unknown")) {
          if (!actions?.onManageCredentials) return null;
          return (
            <div className="usage-quota-actions">
              <button className="btn xs" type="button" onClick={() => actions.onManageCredentials?.(q)}>
                {t("accounts.vaultSection")}
                <Icon name="arrowR" cls="xs" />
              </button>
            </div>
          );
        }
        if (q.source === "gateway_live" && attention)
          return (
            <GatewayRepair
              local={Boolean(actions?.local)}
              quota={q}
              onRecheck={actions?.recheck}
              refreshing={Boolean(actions?.refreshing)}
            />
          );
        const showRelogin = attention && Boolean(actions?.onRelogin && (actions.canRelogin?.(q) ?? true));
        const showSwitch = !attention && Boolean(actions?.onSwitch && actions.canSwitch?.(q));
        const showChat = !attention && !exhausted && Boolean(actions?.onStartChat && actions.canStartChat?.(q));
        const showRecheck = !attention && (expired || exhausted || q.status === "rate_limited") && recheck;
        if (q.source === "gateway_live")
          return showRecheck ? <div className="usage-quota-actions">{showRecheck}</div> : null;
        const links = getProviderLinks(q.provider ?? q.executor);
        const billingUrl = links.billingUrl ?? links.apiKeyUrl;
        if (!showRelogin && !showSwitch && !showChat && !billingUrl && !showRecheck) return null;
        const isBusy = actions?.busyId === q.id;
        return (
          <div className="usage-quota-actions">
            {showRecheck}
            {showRelogin ? (
              <button
                type="button"
                className="btn xs primary"
                disabled={isBusy}
                onClick={() => actions?.onRelogin?.(q)}
              >
                <Icon name="key" cls="xs" />
                {t("accounts.quotaActionRelogin")}
              </button>
            ) : null}
            {showSwitch ? (
              <button type="button" className="btn xs" disabled={isBusy} onClick={() => void actions?.onSwitch?.(q)}>
                {t("accountChoice.shared")}
              </button>
            ) : null}
            {showChat ? (
              <button
                type="button"
                className="btn xs ghost"
                disabled={isBusy}
                onClick={() => actions?.onStartChat?.(q)}
              >
                {t("accounts.quotaActionChat")}
              </button>
            ) : null}
            {billingUrl ? (
              <button type="button" className="btn xs ghost" onClick={() => openExternalUrl(billingUrl, api.platform)}>
                <span>{t("accounts.quotaActionBilling")}</span>
                <Icon name="externalLink" cls="xs" />
              </button>
            ) : null}
          </div>
        );
      })()}
    </article>
  );
}

export function AccountQuotaList({
  quotas,
  now: observedAt,
  showAll = false,
  actions,
}: {
  quotas: readonly UsageExecutorQuota[];
  now: number;
  showAll?: boolean;
  actions?: AccountQuotaCardActions | undefined;
}) {
  const api = useShell();
  const t = useT();
  const [filter, setFilter] = useState<QuotaFilter | null>(null);
  const now = Math.max(observedAt, useAccountClock({ quotas }));
  const connected = quotas.filter((q) => !isQuotaAttention(q));
  const rows = {
    all: quotas,
    active: connected.filter((quota) => {
      const { expired, exhausted } = quotaHeadroom(quota, now);
      return !expired && !exhausted && (quota.status === "active" || quota.status === "available");
    }),
    windows: connected.filter(hasNumericQuotaWindow),
    accounts: connected.filter((q) => !hasNumericQuotaWindow(q)),
    expired: quotas.filter(isQuotaAttention),
  };
  const options: { id: QuotaFilter; label: string }[] = [
    { id: "all", label: t("usage.quotasFilterAll", { n: quotas.length }) },
  ];
  if (rows.active.length && rows.active.length < quotas.length)
    options.push({ id: "active", label: t("usage.quotasFilterActive", { n: rows.active.length }) });
  if (rows.windows.length)
    options.push({ id: "windows", label: t("usage.quotasFilterWindows", { n: rows.windows.length }) });
  if (rows.accounts.length)
    options.push({ id: "accounts", label: t("usage.quotasFilterAccounts", { n: rows.accounts.length }) });
  if (rows.expired.length)
    options.push({
      id: "expired",
      label: rows.expired.some((quota) => quota.status === "error" || quota.source === "host_vault")
        ? t("accountChoice.attention")
        : t("usage.quotasFilterExpired", { n: rows.expired.length }),
    });

  const showFilters =
    rows.expired.length > 0 || (rows.windows.length > 0 && rows.accounts.length > 0) || quotas.length > 4;
  const defaultFilter =
    showAll || !showFilters
      ? "all"
      : rows.windows.length && connected.length > 6
        ? "windows"
        : rows.active.length && rows.active.length === connected.length && rows.expired.length
          ? "active"
          : "all";
  const selected = filter && options.some((opt) => opt.id === filter) && showFilters ? filter : defaultFilter;
  return (
    <>
      {showFilters ? (
        <div className="usage-quotas-filters" role="tablist" aria-label={t("usage.quotasSection")}>
          {options.map((opt) => (
            <button
              key={opt.id}
              type="button"
              role="tab"
              aria-selected={selected === opt.id}
              className={`usage-quota-filter-pill${selected === opt.id ? " is-active" : ""}${opt.id === "expired" ? " is-warn" : ""}`}
              onClick={() => {
                triggerHaptic(api.platform, api.ui, "selection");
                setFilter(opt.id);
              }}
            >
              {opt.id === "expired" ? <i className="usage-quota-warn-dot" aria-hidden="true" /> : null}
              {opt.label}
            </button>
          ))}
        </div>
      ) : null}
      <div className="usage-quotas-grid">
        {rows[selected].map((q) => (
          <AccountQuotaCard key={q.id} q={q} nowTs={now} actions={actions} />
        ))}
      </div>
    </>
  );
}
