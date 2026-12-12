import type { HostClient } from "@ramulus/client";

const scopeKey = "ramulus.web.pairedScope.v1";

function savedScope() {
  try {
    const saved = localStorage.getItem(scopeKey);
    return saved && /^[0-9a-f]{32}$/.test(saved) ? saved : null;
  } catch {
    return undefined;
  }
}

/** A fresh cookie exchange must not hydrate or subscribe to the prior session's projections. */
export function pairedCache(client: Pick<HostClient, "pair">, origin: string, pairing: boolean) {
  const scope = pairing
    ? Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("")
    : (savedScope() ?? null);
  if (pairing && scope) {
    const pair = client.pair.bind(client);
    client.pair = async (code) => {
      await pair(code);
      try {
        localStorage.setItem(scopeKey, scope);
        localStorage.removeItem("ramulus.snap.etag.v1");
      } catch {
        // The scope still isolates this tab when persistent storage is unavailable.
      }
    };
  }
  const treeCacheKey = `web:${origin || "local"}${scope ? `|${scope}` : ""}`;
  return {
    treeCacheKey,
    sharedSseKey: treeCacheKey,
    grantId: scope,
    skipInitialCache: pairing,
    // Another tab can complete a new pairing while this tab is still writing IndexedDB.
    isCurrentCacheScope: () => savedScope() === scope,
  };
}
