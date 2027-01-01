import type { HostClient } from "@ramulus/client";
import type { StepUpStatus } from "@ramulus/core";
import { useSyncExternalStore } from "react";
import type { PlatformKind } from "../../platform.ts";

type StepUpClient = Pick<HostClient, "getStepUpStatus" | "verifyStepUp">;
const stores = new WeakMap<StepUpClient, ReturnType<typeof createStatusStore>>();

function createStatusStore(client: StepUpClient) {
  const listeners = new Set<() => void>();
  let status: StepUpStatus | null | undefined;
  let pending: AbortController | null = null;
  let timeout: ReturnType<typeof setTimeout> | undefined;

  function publish(next: StepUpStatus) {
    if (!listeners.size) return;
    pending?.abort();
    pending = null;
    clearTimeout(timeout);
    status = next;
    if (next.elevated && next.expiresAt !== null) {
      const remaining = next.expiresAt - Date.now();
      const expired = { ...next, elevated: false, expiresAt: null };
      if (remaining <= 0) status = expired;
      else timeout = setTimeout(() => publish(expired), remaining);
    }
    for (const listener of listeners) listener();
  }

  async function load() {
    if (pending || !client.getStepUpStatus) return;
    const request = new AbortController();
    pending = request;
    await Promise.resolve();
    if (request.signal.aborted) return;
    try {
      const next = await client.getStepUpStatus(request.signal);
      if (request.signal.aborted) return;
      pending = null;
      publish(next);
    } catch {
      if (pending !== request) return;
      pending = null;
      status = null;
      for (const listener of listeners) listener();
    }
  }

  function subscribe(listener: () => void) {
    listeners.add(listener);
    if (!status) void load();
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) {
        pending?.abort();
        pending = null;
        clearTimeout(timeout);
        status = undefined;
      }
    };
  }

  return { subscribe, getSnapshot: () => status, publish };
}

function statusStore(client: StepUpClient) {
  let store = stores.get(client);
  if (!store) {
    store = createStatusStore(client);
    stores.set(client, store);
  }
  return store;
}

export function broadcastStepUpStatus(client: StepUpClient, status: StepUpStatus): void {
  stores.get(client)?.publish(status);
}

const inactive = { subscribe: () => () => {}, getSnapshot: () => null };

export function useWebStepUpStatus(client: StepUpClient | undefined, platformKind: PlatformKind, enabled: boolean) {
  const store = platformKind === "web" && enabled && client?.getStepUpStatus ? statusStore(client) : inactive;
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, inactive.getSnapshot);
  return { status: snapshot ?? null, loading: snapshot === undefined, elevated: Boolean(snapshot?.elevated) };
}
