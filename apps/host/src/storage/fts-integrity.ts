import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { stripHostInternalChildEnv } from "../util/child-env.ts";

const tables = ["conv_fts", "conv_fts_aux"] as const;
export type FtsTableName = (typeof tables)[number];
export type FtsIssue = { table: FtsTableName; reason: "missing" | "corrupt" | "drift" };

/** Bounded startup hint. Only a full read-only check may authorize a repair. */
export function historyIndexHint(db: Database.Database): "empty" | "present" | "suspect" {
  const schema = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?");
  if (tables.some((table) => !schema.get(table) || !schema.get(`${table}_docsize`))) return "suspect";

  // Only read the rightmost leaf in each B-tree. Filtering docs by has_primary
  // or has_aux could scan the entire table when one tier has very few entries.
  const doc = db.prepare("SELECT rowid, has_primary, has_aux FROM conv_fts_docs ORDER BY rowid DESC LIMIT 1").get() as
    | { rowid: number; has_primary: number; has_aux: number }
    | undefined;
  for (const table of tables) {
    const last = db.prepare(`SELECT id FROM ${table}_docsize ORDER BY id DESC LIMIT 1`).pluck().get();
    if (last !== undefined && (!doc || Number(last) > doc.rowid)) return "suspect";
    const flag = table === "conv_fts" ? doc?.has_primary : doc?.has_aux;
    if (doc && Boolean(flag) !== (last === doc.rowid)) return "suspect";
  }
  if (doc) return "present";
  // Every Agent has a metadata document, even before its first turn.
  return db.prepare("SELECT 1 FROM agents LIMIT 1").get() ? "suspect" : "empty";
}

function checkTable(db: Database.Database, table: FtsTableName): FtsIssue["reason"] | null {
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table)) return "missing";

  // SQLite 3.44+ runs FTS5 xIntegrity for this table. The equivalent FTS5
  // INSERT ... 'integrity-check' holds the writer lock for the entire scan.
  const result = db.pragma(`integrity_check(${table})`, { simple: true });
  if (result !== "ok") {
    if (typeof result === "string" && /^(malformed inverted index for FTS5 table |fts5: corruption )/i.test(result)) {
      return "corrupt";
    }
    throw new Error(`Could not verify ${table}`);
  }

  // Confirm lost metadata in the reader's snapshot before planning a rebuild.
  if (
    table === "conv_fts" &&
    !db.prepare("SELECT 1 FROM conv_fts_docs LIMIT 1").get() &&
    db.prepare("SELECT 1 FROM agents LIMIT 1").get()
  )
    return "drift";

  // Equal cardinality alone misses an entry pointing at a document indexed only in the other tier.
  const flag = table === "conv_fts" ? "has_primary" : "has_aux";
  const drift = db
    .prepare(`
    SELECT (SELECT count(*) FROM conv_fts_docs WHERE ${flag} = 1) !=
           (SELECT count(*) FROM ${table}_docsize)
        OR EXISTS (
          SELECT 1 FROM ${table}_docsize d LEFT JOIN conv_fts_docs c ON c.rowid = d.id
          WHERE c.${flag} IS NOT 1
        ) AS mismatch`)
    .pluck()
    .get();
  return drift ? "drift" : null;
}

/** Run only in the storage helper. Release each WAL snapshot before checking the next tier. */
export function readFtsIssues(file: string): FtsIssue[] {
  const reader = new Database(file, { readonly: true, fileMustExist: true, timeout: 500 });
  try {
    if (reader.pragma("journal_mode", { simple: true }) !== "wal") throw new Error("Expected a WAL database");
    const check = reader.transaction((table: FtsTableName) => checkTable(reader, table));
    const issues: FtsIssue[] = [];
    for (const table of tables) {
      try {
        const reason = check(table);
        if (reason) issues.push({ table, reason });
      } catch (error) {
        if ((error as { code?: string }).code !== "SQLITE_CORRUPT_VTAB") throw error;
        issues.push({ table, reason: "corrupt" });
      }
    }
    return issues;
  } finally {
    reader.close();
  }
}

