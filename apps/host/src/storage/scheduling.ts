import { isWorkRunPending, type Schedule, type WorkRun } from "@ramulus/core";
import type { RunRecord, ScheduleRecord, SchedulingStore } from "../application/scheduling/ports.ts";
import type { Db } from "./db.ts";
import type { Repo } from "./repo.ts";
import { type CorruptRowReporter, safeParseStoredJson } from "./safe-json.ts";

export const SCHEDULING_SCHEMA = `
CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  workspace_id TEXT REFERENCES workspaces(id),
  companion_id TEXT REFERENCES companions(companion_id) ON DELETE CASCADE,
  trigger_id TEXT,
  next_at INTEGER,
  is_deleted INTEGER NOT NULL,
  data TEXT NOT NULL,
  CHECK (workspace_id IS NOT NULL OR companion_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS schedules_due ON schedules(next_at) WHERE next_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS schedules_deleted ON schedules(is_deleted);
CREATE INDEX IF NOT EXISTS schedules_companion ON schedules(companion_id) WHERE companion_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS work_runs (
  id TEXT PRIMARY KEY,
  workspace_id TEXT REFERENCES workspaces(id),
  companion_id TEXT REFERENCES companions(companion_id) ON DELETE CASCADE,
  trigger_id TEXT,
  schedule_id TEXT REFERENCES schedules(id),
  scheduled_at INTEGER,
  agent_id TEXT REFERENCES agents(id),
  turn_id TEXT UNIQUE REFERENCES turns(id),
  pending INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL,
  CHECK (workspace_id IS NOT NULL OR companion_id IS NOT NULL),
  UNIQUE (schedule_id, scheduled_at)
);
CREATE INDEX IF NOT EXISTS work_runs_pending ON work_runs(created_at, id) WHERE pending = 1;
CREATE INDEX IF NOT EXISTS work_runs_sched_ws_created ON work_runs(schedule_id, workspace_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS work_runs_sched_ws_companion_created ON work_runs(schedule_id, workspace_id, companion_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS work_runs_workspace ON work_runs(workspace_id);
CREATE INDEX IF NOT EXISTS work_runs_companion ON work_runs(companion_id) WHERE companion_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_runs_agent ON work_runs(agent_id);
CREATE TABLE IF NOT EXISTS follow_up_authorities (
  item_id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE,
  authority_id TEXT
);
`;

type Row = { data: string };
type RunGroup = { schedule_id: string | null; workspace_id: string | null; companion_id: string | null };
const groupKeys = "schedule_id, workspace_id, companion_id";

// A queued entry never blocks the next queued admission. Missing or corrupt
// status must still block. Keep the indexed expression and lookup identical.
const blocksQueue = "CASE WHEN json_valid(data) THEN json_extract(data, '$.run.status') END IS NOT 'queued'";
// Both probes use equality against non-null keys. Older v35 indexes that also
// contain NULL entries serve the same queries and need no rebuild on open.
export const PENDING_RUN_INDEXES = `
CREATE INDEX IF NOT EXISTS work_runs_pending_agent ON work_runs(agent_id, (${blocksQueue})) WHERE pending = 1 AND agent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS work_runs_pending_schedule ON work_runs(schedule_id, (${blocksQueue})) WHERE pending = 1 AND schedule_id IS NOT NULL;
`;

// SQLite maintains indexes for every column in SET, even when the value is
// unchanged. Check the omitted keys against the stored row in the same write.
// Claims normally attach a turn, later transitions only update the body, and
// terminal transitions also remove the run from the pending set.
function runUpdate(run: WorkRun, pending: number): string {
  if (!pending)
    return "pending = 0, data = excluded.data WHERE agent_id IS excluded.agent_id AND turn_id IS excluded.turn_id";
  if (run.status === "starting" && run.dispatchAt === null)
    return "turn_id = excluded.turn_id, data = excluded.data WHERE agent_id IS excluded.agent_id AND pending = 1";
  return "data = excluded.data WHERE agent_id IS excluded.agent_id AND turn_id IS excluded.turn_id AND pending = 1";
}

