import type { HostClient } from "@ramulus/client";
import { type ExecutorInfo, executorCatalogNeedsRefresh } from "@ramulus/core";
import { useEffect, useReducer, useState } from "react";
import { useOptionalHostStore, useOptionalHostTree } from "../host.tsx";
import { type CatalogSelection, useAccountCatalog } from "./use-account-catalog.ts";
import { useStreamHidden } from "./use-now.ts";

function useVisibleHost(enabled: boolean, executor?: string, hostKey?: string) {
  const store = useOptionalHostStore();
  const hidden = useStreamHidden(enabled);
  const directory = store?.directory;
  const key = directory && hostKey ? hostKey : executor ? directory?.unscopeExecutorId?.(executor).hostKey : undefined;
  const live = useOptionalHostTree((s) => (key ? directory?.hostState?.(key) : s)?.connection === "live", false);
  return { store, key, live, connected: enabled && live, active: enabled && live && !hidden };
}

const INVENTORY_REUSE_MS = 30_000;
const inventoryChecks = new WeakMap<HostClient, { pending: boolean; until: number }>();

function checkInventory(client: HostClient, reuse: boolean) {
  if (!client.checkExecutorChanges) return;
  const previous = inventoryChecks.get(client);
  if (previous?.pending || (reuse && previous && previous.until > Date.now())) return;
  const check = { pending: true, until: 0 };
  inventoryChecks.set(client, check);
  void client.checkExecutorChanges().then(
    () => {
      check.pending = false;
      check.until = Date.now() + INVENTORY_REUSE_MS;
    },
    () => {
      if (inventoryChecks.get(client) === check) inventoryChecks.delete(client);
    },
  );
}

/** The Host compares installations. Opening a picker never asks for a full native sweep. */
export function useExecutorInventory(enabled: boolean, executor?: string, hostKey?: string, reuse = false) {
  const { store, key, live, active } = useVisibleHost(enabled, executor, hostKey);
  const client = key ? store?.directory?.clientForHost?.(key) : store?.client;
  useEffect(() => {
    if (!client?.checkExecutorChanges) return;
    if (!live) inventoryChecks.delete(client);
    if (!active) return;
    checkInventory(client, reuse);
    const onFocus = () => checkInventory(client, false);
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [active, client, live, reuse]);
}

/** React to interest, not to every new object published by a probe. The SDK joins
 * concurrent reads and the Host bounds native retries across windows. */
export function useActiveExecutorCatalog(
  exec: ExecutorInfo | null | undefined,
  enabled: boolean,
  options: CatalogSelection & { hydrate?: boolean; selected?: boolean; menu?: boolean; id?: string | undefined } = {},
) {
  const id = options.id ?? exec?.id;
  const { store, key, connected, active: visible } = useVisibleHost(enabled && !!exec, id);
  // An explicit open is user input even when the embedding shell reports the page as hidden.
  const active = options.menu ? connected : visible;
  const account = useAccountCatalog(exec, key, options);
  const read = account.read;
  const selected = !!(visible && (options.selected || options.menu));
  const proactive =
    selected &&
    (!!read ||
      // A Host-provided expiry identifies a revalidatable native catalog.
      // Leave static lists and older Hosts on their existing discovery path.
      (exec?.readiness.catalogExpiresAt !== undefined &&
        !!exec.capabilities.modelCatalog &&
        exec.auth?.state !== "unauthenticated" &&
        (exec.readiness.status === "ready" || exec.readiness.status === "partial")));
  const interval = options.menu ? 10_000 : 60_000;
  const [phase, setPhase] = useState<"idle" | "loading" | "failed">("idle");
  const [, checkExpiry] = useReducer((tick: number) => tick + 1, 0);
  const now = Date.now();
  const refresh = !read && !!exec && executorCatalogNeedsRefresh(exec, now);
  // A quiet, visible composer may stay mounted through the entire reuse window.
  // Wake it once at expiry without polling inactive Agents or starting a full sweep.
  const deadline =
    visible && !read && !refresh && (exec?.readiness.catalogExpiresAt ?? 0) > now
      ? exec?.readiness.catalogExpiresAt
      : undefined;
  useEffect(() => {
    if (deadline === undefined) return;
    const timer = setTimeout(checkExpiry, Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [deadline]);
  const revision =
    !read && options.hydrate && exec?.readiness.modelsOmitted ? (exec.readiness.modelRevision ?? "pending") : undefined;
  useEffect(() => {
    if (!active || !store || !id || (!proactive && !refresh && !revision)) {
      setPhase("idle");
      return;
    }
    const abort = new AbortController();
    let pending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async (initial = false) => {
      if (pending) return;
      pending = true;
      clearTimeout(timer);
      if (initial) setPhase("loading");
      let delay: number | undefined = proactive ? interval : undefined;
      try {
        // One visible selection, one clock. Keep account results scoped and let
        // the SDK join reads, including an overlapping composer and picker.
        if (read) await read(abort.signal);
        else
          await Promise.all([
            revision ? store.ensureExecutorModels?.(id) : undefined,
            proactive || refresh ? store.refreshExecutorModels?.(id, undefined, "auto") : undefined,
          ]);
        if (!abort.signal.aborted) setPhase("idle");
      } catch {
        if (abort.signal.aborted) return;
        setPhase("failed");
        if (initial) delay = 5_000;
      } finally {
        pending = false;
        if (!abort.signal.aborted && delay !== undefined) timer = setTimeout(() => void load(), delay);
      }
    };
    const resume = () => void load();
    void load(true);
    if (proactive) {
      window.addEventListener("focus", resume);
      window.addEventListener("online", resume);
    }
    return () => {
      abort.abort();
      clearTimeout(timer);
      window.removeEventListener("focus", resume);
      window.removeEventListener("online", resume);
    };
  }, [active, store, id, refresh, revision, proactive, read, interval]);
  return {
    active,
    exec: account.exec,
    refreshAccount:
      read &&
      (async () => {
        try {
          await read();
          setPhase("idle");
          return true;
        } catch {
          setPhase("failed");
          return false;
        }
      }),
    loading: active && ((account.pending && phase !== "failed") || phase === "loading"),
    failed: active && phase === "failed",
  };
}
