import type { CompanionTurn } from "@ramulus/core";
import { describe, expect, it, vi } from "vitest";
import {
  buildCompanionTurnThreadEntries,
  createTraceIndex,
  matchesRawTrace,
  matchesTraceQuery,
  normalizeCompanionTraceEntries,
  traceDisclosureKey,
} from "./companion-trace.ts";

const turn: CompanionTurn = {
  turnId: "t",
  companionId: "companion",
  priority: "P0",
  sourceKind: "chat",
  triggerId: null,
  triggerRunId: null,
  untrustedSource: false,
  grantCap: null,
  status: "running",
  publicDelivery: "published",
  silenceReason: null,
  executor: "codex",
  model: null,
  nativeSessionId: null,
  sessionResetReason: null,
  runtimeRevision: null,
  memoryRevision: null,
  inputPreview: "run",
  traceRelPath: null,
  toolCount: 0,
  error: null,
  queuedAt: 1,
  startedAt: 1,
  endedAt: null,
};

describe("paged Companion trace projection", () => {
  it.each([
    ["text.delta", "keyed", "replies"],
    ["reasoning.delta", "keyed", "thinking"],
    ["text.delta", undefined, "replies"],
    ["reasoning.delta", undefined, "thinking"],
  ] as const)(
    "keeps %s (%s) separate across missing sequences until replay or paging fills them",
    (type, key, filterKind) => {
      const chunk = (seq: number, text: string) => ({ seq, at: seq, kind: type, data: { type, key, text } });
      const first = chunk(0, "检查");
      const middle = chunk(1, "未");
      const last = chunk(2, "通过");
      const persisted = [first, middle, last].map(({ at, data }) => ({ ts: at, ...data }));
      const expected = normalizeCompanionTraceEntries(persisted, turn);
      for (const fromDisk of [false, true]) {
        const read = createTraceIndex();
        const pages = fromDisk ? [persisted.slice(0, 1)] : [];
        const split = read(pages, [last, first, last], turn);
        expect(split.rows.map((row) => row.key)).toEqual(["0", "2"]);
        expect(split.normalized.steps.map((s) => s.text)).toEqual(["检查", "通过"]);
        expect(split.normalized.steps.some((s) => matchesTraceQuery(s, "检查通过"))).toBe(false);
        const search = (result: typeof split, query: string) =>
          buildCompanionTurnThreadEntries({ turn, ...result.normalized, filterKind, query });
        expect(search(split, "检查通过")).toEqual([]);
        expect(search(split, "检查未通过")).toEqual([]);
        const filled = fromDisk
          ? read([...pages, persisted.slice(1, 2)], [last, first], turn)
          : read(pages, [last, first, middle, middle], turn);
        expect(filled.normalized).toEqual(expected);
        expect(search(filled, "检查未通过")).toHaveLength(1);
        expect(search(filled, "检查通过")).toEqual([]);
        expect(split.normalized.steps.map((s) => s.text)).toEqual(["检查", "通过"]);
        expect(read([persisted], [last], turn).normalized).toEqual(expected);
      }
    },
  );

  it("breaks every open stream at an interior gap, including when it opens after an append", () => {
    const read = createTraceIndex();
    const chunk = (seq: number, type: string, text: string) => ({
      seq,
      at: seq,
      kind: type,
      data: { type, key: "k", text },
    });
    const start = [chunk(0, "text.delta", "a"), chunk(1, "reasoning.delta", "b")];
    const end = [chunk(3, "reasoning.delta", "c"), chunk(4, "text.delta", "d"), chunk(5, "text.delta", "e")];
    read([], start);
    const split = read([], [...start, ...end]);
    expect(split.normalized.steps.map((s) => s.text)).toEqual(["a", "b", "c", "de"]);
    const joined = read([], [...start, { seq: 2, at: 2, kind: "usage" }, ...end]);
    expect(joined.normalized.steps.map((s) => s.text)).toEqual(["ade", "bc"]);
    expect(read([], [...start, ...end]).normalized).toEqual(split.normalized);
  });

  it("patches an early tool without inspecting unrelated steps or raw call IDs during thread projection", () => {
    const read = createTraceIndex();
    const rawId = vi.fn((id: string) => id);
    const pages = Array.from({ length: 20 }, (_, page) =>
      Array.from({ length: 20 }, (_, row) => ({
        type: "tool.started",
        title: "read file",
        ts: 1,
        get callId() {
          return rawId(`${page}-${row}`);
        },
      })),
    );
    const before = read(pages, [], turn);
    const initial = buildCompanionTurnThreadEntries({ turn, ...before.normalized });
    const group = initial.find((entry) => entry.k === "process");
    const stable = before.normalized.steps[200]!;
    const kind = vi.fn(() => "tool");
    Object.defineProperty(stable, "kind", { get: kind, configurable: true });
    rawId.mockClear();
    const done = {
      seq: 400,
      at: 9,
      kind: "tool.done",
      data: { type: "tool.done", callId: "0-1", output: "error", status: "failed" },
    };
    const after = read(pages, [done], turn);
    const next = buildCompanionTurnThreadEntries({ turn, ...after.normalized });
    const updated = next.find((entry) => entry.k === "process");
    expect(kind).not.toHaveBeenCalled();
    expect(rawId.mock.calls.flat().every((id) => id === "0-1")).toBe(true);
    expect(updated?.steps[200]?.item).toBe(group?.steps[200]?.item);
    expect(group?.steps[1]?.item).toMatchObject({ status: "running" });
    expect(updated?.steps[1]?.item).toMatchObject({ callId: "0-1", status: "failed", output: "error" });
    expect(after.normalized.counts).toEqual({ all: 400, tools: 400, errors: 1, replies: 0, thinking: 0 });
    const corrected = { ...done, seq: 401, data: { ...done.data, status: "completed", output: "ok" } };
    const final = read(pages, [done, corrected], turn);
    const projected = buildCompanionTurnThreadEntries({ turn, ...final.normalized });
    const full = normalizeCompanionTraceEntries(
      final.rows.map((row) => row.entry),
      turn,
    );
    expect(final.normalized).toEqual(full);
    expect(projected).toEqual(buildCompanionTurnThreadEntries({ turn, ...full }));
    expect(after.normalized.counts.errors).toBe(1);
  });

  it("carries a historical completion into a fresh overlay while newer events remain live", () => {
    const read = createTraceIndex();
    const history = [{ type: "tool.started", callId: "a", title: "run", ts: 1 }];
    const before = read([history], [], turn);
    const project = (result: typeof before) =>
      buildCompanionTurnThreadEntries({ turn, ...result.normalized }).find((e) => e.k === "tool")?.item;
    expect(project(before)?.status).toBe("running");
    const page = [{ type: "tool.done", callId: "a", output: "done", ts: 2 }];
    const last = { seq: 2, at: 3, kind: "event", summary: "later" };
    const after = read([history, page], [last], turn);
    expect(project(after)).toMatchObject({ status: "completed", output: "done" });
    expect(project(before)?.status).toBe("running");
  });

  it("recounts only changed placeholder and coalesced rows and retires the former streaming tail", () => {
    const read = createTraceIndex();
    const pages = [[{ type: "text.delta", key: "p", text: " " }]];
    const first = read(pages, [], turn);
    expect(first.normalized.steps).toHaveLength(0);
    const text = { seq: 1, at: 2, kind: "text.delta", data: { type: "text.delta", key: "p", text: "hello" } };
    const before = read(pages, [text], turn);
    const initial = buildCompanionTurnThreadEntries({ turn, ...before.normalized });
    expect(initial.find((e) => e.k === "prose")?.item.streaming).toBe(true);
    const next = { seq: 2, at: 3, kind: "reasoning.delta", data: { type: "reasoning.delta", text: "thinking" } };
    const after = read(pages, [text, next], turn);
    const projected = buildCompanionTurnThreadEntries({ turn, ...after.normalized });
    expect(projected.find((e) => e.k === "prose")?.item.streaming).toBe(false);
    expect(after.normalized.counts).toMatchObject({ all: 2, thinking: 1, replies: 1 });
    expect(first.normalized.counts.all).toBe(0);
  });

  it("adds live events after 20 pages without reparsing any historical row, including a cross-page tool", () => {
    const read = createTraceIndex();
    const access = vi.fn(() => "skill.loaded");
    const pages = Array.from({ length: 20 }, (_, p) =>
      Array.from(
        { length: 200 },
        (_, n): Record<string, unknown> => ({
          get type() {
            return access();
          },
          skill: `sample-${p}-${n}`,
        }),
      ),
    );
    pages[0]![199] = { type: "tool.started", callId: "c", title: "run", ts: 10 };
    pages[1]![0] = { type: "tool.done", callId: "c", output: "finished", ts: 22 };
    pages[19]![199] = { type: "tool.started", callId: "open", title: "pending", ts: 23 };
    for (let n = 1; n <= 19; n++) read(pages.slice(0, n), []);
    const before = read(pages, []);
    expect(before.normalized.steps[199]).toMatchObject({ status: "completed", durationMs: 12 });
    const q = "sample-19-198";
    expect(before.rows.filter((row) => matchesRawTrace(row, q)).map((row) => row.key)).toEqual(["3998"]);
    access.mockClear();
    const done = {
      seq: 4000,
      at: 33,
      kind: "tool.done",
      data: { type: "tool.done", callId: "open", status: "failed" },
    };
    const after = read(pages, [{ ...done, seq: 3999 }, done, done]);
    expect(after.rows).toHaveLength(4001);
    expect(after.normalized.steps.at(-1)).toMatchObject({ status: "failed", durationMs: 10 });
    expect(before.normalized.steps.at(-1)?.status).toBe("running");
    expect(after.normalized.steps[199]).toBe(before.normalized.steps[199]);
    expect(after.rows.filter((row) => matchesRawTrace(row, q))).toHaveLength(1);
    expect(access).not.toHaveBeenCalled();
    expect(after.normalized).toEqual(normalizeCompanionTraceEntries(after.rows.map((row) => row.entry)));
  });

  it("reuses 20 pages across window shifts and restores edits from earlier live renders", () => {
    const read = createTraceIndex();
    const type = vi.fn(() => "skill.loaded");
    const pages = Array.from({ length: 20 }, () =>
      Array.from(
        { length: 200 },
        (): Record<string, unknown> => ({
          get type() {
            return type();
          },
          skill: "stable",
        }),
      ),
    );
    pages[19]![199] = { type: "text.delta", key: "k", text: "检查" };
    const delta = (seq: number, text: string) => ({
      seq,
      at: seq,
      kind: "text.delta",
      data: { type: "text.delta", key: "k", text },
    });
    const middle = delta(4000, "未");
    const last = delta(4001, "通过");
    const tail = { seq: 4002, at: 4002, kind: "usage" };
    const first = read(pages, [middle], turn);
    const project = (snapshot: typeof first) => buildCompanionTurnThreadEntries({ turn, ...snapshot.normalized });
    const stable = project(first).find((e) => e.k === "note")!.item;
    const kind = vi.fn(() => "event");
    Object.defineProperty(first.normalized.steps[0]!, "kind", { get: kind, configurable: true });
    type.mockClear();
    const full = read(pages, [middle, last], turn);
    expect(project(full).find((e) => e.k === "prose")?.item.text).toBe("检查未通过");
    // A further render does not edit the prefix. Evicting the earlier
    // delta must still restore the original prefix in the thread.
    const extended = read(pages, [middle, last, tail], turn);
    project(extended);
    const split = read(pages, [last, tail], turn);
    const entries = project(split);
    expect(entries.find((e) => e.k === "note")?.item).toBe(stable);
    expect(entries.filter((e) => e.k === "prose").map((e) => e.item.text)).toEqual(["检查", "通过"]);
    expect(split.rows[4000]).toBe(full.rows[4001]);
    const filled = read([...pages, [{ ts: middle.at, ...middle.data }]], [last, tail], turn);
    expect(project(filled).find((e) => e.k === "prose")?.item.text).toBe("检查未通过");
    expect(filled.rows[4001]).toBe(full.rows[4001]);
    expect(kind).not.toHaveBeenCalled();
    expect(type).not.toHaveBeenCalled();
    expect(filled.normalized).toEqual(extended.normalized);
  });

  it("replaces the live suffix when pages catch up and invalidates changed history", () => {
    const read = createTraceIndex();
    const start = [{ type: "text.delta", text: "one" }];
    const done = { seq: 1, at: 2, kind: "text.done", data: { type: "text.done", text: "one two" } };
    const next = { seq: 2, at: 3, kind: "event", summary: "next" };
    const a = read([start], [next, done]);
    const b = read([start, [{ ts: 2, ...done.data }]], [done, next]);
    expect(a.normalized).toEqual(b.normalized);
    expect(a.rows.map(traceDisclosureKey)).toEqual(b.rows.map(traceDisclosureKey));
    const replacement = read([start, [{ ts: 4, ...done.data }]], []);
    expect(replacement.rows.map(traceDisclosureKey)[1]).not.toEqual(b.rows.map(traceDisclosureKey)[1]);
    expect(b.rows.map((r) => r.key)).toEqual(["0", "1", "2"]);
    const fresh = read([[{ type: "text.done", text: "corrected" }]], []);
    expect(fresh.normalized.steps.map((s) => s.text)).toEqual(["corrected"]);
  });
});
