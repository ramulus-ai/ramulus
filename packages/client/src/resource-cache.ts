// Unified scope-aware in-memory resource cache with synchronous peek(), single-flight dedupe,
// stale-while-revalidate (SWR), LRU eviction, tag/prefix invalidation, and granular subscriptions.

export interface ResourcePolicy<T = unknown> {
  /** Override the bounded default payload estimate when the producer knows the byte size. */
  sizeOf?: (data: T) => number;
  /** Duration in ms before a cached entry becomes stale (default: 30_000). */
  staleTimeMs?: number;
  /** Duration in ms before an unsubscribed, idle cached entry is garbage-collected (default: 300_000). */
  gcTimeMs?: number;
  /** Semantic invalidation tags associated with this entry. */
  tags?: readonly string[];
  /** Bypass cached value and start a fresh fetch (superseding any older in-flight fetch). */
  force?: boolean;
  /** Optional caller cancellation signal. Underlying fetch aborts only when all waiters abort. */
  signal?: AbortSignal;
}

export interface ResourceEntry<T> {
  readonly data: T;
  readonly updatedAt: number;
  readonly stale: boolean;
}

export interface ResourceInvalidationOptions {
  hard?: boolean;
  /** Match the complete cache key or tag. */
  exact?: boolean;
}

export interface ResourceCache {
  /** Estimates retained values only. Active subscriptions may temporarily exceed the limit. */
  usage?(): { entries: number; bytes: number; pinnedEntries: number; pinnedBytes: number };
  peek<T>(key: string): ResourceEntry<T> | null;
  read<T>(key: string, fetcher: (signal: AbortSignal) => Promise<T>, options?: ResourcePolicy<T>): Promise<T>;
  prime<T>(
    key: string,
    data: T,
    options?: Pick<ResourcePolicy<T>, "staleTimeMs" | "gcTimeMs" | "tags" | "sizeOf">,
  ): void;
  subscribe(key: string, listener: () => void): () => void;
  invalidate(prefixOrTag: string, options?: ResourceInvalidationOptions): void;
  invalidateWhere(predicate: (key: string, tags: ReadonlySet<string>) => boolean, options?: { hard?: boolean }): void;
  /** Scales positive staleTimeMs windows (e.g. 1 on local/LAN, 2.5 on high-RTT/constrained remote links). */
  setStaleMultiplier(multiplier: number): void;
  clear(): void;
}

export interface ResourceCacheOptions {
  /** LRU target. Zero shares active reads without retaining results. */
  maxEntries?: number;
  maxBytes?: number;
  defaultStaleTimeMs?: number;
  defaultGcTimeMs?: number;
}

interface InternalEntry {
  bytes: number;
  data: unknown;
  updatedAt: number;
  staleTimeMs: number;
  gcTimeMs: number;
  tags: Set<string>;
  invalidated: boolean;
  retryAt: number;
  snapshot: ResourceEntry<unknown>;
}

