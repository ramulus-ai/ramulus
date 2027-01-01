import { afterEach, expect, it, vi } from "vitest";
import { openDb } from "./db.ts";
import { Repo } from "./repo.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const clean of cleanups.splice(0).reverse()) clean();
});

function fixture() {
  const db = openDb(":memory:");
  cleanups.push(() => db.close());
  db.exec(`
    INSERT INTO projects(id,name,personal,created_at) VALUES ('p','demo',0,0);
    INSERT INTO workspaces(id,project_id,host_id,name,path,archived,created_at) VALUES ('w','p','h','demo','demo',0,0);
    INSERT INTO agents(id,workspace_id,data) VALUES ('a','w','{}'), ('b','w','{}');
    INSERT INTO turns(id,agent_id,idx,status,data) VALUES ('t','a',1,'completed','{"id":"t","agentId":"a","index":1}'),
      ('other','b',1,'completed','{"id":"other","agentId":"b","index":1}');
  `);
  const reader = () =>
    new Repo(db, () => ({ unavailable: null, branch: null, primary: true, worktree: false, git: null }));
  return { db, repo: reader(), reader };
}

function message(id: string, text = id) {
  return {
    id,
    agentId: "a",
    turnId: "t",
    order: 1,
    kind: "agent_message",
    streaming: false,
    createdAt: 1,
    text,
  } as const;
}

it("uses committed IDs for warm deltas, reads the latest checkpoint and isolates other Agents", () => {
  const { db, repo, reader } = fixture();
  repo.write(() => {
    repo.saveItem(message("keep", "old"));
    repo.saveItem(message("removed"));
    repo.saveItem({ ...message("foreign"), agentId: "b", turnId: "other" });
    repo.deleteItem("a", "removed");
    repo.afterCommit(() => repo.write(() => repo.saveItem(message("nested"))));
  });
  repo.checkpointItem(message("keep", "latest"));
  const sql = vi.spyOn(db, "stmt");
  const delta = repo.conversationDeltaSince("a", 0);
  expect(sql.mock.calls.some(([query]) => /SELECT .*data FROM events/.test(query))).toBe(false);
  sql.mockRestore();
  expect(delta?.items).toEqual([message("keep", "latest"), message("nested")]);
  expect(delta?.removedItemIds).toEqual(["removed"]);
  expect(delta).toEqual(reader().conversationDeltaSince("a", 0));
});

it("combines a cold prefix, a gap from another writer and the committed suffix in order", () => {
  const { repo, reader } = fixture();
  repo.write(() => repo.saveItem(message("i", "first")));
  const next = reader();
  next.write(() => next.deleteItem("a", "i"));
  repo.write(() => repo.saveItem(message("i", "second")));
  next.write(() => next.saveItem(message("j")));
  const delta = next.conversationDeltaSince("a", 0);
  expect(delta?.items).toEqual([message("i", "second"), message("j")]);
  expect(delta?.removedItemIds).toEqual([]);
  expect(delta).toEqual(reader().conversationDeltaSince("a", 0));
  repo.pruneEvents(1);
  expect(next.conversationDeltaSince("a", 0)).toBeNull();
});

it("does not cache rolled-back sequences that a subsequent transaction reuses", () => {
  const { db, repo, reader } = fixture();
  expect(() =>
    db.transaction(() => {
      repo.write(() => repo.saveItem(message("aborted")));
      throw new Error("rollback");
    })(),
  ).toThrow("rollback");
  const other = reader();
  other.write(() => other.saveItem(message("survivor")));
  expect(repo.conversationDeltaSince("a", 0)?.items).toEqual([message("survivor")]);
});

it("bounds replay across wraparound and skips hydration for an oversized delta", () => {
  const { repo, reader } = fixture();
  repo.write(() => {
    for (let i = 0; i < 1501; i++) repo.saveItem(message("keep", String(i)));
  });
  expect(repo.conversationDeltaSince("a", 0)).toBeNull();
  expect(repo.conversationDeltaSince("a", 1)).toEqual(reader().conversationDeltaSince("a", 1));
  const since = repo.lastSeq();
  repo.write(() => {
    for (let i = 0; i < 201; i++) repo.saveItem(message(String(i)));
  });
  const item = vi.spyOn(repo, "item");
  expect(repo.conversationDeltaSince("a", since)).toBeNull();
  expect(item).not.toHaveBeenCalled();
  expect(repo.conversationDeltaSince("a", since + 1)?.items).toHaveLength(200);
});
