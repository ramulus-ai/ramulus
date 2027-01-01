import { createResourceCache, type HostState, type HostStore, type ResourceCache } from "@ramulus/client";
import { type CompanionRef, type ComposioStatus, splitHostScope } from "@ramulus/core";
import { useEffect, useMemo, useState } from "react";
import { useHostStore, useHostTree } from "../host.tsx";
import { useTabHidden } from "../shell/context.ts";
import { sameCompanionRef } from "./companion-ref.ts";

// Share concurrent reads from the pane and tab without retaining account data across visits.
const pending = new WeakMap<HostStore, ResourceCache>();

function access(state: HostState, target: CompanionRef) {
  const { sourceKey } = splitHostScope(target.companionId);
  const source = state.hostSources?.find((s) => (sourceKey ? s.reference === sourceKey : s.host?.id === target.hostId));
  if ((sourceKey || state.hostSources?.length) && !source) return "unavailable";
  const host = source ? source.host : state.host;
  if (!host || host.id !== target.hostId || (host.dataEpoch && host.dataEpoch !== target.dataEpoch))
    return "unavailable";
  if (source ? !source.local : host.kind !== "local") return "remote";
  if (source ? !source.enabled || source.connection !== "live" : state.connection !== "live") return "unavailable";
  return "local";
}

export function useCompanionComposio(companion: CompanionRef | null, selected?: CompanionRef | null) {
  const store = useHostStore();
  const hidden = useTabHidden();
  const oauthSeq = useHostTree((s) => s.mcpOAuthSeq ?? 0);
  const availability = useHostTree((s) => {
    // The general Companion picker may fall back to the primary when a selected resource disappears.
    if (!companion || (selected && !sameCompanionRef(selected, companion))) return "unavailable";
    if (selected?.companionId.includes("~") && selected.companionId !== companion.companionId) return "unavailable";
    return store.client.deviceGrant ? "remote" : access(s, companion);
  });
  const { companionId, hostId, dataEpoch } = companion ?? {};
  const owner = useMemo(
    () =>
      !hidden && availability === "local" && companionId && store.client.libraryComposioStatus
        ? { store, companionId, hostId, dataEpoch }
        : null,
    [store, hidden, availability, companionId, hostId, dataEpoch],
  );
  const [result, setResult] = useState<{ owner: typeof owner; status: ComposioStatus | null }>();

  useEffect(() => {
    const read = owner?.store.client.libraryComposioStatus;
    if (!owner || !read) {
      setResult(undefined);
      return;
    }
    const controller = new AbortController();
    let reads = pending.get(owner.store);
    if (!reads) {
      reads = createResourceCache({ maxEntries: 0 });
      pending.set(owner.store, reads);
    }
    const key = JSON.stringify([owner.hostId, owner.dataEpoch, owner.companionId, oauthSeq]);
    void reads
      .read(key, (signal) => read({ companionId: owner.companionId, refresh: false, signal }), {
        signal: controller.signal,
      })
      .then((status) => {
        if (!controller.signal.aborted) setResult({ owner, status });
      })
      .catch(() => {
        if (!controller.signal.aborted) setResult({ owner, status: null });
      });
    return () => controller.abort();
  }, [owner, oauthSeq]);

  const status = owner && result?.owner === owner ? result.status : null;
  const reason =
    availability === "remote"
      ? "auth.localOnly"
      : owner && result?.owner !== owner
        ? "common.loading"
        : !status || status.disabled || status.offHere || !store.client.libraryComposioConnectOAuth
          ? "ws.unavailableTag"
          : null;
  const onConnected = (next: ComposioStatus) => {
    setResult((prev) => (prev?.owner === owner ? { owner, status: next } : prev));
  };
  return { owner, status: reason ? null : status, reason, onConnected } as const;
}