/** A process can be stopped even while SQLite is inside a long native call.
 * Share the packaged storage entry point, never the live WAL checkpoint thread. */
async function runHistoryReader(
  command: "--check-fts" | "--count-history",
  file: string,
  signal: AbortSignal,
): Promise<unknown> {
  const entry = new URL(
    import.meta.url.endsWith(".mjs") ? "./wal-checkpoint-worker.mjs" : "./wal-checkpoint-worker.ts",
    import.meta.url,
  );
  const env = stripHostInternalChildEnv(process.env, ["NODE_OPTIONS"]);
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(entry), command, file], {
    env,
    signal,
    windowsHide: true,
    timeout: command === "--check-fts" ? 120_000 : 30_000,
    killSignal: "SIGKILL",
    maxBuffer: 4096,
  }).catch((error: unknown) => {
    // Child errors may contain the database path and the entire command.
    if (signal.aborted) throw error;
    const reason = (error as { killed?: boolean }).killed ? "timed out" : "failed";
    const operation = command === "--check-fts" ? "integrity check" : "count";
    throw new Error(`History index ${operation} ${reason}`, { cause: error });
  });
  return JSON.parse(stdout);
}

export async function probeFtsIndexes(file: string, signal: AbortSignal): Promise<FtsIssue[]> {
  const issues = await runHistoryReader("--check-fts", file, signal);
  if (
    !Array.isArray(issues) ||
    issues.length > tables.length ||
    issues.some((issue) => !tables.includes(issue?.table) || !["missing", "corrupt", "drift"].includes(issue?.reason))
  )
    throw new Error("Invalid FTS integrity report");
  return issues;
}

type HistoryCounts = { docs: number; agents: number };

/** Both counts come from a single snapshot and one covering walk of conv_fts_docs_agent. */
export function historyCounts(db: Database.Database): HistoryCounts {
  const counts = db
    .prepare<[], HistoryCounts>(
      "SELECT coalesce(sum(n), 0) AS docs, count(*) AS agents FROM (SELECT count(*) AS n FROM conv_fts_docs GROUP BY agent_id)",
    )
    .get();
  if (!counts) throw new Error("Missing history index counts");
  return counts;
}

async function countInReader(file: string, signal: AbortSignal): Promise<HistoryCounts> {
  const counts = (await runHistoryReader("--count-history", file, signal)) as HistoryCounts;
  if (
    !Number.isSafeInteger(counts?.docs) ||
    !Number.isSafeInteger(counts.agents) ||
    counts.agents < 0 ||
    counts.docs < counts.agents
  )
    throw new Error("Invalid history index counts");
  return counts;
}

/** One reader and one cached result per Host. Never hold a writer transaction across the await. */
export function createHistoryCountReader(db: Database.Database) {
  let saved: { changes: number; version: number; counts: HistoryCounts } | undefined;
  let pending: Promise<HistoryCounts> | undefined;
  const revision = db.prepare<[], { changes: number; version: number }>(
    "SELECT total_changes() AS changes, data_version AS version FROM pragma_data_version",
  );
  // Rowids are assigned by SQLite. A high last id can overestimate after deletions,
  // but a low one keeps the inline count bounded without scanning for a threshold.
  const large = db.prepare("SELECT 1 FROM conv_fts_docs WHERE rowid > 32768 LIMIT 1");
  return async (signal: AbortSignal): Promise<HistoryCounts> => {
    signal.throwIfAborted();
    if (db.memory || db.inTransaction) return historyCounts(db);
    if (pending) await pending;
    signal.throwIfAborted();
    const rev = revision.get();
    if (!rev) throw new Error("Missing history reader revision");
    if (saved && saved.changes === rev.changes && saved.version === rev.version) return saved.counts;
    if (!large.get()) {
      const counts = historyCounts(db);
      saved = { ...rev, counts };
      return counts;
    }
    if (!pending) {
      pending = countInReader(db.name, signal)
        .then((counts) => {
          saved = { ...rev, counts };
          return counts;
        })
        .finally(() => {
          pending = undefined;
        });
    }
    return pending;
  };
}
