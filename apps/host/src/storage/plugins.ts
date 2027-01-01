import {
  PLUGIN_HOME,
  PluginDraftProgress,
  type PluginProposal,
  PluginProvenance,
  pluginSourceCredit,
} from "@ramulus/core";
import type {
  BundleHead,
  BundleVersion,
  DraftSummary,
  PendingDelivery,
  PluginRecord,
  PluginRecordKind,
  PluginRemoval,
  PluginRunAudit,
  PluginStateKey,
  PluginStateValue,
  PluginStore,
  PluginUpdate,
  RegistryDraft,
  SkillDelivery,
} from "../application/plugins/ports.ts";
import type { Db } from "./db.ts";
import { erasePluginValues, PluginErasures } from "./plugin-erasures.ts";

// Keep a single copy of each definition in this Host's database. The default
// is deliberately local for new kinds, in particular grants, runs and effects.
const definitions = new Set<PluginRecordKind>([
  "draft",
  "draftScope",
  "revision",
  "source",
  "upload",
  "build",
  "buildHistory",
  "program",
  "installation",
  "activation",
  "health",
  "sync",
  "safety",
]);
function recordScope(workspace: string, kind: PluginRecordKind) {
  return definitions.has(kind) ? PLUGIN_HOME : workspace;
}

// Validate the embedded scope before projecting it. Otherwise a damaged
// activation could acquire a valid identity merely by being read.
function inScope(data: unknown, from: string, to: string) {
  const pkg = data as { installation?: { workspaceId?: string } };
  if (pkg?.installation?.workspaceId !== from) throw new SyntaxError("Invalid plugin installation scope");
  return from === to ? data : { ...pkg, installation: { ...pkg.installation, workspaceId: to } };
}

function projectRecord(row: PluginRecord, workspace?: string): PluginRecord {
  const { kind, data } = row;
  if (kind === "installation" || kind === "activation")
    return { ...row, workspace: workspace ?? PLUGIN_HOME, data: inScope(data, PLUGIN_HOME, workspace ?? PLUGIN_HOME) };
  if (kind === "draft" || kind === "revision") {
    // Recovery follows the latest build. Its last successful sample can
    // belong to another workspace, and only that workspace may see its run.
    const draft = data as { workspaceId: string; runId?: string; sampleWorkspace?: string };
    const { runId, sampleWorkspace = draft.workspaceId, ...fields } = draft;
    const target = workspace ?? draft.workspaceId;
    return {
      ...row,
      workspace: target,
      data: { ...fields, workspaceId: target, ...(runId && sampleWorkspace === target ? { runId } : {}) },
    };
  }
  return workspace === undefined ? row : { ...row, workspace };
}

// A management session at PLUGIN_HOME can also run a private sample.
// Store broadcasts separately so that sample and approval events stay private.
const broadcast = `@${PLUGIN_HOME}`;

// The same predicate is used by the partial index and recovery query. Avoid
// opening every historical run or parsing stored source while starting a Host.
const pendingWork = `kind IN ('run','draft','effect') AND
 (json_extract(data,'$.status') IN ('queued','checking','building','sampling','running','awaitingUser','applying')
 OR json_extract(data,'$.patchStatus')='applying')`;

// Deliberately separate from command receipts and effect deduplication.
export const PLUGIN_AUDIT_SCHEMA = `
CREATE TABLE IF NOT EXISTS plugin_run_audit (
  workspace TEXT NOT NULL,
  run_id TEXT NOT NULL,
  started_at INTEGER,
  updated_at INTEGER NOT NULL,
  inspect_after INTEGER NOT NULL,
  actor_kind TEXT,
  digest TEXT,
  capabilities TEXT,
  preview INTEGER,
  command_id TEXT,
  PRIMARY KEY (workspace,run_id)
);
CREATE INDEX IF NOT EXISTS plugin_audit_time ON plugin_run_audit(inspect_after);
CREATE INDEX IF NOT EXISTS plugin_unsettled_effect ON plugin_records(workspace,json_extract(data,'$.runId'))
  WHERE kind='effect' AND json_extract(data,'$.status') IN ('applying','unknown');
`;

export const PLUGIN_SCHEMA = `
CREATE TABLE IF NOT EXISTS plugin_records (
  workspace TEXT NOT NULL,
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  owner TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (workspace, kind, id)
);
CREATE INDEX IF NOT EXISTS plugin_record_kind ON plugin_records(kind,workspace,owner);
CREATE INDEX IF NOT EXISTS plugin_proposal_lookup ON plugin_records(
  workspace,owner,json_extract(data,'$.draftId'),json_extract(data,'$.expectedGeneration'),json_extract(data,'$.expiresAt')
) WHERE kind='proposal';
CREATE INDEX IF NOT EXISTS plugin_approval_expiry ON plugin_records(workspace,json_extract(data,'$.expiresAt'))
  WHERE kind IN ('operation','proposal') AND json_type(data,'$.expiresAt')='integer';
CREATE INDEX IF NOT EXISTS plugin_recovery ON plugin_records(kind,workspace,id) WHERE ${pendingWork};
CREATE TABLE IF NOT EXISTS plugin_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace TEXT NOT NULL,
  audience TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS plugin_event_cursor ON plugin_events(workspace,audience,seq);
CREATE TABLE IF NOT EXISTS plugin_generations (
  id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  digest TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (id, generation)
);
CREATE TABLE IF NOT EXISTS plugin_installations (
  id TEXT PRIMARY KEY,
  generation INTEGER NOT NULL,
  FOREIGN KEY (id, generation) REFERENCES plugin_generations(id, generation)
);
CREATE TABLE IF NOT EXISTS plugin_skill_revisions (
  entry_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  digest TEXT NOT NULL,
  PRIMARY KEY (entry_id, revision)
);
CREATE TABLE IF NOT EXISTS plugin_deliveries (
  id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  name TEXT NOT NULL,
  before_digest TEXT,
  after_digest TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'delivered', 'needsAttention')),
  PRIMARY KEY (id, generation, name),
  FOREIGN KEY (id, generation) REFERENCES plugin_generations(id, generation)
);
CREATE INDEX IF NOT EXISTS plugin_pending ON plugin_deliveries(status) WHERE status <> 'delivered';
CREATE TABLE IF NOT EXISTS plugin_state (
  installation TEXT NOT NULL,
  workspace TEXT NOT NULL,
  subject TEXT NOT NULL,
  key TEXT NOT NULL,
  revision INTEGER NOT NULL,
  value TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  PRIMARY KEY (installation, workspace, subject, key)
);
`;

