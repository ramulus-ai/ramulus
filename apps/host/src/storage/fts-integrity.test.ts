import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ConversationSearchIndexer, type FtsRepair } from "../application/history/indexer.ts";
import { canRunRoutineFtsMaintenance, type Db, openDb, prepareFtsRepair, runFtsAndVacuumMaintenance } from "./db.ts";
import { createHistoryCountReader, historyIndexHint, probeFtsIndexes, readFtsIssues } from "./fts-integrity.ts";
import { Repo } from "./repo.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const fn of cleanups.splice(0).reverse()) fn();
});

function deferredProbe() {
  let resolve!: (plan: FtsRepair | null) => void;
  const promise = new Promise<FtsRepair | null>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-fts-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "host.db");
  const db = openDb(file);
  cleanups.push(() => {
    if (db.open) db.close();
  });
  const repo = new Repo(db, () => ({ unavailable: null, branch: null, primary: true, worktree: false, git: null }));
  return { db, repo, file };
}

function seedAgent(db: Db) {
  db.exec(`
    INSERT INTO projects(id, name, personal, created_at) VALUES ('p','demo',0,0);
    INSERT INTO workspaces(id, project_id, host_id, name, path, archived, created_at)
      VALUES ('w','p','h','demo','demo',0,0);
    INSERT INTO agents(id, workspace_id, data) VALUES ('a','w','{"id":"a","workspaceId":"w","title":"Recoverable","executor":"codex","createdAt":1,"updatedAt":1}');
  `);
}

function seedIndex(db: Db) {
  seedAgent(db);
  db.exec(`
    INSERT INTO conv_fts_docs(doc_key, agent_id, workspace_id, kind, field_hint, created_at, has_primary)
      VALUES ('agent:a','a','w','agent_meta','title',0,1);
    INSERT INTO conv_fts(rowid,title) VALUES (1,'Recoverable');
  `);
}

it("counts both tiers in one snapshot, shares concurrent reads and invalidates on either writer", async () => {
  const { db, file } = fixture();
  const read = createHistoryCountReader(db);
  const { signal } = new AbortController();
  expect(await read(signal)).toEqual({ docs: 0, agents: 0 });
  seedIndex(db);
  const small = await read(signal);
  expect(small).toEqual({ docs: 1, agents: 1 });
  expect(await read(signal)).toBe(small);
  db.exec(`INSERT INTO conv_fts_docs(rowid, doc_key,agent_id,workspace_id,kind,field_hint,created_at,has_aux)
    VALUES(32769,'item:1','a','w','reasoning','note',1,1)`);
  const [first, second] = await Promise.all([read(signal), read(signal)]);
  expect(first).toEqual({ docs: 2, agents: 1 });
  expect(second).toBe(first);
  expect(await read(signal)).toBe(first);
  db.exec(
    "INSERT INTO agents(id, workspace_id, data) VALUES('b','w','{}'); UPDATE conv_fts_docs SET agent_id='b' WHERE rowid=32769",
  );
  expect(await read(signal)).toEqual({ docs: 2, agents: 2 });
  const other = openDb(file);
  try {
    other.exec("DELETE FROM conv_fts_docs WHERE rowid=1");
    expect(await read(signal)).toEqual({ docs: 1, agents: 1 });
  } finally {
    other.close();
  }
});

it("cancels a large index status read without caching a failed result", async () => {
  const { db } = fixture();
  seedIndex(db);
  db.exec("UPDATE conv_fts_docs SET rowid=32769");
  const read = createHistoryCountReader(db);
  const controller = new AbortController();
  const pending = read(controller.signal);
  controller.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(await read(new AbortController().signal)).toEqual({ docs: 1, agents: 1 });
});

function message(id: string, text: string) {
  return {
    id,
    agentId: "a",
    turnId: "t",
    order: 1,
    kind: "agent_message",
    streaming: false,
    createdAt: 2,
    text,
  } as const;
}