// Older paused or revoked plans can still have an indexed next_at. Discard
// those before opening a write transaction, then recheck each claim inside it.
const eligibleSchedule = `is_deleted = 0 AND CASE WHEN json_valid(data) THEN
  json_extract(data, '$.schedule.enabled') = 1
  AND json_extract(data, '$.executionGrantId') <> ''
  AND coalesce(json_extract(data, '$.schedule.executionAuthorized'), 1) = 1
  AND json_type(data, '$.schedule.deletedAt') = 'null'
  AND json_extract(data, '$.schedule.nextAt') IS NOT NULL
END`;

// Seek past the entire group in index order. SQLite sorts NULL before text and a
// tuple comparison with NULL would miss groups (including all interactive runs).
function nextRunGroup(db: Db, group: RunGroup): RunGroup | undefined {
  const { schedule_id, workspace_id } = group;
  function next(prefix: string, args: (string | null)[], key: keyof RunGroup) {
    const value = group[key];
    const condition = value === null ? "IS NOT NULL" : "> ?";
    if (value !== null) args.push(value);
    return db
      .stmt<(string | null)[], RunGroup>(
        `SELECT ${groupKeys} FROM work_runs WHERE ${prefix}${key} ${condition} ORDER BY ${groupKeys} LIMIT 1`,
      )
      .get(...args);
  }
  return (
    next("schedule_id IS ? AND workspace_id IS ? AND ", [schedule_id, workspace_id], "companion_id") ??
    next("schedule_id IS ? AND ", [schedule_id], "workspace_id") ??
    next("", [], "schedule_id")
  );
}

function scheduleRecord({ data }: Row, report?: CorruptRowReporter): ScheduleRecord | null {
  const parsed = safeParseStoredJson<ScheduleRecord>(data, "schedules", report);
  return parsed && parsed.schedule ? parsed : null;
}

function runRecord({ data }: Row, report?: CorruptRowReporter): RunRecord | null {
  const parsed = safeParseStoredJson<RunRecord>(data, "work_runs", report);
  return parsed && parsed.run ? parsed : null;
}

export class SchedulingRepo implements SchedulingStore {
  private readonly db: Db;
  private readonly repo: Repo;
  private readonly reportCorruptRow: CorruptRowReporter | undefined;
  private deadline: { revision: number; version: number; at: number | null } | undefined;

  constructor(db: Db, repo: Repo, reportCorruptRow?: CorruptRowReporter) {
    this.db = db;
    this.repo = repo;
    this.reportCorruptRow = reportCorruptRow;
  }

  write<T>(operation: () => T): T {
    return this.repo.write(operation);
  }

  afterCommit(effect: () => void): void {
    this.repo.afterCommit(effect);
  }

  schedules(): Schedule[] {
    const rows = this.db.stmt<[], Row>("SELECT data FROM schedules WHERE is_deleted = 0 ORDER BY rowid").all();
    const out: Schedule[] = [];
    for (const row of rows) {
      const rec = scheduleRecord(row, this.reportCorruptRow);
      if (rec) out.push(rec.schedule);
    }
    return out;
  }

  nextScheduleAt(): number | null {
    // Reuse one committed answer, including an empty result. The schedule
    // revision covers local writes and data_version covers other connections.
    // Never publish (or consult) a result from a transaction that may roll back.
    const revision = this.db.scheduleRevision();
    const version = this.db.inTransaction
      ? undefined
      : this.db.stmt<[], { version: number }>("SELECT data_version AS version FROM pragma_data_version").get()?.version;
    if (this.deadline?.revision === revision && this.deadline.version === version) return this.deadline.at;
    const at =
      this.db
        .stmt<[], { next_at: number }>(
          `SELECT next_at FROM schedules INDEXED BY schedules_due
           WHERE next_at IS NOT NULL AND ${eligibleSchedule} ORDER BY next_at LIMIT 1`,
        )
        .get()?.next_at ?? null;
    if (version !== undefined) this.deadline = { revision, version, at };
    return at;
  }

