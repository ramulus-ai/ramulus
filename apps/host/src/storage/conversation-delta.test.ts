import type { Item, Turn } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { REPLAY_READ_BYTES } from "./conversation-delta.ts";
import { type Db, openDb } from "./db.ts";
import { Repo } from "./repo.ts";

const details = () => ({ primary: true, git: null, worktree: false, unavailable: null, branch: null });
let db: Db;
afterEach(() => {
  db?.close();
  vi.restoreAllMocks();
});

function turn(agentId: string, index = 1): Turn {
  return { id: agentId + index, agentId, index, status: "completed", startedAt: 1, endedAt: 2, message: null };
}
function note(id: string, text: string, agentId = "target"): Item {
  return { id, text, agentId, kind: "note", turnId: agentId + 1, order: 1, createdAt: 1 };
}
function fixture() {
  db = openDb(":memory:");
  db.exec(`INSERT INTO projects(id,name,personal,created_at) VALUES ('p','Project',0,0);
    INSERT INTO workspaces(id,project_id,host_id,name,path,archived,created_at) VALUES ('w','p','h','Work','/w',0,0);
    INSERT INTO agents(id,workspace_id,data) VALUES ('target','w','{}'), ('other','w','{}');`);
  const repo = new Repo(db, details);
  repo.write(() => {
    repo.saveTurn(turn("target"));
    repo.saveTurn(turn("other"));
  });
  return repo;
}

it("reads only target entities for 1,500 interleaved events including deletion and same-ID recreation", () => {
  const repo = fixture();
  const since = repo.lastSeq();
  const other = note("other-item", "target item.upserted ".repeat(220), "other");
  for (let batch = 0; batch < 15; batch++) {
    repo.write(() => {
      for (let i = 0; i < 100; i++) {
        if (i === 1) repo.saveItem(note("same", "previous"));
        else if (i === 2) repo.deleteItem("target", "same");
        else if (i === 3) repo.saveItem(note("same", `body ${batch}`));
        else repo.saveItem(other);
      }
    });
  }
  expect(repo.lastSeq() - since).toBe(1500);
  const replay = vi.spyOn(repo, "replayBatch");
  const statements = vi.spyOn(db, "stmt");
  const start = performance.now();
  const delta = db.transaction(() => repo.conversationDeltaSince("target", since))();
  const elapsedMs = performance.now() - start;
  const sql = statements.mock.calls.map(([q]) => q);
  expect(replay).not.toHaveBeenCalled();
  expect(sql.some((s) => /data FROM events|data FROM (items|turns) WHERE id =/.test(s))).toBe(false);
  expect(sql.filter((s) => s.includes("SELECT e.data"))).toHaveLength(2);
  expect(delta).toEqual({
    turns: repo.turns("target"),
    items: repo.items("target"),
    removedItemIds: [],
    recreatedItemIds: ["same"],
  });
  expect(delta?.items).toEqual([note("same", "body 14")]);
  if (process.env.RAMULUS_TEST_COUNTS)
    console.info("delta", { elapsedMs, statements: sql.length, eventBodyBytes: 0, entities: 2 });
  // A new process lacks the volatile index. Decline over-budget replay before decoding any payload.
  expect(new Repo(db, details).conversationDeltaSince("target", since)).toBeNull();
  repo.write(() => repo.deleteItem("target", "same"));
  expect(repo.conversationDeltaSince("target", since)).toBeNull();
  expect(repo.conversationDeltaSince("target", since + 1500)).toEqual({
    turns: [],
    items: [],
    removedItemIds: ["same"],
  });
});

it("replays bounded cold intervals, rejects gaps, and ignores rolled back events", () => {
  const repo = fixture();
  const since = repo.lastSeq();
  const item = note("a", "first");
  expect(() =>
    repo.write(() => {
      repo.saveItem(note("never", "rolled back"));
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  repo.write(() => {
    repo.saveItem(item);
    repo.saveItem(note("b", "second"));
    repo.deleteItem("target", "b");
  });
  const cold = new Repo(db, details);
  const expected = { turns: [turn("target")], items: [item], removedItemIds: ["b"] };
  expect(cold.conversationDeltaSince("target", since)).toEqual(expected);
  const live = [note("a", "updated"), note("b", "recreated"), note("c", "new")];
  expect(repo.conversationDeltaSince("target", since, 1500, live)).toEqual({
    turns: expected.turns,
    items: live,
    removedItemIds: [],
    recreatedItemIds: ["b"],
  });
  expect(repo.conversationDeltaSince("target", since, 1500, [note("a", "private", "other")])).toBeNull();
  expect(repo.conversationDeltaSince("target", since)).toEqual(expected);
  db.prepare("DELETE FROM events WHERE seq = ?").run(since + 2);
  expect(repo.conversationDeltaSince("target", since)).toBeNull();
  expect(cold.conversationDeltaSince("target", since)).toBeNull();
  expect(repo.conversationDeltaSince("target", since + 4)).toBeNull();
});

it("checks exact entity bytes and the live overlay against the snapshot thresholds before hydration", () => {
  const repo = fixture();
  const since = repo.lastSeq();
  const base = note("n", "");
  const length = REPLAY_READ_BYTES - Buffer.byteLength(JSON.stringify(base) + JSON.stringify(turn("target")));
  repo.write(() => repo.saveItem(note("n", "x".repeat(length))));
  expect(repo.conversationDeltaSince("target", since)?.items).toHaveLength(1);
  repo.write(() => repo.saveItem(note("n", "x".repeat(length + 1))));
  expect(repo.conversationDeltaSince("target", since)).toBeNull();
  const replacement = note("n", "small");
  expect(repo.conversationDeltaSince("target", since, 1500, [replacement])?.items).toEqual([replacement]);
  const oversized = note("n", "x".repeat(length + 1));
  expect(repo.conversationDeltaSince("target", repo.lastSeq(), 1500, [oversized])).toBeNull();
  repo.write(() => {
    for (let i = 0; i < 200; i++) repo.saveItem(note(String(i), "small"));
  });
  const live = note("1", "updated");
  expect(repo.conversationDeltaSince("target", since + 2, 1500, [live])?.items).toHaveLength(200);
  expect(repo.conversationDeltaSince("target", since + 2, 1500, [note("new", "live")])).toBeNull();
  const cursor = repo.lastSeq();
  repo.write(() => {
    for (let i = 2; i <= 21; i++) repo.saveTurn(turn("target", i));
  });
  expect(repo.conversationDeltaSince("target", cursor)?.turns).toHaveLength(20);
  expect(repo.conversationDeltaSince("target", cursor, 1500, [live])).toBeNull();
});
