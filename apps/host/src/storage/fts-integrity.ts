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
  return doc ? "present" : "empty";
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
export async function probeFtsIndexes(file: string, signal: AbortSignal): Promise<FtsIssue[]> {
  const entry = new URL(
    import.meta.url.endsWith(".mjs") ? "./wal-checkpoint-worker.mjs" : "./wal-checkpoint-worker.ts",
    import.meta.url,
  );
  const env = stripHostInternalChildEnv(process.env, ["NODE_OPTIONS"]);
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
  const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(entry), "--check-fts", file], {
    env,
    signal,
    windowsHide: true,
    timeout: 120_000,
    killSignal: "SIGKILL",
    maxBuffer: 4096,
  }).catch((error: unknown) => {
    // Child errors may contain the database path and the entire command.
    if (signal.aborted) throw error;
    const reason = (error as { killed?: boolean }).killed ? "timed out" : "failed";
    throw new Error(`History index integrity check ${reason}`, { cause: error });
  });
  const issues: unknown = JSON.parse(stdout);
  if (
    !Array.isArray(issues) ||
    issues.length > tables.length ||
    issues.some((issue) => !tables.includes(issue?.table) || !["missing", "corrupt", "drift"].includes(issue?.reason))
  )
    throw new Error("Invalid FTS integrity report");
  return issues;
}
