import { randomBytes } from "node:crypto";
import type { WorkspaceTree } from "@ramulus/core";
import { CachedFetcher } from "../util/cached-fetcher.ts";
import { type ReadWorkspaceTreeOptions, readWorkspaceTree, staleTreeCursor, WorkspaceTreeWalk } from "./tree-walk.ts";

type TreePage = { tree: WorkspaceTree & { nextCursor?: string }; etag: string };
type Cursor = { key: string; firstCursor: string; walk: WorkspaceTreeWalk; timer: ReturnType<typeof setTimeout> };
const MAX_IDLE_WALKS = 8;
const IDLE_MS = 15_000;

/**
 * Host-local tree reads. A cursor only identifies an already authorized walk,
 * never a filesystem path. Shared page responses make retries idempotent for
 * the usual 3 s tree cache window. A slower reader can restart after a 409.
 */
export class WorkspaceTreePages {
  private readonly cache: CachedFetcher<string, TreePage>;
  private readonly cursors = new Map<string, Cursor>();
  private readonly active = new Set<{
    key: string;
    controller: AbortController;
    done: Promise<TreePage>;
    paged: boolean;
  }>();
  private closed = false;

  private readonly paging: boolean;

  constructor(now = Date.now, paging = true) {
    this.paging = paging;
    this.cache = new CachedFetcher({ ttlMs: 3_000, maxEntries: 64, now });
  }

  read(
    root: string,
    scope: string,
    options: Omit<ReadWorkspaceTreeOptions, "signal">,
    signal: AbortSignal,
    cursor?: string,
    restart = false,
  ): Promise<TreePage> {
    if (this.closed) return Promise.reject(staleTreeCursor());
    if (!this.paging) {
      if (cursor) return Promise.reject(staleTreeCursor());
      cursor = undefined;
    }
    // undefined is the legacy single response, "" starts a paged scan.
    const key = `${root}\0${scope}\0${JSON.stringify(options)}\0`;
    const cacheKey = key + (cursor ?? "legacy");
    if (restart && cursor === "") this.cache.invalidate(cacheKey);
    return this.cache.get(
      cacheKey,
      (shared) => {
        const controller = new AbortController();
        const readSignal = AbortSignal.any([shared, controller.signal]);
        const done =
          cursor === undefined
            ? readWorkspaceTree(root, { ...options, signal: readSignal })
            : this.page(root, key, options, readSignal, cursor);
        const active = { key, controller, done, paged: cursor !== undefined };
        this.active.add(active);
        return done.finally(() => this.active.delete(active));
      },
      signal,
    );
  }

  invalidatePrefix(prefix: string): void {
    this.cache.invalidatePrefix(prefix);
    for (const [id, entry] of this.cursors) {
      if (entry.key.startsWith(prefix)) this.release(id, entry);
    }
    for (const entry of this.active) {
      // Legacy callers cannot restart from a stale cursor. Cache invalidation
      // already prevents a detached read from populating the next generation.
      if ((entry.paged || this.closed) && entry.key.startsWith(prefix)) entry.controller.abort(staleTreeCursor());
    }
  }

  clear(): void {
    this.invalidatePrefix("");
  }

  async close(): Promise<void> {
    this.closed = true;
    this.clear();
    await Promise.allSettled([...this.active].map((entry) => entry.done));
  }

  private forgetFirstPage(entry: Cursor): void {
    // A refresh must not hand out a cursor for a discarded walk. A newer
    // walk of the same scope can already own the cached first page.
    if (this.cache.peek(entry.key)?.tree.nextCursor === entry.firstCursor) this.cache.invalidate(entry.key);
  }

  private release(id: string, entry: Cursor): void {
    clearTimeout(entry.timer);
    this.cursors.delete(id);
    this.forgetFirstPage(entry);
    entry.walk.close();
  }

  private async page(
    root: string,
    key: string,
    options: Omit<ReadWorkspaceTreeOptions, "signal">,
    signal: AbortSignal,
    cursor: string,
  ): Promise<TreePage> {
    const resumed = this.cursors.get(cursor);
    if (cursor && resumed?.key !== key) throw staleTreeCursor();
    if (resumed) {
      clearTimeout(resumed.timer);
      this.cursors.delete(cursor);
    }
    const walk = resumed?.walk ?? new WorkspaceTreeWalk();
    let parked = false;
    try {
      const { tree, etag, more } = await walk.read(root, { ...options, signal });
      signal.throwIfAborted();
      if (!more) return { tree, etag };
      if (this.cursors.size >= MAX_IDLE_WALKS) {
        const oldest = this.cursors.entries().next().value;
        if (oldest) this.release(...oldest);
      }
      const nextCursor = randomBytes(18).toString("base64url");
      const timer = setTimeout(() => {
        const entry = this.cursors.get(nextCursor);
        if (entry) this.release(nextCursor, entry);
      }, IDLE_MS);
      timer.unref();
      this.cursors.set(nextCursor, { key, firstCursor: resumed?.firstCursor ?? nextCursor, walk, timer });
      parked = true;
      return { tree: { ...tree, nextCursor }, etag };
    } catch (error) {
      if (resumed) this.forgetFirstPage(resumed);
      throw error;
    } finally {
      if (!parked) walk.close();
    }
  }
}