it("replays only missed writes after restart even when both indexes look internally consistent", async () => {
  const { db, repo, file } = fixture();
  seedIndex(db);
  db.exec(`
    INSERT INTO turns(id, agent_id, idx, status, data) VALUES ('t','a',1,'completed','{}');
    CREATE TEMP TRIGGER fail_fts BEFORE INSERT ON conv_fts_docs BEGIN SELECT RAISE(ABORT, 'fixture'); END;
  `);
  const options = {
    db,
    repo,
    fts: {
      hint: () => historyIndexHint(db),
      canRunRoutineMaintenance: () => false,
      probe: async () => prepareFtsRepair(db, readFtsIssues(file)),
    },
  };
  const first = new ConversationSearchIndexer(options);
  repo.setHistoryIndexerHook(first.createRepoHook());
  repo.write(() => {
    repo.saveItem(message("i", "supersededtext"));
    repo.saveItem(message("i", "survivingtext"));
    repo.saveItem(message("j", "discardedtext"));
    repo.deleteItem("a", "j");
  });
  first.dispose();
  repo.setHistoryIndexerHook(null);
  expect(readFtsIssues(file)).toEqual([]);
  expect(repo.getKv("history_fts_missed_writes")).toEqual(["item:i", "item:j"]);
  db.exec("DROP TRIGGER fail_fts");
  const next = new ConversationSearchIndexer(options);
  next.startMaintenance(true);
  await next.checkIntegrity("maintenance");
  expect(next.getLastReindexAt()).toBeNull();
  expect(repo.getKv("history_fts_missed_writes")).toBeNull();
  expect(db.prepare("SELECT rowid FROM conv_fts_docs WHERE doc_key = 'agent:a'").pluck().get()).toBe(1);
  expect(db.prepare("SELECT count(*) FROM conv_fts WHERE conv_fts MATCH 'survivingtext'").pluck().get()).toBe(1);
  expect(
    db.prepare("SELECT count(*) FROM conv_fts WHERE conv_fts MATCH 'discardedtext OR supersededtext'").pluck().get(),
  ).toBe(0);
  next.dispose();
});

it("bounds missed IDs and rebuilds all committed items when the replay limit is exceeded", async () => {
  const { db, repo, file } = fixture();
  seedAgent(db);
  db.exec(`
    INSERT INTO turns(id, agent_id, idx, status, data) VALUES ('t','a',3,'completed','{}');
    CREATE TEMP TRIGGER fail_fts BEFORE INSERT ON conv_fts_docs BEGIN SELECT RAISE(ABORT, 'fixture'); END;
  `);
  const first = new ConversationSearchIndexer({ db, repo });
  const rows = Array.from({ length: 245 }, (_, i) => message(String(i), `rebuildfixture ${i}`));
  repo.write(() => {
    for (const row of rows) repo.saveItem(row);
    first.createRepoHook().onItemsSaved?.(rows);
  });
  first.dispose();
  expect(repo.getKv("history_fts_missed_writes")).toBe("rebuild");
  db.exec("DROP TRIGGER fail_fts");
  const next = new ConversationSearchIndexer({
    db,
    repo,
    fts: { hint: () => historyIndexHint(db), probe: async () => prepareFtsRepair(db, readFtsIssues(file)) },
  });
  await next.checkIntegrity("maintenance");
  expect(next.getLastError()).toBeNull();
  expect(next.getLastReindexAt()).not.toBeNull();
  expect(repo.getKv("history_fts_missed_writes")).toBeNull();
  expect(db.prepare("SELECT count(*) FROM conv_fts_docs WHERE turn_idx = 3").pluck().get()).toBe(rows.length);
  expect(db.prepare("SELECT count(*) FROM conv_fts WHERE conv_fts MATCH 'rebuildfixture'").pluck().get()).toBe(
    rows.length,
  );
  expect(readFtsIssues(file)).toEqual([]);
  next.dispose();
});

it("skips empty indexes and reuses a successful check for one day across clean restarts", async () => {
  const { db, repo } = fixture();
  const probe = vi.fn(async () => null);
  let now = 10_000;
  const options = { db, repo, now: () => now, fts: { hint: () => historyIndexHint(db), probe } };
  const first = new ConversationSearchIndexer(options);
  first.startMaintenance(false);
  await first.checkIntegrity("maintenance");
  expect(probe).not.toHaveBeenCalled();
  seedIndex(db);
  await first.checkIntegrity("maintenance");
  expect(probe).toHaveBeenCalledOnce();
  first.dispose();

  const next = new ConversationSearchIndexer(options);
  next.startMaintenance(true);
  now += 86_400_000 - 1;
  await next.checkIntegrity("maintenance");
  expect(probe).toHaveBeenCalledOnce();
  now += 1;
  await next.checkIntegrity("maintenance");
  expect(probe).toHaveBeenCalledTimes(2);
  now -= 100;
  await next.checkIntegrity("maintenance");
  expect(probe).toHaveBeenCalledTimes(3);
  next.dispose();
});

