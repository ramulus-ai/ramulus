// Shared read-only SQLite row iterator for external native CLI metadata databases
// (e.g. OpenCode opencode.db, Antigravity conversation_summaries.db).
import Database from "better-sqlite3";

export type ReadOnlySqliteRow = Record<string, unknown>;

export async function* queryReadOnlySqlite(
  dbPath: string,
  sql: string,
  params: readonly unknown[] = [],
): AsyncGenerator<ReadOnlySqliteRow> {
  const ro = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 1_000 });
  try {
    let count = 0;
    for (const row of ro.prepare(sql).iterate(...params)) {
      yield row as ReadOnlySqliteRow;
      if (++count % 256 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    }
  } finally {
    ro.close();
  }
}
