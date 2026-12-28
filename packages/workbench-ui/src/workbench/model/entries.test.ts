import { applyDelta, applyEvent, conversationItemEdits, conversationLayout, type HostState } from "@ramulus/client";
import type { Agent, Assignment, Item, ItemOf, Turn } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import {
  activePlanOf,
  activityOf,
  buildEntries,
  buildTurnEntries,
  collapseCompletedWork,
  createCompletedWorkProjection,
  diffCounts,
  isHiddenSystemNote,
  parseCompactionNote,
  pendingQuestions,
  planProgress,
  sameEntry,
  shouldShowTurnStatus,
} from "./entries.ts";

const turn = (
  id: string,
  index: number,
  status: Turn["status"],
  message: string | null = null,
  interruptionKind?: Turn["interruptionKind"],
): Turn => ({
  id,
  agentId: "a",
  index,
  status,
  startedAt: 1000,
  endedAt: status === "running" ? null : 9000,
  message,
  ...(interruptionKind !== undefined ? { interruptionKind } : {}),
});
let order = 0;
const base = (turnId: string, at = 1000) => ({ id: `i${++order}`, agentId: "a", turnId, order, createdAt: at });
const user = (t: string): Item => ({ ...base(t), kind: "user_message", text: "hi", mentions: [] });
const prose = (t: string, streaming = false, at = 5000): Item => ({
  ...base(t, at),
  kind: "agent_message",
  text: "done",
  streaming,
});
const think = (t: string, at = 1000): Item => ({ ...base(t, at), kind: "reasoning", text: "…", streaming: false });
const tool = (
  t: string,
  status: "running" | "completed" | "failed" = "completed",
  toolKind: ItemOf<"tool_call">["toolKind"] = "read",
): Item => ({
  ...base(t, 2000),
  kind: "tool_call",
  callId: `c${order}`,
  toolKind,
  title: "x",
  input: null,
  output: "line1\nline2\n",
  status,
  exitCode: status === "failed" ? 1 : 0,
  locations: [],
  diffs: [],
});
const approval = (t: string, status: ItemOf<"permission_request">["status"]): Item => ({
  ...base(t),
  kind: "permission_request",
  requestId: `r${order}`,
  toolCallId: null,
  title: "rm -rf build",
  detail: null,
  options: [{ id: "ok", label: "允许一次", kind: "allow_once" }],
  status,
  decision: status === "answered" ? "ok" : null,
  decidedAt: null,
});
const question = (t: string): ItemOf<"question"> => ({
  ...base(t),
  kind: "question",
  requestId: `q${order}`,
  questions: [{ id: "q", header: null, prompt: "Which?", options: [], multiSelect: false, allowOther: true }],
  status: "pending",
  answers: null,
});

describe("running process projection", () => {
  it("uses the recorded end while a running turn is being reconciled", () => {
    const turns = [{ ...turn("r", 1, "running"), endedAt: 12_000 }];
    const old = [think("r"), tool("r")];
    buildEntries(turns, old);
    const updated = [...old, think("r", 5_000)];
    const actual = buildEntries(turns, updated);
    expect(actual).toEqual(buildTurnEntries(turns[0]!, updated, true));
    expect(actual[0]).toMatchObject({ k: "process", steps: [{}, {}, { seconds: 7 }] });
  });

  it("only revisits the new reasoning boundary while the group grows and preserves published snapshots", () => {
    const turns = [turn("r", 1, "running")];
    const items: Item[] = [];
    let reads = 0;
    const publish = () =>
      buildEntries(turns, items.slice(), { changeHint: { kind: "append", itemIndex: items.length - 1 } });
    const first = () => {
      items.push(user("r"), think("r"));
      return publish();
    };
    const before = first();
    for (let i = 0; i < 256; i++) {
      const item: ItemOf<"reasoning"> = {
        ...base("r", 2000 + i * 2000),
        kind: "reasoning",
        streaming: false,
        get text() {
          reads++;
          return "more";
        },
      };
      items.push(item);
      publish();
    }
    expect(reads).toBeLessThan(270);
    const previous = publish();
    const group = previous[1];
    if (group?.k !== "process") throw new Error("missing group");
    const last = group.steps.at(-1);
    expect(last).toMatchObject({ seconds: null });
    const active = tool("r", "running", "execute");
    items.push({ ...active, createdAt: 520000 });
    const next = publish();
    expect(next).toEqual(buildTurnEntries(turns[0]!, items, true));
    expect(previous[1]).toBe(group);
    expect(group.steps).toHaveLength(257);
    expect(last).toMatchObject({ seconds: null });
    expect(before.map((row) => row.k)).toEqual(["user", "think", "live"]);
  });

  it("matches full projection across duration changes, diffs, optimistic keys, parallel tools and control rows", () => {
    const turns = [turn("r", 2, "running")];
    const override = new Map([["r", 800]]);
    const commands = new Map([["r", "cmd"]]);
    const items = [user("r"), tool("r"), prose("r"), think("r"), think("r", 2100)];
    const compare = () => {
      const rows = buildEntries(turns, items.slice(), {
        turnStartOverrides: override,
        reconciledTurnCommands: commands,
      });
      expect(rows).toEqual(buildTurnEntries(turns[0]!, items, true, override, "cmd"));
      return rows;
    };
    compare();
    const item = tool("r", "running", "write");
    if (item.kind !== "tool_call") throw new Error("missing tool");
    const live = { ...item, createdAt: 5400 };
    items.push(live);
    const previous = compare();
    items[items.length - 1] = { ...live, status: "completed", diffs: [{ path: "a", oldText: null, newText: "a\nb" }] };
    compare();
    expect(previous.at(-1)).toMatchObject({ stats: { stepCount: 2, diffStats: { add: 0, del: 0 } } });
    items[items.length - 1] = { ...live, status: "failed", exitCode: 1, toolKind: "edit" };
    compare();
    items[items.length - 1] = { ...live, createdAt: 6900 };
    compare();
    items.push(tool("r", "running"));
    compare();
    items.push(think("r"), question("r"), think("r"), tool("r", "running"));
    compare();
    items.push(tool("r"));
    override.set("r", 300);
    compare();
  });

  it("applies an older correction when the last notification only reports the new tail", () => {
    for (const status of ["running", "completed"] as const) {
      const turns = [turn("history", 1, "completed"), turn("r", 2, status)];
      const old = prose("history");
      const items = [old, think("r"), think("r")];
      buildEntries(turns, items);
      const corrected = { ...old, id: "earlier-fix" };
      const updated = [corrected, ...items.slice(1), think("r")];
      const added = buildEntries(turns, updated, { changeHint: { kind: "append", itemIndex: 3 } });
      expect(added[0]?.id).toBe(corrected.id);
      expect(added).toEqual(buildEntries([...turns], updated));
      const twice = [old, ...updated.slice(1, -1), tool("r")];
      const result = buildEntries(turns, twice, { changeHint: { kind: "replace", itemIndex: 3 } });
      expect(result).toEqual(buildEntries([...turns], twice));
    }
  });
});

