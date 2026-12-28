import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { listAppliedMigrations, openDb, SCHEMA_VERSION } from "./db.ts";
import { Repo } from "./repo.ts";

function fixture(file = ":memory:") {
  const db = openDb(file);
  onTestFinished(() => {
    if (db.open) db.close();
  });
  db.exec(`INSERT OR IGNORE INTO projects(id,name,personal,created_at) VALUES ('p','Project',0,0);
    INSERT OR IGNORE INTO workspaces(id,project_id,host_id,name,path,archived,created_at)
    VALUES ('w','p','h','Work','/w',0,0);`);
  return new Repo(db, () => ({ primary: true, git: null, branch: null, worktree: false, unavailable: null }));
}

it("seeks both keys among 30,000 Agents without visiting siblings or indexing ordinary Agents", () => {
  const repo = fixture();
  const { db } = repo;
  // Two owners each have 1,500 children with the same set of native IDs.
  db.exec(`WITH RECURSIVE ids(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM ids WHERE i<30000),
    sample AS (SELECT i, 'a-'||i AS id,
      CASE WHEN i%20=0 THEN 'a-1' WHEN i%10=0 THEN 'a-2' END AS owner FROM ids)
    INSERT INTO agents(id,workspace_id,executor,title,created_at,updated_at,data)
    SELECT id,'w','codex','Review '||i,i,i,json_object(
      'id',id,'workspaceId','w','executor','codex','title','Review '||i,'state','idle',
      'createdAt',i,'updatedAt',i,'parentId',owner,'archived',json('false'),'attention',null,
      'nativeSubagent',CASE WHEN owner IS NOT NULL THEN json_object(
        'ownerAgentId',owner,'nativeId','session-'||((i+10)/20),'parentToolCallId','call-'||i) END)
    FROM sample`);
  expect(repo.agentCount()).toBe(30_000);
  const entries = db
    .prepare("SELECT ncell FROM dbstat WHERE name='agents_native_subagent' AND aggregate=1")
    .pluck()
    .get();
  expect(entries).toBe(3_000);

  const reads = vi.spyOn(db, "stmt");
  expect(repo.nativeSubagentAgent("a-1", "fresh")).toBeNull();
  expect(reads).toHaveBeenCalledTimes(1);
  const sql = reads.mock.calls[0]![0];
  reads.mockRestore();
  const plan = db.prepare<[string, string], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`).all("a-1", "fresh");
  expect(plan.map((row) => row.detail)).toEqual([
    expect.stringContaining("SEARCH agents USING INDEX agents_native_subagent"),
  ]);
  expect(repo.nativeSubagentAgent("a-1", "session-1500")?.id).toBe("a-30000");
  expect(repo.nativeSubagentAgent("a-2", "session-1500")?.id).toBe("a-29990");

  // Count candidate rows inside the lookup loop, separately from explaining the original SQL.
  let visits = 0;
  db.function("visit_agent", (_rowid: number) => ++visits);
  const probe = db.prepare(sql.replace(/\bWHERE\b/, "WHERE visit_agent(rowid) AND"));
  expect(probe.get("a-1", "fresh")).toBeUndefined();
  const miss = visits;
  expect(probe.get("a-1", "session-1500")).toBeDefined();
  const hit = visits - miss;
  expect({ miss, hit }).toEqual({ miss: 0, hit: 1 });
  if (process.env.RAMULUS_TEST_COUNTS) console.info("native subagent", { entries, plan, miss, hit });
});

it("adds the non-unique index on reopen without changing legacy rows or matching non-string IDs", () => {
  const dir = mkdtempSync(join(tmpdir(), "native-subagent-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "host.db");
  const before = fixture(file);
  const { db } = before;
  db.exec("DROP INDEX agents_native_subagent");
  const insert = db.prepare("INSERT INTO agents(id,workspace_id,data) VALUES (?,'w',?)");
  insert.run("damaged", "{");
  const invalid = [null, 7, true, [1], {}];
  for (const [i, value] of invalid.entries()) {
    insert.run(`owner-${i}`, JSON.stringify({ nativeSubagent: { ownerAgentId: value, nativeId: "known" } }));
    insert.run(`child-${i}`, JSON.stringify({ nativeSubagent: { ownerAgentId: "root", nativeId: value } }));
  }
  for (const id of ["original", "duplicate"]) {
    insert.run(id, JSON.stringify({ id, nativeSubagent: { ownerAgentId: "root", nativeId: "known" } }));
  }
  const rows = "SELECT rowid, * FROM agents ORDER BY rowid";
  const original = db.prepare(rows).all();
  const ledger = listAppliedMigrations(db);
  expect(before.nativeSubagentAgent("root", "known")?.id).toBe("original");
  db.close();

  const repo = fixture(file);
  expect(repo.db.pragma("user_version", { simple: true })).toBe(SCHEMA_VERSION);
  expect(listAppliedMigrations(repo.db)).toEqual(ledger);
  expect(repo.db.prepare(rows).all()).toEqual(original);
  expect(repo.db.pragma("index_list(agents)")).toContainEqual(
    expect.objectContaining({ name: "agents_native_subagent", unique: 0, partial: 1 }),
  );
  for (const value of invalid) {
    expect(repo.nativeSubagentAgent(JSON.stringify(value), "known")).toBeNull();
    expect(repo.nativeSubagentAgent("root", JSON.stringify(value))).toBeNull();
  }
  repo.db.exec(`INSERT INTO agents(id,workspace_id,data) VALUES ('literal','w',
    '{"id":"literal","nativeSubagent":{"ownerAgentId":"7","nativeId":"null"}}')`);
  expect(repo.nativeSubagentAgent("7", "null")?.id).toBe("literal");
  expect(repo.nativeSubagentAgent("root", "known")?.id).toBe("original");
  repo.db.exec("UPDATE agents SET data='{' WHERE id='original'");
  expect(repo.nativeSubagentAgent("root", "known")?.id).toBe("duplicate");
  repo.db.exec("DELETE FROM agents WHERE id='duplicate'");
  expect(repo.nativeSubagentAgent("root", "known")).toBeNull();
});

it("updates a placeholder's lookup in the same transaction and restores it on rollback", () => {
  const repo = fixture();
  repo.db.exec(`INSERT INTO agents(id,workspace_id,data) VALUES ('child','w',
    '{"id":"child","workspaceId":"w","executor":"codex","title":"Review","state":"idle","createdAt":1,"updatedAt":1,
      "nativeSubagent":{"ownerAgentId":"root","nativeId":"call","parentToolCallId":"call"}}')`);
  const child = repo.nativeSubagentAgent("root", "call")!;
  const promote = () => {
    repo.saveAgent({ ...child, nativeSubagent: { ...child.nativeSubagent!, nativeId: "session" } });
    expect(repo.nativeSubagentAgent("root", "call")).toBeNull();
    expect(repo.nativeSubagentAgent("root", "session")?.id).toBe("child");
  };
  expect(() =>
    repo.write(() => {
      promote();
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  expect(repo.nativeSubagentAgent("root", "call")?.id).toBe("child");
  expect(repo.nativeSubagentAgent("root", "session")).toBeNull();
  repo.write(promote);
  repo.write(() => repo.saveAgent({ ...child, nativeSubagent: null }));
  expect(repo.nativeSubagentAgent("root", "session")).toBeNull();
});
