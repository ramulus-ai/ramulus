// Stateful workspace changes cache shared between the Host kernel (L2) and hot-swappable workspace handlers (L1).
import { resolve } from "node:path";
import type { WorkspaceChanges } from "@ramulus/core";
import { CachedFetcher } from "../util/cached-fetcher.ts";

export const filterConfigCache = new CachedFetcher<string, string[]>({ ttlMs: 30_000, maxEntries: 128 });
export const changesCache = new CachedFetcher<string, WorkspaceChanges>({ ttlMs: 1_500, maxEntries: 128 });

export function invalidateChangesCache(root?: string): void {
  if (!root) {
    changesCache.clear();
    filterConfigCache.clear();
    return;
  }
  const normalized = resolve(root);
  changesCache.invalidatePrefix(`${normalized}\0`);
  changesCache.invalidatePrefix(`${root}\0`);
}
