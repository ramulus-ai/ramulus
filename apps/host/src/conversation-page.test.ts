import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Conversation, Item } from "@ramulus/core";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  type CompactConversationWorkerPlan,
  type CompactConversationWorkerResult,
  closeCompactConversationReader,
  compactConversationPageInWorker,
} from "./conversation-page.ts";
import type { HostInstance } from "./host.ts";

function decode(result: CompactConversationWorkerResult): Conversation {
  if (result.stale) throw new Error("Unexpected stale conversation");
  return JSON.parse(new TextDecoder().decode(result.body));
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "compact-worker-"));
  const db = new Database(join(dir, "host.db"));
  db.exec(`
    PRAGMA journal_mode=WAL;
    CREATE TABLE agents(id TEXT PRIMARY KEY, last_seq INTEGER);
    CREATE TABLE turns(id TEXT PRIMARY KEY, agent_id TEXT, idx INTEGER, data TEXT);
    CREATE TABLE items(id TEXT PRIMARY KEY, agent_id TEXT, turn_id TEXT, kind TEXT, status TEXT, data TEXT);
    INSERT INTO agents VALUES('agent', 7);
  `);
  const insert = db.prepare("INSERT INTO items VALUES (?, 'agent', ?, ?, ?, ?)");
  const turn = db.prepare("INSERT INTO turns VALUES (?, 'agent', ?, ?)");
  for (const index of [1, 2, 3, 4, 5]) {
    const id = `turn-${index}`;
    turn.run(
      id,
      index,
      JSON.stringify({
        id,
        agentId: "agent",
        index,
        status: "completed",
        startedAt: 1,
        endedAt: 2,
        message: null,
        accountAttempts: [{ accountId: "operator" }],
        poolRecovery: { triedIdentities: ["private"], attemptedAccountIds: ["opaque"] },
      }),
    );
    insert.run(
      `item-${index}`,
      id,
      "agent_message",
      null,
      JSON.stringify({
        id: `item-${index}`,
        agentId: "agent",
        turnId: id,
        order: 1,
        kind: "agent_message",
        text: "stored",
        streaming: false,
        createdAt: 1,
      }),
    );
  }
  const plan: CompactConversationWorkerPlan = {
    agentId: "agent",
    scopedAgent: false,
    agentJson: null,
    agentSeq: 7,
    currentSeq: 10,
    window: { limit: 4 },
    maxBytes: undefined,
  };
  const host = { repo: { db }, runtimeLiveItems: () => [] } as unknown as HostInstance;
  const run = (params: Partial<CompactConversationWorkerPlan> = {}, live: Item[] = []) =>
    compactConversationPageInWorker(live.length ? ({ ...host, runtimeLiveItems: () => live } as HostInstance) : host, {
      ...plan,
      ...params,
    });
  return {
    run,
    insert,
    db,
    async close() {
      await closeCompactConversationReader(db);
      if (db.open) db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

describe("read-only compact conversation worker", () => {
  it("drains reads at shutdown, releases the WAL and keeps other Hosts usable", async ({ onTestFinished }) => {
    const first = fixture();
    const second = fixture();
    onTestFinished(second.close);
    onTestFinished(first.close);
    const reading = first.run();
    const closing = closeCompactConversationReader(first.db);
    expect(decode(await reading).turns).toHaveLength(4);
    await closing;
    await expect(first.run()).rejects.toThrow("Conversation reader closed");
    first.db.close();
    expect(existsSync(`${first.db.name}-wal`)).toBe(false);
    expect(decode(await second.run()).turns).toHaveLength(4);
  });

  it("orders both sides of an anchor with and without budgets and appends pending items once", async ({
    onTestFinished,
  }) => {
    const { run, insert, close } = fixture();
    onTestFinished(close);
    for (const position of [2, 1]) {
      const id = `pending-${position}`;
      insert.run(
        id,
        "turn-1",
        "follow_up",
        "pending",
        JSON.stringify({ id, kind: "follow_up", turnId: "turn-1", status: "pending", position, order: position + 1 }),
      );
    }
    for (const maxBytes of [undefined, 32768]) {
      const latest = decode(await run({ maxBytes }));
      expect(latest.turns.map((t) => t.index)).toEqual([2, 3, 4, 5]);
      expect(latest.items.map((i) => i.id)).toEqual(["item-2", "item-3", "item-4", "item-5", "pending-1", "pending-2"]);
      const older = decode(await run({ window: { beforeTurn: 5, limit: 4 }, maxBytes }));
      expect(older.turns.map((t) => t.index)).toEqual([1, 2, 3, 4]);
      expect(older.items.filter((i) => i.kind === "follow_up")).toHaveLength(2);
      const center = decode(await run({ window: { aroundTurn: 3, limit: 4 }, maxBytes }));
      expect(center.turns.map((t) => t.index)).toEqual([2, 3, 4, 5]);
    }
    expect(decode(await run({ window: { aroundTurn: 3 }, maxBytes: 1 }))).toMatchObject({
      oldestTurnIndex: 3,
      newestTurnIndex: 3,
      hasMore: true,
      hasNewer: true,
      items: [{ id: "item-3" }],
    });
    expect(decode(await run({ window: { afterTurn: 5 } })).turns).toEqual([]);
  });

  it("deduplicates equal reads while isolating scoped turns and changing live text", async ({ onTestFinished }) => {
    const { run, close } = fixture();
    onTestFinished(close);
    for (const window of [null, { limit: 4 }]) {
      const [full, scoped, again] = await Promise.all([
        run({ window }),
        run({ window, scopedAgent: true }),
        run({ window }),
      ]);
      expect(full).toBe(again);
      expect(decode(full).turns[0]?.accountAttempts).toBeDefined();
      expect(decode(full).turns[0]?.poolRecovery).not.toHaveProperty("triedIdentities");
      expect(decode(scoped).turns[0]).not.toHaveProperty("accountAttempts");
      expect(decode(scoped).turns[0]).not.toHaveProperty("poolRecovery");
    }
    const live = (text: string): Item => ({
      id: "item-5",
      agentId: "agent",
      turnId: "turn-5",
      order: 1,
      kind: "agent_message",
      createdAt: 1,
      streaming: true,
      text,
    });
    const [a, b] = await Promise.all([run({}, [live("first")]), run({}, [live("next")])]);
    expect(decode(a).items.at(-1)).toMatchObject({ text: "first" });
    expect(decode(b).items.at(-1)).toMatchObject({ text: "next" });
  });

  it("skips corrupt and primitive rows without fallback and detects a changed cursor", async ({ onTestFinished }) => {
    const { run, insert, db, close } = fixture();
    onTestFinished(close);
    for (const raw of ["{", "null", "42", "[]"]) insert.run(raw, "turn-5", "agent_message", null, raw);
    db.exec("INSERT INTO turns VALUES ('bad','agent',6,'{')");
    for (const window of [null, { limit: 10 }]) {
      const body = decode(await run({ window }));
      expect(body.turns).toHaveLength(5);
      expect(body.newestTurnIndex).toBe(5);
      expect(body.items).toHaveLength(5);
    }
    db.exec("UPDATE agents SET last_seq=11");
    expect(await run()).toEqual({ stale: true });
  });

  it("invalidates cached tool previews on same-length silent writes", async ({ onTestFinished }) => {
    const { run, insert, db, close } = fixture();
    onTestFinished(close);
    const tool = (title: string) =>
      JSON.stringify({
        id: "tool",
        agentId: "agent",
        turnId: "turn-5",
        order: 2,
        kind: "tool_call",
        title,
        status: "completed",
        input: null,
        output: "x".repeat(3000),
        diffs: [],
      });
    insert.run("tool", "turn-5", "tool_call", "completed", tool("before"));
    for (let i = 0; i < 2; i++)
      expect(decode(await run()).items.at(-1)).toMatchObject({ title: "before", detailOmitted: true });
    db.prepare("UPDATE items SET data=? WHERE id='tool'").run(tool("after!"));
    expect(decode(await run()).items.at(-1)).toMatchObject({ title: "after!", detailOmitted: true });
  });
});
