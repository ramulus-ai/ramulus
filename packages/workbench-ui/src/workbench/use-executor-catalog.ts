import type { HostClient } from "@ramulus/client";
import { type ExecutorInfo, executorCatalogNeedsRefresh } from "@ramulus/core";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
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

const FOREGROUND_MS = 5 * 60_000;
const MENU_MS = 30_000;
const OPEN_REUSE_MS = 15_000;

/** The composer and picker share a check time and in-flight request. The actual
 * catalog stays in its own projection, including while a check is running. */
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
  const interval = options.menu ? MENU_MS : FOREGROUND_MS;
  const cache = store?.resources;
  const accountKey = account.key;
  const checkKey = JSON.stringify([
    "model-check",
    accountKey ?? [key, store?.scopeForResource?.(id), id, exec?.auth?.activeAccountId],
  ]);
  const opened = useRef<string | null>(null);
  const check = useCallback(
    async (signal?: AbortSignal) => {
      if (!store || !cache || !id) return false;
      // Retire only the completed check. Concurrent readers join the new
      // flight. Let a warm check finish even if the picker closes mid-request.
      if (cache.peek(checkKey)) cache.invalidate(checkKey, { exact: true, hard: true });
      const cancelOnExit = accountKey && !cache.peek(accountKey);
      return cache.read(
        checkKey,
        async (request) => {
          try {
            if (read) await read(request);
            else if (!(await store.refreshExecutorModels?.(id, undefined, "auto"))) return false;
            return true;
          } catch {
            return false;
          }
        },
        { gcTimeMs: FOREGROUND_MS, ...(cancelOnExit && signal ? { signal } : {}) },
      );
    },
    [store, cache, id, checkKey, read, accountKey],
  );
  const [phase, setPhase] = useState<"idle" | "loading" | "failed" | "manual-failed">("idle");
  const [, checkExpiry] = useReducer((tick: number) => tick + 1, 0);
  const now = Date.now();
  const interested = options.selected !== false || !!options.menu;
  const refresh = interested && !read && !!exec && executorCatalogNeedsRefresh(exec, now);
  // A quiet, visible composer may stay mounted through the entire reuse window.
  // Wake it once at expiry without polling inactive Agents or starting a full sweep.
  const deadline =
    visible && interested && !read && !refresh && (exec?.readiness.catalogExpiresAt ?? 0) > now
      ? exec?.readiness.catalogExpiresAt
      : undefined;
  useEffect(() => {
    if (deadline === undefined) return;
    const timer = setTimeout(checkExpiry, Math.max(0, deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [deadline]);
  const revision =
    interested && !read && options.hydrate && exec?.readiness.modelsOmitted
      ? (exec.readiness.modelRevision ?? "pending")
      : undefined;
  const expiredAt =
    refresh && (exec?.readiness.catalogExpiresAt ?? Infinity) <= now ? exec?.readiness.catalogExpiresAt : undefined;
  const cold = read ? account.pending : !exec?.readiness.models.length;
  useEffect(() => {
    if (!options.menu) opened.current = null;
    if (!active || !store || !id || !cache || (!proactive && !refresh && !revision)) {
      setPhase("idle");
      return;
    }
    const opening = options.menu && opened.current !== checkKey;
    if (opening) opened.current = checkKey;
    const abort = new AbortController();
    let pending = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async (initial = false) => {
      if (pending) return;
      pending = true;
      clearTimeout(timer);
      // Always recompute from the last shared observation. Focus, network and
      // connection changes are wake-ups, not requests to bypass the cache.
      const last = cache.peek<boolean>(checkKey);
      const reuse = initial && opening ? OPEN_REUSE_MS : interval;
      const missing = accountKey && last?.data && !cache.peek(accountKey);
      const age = last ? Date.now() - last.updatedAt : Infinity;
      const due = missing || age >= reuse || (expiredAt !== undefined && !!last && last.updatedAt < expiredAt);
      const probe = (proactive || refresh) && due;
      const hydrate = initial && revision;
      if (initial && (probe || hydrate)) setPhase("loading");
      try {
        const [ok] = await Promise.all([
          probe ? check(abort.signal) : last?.data,
          hydrate ? store.ensureExecutorModels?.(id) : undefined,
        ]);
        if (!abort.signal.aborted && (initial || probe)) setPhase(ok === false ? "failed" : "idle");
      } catch {
        if (!abort.signal.aborted) setPhase("failed");
      } finally {
        pending = false;
        if (!abort.signal.aborted && proactive)
          timer = setTimeout(() => void load(), probe ? interval : interval - age);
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
  }, [
    active,
    store,
    id,
    refresh,
    revision,
    proactive,
    check,
    checkKey,
    accountKey,
    cache,
    interval,
    options.menu,
    expiredAt,
  ]);
  const failed = phase === "failed" || phase === "manual-failed";
  const awaitingAccount = proactive && account.pending && !failed;
  return {
    active,
    exec: account.pending && !awaitingAccount ? exec : account.exec,
    refreshAccount:
      read &&
      (async () => {
        try {
          const ok = await check();
          setPhase(ok ? "idle" : "manual-failed");
          return ok;
        } catch {
          setPhase("manual-failed");
          return false;
        }
      }),
    markRefreshed: () => {
      cache?.prime(checkKey, true, { gcTimeMs: FOREGROUND_MS });
      setPhase("idle");
    },
    loading: awaitingAccount || (active && cold && phase === "loading"),
    failed: active && failed,
    backgroundFailed: active && phase === "failed" && !cold && !!account.exec?.readiness.models.length,
  };
}
