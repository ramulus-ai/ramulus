import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Schedule, Turn, WorkRun } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { AutoResumeCoordinator } from "../application/agents/auto-resume.ts";
import { AgentRuntime } from "../application/agents/runtime.ts";
import type { NotificationService } from "../application/notifications.ts";
import type { Db } from "./db.ts";
import type { SchedulingRepo } from "./scheduling.ts";
import { now, openSchedulingFixture } from "./scheduling-fixture.ts";

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const dispose of cleanup.splice(0).reverse()) dispose();
  vi.restoreAllMocks();
});

function fixture(file = ":memory:", clock = () => now) {
  const instance = openSchedulingFixture(file, clock);
  cleanup.push(instance.close);
  return instance;
}

// Count statements and rows crossing the SQLite boundary, separately from
// index access paths reported by EXPLAIN QUERY PLAN.
function traceReads(db: Db) {
  const queries: { sql: string; rows: number; params: unknown[] }[] = [];
  const stmt = db.stmt;
  db.stmt = <P extends unknown[], R>(sql: string) => {
    const statement = stmt<P, R>(sql);
    if (!sql.startsWith("SELECT")) return statement;
    return new Proxy(statement, {
      get(target, key) {
        if (key !== "all" && key !== "get") return Reflect.get(target, key, target);
        return (...params: P) => {
          const result = target[key](...params);
          queries.push({ sql, rows: Array.isArray(result) ? result.length : Number(result !== undefined), params });
          return result;
        };
      },
    });
  };
  const count = (pattern: RegExp) => queries.filter((q) => pattern.test(q.sql)).reduce((n, q) => n + q.rows, 0);
  const plans = (pattern = /./) =>
    [...new Map(queries.filter((q) => pattern.test(q.sql)).map((q) => [q.sql, q.params]))].flatMap(([sql, params]) =>
      db
        .prepare<unknown[], { detail: string }>(`EXPLAIN QUERY PLAN ${sql}`)
        .all(...params)
        .map((r) => r.detail),
    );
  return { queries, count, plans };
}

// A non-deterministic predicate on rowid runs inside the index loop, before
// residual filters and LIMIT. Keep the original search terms and partial index
// predicates intact. traceReads separately explains the unmodified statements.
function traceCandidates(db: Db) {
  const visits = { deadline: 0, due: 0, probe: 0, candidates: 0, conflict: 0, queue: 0 };
  db.function("visit_candidate", (kind: keyof typeof visits, _rowid: number) => {
    visits[kind]++;
    return 1;
  });
  const stmt = db.stmt;
  db.stmt = <P extends unknown[], R>(sql: string) => {
    let kind: keyof typeof visits | undefined;
    if (sql.startsWith("SELECT next_at FROM schedules")) kind = "deadline";
    if (sql.startsWith("SELECT id FROM schedules")) kind = "due";
    if (sql.startsWith("SELECT rowid FROM work_runs")) kind = "probe";
    if (sql.startsWith("SELECT id, schedule_id, agent_id FROM work_runs")) kind = "candidates";
    if (sql.startsWith("SELECT 1 FROM work_runs")) kind = "conflict";
    if (sql.startsWith("SELECT id FROM work_runs INDEXED BY work_runs_pending")) kind = "queue";
    return stmt<P, R>(kind ? sql.replace(/\bWHERE\b/, `WHERE visit_candidate('${kind}', rowid) AND`) : sql);
  };
  return visits;
}

function plan(id: string, target: Schedule["target"] = { kind: "agent", agentId: id, text: "scheduled" }): Schedule {
  return {
    id,
    title: id,
    workspaceId: "ws",
    target,
    timeZone: "UTC",
    cadence: { kind: "hourly", minute: 0 },
    missedPolicy: "skip",
    enabled: true,
    executionAuthorized: true,
    revision: 1,
    calendarVersion: 1,
    nextAt: now,
    createdAt: now - 60_000,
    updatedAt: now,
    deletedAt: null,
  };
}

function seedAgents(db: Db, count: number) {
  db.prepare(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n < ?)
    INSERT INTO agents (id,workspace_id,executor,data)
    SELECT 'a'||n,'ws','fake',json_object('id','a'||n,'executor','fake','workspaceId','ws','createdAt',n,
      'updatedAt',n,'title','Agent '||n,'state','idle','archived',json('false'),
      'nativeRef',json_object('executor','fake','nativeId','session'||n)) FROM ids`).run(count);
}

it("hydrates only 51 bodies for 30,000 rows, with indexed group seeks and the original tie ordering", () => {
  const { db, store } = fixture();
  const reference = db.prepare<[], { id: string }>(`SELECT id FROM (
    SELECT id,created_at,pending,row_number() OVER (
      PARTITION BY schedule_id,workspace_id,companion_id ORDER BY created_at DESC,id DESC) AS pos
    FROM work_runs) WHERE pos <= 50 OR pending = 1 ORDER BY created_at DESC,id`);
  db.exec(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<30000)
    INSERT INTO work_runs(id,workspace_id,pending,created_at,data)
    SELECT 'r'||n,'ws',n IN (1,30000),n,json_object('run',json_object('id','r'||n)) FROM ids;`);
  const trace = traceReads(db);
  const rows = store.recentRuns();
  expect(rows).toEqual(reference.all());
  expect(rows).toHaveLength(51);
  expect(trace.count(/^SELECT data FROM work_runs/)).toBe(51);
  expect(trace.count(/^SELECT id FROM work_runs/)).toBe(50);
  expect(trace.queries.some((q) => /row_number/i.test(q.sql))).toBe(false);
  const plans = trace.plans();
  expect(plans.some((p) => p.includes("COVERING INDEX work_runs_sched_ws_companion_created"))).toBe(true);
  expect(plans.some((p) => p.includes("work_runs_pending"))).toBe(true);
  expect(plans.some((p) => p.includes("SEARCH work_runs USING INDEX sqlite_autoindex_work_runs_1"))).toBe(true);
  if (process.env.RAMULUS_TEST_COUNTS) console.info("recent runs", { bodies: rows.length, plans });
  db.exec(`INSERT INTO companions(companion_id,slug,status,workspace_path,updated_at,data)
    VALUES ('c1','c1','active','/c1',0,'{}'),('c2','c2','active','/c2',0,'{}');
    INSERT INTO schedules(id, workspace_id,is_deleted,data) VALUES ('s1','ws',0,'{}'),('s2','other',0,'{}');`);
  const insert = db.prepare(`INSERT INTO work_runs(id,workspace_id,companion_id,schedule_id,pending,created_at,data)
    VALUES(?,?,?,?,?,30000,?)`);
  db.transaction(() => {
    for (const workspace of [null, "ws", "other"])
      for (const companion of [null, "c1", "c2"]) {
        if (!workspace && !companion) continue;
        for (const schedule of [null, "s1", "s2"])
          for (let i = 0; i < 65; i++) {
            const id = [workspace, companion, schedule, i].join("-");
            insert.run(
              id,
              workspace,
              companion,
              schedule,
              Number(i === 0 || i === 62),
              JSON.stringify({ run: { id } }),
            );
          }
      }
  })();
  expect(store.recentRuns()).toEqual(reference.all());
});