it("keeps routine scans and synchronous maintenance within the page budget after a crash", async () => {
  const { db, repo } = fixture();
  seedIndex(db);
  const pageSize = Number(db.pragma("page_size", { simple: true }));
  const limit = (2 * 1024 ** 3) / pageSize;
  const pragma = vi.spyOn(db, "pragma");
  const exec = vi.spyOn(db, "exec");
  const probe = vi.fn(async () => null);
  const indexer = new ConversationSearchIndexer({
    db,
    repo,
    fts: { hint: () => historyIndexHint(db), canRunRoutineMaintenance: () => canRunRoutineFtsMaintenance(db), probe },
  });
  try {
    const size = (pages: number) => pragma.mockReturnValueOnce(pageSize).mockReturnValueOnce(pages);
    size(limit);
    expect(canRunRoutineFtsMaintenance(db)).toBe(true);
    size(limit + 1);
    runFtsAndVacuumMaintenance(db);
    expect(exec).not.toHaveBeenCalled();
    pragma.mockImplementationOnce(() => {
      throw new Error("busy");
    });
    expect(canRunRoutineFtsMaintenance(db)).toBe(false);

    repo.setKv("history_fts_verified_at", Date.now());
    indexer.startMaintenance(false);
    expect(repo.getKv("history_fts_verified_at")).toBeNull();
    for (let tick = 0; tick < 2; tick++) {
      size(limit + 1);
      await indexer.checkIntegrity("maintenance");
    }
    expect(probe).not.toHaveBeenCalled();
    expect(indexer.getLastReindexAt()).toBeNull();
    expect(db.prepare("SELECT count(*) FROM conv_fts WHERE conv_fts MATCH 'Recoverable'").pluck().get()).toBe(1);

    await indexer.checkIntegrity("fault");
    expect(probe).toHaveBeenCalledOnce();
    runFtsAndVacuumMaintenance(db);
    expect(exec).toHaveBeenCalledWith(expect.stringContaining("'merge'"));
  } finally {
    indexer.dispose();
    exec.mockRestore();
    pragma.mockRestore();
  }
});

it("verifies an unexpectedly empty index before rebuilding even beyond the routine budget", async () => {
  const { db, repo, file } = fixture();
  seedAgent(db);
  expect(historyIndexHint(db)).toBe("suspect");
  expect(readFtsIssues(file)).toEqual([{ table: "conv_fts", reason: "drift" }]);
  const probe = vi.fn(async () => prepareFtsRepair(db, readFtsIssues(file))).mockRejectedValueOnce(new Error("busy"));
  const indexer = new ConversationSearchIndexer({
    db,
    repo,
    fts: { hint: () => historyIndexHint(db), canRunRoutineMaintenance: () => false, probe },
  });
  try {
    indexer.startMaintenance(true);
    await indexer.checkIntegrity("maintenance");
    expect(indexer.getLastReindexAt()).toBeNull();
    await indexer.checkIntegrity("maintenance");
    expect(probe).toHaveBeenCalledTimes(2);
    expect(indexer.getLastReindexAt()).not.toBeNull();
    expect(db.prepare("SELECT count(*) FROM conv_fts WHERE conv_fts MATCH 'Recoverable'").pluck().get()).toBe(1);
    expect(readFtsIssues(file)).toEqual([]);
  } finally {
    indexer.dispose();
  }
});

it("invalidates a fresh result after a crash and waits for idle time even across another restart", async () => {
  const { db, repo } = fixture();
  seedIndex(db);
  const probe = vi.fn(async () => null);
  let busy = false;
  const options = { db, repo, hasInteractiveWork: () => busy, fts: { hint: () => historyIndexHint(db), probe } };
  const first = new ConversationSearchIndexer(options);
  await first.checkIntegrity("maintenance");
  first.dispose();
  busy = true;
  const second = new ConversationSearchIndexer(options);
  second.startMaintenance(false);
  await second.checkIntegrity("maintenance");
  expect(probe).toHaveBeenCalledOnce();
  second.dispose();
  const third = new ConversationSearchIndexer(options);
  third.startMaintenance(true);
  busy = false;
  await third.checkIntegrity("maintenance");
  expect(probe).toHaveBeenCalledTimes(2);
  third.dispose();
});

