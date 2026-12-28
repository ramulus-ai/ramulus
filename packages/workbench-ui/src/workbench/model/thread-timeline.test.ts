import type { Item, ItemOf, Turn } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import { createLocalFindIndex } from "./conversation-find.ts";
import { buildEntries, buildEntrySections, collapseCompletedWork, type Entry, entryKey } from "./entries.ts";
import { createThreadTimeline, createVisibleEntryIndex } from "./thread-timeline.ts";

const turns: Turn[] = [
  { id: "old", agentId: "a", index: 1, status: "completed", startedAt: 1, endedAt: 4, message: null },
  { id: "t", agentId: "a", index: 2, status: "running", startedAt: 6, endedAt: null, message: null },
];
function msg(i: number, turnId = "old"): ItemOf<"agent_message"> {
  return {
    kind: "agent_message",
    id: `m${i}`,
    turnId,
    agentId: "a",
    order: i,
    text: "hit",
    createdAt: 2,
    streaming: false,
  };
}
const questions: ItemOf<"question">[] = [];
describe("visible thread history", () => {
  it("derives the prefix for search and row IDs without walking 50,000 history positions", () => {
    const size = 50_000;
    const initial: Item[] = Array.from({ length: size }, (_, i) => msg(i));
    const prepare = createThreadTimeline(),
      visible = createVisibleEntryIndex();
    const order = new Map([
      ["old", 1],
      ["t", 2],
    ]);
    const find = createLocalFindIndex("hit", "messages");
    const layout = (items: Item[]) => ({ status: "ready" as const, turns, items, error: null });
    const first = prepare(buildEntrySections(turns, initial), questions, "t").project(true, {});
    const before = visible(first);
    const hits = find(before.entries, layout(initial), order, before.entryPrefix)(initial);
    expect(hits.length).toBe(size);
    const items = [...initial, msg(size, "t")];
    const second = prepare(buildEntrySections(turns, items), questions, "t").project(true, {});
    expect(second.history).toBe(first.history);
    const reads: number[] = [];
    for (const entries of [before.entries, second.entries]) {
      for (let i = 0; i < size; i += 100) {
        const value = entries[i]!;
        Object.defineProperty(entries, i, {
          get: () => {
            reads.push(i);
            return value;
          },
        });
      }
    }
    const next = visible(second);
    expect(next.entryPrefix?.entries).toBe(before.entries);
    expect(next.entryPrefix?.length).toBe(size);
    const updated = find(next.entries, layout(items), order, next.entryPrefix)(items);
    expect(updated.get("m50000")).toBe(size);
    expect(updated.at(2)).toBe(hits.at(2));
    expect(reads).toEqual([]);
    expect(next.entryIds).toEqual(next.entries.map(entryKey));
  });

  it("invalidates projected history for corrections, busy tasks, preference changes and docked questions", () => {
    const call: ItemOf<"tool_call"> = {
      ...msg(1),
      kind: "tool_call",
      callId: "c",
      toolKind: "read",
      title: "Read",
      input: null,
      output: "done",
      status: "completed",
      exitCode: 0,
      locations: [],
      diffs: [],
    };
    const q: ItemOf<"question"> = {
      ...msg(3, "t"),
      kind: "question",
      requestId: "r",
      questions: [],
      status: "pending",
      answers: null,
    };
    const items = [call, msg(2), q];
    const prepare = createThreadTimeline(),
      visible = createVisibleEntryIndex();
    const verify = (input: Item[], collapse: boolean, busy: boolean, dock: boolean) => {
      const activity = busy ? { busyItems: new Map([[call.id, 1]]) } : {};
      const p = prepare(buildEntrySections(turns, input), dock ? [q] : questions, "t");
      const next = visible(p.project(collapse, activity));
      const raw = buildEntries([...turns], input.slice()).filter((e) => !dock || e.k !== "question");
      const expected = collapse ? collapseCompletedWork(raw, activity) : raw;
      expect(next.entries).toEqual(expected);
      expect(next.entryIds).toEqual(expected.map(entryKey));
      if (next.entryPrefix) {
        const { entries, length } = next.entryPrefix;
        expect(entries.slice(0, length).every((e: Entry, i) => e === next.entries[i])).toBe(true);
      }
      return next;
    };
    expect(verify(items, true, false, false).entries[0]?.id).toBe("work:old");
    expect(verify(items, true, true, false).entryPrefix).toBeUndefined();
    verify(items, false, false, true);
    verify(items, true, false, true);
    verify([call, { ...msg(2), text: "new" }, q], true, false, false);
  });
});
