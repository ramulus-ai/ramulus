import {
  type ConversationSearchOptions,
  conversationChangeHint,
  HostRequestError,
  type HostStore,
} from "@ramulus/client";
import type { ConversationSearchScope } from "@ramulus/core";
import { useEffect, useMemo, useRef, useState } from "react";
import type { FindHit } from "./model/conversation-find.ts";
import type { ConversationJumpRequest } from "./model/conversation-jump.ts";
import { useStreamHidden } from "./use-now.ts";

const QUIET_MS = 250;
const MAX_WAIT_MS = 1500;

type Cursor = Pick<ConversationSearchOptions, "page" | "anchorItemId">;
type Page = {
  hits: FindHit[];
  index: number;
  offset: number;
  total: number;
  occurrences: number;
  limited: boolean;
};

type Snapshot = {
  owner: object;
  page: Page | null;
  status: "pending" | "ready" | "local" | "error";
  step: (delta: number) => void;
  retry: () => void;
};

// One debounced query and at most one in-flight page per pane. Store just the
// coordinates of the current page. ThreadView still owns mounting and scrolling.
export function useRemoteFind(
  host: HostStore,
  agentId: string,
  query: string,
  scope: ConversationSearchScope,
  access: string,
  jump: ConversationJumpRequest | null,
  agentUpdatedAt: number | undefined,
  resumeItemId?: string,
) {
  const search = host.client.searchConversation;
  const owner = useMemo(
    () => (query && search ? { search, agentId, query, scope, access, jump } : null),
    [search, agentId, query, scope, access, jump],
  );
  const [snapshot, publish] = useState<Snapshot | null>(null);

  const hidden = useStreamHidden(!!owner);
  const suspended = useRef<{ owner: object; page: Page } | null>(null);
  const historicalChange = useRef<(() => void) | null>(null);
  const lastUpdate = useRef(agentUpdatedAt);
  // Sample the local selection on reconnect without restarting on every step.
  const resume = useRef(resumeItemId);
  useEffect(() => {
    resume.current = resumeItemId;
  }, [resumeItemId]);

  useEffect(() => {
    if (suspended.current?.owner !== owner) suspended.current = null;
    if (!owner) {
      publish(null);
      return;
    }
    if (hidden) return;
    const request = owner;
    let active: AbortController | undefined;
    let current = suspended.current?.page ?? null;
    suspended.current = null;
    let pendingSteps = 0;
    let disposed = false;
    let refreshing = false;
    let readingChanges = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let dirtySince: number | undefined;
    let lastChange = 0;

    // Keep deltas out of React and the query identity. Wait for a quiet tail,
    // but allow a long stream to converge even if it never goes quiet.
    function schedule() {
      if (disposed || active || !current || timer !== undefined || dirtySince === undefined) return;
      const delay = Math.min(lastChange + QUIET_MS, dirtySince + MAX_WAIT_MS) - performance.now();
      if (delay <= 0) return refresh();
      timer = setTimeout(() => {
        timer = undefined;
        schedule();
      }, Math.ceil(delay));
    }

    function invalidate() {
      if (!active && !current) return;
      lastChange = performance.now();
      dirtySince ??= lastChange;
      schedule();
    }

    function refresh() {
      if (!current || active || disposed) return;
      const anchorItemId =
        current.hits[current.index]?.entryId ?? (current.index < 0 ? request.jump?.itemId : undefined);
      void read(anchorItemId ? { page: "at", anchorItemId } : { page: "first" }, true);
    }

    function show(status: Snapshot["status"], retry = start) {
      if (!disposed) publish({ owner: request, page: current, status, step, retry });
    }

    function start() {
      const anchorItemId = resume.current ?? request.jump?.itemId;
      void read(anchorItemId ? { page: "at", anchorItemId } : { page: "first" });
    }

    function step(delta: number) {
      if (disposed || !current?.hits.length) return;
      // Never queue a key press behind a background read.
      if (refreshing) {
        active?.abort();
        active = undefined;
        refreshing = false;
        invalidate();
      }
      pendingSteps += delta;
      const { hits, index, offset, total, limited } = current;
      // A legacy Host may omit the exact cross-destination target. Start
      // the next explicit step at the appropriate edge of its returned hits.
      const next = index < 0 && pendingSteps < 0 ? pendingSteps : index + pendingSteps;
      if (limited || hits.length === total || (next >= 0 && next < hits.length)) {
        // A reverse key can bring us back onto the loaded page while waiting.
        // An aborted page cannot acknowledge a change it was about to cover.
        const stale = active && (readingChanges || dirtySince !== undefined);
        active?.abort();
        active = undefined;
        if (stale) invalidate();
        current = { ...current, index: ((next % hits.length) + hits.length) % hits.length };
        pendingSteps = 0;
        show("ready");
        return;
      }
      if (active) return;
      const boundary = next < 0 ? hits[0] : hits.at(-1);
      if (!boundary) return;
      const anchorItemId = boundary.entryId;
      if (next < 0) {
        void read(offset === 0 ? { page: "last" } : { page: "before", anchorItemId });
      } else {
        void read(offset + hits.length === total ? { page: "first" } : { page: "after", anchorItemId });
      }
    }

    async function read(cursor: Cursor, background = false): Promise<void> {
      if (disposed) return;
      clearTimeout(timer);
      timer = undefined;
      readingChanges = background || dirtySince !== undefined || (active !== undefined && readingChanges);
      dirtySince = undefined;
      refreshing = background;
      active?.abort();
      const controller = new AbortController();
      active = controller;
      const { signal } = controller;
      const backward = cursor.page === "before" || cursor.page === "last";
      const restart = () => {
        void read({ page: backward ? "last" : "first" }, background);
      };
      if (!background) show("pending");

      try {
        const result = await request.search(request.agentId, request.query, {
          scope: request.scope,
          limit: 200,
          signal,
          ...cursor,
        });
        if (signal.aborted) return;
        // The anchor may still exist after its last neighbour was deleted.
        if (cursor.anchorItemId && !result.hits.length && result.totalItems) return restart();
        const hits = result.hits.map((hit) => ({ entryId: hit.itemId, turnIndex: hit.turnIndex }));
        const legacy = result.offset === undefined;
        const jumpIndex =
          cursor.page === "at" && legacy ? hits.findIndex((hit) => hit.entryId === cursor.anchorItemId) : 0;
        // Only an explicit legacy jump can intentionally point outside the
        // returned page. If a selected legacy hit vanished, select the first survivor.
        const explicitJump = cursor.anchorItemId === request.jump?.itemId && (!current || current.index < 0);
        const index = explicitJump ? jumpIndex : Math.max(0, jumpIndex);
        if (current && !legacy && !background) {
          pendingSteps -= backward ? -current.index - 1 : current.hits.length - current.index;
        } else pendingSteps = 0;
        current = {
          hits,
          index: backward && !legacy ? Math.max(0, hits.length - 1) : index,
          offset: result.offset ?? 0,
          total: result.totalItems,
          occurrences: result.totalOccurrences,
          limited: legacy && (result.truncated || result.totalItems > hits.length),
        };
        refreshing = false;
        active = undefined;
        if (pendingSteps && hits.length) step(0);
        else show("ready");
      } catch (error) {
        if (signal.aborted) return;
        refreshing = false;
        active = undefined;
        // Recover from a removed boundary once using its nearest neighbour.
        // A busy conversation can also return 409. Keep the page for retry in that case.
        if (cursor.anchorItemId && error instanceof HostRequestError && error.code === "search_anchor_gone") {
          if (background) return restart();
          const nearby = current?.hits.at(backward ? 1 : -2);
          if (nearby && nearby.entryId !== cursor.anchorItemId) {
            void read({ ...cursor, anchorItemId: nearby.entryId });
            return;
          }
          return restart();
        }
        // A device losing visibility may get a 404 instead of a 403. An
        // unsupported route on an old Host can still use the loaded window.
        if (
          error instanceof HostRequestError &&
          (error.status === 401 ||
            error.status === 403 ||
            (error.status === 404 && (current || error.code === "not_found")))
        ) {
          current = null;
          pendingSteps = 0;
          // A retry after access loss must not send an old selection or jump.
          show("error", () => void read({ page: "first" }));
        } else if (current) {
          const steps = pendingSteps;
          pendingSteps = 0;
          show("error", background ? refresh : () => step(steps));
        } else if (error instanceof HostRequestError && error.status === 409) {
          show("error");
        } else {
          show("local");
        }
      } finally {
        // A change during this request needs one trailing read.
        if (!signal.aborted) schedule();
      }
    }

    const snapshotForAgent = () => host.getConversation?.(agentId) ?? host.getState().conversations[agentId];
    let previous = snapshotForAgent();
    const changed = () => {
      const next = snapshotForAgent();
      const prior = previous;
      previous = next;
      if (!next || next.status !== "ready") return;
      // Loading a different window for a hit is not a content edit. Stream
      // batches change item identity even when layout and sequence stay put.
      if (next === prior) {
        if (host.subscribeConversation && next.hasNewer) invalidate();
        return;
      }
      const sameWindow =
        next.oldestTurnIndex === prior?.oldestTurnIndex && next.newestTurnIndex === prior?.newestTurnIndex;
      const tailAdvanced = !prior?.hasNewer && !next.hasNewer && next.newestTurnIndex !== prior?.newestTurnIndex;
      if (
        next.seq !== prior?.seq ||
        (next.items !== prior?.items && (sameWindow || tailAdvanced || conversationChangeHint(next)))
      ) {
        invalidate();
      }
    };
    const unsubscribe = host.subscribeConversation?.(agentId, changed) ?? host.subscribe(changed);
    // Historical windows can omit out-of-window bodies in a scoped projection.
    historicalChange.current = () => {
      if (previous?.hasNewer) invalidate();
    };
    if (current) {
      show("ready");
      refresh();
    } else timer = setTimeout(start, 150);
    return () => {
      disposed = true;
      unsubscribe();
      historicalChange.current = null;
      clearTimeout(timer);
      active?.abort();
      if (current) suspended.current = { owner: request, page: current };
    };
  }, [agentId, host, owner, hidden]);

  useEffect(() => {
    if (lastUpdate.current !== agentUpdatedAt) historicalChange.current?.();
    lastUpdate.current = agentUpdatedAt;
  }, [agentUpdatedAt]);

  return owner && snapshot?.owner === owner ? snapshot : null;
}