it("bypasses freshness on a suspicious tail, but only repairs after full confirmation", async () => {
  const { db, repo, file } = fixture();
  seedIndex(db);
  const probe = vi.fn(async () => prepareFtsRepair(db, readFtsIssues(file)));
  const indexer = new ConversationSearchIndexer({ db, repo, fts: { hint: () => historyIndexHint(db), probe } });
  await indexer.checkIntegrity("maintenance");
  db.exec("DELETE FROM conv_fts WHERE rowid = 1");
  expect(historyIndexHint(db)).toBe("suspect");
  probe.mockRejectedValueOnce(new Error("busy"));
  await indexer.checkIntegrity("maintenance");
  expect(indexer.getLastReindexAt()).toBeNull();
  expect(indexer.getLastError()).toBe("busy");
  await indexer.checkIntegrity("maintenance");
  expect(readFtsIssues(file)).toEqual([]);
  expect(indexer.getLastReindexAt()).not.toBeNull();
  await indexer.checkIntegrity("maintenance");
  expect(probe).toHaveBeenCalledTimes(3);
  db.exec("DROP TABLE conv_fts_aux");
  await indexer.checkIntegrity("maintenance");
  expect(probe).toHaveBeenCalledTimes(4);
  expect(readFtsIssues(file)).toEqual([]);
  indexer.dispose();
});

it("never caches a failed or cancelled scan and coalesces concurrent maintenance", async () => {
  const { db, repo } = fixture();
  seedIndex(db);
  const pending = deferredProbe();
  const probe = vi
    .fn(async () => null as FtsRepair | null)
    .mockRejectedValueOnce(new Error("busy"))
    .mockReturnValueOnce(pending.promise);
  const first = new ConversationSearchIndexer({ db, repo, fts: { hint: () => historyIndexHint(db), probe } });
  await first.checkIntegrity("maintenance");
  const running = first.checkIntegrity("maintenance");
  await first.checkIntegrity("maintenance");
  expect(probe).toHaveBeenCalledTimes(2);
  first.dispose();
  pending.resolve(null);
  await running;
  const next = new ConversationSearchIndexer({ db, repo, fts: { hint: () => historyIndexHint(db), probe } });
  next.startMaintenance(true);
  await next.checkIntegrity("maintenance");
  expect(probe).toHaveBeenCalledTimes(3);
  next.dispose();
});

it("ignores invalid queries and bounds runtime probes even when the same error repeats", async () => {
  const { db, repo } = fixture();
  let now = 1_000;
  const probe = vi.fn(async () => null);
  const indexer = new ConversationSearchIndexer({
    db,
    repo,
    now: () => now,
    fts: { hint: () => historyIndexHint(db), probe },
  });
  const corruption = Object.assign(new Error("malformed"), { code: "SQLITE_CORRUPT_VTAB" });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    indexer.reportSearchError(Object.assign(new Error("unterminated string"), { code: "SQLITE_ERROR" }));
    indexer.reportSearchError(Object.assign(new Error("locked"), { code: "SQLITE_BUSY" }));
    await vi.advanceTimersByTimeAsync(100);
    expect(probe).not.toHaveBeenCalled();
    for (let i = 0; i < 3; i++) {
      indexer.reportSearchError(corruption);
      indexer.reportSearchError(corruption);
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(probe).toHaveBeenCalledTimes(2);
    await indexer.checkIntegrity("maintenance");
    expect(probe).toHaveBeenCalledTimes(2);
    now += 3_600_000;
    indexer.reportSearchError(corruption);
    await vi.advanceTimersByTimeAsync(100);
    expect(probe).toHaveBeenCalledTimes(3);
  } finally {
    indexer.dispose();
    vi.useRealTimers();
  }
});

it("checks both indexes without acquiring the writer lock or seeing uncommitted data", async () => {
  const { db, file } = fixture();
  db.exec("BEGIN IMMEDIATE; INSERT INTO conv_fts(content) VALUES ('uncommitted orphan')");
  try {
    await expect(probeFtsIndexes(file, new AbortController().signal)).resolves.toEqual([]);
  } finally {
    db.exec("COMMIT");
  }
  expect(readFtsIssues(file)).toEqual([{ table: "conv_fts", reason: "drift" }]);
});

it("detects swapped tier membership even with matching counts and no orphan row IDs", () => {
  const { db, file } = fixture();
  seedAgent(db);
  db.exec(`
    INSERT INTO conv_fts_docs(doc_key,agent_id,workspace_id,kind,field_hint,created_at,has_primary,has_aux)
      VALUES ('first','a','w','agent_message','note',0,1,0), ('second','a','w','tool_call','note',0,0,1);
    INSERT INTO conv_fts(rowid,content) VALUES (2,'wrong primary');
    INSERT INTO conv_fts_aux(rowid,aux) VALUES (1,'wrong aux');
  `);
  expect(readFtsIssues(file)).toEqual([
    { table: "conv_fts", reason: "drift" },
    { table: "conv_fts_aux", reason: "drift" },
  ]);
});

