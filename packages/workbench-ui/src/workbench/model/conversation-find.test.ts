import type { ConversationState } from "@ramulus/client";
import type { Item, ItemOf } from "@ramulus/core";
import { describe, expect, it, vi } from "vitest";
import { createLocalFindIndex, type FindHit } from "./conversation-find.ts";
import { buildEntries, type Entry, type ProcessStep, summarizeToolCalls } from "./entries.ts";

function message(id: string, text: string, streaming = false): ItemOf<"agent_message"> {
  return { kind: "agent_message", id, agentId: "a", turnId: "t", text, streaming, createdAt: 1, order: 1 };
}
function layout(items: Item[]): ConversationState {
  return { status: "ready", items, turns: [], error: null };
}
function running(items: Item[]): ConversationState {
  return {
    ...layout(items),
    turns: [{ id: "t", agentId: "a", index: 1, status: "running", startedAt: 1, endedAt: null, message: null }],
  };
}
it("matches the displayed goal note after a locale change on an unchanged layout", () => {
  const note: ItemOf<"note"> = { ...message("n", "paused"), kind: "note", goalEvent: "paused" };
  const rows: Entry[] = [{ k: "note", id: note.id, item: note }];
  const state = layout([note]);
  const turns = new Map([["t", 1]]);
  const find = (label: string) =>
    createLocalFindIndex("paused", "messages", () => label)(rows, state, turns)(state.items);
  expect(find("Goal paused")).toHaveLength(1);
  expect(find("目标已暂停")).toHaveLength(0);
});
function prose(item: ItemOf<"agent_message">): Entry {
  return { k: "prose", id: item.id, item, foot: null };
}
function processRow(steps: ProcessStep[], live = false): Entry {
  return {
    k: "process",
    id: "group",
    turnId: "t",
    steps,
    stats: summarizeToolCalls([]),
    reasoningCount: steps.length,
    active: live,
    live,
    seconds: null,
  };
}
const turns = new Map([["t", 1]]);

function values(hits: { length: number; at(i: number): FindHit | undefined; get(id: string): number | undefined }) {
  return Array.from({ length: hits.length }, (_, i) => {
    const hit = hits.at(i)!;
    expect(hits.get(hit.entryId)).toBe(i);
    return hit;
  });
}

