import type { ConversationState } from "@ramulus/client";
import { type ConversationSearchScope, type ItemOf, parseHistoryQuery } from "@ramulus/core";
import { type RefObject, useEffect, useMemo, useRef } from "react";
import { useT } from "../i18n.tsx";
import { useTabHidden } from "../shell/context.ts";
import { noteLabel } from "./labels.ts";
import { type Entry, formatToolInput } from "./model/entries.ts";
import type { ThreadViewHandle } from "./Thread.tsx";
import type { useThreadFind } from "./ThreadStage.tsx";
import {
  escapeFindAttr,
  findScrollArea,
  firstFindRange,
  scrollToFindMatch,
  useThreadHighlights,
} from "./thread-find.ts";
import type { ThreadScrollController } from "./use-thread-scroll.ts";
export interface FindHit {
  entryId: string;
  turnIndex: number | null;
}

export function entryHasItemId(entry: Entry, itemId: string): boolean {
  if (entry.id === itemId) return true;
  if (entry.k === "process") return entry.steps.some((step) => step.id === itemId);
  if (entry.k === "delegation") return entry.items.some((it) => it.id === itemId);
  if (entry.k === "subagent") return entry.items.some((it) => it.id === itemId);
  return false;
}

function matchesNeedle(text: string, lowNeedle: string): boolean {
  return text.length > 0 && text.toLowerCase().includes(lowNeedle);
}

// Cache match bits for immutable items during one active query. Never retain tool
// output copies or turn positions: a new window can move a match without editing it.
function createLocalMatcher(query: string) {
  const q = query.trim().toLowerCase();
  const matches = new WeakMap<object, boolean>();
  function test(item: object, value: () => string) {
    const previous = matches.get(item);
    if (previous !== undefined) return previous;
    const hit = matchesNeedle(value(), q);
    matches.set(item, hit);
    return hit;
  }
  return { q, test };
}