it("detects actual inverted index damage even when row counts still match", async () => {
  const { db, repo, file } = fixture();
  seedAgent(db);
  db.exec(`
    INSERT INTO conv_fts_docs(doc_key, agent_id, workspace_id, kind, field_hint, created_at, has_aux)
      VALUES ('doc','a','w','tool_call','note',0,1);
    INSERT INTO conv_fts_aux(rowid,aux) VALUES (1,'damaged posting list');
  `);
  expect(readFtsIssues(file)).toEqual([]);
  // Only the disposable fixture may write to an FTS shadow table.
  db.unsafeMode(true);
  try {
    db.exec("UPDATE conv_fts_aux_data SET block = x'0001' WHERE id > 10");
  } finally {
    db.unsafeMode(false);
  }
  const issues = await probeFtsIndexes(file, new AbortController().signal);
  expect(issues).toEqual([{ table: "conv_fts_aux", reason: "corrupt" }]);
  const probe = vi.fn(async () => prepareFtsRepair(db, issues));
  const indexer = new ConversationSearchIndexer({ db, repo, fts: { hint: () => historyIndexHint(db), probe } });
  await indexer.checkIntegrity("maintenance");
  expect(probe).toHaveBeenCalledOnce();
  expect(indexer.getLastError()).toBeNull();
  expect(readFtsIssues(file)).toEqual([]);
  expect(db.prepare("SELECT count(*) FROM conv_fts WHERE conv_fts MATCH 'Recoverable'").pluck().get()).toBe(1);
  indexer.dispose();
});

it("coalesces writes that failed after a clean startup snapshot into one follow-up check", async () => {
  const { db, repo } = fixture();
  seedIndex(db);
  const pending = deferredProbe();
  const probe = vi.fn(async () => prepareFtsRepair(db, readFtsIssues(db.name))).mockReturnValueOnce(pending.promise);
  const indexer = new ConversationSearchIndexer({ db, repo, fts: { hint: () => historyIndexHint(db), probe } });
  const hook = indexer.createRepoHook();
  try {
    const running = indexer.checkIntegrity("maintenance");
    db.exec("DROP TABLE conv_fts");
    const agent = repo.agents()[0]!;
    hook.onAgentSaved?.(agent);
    hook.onAgentSaved?.(agent);
    expect(probe).toHaveBeenCalledTimes(1);
    pending.resolve(null);
    await running;
    expect(indexer.getLastError()).toContain("conv_fts");
    await expect.poll(() => indexer.getLastReindexAt()).not.toBeNull();
    expect(probe).toHaveBeenCalledTimes(2);
    expect(readFtsIssues(db.name)).toEqual([]);
  } finally {
    indexer.dispose();
  }
});

it("does not reset either index on probe failure, or accept a result after disposal", async () => {
  const { db, repo } = fixture();
  db.exec("INSERT INTO conv_fts(title) VALUES ('preserved')");
  const health = vi.fn();
  const pending = deferredProbe();
  const probe = vi.fn((_signal: AbortSignal) => pending.promise).mockRejectedValueOnce(new Error("busy"));
  const indexer = new ConversationSearchIndexer({
    db,
    repo,
    fts: { hint: () => historyIndexHint(db), probe },
    onIndexHealth: health,
  });
  await indexer.checkIntegrity("maintenance");
  expect(health).toHaveBeenCalledWith({ code: "fts_repair_failed", detail: "busy" });
  const running = indexer.checkIntegrity("fault");
  await indexer.checkIntegrity("maintenance");
  expect(probe).toHaveBeenCalledTimes(2);
  indexer.dispose();
  expect(probe.mock.calls[1]?.[0].aborted).toBe(true);
  pending.resolve(prepareFtsRepair(db, [{ table: "conv_fts", reason: "corrupt" }]));
  await running;
  expect(health).toHaveBeenCalledTimes(1);
  expect(db.prepare("SELECT count(*) FROM conv_fts WHERE conv_fts MATCH 'preserved'").pluck().get()).toBe(1);
});