type DraftSummaryRow = Omit<DraftSummary, "progress" | "modifiedSinceImport" | "sourceCredit"> & {
  credit: string | null;
  progress: string | null;
  edited: number | null;
};

const heads = `SELECT g.generation, g.data FROM plugin_installations i
  JOIN plugin_generations g USING (id, generation) WHERE i.id LIKE 'library:%'`;

// Disabling and re-enabling advance the generation. Keep the newest active
// generation of each distinct, non-failed digest, stopping at uninstall.
// The history projection and automatic recovery have different stopping
// points. Limit retention during collection, never during candidate selection.
const recovery = `WITH
  target(workspace,installation) AS (VALUES(?,?)),
  unreadable AS (
    SELECT 1 FROM target t JOIN plugin_records r ON r.workspace=t.workspace AND r.kind='activation'
      AND r.id>=t.installation||'.' AND r.id<t.installation||'/'
    WHERE CASE WHEN json_valid(r.data) THEN
      json_extract(r.data,'$.installation.workspaceId') IS NOT t.workspace
      OR json_extract(r.data,'$.installation.installationId') IS NOT t.installation
      OR r.id IS NOT t.installation||'.'||json_extract(r.data,'$.installation.generation')
    ELSE 1 END
  ),
  versions AS MATERIALIZED (
    SELECT json_extract(r.data,'$.installation.generation') AS generation,
      json_extract(r.data,'$.installation.status') AS status,
      json_extract(r.data,'$.installation.digest') AS digest,
      json_extract(r.data,'$.script.programDigest') AS program,
      json_extract(r.data,'$.draftRevision') AS draft_revision,
      json_extract(r.data,'$.activatedAt') AS activated_at
    FROM target t JOIN plugin_records r ON r.workspace=t.workspace AND r.kind='activation'
      AND r.id>=t.installation||'.' AND r.id<t.installation||'/'
    WHERE CASE WHEN json_valid(r.data) THEN
      r.id=t.installation||'.'||json_extract(r.data,'$.installation.generation')
      AND json_type(r.data,'$.installation.generation')='integer'
      AND json_extract(r.data,'$.installation.installationId')=t.installation
      AND json_extract(r.data,'$.installation.workspaceId')=t.workspace
    END
  ),
  installed AS (
    SELECT * FROM versions
    WHERE generation>coalesce((SELECT max(generation) FROM versions WHERE status='removed'),0)
  ),
  healthy AS (
    SELECT max(generation) AS generation FROM installed v,target t
    WHERE v.status='active' AND (v.program IS NULL OR EXISTS(
      SELECT 1 FROM plugin_records p WHERE p.workspace=t.workspace AND p.kind='program'
        AND p.id=t.installation||'.'||v.program
    )) AND NOT EXISTS(
      SELECT 1 FROM plugin_records h WHERE h.workspace=t.workspace AND h.kind='health'
        AND h.id='failed/'||t.installation||'/'||v.digest
    )
    GROUP BY v.digest
  ),
  recovery_window AS (
    SELECT generation FROM healthy ORDER BY generation DESC LIMIT 11
  )`;

function decodeBundle(row: { generation: number; data: string }): BundleHead {
  return { ...JSON.parse(row.data), generation: row.generation };
}

