// Keep redirects behind the two read-only Workers. Existing clients reject
// redirects and pin both the update origin and each versioned download URL.
import { buildKey, feeds, indexKey, validateIndex } from "./nightly.mjs";

const repo = "ramulus-ai/nightly";
const takeoverMs = 5_000;
const maxWaitMs = 10_000;
const unavailable = () => Error("Nightly index unavailable");

function retryDelay(signal) {
  return new Promise((resolve) => {
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    const timer = setTimeout(done, 250);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export function githubDownloads(transport = fetch, now = Date.now) {
  // Only retain validated data in an isolate. Never share a fetch promise or response stream across requests.
  let index;
  let refreshing;
  let latestSlot = -Infinity;
  // Only retry before forwarding bytes. GitHub's raw CDN can return Retry-After: 0
  // when its backend is saturated. Respect any positive or unknown backoff.
  async function request(url, init, retryUrl = url, fallback) {
    const { signal } = init;
    const attempts = [[url, init], [retryUrl, init]];
    if (fallback) attempts.push(fallback);
    for (const [i, [target, options]] of attempts.entries()) {
      if (i && !signal?.aborted) await retryDelay(signal);
      if (signal?.aborted) throw unavailable();
      let response;
      try {
        response = await transport(target, options);
      } catch (error) {
        if (i === attempts.length - 1 || signal?.aborted) throw error;
        continue;
      }
      if (signal?.aborted) {
        await response.body?.cancel();
        throw unavailable();
      }
      if (i === attempts.length - 1) return response;
      const after = response.headers.get("retry-after");
      if (![502, 503, 504].includes(response.status) || (after !== null && !/^0+$/.test(after))) return response;
      await response.body?.cancel();
    }
  }

  const currentSlot = () => Math.floor(now() / 15_000);
  async function fetchIndex(slot, signal) {
    const raw = (ref) => `https://raw.githubusercontent.com/${repo}/${ref}/${indexKey}?slot=${slot}`;
    // Both raw paths can share a saturated backend. Reserve the quota-limited
    // anonymous Contents API for a last read of the same branch in the same slot.
    const init = { redirect: "manual", cache: "no-store", signal };
    const res = await request(raw("main"), init, raw("refs/heads/main"), [
      `https://api.github.com/repos/${repo}/contents/${indexKey}?ref=main&slot=${slot}`,
      { ...init, headers: { accept: "application/vnd.github.raw+json", "user-agent": "ramulus-nightly" } },
    ]);
    if (res.status === 404) return null;
    if (res.status !== 200) throw unavailable();
    const value = await res.json();
    if (signal.aborted) throw unavailable();
    return JSON.stringify(validateIndex(value));
  }

  const remaining = (wait) => Math.min(wait.remaining, wait.deadline - now());

  // Keep cancellation local to this request. Bound the entire read (retries
  // and body included) even if the transport ignores its abort signal.
  async function refresh(marker, attempt, wait, left) {
    const controller = new AbortController();
    let deadline;
    let poll;
    const expired = new Promise((_, reject) => {
      function cancel() {
        reject(unavailable());
        controller.abort();
      }
      deadline = setTimeout(() => {
        wait.remaining = 0;
        cancel();
      }, left);
      // Only the original owner can be superseded, and only after takeoverAt.
      if (attempt === 1 && left > takeoverMs) {
        function checkOwner() {
          if (marker.attempt !== attempt) cancel();
          else poll = setTimeout(checkOwner, 100);
        }
        poll = setTimeout(checkOwner, takeoverMs);
      }
    });
    try {
      return await Promise.race([fetchIndex(marker.slot, controller.signal), expired]);
    } finally {
      clearTimeout(deadline);
      clearTimeout(poll);
      wait.remaining = remaining(wait);
    }
  }

  // Only the marker and validated text cross request boundaries. Every reader
  // owns its timers and any I/O it starts, including a single rescue attempt
  // if the runtime abandoned the first request without running its cleanup.
  async function readIndex(switched = false, wait = { deadline: now() + maxWaitMs, remaining: maxWaitMs }) {
    const slot = currentSlot();
    if (slot < latestSlot) throw unavailable();
    latestSlot = slot;
    const nextSlot = () => {
      if (switched) throw unavailable();
      return readIndex(true, wait);
    };
    const cached = () => {
      const text = index.text;
      return { json: async () => JSON.parse(text) };
    };
    if (index?.slot === slot) return cached();
    if (remaining(wait) <= 0) throw unavailable();
    if (refreshing?.slot !== slot) refreshing = { slot, attempt: 0, takeoverAt: now() + takeoverMs };
    const marker = refreshing;
    let delay = 4;
    for (;;) {
      if (slot !== currentSlot() || slot !== latestSlot) return nextSlot();
      if (index?.slot === slot) return cached();
      if (refreshing !== marker) {
        if (marker.missing) return null;
        throw unavailable();
      }
      // Also bound the scheduled time if the platform clock stops advancing.
      const left = remaining(wait);
      if (left <= 0) throw unavailable();
      if (marker.attempt === 0 || (marker.attempt === 1 && now() >= marker.takeoverAt)) {
        // Claim synchronously. Waiters and a superseded owner keep following
        // this same marker, even when the old response arrives first.
        const attempt = ++marker.attempt;
        try {
          const text = await refresh(marker, attempt, wait, left);
          if (attempt !== marker.attempt) continue;
          if (slot !== currentSlot() || slot !== latestSlot) return nextSlot();
          if (remaining(wait) <= 0) throw unavailable();
          if (text === null) {
            marker.missing = true;
            return null;
          }
          index = { slot, text };
          return cached();
        } catch (error) {
          if (attempt === marker.attempt) throw error;
        } finally {
          if (refreshing === marker && attempt === marker.attempt) refreshing = undefined;
        }
      } else {
        const pause = Math.min(delay, left);
        await new Promise((resolve) => setTimeout(resolve, pause));
        wait.remaining = left - pause;
        delay = Math.min(delay * 2, 100);
      }
    }
  }

  async function read(key, { range, head = false, expected } = {}) {
    if (key === indexKey) return readIndex();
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