  schedule(id: string): ScheduleRecord | null {
    const row = this.db.stmt<[string], Row>("SELECT data FROM schedules WHERE id = ?").get(id);
    return row ? scheduleRecord(row, this.reportCorruptRow) : null;
  }

  dueScheduleIds(now: number): string[] {
    return this.db
      .stmt<[number], { id: string }>(
        `SELECT id FROM schedules INDEXED BY schedules_due
         WHERE next_at <= ? AND ${eligibleSchedule} ORDER BY next_at, id`,
      )
      .all(now)
      .map(({ id }) => id);
  }

  saveSchedule(record: ScheduleRecord): void {
    const { schedule } = record;
    const companionId =
      schedule.companionId ?? (schedule.target.kind === "companion_trigger" ? schedule.target.companionId : null);
    const triggerId =
      schedule.triggerId ?? (schedule.target.kind === "companion_trigger" ? schedule.target.triggerId : null);
    this.db
      .stmt<[string, string | null, string | null, string | null, number | null, number, string]>(
        `INSERT INTO schedules (id, workspace_id, companion_id, trigger_id, next_at, is_deleted, data) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         workspace_id = excluded.workspace_id,
         companion_id = excluded.companion_id,
         trigger_id = excluded.trigger_id,
         next_at = excluded.next_at,
         is_deleted = excluded.is_deleted,
         data = excluded.data`,
      )
      .run(
        schedule.id,
        schedule.workspaceId,
        companionId,
        triggerId,
        schedule.nextAt,
        Number(schedule.deletedAt !== null),
        JSON.stringify(record),
      );
    this.repo.schedulingChanged({ type: "schedule.upserted", schedule });
  }

  run(id: string): RunRecord | null {
    const row = this.db.stmt<[string], Row>("SELECT data FROM work_runs WHERE id = ?").get(id);
    return row ? runRecord(row, this.reportCorruptRow) : null;
  }

  runForTurn(turnId: string): RunRecord | null {
    const row = this.db.stmt<[string], Row>("SELECT data FROM work_runs WHERE turn_id = ?").get(turnId);
    return row ? runRecord(row, this.reportCorruptRow) : null;
  }

  liveRuns(): RunRecord[] {
    return this.parseRuns(
      this.db
        .stmt<[], Row>(
          "SELECT data FROM work_runs INDEXED BY work_runs_pending WHERE pending = 1 ORDER BY created_at, rowid",
        )
        .all(),
    );
  }

  liveRunsForSchedule(scheduleId: string): RunRecord[] {
    return this.parseRuns(
      this.db
        .stmt<[string], Row>(
          "SELECT data FROM work_runs WHERE schedule_id = ? AND pending = 1 ORDER BY created_at, rowid",
        )
        .all(scheduleId),
    );
  }

  liveRunsForAgent(agentId: string): RunRecord[] {
    return this.parseRuns(
      this.db
        .stmt<[string], Row>("SELECT data FROM work_runs WHERE agent_id = ? AND pending = 1 ORDER BY created_at, rowid")
        .all(agentId),
    );
  }

  hasRunConflict(agentId: string | null, scheduleId: string | null, admission: "new" | "queued"): boolean {
    // The queue is already ordered. Its own entries must not block each other,
    // but a committed claim, a hold or an unreleased unknown still owns the key.
    const filter = admission === "queued" ? ` AND (${blocksQueue}) = 1` : "";
    const conflict = (key: "schedule_id" | "agent_id", value: string) =>
      !!this.db.stmt<[string]>(`SELECT 1 FROM work_runs WHERE ${key} = ? AND pending = 1${filter} LIMIT 1`).get(value);
    return (
      (scheduleId !== null && conflict("schedule_id", scheduleId)) ||
      (agentId !== null && conflict("agent_id", agentId))
    );
  }

