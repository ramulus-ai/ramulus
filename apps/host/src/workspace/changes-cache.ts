// Shared by the Host kernel and hot-swappable workspace handlers.
import { resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { WorkspaceChanges } from "@ramulus/core";
import { CachedFetcher } from "../util/cached-fetcher.ts";

export const filterConfigCache = new CachedFetcher<string, { filters: string[]; externalVersion?: string }>({
  ttlMs: 30_000,
  maxEntries: 128,
});

type Validate = (signal: AbortSignal) => Promise<boolean>;
type CanJoin = () => boolean | Validate;
type Read = (signal: AbortSignal) => Promise<WorkspaceChanges>;

interface ChangesGeneration {
  version: string;
  flight?: { signal: AbortSignal; canJoin: CanJoin };
  validations: { signal: AbortSignal; join: Read }[];
  fetch: CachedFetcher<string, WorkspaceChanges>;
}

// One generation per checkout, bounded independently of the number of distinct
// index/ref fingerprints. Dropped generations can finish for their own readers,
// but their completions have no route back into the current cache.
const generations = new Map<string, ChangesGeneration>();

export async function cachedChanges(
  root: string,
  version: string,
  fresh: boolean,
  signal: AbortSignal,
  compute: Read,
  canJoinInFlight?: CanJoin,
  restart?: (signal: AbortSignal, cache: boolean) => Promise<WorkspaceChanges>,
): Promise<WorkspaceChanges> {
  signal.throwIfAborted();
  const existing = generations.get(root);
  const prior = existing?.version === version ? existing : undefined;
  const validating = prior?.validations.findLast((check) => !check.signal.aborted);
  if (!fresh && validating) return validating.join(signal);
  const reuse = prior && (!fresh || prior.flight?.canJoin());
  if (prior && typeof reuse === "function") {
    // Ordinary callers must follow this refresh, even if its initiator leaves.
    // A later forced read still needs its own proof starting after it arrived.
    const checking = new CachedFetcher<string, WorkspaceChanges>({ ttlMs: 0 });
    const join: Read = (reader) => checking.get(version, validate, reader);
    const validate: Read = async (shared) => {
      const check = { signal: shared, join };
      prior.validations.push(check);
      const lease = new AbortController();
      const candidate = prior.fetch.get(version, compute, AbortSignal.any([shared, lease.signal]));
      candidate.catch(() => {});
      let accepted = false;
      try {
        const matches = await reuse(shared);
        shared.throwIfAborted();
        const latest = generations.get(root);
        accepted = matches && latest === prior;
        if (accepted) return candidate;
        if (latest === prior) generations.delete(root);
        else if (latest?.version === version) {
          const newer = latest.validations.findLast((entry) => !entry.signal.aborted);
          if (newer) return newer.join(shared);
          if (latest.flight && !latest.flight.signal.aborted) return latest.fetch.get(version, compute, shared);
          const value = latest.fetch.peek(version);
          if (value) return value;
        }
        // Re-read HEAD, topology and the fingerprint. An older scope must
        // never displace a newer one that arrived while validation was pending.
        return restart ? restart(shared, !latest || latest === prior) : compute(shared);
      } finally {
        if (!accepted) lease.abort();
        prior.validations.splice(prior.validations.indexOf(check), 1);
      }
    };
    return join(signal);
  }
  const current: ChangesGeneration =
    prior && reuse === true
      ? prior
      : {
          version,
          validations: [],
          fetch: new CachedFetcher<string, WorkspaceChanges>({ ttlMs: 1_500, maxEntries: 1 }),
        };
  generations.delete(root);
  generations.set(root, current);
  if (generations.size > 128) {
    const oldest = generations.keys().next().value;
    if (oldest !== undefined) generations.delete(oldest);
  }
  return current.fetch.get(
    version,
    async (shared) => {
      // An ordinary miss can also be waiting for a Git slot. Let its producer
      // prove coverage, without ever offering a completed value to fresh reads.
      let pending = fresh;
      const canJoin: CanJoin = () => !shared.aborted && (pending || (canJoinInFlight?.() ?? false));
      current.flight = { signal: shared, canJoin };
      try {
        if (pending) await setImmediate(undefined, { signal: shared });
        shared.throwIfAborted();
        pending = false;
        return await compute(shared);
      } finally {
        // A last-waiter abort can admit a replacement before this unwinds.
        if (current.flight?.signal === shared) delete current.flight;
      }
    },
    signal,
  );
}

export function invalidateChangesCache(root?: string): void {
  if (!root) {
    generations.clear();
    filterConfigCache.clear();
    return;
  }
  generations.delete(resolve(root));
}
