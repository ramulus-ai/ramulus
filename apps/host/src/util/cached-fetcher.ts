// Generic single-flight + TTL + bounded LRU cache for Host I/O probes and workspace reads.
// Concurrent callers share one in-flight promise; aborting one of N callers rejects only that
// caller's race without cancelling the shared fetch unless every active waiter has aborted.

export interface CachedFetcherOptions {
  /** Freshness TTL in milliseconds (<= 0 performs single-flight deduplication without caching). */
  ttlMs: number;
  /** Maximum resolved entries retained in LRU order. Defaults to 256. */
  maxEntries?: number;
  /** Clock function (injectable for tests). */
  now?: () => number;
}

interface CacheEntry<V> {
  value: V;
  expiresAt: number;
}

interface InFlightEntry<V> {
  promise: Promise<V>;
  controller: AbortController;
  waiters: number;
  invalidated: boolean;
  refreshPending: boolean;
}

function toAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason ? reason : "The operation was aborted.");
  err.name = "AbortError";
  return err;
}

export class CachedFetcher<K = string, V = unknown> {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly cache = new Map<K, CacheEntry<V>>();
  private readonly inFlight = new Map<K, InFlightEntry<V>>();

  constructor(options: CachedFetcherOptions) {
    this.ttlMs = Math.max(0, options.ttlMs);
    this.maxEntries = Math.max(1, Math.trunc(options.maxEntries ?? 256));
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.cache.size;
  }

  /** Returns a fresh cached value without triggering a fetch, or undefined if absent/expired. */
  peek(key: K): V | undefined {
    if (this.ttlMs <= 0) return undefined;
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (this.now() >= entry.expiresAt) {
      this.cache.delete(key);
      return undefined;
    }
    // Refresh LRU recency.
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry.value;
  }

  private setCached(key: K, value: V): void {
    if (this.ttlMs <= 0) return;
    this.cache.delete(key);
    this.cache.set(key, { value, expiresAt: this.now() + this.ttlMs });
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }

  /**
   * Returns a cached value if fresh, joins an active in-flight fetch for the same key,
   * or starts a new single-flight fetch.
   */
  get(key: K, fetcher: (signal: AbortSignal) => Promise<V>, signal?: AbortSignal, fresh = false): Promise<V> {
    if (signal?.aborted) {
      return Promise.reject(toAbortError(signal));
    }

    // Forced reads can coalesce up to dispatch. After that the existing
    // fetch may have observed state from before this caller's write.
    if (fresh && !this.inFlight.get(key)?.refreshPending) this.invalidate(key);
    const cached = this.peek(key);
    if (cached !== undefined) {
      return Promise.resolve(cached);
    }

    let flight = this.inFlight.get(key);
    if (!flight) {
      const controller = new AbortController();
      const created: InFlightEntry<V> = {
        promise: null as unknown as Promise<V>,
        controller,
        waiters: 0,
        invalidated: false,
        refreshPending: fresh,
      };
      let rawPromise: Promise<V>;
      try {
        rawPromise = fresh
          ? Promise.resolve().then(() => {
              created.refreshPending = false;
              controller.signal.throwIfAborted();
              return fetcher(controller.signal);
            })
          : Promise.resolve(fetcher(controller.signal));
      } catch (err) {
        rawPromise = Promise.reject(err);
      }
      const shared = rawPromise
        .then((value) => {
          if (!created.invalidated && !controller.signal.aborted) {
            this.setCached(key, value);
          }
          return value;
        })
        .finally(() => {
          if (this.inFlight.get(key) === created) {
            this.inFlight.delete(key);
          }
        });
      // Prevent unhandled rejections if all callers abort before the underlying fetch rejects.
      shared.catch(() => {});
      created.promise = shared;
      this.inFlight.set(key, created);
      flight = created;
    }

    const active = flight;
    active.waiters += 1;

    if (!signal) {
      return active.promise.finally(() => {
        active.waiters = Math.max(0, active.waiters - 1);
      });
    }

    return new Promise<V>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        active.waiters = Math.max(0, active.waiters - 1);
        if (active.waiters === 0) {
          if (this.inFlight.get(key) === active) {
            this.inFlight.delete(key);
          }
          active.invalidated = true;
          active.controller.abort(signal.reason);
        }
        reject(toAbortError(signal));
      };
      signal.addEventListener("abort", onAbort, { once: true });

      active.promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          active.waiters = Math.max(0, active.waiters - 1);
          resolve(value);
        },
        (err) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener("abort", onAbort);
          active.waiters = Math.max(0, active.waiters - 1);
          reject(err);
        },
      );
    });
  }

  invalidate(key: K): void {
    this.cache.delete(key);
    const flight = this.inFlight.get(key);
    if (flight) {
      flight.invalidated = true;
      this.inFlight.delete(key);
    }
  }

  invalidatePrefix(prefix: string): void {
    for (const key of [...this.cache.keys()]) {
      if (typeof key === "string" && key.startsWith(prefix)) {
        this.cache.delete(key);
      }
    }
    for (const [key, flight] of [...this.inFlight.entries()]) {
      if (typeof key === "string" && key.startsWith(prefix)) {
        flight.invalidated = true;
        this.inFlight.delete(key);
      }
    }
  }

  clear(): void {
    this.cache.clear();
    for (const flight of this.inFlight.values()) {
      flight.invalidated = true;
    }
    this.inFlight.clear();
  }
}