  queuedRunIds(): string[] {
    return this.db
      .stmt<[], { id: string }>(
        `SELECT id FROM work_runs INDEXED BY work_runs_pending WHERE pending = 1
         AND CASE WHEN json_valid(data) THEN json_extract(data, '$.run.status') END = 'queued'
         ORDER BY created_at, rowid`,
      )
      .all()
      .map(({ id }) => id);
  }

  private parseRuns(rows: Row[]): RunRecord[] {
    const out: RunRecord[] = [];
    for (const row of rows) {
      const rec = runRecord(row, this.reportCorruptRow);
      if (rec) out.push(rec);
    }
    return out;
  }

  recentRuns(): WorkRun[] {
    // Both group discovery and the top 50 use the covering index. Merge IDs
    // before fetching bodies. Ranking ties use DESC, display ties use ASC.
    let group = this.db.stmt<[], RunGroup>(`SELECT ${groupKeys} FROM work_runs ORDER BY ${groupKeys} LIMIT 1`).get();
    const recent = this.db.stmt<[string | null, string | null, string | null], { id: string }>(
      `SELECT id FROM work_runs WHERE schedule_id IS ? AND workspace_id IS ? AND companion_id IS ?
       ORDER BY created_at DESC, id DESC LIMIT 50`,
    );
    const ids: string[] = [];
    while (group) {
      for (const row of recent.all(group.schedule_id, group.workspace_id, group.companion_id)) ids.push(row.id);
      group = nextRunGroup(this.db, group);
    }
    const rows = this.db
      .stmt<[string], Row>(
        `SELECT data FROM work_runs WHERE id IN (
           SELECT value FROM json_each(?) UNION SELECT id FROM work_runs INDEXED BY work_runs_pending WHERE pending = 1
         ) ORDER BY created_at DESC, id`,
      )
      .all(JSON.stringify(ids));
    const out: WorkRun[] = [];
    for (const row of rows) {
      const rec = runRecord(row, this.reportCorruptRow);
      if (rec) out.push(rec.run);
    }
    return out;
  }

  saveRun(record: RunRecord): void {
    const { run } = record;
    const pending = Number(isWorkRunPending(run));
    const data = JSON.stringify(record);
    const saved = this.db
      .stmt<
        [
          string,
          string | null,
          string | null,
          string | null,
          string | null,
          number | null,
          string | null,
          string | null,
          number,
          number,
          string,
        ]
      >(
        `INSERT INTO work_runs (id, workspace_id, companion_id, trigger_id, schedule_id, scheduled_at, agent_id, turn_id, pending, created_at, data)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET ${runUpdate(run, pending)}`,
      )
      .run(
        run.id,
        run.workspaceId,
        run.companionId ?? null,
        run.triggerId ?? null,
        run.scheduleId,
        run.scheduledAt,
        run.agentId,
        run.turnId,
        pending,
        run.createdAt,
        data,
      );
    // A changed key or a return to pending missed the guarded update. Keep
    // the original mutable columns and write once in the same transaction.
    if (!saved.changes)
      this.db
        .stmt<[string | null, string | null, number, string, string]>(
          "UPDATE work_runs SET agent_id = ?, turn_id = ?, pending = ?, data = ? WHERE id = ?",
        )
        .run(run.agentId, run.turnId, pending, data, run.id);
    this.repo.schedulingChanged({ type: "run.upserted", run });
  }

  setFollowUpAuthority(itemId: string, authorityId: string | null): void {
    this.db
      .stmt<[string, string | null]>("INSERT INTO follow_up_authorities (item_id, authority_id) VALUES (?, ?)")
      .run(itemId, authorityId);
  }

  followUpAuthority(itemId: string): string | null {
    const row = this.db
      .stmt<[string], { authority_id: string | null }>(
        "SELECT authority_id FROM follow_up_authorities WHERE item_id = ?",
      )
      .get(itemId);
    return row?.authority_id ?? null;
  }

  deleteFollowUpAuthority(itemId: string): void {
    this.db.stmt<[string]>("DELETE FROM follow_up_authorities WHERE item_id = ?").run(itemId);
  }
}