export class SqlitePluginStore implements PluginStore {
  private readonly db: Db;
  #trustRevision = 0;
  trustRevision() {
    // SQLite's data_version sees commits by other connections. Our own
    // operation journal writes must not invalidate an unchanged group.
    const other = this.db.stmt<[], { data_version: number }>("PRAGMA data_version").get();
    if (!other) throw Error("Missing database revision");
    return `${other.data_version}/${this.#trustRevision}`;
  }
  #changed(kind: PluginRecordKind) {
    if (kind === "installation" || kind === "hostTrust" || kind === "safety") this.#trustRevision++;
  }
  #erasures?: PluginErasures;
  protectRestores(hostId: string, dir: string, warn: () => void) {
    if (this.#erasures) throw Error("already_initialized");
    this.#erasures = new PluginErasures(this.db, hostId, dir, warn, this);
    this.#erasures.recover();
  }
  finishTransaction(committed: boolean) {
    if (!committed) this.#trustRevision++;
    this.#erasures?.settle(committed);
  }
  constructor(db: Db) {
    this.db = db;
  }

  private assertWriting() {
    if (!this.db.inTransaction) throw new Error("Plugin mutation outside Host transaction");
  }

  countDrafts(_workspace: string, owner: string) {
    return (
      this.db
        .stmt<[string, string], { count: number }>(
          "SELECT count(*) AS count FROM plugin_records WHERE kind='draft' AND workspace=? AND owner=?",
        )
        .get(PLUGIN_HOME, owner)?.count ?? 0
    );
  }

  // Conversation cards refresh on every build phase. Check all candidate
  // scopes in one query without reading private draft bodies or artifacts.
  draftScopes(owner: string) {
    type Row = { draftId: string; scopeOwner: string | null; scopeData: string | null };
    const rows = this.db
      .stmt<[string, string], Row>(`SELECT d.id AS draftId, s.owner AS scopeOwner, s.data AS scopeData
      FROM plugin_records d LEFT JOIN plugin_records s
        ON s.workspace=d.workspace AND s.kind='draftScope' AND s.id=d.id
      WHERE d.workspace=? AND d.kind='draft' AND d.owner=? AND (s.id IS NULL OR json_valid(s.data))
      ORDER BY d.id LIMIT 100`)
      .all(PLUGIN_HOME, owner);
    return rows.map(({ draftId, scopeOwner, scopeData }) => ({
      draftId,
      scope: scopeOwner !== null && scopeData !== null ? { owner: scopeOwner, data: JSON.parse(scopeData) } : null,
    }));
  }

  draftSummaries(_workspace: string, owner: string, personalOnly = false) {
    const rows = this.db
      .stmt<[string, string], DraftSummaryRow>(`SELECT id AS draftId,
      json_extract(data,'$.title') AS title,json_extract(data,'$.revision') AS revision,
      json_extract(data,'$.sourceDigest') <> COALESCE(
        json_extract(data,'$.provenance.sourceDigest'),json_extract(data,'$.sourceOrigin.sourceDigest')
      ) AS edited,
      CASE WHEN json_extract(data,'$.provenance.kind') IN ('registry','author')
        THEN json_extract(data,'$.provenance') END AS credit,
      json_extract(data,'$.progress') AS progress,
      CASE WHEN json_extract(data,'$.status')='ready' AND json_type(data,'$.scriptActions')='array'
        AND NOT EXISTS (
          SELECT 1 FROM plugin_records b JOIN plugin_records p ON
            p.workspace=d.workspace AND p.kind='program' AND p.owner=d.owner AND
            p.id=d.id||'.'||json_extract(b.data,'$.script.programDigest')
          WHERE b.workspace=d.workspace AND b.kind='build' AND b.owner=d.owner AND
            b.id=d.id||'.'||json_extract(d.data,'$.revision')
        ) THEN 'interrupted' ELSE json_extract(data,'$.status') END AS status FROM plugin_records d
      WHERE kind='draft' AND workspace=? AND owner=? ${
        personalOnly
          ? `AND json_extract(data,'$.revision')>0
        AND json_extract(data,'$.sourceOrigin.kind') IS NOT 'directory'
        AND json_extract(data,'$.provenance.kind') IS NOT 'directory'`
          : ""
      } ORDER BY id LIMIT 100`)
      .all(PLUGIN_HOME, owner);
    return rows.map(({ progress, edited, credit, ...fields }) => {
      const summary: DraftSummary = edited ? { ...fields, modifiedSinceImport: true } : fields;
      if (credit) {
        const provenance = PluginProvenance.safeParse(JSON.parse(credit));
        if (provenance.success) summary.sourceCredit = pluginSourceCredit(provenance.data, !!edited);
      }
      if (!progress) return summary as DraftSummary;
      try {
        if (!["queued", "checking", "building", "sampling"].includes(summary.status)) return summary as DraftSummary;
        const parsed = PluginDraftProgress.safeParse(JSON.parse(progress));
        return parsed.success ? ({ ...summary, progress: parsed.data } as DraftSummary) : (summary as DraftSummary);
      } catch {
        return summary as DraftSummary;
      }
    });
  }

  // Read only heads and their access scopes. Listing the community index
  // must not open a draft's sources, compilation artifacts or installation.
  registryDrafts(owner: string): RegistryDraft[] {
    type Row = Omit<RegistryDraft, "sourceOrigin" | "scope"> & {
      sourceOrigin: string;
      scopeOwner: string | null;
      scopeData: string | null;
    };
    const rows = this.db
      .stmt<[string, string], Row>(`SELECT d.id AS draftId, json_extract(d.data,'$.title') AS title,
        json_extract(d.data,'$.revision') AS revision, json_extract(d.data,'$.sourceDigest') AS sourceDigest,
        json_extract(d.data,'$.sourceOrigin') AS sourceOrigin,
        json_extract(d.data,'$.registryRevision') AS registryRevision,
        s.owner AS scopeOwner, s.data AS scopeData
      FROM plugin_records d LEFT JOIN plugin_records s
        ON s.workspace=d.workspace AND s.kind='draftScope' AND s.id=d.id
      WHERE d.kind='draft' AND d.workspace=? AND d.owner=?
        AND CASE WHEN json_valid(d.data) THEN
          json_extract(d.data,'$.draftId')=d.id AND json_extract(d.data,'$.sourceOrigin.kind')='registry'
        END AND (s.id IS NULL OR json_valid(s.data))
      ORDER BY d.id LIMIT 100`)
      .all(PLUGIN_HOME, owner);
    return rows.map(({ sourceOrigin, scopeOwner, scopeData, ...draft }) => ({
      ...draft,
      sourceOrigin: JSON.parse(sourceOrigin),
      scope: scopeOwner !== null && scopeData !== null ? { owner: scopeOwner, data: JSON.parse(scopeData) } : null,
    }));
  }

  latestProposal(workspace: string, owner: string, draft: string, generation: number, now: number) {
    // Two clients can propose different sets of actions during the same
    // millisecond. Break ties by insertion order, never by a random ID.
    const row = this.db
      .stmt<[string, string, string, number, number], { data: string }>(`
      SELECT data FROM plugin_records
      WHERE kind='proposal' AND workspace=? AND owner=?
        AND json_extract(data,'$.draftId')=?
        AND json_extract(data,'$.expectedGeneration')=?
        AND json_extract(data,'$.expiresAt')>?
      ORDER BY json_extract(data,'$.expiresAt') DESC, rowid DESC LIMIT 1`)
      .get(workspace, owner, draft, generation, now);
    return row ? (JSON.parse(row.data) as PluginProposal) : null;
  }

  expireApprovals(draftId: string, now: number) {
    this.assertWriting();
    // A Host-wide pin must invalidate pending updates even after unpinning.
    // Keep started operations so a preflight interrupted mid-swap remains auditable.
    this.db
      .stmt(`UPDATE plugin_records SET data=json_set(data,'$.expiresAt',CAST(? AS INTEGER))
        WHERE kind IN ('proposal','operation') AND json_valid(data)
          AND json_extract(data,'$.draftId')=? AND json_extract(data,'$.expiresAt')>?`)
      .run(now, draftId, now);
  }

  collectApprovals(workspace: string, now: number) {
    this.assertWriting();
    // Retire old, unusable approval metadata separately from run audit,
    // receipts and outstanding effects. Keep recent expiry diagnostics.
    this.db
      .stmt(`DELETE FROM plugin_records WHERE rowid IN (
      SELECT rowid FROM plugin_records WHERE workspace=? AND kind IN ('operation','proposal')
        AND json_type(data,'$.expiresAt')='integer' AND json_extract(data,'$.expiresAt')<=?
        LIMIT 128)`)
      .run(workspace, now - 30 * 86400000);
  }

  hasAgentActivity() {
    return !!this.db.stmt("SELECT 1 FROM plugin_records WHERE kind='activity' LIMIT 1").get();
  }

  usage(workspace: string, kind: PluginRecordKind, owner: string) {
    return (
      this.db
        .stmt<[string, PluginRecordKind, string], { count: number; bytes: number }>(
          "SELECT count(*) AS count,coalesce(sum(length(CAST(data AS BLOB))),0) AS bytes FROM plugin_records WHERE workspace=? AND kind=? AND owner=?",
        )
        .get(recordScope(workspace, kind), kind, owner) ?? { count: 0, bytes: 0 }
    );
  }

  draftHead(id: string) {
    this.assertWriting();
    return this.#storedRecord(PLUGIN_HOME, "draft", id);
  }

  record(workspace: string, kind: PluginRecordKind, id: string) {
    const row = this.#storedRecord(workspace, kind, id);
    return row && projectRecord(row, workspace);
  }

  #storedRecord(workspace: string, kind: PluginRecordKind, id: string) {
    const row = this.db
      .stmt<[string, string, string], { owner: string; data: string }>(
        "SELECT owner,data FROM plugin_records WHERE workspace=? AND kind=? AND id=?",
      )
      .get(recordScope(workspace, kind), kind, id);
    if (!row) return null;
    let data: unknown;
    try {
      data = JSON.parse(row.data);
    } catch (error) {
      // Programs are rebuildable. Preserve the owner and key so a damaged
      // entry never looks like an unclaimed slot. Other records must fail.
      if (kind !== "program" || !(error instanceof SyntaxError)) throw error;
      data = null;
    }
    return { workspace, kind, id, owner: row.owner, data };
  }

  records(kind: PluginRecordKind, workspace?: string, idPrefix?: string) {
    const scope = definitions.has(kind) ? PLUGIN_HOME : workspace;
    let where = scope === undefined ? "kind=?" : "kind=? AND workspace=?";
    const params: string[] = scope === undefined ? [kind] : [kind, scope];
    if (idPrefix !== undefined) {
      where += " AND substr(id,1,length(?))=?";
      params.push(idPrefix, idPrefix);
    }
    return this.db
      .stmt<string[], PluginRecord & { data: string }>(
        `SELECT workspace,kind,id,owner,data FROM plugin_records WHERE ${where} ORDER BY id`,
      )
      .all(...params)
      .map((row) => projectRecord({ ...row, data: JSON.parse(row.data) }, workspace));
  }

  hasOtherEffect(workspace: string, id: string) {
    return !!this.db
      .stmt<[string, string], { found: number }>(
        "SELECT 1 AS found FROM plugin_records WHERE kind='effect' AND id=? AND workspace<>? AND json_extract(data,'$.status') IS NOT 'declined' LIMIT 1",
      )
      .get(id, workspace);
  }

  pending(kind: "run" | "effect" | "draft") {
    return this.db
      .stmt<[string], PluginRecord & { data: string }>(
        `SELECT workspace,kind,id,owner,data FROM plugin_records WHERE kind=? AND ${pendingWork}
         AND (kind<>'draft' OR workspace='${PLUGIN_HOME}')`,
      )
      .all(kind)
      .map((row) => projectRecord({ ...row, data: JSON.parse(row.data) }));
  }

  saveRun(record: PluginRecord, now: number, initial?: PluginRunAudit) {
    if (record.kind !== "run") throw Error("Invalid plugin run");
    this.saveRecord(record, !!initial);
    // Out-of-order wall clocks must not shorten the retention period.
    this.db
      .stmt(`INSERT INTO plugin_run_audit(
      workspace,run_id,started_at,updated_at,inspect_after,actor_kind,digest,capabilities,preview,command_id
    ) VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(workspace,run_id) DO UPDATE SET
      updated_at=max(updated_at,excluded.updated_at), inspect_after=max(updated_at,excluded.updated_at)`)
      .run(
        record.workspace,
        record.id,
        initial?.at ?? null,
        now,
        now,
        initial?.actor ?? null,
        initial?.digest ?? null,
        initial ? JSON.stringify(initial.capabilities) : null,
        initial ? Number(initial.preview) : null,
        initial?.commandId ?? null,
      );
  }

  collectRuns(now: number, before: number, live: ReadonlySet<string>) {
    this.assertWriting();
    const rows = this.db
      .stmt<[number, string], { workspace: string; id: string; eligible: number }>(`
      WITH candidates AS MATERIALIZED (
        SELECT workspace,run_id FROM plugin_run_audit WHERE inspect_after<=?
        ORDER BY inspect_after LIMIT 128
      )
      SELECT c.workspace,c.run_id AS id,
        (r.id IS NULL OR (json_extract(r.data,'$.status') IN ('failed','succeeded','cancelled')
          AND coalesce(json_extract(r.data,'$.model.status'),'') NOT IN ('sending','unknown')
          AND coalesce(json_extract(r.data,'$.pull.status'),'') NOT IN ('submitting','unknown')
          AND coalesce(json_extract(r.data,'$.patchStatus'),'') NOT IN ('applying','unknown')
          AND coalesce(json_extract(r.data,'$.task.status'),'') NOT IN ('checking','running','rechecking')
          AND NOT EXISTS (SELECT 1 FROM plugin_records d WHERE d.workspace=? AND d.kind='draft'
            AND d.id=json_extract(r.data,'$.installationId') AND json_extract(d.data,'$.runId')=c.run_id
            AND coalesce(json_extract(d.data,'$.sampleWorkspace'),json_extract(d.data,'$.workspaceId'))=c.workspace)
          AND NOT EXISTS (SELECT 1 FROM plugin_records f WHERE f.workspace=c.workspace AND f.kind='effect'
            AND json_extract(f.data,'$.status') IN ('applying','unknown') AND json_extract(f.data,'$.runId')=c.run_id)
        )) AS eligible
      FROM candidates c LEFT JOIN plugin_records r ON r.workspace=c.workspace AND r.kind='run' AND r.id=c.run_id`)
      .all(before, PLUGIN_HOME);
    for (const { workspace, id, eligible } of rows) {
      if (!eligible || live.has(id)) {
        // Move held rows behind the rest of the queue until the next daily pass.
        this.db
          .stmt("UPDATE plugin_run_audit SET inspect_after=? WHERE workspace=? AND run_id=?")
          .run(Math.min(now, before + 86_400_000), workspace, id);
        continue;
      }
      this.eraseRecord(workspace, "run", id);
      this.eraseRecord(workspace, "runScope", id);
      this.db.stmt("DELETE FROM plugin_run_audit WHERE workspace=? AND run_id=?").run(workspace, id);
    }
    return rows.length === 128;
  }

  saveRecord(record: PluginRecord, insertOnly = false) {
    this.assertWriting();
    const { workspace, kind, id, owner } = record;
    const scope = recordScope(workspace, kind);
    const data =
      kind === "installation" || kind === "activation" ? inScope(record.data, workspace, scope) : record.data;
    const onConflict = insertOnly
      ? ""
      : "ON CONFLICT(workspace,kind,id) DO UPDATE SET data=excluded.data WHERE owner=excluded.owner";
    const result = this.db
      .stmt(`INSERT INTO plugin_records(workspace,kind,id,owner,data) VALUES(?,?,?,?,?) ${onConflict}`)
      .run(scope, kind, id, owner, JSON.stringify(data));
    if (!result.changes) throw new Error("Plugin ownership conflict");
    this.#changed(record.kind);
  }

  eraseRecord(workspace: string, kind: PluginRecordKind, id: string) {
    this.assertWriting();
    this.db
      .stmt("DELETE FROM plugin_records WHERE workspace=? AND kind=? AND id=?")
      .run(recordScope(workspace, kind), kind, id);
    this.#changed(kind);
  }

  deleteInputSources(workspace: string) {
    this.assertWriting();
    this.db
      .stmt("DELETE FROM plugin_records WHERE workspace=? AND kind IN ('agentSource','queuedSource')")
      .run(workspace);
  }

  deleteDraft(workspace: string, owner: string, draftId: string, now: number) {
    this.assertWriting();
    const draft = this.record(workspace, "draft", draftId);
    if (draft && draft.owner !== owner) throw new Error("Plugin ownership conflict");
    // Use an exact prefix. IDs may contain SQL LIKE metacharacters.
    const prefix = `${draftId}.`;
    this.db
      .stmt(`DELETE FROM plugin_records WHERE workspace=? AND owner=? AND (
      (kind IN ('draft','buildHistory','draftScope') AND id=?) OR
      (kind IN ('source','upload','revision','build') AND substr(id,1,length(?))=?)
    )`)
      .run(PLUGIN_HOME, owner, draftId, prefix, prefix);
    // An approval only authorizes one context, but its source disappears
    // everywhere when the draft is deleted.
    this.db
      .stmt("DELETE FROM plugin_records WHERE kind IN ('operation','proposal') AND json_extract(data,'$.draftId')=?")
      .run(draftId);
    this.collectPrograms(workspace, draftId, now);
  }

  expireUploads(_workspace: string, owner: string, now: number) {
    this.assertWriting();
    // Upload receipts use the same scoped ID as the source. Keep any bytes
    // already referenced by a checkpoint, including a repeated upload.
    this.db
      .stmt(`WITH expired AS (
      SELECT id FROM plugin_records WHERE workspace=? AND owner=? AND kind='upload' AND json_extract(data,'$.expiresAt')<=?
    ), referenced AS (
      SELECT DISTINCT json_extract(r.data,'$.draftId')||'.'||json_extract(f.value,'$.blobId') AS id
      FROM plugin_records r,json_each(r.data,'$.files') f
      WHERE r.workspace=? AND r.owner=? AND r.kind='revision'
    ) DELETE FROM plugin_records WHERE workspace=? AND owner=? AND kind='source' AND id IN
      (SELECT id FROM expired EXCEPT SELECT id FROM referenced)`)
      .run(PLUGIN_HOME, owner, now, PLUGIN_HOME, owner, PLUGIN_HOME, owner);
    this.db
      .stmt(
        "DELETE FROM plugin_records WHERE workspace=? AND owner=? AND kind='upload' AND json_extract(data,'$.expiresAt')<=?",
      )
      .run(PLUGIN_HOME, owner, now);
  }

  /** Remove only superseded snapshots. Blobs uploaded independently of a
   * checkpoint are outside the candidate set. The surrounding write transaction
   * keeps changes to all references atomic with the new draft head. */
  collectDraft(
    workspace: string,
    owner: string,
    id: string,
    oldest: number,
    protectedRevisions: readonly number[],
    now: number,
  ) {
    this.assertWriting();
    const prefix = `${id}.`;
    const keep = new Set(protectedRevisions);
    // Keep the exact sources behind the same distinct versions as collectPrograms.
    // Re-enabling advances the installation generation without creating a new draft.
    const recoverable = this.db
      .stmt<[string, string], { revision: number }>(`${recovery}
        SELECT draft_revision AS revision FROM installed JOIN recovery_window USING(generation)
        WHERE typeof(draft_revision)='integer' AND draft_revision>0`)
      .all(PLUGIN_HOME, id);
    for (const row of recoverable) keep.add(row.revision);
    // A still-live proposal in any context protects this shared revision.
    const approved = this.db
      .stmt<[string, number], { revision: number }>(
        `SELECT json_extract(data,'$.revision') AS revision FROM plugin_records
       WHERE kind IN ('proposal','operation') AND json_extract(data,'$.draftId')=?
         AND json_extract(data,'$.expiresAt')>?`,
      )
      .all(id, now);
    for (const row of approved) keep.add(row.revision);
    const rows = this.db
      .stmt<[string, string, string, string], { id: string; revision: number }>(
        `SELECT id,json_extract(data,'$.revision') AS revision FROM plugin_records
       WHERE workspace=? AND owner=? AND kind='revision' AND substr(id,1,length(?))=? ORDER BY revision`,
      )
      .all(PLUGIN_HOME, owner, prefix, prefix);
    const retained: number[] = [];
    const blobs = new Set<string>();
    for (const row of rows) {
      if (row.revision >= oldest || keep.has(row.revision)) {
        retained.push(row.revision);
        continue;
      }
      const refs = this.db
        .stmt<[string, string], { hash: string }>(
          `SELECT json_extract(f.value,'$.blobId') AS hash FROM plugin_records r,json_each(r.data,'$.files') f
         WHERE r.workspace=? AND r.kind='revision' AND r.id=?`,
        )
        .all(PLUGIN_HOME, row.id);
      for (const ref of refs) blobs.add(ref.hash);
      this.eraseRecord(workspace, "revision", row.id);
      this.eraseRecord(workspace, "build", row.id);
    }
    if (blobs.size) {
      const references = this.db
        .stmt<[string, string, string, string], { hash: string }>(
          `SELECT DISTINCT json_extract(f.value,'$.blobId') AS hash FROM plugin_records r,json_each(r.data,'$.files') f
         WHERE r.workspace=? AND r.owner=? AND r.kind='revision' AND substr(r.id,1,length(?))=?`,
        )
        .all(PLUGIN_HOME, owner, prefix, prefix);
      for (const ref of references) blobs.delete(ref.hash);
      for (const blob of blobs) {
        const ref = prefix + blob;
        const upload = this.record(workspace, "upload", ref)?.data as { expiresAt: number } | undefined;
        if (upload && upload.expiresAt > now) continue;
        this.eraseRecord(workspace, "source", ref);
        if (upload) this.eraseRecord(workspace, "upload", ref);
      }
      this.collectPrograms(workspace, id, now);
    }
    return retained;
  }

  activePrivateInstallations() {
    return this.db
      .stmt<[string], { workspace: string; id: string }>(`SELECT workspace,id FROM plugin_records
        WHERE kind='installation' AND workspace=? AND json_valid(data)
          AND json_extract(data,'$.installation.origin')='private'
          AND json_extract(data,'$.installation.status')='active'`)
      .all(PLUGIN_HOME);
  }

  *recoveryGenerations(_workspace: string, installation: string, since?: number) {
    // Without a recorded installation boundary a damaged row could be the
    // previous uninstall. Never offer content from a different installation.
    for (const row of this.db
      .stmt<[string, string, number, number], { generation: number }>(`${recovery}
      SELECT generation FROM healthy WHERE generation>=?
        AND (? OR NOT EXISTS (SELECT 1 FROM unreadable)) ORDER BY generation DESC`)
      .iterate(PLUGIN_HOME, installation, since ?? 1, since === undefined ? 0 : 1))
      yield row.generation;
  }

  /** Only on quota pressure. An author can have old, inactive installations
   * with no further checkpoint or activation to trigger a local sweep. */
  collectOwnerPrograms(workspace: string, owner: string, now: number) {
    this.assertWriting();
    const ids = this.db
      .stmt<[string, string], { installation: string }>(`
        SELECT DISTINCT substr(id,1,length(id)-65) AS installation FROM plugin_records
        WHERE workspace=? AND owner=? AND kind='program' AND length(id)>65 AND substr(id,-65,1)='.'`)
      .all(PLUGIN_HOME, owner);
    for (const { installation } of ids) this.collectPrograms(workspace, installation, now);
  }

  /** Keep a week after replacement, plus the independent recovery, active
   * and draft references. Never age out a release with an unknown boundary.
   * An uninstall closes only the installation's window, not the draft's. */
  collectPrograms(_workspace: string, installation: string, now: number) {
    this.assertWriting();
    const before = now - 7 * 86_400_000;
    this.db
      .stmt(`${recovery},
      lifetime AS (
        SELECT generation,program,lead(activated_at) OVER (ORDER BY generation) AS replaced_at,
          max(activated_at) OVER (ORDER BY generation ROWS UNBOUNDED PRECEDING) AS last_seen
        FROM installed
      ),
      refs AS (
        SELECT program FROM lifetime WHERE replaced_at IS NULL OR replaced_at<last_seen OR replaced_at>=?
          OR generation IN (SELECT generation FROM recovery_window)
        UNION ALL
        SELECT json_extract(b.data,'$.script.programDigest')
        FROM target t JOIN plugin_records b ON b.workspace=t.workspace
        WHERE b.kind='build' AND b.id>=t.installation||'.' AND b.id<t.installation||'/'
        UNION ALL
        SELECT json_extract(b.data,'$.script.programDigest')
        FROM target t JOIN plugin_records b ON b.workspace=t.workspace
        WHERE b.kind='installation' AND b.id=t.installation AND json_extract(b.data,'$.installation.status')!='removed'
      )
      DELETE FROM plugin_records WHERE workspace=? AND kind='program'
        AND id>=? AND id<? AND length(id)=?
        AND NOT EXISTS (SELECT 1 FROM unreadable)
        AND substr(id,-64) NOT IN (SELECT program FROM refs WHERE program IS NOT NULL)`)
      .run(
        PLUGIN_HOME,
        installation,
        before,
        PLUGIN_HOME,
        `${installation}.`,
        `${installation}/`,
        installation.length + 65,
      );
  }

  notify(
    audience: string,
    update: PluginUpdate,
    global = update.type === "plugin.installation.changed" || update.type === "plugin.draft.changed",
  ) {
    this.assertWriting();
    const shared =
      global &&
      (update.type === "plugin.installation.changed" ||
        update.type === "plugin.draft.changed" ||
        update.type === "plugin.access.changed");
    const seq = Number(
      this.db
        .stmt("INSERT INTO plugin_events(workspace,audience,data) VALUES(?,?,?)")
        .run(shared ? broadcast : update.workspaceId, audience, JSON.stringify(update)).lastInsertRowid,
    );
    if (seq % 100 === 0) this.db.stmt("DELETE FROM plugin_events WHERE seq<=?").run(seq - 10000);
    return seq;
  }

  changes(workspace: string, audience: string, since: number, includeAgentEvents = false) {
    const bounds = this.db
      .stmt<[], { first: number; last: number }>(
        "SELECT coalesce(min(seq),0) AS first,coalesce(max(seq),0) AS last FROM plugin_events",
      )
      .get();
    const last = bounds?.last ?? 0;
    if (since < 0 || since > last || (since > 0 && since < (bounds?.first ?? 0) - 1))
      return { seq: last, events: [], reset: true };
    const rows = this.db
      .stmt<[string, string, string, string, number], { seq: number; data: string }>(
        "SELECT seq,data FROM plugin_events WHERE workspace IN (?,?) AND audience IN (?, ?, '*') AND seq>? ORDER BY seq LIMIT 100",
      )
      .all(workspace, broadcast, audience, includeAgentEvents ? "operators:agents" : audience, since);
    const events = rows.map((row) => ({ ...JSON.parse(row.data), workspaceId: workspace, seq: row.seq }));
    return { events, seq: rows.length === 100 ? (rows[99]?.seq ?? last) : last, reset: false };
  }

  bundles(): BundleHead[] {
    return this.db.stmt<[], { generation: number; data: string }>(heads).all().map(decodeBundle);
  }

  bundle(name: string): BundleHead | null {
    const row = this.db
      .stmt<[string], { generation: number; data: string }>(`${heads} AND i.id = ?`)
      .get(`library:${name}`);
    return row ? decodeBundle(row) : null;
  }

  // Even an inactive generation or a retained Skill revision is a live
  // reference. This check runs under the writer after claiming a candidate.
  referencesNativeObject(digest: string) {
    this.assertWriting();
    return !!this.db
      .stmt<[string, string, string, string], { found: number }>(
        `SELECT 1 AS found WHERE EXISTS(SELECT 1 FROM plugin_generations WHERE digest=?)
       OR EXISTS(SELECT 1 FROM plugin_skill_revisions WHERE digest=?)
       OR EXISTS(SELECT 1 FROM plugin_deliveries WHERE before_digest=? OR after_digest=?)`,
      )
      .get(digest, digest, digest, digest);
  }

  pendingNativeObjects(before: number) {
    return this.db
      .stmt<[number], PluginRecord & { data: string }>(
        `SELECT workspace,kind,id,owner,data FROM plugin_records
       WHERE kind='nativeObject' AND workspace='@native' AND owner='native'
       AND json_valid(data) AND json_extract(data,'$.createdAt')<=?
       ORDER BY coalesce(json_extract(data,'$.checkedAt'),0),json_extract(data,'$.createdAt'),id LIMIT 32`,
      )
      .all(before)
      .map((row) => ({ ...row, data: JSON.parse(row.data) }));
  }

  deliveredBundles(name: string, beforeGeneration: number): BundleHead[] {
    // Bound the number of distinct delivered contents, not the number of
    // toggles. An uninstall is an absolute boundary even for the same source.
    const id = `library:${name}`;
    return this.db
      .stmt<[string, number, string], { generation: number; data: string }>(
        `WITH candidates AS (
           SELECT g.id, MAX(g.generation) AS generation FROM plugin_generations g
           WHERE g.id=? AND g.generation<?
           AND g.generation>COALESCE((SELECT MAX(x.generation) FROM plugin_generations x
             WHERE x.id=? AND json_extract(x.data,'$.removed')=1),0)
           AND NOT EXISTS(SELECT 1 FROM plugin_deliveries d
             WHERE d.id=g.id AND d.generation=g.generation AND d.status<>'delivered')
           GROUP BY g.id,g.digest ORDER BY MAX(g.generation) DESC LIMIT 16
         )
         SELECT generation,data FROM candidates JOIN plugin_generations USING(id,generation)
         ORDER BY generation DESC`,
      )
      .all(id, beforeGeneration, id)
      .map(decodeBundle);
  }

  activateBundle(previous: number, version: BundleVersion, deliveries: readonly SkillDelivery[]) {
    this.assertWriting();
    const id = `library:${version.record.name}`;
    const generation = previous + 1;
    const current = this.db
      .stmt<[string], { generation: number }>("SELECT generation FROM plugin_installations WHERE id=?")
      .get(id);
    if ((current?.generation ?? 0) !== previous) throw new Error("Plugin generation conflict");
    this.db
      .stmt("INSERT INTO plugin_generations(id,generation,digest,created_at,data) VALUES(?,?,?,?,?)")
      .run(id, generation, version.digest, version.record.updatedAt, JSON.stringify(version));
    if (previous) {
      const result = this.db
        .stmt("UPDATE plugin_installations SET generation=? WHERE id=? AND generation=?")
        .run(generation, id, previous);
      if (!result.changes) throw new Error("Plugin generation conflict");
    } else {
      this.db.stmt("INSERT INTO plugin_installations(id,generation) VALUES(?,?)").run(id, generation);
    }
    for (const member of version.members) {
      if (!member.skillDigest) continue;
      const result = this.db
        .stmt(`INSERT INTO plugin_skill_revisions(entry_id, revision, digest) VALUES(?,?,?)
        ON CONFLICT(entry_id, revision) DO NOTHING`)
        .run(member.id, member.revision, member.skillDigest);
      if (!result.changes && this.skillRevision(member.id, member.revision) !== member.skillDigest)
        throw new Error("Conflicting Skill revision");
    }
    for (const item of deliveries) {
      this.db
        .stmt(`INSERT INTO plugin_deliveries(id,generation,name,before_digest,after_digest,status)
        VALUES(?,?,?,?,?,'pending')`)
        .run(id, generation, item.name, item.before, item.after);
    }
    return generation;
  }

  skillRevision(entryId: string, revision: number) {
    return (
      this.db
        .stmt<[string, number], { digest: string }>(
          "SELECT digest FROM plugin_skill_revisions WHERE entry_id=? AND revision=?",
        )
        .get(entryId, revision)?.digest ?? null
    );
  }

  hasSkillDigest(entryId: string, digest: string) {
    return !!this.db
      .stmt<[string, string], { found: number }>(
        "SELECT 1 AS found FROM plugin_skill_revisions WHERE entry_id=? AND digest=? LIMIT 1",
      )
      .get(entryId, digest);
  }

  // Library assignment, note and visibility edits advance the optimistic
  // revision without creating package bytes. Only inherit the nearest
  // preceding release if both stored resources are byte-for-byte identical.
  skillProjection(entryId: string, revision: number) {
    const match = this.db
      .stmt<[string, number, number], { digest: string }>(`
      WITH candidate AS (
        SELECT entry_id,revision,digest FROM plugin_skill_revisions
        WHERE entry_id=? AND revision<=? ORDER BY revision DESC LIMIT 1
      )
      SELECT candidate.digest FROM candidate
      JOIN library_entry_revisions original ON original.entry_id=candidate.entry_id AND original.revision=candidate.revision
      JOIN library_entry_revisions selected ON selected.entry_id=candidate.entry_id AND selected.revision=?
      WHERE original.data=selected.data
    `)
      .get(entryId, revision, revision);
    if (match || revision !== 1) return match?.digest ?? null;

    // The released installer allocated a new entry ID on replacement. Only
    // an imported bundle can start above revision 1 in its first generation.
    // The verified original can satisfy an exact pin to 1. Never insert it
    // as a baseline for intermediate pins: asset edits left the same JSON.
    const first = this.db
      .stmt<[string], { generation: number; data: string }>(
        `SELECT g.generation,g.data FROM library_entries e
         JOIN plugin_generations g ON g.id='library:'||json_extract(e.data,'$.pluginBundle')
         WHERE e.id=? AND g.generation=1`,
      )
      .get(entryId);
    const member = first && decodeBundle(first).members.find((m) => m.id === entryId);
    if (
      !member?.skillDigest ||
      member.revision <= 1 ||
      this.skillRevision(entryId, member.revision) !== member.skillDigest
    )
      return null;
    const history = this.db
      .stmt<[number, string, number], { count: number }>(
        `SELECT COUNT(*) AS count FROM library_entry_revisions r
         JOIN library_entry_revisions imported ON imported.entry_id=r.entry_id AND imported.revision=?
         WHERE r.entry_id=? AND r.revision BETWEEN 1 AND ? AND r.data=imported.data`,
      )
      .get(member.revision, entryId, member.revision);
    return history?.count === member.revision ? member.skillDigest : null;
  }

  pendingDeliveries() {
    return this.db
      .stmt<[], PendingDelivery>(`SELECT id,generation,name,before_digest AS before,after_digest AS after,status
      FROM plugin_deliveries JOIN plugin_installations USING(id,generation) WHERE status <> 'delivered'`)
      .all();
  }

  finishDelivery(item: PendingDelivery, result: "delivered" | "needsAttention") {
    this.assertWriting();
    this.db
      .stmt(`UPDATE plugin_deliveries SET status=? WHERE id=? AND generation=? AND name=? AND status <> 'delivered'
      AND EXISTS(SELECT 1 FROM plugin_installations WHERE id=? AND generation=?)`)
      .run(result, item.id, item.generation, item.name, item.id, item.generation);
  }

  privateFields(scope: Omit<PluginStateKey, "key">) {
    this.#erasures?.ensure(scope.workspace, scope.installation);
    return this.db
      .stmt<[string, string, string], PluginStateValue & { key: string }>(
        "SELECT key,revision,value FROM plugin_state WHERE installation=? AND workspace=? AND subject=? AND key GLOB 'private.1.*' ORDER BY key LIMIT 65",
      )
      .all(scope.installation, scope.workspace, scope.subject);
  }

  state(key: PluginStateKey) {
    this.#erasures?.ensure(key.workspace, key.installation);
    return (
      this.db
        .stmt<[string, string, string, string], PluginStateValue>(
          "SELECT revision,value FROM plugin_state WHERE installation=? AND workspace=? AND subject=? AND key=?",
        )
        .get(key.installation, key.workspace, key.subject, key.key) ?? null
    );
  }

  initialGeneration(workspace: string, installation: string, subject: string) {
    if (!this.#erasures) return 0;
    if (workspace !== PLUGIN_HOME && this.#erasures.initialGeneration(workspace, installation, subject) === null)
      return null;
    return this.#erasures.initialGeneration(PLUGIN_HOME, installation, subject);
  }
  stateLocked(workspace: string, installation: string) {
    return !!(this.#erasures?.locked(PLUGIN_HOME, installation) || this.#erasures?.locked(workspace, installation));
  }
  dataBytes(workspace: string, installation: string) {
    return (
      this.db
        .stmt<[string, string], { total: number }>(
          "SELECT coalesce(sum(bytes),0) AS total FROM plugin_state WHERE workspace=? AND installation=?",
        )
        .get(workspace, installation)?.total ?? 0
    );
  }
  dataScopes(installation: string) {
    const scopes = new Set(this.#erasures?.lockedScopes(installation));
    const rows = this.db
      .stmt<[string], { workspace: string }>("SELECT DISTINCT workspace FROM plugin_state WHERE installation=?")
      .all(installation);
    for (const row of rows) scopes.add(row.workspace);
    return [...scopes].sort();
  }
  runtimeDirectory(installation: string, group: string) {
    if (!this.#erasures) throw Error("state_conflict");
    return this.#erasures.runtimeDirectory(installation, group);
  }
  totalDataBytes(installation: string) {
    const bytes =
      this.db
        .stmt<[string], { total: number }>(
          "SELECT coalesce(sum(bytes),0) AS total FROM plugin_state WHERE installation=?",
        )
        .get(installation)?.total ?? 0;
    return Math.min(Number.MAX_SAFE_INTEGER, bytes + (this.#erasures?.runtimeBytes(installation) ?? 0));
  }
  recordRemoval(_workspace: string, installation: string, removal: PluginRemoval) {
    this.#recordGlobalChange(installation, removal);
  }
  deleteAllData(installation: string) {
    this.#recordGlobalChange(installation);
  }
  #recordGlobalChange(installation: string, removal?: PluginRemoval) {
    this.assertWriting();
    if (removal?.deleteData !== false) {
      if (!this.#erasures) return erasePluginValues(this.db, PLUGIN_HOME, installation);
      // A global delete may confirm an interrupted local erasure, but it
      // cannot bypass a malformed marker or a different pending choice.
      for (const scope of this.#erasures.lockedScopes(installation))
        if (scope !== PLUGIN_HOME) this.#erasures.prepare(scope, installation);
    }
    this.#erasures?.prepare(PLUGIN_HOME, installation, removal);
  }
  deleteData(workspace: string, installation: string) {
    this.assertWriting();
    if (this.#erasures) this.#erasures.prepare(workspace, installation);
    else erasePluginValues(this.db, workspace, installation);
  }

  setState(key: PluginStateKey, expectedRevision: number, value: string) {
    this.assertWriting();
    const current = this.state(key);
    if ((current?.revision ?? 0) !== expectedRevision) throw new Error("state_conflict");
    // Account per installation just like the usage and removal views. A
    // replacement frees only its own subject's value, even for identical keys.
    const bytes = Buffer.byteLength(value) + Buffer.byteLength(key.key);
    const previous = current ? Buffer.byteLength(current.value) + Buffer.byteLength(key.key) : 0;
    const growth = bytes - previous;
    // Existing installations above the limit can shrink without losing data.
    if (growth > 0 && this.dataBytes(key.workspace, key.installation) + growth > 10 * 1024 * 1024)
      throw new Error("quota_exceeded");
    this.db
      .stmt(`INSERT INTO plugin_state(installation,workspace,subject,key,revision,value,bytes)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(installation,workspace,subject,key)
      DO UPDATE SET revision=excluded.revision,value=excluded.value,bytes=excluded.bytes`)
      .run(key.installation, key.workspace, key.subject, key.key, expectedRevision + 1, value, bytes);
    return expectedRevision + 1;
  }
}
