import { type AgentProfilesClient, type HostClient, HostRequestError } from "@ramulus/client";
import { automaticProfileImport, type DiscoveredAccountCandidate, type ProfileDiscoverResponse } from "@ramulus/core";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { useT } from "../../i18n.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { useShell } from "../../shell/context.ts";
import { usePanelVisible } from "../../ui/KeepAlivePanels.tsx";
import { accountQuotaResource } from "./account-quotas.ts";
import { openDiscoverAccountsWizard } from "./ProfileImportWizards.tsx";

// A cached read can be observed again on remount. Never replay an attempted write
// from that snapshot, even if the original HTTP response was lost.
const attempted = new WeakMap<ProfileDiscoverResponse, Set<string>>();

// A disconnected bridge can stop delivering even after cancellation. Bound
// both the SDK request and our wait, leaving the Host to reconcile a lost reply.
export async function withAccountDeadline<T>(request: (signal: AbortSignal) => Promise<T>, outer?: AbortSignal) {
  const timeout = AbortSignal.timeout(12_000);
  const signal = outer ? AbortSignal.any([outer, timeout]) : timeout;
  signal.throwIfAborted();
  let cancel!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    return await Promise.race([request(signal), stopped]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

async function addLocalAccounts(client: AgentProfilesClient, scan: ProfileDiscoverResponse, current: () => boolean) {
  const seen = attempted.get(scan) ?? new Set<string>();
  attempted.set(scan, seen);
  const manual: DiscoveredAccountCandidate[] = [];
  let added = 0;
  let error: unknown;
  for (const candidate of scan.candidates) {
    if (!current()) return;
    if (candidate.alreadyManagedProfileId || seen.has(candidate.id)) continue;
    seen.add(candidate.id);
    const input = automaticProfileImport(candidate);
    if (!input) {
      manual.push(candidate);
      continue;
    }
    try {
      const result = await withAccountDeadline((signal) => client.import(input, signal));
      if (!result.updatedExisting) added++;
    } catch (err) {
      if (err instanceof HostRequestError) {
        if (err.status === 401 || err.status === 403) return;
        if (err.code === "profile_exists" || err.code === "profile_removed") continue;
      }
      error ??= err;
    }
  }
  return { added, manual, error };
}

export function useAccountDiscovery(client: HostClient, hostKey: string, scope: string, enabled: boolean) {
  const api = useShell();
  const t = useT();
  const visible = usePanelVisible();
  const profiles = client.profiles;
  const key = enabled && visible && profiles ? `profileDiscovery:${scope}` : null;
  const discovery = useHostResource<ProfileDiscoverResponse>(
    api.host,
    key,
    async (signal) => {
      if (!profiles) throw new Error("Profile discovery unavailable");
      return withAccountDeadline((deadline) => profiles.discover(deadline), signal);
    },
    { staleTimeMs: 30_000, gcTimeMs: 30_000, retryOnReconnect: true },
  );
  const [adding, setAdding] = useState<ProfileDiscoverResponse | null>(null);
  const session = useRef<{ key: string; client: HostClient; requested: boolean } | null>(null);
  const invalidate = () => {
    if (key) api.host.resources.invalidate(key, { exact: true, hard: true });
  };
  const report = useEffectEvent((outcome: NonNullable<Awaited<ReturnType<typeof addLocalAccounts>>>) => {
    if (outcome.error) api.overlays.toast(formatUserError(outcome.error, t), { kind: "err" });
    else if (outcome.added)
      api.overlays.toast(t("accounts.discoverDoneTitle", { count: outcome.added }), { kind: "ok" });
    else if (!outcome.manual.length) api.overlays.toast(t("accounts.discoverEmpty"), { kind: "info" });
    if (outcome.manual.length && profiles) {
      openDiscoverAccountsWizard(api, {
        title: t("accounts.discoverTitle"),
        candidates: outcome.manual,
        profilesClient: profiles,
        onAdopted: invalidate,
      });
    }
  });

  const { host } = api;
  const scan = discovery.data;
  useLayoutEffect(() => {
    setAdding(null);
    if (!key) return;
    session.current = { key, client, requested: false };
    return () => {
      session.current = null;
    };
  }, [key, client]);

  useEffect(() => {
    const owner = session.current;
    if (
      !key ||
      !owner ||
      owner.key !== key ||
      owner.client !== client ||
      !profiles ||
      !scan ||
      host.resources.peek(key)?.stale !== false
    )
      return;
    let active = true;
    const current = () => {
      if (!active || session.current !== owner || host.resources.peek(key)?.data !== scan) return false;
      const state = host.getState();
      const source = state.hostSources?.find((s) => s.key === hostKey);
      return (
        (host.directory ? host.directory.clientForHost?.(hostKey) : host.client) === client &&
        (source?.connection ?? state.connection) === "live" &&
        (!host.directory || (!!source?.enabled && !!source.reference)) &&
        (!source?.capabilities || source.capabilities.includes("admin")) &&
        (!source?.authorization || source.authorization.expiresAt > Date.now()) &&
        accountQuotaResource(source, host).key === scope
      );
    };
    const explicit = owner.requested;
    owner.requested = false;
    // Finish an admitted import's verification. Stop queuing new writes when
    // the panel closes, the selected Host changes or authorization expires.
    setAdding(scan);
    void addLocalAccounts(profiles, scan, current).then((result) => {
      if (!active || session.current !== owner) return;
      setAdding(null);
      if (result && explicit && current()) report(result);
    });
    return () => {
      active = false;
    };
  }, [host, client, profiles, hostKey, scope, key, scan]);

  const busy = (adding !== null && adding === scan) || discovery.loading || discovery.refreshing;
  const refresh = async (explicit = false) => {
    const owner = session.current;
    if (!owner || owner.key !== key || owner.client !== client || busy || owner.requested) return;
    owner.requested = explicit;
    if (!(await discovery.refresh()) && owner === session.current && owner.requested) {
      owner.requested = false;
      api.overlays.toast(t("accounts.discoverFailed"), { kind: "err" });
    }
  };
  return { enabled: !!key, busy, refresh, invalidate };
}
