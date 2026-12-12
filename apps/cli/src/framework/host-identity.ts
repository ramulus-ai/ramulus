import { AsyncLocalStorage } from "node:async_hooks";
import type { HostClient } from "@ramulus/client";

const tracking = new AsyncLocalStorage<HostClient[]>();

export function withTrackedHostClients<T>(run: () => T): T {
  return tracking.run([], run);
}

export function trackHostClient(client: HostClient): HostClient {
  tracking.getStore()?.push(client);
  return client;
}

export function getObservedHostIdentity(): { hostId: string | null; dataEpoch: string | null } {
  const trackedClients = tracking.getStore() ?? [];
  for (let i = trackedClients.length - 1; i >= 0; i--) {
    const id = trackedClients[i]?.observedIdentity?.();
    if (id && (id.hostId || id.dataEpoch)) return id;
  }
  return { hostId: null, dataEpoch: null };
}