function collectLocalFindHits(
  entries: readonly Entry[],
  matcher: ReturnType<typeof createLocalMatcher>,
  scope: ConversationSearchScope,
  turnIndexById: ReadonlyMap<string, number>,
  t: ReturnType<typeof useT>,
  out: FindHit[] = [],
): FindHit[] {
  const { q, test } = matcher;
  if (!q) return out;
  const allowMsg = scope === "all" || scope === "messages";
  const allowTools = scope === "all" || scope === "tools";
  const allowErr = scope === "all" || scope === "errors";
  const allowThink = scope === "all" || scope === "reasoning";

  const matchToolItem = (it: ItemOf<"tool_call">) => {
    if (!allowTools && !(allowErr && it.status === "failed")) return;
    if (
      test(it, () => {
        const parts: string[] = [it.title, it.output];
        const formattedIn = formatToolInput(it.input);
        if (formattedIn) parts.push(formattedIn);
        for (const loc of it.locations) parts.push(loc.path);
        for (const nested of it.nestedCalls ?? []) {
          parts.push(nested.name);
          if (nested.summary) parts.push(nested.summary);
          if (nested.error) parts.push(nested.error);
        }
        for (const d of it.diffs) {
          parts.push(d.path);
          if (d.patch) parts.push(d.patch);
          if (d.oldText) parts.push(d.oldText);
          if (d.newText) parts.push(d.newText);
        }
        return parts.join("\n");
      })
    ) {
      out.push({ entryId: it.id, turnIndex: turnIndexById.get(it.turnId) ?? null });
    }
  };

  for (const e of entries) {
    switch (e.k) {
      case "user": {
        if (!allowMsg) break;
        if (
          test(e.item, () =>
            [
              e.item.text,
              ...e.item.mentions.map((m) => `${m.label} ${m.ref}`),
              ...(e.item.attachments ?? []).map((a) => `${a.name} ${a.sourcePath ?? ""}`),
            ].join("\n"),
          )
        ) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "prose": {
        if (allowMsg && test(e.item, () => e.item.text)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "carriedContext": {
        if (!allowMsg) break;
        const b = e.item.bundle;
        if (
          test(
            e.item,
            () => `${b.sourceTitle}\n${b.modifiedFiles.join(" ")}\n${b.referencedFiles.join(" ")}\n${b.markdown}`,
          )
        ) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "think": {
        if (allowThink && test(e.item, () => e.item.text)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "tool": {
        matchToolItem(e.item);
        break;
      }
      case "process": {
        for (const step of e.steps) {
          if (step.k === "prose" || step.k === "note") {
            if (allowMsg && test(step.item, () => step.item.text)) {
              out.push({ entryId: step.id, turnIndex: turnIndexById.get(step.item.turnId) ?? null });
            }
          } else if (step.k === "think") {
            if (allowThink && test(step.item, () => step.item.text)) {
              out.push({ entryId: step.id, turnIndex: turnIndexById.get(step.item.turnId) ?? null });
            }
          } else if (step.k === "plan") {
            if (allowMsg && matchesNeedle(step.item.entries.map((row) => row.text).join("\n"), q)) {
              out.push({ entryId: step.id, turnIndex: turnIndexById.get(step.item.turnId) ?? null });
            }
          } else {
            matchToolItem(step.item);
          }
        }
        break;
      }
      case "fail": {
        if (allowErr && matchesNeedle(`${e.item.code}\n${e.item.message}`, q)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "note": {
        if (allowMsg && matchesNeedle(noteLabel(t, e.item), q)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "plan": {
        if (allowMsg && matchesNeedle(e.item.entries.map((row) => row.text).join("\n"), q)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "approval": {
        if (allowTools && matchesNeedle(`${e.item.title}\n${e.item.detail ?? ""}`, q)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "question": {
        if (!allowMsg) break;
        const answers = e.item.answers ? Object.values(e.item.answers).flat().join("\n") : "";
        const prompts = e.item.questions.map((row) => row.prompt).join("\n");
        if (matchesNeedle(`${prompts}\n${answers}`, q)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "agentReport": {
        const isErr = e.item.status === "failed" || e.item.status === "blocked";
        if (!allowMsg && !(allowErr && isErr)) break;
        const hay = [
          e.item.summary,
          e.item.nextAction ?? "",
          ...e.item.findings.map((f) => `${f.title}\n${f.detail}`),
          ...e.item.artifacts.map((a) => `${a.label} ${a.ref}`),
        ].join("\n");
        if (matchesNeedle(hay, q)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "delegation": {
        for (const it of e.items) {
          if (!allowMsg && !(allowErr && it.status === "failed")) continue;
          const hay = [it.title, it.executor, it.profile ?? "", it.branch ?? "", it.hostName ?? ""].join("\n");
          if (matchesNeedle(hay, q)) {
            out.push({ entryId: it.id, turnIndex: turnIndexById.get(it.turnId) ?? null });
          }
        }
        break;
      }
      case "crossQuestion": {
        if (allowMsg && matchesNeedle(`${e.item.question}\n${e.item.reply ?? ""}`, q)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "worktreeOp": {
        if (!allowTools && !(allowErr && e.item.status === "failed")) break;
        const hay = [e.item.branch ?? "", e.item.targetPath, e.item.message ?? "", ...e.item.conflictedFiles].join(
          "\n",
        );
        if (matchesNeedle(hay, q)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "computerActivity": {
        if (allowTools && matchesNeedle(`${e.item.targetLabel}\n${e.item.appName ?? ""}\n${e.item.lastAction}`, q)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "subagent": {
        const hay = e.items.map((it) => `${it.title}\n${it.role ?? ""}\n${it.summary ?? ""}`).join("\n");
        if (allowMsg && matchesNeedle(hay, q)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.items[0]?.turnId ?? "") ?? null });
        }
        break;
      }
    }
  }
  return out;
}

export function useThreadSearch({
  find,
  entries,
  scroll,
  threadRef,
  conversation,
  findScope = "all",
  remote,
  transientJumpEntryId,
  readAround,
}: {
  find: ReturnType<typeof useThreadFind>;
  entries: readonly Entry[];
  scroll: ThreadScrollController;
  threadRef: RefObject<ThreadViewHandle | null>;
  conversation: ConversationState | undefined;
  findScope?: ConversationSearchScope;
  remote?: { query: string; scope: ConversationSearchScope; hits: FindHit[] } | null | undefined;
  transientJumpEntryId?: string | null;
  readAround?: ((index: number) => void) | undefined;
}) {
  const t = useT(),
    hidden = useTabHidden();
  const { findOpen, findIdx, trimmedFindQuery, findStepNonce } = find;
  const { scrollRef, detachForNavigation } = scroll;
  const lastFindTargetRef = useRef<string | null>(null);
  const findNavCompletedRef = useRef(false);
  const useRemoteFind = remote !== undefined;
  const turnIndexById = useMemo(() => {
    const map = new Map<string, number>();
    if (conversation?.turns) {
      for (const turn of conversation.turns) map.set(turn.id, turn.index);
    }
    return map;
  }, [conversation?.turns]);

  const matcher = useMemo(() => createLocalMatcher(trimmedFindQuery), [trimmedFindQuery]);
  const findHits = useMemo<FindHit[]>(() => {
    if (!findOpen || !trimmedFindQuery) return [];
    if (useRemoteFind) {
      if (remote && remote.query === trimmedFindQuery && remote.scope === findScope) {
        return remote.hits;
      }
      return [];
    }
    return collectLocalFindHits(entries, matcher, findScope, turnIndexById, t);
  }, [entries, findOpen, findScope, matcher, remote, t, trimmedFindQuery, turnIndexById, useRemoteFind]);

  const safeFindIdx = findHits.length > 0 ? ((findIdx % findHits.length) + findHits.length) % findHits.length : 0;
  const activeFindHit = findOpen && findHits.length > 0 ? (findHits[safeFindIdx] ?? null) : null;
  const activeFindEntryId = activeFindHit?.entryId ?? transientJumpEntryId ?? null;
  const findMatchEntryIds = useMemo(
    () => (findOpen && findHits.length > 0 ? new Set(findHits.map((h) => h.entryId)) : null),
    [findHits, findOpen],
  );
  const highlightNeedles = useMemo(() => {
    if (!findOpen || !trimmedFindQuery) return [] as string[];
    if (useRemoteFind) {
      const parsed = parseHistoryQuery(trimmedFindQuery);
      return parsed.terms.length > 0 ? parsed.terms : [trimmedFindQuery];
    }
    return [trimmedFindQuery];
  }, [findOpen, trimmedFindQuery, useRemoteFind]);

  // Navigate to active find hit: load aroundTurn window if target turn is unloaded, then scroll via ThreadViewHandle.
  useEffect(() => {
    if (hidden) return;
    if (!findOpen || !activeFindHit) {
      lastFindTargetRef.current = null;
      findNavCompletedRef.current = false;
      return;
    }
    const targetKey = `${trimmedFindQuery}\0${findScope}\0${safeFindIdx}\0${findStepNonce}\0${activeFindHit.entryId}`;
    if (lastFindTargetRef.current !== targetKey) {
      lastFindTargetRef.current = targetKey;
      findNavCompletedRef.current = false;
    } else if (findNavCompletedRef.current) {
      // Already navigated to this hit — never yank the user back when they return to latest or stream new tokens.
      return;
    }

    const alreadyInEntries = entries.some((e) => entryHasItemId(e, activeFindHit.entryId));
    const turnLoaded =
      alreadyInEntries ||
      activeFindHit.turnIndex == null ||
      Boolean(conversation?.turns.some((turn) => turn.index === activeFindHit.turnIndex));

    if (!turnLoaded && activeFindHit.turnIndex != null && readAround) {
      readAround(activeFindHit.turnIndex);
      return;
    }

    findNavCompletedRef.current = true;
    detachForNavigation();
    threadRef.current?.scrollToEntry(activeFindHit.entryId, {
      scrollTarget: (entry) => scrollToFindMatch(scrollRef.current, entry, highlightNeedles),
    });
  }, [
    activeFindHit,
    conversation?.turns,
    detachForNavigation,
    entries,
    findOpen,
    findScope,
    findStepNonce,
    hidden,
    highlightNeedles,
    safeFindIdx,
    readAround,
    scrollRef,
    threadRef,
    trimmedFindQuery,
  ]);

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!findOpen || !activeFindEntryId || hidden || !scroller || typeof ResizeObserver === "undefined") return;
    const selector = `[data-find-entry="${escapeFindAttr(activeFindEntryId)}"]`;
    let entry: HTMLElement | null = null;
    let range: Range | undefined;
    const visible = () => {
      const target = scroller.querySelector<HTMLElement>(selector);
      if (target !== entry || (range && !target?.contains(range.startContainer))) {
        entry = target;
        range = entry ? firstFindRange(entry, highlightNeedles) : undefined;
      }
      const match = range?.getBoundingClientRect();
      const { top, bottom } = findScrollArea(scroller);
      if (match && match.height > 0) return match.top >= top && match.bottom <= bottom;
      const row = target?.getBoundingClientRect();
      return Boolean(
        row && row.height > 0 && Math.min(row.bottom, bottom) - Math.max(row.top, top) >= Math.min(row.height, 24),
      );
    };
    let width = scroller.clientWidth;
    let height = scroller.clientHeight;
    let wasVisible = visible();
    let frame: number | undefined;
    const onScroll = () => {
      if (width === scroller.clientWidth && height === scroller.clientHeight) {
        wasVisible = visible();
      }
    };
    const observer = new ResizeObserver(() => {
      if (width === scroller.clientWidth && height === scroller.clientHeight) return;
      width = scroller.clientWidth;
      height = scroller.clientHeight;
      const keepVisible = wasVisible;
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = undefined;
        if (keepVisible && width > 0 && height > 0 && !visible()) {
          detachForNavigation();
          threadRef.current?.scrollToEntry(activeFindEntryId, {
            instant: true,
            scrollTarget: (entry) => scrollToFindMatch(scroller, entry, highlightNeedles),
          });
        }
        wasVisible = visible();
      });
    });
    observer.observe(scroller);
    scroller.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      observer.disconnect();
      scroller.removeEventListener("scroll", onScroll);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [activeFindEntryId, detachForNavigation, findOpen, hidden, highlightNeedles, scrollRef, threadRef]);

  useThreadHighlights(scrollRef, highlightNeedles, activeFindEntryId, hidden);

  return { findHits, activeFindEntryId, findMatchEntryIds, turnIndexById };
}
