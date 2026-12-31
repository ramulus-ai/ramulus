import { type HostClient, HostRequestError, type HostSourceSummary } from "@ramulus/client";
import type { UsageQuotaRecheckRequest, UsageQuotaRecheckResult } from "@ramulus/core";
import { useLayoutEffect, useRef, useState } from "react";
import { useT } from "../../i18n.tsx";
import { useShell } from "../../shell/context.ts";
import { accountQuotaResource } from "./account-quotas.ts";

const resultMessage = {
  requested: "quotaObservation.requested",
  throttled: "quotaObservation.throttled",
  access_denied: "quotaObservation.recheckDenied",
  unavailable: "quotaObservation.unconfirmed",
  identity_changed: "quotaObservation.changed",
  unsupported: "quotaObservation.unsupported",
} as const;

export interface GatewayQuotaRecheck {
  pending: string | null;
  request: (selection: UsageQuotaRecheckRequest) => void;
}

/** One deliberate action per page, shared by its account center and quota cards. */
export function useGatewayQuotaRecheck(
  client: HostClient,
  source: HostSourceSummary | undefined,
  hostKey: string,
  enabled: boolean,
): GatewayQuotaRecheck | undefined {
  const { host, overlays } = useShell();
  const t = useT();
  const [pending, setPending] = useState<string | null>(null);
  const scope = useRef<{ key: string; client: HostClient; controller: AbortController; busy: boolean } | null>(null);
  const key = accountQuotaResource(source, host).key;
  const prefix = `usageSummary:${source?.reference ?? hostKey}:${key}:`;
  const recheck = client.recheckUsageQuota;
  const allowed =
    enabled &&
    (!source?.capabilities || (source.capabilities.includes("read") && source.capabilities.includes("operate")));
  useLayoutEffect(() => {
    setPending(null);
    if (!allowed) return;
    const controller = new AbortController();
    scope.current = { key, client, controller, busy: false };
    return () => {
      scope.current = null;
      controller.abort();
    };
  }, [key, client, allowed]);

  const current = () => {
    const state = host.getState();
    const live = state.hostSources?.find((entry) => entry.key === hostKey);
    const owner = host.directory ? host.directory.clientForHost?.(hostKey) : host.client;
    return (
      owner === client &&
      (live?.connection ?? state.connection) === "live" &&
      accountQuotaResource(live, host).key === key &&
      (!live?.authorization || live.authorization.expiresAt > Date.now())
    );
  };
  if (!allowed || !recheck || !current()) return;
  const request = async (selection: UsageQuotaRecheckRequest) => {
    const active = scope.current;
    if (!active || active.busy || active.client !== client || active.key !== key || !current()) return;
    active.busy = true;
    setPending(selection.recheckId);
    let status: UsageQuotaRecheckResult["status"] = "unavailable";
    let denied = false;
    try {
      ({ status } = await recheck(selection, active.controller.signal));
    } catch (err) {
      if (err instanceof HostRequestError) {
        denied = err.status === 401 || err.status === 403;
        if (denied) status = "access_denied";
        else if (err.status === 404 || err.status === 405) status = "unsupported";
        else if (err.status === 429) status = "throttled";
      }
    } finally {
      // Includes mixed reports. Recovery uses only passive GETs, even after a lost POST response.
      const tag = host.directory ? `accountQuotas:${source?.reference ?? hostKey}` : "accountQuotas:";
      host.resources.invalidateWhere((id, tags) => id === key || (id.startsWith(prefix) && (denied || tags.has(tag))), {
        hard: denied,
      });
      if (scope.current === active) {
        active.busy = false;
        setPending(null);
        if (current()) overlays.toast(t(resultMessage[status]), { kind: status === "requested" ? "info" : "err" });
      }
    }
  };
  return { pending, request };
}
