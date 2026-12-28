import type { Agent, HistorySearchHit, HistorySessionSummary } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { createHistoryRevision, createHistoryRows } from "./history-rows.ts";

it("tracks history revisions without reading cold titles or reacting to usage and body updates", () => {
  const title = vi.fn(() => "Unchanged");
  const first = {
    id: "a",
    get title() {
      return title();
    },
  } as Agent;
  const last = { id: "b", title: "Original", archived: true, updatedAt: 1 } as Agent;
  const tree = { agents: [first, last], projects: [], workspaces: [], seq: 1 };
  const revision = createHistoryRevision();
  const original = revision(tree);
  const telemetry = {
    ...last,
    unread: true,
    usage: { inputTokens: 42, outputTokens: 1, contextWindow: null, updatedAt: 2 },
  };
  const update = { ...tree, seq: 2, agents: [first, telemetry] };
  expect(revision(update)).toBe(original);
  expect(title).not.toHaveBeenCalled();
  const renamed = { ...last, title: "Renamed" };
  const next = revision({ ...tree, agents: [first, renamed] });
  expect(next).not.toBe(original);
  expect(revision({ ...tree, agents: [first, { ...renamed }] })).toBe(next);
  const reordered = revision({ ...tree, agents: [first, { ...renamed, updatedAt: 2 }] });
  expect(reordered).not.toBe(next);
  expect(revision({ ...tree, agents: [first, { ...renamed, updatedAt: 2, id: "c" }] })).not.toBe(reordered);
  expect(title).not.toHaveBeenCalled();
});

it("indexes only new history pages and protects older snapshots and other queries", () => {
  const append = createHistoryRows();
  const key = vi.fn((i: number) => `k${i}`);
  const session = (id: number) =>
    ({
      get key() {
        return key(id);
      },
      title: `Title ${id}`,
    }) as HistorySessionSummary;
  const page = (n: number) => Array.from({ length: 40 }, (_, i) => session(n * 40 + i));
  const initial = append({ items: page(0) });
  const first = initial.at(0);
  key.mockClear();
  let rows = initial;
  for (let i = 1; i < 25; ++i) rows = append({ items: [session(i * 40 - 1), ...page(i)] });
  expect(key).toHaveBeenCalledTimes(24 * 41);
  expect(rows.length).toBe(1000);
  expect(initial.length).toBe(40);
  expect(initial.get("k999")).toBeUndefined();
  expect(initial.at(40)).toBeUndefined();
  expect(initial.keys.indexOf("k999")).toBe(-1);
  expect(rows.keys.indexOf("k999")).toBe(999);
  expect(rows.at(0)).toBe(first);
  expect(rows.get("k999")?.session.title).toBe("Title 999");
  const filtered = createHistoryRows()({ items: [session(3)] });
  expect(filtered.get("k999")).toBeUndefined();
  expect(filtered.at(0)?.session.title).toBe("Title 3");
});

it("retains first-hit ordering and counts each search match only once", () => {
  const append = createHistoryRows();
  const hit = (id: string, matchCount: number) => ({ session: { key: id }, matchCount }) as HistorySearchHit;
  const first = append({ hits: [hit("a", 0), hit("b", 4)] });
  const second = append({ hits: [hit("b", 5), hit("c", 8)] });
  expect(first.totalMatches).toBe(5);
  expect(second.totalMatches).toBe(13);
  expect(second.at(1)).toBe(first.at(1));
  expect(second.get("c")?.hit?.matchCount).toBe(8);
});
