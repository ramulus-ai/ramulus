import type { HostStore } from "@ramulus/client";

const COMPANION_MESSAGE_PREFETCH_TTL_MS = 5_000;
const warmedCompanionMessages = new WeakMap<HostStore, Map<string, number>>();

function prefetchKey(companionId: string, matterId: string | null): string {
  return `${companionId}\0${matterId ?? ""}`;
}

/** Share a successful hidden read with the visible stream hook so it does not immediately revalidate it again. */
export function rememberCompanionMessagePrefetch(
  host: HostStore,
  companionId: string,
  matterId: string | null,
  read: Promise<unknown>,
): void {
  void read.then(
    () => {
      const warmed = warmedCompanionMessages.get(host) ?? new Map<string, number>();
      warmed.set(prefetchKey(companionId, matterId), Date.now());
      warmedCompanionMessages.set(host, warmed);
    },
    () => {},
  );
}

export function hasFreshCompanionMessagePrefetch(
  host: HostStore,
  companionId: string,
  matterId: string | null,
): boolean {
  const warmed = warmedCompanionMessages.get(host);
  const at = warmed?.get(prefetchKey(companionId, matterId));
  if (at === undefined) return false;
  if (Date.now() - at >= COMPANION_MESSAGE_PREFETCH_TTL_MS) {
    warmed?.delete(prefetchKey(companionId, matterId));
    return false;
  }
  return true;
}