describe("final work summaries", () => {
  const done = turn("a", 1, "completed");
  const prompt = user("a");
  const progress = prose("a");
  const call = tool("a");
  const reply = prose("a");
  const trace = [prompt, think("a"), tool("a"), progress, call, reply];

  it("does not revisit 50k history rows for unrelated agent updates and reopens busy work", () => {
    const raw = buildEntries([done], trace);
    const history = Array.from({ length: 50_000 }, (_, i) => ({ ...raw[0]!, id: `old-${i}` }));
    let reads = 0;
    const timeline = new Proxy(history.concat(raw), {
      get(target, property, receiver) {
        if (typeof property === "string" && /^\d+$/.test(property)) reads++;
        return Reflect.get(target, property, receiver);
      },
    });
    const project = createCompletedWorkProjection(timeline);
    const folded = project({});
    expect(folded.at(-2)?.id).toBe("work:a");
    reads = 0;
    for (let i = 0; i < 30; i++) expect(project({ agents: [], assignments: [] })).toBe(folded);
    expect(reads).toBe(0);
    expect(project({ busyItems: new Map([[call.id, 1]]) }).at(-2)?.id).not.toBe("work:a");
    expect(project({}).at(-2)?.id).toBe("work:a");
    expect(project({ busyTurnId: "a" }).at(-2)?.id).not.toBe("work:a");
  });

  it.each(["user", "follow_up", "schedule", "orchestration", "auto_resume"] as const)(
    "folds a completed %s turn once and preserves split final messages",
    (origin) => {
      const turns = [{ ...done, origin }];
      const items = [...trace, prose("a")];
      const raw = buildEntries(turns, items);
      const folded = collapseCompletedWork(raw);
      expect(raw.map((e) => e.k)).toEqual(["user", "process", "prose", "tool", "prose", "prose"]);
      expect(folded.map((e) => e.k)).toEqual(["user", "process", "prose", "prose"]);
      expect(folded[1]).toMatchObject({ id: "work:a", seconds: 8, stats: { stepCount: 2 }, reasoningCount: 1 });
      const group = folded[1];
      expect(group?.k === "process" && group.steps.map((s) => s.id)).toEqual(items.slice(1, -2).map((i) => i.id));
      expect(folded[2]).toBe(raw[4]);
      expect(folded[3]).toMatchObject({ foot: { status: "completed" } });
      expect(collapseCompletedWork(buildEntries(turns, items))[1]).toBe(group);
    },
  );

  it.each(["running", "interrupted", "failed", "unknown"] as const)("keeps %s work visible", (status) => {
    const entries = buildEntries([turn("a", 1, status)], trace);
    expect(collapseCompletedWork(entries)).toEqual(entries);
  });

  it("waits for late tool, child, question and approval updates even after the turn completes", () => {
    const child: ItemOf<"subagent"> = {
      ...base("a"),
      kind: "subagent",
      subagentId: "child",
      title: "Review",
      background: true,
      parentToolCallId: null,
      status: "running",
      summary: null,
    };
    const turns = [done];
    for (const pending of [child, question("a"), approval("a", "pending"), tool("a", "running"), prose("a", true)]) {
      const entries = buildEntries(turns, [prompt, pending, progress, call, reply]);
      expect(collapseCompletedWork(entries)).toEqual(entries);
    }
    const settled = buildEntries(turns, [prompt, { ...child, status: "completed" }, progress, call, reply]);
    expect(collapseCompletedWork(settled).map((e) => e.k)).toEqual(["user", "subagent", "process", "prose"]);
  });

  it("keeps incomplete answers visible and reverses a fold when a late execution step arrives", () => {
    const turns = [done];
    for (const items of [
      trace.slice(0, -1),
      [...trace, prose("a", true)],
      [...trace, tool("a")],
      [prompt, think("a"), reply],
    ]) {
      const raw = buildEntries(turns, items);
      expect(collapseCompletedWork(raw)).toEqual(raw);
    }
    const more = [...trace, tool("a"), prose("a")];
    expect(collapseCompletedWork(buildEntries(turns, more))[1]).toMatchObject({
      id: "work:a",
      stats: { stepCount: 3 },
    });
  });

  it("rechecks native children and delayed parent wakes without rebuilding the conversation", () => {
    const child: ItemOf<"subagent"> = {
      ...base("a"),
      kind: "subagent",
      subagentId: "native",
      title: "Audit",
      background: true,
      childAgentId: "child",
      parentToolCallId: null,
      status: "running",
      summary: null,
    };
    const delegation: ItemOf<"delegation"> = {
      ...base("a"),
      kind: "delegation",
      assignmentId: "task",
      coordinationId: "batch",
      targetAgentId: null,
      targetWorkspaceId: "w",
      targetHostId: "remote",
      scope: "cross-host",
      title: "Check",
      profile: null,
      executor: "claude",
      status: "queued",
    };
    const raw = buildEntries([done], [prompt, child, delegation, progress, call, reply]);
    const agents = [{ id: "child", state: "idle" } as Agent];
    const task = { id: "task", status: "completed" } as Assignment;
    const follow: ItemOf<"follow_up"> = {
      ...base("a"),
      kind: "follow_up",
      text: "Review",
      mentions: [],
      position: 1,
      revision: 1,
      status: "pending",
      afterTurnId: "a",
      admittedTurnId: null,
      delegationUpdates: [{ assignmentId: "task", status: "completed", reportId: null }],
    };
    expect(collapseCompletedWork(raw, { agents })).toEqual(raw);
    expect(collapseCompletedWork(raw, { assignments: [task] })).toEqual(raw);
    expect(collapseCompletedWork(raw, { agents, assignments: [{ ...task, parentWake: "pending" }] })).toEqual(raw);
    expect(collapseCompletedWork(raw, { agents, assignments: [task], followUps: [follow] })).toEqual(raw);
    const finished = collapseCompletedWork(raw, { agents, assignments: [task] });
    const project = createCompletedWorkProjection(raw);
    const settled = project({ agents, assignments: [task] });
    expect(settled).toEqual(finished);
    expect(project({ agents: [...agents], assignments: [{ ...task }] })).toBe(settled);
    expect(project({ agents, assignments: [task], followUps: [follow] })).toEqual(raw);
    expect(project({ agents, assignments: [task] })).toEqual(finished);
    expect(project({ agents, assignments: [{ ...task, parentWake: "pending" }] })).toEqual(raw);
    expect(project({ agents: [{ ...agents[0]!, state: "waiting" }], assignments: [task] })).toEqual(raw);
    expect(finished.map((e) => e.k)).toEqual(["user", "subagent", "delegation", "process", "prose"]);
    expect(collapseCompletedWork(raw, { agents: [{ ...agents[0]!, state: "waiting" }], assignments: [task] })).toEqual(
      raw,
    );
  });

  it("tracks a native job in its own turn through reconnect and a new turn", () => {
    const next = turn("b", 2, "completed");
    const entries = buildEntries([done, next], [...trace, user("b"), tool("b"), prose("b")]);
    const busy = new Map([[call.id, 1]]);
    expect(collapseCompletedWork(entries, { busyItems: busy }).map((e) => e.id)).toContain("work:b");
    expect(collapseCompletedWork(entries, { busyItems: busy }).map((e) => e.id)).not.toContain("work:a");
    expect(collapseCompletedWork(entries, { busyTurnId: "b" }).map((e) => e.id)).not.toContain("work:b");
    expect(collapseCompletedWork(entries).map((e) => e.id)).toEqual(expect.arrayContaining(["work:a", "work:b"]));
  });

  it("never moves a steer, checkpoint or earlier answer into the summary", () => {
    const first = prose("a");
    const steer = user("a");
    const notice: Item = { ...base("a"), kind: "note", text: "Context compacted" };
    const raw = buildEntries([done], [prompt, first, steer, notice, progress, call, reply]);
    expect(collapseCompletedWork(raw).map((e) => e.id)).toEqual([
      prompt.id,
      first.id,
      steer.id,
      notice.id,
      "work:a",
      reply.id,
    ]);
  });
});

