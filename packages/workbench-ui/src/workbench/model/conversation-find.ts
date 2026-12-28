import type { ConversationState } from "@ramulus/client";
import type { ConversationSearchScope, Item, ItemOf } from "@ramulus/core";
import { type Entry, formatToolInput, sharedProcessSteps } from "./entries.ts";

export interface FindHit {
  entryId: string;
  turnIndex: number | null;
}

function matchesNeedle(text: string, lowNeedle: string): boolean {
  return text.length > 0 && text.toLowerCase().includes(lowNeedle);
}

// Cache match bits for immutable items during one active query. Never retain tool
// output copies or turn positions: a new window can move a match without editing it.
function createLocalMatcher(query: string) {
  const q = query.trim().toLowerCase();
  const matches = new WeakMap<object, boolean>();
  function test(item: object, value: string | (() => string)) {
    // Most rows are short prose. A new query would insert every one of them
    // into a fresh WeakMap before seeing a second lookup. The prefix index
    // already skips them on append. Cache only long or assembled text.
    if (typeof value === "string" && value.length <= 256) return matchesNeedle(value, q);
    const previous = matches.get(item);
    if (previous !== undefined) return previous;
    const hit = matchesNeedle(typeof value === "string" ? value : value(), q);
    matches.set(item, hit);
    return hit;
  }
  return { q, test };
}