describe("live conversation find", () => {
  it.each(["absent", "hit"])("keeps active turn matches when buildEntries appends a stream (%s)", (query) => {
    const state = running(Array.from({ length: 1000 }, (_, i) => ({ ...message(String(i), "hit"), order: i + 1 })));
    const readText = vi.fn(() => "hit");
    Object.defineProperty(state.items[0]!, "text", { get: readText });
    const build = createLocalFindIndex(query, "all");
    const first = buildEntries(state.turns, state.items);
    const before = build(first, state, turns)(state.items);
    expect(readText).toHaveBeenCalled();

    const stream = { ...message("stream", "", true), order: state.items.length + 1 };
    const next = { ...state, items: [...state.items, stream] };
    const entries = buildEntries(next.turns, next.items, {
      changeHint: { kind: "append", turnId: stream.turnId, itemId: stream.id, itemIndex: state.items.length },
    });
    readText.mockClear();
    const read = build(entries, next, turns);
    const after = read([...state.items, { ...stream, text: query }]);
    const count = query === "hit" ? state.items.length : 0;
    expect(readText).not.toHaveBeenCalled();
    expect(after).toHaveLength(count + 1);
    if (count) expect(after.at(0)).toBe(before.at(0));
    expect(after.get("stream")).toBe(count);
    expect(after.at(count)).toEqual({ entryId: "stream", turnIndex: 1 });
    expect(before.has("stream")).toBe(false);
  });

  it("bounds Find's step identity reads across single-step appends in a running turn", () => {
    let state = running([]);
    const build = createLocalFindIndex("hit", "reasoning");
    const count = 64;
    let reads = 0;
    let findReads = 0;
    for (let i = 0; i < count; i++) {
      const item: ItemOf<"reasoning"> = { ...message(String(i), "hit"), kind: "reasoning", order: i };
      const items = [...state.items, item];
      state = { ...state, items };
      const beforeBuild = reads;
      const rows = buildEntries(state.turns, items, {
        changeHint: { kind: "append", turnId: "t", itemId: item.id, itemIndex: i },
      });
      expect(reads - beforeBuild).toBeLessThanOrEqual(i);
      const group = rows[0];
      if (group?.k === "process") {
        for (const [index, step] of group.steps.entries()) {
          Object.defineProperty(group.steps, index, {
            get() {
              reads++;
              return step;
            },
          });
        }
      }
      // Count additional reads by Find on both the old and new arrays.
      const before = reads;
      const hits = build(rows, state, turns)(items);
      findReads += reads - before;
      expect(hits.get(item.id)).toBe(i);
      expect(hits.length).toBe(i + 1);
    }
    expect(findReads).toBeLessThanOrEqual(3 * count);
  });

  it("replaces the trailing live slot or settled hit without rescanning the group or mutating old readers", () => {
    const thought = (id: string, text: string, streaming = false): ItemOf<"reasoning"> => ({
      ...message(id, text, streaming),
      kind: "reasoning",
    });
    const state = running(Array.from({ length: 128 }, (_, i) => thought(String(i), "hit")));
    const build = createLocalFindIndex("hit", "all");
    const publish = (tail: Item) => {
      const items = [...state.items, tail];
      const rows = buildEntries(state.turns, items);
      return build(rows, { ...state, items }, turns)(items);
    };
    const live = publish(thought("current", "hit", true));
    const hit = live.at(127);
    const done = publish(thought("current", "no result"));
    expect(done.at(127)).toBe(hit);
    expect(done.has("current")).toBe(false);
    const corrected = publish(thought("current", "hit"));
    expect(corrected.at(127)).toBe(hit);
    expect(corrected.get("current")).toBe(128);
    const removed = publish(thought("current", "no result"));
    expect(removed.length).toBe(128);
    const restored = publish(thought("current", "hit", true));
    expect(restored.length).toBe(129);
    expect(restored.get("current")).toBe(128);
    expect(removed.has("current")).toBe(false);
    expect(corrected.get("current")).toBe(128);
    expect(live.get("current")).toBe(128);
    expect(done.length).toBe(128);
  });

  it("rejects an interior correction even with an append hint or a skipped layout", () => {
    const thought = (id: string): ItemOf<"reasoning"> => ({ ...message(id, "hit"), kind: "reasoning" });
    const first = thought("first");
    const middle = thought("middle");
    const last = thought("last");
    const state = running([first, middle, last]);
    const direct = createLocalFindIndex("hit", "all");
    const skipped = createLocalFindIndex("hit", "all");
    const rows = buildEntries(state.turns, state.items);
    const before = direct(rows, state, turns)(state.items);
    skipped(rows, state, turns)(state.items);
    const items = [first, { ...middle, text: "miss" }, last, thought("four")];
    const corrected = buildEntries(state.turns, items, {
      changeHint: { kind: "append", turnId: "t", itemId: "four", itemIndex: 3 },
    });
    const updated = direct(corrected, { ...state, items }, turns)(items);
    expect(values(updated).map((hit) => hit.entryId)).toEqual(["first", "last", "four"]);
    const next = [...items, thought("five")];
    const grown = buildEntries(state.turns, next);
    const caughtUp = skipped(grown, { ...state, items: next }, turns)(next);
    expect(values(caughtUp).map((hit) => hit.entryId)).toEqual(["first", "last", "four", "five"]);
    expect(before.get("middle")).toBe(1);
  });

  it("retains steps when a process grows and reindexes corrected or regrouped items", () => {
    const thought = (id: string, streaming = false): ItemOf<"reasoning"> => ({
      ...message(id, "hit", streaming),
      kind: "reasoning",
    });
    const first = thought("first");
    const second = thought("second");
    const live = thought("live", true);
    const last = thought("last");
    const state = running([first, second]);
    const build = createLocalFindIndex("hit", "all");
    const read = (items: Item[]) => build(buildEntries(state.turns, items), { ...state, items }, turns)(items);
    const before = read(state.items);
    const grown = read([first, second, live]);
    expect(grown.at(0)).toBe(before.at(0));
    expect(grown.at(1)).toBe(before.at(1));
    expect(grown.get("live")).toBe(2);
    const extended = read([first, second, live, last]);
    expect(values(extended).map((hit) => hit.entryId)).toEqual(["first", "second", "live", "last"]);
    const corrected = { ...second, text: "miss" };
    const updated = read([first, corrected, live, last]);
    expect(values(updated).map((hit) => hit.entryId)).toEqual(["first", "live", "last"]);
    expect(updated.has("second")).toBe(false);
    const split = read([first, message("between", "hit"), corrected, live]);
    expect(values(split).map((hit) => hit.entryId)).toEqual(["first", "between", "live"]);
    const merged = read([first, corrected, live, last]);
    expect(values(merged).map((hit) => hit.entryId)).toEqual(["first", "live", "last"]);
    expect(merged.has("between")).toBe(false);
    expect(values(grown).map((hit) => hit.entryId)).toEqual(["first", "second", "live"]);
  });

  it("indexes each subagent once and reuses its match when a batch grows or shrinks", () => {
    const readSummary = vi.fn(() => "Needle again");
    const items = Array.from(
      { length: 7 },
      (_, i): ItemOf<"subagent"> => ({
        kind: "subagent",
        id: `item-${i + 1}`,
        subagentId: `child-${i + 1}`,
        agentId: "a",
        turnId: "t",
        order: i,
        createdAt: 1,
        parentToolCallId: null,
        status: "completed",
        title: i === 5 ? "Needle" : "Task",
        role: i === 6 ? "needle reviewer" : null,
        summary: null,
      }),
    );
    Object.defineProperty(items[5]!, "summary", { get: readSummary });
    const build = createLocalFindIndex("needle", "messages");
    const batch = (rows: typeof items): Entry[] => [{ k: "subagent", id: rows[0]!.id, items: rows }];
    const read = (rows: typeof items) => build(batch(rows), layout(rows), turns)(rows);
    const first = read(items.slice(0, 6));
    expect(values(first)).toEqual([{ entryId: "item-6", turnIndex: 1 }]);
    expect(readSummary).toHaveBeenCalledOnce();
    readSummary.mockClear();
    const both = read(items);
    expect(values(both).map((hit) => hit.entryId)).toEqual(["item-6", "item-7"]);
    expect(readSummary).not.toHaveBeenCalled();
    expect(values(read(items.filter((item) => item.id !== "item-6")))).toEqual([{ entryId: "item-7", turnIndex: 1 }]);
    expect(first.has("item-7")).toBe(false);
    expect(both.get("item-7")).toBe(1);
    expect(createLocalFindIndex("needle", "reasoning")(batch(items), layout(items), turns)(items)).toHaveLength(0);
  });

  it.each(["absent", "hit"])("does not walk immutable entries or republish stable results (%s)", (query) => {
    const items = Array.from({ length: 1000 }, (_, i) => message(String(i), "hit"));
    items.push(message("stream", "hit", true));
    const entries = items.map(prose);
    const first = vi.fn(() => items[0]);
    Object.defineProperty(entries[0]!, "item", { get: first });
    const build = createLocalFindIndex(query, "all");
    const read = build(entries, layout(items), turns);
    const hits = read(items);
    first.mockClear();
    for (let i = 0; i < 60; ++i) {
      const next = items.slice();
      next[1000] = message("stream", `hit ${i}`, true);
      expect(read(next)).toBe(hits);
    }
    const tail = message("new", "hit");
    const appended = [...items, tail];
    const fresh = build([...entries, prose(tail)], layout(appended), turns, { entries, length: entries.length });
    expect(fresh(appended)).toHaveLength(query === "hit" ? 1002 : 0);
    expect(first).not.toHaveBeenCalled();
  });

  it("appends after an early live row without visiting 50k stable entries or rebuilding their positions", () => {
    const count = 50_000;
    const head = message("live", "", true);
    const items = [head, ...Array.from({ length: count }, (_, i) => message(String(i), "hit"))];
    const entries = items.map(prose);
    const build = createLocalFindIndex("hit", "all");
    const read = build(entries, layout(items), turns);
    const before = read(items);
    const tail = message("tail", "hit");
    const appended = [...items, tail];
    const next = [...entries, prose(tail)];
    const stable = before.at(count - 1)!;
    const unexpected = vi.fn(() => {
      throw new Error("walked immutable history");
    });
    Object.defineProperty(next[count - 1]!, "item", { get: unexpected });
    Object.defineProperty(stable, "entryId", { get: unexpected });
    Object.defineProperty(appended, count - 1, { get: unexpected });
    const current = build(next, layout(appended), turns, { entries, length: entries.length });
    const added = current(appended);
    expect(added.length).toBe(count + 1);
    expect(added.get("tail")).toBe(count);
    expect(added.at(count - 1)).toBe(stable);
    appended[0] = message("live", "hit", true);
    const shifted = current(appended);
    expect(shifted.get("live")).toBe(0);
    expect(shifted.at(1)?.entryId).toBe("0");
    expect(shifted.at(count)).toBe(stable);
    expect(shifted.get("49999")).toBe(count);
    expect(shifted.get("tail")).toBe(count + 1);
    expect(before.has("tail")).toBe(false);
    expect(before.at(count)).toBeUndefined();
    expect(added.has("live")).toBe(false);
    expect(added.get("49999")).toBe(count - 1);
    appended[0] = head;
    expect(current(appended).get("tail")).toBe(count);
    expect(shifted.at(0)?.entryId).toBe("live");
    expect(unexpected).not.toHaveBeenCalled();
  });

  it.each([255, 256, 257, 32769])("matches the end of %i code units on either side of the cache cutoff", (size) => {
    const text = `${"界".repeat(size - 3)}MiX`;
    const item = message("p", text);
    const reasoning = { ...message("r", text), kind: "reasoning" as const };
    const entries: Entry[] = [
      prose(item),
      { k: "think", id: reasoning.id, item: reasoning, seconds: null, preview: null },
    ];
    const items = [item, reasoning];
    for (const [scope, expected] of [
      ["all", ["p", "r"]],
      ["messages", ["p"]],
      ["reasoning", ["r"]],
    ] as const) {
      const build = createLocalFindIndex(" mix ", scope);
      expect(values(build(entries, layout(items), turns)(items)).map((x) => x.entryId)).toEqual(expected);
    }
  });

  it("reuses a dense prefix when an append rebuilds the newest turn and later promotes a corrected hit", () => {
    const build = createLocalFindIndex("hit", "all");
    const history = Array.from({ length: 50_000 }, (_, i) => message(String(i), "hit"));
    const old = message("old", "hit");
    const items = [...history, old];
    const first = items.map(prose);
    const before = build(first, layout(items), turns)(items);
    const stable = before.at(0)!;
    const access = vi.fn(() => "0");
    Object.defineProperty(stable, "entryId", { get: access });
    const fresh = message("fresh", "hit");
    const next = [...first.slice(0, -1), prose(fresh)];
    const updated = [...history, fresh];
    const replaced = build(next, layout(updated), turns, { entries: first, length: history.length })(updated);
    expect(replaced.at(history.length)?.entryId).toBe("fresh");
    expect(replaced.has("old")).toBe(false);
    expect(replaced.at(0)).toBe(stable);
    expect(access).not.toHaveBeenCalled();
    const more = message("more", "hit");
    const last = [...updated, more];
    const after = build([...next, prose(more)], layout(last), turns, { entries: next, length: next.length })(last);
    expect(after.get("fresh")).toBe(history.length);
    expect(after.get("more")).toBe(history.length + 1);
    expect(before.get("old")).toBe(history.length);
    expect(before.has("fresh")).toBe(false);
    expect(replaced.has("more")).toBe(false);
  });

  it("keeps all hits of a reused process row and discards the replaced suffix", () => {
    const items = ["one", "two"].map((id) => ({ ...message(id, "hit"), kind: "reasoning" as const }));
    const steps = items.map((item) => ({ k: "think" as const, id: item.id, item, seconds: null, preview: null }));
    const group = processRow(steps);
    const tail = message("tail", "hit");
    const first = [group, prose(tail)];
    const build = createLocalFindIndex("hit", "all");
    const before = build(first, layout([...items, tail]), turns)([...items, tail]);
    const next = message("next", "absent");
    const after = build([group, prose(next)], layout([...items, next]), turns, { entries: first, length: 1 });
    expect(values(after([...items, next])).map((hit) => hit.entryId)).toEqual(["one", "two"]);
    expect(values(before).map((hit) => hit.entryId)).toEqual(["one", "two", "tail"]);
  });

  it("handles batched additions, replacement, nested hits, deletion and changed page positions", () => {
    const a = message("a", "", true);
    const middle = message("middle", "needle");
    const b = { ...message("b", "", true), kind: "reasoning" as const };
    const step = { k: "think" as const, id: b.id, item: b, seconds: null, preview: null };
    const group = processRow([step], true);
    const index = createLocalFindIndex("needle", "all");
    const read = index([prose(a), prose(middle), group], layout([a, middle, b]), turns);
    const both = [{ ...a, text: "needle" }, middle, { ...b, text: "needle" }];
    expect(values(read(both)).map((h) => h.entryId)).toEqual(["a", "middle", "b"]);
    expect(values(read([a, middle, both[2]!])).map((h) => h.entryId)).toEqual(["middle", "b"]);
    expect(values(read([a, middle, b]))).toEqual([{ entryId: "middle", turnIndex: 1 }]);
    const page = [prose(middle)];
    expect(values(index(page, layout([middle]), turns)([middle]))).toEqual([{ entryId: "middle", turnIndex: 1 }]);
    expect(values(index(page, layout([middle]), new Map([["t", 5]]))([middle]))).toEqual([
      { entryId: "middle", turnIndex: 5 },
    ]);
    expect(values(index([], layout([]), turns)([]))).toEqual([]);
  });
});