it("supersedes an in-flight check on manual reindex and permits retry after a failed reset", async () => {
  const { db, repo } = fixture();
  seedIndex(db);
  const pending = deferredProbe();
  const probe = vi.fn((_signal: AbortSignal) => pending.promise);
  const indexer = new ConversationSearchIndexer({ db, repo, fts: { hint: () => historyIndexHint(db), probe } });
  const old = indexer.checkIntegrity("maintenance");
  db.exec("DROP TABLE conv_fts_aux");
  await expect(indexer.reindexAll()).rejects.toThrow(/conv_fts_aux/);
  expect(probe.mock.calls[0]?.[0].aborted).toBe(true);
  expect(db.prepare("SELECT value FROM host_kv WHERE key = 'history_reindex_needed'").get()).toBeUndefined();
  const repair = prepareFtsRepair(db, readFtsIssues(db.name));
  if (!repair) throw new Error("Expected missing index");
  await indexer.reindexAll(repair);
  db.exec("INSERT INTO conv_fts_aux(aux) VALUES ('newer')");
  pending.resolve(repair);
  await old;
  expect(db.prepare("SELECT count(*) FROM conv_fts_aux WHERE conv_fts_aux MATCH 'newer'").pluck().get()).toBe(1);
  indexer.dispose();
});

it("yields between small interactive batches, traces synchronous work and indexes every row", async () => {
  const { db, repo } = fixture();
  seedAgent(db);
  db.exec("INSERT INTO turns(id, agent_id, idx, status, data) VALUES ('t','a',1,'completed','{}')");
  const put = db.prepare("INSERT INTO items(id,agent_id,turn_id,kind,data) VALUES (?,'a','t','agent_message',?)");
  for (let n = 0; n < 129; n++) {
    const id = `m${n}`;
    put.run(id, JSON.stringify(message(id, "interactivefixture")));
  }
  const labels = new Set<string>();
  const sizes: number[] = [];
  const indexer = new ConversationSearchIndexer({
    db,
    repo,
    hasInteractiveWork: () => true,
    withBlockingCall(label, fn) {
      labels.add(label);
      const result = fn();
      if (label === "history.reindex.read" && Array.isArray(result)) sizes.push(result.length);
      return result;
    },
  });
  try {
    let yielded = false;
    setImmediate(() => {
      yielded = indexer.isReindexing();
    });
    await indexer.reindexAll();
    expect(yielded).toBe(true);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(32);
    expect(labels).toEqual(
      new Set(["history.reindex.reset", "history.reindex.read", "history.reindex.write", "history.reindex.finish"]),
    );
    expect(db.prepare("SELECT count(*) FROM conv_fts WHERE conv_fts MATCH 'interactivefixture'").pluck().get()).toBe(
      129,
    );
    expect(db.prepare("SELECT value FROM host_kv WHERE key = 'history_reindex_needed'").get()).toBeUndefined();
  } finally {
    indexer.dispose();
  }
});

it("resumes a partially committed rebuild on reopen even when the index counts match", async () => {
  const { file, db, repo } = fixture();
  seedAgent(db);
  db.exec(`
    INSERT INTO turns(id, agent_id, idx, status, data) VALUES ('t','a',1,'completed','{}');
    INSERT INTO items(id,agent_id,turn_id,kind,data)
      VALUES ('i','a','t','agent_message','{"id":"i","agentId":"a","turnId":"t","kind":"agent_message","streaming":false,"createdAt":2,"text":"evergreenfixture"}');
  `);
  const indexer = new ConversationSearchIndexer({ db, repo });
  const interrupted = indexer.reindexAll();
  // The first agent batch committed but the item batch has not started.
  indexer.dispose();
  await interrupted;
  const marker = "SELECT value FROM host_kv WHERE key = 'history_reindex_needed'";
  expect(db.prepare(marker).pluck().get()).toBe("1");
  expect(readFtsIssues(file)).toEqual([]);
  db.close();

  const reopened = openDb(file);
  try {
    const next = new ConversationSearchIndexer({
      db: reopened,
      repo: new Repo(reopened, () => ({ unavailable: null, branch: null, primary: true, worktree: false, git: null })),
    });
    try {
      next.startMaintenance(true, 1);
      await expect.poll(() => next.getLastReindexAt()).not.toBeNull();
      expect(reopened.prepare(marker).get()).toBeUndefined();
      expect(
        reopened.prepare("SELECT count(*) FROM conv_fts WHERE conv_fts MATCH 'evergreenfixture'").pluck().get(),
      ).toBe(1);
    } finally {
      next.dispose();
    }
  } finally {
    reopened.close();
  }
});