function createCollector(
  matcher: ReturnType<typeof createLocalMatcher>,
  scope: ConversationSearchScope,
  turnIndexById: ReadonlyMap<string, number>,
  noteText: (item: ItemOf<"note">) => string,
) {
  const { q, test } = matcher;
  const allowMsg = scope === "all" || scope === "messages";
  const allowTools = scope === "all" || scope === "tools";
  const allowErr = scope === "all" || scope === "errors";
  const allowThink = scope === "all" || scope === "reasoning";

  const matchToolItem = (it: ItemOf<"tool_call">, out: FindHit[]) => {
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

  return (e: Entry, out: FindHit[] = [], skip = 0) => {
    if (!q) return out;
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
        if (allowMsg && test(e.item, e.item.text)) {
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
        if (allowThink && test(e.item, e.item.text)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "tool": {
        matchToolItem(e.item, out);
        break;
      }
      case "fail": {
        if (allowErr && matchesNeedle(`${e.item.code}\n${e.item.message}`, q)) {
          out.push({ entryId: e.id, turnIndex: turnIndexById.get(e.item.turnId) ?? null });
        }
        break;
      }
      case "note": {
        if (allowMsg && matchesNeedle(noteText(e.item), q)) {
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
        for (const it of skip ? e.items.slice(skip) : e.items) {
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
        if (!allowMsg) break;
        // Batching is a presentation detail. Keep the same item coordinates as Host search.
        for (const it of skip ? e.items.slice(skip) : e.items) {
          if (test(it, () => `${it.title}\n${it.role ?? ""}\n${it.summary ?? ""}`)) {
            out.push({ entryId: it.id, turnIndex: turnIndexById.get(it.turnId) ?? null });
          }
        }
        break;
      }
      // Process steps are indexed individually by the layout loop below.
      case "process":
      case "forkMarker":
      case "turnEnd":
      case "unknownTurn":
      case "live":
        break;
    }
    return out;
  };
}

type StreamEntry = Extract<Entry, { k: "prose" | "tool" | "think" }>;
interface LiveSlot {
  row: number;
  item: Item;
  position: number;
  // Number of non-streaming hits before this item, including earlier steps.
  offset: number;
  hit: FindHit | undefined;
}

function streamingEntry(item: Item): StreamEntry | null {
  switch (item.kind) {
    case "agent_message":
      return { k: "prose", id: item.id, item, foot: null };
    case "tool_call":
      return { k: "tool", id: item.id, item, live: item.status === "running" };
    case "reasoning":
      return { k: "think", id: item.id, item, seconds: null, preview: null };
    default:
      return null;
  }
}

interface HitList {
  hits: FindHit[];
  positions: Map<string, number>;
}

function hitList(hits: FindHit[] = []): HitList {
  const positions = new Map<string, number>();
  for (const [i, hit] of hits.entries()) positions.set(hit.entryId, i);
  return { hits, positions };
}

interface LayoutHits {
  history: HitList;
  kept: number;
  tail: HitList;
}

type EntryPrefix = { entries: readonly Entry[]; length: number };

// buildEntries rewraps the running turn, including steps whose timers changed.
// Start after the proven visible prefix and compare only inputs to search.
function findPrefix(previous: readonly Entry[] | undefined, entries: readonly Entry[], prefix?: EntryPrefix) {
  if (!previous) return { row: 0, skip: 0 };
  if (previous === entries) return { row: entries.length, skip: 0 };
  let row = prefix?.entries === previous ? Math.min(prefix.length, previous.length, entries.length) : 0;
  for (; row < previous.length && row < entries.length; ++row) {
    const a = previous[row];
    const b = entries[row];
    if (!a || !b) break;
    if (a === b) continue;
    if (a.k !== b.k || a.id !== b.id) break;
    if ("item" in a && "item" in b && a.item === b.item) continue;
    if (a.k === "process" && b.k === "process" && a.turnId === b.turnId) {
      const skip = sharedProcessSteps(b.steps, a.steps);
      if (!skip) break;
      if (skip < a.steps.length) return { row, skip, replaced: a.steps[skip]?.id };
      if (skip < b.steps.length) return { row, skip };
    } else if ("items" in a && "items" in b) {
      if (a.items.length > b.items.length || !a.items.every((item, i) => item === b.items[i])) break;
      if (a.items.length < b.items.length) return { row, skip: a.items.length };
    } else break;
  }
  return { row, skip: 0 };
}

// The entry builder may rebuild the entire newest turn on every append.
// Promote only the part proven stable on the *next* layout. The first large
// result can become history by reference, even if its last turn was rebuilt.
function retainHits(previous: LayoutHits | undefined, kept: number): HitList {
  if (!previous || !kept) return hitList();
  if (!previous.kept) return previous.tail;
  if (kept <= previous.kept) return previous.history;
  let history = previous.history;
  for (let i = previous.kept; i < kept; ++i) {
    const hit = previous.tail.hits[i - previous.kept];
    if (!hit) break;
    const old = history.hits[i];
    if (old && old.entryId === hit.entryId && old.turnIndex === hit.turnIndex) continue;
    // Fork only if a correction actually replaced an already published hit.
    if (old) history = hitList(history.hits.slice(0, i));
    history.positions.set(hit.entryId, i);
    history.hits.push(hit);
  }
  return history;
}

// Readers capture both lengths, so old React snapshots cannot see an
// append. Live hits are ordered inserts, even for a stream near the start.
function findSnapshot({ history, kept, tail }: LayoutHits, count: number, slots: readonly LiveSlot[]) {
  const live: { index: number; hit: FindHit }[] = [];
  const livePositions = new Map<string, number>();
  for (const slot of slots) {
    if (!slot.hit) continue;
    const index = slot.offset + live.length;
    live.push({ index, hit: slot.hit });
    livePositions.set(slot.hit.entryId, index);
  }
  const length = count + live.length;
  const settledIndex = (id: string) => {
    const recent = tail.positions.get(id);
    if (recent !== undefined && kept + recent < count) return kept + recent;
    const position = history.positions.get(id);
    return position !== undefined && position < kept ? position : undefined;
  };
  return {
    length,
    size: length,
    has: (id: string) => livePositions.has(id) || settledIndex(id) !== undefined,
    get(id: string) {
      let index = settledIndex(id);
      if (index === undefined) return livePositions.get(id);
      for (const insert of live) {
        if (insert.index > index) break;
        index++;
      }
      return index;
    },
    at(index: number) {
      if (index < 0 || index >= length) return undefined;
      let offset = index;
      for (const insert of live) {
        if (insert.index > index) break;
        if (insert.index === index) return insert.hit;
        offset--;
      }
      return offset < kept ? history.hits[offset] : tail.hits[offset - kept];
    },
  };
}

/** One current query per pane. A layout owns the output order and the SDK
 * positions of its live rows. Compare all live references, even when React
 * skipped an intermediate notification or the SDK batched several deltas. */
export function createLocalFindIndex(
  query: string,
  scope: ConversationSearchScope,
  noteText: (item: ItemOf<"note">) => string = (item) => item.text,
) {
  const matcher = createLocalMatcher(query);
  // Only the next layout builder needs row boundaries. Published readers
  // never consult this table, so extending it does not copy the old prefix.
  const ends: number[] = [];
  let previous:
    | (LayoutHits & {
        entries: readonly Entry[];
        turns: ReadonlyMap<string, number>;
        slots: LiveSlot[];
      })
    | undefined;
  return (
    entries: readonly Entry[],
    layout: ConversationState | undefined,
    turns: ReadonlyMap<string, number>,
    prefix?: EntryPrefix,
  ) => {
    const {
      row: reuse,
      skip,
      replaced,
    } = findPrefix(previous?.turns === turns ? previous.entries : undefined, entries, prefix);
    // A process can grow or settle its last step. A settled step contributes
    // at most one hit. A streaming step instead owns a live slot below.
    const retained = skip ? reuse + 1 : reuse;
    let kept = ends[retained - 1] ?? 0;
    if (previous && replaced && kept) {
      const last =
        kept <= previous.kept ? previous.history.hits[kept - 1] : previous.tail.hits[kept - previous.kept - 1];
      if (last?.entryId === replaced) kept--;
    }
    ends.length = reuse;
    const history = retainHits(previous, kept);
    const hits: FindHit[] = [];
    const items = layout?.items ?? [];
    const slots: LiveSlot[] = [];
    const locate = new Map<string, LiveSlot>();
    if (previous && retained) {
      for (const prior of previous.slots) {
        if (prior.row >= retained) break;
        if (prior.row === reuse && prior.item.id === replaced) continue;
        const slot = { ...prior };
        if (items[slot.position]?.id !== slot.item.id) {
          slot.position = -1;
          locate.set(slot.item.id, slot);
        }
        slots.push(slot);
      }
    }
    const collect = createCollector(matcher, scope, turns, noteText);
    const add = (entry: Entry, row: number) => {
      if (
        (entry.k === "tool" && entry.item.status === "running") ||
        ((entry.k === "prose" || entry.k === "think") && entry.item.streaming)
      ) {
        const slot = { row, item: entry.item, position: -1, offset: kept + hits.length, hit: collect(entry)[0] };
        slots.push(slot);
        locate.set(slot.item.id, slot);
      } else collect(entry, hits, row === reuse ? skip : 0);
    };
    for (let i = reuse; i < entries.length; ++i) {
      const entry = entries[i];
      if (entry?.k === "process") {
        for (const step of i === reuse && skip ? entry.steps.slice(skip) : entry.steps)
          add(step.k === "tool" ? { ...step, live: step.item.status === "running" } : step, i);
      } else if (entry) add(entry, i);
      ends.push(kept + hits.length);
    }
    // A single backwards pass stops at the earliest new live item.
    for (let i = items.length - 1; i >= 0 && locate.size; --i) {
      const item = items[i];
      if (!item) continue;
      const slot = locate.get(item.id);
      if (slot) {
        slot.position = i;
        locate.delete(item.id);
      }
    }
    const count = kept + hits.length;
    const result = { history, kept, tail: hitList(hits) };
    previous = { ...result, entries, turns, slots };
    let snapshot = findSnapshot(result, count, slots);
    return (current: readonly Item[]) => {
      let changed = false;
      for (const slot of slots) {
        const item = current[slot.position];
        if (!item || item === slot.item || item.id !== slot.item.id || item.kind !== slot.item.kind) continue;
        const entry = streamingEntry(item);
        if (!entry) continue;
        const hit = collect(entry)[0];
        slot.item = item;
        if (Boolean(slot.hit) === Boolean(hit)) continue;
        slot.hit = hit;
        changed = true;
      }
      if (changed) snapshot = findSnapshot(result, count, slots);
      return snapshot;
    };
  };
}