it("polls the same next enabled plan 100 times, including edits, revocation and a due instant", () => {
  let time = now - 4000;
  const dir = mkdtempSync(join(tmpdir(), "scheduler-poll-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "host.db");
  const { store, db, scheduler } = fixture(file, () => time);
  const { store: writer } = fixture(file, () => time);
  const full = vi.spyOn(store, "schedules");
  const polls = vi.spyOn(store, "nextScheduleAt");
  const trace = traceReads(db);
  const readReference = () => {
    const times = writer
      .schedules()
      .filter((s) => s.enabled && s.executionAuthorized && s.deletedAt === null && s.nextAt !== null)
      .map((s) => s.nextAt ?? Infinity);
    return times.length ? Math.min(...times) : null;
  };
  const write = (schedule: Schedule) =>
    writer.write(() => writer.saveSchedule({ schedule, executionGrantId: "grant", processedThroughAt: null }));
  let expected: number | null = null;
  for (let i = 0; i < 100; i++) {
    time = now + (i - 40) * 100;
    if (i === 10) write({ ...plan("paused"), enabled: false, nextAt: now - 1 });
    if (i === 20) write({ ...plan("later"), nextAt: now + 5000 });
    if (i === 40) write({ ...plan("due"), nextAt: time });
    if (i === 60) write({ ...plan("due"), deletedAt: now, nextAt: null });
    if (i === 80) write({ ...plan("later"), nextAt: time, executionAuthorized: false, revision: 3 });
    if (i % 10 === 0) expected = readReference();
    if (i === 30) {
      // A poll racing an uncommitted update sees the old deadline. The first
      // poll after commit must see the new one without a local event.
      writer.write(() => {
        write({ ...plan("later"), nextAt: now + 1000, revision: 2 });
        expect(scheduler.nextScheduleAt()).toBe(expected);
      });
      expected = readReference();
    } else expect(scheduler.nextScheduleAt()).toBe(expected);
  }
  expect(full).not.toHaveBeenCalled();
  expect(trace.count(/^SELECT data FROM schedules/)).toBe(0);
  expect(polls).toHaveBeenCalledTimes(100);
  expect(polls.mock.results.filter((result) => result.value !== null)).toHaveLength(60);
  const reads = trace.queries.filter((q) => q.sql.startsWith("SELECT next_at"));
  expect(reads).toHaveLength(7); // Initial read plus six committed changes.
  expect(trace.plans(/^SELECT next_at/)).toEqual([
    expect.stringContaining("SEARCH schedules USING INDEX schedules_due"),
  ]);
  if (process.env.RAMULUS_TEST_COUNTS)
    console.info("next schedule", {
      polls: polls.mock.calls.length,
      reads: reads.length,
      rows: trace.count(/^SELECT next_at/),
    });
});

it("skips a legacy inactive prefix across polls and excludes it from claim transactions", () => {
  const { db, store, scheduler, launches } = fixture();
  seedAgents(db, 1);
  const stale = { schedule: plan("old"), executionGrantId: "grant", processedThroughAt: null };
  db.prepare(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<2000)
    INSERT INTO schedules(id,workspace_id,next_at,is_deleted,data)
    SELECT 'old-'||n,'ws',? - n,0,CASE n % 4
      WHEN 0 THEN json_set(?, '$.schedule.enabled', 0)
      WHEN 1 THEN json_set(?, '$.schedule.executionAuthorized', 0)
      WHEN 2 THEN json_set(?, '$.executionGrantId', NULL)
      ELSE '{' END FROM ids`).run(now, JSON.stringify(stale), JSON.stringify(stale), JSON.stringify(stale));
  const visits = traceCandidates(db);
  for (let i = 0; i < 100; i++) expect(scheduler.nextScheduleAt()).toBeNull();
  expect(visits.deadline).toBe(2000);
  const save = (nextAt: number) => store.saveSchedule({ ...stale, schedule: { ...plan("a1"), nextAt } });
  store.write(() => save(now));
  const activity = db.prepare("UPDATE agents SET updated_at = ? WHERE id = 'a1'");
  for (let i = 0; i < 100; i++) {
    activity.run(now + i);
    expect(scheduler.nextScheduleAt()).toBe(now);
  }
  expect(visits.deadline).toBe(4001);
  expect(() =>
    store.write(() => {
      save(now - 5000);
      expect(scheduler.nextScheduleAt()).toBe(now - 5000);
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  expect(scheduler.nextScheduleAt()).toBe(now);
  const writes = vi.spyOn(store, "write");
  scheduler.tick();
  expect(writes).toHaveBeenCalledTimes(1);
  expect(launches).toEqual(["a1"]);
  expect(visits.due).toBe(2001);
  if (process.env.RAMULUS_TEST_COUNTS) console.info("legacy schedule candidates", visits);
});

it("admits 100 simultaneous plans once with per-key conflicts and a single queue pass", () => {
  const { store, db, scheduler, launches } = fixture();
  seedAgents(db, 100);
  store.write(() => {
    for (let i = 1; i <= 100; i++) {
      const target =
        i > 98
          ? ({
              kind: "new",
              executor: "fake",
              permissionMode: "ask",
              model: null,
              effort: null,
              text: "scheduled",
            } as const)
          : ({ kind: "agent", agentId: `a${i}`, text: "scheduled" } as const);
      const schedule = plan(`s${i}`, target);
      if (i === 1) schedule.timeZone = "America/New_York";
      if (i === 2) {
        schedule.timeZone = "Asia/Kathmandu";
        schedule.cadence = { kind: "hourly", minute: 45 };
      }
      store.saveSchedule({ schedule, executionGrantId: "grant", processedThroughAt: null });
    }
  });
  const visits = traceCandidates(db);
  const trace = traceReads(db);
  const writes = vi.spyOn(store, "write");
  const live = vi.spyOn(store, "liveRuns");
  const plans = vi.spyOn(store, "schedules");
  const queue = vi.spyOn(store, "queuedRunIds");
  scheduler.tick();
  expect(launches).toHaveLength(100);
  expect(new Set(launches).size).toBe(100);
  expect(writes).toHaveBeenCalledTimes(100);
  expect(queue).toHaveBeenCalledTimes(1);
  expect(live).not.toHaveBeenCalled();
  expect(plans.mock.calls.length).toBeLessThanOrEqual(1);
  const conflicts = trace.queries.filter((q) => q.sql.startsWith("SELECT 1 FROM work_runs"));
  expect(trace.count(/FROM schedules/)).toBeLessThanOrEqual(300);
  expect(trace.count(/FROM work_runs/)).toBeLessThanOrEqual(100);
  expect(conflicts).toHaveLength(198);
  expect(conflicts.every((q) => q.rows === 0)).toBe(true);
  expect(visits).toEqual({ deadline: 0, due: 100, probe: 0, candidates: 0, conflict: 0, queue: 100 });
  expect(trace.plans(/^SELECT id FROM schedules/)).toContainEqual(
    expect.stringContaining("SEARCH schedules USING INDEX schedules_due"),
  );
  expect(trace.plans(/^SELECT id FROM work_runs/)).toContainEqual(
    expect.stringContaining("SCAN work_runs USING INDEX work_runs_pending"),
  );
  expect(trace.plans(/^SELECT 1 FROM work_runs/)).toEqual(
    expect.arrayContaining([
      expect.stringContaining("SEARCH work_runs USING COVERING INDEX work_runs_pending_schedule (schedule_id=?)"),
      expect.stringContaining("SEARCH work_runs USING COVERING INDEX work_runs_pending_agent (agent_id=?)"),
    ]),
  );
  if (process.env.RAMULUS_TEST_COUNTS)
    console.info("due plans", {
      visits,
      commits: writes.mock.calls.length,
      planRows: trace.count(/FROM schedules/),
      runRows: trace.count(/FROM work_runs/),
      plans: trace.plans().filter((p) => p.includes("work_runs") || p.includes("schedules")),
    });
  scheduler.tick();
  expect(launches).toHaveLength(100);
  const runs = store.recentRuns();
  expect(runs).toHaveLength(100);
  expect(runs.every((r) => r.status === "starting" && r.scheduledAt === now)).toBe(true);
  expect(runs.find((r) => r.scheduleId === "s1")).toMatchObject({
    scheduledLocalTime: "2026-12-14T04:00",
    utcOffsetMinutes: -300,
  });
  expect(runs.find((r) => r.scheduleId === "s2")).toMatchObject({
    scheduledLocalTime: "2026-12-14T14:45",
    utcOffsetMinutes: 345,
  });
  expect(scheduler.nextScheduleAt()).toBe(now + 3_600_000);
  const id = "s1";
  store.write(() => {
    scheduler.changePlan({ type: "schedule.run", scheduleId: id, revision: 1, commandId: "duplicate" }, null);
    store.saveSchedule({
      schedule: plan("same-agent", { kind: "agent", agentId: "a1", text: "again" }),
      executionGrantId: "grant",
      processedThroughAt: null,
    });
  });
  scheduler.tick();
  expect(launches).toHaveLength(100);
  expect(
    store
      .recentRuns()
      .filter((r) => r.status === "rejected" || r.status === "skipped")
      .map((r) => r.status)
      .sort(),
  ).toEqual(["rejected", "skipped"]);
});

function saveQueued(
  store: SchedulingRepo,
  id: string,
  agentId: string,
  authorityId: string,
  trigger: "automatic" | "interactive",
  scheduleId: string | null = null,
) {
  store.saveRun({
    authorityId,
    executionGrantId: scheduleId ? "grant" : null,
    expiresAt: null,
    work: {
      agentId,
      workspaceId: "ws",
      executor: "fake",
      command: { type: "agent.send", commandId: id, agentId, text: id, mentions: [], mode: "queue" },
    },
    run: {
      id,
      workspaceId: "ws",
      agentId,
      status: "queued",
      trigger,
      revision: 1,
      title: id,
      createdAt: now,
      turnId: null,
      scheduleId,
      scheduleRevision: scheduleId ? 1 : null,
      scheduledAt: null,
      scheduledLocalTime: null,
      timeZone: null,
      utcOffsetMinutes: null,
      missedThroughAt: null,
      admittedAt: null,
      dispatchAt: null,
      startedAt: null,
      endedAt: null,
      releasedAt: null,
      reason: null,
      commandId: id,
    },
  });
}

it("updates only the affected run keys and still moves a claim atomically", () => {
  const { db, store, repo } = fixture();
  seedAgents(db, 2);
  db.exec(`INSERT INTO turns(id,agent_id,idx,status,data) VALUES
    ('t1','a1',1,'running','{}'), ('t2','a2',1,'running','{}')`);
  store.write(() => saveQueued(store, "q", "a1", "allowed", "interactive"));
  // UPDATE OF observes the SET list even if SQLite writes back the same value.
  const touched: string[] = [];
  db.function("touch_key", (key: string) => touched.push(key));
  for (const key of ["agent_id", "turn_id", "pending"]) {
    db.exec(`CREATE TEMP TRIGGER touch_${key} AFTER UPDATE OF ${key} ON work_runs
      BEGIN SELECT touch_key('${key}'); END`);
  }
  const events: string[] = [];
  const unsubscribe = repo.subscribe((e) => {
    if (e.type === "run.upserted") events.push(e.run.status);
  });
  const change = (patch: Partial<WorkRun>) => {
    const current = store.run("q");
    if (!current) throw new Error("Missing run");
    const run = { ...current.run, ...patch, revision: current.run.revision + 1 };
    store.write(() => store.saveRun({ ...current, run }));
    return touched.splice(0).sort();
  };
  expect(change({ status: "starting", turnId: "t1" })).toEqual(["turn_id"]);
  expect(change({ dispatchAt: now })).toEqual([]);
  expect(change({ status: "running" })).toEqual([]);
  expect(store.hasRunConflict("a1", null, "queued")).toBe(true);
  expect(() =>
    store.write(() => {
      change({ agentId: "a2", turnId: "t2" });
      expect(store.hasRunConflict("a1", null, "new")).toBe(false);
      expect(store.hasRunConflict("a2", null, "queued")).toBe(true);
      throw new Error("rollback move");
    }),
  ).toThrow("rollback move");
  expect(store.runForTurn("t2")).toBeNull();
  expect(store.runForTurn("t1")?.run.status).toBe("running");
  change({ agentId: "a2", turnId: "t2" });
  expect(store.runForTurn("t1")).toBeNull();
  expect(store.runForTurn("t2")?.run.agentId).toBe("a2");
  expect(change({ status: "unknown" })).toEqual([]);
  expect(store.hasRunConflict("a2", null, "queued")).toBe(true);
  expect(change({ releasedAt: now })).toEqual(["pending"]);
  expect(store.hasRunConflict("a2", null, "new")).toBe(false);
  change({ status: "queued", releasedAt: null, turnId: null });
  expect(store.hasRunConflict("a2", null, "new")).toBe(true);
  expect(store.hasRunConflict("a2", null, "queued")).toBe(false);
  unsubscribe();
  expect(events).toEqual(["starting", "starting", "running", "running", "unknown", "unknown", "queued"]);
});

it("reopens mixed v35 conflict indexes and blocks every pending status except an exact queued claim", () => {
  const dir = mkdtempSync(join(tmpdir(), "scheduler-index-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "host.db");
  const first = fixture(file);
  seedAgents(first.db, 1);
  first.db.exec(`INSERT INTO schedules(id,workspace_id,is_deleted,data) VALUES ('s','ws',0,'{}');
    INSERT INTO work_runs(id,workspace_id,agent_id,schedule_id,pending,created_at,data) VALUES
      ('agent','ws','a1',NULL,1,1,'{'), ('plan','ws',NULL,'s',1,2,'{}');
    DROP INDEX work_runs_pending_agent;
    DROP INDEX work_runs_pending_schedule;
    CREATE INDEX work_runs_pending_agent ON work_runs(agent_id,
      (CASE WHEN json_valid(data) THEN json_extract(data, '$.run.status') END IS NOT 'queued')) WHERE pending = 1`);
  first.close();
  const { db, store } = fixture(file);
  const definitions = db
    .prepare<[], { sql: string }>(`SELECT sql FROM sqlite_schema
    WHERE name IN ('work_runs_pending_agent','work_runs_pending_schedule') ORDER BY name`)
    .all();
  expect(definitions.map(({ sql }) => sql)).toEqual([
    expect.stringMatching(/WHERE pending = 1$/),
    expect.stringContaining("WHERE pending = 1 AND schedule_id IS NOT NULL"),
  ]);
  const trace = traceReads(db);
  for (const data of [
    "{",
    "{}",
    '{"run":{"status":null}}',
    '{"run":{"status":"Queued"}}',
    '{"run":{"status":"queued"}}',
  ]) {
    db.prepare("UPDATE work_runs SET data = ?").run(data);
    for (const [agent, schedule] of [
      ["a1", null],
      [null, "s"],
    ] as const) {
      expect(store.hasRunConflict(agent, schedule, "new")).toBe(true);
      expect(store.hasRunConflict(agent, schedule, "queued")).toBe(data !== '{"run":{"status":"queued"}}');
    }
  }
  expect(trace.plans(/^SELECT 1 FROM work_runs.*json_valid/)).toEqual(
    expect.arrayContaining([
      expect.stringContaining("work_runs_pending_agent (agent_id=? AND <expr>=?)"),
      expect.stringContaining("work_runs_pending_schedule (schedule_id=? AND <expr>=?)"),
    ]),
  );
  expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
});

it("claims 100 queued runs in order with a long completed history on one plan and Agent", () => {
  const { db, store, scheduler, launches } = fixture();
  seedAgents(db, 100);
  const ids = Array.from({ length: 100 }, (_, i) => `a${i + 1}`);
  store.write(() => {
    for (const id of ids) {
      store.saveSchedule({
        schedule: { ...plan(id), nextAt: now + 3_600_000 },
        executionGrantId: "grant",
        processedThroughAt: null,
      });
    }
  });
  db.exec(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<10000)
    INSERT INTO work_runs(id,workspace_id,agent_id,schedule_id,pending,created_at,data)
    SELECT 'done-'||n,'ws','a1','a1',0,n,
      json_object('run',json_object('id','done-'||n,'status','completed')) FROM ids`);
  store.write(() => {
    for (const id of ids) saveQueued(store, `q-${id}`, id, "allowed", "automatic", id);
  });
  const visits = traceCandidates(db);
  // Positive control. The old key-only lookup returns no driver rows while
  // examining the entire history and the queued run under each key.
  for (const [index, key] of [
    ["work_runs_agent", "agent_id"],
    ["work_runs_sched_ws_created", "schedule_id"],
  ]) {
    const row = db
      .stmt<[string]>(
        `SELECT 1 FROM work_runs INDEXED BY ${index} WHERE ${key} = ? AND pending = 1
         AND CASE WHEN json_valid(data) THEN json_extract(data, '$.run.status') END IS NOT 'queued' LIMIT 1`,
      )
      .get("a1");
    expect(row).toBeUndefined();
  }
  const baseline = visits.conflict;
  expect(baseline).toBe(20_002);
  visits.conflict = 0;
  const trace = traceReads(db);
  const writes = vi.spyOn(store, "write");
  scheduler.tick();
  expect(launches).toEqual(ids);
  expect(writes).toHaveBeenCalledTimes(100);
  expect(visits.queue).toBe(100);
  expect(visits.conflict).toBe(0);
  expect(visits.probe + visits.candidates).toBe(0);
  expect(trace.plans(/^SELECT 1 FROM work_runs.*json_valid/)).toEqual(
    expect.arrayContaining([
      expect.stringContaining("work_runs_pending_agent (agent_id=? AND <expr>=?)"),
      expect.stringContaining("work_runs_pending_schedule (schedule_id=? AND <expr>=?)"),
    ]),
  );
  if (process.env.RAMULUS_TEST_COUNTS)
    console.info("skewed queue", { baseline, visits, commits: writes.mock.calls.length });
  store.write(() => saveQueued(store, "blocked", "a1", "allowed", "automatic", "a1"));
  scheduler.tick();
  expect(launches).toHaveLength(100);
  expect(store.run("blocked")?.run.status).toBe("queued");
});

it.each([
  { queued: false, history: 512 },
  { queued: true, history: 512 },
  // Each key is shorter than the pending set. Repeating even a covering
  // pending probe for every key would dominate these claims.
  { queued: true, history: 128 },
])("shares one pending index across 100 hot keys (queued=$queued, history=$history)", ({ queued, history }) => {
  const { db, store, scheduler, launches } = fixture();
  seedAgents(db, 200);
  const ids = Array.from({ length: 100 }, (_, i) => `a${i + 1}`);
  store.write(() => {
    for (const id of ids) {
      const schedule = plan(id);
      if (queued) schedule.nextAt = now + 3_600_000;
      store.saveSchedule({ schedule, executionGrantId: "grant", processedThroughAt: null });
    }
  });
  // Ten unresolved Agents, ten holds on plans with an old target, and 80
  // unrelated active runs. Keep the blockers older than the failed history.
  db.prepare(`WITH RECURSIVE h(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM h WHERE n < ?)
    INSERT INTO work_runs(id,workspace_id,agent_id,schedule_id,pending,created_at,data)
    SELECT s.id||'-'||n,'ws',s.id,s.id,0,? - n*3600000,
      json_object('run',json_object('status',CASE WHEN n%10=1 THEN 'failed' ELSE 'completed' END))
    FROM schedules s CROSS JOIN h`).run(history, now);
  db.prepare(`WITH RECURSIVE active(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM active WHERE n < 100)
    INSERT INTO work_runs(id,workspace_id,agent_id,schedule_id,pending,created_at,data)
    SELECT 'active-'||n,'ws','a'||(CASE WHEN n%10=1 THEN n ELSE n+100 END),
      CASE WHEN n%10=2 THEN 'a'||n END,1,? + n,
      json_object('run',json_object('status',CASE n%5 WHEN 1 THEN 'unknown' WHEN 2 THEN 'held'
        WHEN 3 THEN 'running' WHEN 4 THEN 'starting' ELSE 'stopping' END,'releasedAt',NULL))
    FROM active`).run(now - 1000 * 3_600_000);
  if (queued)
    store.write(() => {
      for (const id of ids) saveQueued(store, `q-${id}`, id, "allowed", "automatic", id);
    });
  const visits = traceCandidates(db);
  const trace = traceReads(db);
  const writes = vi.spyOn(store, "write");
  scheduler.tick();
  const expected = ids.filter((_, i) => i % 10 >= 2);
  expect(launches).toEqual(queued ? expected : expected.sort());
  expect(writes).toHaveBeenCalledTimes(queued ? 80 : 100);
  expect(visits.queue).toBe(queued ? 200 : 180);
  expect(visits.probe + visits.candidates).toBe(0);
  expect(visits.conflict).toBe(20);
  expect(trace.queries.some((q) => q.sql.startsWith("SELECT id, schedule_id, agent_id"))).toBe(false);
  expect(trace.plans(/^SELECT 1 FROM work_runs/)).not.toContainEqual(expect.stringContaining("SCAN work_runs"));
  const blocked = queued ? "queued" : "skipped";
  expect(
    db
      .prepare("SELECT count(*) AS n FROM work_runs WHERE created_at = ? AND json_extract(data, '$.run.status') = ?")
      .get(now, blocked),
  ).toEqual({ n: 20 });
  if (process.env.RAMULUS_TEST_COUNTS)
    console.info("hot schedule keys", { queued, history, visits, commits: writes.mock.calls.length });
});

it("rechecks pending keys after a move, rollback, failure and another writer's commit", () => {
  const dir = mkdtempSync(join(tmpdir(), "scheduler-conflict-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "host.db");
  const { db, store } = fixture(file);
  const other = fixture(file);
  seedAgents(db, 3);
  db.exec(`WITH RECURSIVE h(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM h WHERE n<256)
    INSERT INTO work_runs(id,workspace_id,agent_id,pending,created_at,data)
    SELECT 'done-'||n,'ws','a1',0,n,'{"run":{"status":"completed"}}' FROM h;
    INSERT INTO work_runs(id,workspace_id,agent_id,pending,created_at,data)
    VALUES ('old','ws','a1',1,0,'{"run":{"status":"unknown","releasedAt":null}}')`);
  const visits = traceCandidates(db);
  const blocked = (id: string) => store.hasRunConflict(id, null, "queued");
  expect(() =>
    store.write(() => {
      db.exec("DELETE FROM work_runs WHERE id = 'old'");
      expect(blocked("a1")).toBe(false);
      throw new Error("rollback before indexing");
    }),
  ).toThrow("rollback before indexing");
  expect(visits.candidates).toBe(0);
  expect(store.write(() => blocked("a1"))).toBe(true);
  expect(visits.conflict).toBe(1);
  expect(() =>
    store.write(() => {
      db.exec("UPDATE work_runs SET agent_id = 'a2' WHERE id = 'old'");
      expect(blocked("a1")).toBe(false);
      expect(blocked("a2")).toBe(true);
      saveQueued(store, "new", "a3", "allowed", "interactive");
      expect(store.hasRunConflict("a3", null, "new")).toBe(true);
      expect(blocked("a3")).toBe(false);
      throw new Error("rollback after indexing");
    }),
  ).toThrow("rollback after indexing");
  expect([blocked("a1"), blocked("a2"), blocked("a3")]).toEqual([true, false, false]);
  db.exec(`UPDATE work_runs SET data='{' WHERE id='old'`);
  expect(blocked("a1")).toBe(true);
  db.exec(`UPDATE work_runs SET pending=0,data='{"run":{"status":"failed"}}' WHERE id='old'`);
  expect(blocked("a1")).toBe(false);
  store.write(() => {
    expect(blocked("a2")).toBe(false);
    other.db.exec(`INSERT INTO work_runs(id,workspace_id,agent_id,pending,created_at,data)
      VALUES ('external','ws','a2',1,0,'{"run":{"status":"held"}}')`);
    expect(blocked("a2")).toBe(false);
  });
  expect(store.write(() => blocked("a2"))).toBe(true);
});

it("keeps a short key range when unrelated pending work is much larger and finds an old unknown", () => {
  const { db, store } = fixture();
  seedAgents(db, 2);
  db.exec(`WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<5000)
    INSERT INTO work_runs(id,workspace_id,agent_id,pending,created_at,data)
    SELECT 'held-'||n,'ws','a2',1,n,'{"run":{"status":"held"}}' FROM ids;
    WITH RECURSIVE ids(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM ids WHERE n<200)
    INSERT INTO work_runs(id,workspace_id,agent_id,pending,created_at,data)
    SELECT 'done-'||n,'ws','a1',0,n,'{"run":{"status":"completed"}}' FROM ids;`);
  const visits = traceCandidates(db);
  expect(store.hasRunConflict("a1", null, "queued")).toBe(false);
  expect(visits.probe + visits.candidates + visits.conflict).toBeLessThan(1000);
  db.exec(`UPDATE work_runs SET pending=1, data='{"run":{"status":"unknown","releasedAt":null}}'
    WHERE id='done-100'`);
  expect(store.hasRunConflict("a1", null, "queued")).toBe(true);
  expect(visits.probe + visits.candidates + visits.conflict).toBeLessThan(2000);
});

it("seeks past unrelated blockers and many queued entries without re-reading history", async () => {
  const { db, store } = fixture();
  seedAgents(db, 2);
  db.exec(`WITH RECURSIVE h(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM h WHERE n<256)
    INSERT INTO work_runs(id,workspace_id,agent_id,pending,created_at,data)
    SELECT 'old-'||n,'ws','a1',0,n,'{"run":{"status":"completed"}}' FROM h`);
  const trace = traceReads(db);
  const blocked = () => store.hasRunConflict("a1", null, "queued");
  expect(blocked()).toBe(false);
  db.exec(`WITH RECURSIVE h(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM h WHERE n<8192)
    INSERT INTO work_runs(id,workspace_id,agent_id,pending,created_at,data)
    SELECT 'other-'||n,'ws','a2',1,n,'{"run":{"status":"held"}}' FROM h;
    UPDATE work_runs SET pending=1, data='{"run":{"status":"running"}}' WHERE id='old-256'`);
  expect(blocked()).toBe(true);
  db.exec("DELETE FROM work_runs WHERE agent_id='a2'");
  await Promise.resolve();
  expect(blocked()).toBe(true);
  db.exec(`UPDATE work_runs SET data='{"run":{"status":"queued"}}',pending=1 WHERE agent_id='a1'`);
  const visits = traceCandidates(db);
  for (let i = 0; i < 100; ++i) expect(blocked()).toBe(false);
  expect(visits.conflict).toBe(0);
  // A non-UTF-8 key cannot safely round-trip through a JS candidate list.
  db.exec(`INSERT INTO work_runs(id,workspace_id,agent_id,pending,created_at,data)
    VALUES(CAST(X'80' AS TEXT),'ws','a1',1,0,'{"run":{"status":"held"}}')`);
  expect(store.write(blocked)).toBe(true);
  expect(visits.conflict).toBe(1);
  expect(trace.plans(/^SELECT 1 FROM work_runs/)).toContainEqual(
    expect.stringContaining("work_runs_pending_agent (agent_id=? AND <expr>=?)"),
  );
});

it("wakes once for work queued by a subscriber after the current admission pass began", async () => {
  const { db, repo, store, scheduler, launches } = fixture();
  seedAgents(db, 2);
  scheduler.start();
  await Promise.resolve();
  const queue = vi.spyOn(store, "queuedRunIds");
  const unsubscribe = repo.subscribe((event) => {
    if (event.type === "run.upserted" && event.run.id === "first" && event.run.status === "starting")
      store.write(() => saveQueued(store, "second", "a2", "allowed", "automatic"));
  });
  store.write(() => saveQueued(store, "first", "a1", "allowed", "automatic"));
  await Promise.resolve();
  await Promise.resolve();
  unsubscribe();
  expect(launches).toEqual(["a1", "a2"]);
  expect(queue).toHaveBeenCalledTimes(2);
});

it("reopens an interrupted batch, holds interactive work and rechecks revoked and cancelled queue entries", () => {
  const dir = mkdtempSync(join(tmpdir(), "scheduler-read-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "host.db");
  const first = fixture(path);
  seedAgents(first.db, 6);
  first.store.write(() => {
    for (const id of ["a1", "a2"])
      first.store.saveSchedule({ schedule: plan(id), executionGrantId: "grant", processedThroughAt: null });
  });
  // Stop after the first committed occurrence, before the second is admitted.
  const shutdown = first.repo.subscribe((e) => {
    if (e.type === "schedule.upserted" && e.schedule.id === "a1") {
      first.scheduler.close();
    }
  });
  first.scheduler.tick();
  shutdown();
  expect(first.launches).toEqual(["a1"]);
  first.close();
  const second = fixture(path);
  const { scheduler, store, launches } = second;
  scheduler.tick();
  expect(launches).toEqual(["a2"]);
  expect(store.recentRuns().filter((r) => r.scheduledAt === now)).toHaveLength(2);
  store.write(() => {
    for (const [i, authorityId] of ["allowed", "revoked", "allowed", "allowed"].entries()) {
      const id = `q${i}`;
      const agentId = `a${i + 3}`;
      saveQueued(store, id, agentId, authorityId, i === 3 ? "interactive" : "automatic");
    }
  });
  scheduler.start();
  expect(scheduler.heldRunForAgent("a6")?.run.id).toBe("q3");
  expect(scheduler.resumeHeldRun("q3")).toBe(true);
  const unsub = second.repo.subscribe((e) => {
    if (e.type === "run.upserted" && e.run.id === "q0" && e.run.status === "starting") {
      store.write(() =>
        scheduler.changeRun({ type: "workRun.cancel", runId: "q2", revision: 1, commandId: "cancel" }, null),
      );
    }
  });
  scheduler.tick();
  unsub();
  expect(launches).toEqual(["a2", "a3", "a6"]);
  expect(["q0", "q1", "q2", "q3"].map((id) => store.run(id)?.run.status)).toEqual([
    "starting",
    "rejected",
    "cancelled",
    "starting",
  ]);
  scheduler.tick();
  expect(launches).toHaveLength(3);
});

it("recovers a committed WAL prefix after a writer dies inside the next claim", { timeout: 20_000 }, () => {
  const dir = mkdtempSync(join(tmpdir(), "scheduler-wal-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "host.db");
  const first = fixture(file);
  seedAgents(first.db, 4);
  first.store.write(() => {
    for (const id of ["a1", "a2", "a3", "a4"])
      first.store.saveSchedule({ schedule: plan(id), executionGrantId: "grant", processedThroughAt: null });
  });
  first.close();
  const baseline = readFileSync(file);

  // The child owns the only connection. Persist a dispatch marker for the first
  // claim, leave the second unsent, then die before the third transaction commits.
  const moduleUrl = new URL("./scheduling-fixture.ts", import.meta.url);
  const writer = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import { writeSync } from "node:fs";
    import { openSchedulingFixture } from ${JSON.stringify(moduleUrl.href)};
    const { db, repo, store, scheduler } = openSchedulingFixture("host.db");
    db.pragma("wal_autocheckpoint = 0");
    repo.subscribe(event => {
      if (event.type === "run.upserted" && event.run.agentId === "a1" && event.run.dispatchAt === null)
        store.write(() => scheduler.dispatching(event.run.turnId));
    });
    const save = store.saveSchedule.bind(store);
    store.saveSchedule = record => {
      save(record);
      if (record.schedule.id === "a3" && db.inTransaction) {
        writeSync(1, "third claim");
        process.kill(process.pid, "SIGKILL");
      }
    };
    scheduler.tick();
  `,
    ],
    {
      cwd: dir,
      encoding: "utf8",
      timeout: 15_000,
      killSignal: "SIGKILL",
      env: { HOME: dir, USERPROFILE: dir, TMPDIR: dir, TEMP: dir, TMP: dir, SystemRoot: process.env.SystemRoot },
    },
  );
  expect(writer.error).toBeUndefined();
  expect(writer.stdout, writer.stderr).toBe("third claim");
  if (process.platform !== "win32") expect(writer.signal).toBe("SIGKILL");
  else expect(writer.status).not.toBe(0);
  expect(statSync(`${file}-wal`).size).toBeGreaterThan(32);
  expect(readFileSync(file).equals(baseline)).toBe(true);

  const { db, repo, store, scheduler, executors, launches } = fixture(file);
  expect(db.pragma("quick_check", { simple: true })).toBe("ok");
  expect(store.dueScheduleIds(now)).toEqual(["a3", "a4"]);
  expect(
    repo
      .runningTurns()
      .map((t) => t.agentId)
      .sort(),
  ).toEqual(["a1", "a2"]);
  const recovery = new AgentRuntime(repo, executors, { now: () => now });
  recovery.attachScheduling(scheduler);
  recovery.recover();
  scheduler.start();
  scheduler.tick();
  scheduler.tick();
  expect(launches).toEqual(["a3", "a4"]);
  const runs = store.recentRuns().sort((a, b) => String(a.scheduleId).localeCompare(String(b.scheduleId)));
  expect(runs.map((r) => [r.scheduleId, r.scheduledAt, r.status])).toEqual([
    ["a1", now, "unknown"],
    ["a2", now, "interrupted"],
    ["a3", now, "starting"],
    ["a4", now, "starting"],
  ]);
  expect(runs.every((r) => r.scheduleId && store.schedule(r.scheduleId)?.processedThroughAt === now)).toBe(true);
  expect(scheduler.nextScheduleAt()).toBe(now + 3_600_000);
  expect(repo.latestTurn("a1")?.interruptionKind).toBe("host_crash");

  // At the same instant, a new run for this Agent must wait for explicit release.
  store.write(() => saveQueued(store, "waiting", "a1", "allowed", "automatic"));
  scheduler.tick();
  expect(store.run("waiting")?.run.status).toBe("queued");
  const unknown = runs[0];
  if (!unknown) throw new Error("Expected the dispatched run");
  store.write(() =>
    scheduler.changeRun(
      {
        type: "workRun.release",
        runId: unknown.id,
        revision: unknown.revision,
        commandId: "reviewed",
      },
      null,
    ),
  );
  scheduler.tick();
  expect(launches).toEqual(["a3", "a4", "a1"]);
  expect(store.run("waiting")?.run.status).toBe("starting");
});

it("rechecks plan and Agent locks when a subscriber adds work and revokes another plan at the same instant", async () => {
  const { db, store, scheduler, repo, launches } = fixture();
  seedAgents(db, 5);
  scheduler.start();
  await Promise.resolve();
  const save = (id: string) =>
    store.saveSchedule({ schedule: plan(id), executionGrantId: "grant", processedThroughAt: null });
  const unsubscribe = repo.subscribe((event) => {
    if (event.type !== "schedule.upserted" || event.schedule.id !== "a1" || event.schedule.nextAt === now) return;
    store.write(() => {
      scheduler.changePlan(
        { type: "schedule.setExecution", scheduleId: "a2", revision: 1, commandId: "revoke", allowed: false },
        null,
      );
      saveQueued(store, "same-agent", "a1", "allowed", "automatic");
      saveQueued(store, "same-plan", "a1", "allowed", "automatic", "a1");
      saveQueued(store, "independent", "a4", "allowed", "automatic");
    });
  });
  const trace = traceReads(db);
  store.write(() => {
    save("a1");
    save("a2");
    // A stale persisted grant id must never overrule explicit revocation.
    store.saveSchedule({
      schedule: { ...plan("a5"), executionAuthorized: false },
      executionGrantId: "grant",
      processedThroughAt: null,
    });
    saveQueued(store, "stale-grant", "a5", "allowed", "automatic", "a5");
  });
  await Promise.resolve();
  await Promise.resolve();
  unsubscribe();
  expect(launches).toEqual(["a1", "a4"]);
  expect(store.schedule("a2")?.executionGrantId).toBeNull();
  expect(store.recentRuns().some((r) => r.scheduleId === "a2")).toBe(false);
  expect(["same-agent", "same-plan", "independent", "stale-grant"].map((id) => store.run(id)?.run.status)).toEqual([
    "queued",
    "queued",
    "starting",
    "rejected",
  ]);
  expect(() =>
    store.write(() =>
      scheduler.changePlan(
        {
          type: "schedule.run",
          scheduleId: "a5",
          revision: 1,
          commandId: "manual",
        },
        null,
      ),
    ),
  ).toThrowError(expect.objectContaining({ code: "schedule_disabled" }));
  expect(trace.plans(/^SELECT 1 FROM work_runs.*json_valid/)).toEqual(
    expect.arrayContaining([
      expect.stringContaining("work_runs_pending_agent (agent_id=? AND <expr>=?)"),
      expect.stringContaining("work_runs_pending_schedule (schedule_id=? AND <expr>=?)"),
    ]),
  );
  const turn = repo.latestTurn("a1");
  if (!turn) throw new Error("Missing first turn");
  store.write(() => scheduler.finish({ ...turn, status: "completed", endedAt: now }));
  await Promise.resolve();
  expect(launches).toEqual(["a1", "a4", "a1"]);
  expect(store.run("same-agent")?.run.status).toBe("starting");
  expect(store.run("same-plan")?.run.status).toBe("queued");
  const next = repo.latestTurn("a1");
  if (!next) throw new Error("Missing follow-up turn");
  store.write(() => scheduler.finish({ ...next, status: "completed", endedAt: now }));
  await Promise.resolve();
  expect(launches).toEqual(["a1", "a4", "a1", "a1"]);
  expect(store.run("same-plan")?.run.status).toBe("starting");
});

it("scans 200 × 500 clean turns using one latest-turn query and one pending read on restart and wake", () => {
  const { repo, db, scheduler, store, runtime, executors, states } = fixture();
  seedAgents(db, 200);
  db.exec(`WITH RECURSIVE turns_n(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM turns_n WHERE n<500)
    INSERT INTO turns(id,agent_id,idx,status,data) SELECT a.id||'-'||n,a.id,n,'completed',
      json_object('id',a.id||'-'||n,'agentId',a.id,'status','completed','index',n,'startedAt',1,'endedAt',2,'message',NULL)
      FROM agents a CROSS JOIN turns_n`);
  const allTurns = vi.spyOn(repo, "turns");
  const held = vi.spyOn(scheduler, "heldRunForAgent");
  const live = vi.spyOn(store, "liveRuns");
  const attempts = vi.spyOn(repo, "autoResumeAttempts");
  const trace = traceReads(db);
  const coordinator = new AutoResumeCoordinator({
    repo,
    scheduler,
    runtime,
    executors,
    notifications: { record: vi.fn() } as unknown as NotificationService,
    hostId: "host",
    now: () => now,
    overrides: { clockDriftCheckMs: 0, graceDelayMs: 60_000 },
  });
  cleanup.push(() => coordinator.close());
  const start = performance.now();
  coordinator.onHostStarted();
  expect(coordinator.onPowerResume()).toEqual({ woken: 0, scheduled: 0 });
  const duration = performance.now() - start;
  expect(trace.count(/FROM json_each\(\?\) a/)).toBe(400);
  expect(states).toEqual([]);
  expect(allTurns).not.toHaveBeenCalled();
  expect(held).not.toHaveBeenCalled();
  expect(live).toHaveBeenCalledTimes(2);
  expect(attempts).not.toHaveBeenCalled();
  if (process.env.RAMULUS_TEST_COUNTS)
    console.info("resume", {
      duration,
      latest: trace.count(/FROM json_each\(\?\) a/),
      pending: live.mock.calls.length,
    });
  const interrupt = (id: string, extra: Partial<Turn> = {}) => {
    const turn = {
      id: `${id}-500`,
      agentId: id,
      index: 500,
      status: "interrupted",
      startedAt: now - 40_000,
      endedAt: now,
      message: null,
      interruptionKind: "host_restart",
      nativeDispatched: false,
      ...extra,
    };
    db.prepare("UPDATE turns SET status=?, data=? WHERE id=?").run(turn.status, JSON.stringify(turn), turn.id);
  };
  for (let i = 1; i <= 7; i++) interrupt(`a${i}`);
  interrupt("a3", { endedAt: now - 10_000_000 });
  interrupt("a4", { interruptionKind: "user_stop" });
  interrupt("a5", { interruptedWaitingForHuman: true });
  interrupt("a8", { origin: "auto_resume", autoResumeOfTurnId: "a8-498", autoResumeAttempt: 2 });
  db.exec(`UPDATE agents SET archived=1, data=json_set(data,'$.archived',1) WHERE id='a6';
    UPDATE agents SET data=json_set(data,'$.nativeSubagent',json_object('id','child')) WHERE id='a7';
    UPDATE turns SET data=json_set(data,'$.autoResumeOfTurnId','a8-498') WHERE id='a8-499';
    INSERT INTO assignments(id,coordination_id,created_at,data) VALUES ('child','coord',0,
      '{"fromAgent":{"hostId":"host","agentId":"a2"},"toAgent":{"hostId":"host","agentId":"a1"},"status":"running"}');
    INSERT INTO work_runs(id,workspace_id,agent_id,pending,created_at,data)
      VALUES('held','ws','a9',1,0,'{"run":{"id":"held","agentId":"a9","status":"held","trigger":"interactive","createdAt":0}}'),
      ('review','ws','a10',1,0,'{"run":{"id":"review","agentId":"a10","status":"held","trigger":"automatic","scheduleId":"s10","createdAt":0}}');`);
  coordinator.onHostStarted();
  expect(states.map(([id, s]) => [id, s.status, s.reason, s.attempt])).toEqual([
    ["a1", "scheduled", null, 0],
    ["a9", "scheduled", null, 0],
    ["a8", "exhausted", "max_attempts_reached", 2],
    ["a5", "skipped", "awaiting_human", 0],
    ["a2", "scheduled", "waiting_for_child_workers", 0],
  ]);
  expect(attempts.mock.calls.map(([id]) => id)).toEqual(["a1", "a8", "a5", "a2"]);
  expect(held).not.toHaveBeenCalled();
  expect(allTurns).not.toHaveBeenCalled();
  coordinator.onTurnFinished("a1", { status: "completed" } as Turn);
  expect(states.at(-1)).toMatchObject(["a2", { status: "scheduled", reason: null }]);
});

it.each(["waiting", "corrupt at startup", "corrupt before dispatch", "corrupt without a held run"] as const)(
  "rechecks the newest turn before auto-resume (%s)",
  (mode) => {
    const { db, repo, store, runtime, scheduler, executors, states } = fixture();
    seedAgents(db, 1);
    store.write(() => {
      if (mode !== "corrupt without a held run") saveQueued(store, "held", "a1", "allowed", "interactive");
      repo.saveTurn({
        id: "interrupted",
        agentId: "a1",
        index: 1,
        status: "interrupted",
        startedAt: now - 40_000,
        endedAt: now,
        nativeDispatched: false,
        interruptionKind: "host_restart",
        message: null,
      });
    });
    const corrupt = () =>
      db.exec("INSERT INTO turns(id,agent_id,idx,status,data) VALUES ('broken','a1',2,'completed','{')");
    if (mode === "corrupt at startup" || mode === "corrupt without a held run") corrupt();
    const history = vi.spyOn(repo, "turns");
    const resume = vi.spyOn(scheduler, "resumeHeldRun");
    scheduler.start();
    const coordinator = new AutoResumeCoordinator({
      repo,
      scheduler,
      runtime,
      executors,
      notifications: { record: vi.fn() } as unknown as NotificationService,
      hostId: "host",
      now: () => now,
      overrides: { clockDriftCheckMs: 0, graceDelayMs: 60_000 },
    });
    cleanup.push(() => coordinator.close());
    coordinator.onHostStarted();
    if (mode === "waiting" || mode === "corrupt before dispatch") {
      expect(states.at(-1)?.[1]).toMatchObject({ rootTurnId: "interrupted", status: "scheduled" });
      if (mode === "waiting")
        db.exec(
          "UPDATE turns SET data=json_set(data,'$.interruptedWaitingForHuman',json('true')) WHERE id='interrupted'",
        );
      else corrupt();
      expect(coordinator.triggerNow("a1")).toEqual({ triggered: 1 });
      if (mode === "waiting") expect(states.at(-1)?.[1]).toMatchObject({ status: "skipped", reason: "awaiting_human" });
    } else {
      expect(coordinator.triggerNow("a1")).toEqual({ triggered: 0 });
      expect(states).toEqual([]);
    }
    expect(resume).not.toHaveBeenCalled();
    expect(history).not.toHaveBeenCalled();
    if (mode !== "corrupt without a held run") expect(scheduler.heldRunForAgent("a1")?.run.id).toBe("held");
  },
);