interface FlightWaiter {
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

interface InFlight {
  controller: AbortController;
  generation: number;
  detached: boolean;
  tags: readonly string[];
  tagSet: ReadonlySet<string>;
  staleTimeMs: number;
  gcTimeMs: number;
  waiters: Set<FlightWaiter>;
}

const DEFAULT_MAX_ENTRIES = 256;
const DEFAULT_STALE_TIME_MS = 30_000;
const DEFAULT_GC_TIME_MS = 5 * 60_000;

// Bound inspection as well as retention. Count strings by UTF-16 storage, do not serialize
// large history pages or invoke accessors, and avoid retaining unmeasurable idle payloads.
function estimateResourceBytes<T>(data: T, budget: number, sizeOf?: (data: T) => number): number {
  if (sizeOf) {
    try {
      const measured = sizeOf(data);
      if (measured != null) return measured;
    } catch {
      // An optional sizing hint must not strand readers. Use the same bounded estimate as an omitted hint.
    }
  }
  const seen = new Set<object>();
  let remaining = 32_768;
  let bytes = 0;
  // Read the built-in slots, even when a payload shadows size, buffer or byteLength.
  const byteSize = (prototype: object, value: object, property: string) => {
    const n: unknown = Reflect.get(prototype, property, value);
    return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : Infinity;
  };
  function add(value: unknown, depth: number): void {
    if (--remaining < 0 || depth > 32) {
      bytes = Infinity;
    } else if (typeof value === "string") {
      bytes += value.length * 2;
    } else if (!value || typeof value !== "object") {
      bytes += 8;
    } else if (!seen.has(value)) {
      seen.add(value);
      if (typeof Blob !== "undefined" && value instanceof Blob) bytes += byteSize(Blob.prototype, value, "size");
      else if (typeof SharedArrayBuffer !== "undefined" && value instanceof SharedArrayBuffer)
        bytes += byteSize(SharedArrayBuffer.prototype, value, "byteLength");
      else if (value instanceof ArrayBuffer) bytes += byteSize(ArrayBuffer.prototype, value, "byteLength");
      else if (ArrayBuffer.isView(value)) {
        const proto = value instanceof DataView ? DataView.prototype : Uint8Array.prototype;
        add(Reflect.get(proto, "buffer", value), depth + 1);
      } else if (Array.isArray(value)) {
        if (value.length > remaining) {
          bytes = Infinity;
          return;
        }
        for (let i = 0; i < value.length; i++) {
          const prop = Object.getOwnPropertyDescriptor(value, i);
          if (prop && !("value" in prop)) {
            bytes = Infinity;
            break;
          }
          add(prop?.value, depth + 1);
          if (bytes > budget) break;
        }
      } else if (value instanceof Set || value instanceof Map) {
        if (byteSize(value instanceof Set ? Set.prototype : Map.prototype, value, "size") > remaining) {
          bytes = Infinity;
          return;
        }
        if (value instanceof Map) {
          for (const [key, entry] of Map.prototype.entries.call(value)) {
            add(key, depth + 1);
            add(entry, depth + 1);
            if (bytes > budget) break;
          }
        } else {
          for (const entry of Set.prototype.values.call(value)) {
            add(entry, depth + 1);
            if (bytes > budget) break;
          }
        }
      } else {
        for (const key in value) {
          if (!Object.hasOwn(value, key)) continue;
          const desc = Object.getOwnPropertyDescriptor(value, key);
          if (!desc || !("value" in desc)) {
            bytes = Infinity;
            break;
          }
          bytes += key.length * 2;
          add(desc.value, depth + 1);
          if (bytes > budget) break;
        }
      }
    }
  }
  try {
    add(data, 0);
  } catch {
    return Infinity;
  }
  return bytes;
}

function abortError(signal?: AbortSignal): unknown {
  return signal?.reason ?? new DOMException("Aborted", "AbortError");
}

export function createResourceCache(options?: ResourceCacheOptions): ResourceCache {
  const maxEntries = Math.max(0, options?.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const maxBytes = Math.max(1, options?.maxBytes ?? 32 * 1024 * 1024);
  const defaultStaleTimeMs = options?.defaultStaleTimeMs ?? DEFAULT_STALE_TIME_MS;
  const defaultGcTimeMs = options?.defaultGcTimeMs ?? DEFAULT_GC_TIME_MS;

  const entries = new Map<string, InternalEntry>();
  let retainedBytes = 0;
  let gcTimer: ReturnType<typeof setTimeout> | undefined;
  let nextGcAt = Infinity;
  const inFlight = new Map<string, InFlight>();
  // Replaced reads still serve their original callers until a hard invalidation or clear.
  const superseded = new Map<InFlight, string>();
  const listeners = new Map<string, Set<() => void>>();
  let staleMultiplier = 1;
  let seq = 0;
  let clearedGeneration = 0;

  function notify(key: string): void {
    const subs = listeners.get(key);
    if (!subs || subs.size === 0) return;
    for (const listener of [...subs]) listener();
  }

  function touchLru(key: string, entry: InternalEntry): void {
    entries.delete(key);
    entries.set(key, entry);
  }

  function removeEntry(key: string): void {
    retainedBytes -= entries.get(key)?.bytes ?? 0;
    entries.delete(key);
  }

  function armGcTimer(deadline: number): void {
    if (!Number.isFinite(deadline) || deadline >= nextGcAt) return;
    clearTimeout(gcTimer);
    nextGcAt = deadline;
    gcTimer = setTimeout(
      () => {
        nextGcAt = Infinity;
        gcTimer = undefined;
        const now = Date.now();
        let minDeadline = Infinity;
        for (const [k, value] of entries) {
          if (isGcExpired(k, value, now)) {
            removeEntry(k);
          } else if (!listeners.has(k) && !inFlight.has(k) && value.gcTimeMs > 0) {
            const dl = value.updatedAt + value.gcTimeMs;
            if (dl < minDeadline) minDeadline = dl;
          }
        }
        if (minDeadline < Infinity) armGcTimer(minDeadline);
      },
      Math.max(0, deadline - Date.now()),
    );
    (gcTimer as unknown as { unref?: () => void }).unref?.();
  }

  function scheduleGc(key: string, entry: InternalEntry): void {
    if (listeners.has(key) || inFlight.has(key) || entry.gcTimeMs <= 0) return;
    armGcTimer(entry.updatedAt + entry.gcTimeMs);
  }

  function evictOverflow(): void {
    if (entries.size <= maxEntries && retainedBytes <= maxBytes) return;
    for (const key of entries.keys()) {
      if (entries.size <= maxEntries && retainedBytes <= maxBytes) break;
      if (listeners.has(key) || inFlight.has(key)) continue;
      removeEntry(key);
    }
  }

  function isGcExpired(key: string, entry: InternalEntry, now: number): boolean {
    if (entry.gcTimeMs <= 0) return false;
    if (now - entry.updatedAt < entry.gcTimeMs) return false;
    return !inFlight.has(key) && !listeners.has(key);
  }

  function isEntryStale(entry: InternalEntry, now: number, overrideStaleTimeMs?: number): boolean {
    if (entry.invalidated) return true;
    const baseStaleMs = overrideStaleTimeMs ?? entry.staleTimeMs;
    if (baseStaleMs < 0) return false;
    const effectiveStaleMs = baseStaleMs === 0 ? 0 : Math.round(baseStaleMs * staleMultiplier);
    return now - entry.updatedAt >= effectiveStaleMs;
  }

  const SWR_ERROR_COOLDOWN_MS = 3_000;

  function writeEntry(
    key: string,
    data: unknown,
    staleTimeMs: number,
    gcTimeMs: number,
    tags: readonly string[],
    bytes: number,
  ): void {
    if (maxEntries === 0) return;
    const clampedBytes = Number.isFinite(bytes) ? Math.max(0, bytes) : maxBytes + 1;
    // Never let a single oversized idle payload evict the entire cache.
    if (clampedBytes > maxBytes && !listeners.has(key)) {
      removeEntry(key);
      return;
    }
    const now = Date.now();
    const entry: InternalEntry = {
      data,
      bytes: clampedBytes,
      updatedAt: now,
      staleTimeMs,
      gcTimeMs,
      tags: new Set(tags),
      invalidated: false,
      retryAt: 0,
      snapshot: { data, updatedAt: now, stale: false },
    };
    removeEntry(key);
    entries.set(key, entry);
    retainedBytes += entry.bytes;
    evictOverflow();
    if (entries.has(key)) scheduleGc(key, entry);
    notify(key);
  }

  function releaseFlight(key: string, flight: InFlight): boolean {
    superseded.delete(flight);
    if (inFlight.get(key) !== flight) return false;
    inFlight.delete(key);
    const entry = entries.get(key);
    if (entry) scheduleGc(key, entry);
    return true;
  }

  function startFlight<T>(
    key: string,
    fetcher: (signal: AbortSignal) => Promise<T>,
    staleTimeMs: number,
    gcTimeMs: number,
    tags: readonly string[],
    detached: boolean,
    sizeOf?: (data: T) => number,
  ): InFlight {
    const existing = inFlight.get(key);
    if (existing) retireFlight(key, existing, false);
    const flight: InFlight = {
      controller: new AbortController(),
      generation: ++seq,
      detached,
      tags,
      tagSet: tags.length > 0 ? new Set(tags) : EMPTY_TAGS,
      staleTimeMs,
      gcTimeMs,
      waiters: new Set(),
    };
    inFlight.set(key, flight);

    let resultPromise: Promise<T>;
    try {
      resultPromise = Promise.resolve(fetcher(flight.controller.signal));
    } catch (err) {
      resultPromise = Promise.reject(err);
    }

    void resultPromise.then(
      (data) => {
        // Sizing can re-enter the cache. Keep the flight cancellable and check ownership again before publishing.
        const bytes =
          inFlight.get(key) === flight && !flight.controller.signal.aborted
            ? estimateResourceBytes(data, maxBytes, sizeOf)
            : undefined;
        if (releaseFlight(key, flight)) {
          if (bytes === undefined) evictOverflow();
          else writeEntry(key, data, flight.staleTimeMs, flight.gcTimeMs, flight.tags, bytes);
        }
        for (const waiter of flight.waiters) {
          if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
          if (flight.generation <= clearedGeneration) waiter.reject(new DOMException("Cache cleared", "AbortError"));
          else waiter.resolve(data);
        }
        flight.waiters.clear();
      },
      (err: unknown) => {
        if (releaseFlight(key, flight)) {
          const entry = entries.get(key);
          if (entry && flight.detached && !flight.controller.signal.aborted) {
            entry.retryAt = Date.now() + SWR_ERROR_COOLDOWN_MS;
          }
          evictOverflow();
        }
        for (const waiter of flight.waiters) {
          if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
          waiter.reject(err);
        }
        flight.waiters.clear();
      },
    );

    return flight;
  }

  function attachWaiter<T>(key: string, flight: InFlight, signal?: AbortSignal): Promise<T> {
    // Request setup can synchronously cancel a read before the first waiter attaches.
    if (flight.controller.signal.aborted) return Promise.reject(abortError(flight.controller.signal));
    return new Promise<T>((resolve, reject) => {
      const waiter: FlightWaiter = {
        resolve: resolve as (value: unknown) => void,
        reject,
        ...(signal ? { signal } : {}),
      };
      flight.waiters.add(waiter);
      if (signal) {
        const onAbort = () => {
          flight.waiters.delete(waiter);
          reject(abortError(signal));
          // Abort underlying request only when all waiters cancelled and this isn't a detached SWR refresh.
          if (flight.waiters.size === 0 && !flight.detached) {
            if (releaseFlight(key, flight)) evictOverflow();
            flight.controller.abort();
          }
        };
        waiter.onAbort = onAbort;
        if (signal.aborted) onAbort();
        else signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  const EMPTY_TAGS: ReadonlySet<string> = new Set();

  function abortFlight(flight: InFlight, reason: string): void {
    flight.controller.abort();
    for (const waiter of flight.waiters) {
      if (waiter.signal && waiter.onAbort) waiter.signal.removeEventListener("abort", waiter.onAbort);
      waiter.reject(new DOMException(reason, "AbortError"));
    }
    flight.waiters.clear();
  }

  function retireFlight(key: string, flight: InFlight, hard: boolean): void {
    releaseFlight(key, flight);
    if (hard || flight.waiters.size === 0) abortFlight(flight, "Cache invalidated");
    else superseded.set(flight, key);
  }

  function invalidateMatching(
    matches: (key: string, tags: ReadonlySet<string>) => boolean,
    invOptions?: { hard?: boolean },
  ): void {
    const hard = invOptions?.hard ?? false;
    const toNotify = new Set<string>();
    if (hard) {
      for (const [flight, key] of superseded) {
        if (matches(key, flight.tagSet)) retireFlight(key, flight, true);
      }
    }

    for (const [key, entry] of entries) {
      if (matches(key, entry.tags)) {
        const flight = inFlight.get(key);
        if (flight) retireFlight(key, flight, hard);
        if (hard) {
          removeEntry(key);
        } else {
          entry.invalidated = true;
          if (!entry.snapshot.stale) {
            entry.snapshot = { data: entry.data, updatedAt: entry.updatedAt, stale: true };
          }
        }
        toNotify.add(key);
      }
    }

    for (const [key, flight] of inFlight) {
      if (matches(key, flight.tagSet)) {
        retireFlight(key, flight, hard);
        toNotify.add(key);
      }
    }

    for (const key of listeners.keys()) {
      if (matches(key, EMPTY_TAGS)) {
        toNotify.add(key);
      }
    }

    evictOverflow();
    for (const key of toNotify) notify(key);
  }

  return {
    peek<T>(key: string): ResourceEntry<T> | null {
      const entry = entries.get(key);
      if (!entry) return null;
      const now = Date.now();
      if (isGcExpired(key, entry, now)) {
        removeEntry(key);
        return null;
      }
      touchLru(key, entry);
      const stale = isEntryStale(entry, now);
      if (entry.snapshot.stale !== stale) {
        entry.snapshot = { data: entry.data, updatedAt: entry.updatedAt, stale };
      }
      return entry.snapshot as ResourceEntry<T>;
    },

    read<T>(key: string, fetcher: (signal: AbortSignal) => Promise<T>, readOptions?: ResourcePolicy<T>): Promise<T> {
      const signal = readOptions?.signal;
      if (signal?.aborted) return Promise.reject(abortError(signal));

      const staleTimeMs = readOptions?.staleTimeMs ?? defaultStaleTimeMs;
      const gcTimeMs = readOptions?.gcTimeMs ?? defaultGcTimeMs;
      const tags = readOptions?.tags ?? [];
      const force = readOptions?.force ?? false;

      if (!force) {
        const existing = entries.get(key);
        if (existing) {
          const now = Date.now();
          if (isGcExpired(key, existing, now)) {
            removeEntry(key);
          } else {
            touchLru(key, existing);
            const stale = isEntryStale(existing, now, readOptions?.staleTimeMs);
            if (!stale) {
              return Promise.resolve(existing.data as T);
            }
            // SWR: return stale value immediately while firing single-flight background refresh.
            if (existing.snapshot.stale !== true) {
              existing.snapshot = { data: existing.data, updatedAt: existing.updatedAt, stale: true };
            }
            if (!inFlight.has(key) && existing.retryAt <= now) {
              startFlight(key, fetcher, staleTimeMs, gcTimeMs, tags, true, readOptions?.sizeOf);
            }
            return Promise.resolve(existing.data as T);
          }
        }
        const active = inFlight.get(key);
        if (active) {
          return attachWaiter<T>(key, active, signal);
        }
      }

      const flight = startFlight(key, fetcher, staleTimeMs, gcTimeMs, tags, false, readOptions?.sizeOf);
      return attachWaiter<T>(key, flight, signal);
    },

    prime<T>(
      key: string,
      data: T,
      primeOptions?: Pick<ResourcePolicy<T>, "staleTimeMs" | "gcTimeMs" | "tags" | "sizeOf">,
    ): void {
      // Primed data takes precedence over a response already in flight.
      const generation = ++seq;
      const flight = inFlight.get(key);
      if (flight) retireFlight(key, flight, false);
      const staleTimeMs = primeOptions?.staleTimeMs ?? defaultStaleTimeMs;
      const gcTimeMs = primeOptions?.gcTimeMs ?? defaultGcTimeMs;
      const tags = primeOptions?.tags ?? [];
      const bytes = estimateResourceBytes(data, maxBytes, primeOptions?.sizeOf);
      if (generation > clearedGeneration) writeEntry(key, data, staleTimeMs, gcTimeMs, tags, bytes);
    },

    subscribe(key: string, listener: () => void): () => void {
      const subscribers = listeners.get(key) ?? new Set<() => void>();
      subscribers.add(listener);
      listeners.set(key, subscribers);
      return () => {
        if (!subscribers.delete(listener) || subscribers.size > 0) return;
        listeners.delete(key);
        evictOverflow();
        const entry = entries.get(key);
        if (entry) scheduleGc(key, entry);
      };
    },

    invalidate(prefixOrTag: string, invOptions?: ResourceInvalidationOptions): void {
      if (!prefixOrTag) return;
      invalidateMatching(
        (key, tags) =>
          key === prefixOrTag || (!invOptions?.exact && key.startsWith(prefixOrTag)) || tags.has(prefixOrTag),
        invOptions,
      );
    },

    invalidateWhere(
      predicate: (key: string, tags: ReadonlySet<string>) => boolean,
      invOptions?: { hard?: boolean },
    ): void {
      invalidateMatching(predicate, invOptions);
    },

    usage() {
      let pinnedEntries = 0,
        pinnedBytes = 0;
      for (const [key, entry] of entries) {
        if (listeners.has(key) || inFlight.has(key)) {
          pinnedEntries++;
          pinnedBytes += entry.bytes;
        }
      }
      return { entries: entries.size, bytes: retainedBytes, pinnedEntries, pinnedBytes };
    },

    setStaleMultiplier(multiplier: number): void {
      staleMultiplier = Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1;
    },

    clear(): void {
      clearedGeneration = seq;
      const toNotify = [...listeners.keys()];
      const pending = [...inFlight.values(), ...superseded.keys()];
      inFlight.clear();
      superseded.clear();
      entries.clear();
      retainedBytes = 0;
      clearTimeout(gcTimer);
      gcTimer = undefined;
      nextGcAt = Infinity;
      for (const flight of pending) abortFlight(flight, "Cache cleared");
      for (const key of toNotify) notify(key);
    },
  };
}
