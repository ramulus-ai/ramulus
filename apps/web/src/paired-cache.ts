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
  const saved = savedScope();
  // A restricted tab can use fresh HTTP responses, but must never open the
  // legacy unpaired cache or join a shared stream with an unknown owner.
  const scope =
    pairing || saved === undefined
      ? Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("")
      : saved;
  let privateTab = !pairing && saved === undefined;
  let previous = saved;
  if (pairing && scope) {
    const pair = client.pair.bind(client);
    client.pair = async (code) => {
      await pair(code);
      try {
        localStorage.setItem(scopeKey, scope);
        privateTab = false;
      } catch {
        privateTab = true;
        previous = savedScope();
      }
      try {
        localStorage.removeItem("ramulus.snap.etag.v1");
      } catch {
        // A hint from another namespace is never consumed.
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
    isCurrentProjection: () => savedScope() === (privateTab ? previous : scope),
  };
}
