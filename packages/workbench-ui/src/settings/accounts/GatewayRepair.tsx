import { getProviderCatalogEntry, type UsageExecutorQuota } from "@ramulus/core";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import type { WorkbenchPlatform } from "../../platform.ts";
import { useShell } from "../../shell/context.ts";
import { safeEndpoint } from "./account-center.ts";
import { gatewayRecheckRequest } from "./account-quotas.ts";
import type { GatewayQuotaRecheck } from "./use-gateway-quota-recheck.ts";

type MagpieApp = NonNullable<WorkbenchPlatform["magpieApp"]>;
const checks = new WeakMap<MagpieApp, Promise<boolean>>();
const magpieOrigin = safeEndpoint(getProviderCatalogEntry("magpie")?.defaultBaseUrl);

function checkApp(app: MagpieApp) {
  const current = checks.get(app);
  if (current) return current;
  const check = app("check")
    .catch(() => false)
    .finally(() => checks.delete(app));
  checks.set(app, check);
  return check;
}

export function GatewayQuotaActions({
  local,
  quota,
  onRecheck,
  upstream,
  repair,
  refreshing,
  context,
}: {
  local: boolean;
  quota: UsageExecutorQuota | undefined;
  onRecheck: (() => void) | undefined;
  upstream: GatewayQuotaRecheck | undefined;
  repair: boolean;
  refreshing: boolean;
  context?: string;
}) {
  const { platform, overlays } = useShell();
  const t = useT();
  const guidance = useRef<HTMLSpanElement>(null);
  const retry = useRef<HTMLButtonElement>(null);
  const description = useId();
  const describedBy = context ? `${context} ${description}` : description;
  const selection = upstream && gatewayRecheckRequest(quota);
  const pending = Boolean(selection && upstream?.pending === selection.recheckId);
  useLayoutEffect(() => {
    if (!repair) return;
    const group = guidance.current?.parentElement;
    return () => {
      // A successful repair keeps the snapshot button available. Preserve keyboard focus on it.
      if (group?.contains(document.activeElement) && document.activeElement !== retry.current)
        group.closest("article")?.focus({ preventScroll: true });
    };
  }, [repair]);
  const app =
    local &&
    platform.kind === "desktop" &&
    quota?.source === "gateway_live" &&
    quota.status === "expired" &&
    quota.gateway?.management === "local_magpie" &&
    quota.gateway.origin === magpieOrigin
      ? platform.magpieApp
      : undefined;
  const [ready, setReady] = useState(false);
  const [opening, setOpening] = useState(false);
  useEffect(() => {
    setReady(false);
    if (!app) return;
    let active = true;
    void checkApp(app).then((available) => {
      if (active) setReady(available);
    });
    return () => {
      active = false;
    };
  }, [app]);
  const open = async (button: HTMLButtonElement) => {
    if (!app || opening) return;
    setOpening(true);
    try {
      if (!(await app("open").catch(() => false))) {
        const hint = guidance.current;
        if (hint && document.activeElement === button) {
          (retry.current ?? hint).focus();
        }
        setReady(false);
        overlays.toast(t("accountChoice.openMagpieFailed"), { kind: "err" });
      }
    } finally {
      setOpening(false);
    }
  };
  return (
    <div className="usage-quota-actions">
      <span ref={guidance} tabIndex={-1} id={description} className={repair ? undefined : "sr-only"}>
        {repair
          ? t(quota?.status === "error" ? "accountChoice.gatewayError" : "accountChoice.repair", {
              gateway: quota?.gatewayLabel || t("usage.quotasAuthGateway"),
            })
          : (quota?.accountLabel ?? quota?.gatewayLabel ?? quota?.executorLabel)}
      </span>
      {app && ready && (
        <button
          type="button"
          className="btn xs account-open-magpie"
          onClick={(event) => void open(event.currentTarget)}
          aria-describedby={describedBy}
          aria-disabled={opening}
          aria-busy={opening}
        >
          {t(opening ? "common.loading" : "accountChoice.openMagpie")}
          <Icon name="externalLink" cls="xs" />
        </button>
      )}
      {onRecheck && (
        <button
          ref={retry}
          type="button"
          className="btn xs"
          title={t("quotaObservation.reread", { gateway: quota?.gatewayLabel ?? "Magpie" })}
          aria-disabled={refreshing || Boolean(upstream?.pending)}
          aria-busy={refreshing}
          aria-describedby={describedBy}
          onClick={() => {
            if (!refreshing && !upstream?.pending) onRecheck();
          }}
        >
          {t(refreshing ? "common.loading" : "quotaObservation.readSnapshot")}
        </button>
      )}
      {selection && upstream && (
        <button
          type="button"
          className="btn xs"
          aria-describedby={describedBy}
          aria-disabled={refreshing || Boolean(upstream.pending)}
          aria-busy={pending}
          onClick={() => {
            if (!refreshing && !upstream.pending) upstream.request(selection);
          }}
        >
          {t(pending ? "quotaObservation.requesting" : "quotaObservation.checkUpstream")}
        </button>
      )}
    </div>
  );
}