describe("item → entry mapping", () => {
  it("keeps Live details scoped to the instruction that produced each group and reply", () => {
    const live: ItemOf<"user_message"> = {
      ...base("t"),
      kind: "user_message",
      text: "Show me",
      mentions: [],
      computerLiveInput: true,
    };
    const entries = buildEntries(
      [turn("t", 1, "completed")],
      [live, think("t"), tool("t"), user("t"), tool("t"), tool("t"), prose("t")],
    );
    const groups = entries.filter((e) => e.k === "process");
    expect(groups.map((e) => e.computerLive)).toEqual([true, undefined]);
    const answer = entries.at(-1);
    if (answer?.k !== "prose" || !answer.foot || !groups[0]) throw new Error("Missing group or answer");
    expect(answer.foot.computerLive).toBeUndefined();
    expect(sameEntry(answer, { ...answer, foot: { ...answer.foot, computerLive: true } })).toBe(false);
    expect(sameEntry(groups[0], { ...groups[0], computerLive: false })).toBe(false);
    const activity: ItemOf<"computer_activity"> = {
      ...base("t"),
      kind: "computer_activity",
      sessionId: "cs-live",
      targetLabel: "Window",
      appName: null,
      actionCount: 1,
      lastAction: "Click",
      status: "agent_acting",
    };
    const fromLive = buildEntries([turn("t", 1, "completed")], [live, activity, prose("t")]);
    const card = fromLive.find((e) => e.k === "computerActivity");
    if (!card) throw new Error("Missing computer activity");
    expect(card.computerLive).toBe(true);
    expect(sameEntry(card, { ...card, computerLive: false })).toBe(false);
    expect(fromLive.at(-1)).toMatchObject({ k: "prose", foot: { computerLive: true } });
  });

  it("preserves completed-turn entry references when only the latest reply changes", () => {
    const turns = [turn("t1", 1, "completed"), turn("t2", 2, "completed"), turn("t3", 3, "completed")];
    const items = turns.flatMap((entry) => [user(entry.id), prose(entry.id)]);
    const before = buildEntries(turns, items);
    const changed = items.slice();
    changed[changed.length - 1] = { ...changed[changed.length - 1], text: "updated" } as Item;
    const after = buildEntries(turns, changed);
    expect(after).toHaveLength(before.length);
    const completedPrefixLength = before.length - 2;
    expect(after.slice(0, completedPrefixLength)).toEqual(before.slice(0, completedPrefixLength));
    expect(after.slice(0, completedPrefixLength).every((entry, index) => entry === before[index])).toBe(true);
    expect(after.at(-1)).not.toBe(before.at(-1));
  });

  it.each([1000, 50_000])("skips %i history positions after a streamed tool starts a parallel tool", (size) => {
    const turns = [turn("old", 1, "completed"), turn("r", 2, "running")];
    const running = tool("r", "running");
    // Hidden rows keep this probe focused on the indexing work, independent of rendering.
    const history = Array.from({ length: size }, () => approval("old", "answered"));
    const items = [...history, think("r"), running];
    const initial: HostState = {
      connection: "live",
      connectionError: null,
      seq: 0,
      host: null,
      executors: [],
      projects: [],
      workspaces: [],
      agents: [],
      library: [],
      schedules: [],
      runs: [],
      companionDefaults: null,
      companions: [],
      primaryCompanionId: null,
      conversations: { a: { status: "ready", turns, items, error: null } },
      changesByWorkspace: {},
    };
    buildEntries(turns, items);
    let state = initial;
    for (const [i, delta] of ["X", "Y"].entries()) {
      state = applyDelta(state, {
        type: "item.delta",
        agentId: "a",
        itemId: running.id,
        field: "output",
        offset: "line1\nline2\n".length + i,
        delta,
      });
    }
    expect(conversationLayout(state.conversations.a!).items).toBe(items);
    const next = applyEvent(state, { seq: 1, type: "item.upserted", item: tool("r", "running") });
    const updated = next.conversations.a!.items;
    expect(updated.at(-2)).toMatchObject({ output: "line1\nline2\nXY" });
    expect(conversationItemEdits(updated, items)).toEqual([items.length - 1, items.length]);
    const expected = buildEntries([...turns], updated.slice());
    let historyReads = 0;
    for (let i = 0; i < size; i += 10) {
      const value = updated[i];
      Object.defineProperty(updated, i, {
        get: () => {
          historyReads++;
          return value;
        },
      });
    }
    const actual = buildEntries(turns, updated);
    expect(historyReads).toBe(0);
    expect(actual).toEqual(expected);
  });

  it("uses change hints for append and correction while preserving pagination and replay behavior", () => {
    const turns = [turn("t1", 1, "completed"), turn("t2", 2, "completed")];
    const initial = [user("t1"), prose("t1"), user("t2"), prose("t2")];
    const before = buildEntries(turns, initial);

    const appendedItem = prose("t2", false, 6000);
    const appendedItems = [...initial, appendedItem];
    const appended = buildEntries(turns, appendedItems, {
      changeHint: { kind: "append", turnId: "t2", itemId: appendedItem.id, itemIndex: 4 },
    });
    expect(appended).toHaveLength(before.length + 1);
    expect(appended.slice(0, 2).every((entry, index) => entry === before[index])).toBe(true);

    const correctedItems = appendedItems.slice();
    correctedItems[1] = { ...correctedItems[1]!, text: "corrected" } as Item;
    const corrected = buildEntries(turns, correctedItems, {
      changeHint: { kind: "replace", turnId: "t1", itemId: correctedItems[1]!.id, itemIndex: 1 },
    });
    expect(corrected[1]).not.toBe(appended[1]);
    expect(corrected[2]).toBe(appended[2]);
    expect(corrected).toHaveLength(appended.length);

    const removedItems = correctedItems.slice(0, -1);
    const removed = buildEntries(turns, removedItems, {
      changeHint: { kind: "remove", turnId: "t2", itemId: appendedItem.id, itemIndex: 4 },
    });
    expect(removed).toHaveLength(corrected.length - 1);

    const replayItems = removedItems.map((item) => ({ ...item }));
    const replay = buildEntries(turns, replayItems, { changeHint: { kind: "replay" } });
    expect(replay.map((entry) => entry.k)).toEqual(removed.map((entry) => entry.k));

    const olderTurn = turn("t0", 0, "completed");
    const prepended = buildEntries([olderTurn, ...turns], [user("t0"), prose("t0"), ...removedItems], {
      changeHint: { kind: "prepend", turnId: "t0", itemIndex: 0 },
    });
    expect(prepended).toHaveLength(removed.length + 2);
    expect(prepended[2]).toBe(removed[0]);
  });

  it("reuses immutable history while accepting older corrections, prepends and removals during a live turn", () => {
    const turns = [turn("new", 2, "running"), turn("old", 1, "completed")];
    const prompt = user("old");
    const reply = prose("old");
    const live = prose("new", true);
    const before = buildEntries(turns, [prompt, reply, live]);
    const after = buildEntries(turns, [prompt, reply, live, tool("new")]);
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    for (const items of [
      [user("old"), prompt, reply, live],
      [prompt, prose("old"), live],
      [reply, live],
      [live, reply, live],
    ]) {
      expect(buildEntries(turns, items)).toEqual(buildEntries([...turns], items));
    }
  });
  it("folds a completed turn's process before its answer and puts the foot on the answer", () => {
    const items = [
      user("t1"),
      think("t1"),
      tool("t1", "completed", "read"),
      tool("t1", "completed", "execute"),
      prose("t1"),
    ];
    const e = buildEntries([turn("t1", 1, "completed")], items);
    expect(e.map((x) => x.k)).toEqual(["user", "process", "prose"]);
    const proc = e[1];
    expect(proc?.k === "process" && proc.active).toBe(false);
    expect(proc?.k === "process" && proc.steps).toHaveLength(3);
    expect(proc?.k === "process" && proc.stats.stepCount).toBe(2);
    expect(proc?.k === "process" && proc.reasoningCount).toBe(1);
    expect(proc?.k === "process" && proc.stats.counts).toEqual([
      { kind: "read", n: 1 },
      { kind: "execute", n: 1 },
    ]);
    const p = e[2];
    expect(p?.k === "prose" && p.foot).toEqual({ latest: true, status: "completed", message: null });
  });

  it("identifies only compaction notices and retains multiline summaries and exact token boundaries", () => {
    const summary = "## Goal\nKeep the reader’s position.\n\n- Check scrolling: done";
    expect(parseCompactionNote(`Context compacted (from 256037 tokens): ${summary}`)).toEqual({
      before: "256037",
      after: null,
      summary,
    });
    expect(parseCompactionNote("Context compacted (to 3200 tokens)")).toEqual({
      before: null,
      after: "3200",
      summary: "",
    });
    expect(parseCompactionNote("Context compacted (70000 → 0 tokens)")).toEqual({
      before: "70000",
      after: "0",
      summary: "",
    });
    expect(parseCompactionNote("上下文已压缩（48.2k → 1.2k tokens）：摘要")).toEqual({
      before: "48.2k",
      after: "1.2k",
      summary: "摘要",
    });
    expect(parseCompactionNote("上下文已压缩：重点")).toEqual({ before: null, after: null, summary: "重点" });
    expect(parseCompactionNote("Context compacted")).toEqual({ before: null, after: null, summary: "" });
    expect(parseCompactionNote("Context compacted unexpectedly")).toBeNull();
    expect(parseCompactionNote("Note: Context compacted")).toBeNull();
  });

  it("keeps compaction visible between work segments on a completed turn and folds each multi-step segment independently", () => {
    const note: Item = { ...base("t1", 3000), kind: "note", text: "Context compacted: summary" };
    const entries = buildEntries(
      [turn("t1", 1, "completed")],
      [user("t1"), think("t1", 1000), tool("t1"), note, tool("t1"), prose("t1", false, 8000)],
    );
    expect(entries.map((e) => e.k)).toEqual(["user", "process", "note", "tool", "prose"]);
    expect(entries[1]?.k === "process" && entries[1].steps).toHaveLength(2);
    expect(entries[1]?.k === "process" && entries[1].seconds).toBe(2);
    expect(entries[2]?.k === "note" && entries[2].compaction?.summary).toBe("summary");
  });

  it("reuses tool steps while updating reasoning duration and live status on group growth", () => {
    const turns = [turn("t", 1, "running")];
    const items = [tool("t"), think("t", 3000)];
    const before = buildEntries(turns, items)[0];
    const next = { ...tool("t", "running"), createdAt: 7000 };
    const after = buildEntries(turns, [...items, next])[0];
    if (before?.k !== "process" || after?.k !== "process") throw new Error("Missing process");
    expect(after.steps[0]).toBe(before.steps[0]);
    expect(before.steps[1]).toMatchObject({ k: "think", seconds: null });
    expect(after.steps[1]).toMatchObject({ k: "think", seconds: 4 });
    expect(before.live).toBe(false);
    expect(after.live).toBe(true);
    expect(after.reasoningCount).toBe(1);
    expect(after.stats.stepCount).toBe(2);
  });

  it("groups contiguous reasoning/tool steps into a unified process during a live turn and marks live activity overlap", () => {
    const items = [user("t1"), tool("t1"), tool("t1", "running", "execute"), prose("t1", true)];
    const e = buildEntries([turn("t1", 1, "running")], items);
    expect(e.map((x) => x.k)).toEqual(["user", "process", "prose", "live"]);
    const proc = e[1];
    expect(proc?.k === "process" && proc.steps.length).toBe(2);
    expect(proc?.k === "process" && proc.active).toBe(true);
    expect(proc?.k === "process" && proc.live).toBe(true);
    const live = e[3];
    expect(live?.k === "live" && live.activity.kind).toBe("replying");
    expect(live?.k === "live" && Boolean(live.detailVisibleAbove)).toBe(false);

    // A grouped tool is visible only if the reader opens its group.
    const activeToolEntries = buildEntries(
      [turn("t2", 2, "running")],
      [user("t2"), think("t2"), tool("t2", "running", "execute")],
    );
    expect(activeToolEntries.map((x) => x.k)).toEqual(["user", "process", "live"]);
    const activeLive = activeToolEntries[2];
    expect(activeLive?.k === "live" && activeLive.detailProcessId).toBe(activeToolEntries[1]?.id);
    expect(activeLive?.k === "live" && activeLive.detailVisibleAbove).toBeUndefined();
    const standalone = buildEntries([turn("t3", 3, "running")], [tool("t3", "running")]).at(-1);
    expect(standalone?.k === "live" && standalone.detailVisibleAbove).toBe(true);
  });

  it("returns to working after a reply stops streaming and gives active work and prompts priority", () => {
    const reply = prose("t1");
    const completedTool = tool("t1");
    const queued: Item = {
      ...base("t1"),
      kind: "follow_up",
      text: "Check another file",
      mentions: [],
      position: 0,
      revision: 0,
      status: "pending",
      afterTurnId: "t1",
      admittedTurnId: null,
    };
    expect(activityOf([completedTool, prose("t1", true), queued]).kind).toBe("replying");
    expect(activityOf([completedTool, reply, queued]).kind).toBe("working");
    expect(activityOf([tool("t1", "running"), reply]).kind).toBe("tool");
    expect(activityOf([reply, tool("t1", "running")]).kind).toBe("tool");
    expect(activityOf([reply, question("t1")]).kind).toBe("question");
    expect(activityOf([reply, think("t1")]).kind).toBe("working");
  });

  it("folds a completed turn with a failed tool into a flat process without aggregating failure counts", () => {
    const e = buildEntries([turn("t1", 1, "completed")], [user("t1"), think("t1"), tool("t1", "failed"), prose("t1")]);
    expect(e.map((x) => x.k)).toEqual(["user", "process", "prose"]);
    const proc = e[1];
    expect(proc?.k === "process" && proc.stats.stepCount).toBe(1);
    expect(proc?.k === "process" && "failedCount" in proc.stats).toBe(false);
    expect(proc?.k === "process" && proc.steps.map((s) => s.k)).toEqual(["think", "tool"]);
  });

  it("keeps a single pure-reasoning or single tool step flat without wrapping", () => {
    const singleThink = buildEntries([turn("t1", 1, "completed")], [user("t1"), think("t1"), prose("t1")]);
    expect(singleThink.map((x) => x.k)).toEqual(["user", "think", "prose"]);

    const singleTool = buildEntries([turn("t2", 2, "completed")], [user("t2"), tool("t2"), prose("t2")]);
    expect(singleTool.map((x) => x.k)).toEqual(["user", "tool", "prose"]);

    const pureTwoProse = buildEntries(
      [turn("t3", 3, "completed")],
      [user("t3"), prose("t3", false, 2000), prose("t3", false, 5000)],
    );
    expect(pureTwoProse.map((x) => x.k)).toEqual(["user", "prose", "prose"]);
  });

  it("keeps intermediate commentary prose visible on the main timeline and folds adjacent multi-step process runs separately", () => {
    const items = [
      user("t1"),
      tool("t1", "completed", "execute"),
      prose("t1", false, 3000),
      tool("t1", "completed", "read"),
      tool("t1", "completed", "edit"),
      think("t1", 4000),
      prose("t1", false, 8000),
    ];
    const e = buildEntries([turn("t1", 1, "completed")], items);
    expect(e.map((x) => x.k)).toEqual(["user", "tool", "prose", "process", "prose"]);
    const proc = e[3];
    expect(proc?.k === "process" && proc.steps.map((s) => s.k)).toEqual(["tool", "tool", "think"]);
    expect(proc?.k === "process" && proc.seconds).toBe(6);
  });

  it("computes Think duration against the next agent boundary without charging mid-turn human steer pauses", () => {
    const steer: Item = {
      ...base("t1", 120_000),
      kind: "user_message",
      text: "Also check tests",
      mentions: [],
    };
    const items = [user("t1"), think("t1", 1000), steer, prose("t1", false, 125_000)];
    const e = buildEntries([turn("t1", 1, "completed")], items);
    const thinkEntry = e.find((x) => x.k === "think");
    expect(thinkEntry?.k === "think" && thinkEntry.seconds).toBeNull();
  });

  it("folds trailing multi-step process on failed/interrupted turns and places turnEnd after trailing work", () => {
    const tFail = turn("t-fail", 1, "failed", "Command exited with 1");
    const items = [
      user("t-fail"),
      prose("t-fail", false, 2000),
      tool("t-fail", "completed", "read"),
      tool("t-fail", "failed", "execute"),
    ];
    const e = buildEntries([tFail], items);
    expect(e.map((x) => x.k)).toEqual(["user", "prose", "process", "turnEnd"]);
    const midProse = e[1];
    expect(midProse?.k === "prose" && midProse.foot).toBeNull();
    expect(e[2]?.k === "process" && e[2].active).toBe(false);
  });

  it("projects an optimistic user bubble and immediate sending live row with preserved start timestamp", () => {
    const optimisticSend = { commandId: "cmd-1", agentId: "a", text: "hello", mentions: [], startedAt: 5000 };
    const e = buildEntries([], [], { optimisticSend });
    expect(e.map((x) => x.k)).toEqual(["user", "live"]);
    expect(e[0]?.k === "user" && e[0].optimistic).toBe(true);
    expect(e[1]?.k === "live" && e[1].activity.kind).toBe("sending");
    expect(e[1]?.k === "live" && e[1].startedAt).toBe(5000);
    expect(buildEntries([], [], { optimisticSend, showOptimisticLive: false })).toEqual([e[0]]);
  });

  it("uses optimistic turn start override when earlier than Host turn.startedAt", () => {
    const overrides = new Map([["t1", 200]]);
    const e = buildEntries([turn("t1", 1, "running")], [user("t1")], { turnStartOverrides: overrides });
    const live = e[e.length - 1];
    expect(live?.k === "live" && live.startedAt).toBe(200);
  });

  it("marks waiting on a pending approval or question and lists questions for the dock", () => {
    const items = [user("t1"), approval("t1", "pending"), question("t1")];
    const e = buildEntries([turn("t1", 1, "running")], items);
    expect(e.some((x) => x.k === "approval")).toBe(true);
    const live = e[e.length - 1];
    expect(live?.k === "live" && live.activity.kind).toBe("question");
    expect(pendingQuestions(items)).toHaveLength(1);
  });

  it("keeps message and non-blocking questions in the dock without hiding live activity or blocking requests", () => {
    const message = { ...question("t1"), mode: "message" as const };
    const rpc = { ...question("t1"), mode: "non_blocking" as const };
    const blocking = question("t1");
    expect(activityOf([message, rpc, prose("t1", true)]).kind).toBe("replying");
    expect(activityOf([approval("t1", "pending"), message, rpc]).kind).toBe("approval");
    expect(pendingQuestions([message, rpc, blocking])).toEqual([blocking, rpc, message]);
    const selected = { ...question("t2"), mode: "message" as const };
    expect(pendingQuestions([message, rpc, selected, blocking], selected.id)).toEqual([
      blocking,
      rpc,
      selected,
      message,
    ]);
  });

  it("omits resolved permission requests from thread entries and folds without splitting process runs", () => {
    const running = buildEntries(
      [turn("t1", 1, "running")],
      [
        user("t1"),
        tool("t1", "completed", "read"),
        approval("t1", "answered"),
        approval("t1", "cancelled"),
        approval("t1", "expired"),
        tool("t1", "running", "execute"),
      ],
    );
    expect(running.map((x) => x.k)).toEqual(["user", "process", "live"]);
    const proc = running[1];
    expect(proc?.k === "process" && proc.steps).toHaveLength(2);

    const completed = buildEntries([turn("t2", 2, "completed")], [user("t2"), approval("t2", "answered"), prose("t2")]);
    expect(completed.map((x) => x.k)).toEqual(["user", "prose"]);

    const singleToolCompleted = buildEntries(
      [turn("t3", 3, "completed")],
      [user("t3"), tool("t3", "completed", "execute"), approval("t3", "answered"), prose("t3")],
    );
    expect(singleToolCompleted.map((x) => x.k)).toEqual(["user", "tool", "prose"]);
  });

  it("renders unknown turns and abnormal/failed turn ends while omitting manual stop notices", () => {
    const e = buildEntries(
      [
        turn("t1", 1, "unknown", "Host 重启"),
        turn("t2", 2, "interrupted", "Stopped", "user_stop"),
        turn("t3", 3, "interrupted", null),
        turn("t4", 4, "interrupted", "Host restarted; turn cancelled cleanly", "host_restart"),
        turn("t5", 5, "failed", "Provider error"),
      ],
      [
        user("t1"),
        user("t2"),
        tool("t2"),
        { ...base("t2"), kind: "note", text: "Stop requested" },
        user("t3"),
        tool("t3"),
        user("t4"),
        tool("t4"),
        user("t5"),
        { ...base("t5"), kind: "note", text: "Context compacted" },
      ],
    );
    expect(e.map((x) => x.k)).toEqual([
      "user",
      "unknownTurn",
      "user",
      "tool",
      "user",
      "tool",
      "user",
      "tool",
      "turnEnd",
      "user",
      "note",
      "turnEnd",
    ]);
    expect(isHiddenSystemNote({ text: "Stop requested" })).toBe(true);
    expect(isHiddenSystemNote({ text: "Context compacted" })).toBe(false);
    expect(shouldShowTurnStatus(turn("a", 1, "interrupted", "Stopped", "user_stop"))).toBe(false);
    expect(shouldShowTurnStatus(turn("b", 2, "interrupted", "Stopped before archiving", "archive"))).toBe(false);
    expect(shouldShowTurnStatus(turn("c", 3, "interrupted", null))).toBe(false);
    expect(shouldShowTurnStatus(turn("d", 4, "interrupted", "Host restarted", "host_restart"))).toBe(true);
    expect(shouldShowTurnStatus(turn("e", 5, "interrupted", "Host restarted", "host_crash"))).toBe(true);
    expect(shouldShowTurnStatus(turn("f", 6, "interrupted", "Connection lost", "transport_lost"))).toBe(true);
    expect(shouldShowTurnStatus(turn("g", 7, "interrupted", "Timed out", "timeout"))).toBe(true);
    expect(shouldShowTurnStatus(turn("h", 8, "interrupted", "Confirmed interrupted from native session records"))).toBe(
      true,
    );
    expect(shouldShowTurnStatus(turn("i", 9, "failed", "Boom"))).toBe(true);
    expect(shouldShowTurnStatus(turn("j", 10, "completed", null))).toBe(false);
  });

  it("only the last turn's answer is latest", () => {
    const e = buildEntries(
      [turn("t1", 1, "completed"), turn("t2", 2, "completed")],
      [user("t1"), prose("t1"), user("t2"), prose("t2")],
    );
    const feet = e.flatMap((x) => (x.k === "prose" && x.foot ? [x.foot.latest] : []));
    expect(feet).toEqual([false, true]);
  });

  it("counts diff lines", () => {
    expect(diffCounts({ path: "a", oldText: "a\nb\nc", newText: "a\nB\nc\nd" })).toEqual({ add: 2, del: 1 });
    expect(diffCounts({ path: "a", oldText: null, newText: "x\ny" })).toEqual({ add: 2, del: 0 });
  });

  it("suppresses duplicate turnEnd and prose TurnStatus when a failed turn already has an error card", () => {
    const errItem: Item = {
      ...base("t-err"),
      kind: "error",
      code: "billing_required",
      message: "Insufficient balance",
      retryable: false,
      recoveryAction: "billing",
    };
    const withoutProse = buildEntries([turn("t-err", 1, "failed", "Insufficient balance")], [user("t-err"), errItem]);
    expect(withoutProse.map((x) => x.k)).toEqual(["user", "fail"]);

    const withProse = buildEntries(
      [turn("t-err", 1, "failed", "Insufficient balance")],
      [user("t-err"), prose("t-err"), errItem],
    );
    expect(withProse.map((x) => x.k)).toEqual(["user", "prose", "fail"]);
    const proseEntry = withProse[1];
    expect(proseEntry?.k === "prose" && proseEntry.foot?.suppressStatus).toBe(true);

    // Legacy failed turn without an error item still displays turnEnd pill.
    const legacy = buildEntries([turn("t-legacy", 1, "failed", "Legacy failure")], [user("t-legacy")]);
    expect(legacy.map((x) => x.k)).toEqual(["user", "turnEnd"]);
  });

  it("projects Turn.retryNotice into live retrying activity while preserving pending approval priority", () => {
    const retryingTurn: Turn = {
      ...turn("t-retry", 1, "running"),
      retryNotice: { message: "Upstream 503", attempt: 2, maxAttempts: 4, retryDelayMs: 3000, at: 2000 },
    };
    expect(activityOf([user("t-retry")], retryingTurn)).toEqual({
      kind: "retrying",
      message: "Upstream 503",
      attempt: 2,
      maxAttempts: 4,
    });
    expect(activityOf([user("t-retry"), approval("t-retry", "pending")], retryingTurn).kind).toBe("approval");
  });

  it("handles adversarial repeated env prefixes in tool commands without catastrophic backtracking", () => {
    const adversarial = `${"env\t!==!\t".repeat(40)}echo ok`;
    const toolItem: Item = {
      ...base("t-redos"),
      kind: "tool_call",
      callId: "c-redos",
      toolKind: "execute",
      title: "Run command",
      status: "completed",
      input: { command: adversarial },
      output: "",
      exitCode: 0,
      diffs: [],
      locations: [],
    };
    const start = performance.now();
    const result = buildEntries([turn("t-redos", 1, "completed")], [user("t-redos"), toolItem]);
    expect(performance.now() - start).toBeLessThan(200);
    expect(result.length).toBeGreaterThan(0);
  });

  it("pins live running-turn plans to PlanDock without splitting live ProcessGroup and archives them on settle", () => {
    const planItem = (turnId: string, entries: ItemOf<"plan">["entries"], at = 2500): ItemOf<"plan"> => ({
      ...base(turnId, at),
      kind: "plan",
      entries,
    });
    const activeEntries: ItemOf<"plan">["entries"] = [
      { text: "Inspect architecture", status: "completed" },
      { text: "Build PlanDock shelf", status: "in_progress" },
      { text: "Verify responsive themes", status: "pending" },
    ];
    const pLive = planItem("t1", activeEntries);
    const runningTurn = turn("t1", 1, "running");
    const liveItems: Item[] = [user("t1"), tool("t1", "completed", "read"), pLive, tool("t1", "running", "edit")];

    expect(activePlanOf([runningTurn], liveItems)?.item).toBe(pLive);
    expect(planProgress(activeEntries)).toEqual({
      total: 3,
      done: 1,
      ratio: 1 / 3,
      allDone: false,
      currentStep: "Build PlanDock shelf",
    });

    // While running, the live plan is omitted from the stream so both tools stay in one continuous ProcessGroup.
    const liveThread = buildEntries([runningTurn], liveItems);
    expect(liveThread.map((e) => e.k)).toEqual(["user", "process", "live"]);
    expect(liveThread[1]?.k === "process" && liveThread[1].steps.map((s) => s.k)).toEqual(["tool", "tool"]);

    // Once settled, activePlanOf returns null and the plan archives inside the turn's ProcessGroup (`Worked for …`).
    const doneTurn = turn("t1", 1, "completed");
    const pDone: ItemOf<"plan"> = {
      ...pLive,
      entries: activeEntries.map((row) => ({ ...row, status: "completed" as const })),
    };
    const settledItems: Item[] = [
      user("t1"),
      tool("t1", "completed", "read"),
      pDone,
      tool("t1", "completed", "edit"),
      prose("t1", false, 8000),
    ];
    expect(activePlanOf([doneTurn], settledItems)).toBeNull();
    expect(planProgress(pDone.entries)).toEqual({
      total: 3,
      done: 3,
      ratio: 1,
      allDone: true,
      currentStep: null,
    });

    const settledThread = buildEntries([doneTurn], settledItems);
    expect(settledThread.map((e) => e.k)).toEqual(["user", "process", "prose"]);
    const proc = settledThread[1];
    expect(proc?.k === "process" && proc.steps.map((s) => s.k)).toEqual(["tool", "plan", "tool"]);
    expect(proc?.k === "process" && proc.stats.stepCount).toBe(2);

    // Updating the archived plan item invalidates sameEntry for ProcessGroup cleanly.
    const altThread = buildEntries(
      [doneTurn],
      [user("t1"), settledItems[1]!, pLive, settledItems[3]!, settledItems[4]!],
    );
    expect(proc && altThread[1] && sameEntry(proc, altThread[1])).toBe(false);

    // Empty plans are ignored by both activePlanOf and buildEntries.
    const emptyPlan = planItem("t2", []);
    expect(activePlanOf([turn("t2", 2, "running")], [user("t2"), emptyPlan])).toBeNull();
    expect(buildEntries([turn("t2", 2, "completed")], [user("t2"), emptyPlan, prose("t2")]).map((e) => e.k)).toEqual([
      "user",
      "prose",
    ]);

    // A settled turn with only a plan and no tools/reasoning keeps a standalone archived plan entry.
    const soloPlan = planItem("t3", [{ text: "Draft spec", status: "completed" }]);
    expect(buildEntries([turn("t3", 3, "completed")], [user("t3"), soloPlan, prose("t3")]).map((e) => e.k)).toEqual([
      "user",
      "plan",
      "prose",
    ]);
  });
});
