// Keep redirects behind the two read-only Workers. Existing clients reject
// redirects and pin both the update origin and each versioned download URL.
import { buildKey, feeds, indexKey, validateIndex } from "./nightly.mjs";

const repo = "ramulus-ai/nightly";
export function githubDownloads(transport = fetch, now = Date.now) {
  // Only retain validated data in an isolate. Never share a fetch promise or response stream across requests.
  let index;
  // Retry a failed read once, before any response bytes have been passed to the client.
  // Never retry validation failures or ignore an upstream backoff request.
  async function request(url, init, retryUrl = url) {
    let response;
    try {
      response = await transport(url, init);
    } catch {
      // A transport failure has no HTTP status or response body.
    }
    if (response) {
      if (![502, 503, 504].includes(response.status) || response.headers.has("retry-after")) return response;
      await response.body?.cancel();
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
    return transport(retryUrl, init);
  }

  async function read(key, { range, head = false, expected } = {}) {
    if (key === indexKey) {
      // Bound staleness of the mutable raw-file URL across GitHub edge caches.
      const slot = Math.floor(now() / 15000);
      if (index?.slot === slot) {
        const { value } = index;
        return { json: async () => value };
      }
      const raw = (ref) => `https://raw.githubusercontent.com/${repo}/${ref}/${indexKey}?slot=${slot}`;
      // Both paths select the same branch. Retry on a distinct GitHub edge cache key.
      const res = await request(raw("main"), { redirect: "manual", cache: "no-store" }, raw("refs/heads/main"));
      if (res.status === 404) return null;
      if (res.status !== 200) throw Error("Nightly index unavailable");
      const value = validateIndex(await res.json());
      // A late response must not replace a newer slot or overwrite its withdrawal.
      if (!index || index.slot < slot) index = { slot, value };
      return { json: async () => value };
    }
    const [, , version, name] = key.split("/");
    if (key !== buildKey(version, name)) throw Error("Unexpected asset key");
    const url = `https://github.com/${repo}/releases/download/v${version}/${name}`;
    const end = range ? range.offset + range.length - 1 : 0;
    const headers = range ? { range: `bytes=${range.offset}-${end}` } : {};
    const init = { method: head ? "HEAD" : "GET", headers, redirect: "manual" };
    let res = await request(url, init);
    if (res.status === 302) {
      const location = new URL(res.headers.get("location"));
      if (location.origin !== "https://release-assets.githubusercontent.com")
        throw Error("Unexpected GitHub asset origin");
      res = await request(location.href, init);
    }
    const length = Number(res.headers.get("content-length"));
    if (
      res.status !== (range ? 206 : 200) ||
      !Number.isSafeInteger(length) ||
      length <= 0 ||
      (expected && length !== (range?.length ?? expected.size)) ||
      (range && res.headers.get("content-range") !== `bytes ${range.offset}-${end}/${expected.size}`)
    )
      throw Error("Incomplete Nightly asset");
    // Immutable installers stream straight through. Clients check hashes and
    // signatures. The Web Worker authenticates each slice against its catalog.
    if (!head && !range && Object.hasOwn(feeds, name)) {
      if (length > 512 * 1024) throw Error("Oversized Nightly feed");
      const bytes = await res.arrayBuffer();
      const digest = await crypto.subtle.digest("SHA-256", bytes);
      if (Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, "0")).join("") !== expected.sha256)
        throw Error("Invalid Nightly feed");
      res = new Response(bytes);
    }
    return { size: range ? expected.size : length, arrayBuffer: () => res.arrayBuffer(), body: res.body };
  }
  return {
    get: read,
    head: (key, options) => read(key, { ...options, head: true }),
    verifiedManifests: new Map(),
  };
}
