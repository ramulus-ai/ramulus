// Safe JSON deserialization helpers for SQLite `data` columns.
// Prevents a single truncated or corrupted row from throwing `SyntaxError` and crashing
// `host.snapshot()`, startup recovery, or API reads, while reporting incidents to Host health telemetry.

export type CorruptRowReporter = (table: string, detail: string) => void;

/** Parses a persisted JSON value that must be a non-null object; returns `null` and reports on failure. */
export function safeParseStoredJson<T>(raw: string, table: string, report?: CorruptRowReporter): T | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      report?.(table, `Expected JSON object in ${table}`);
      return null;
    }
    return parsed as T;
  } catch (error) {
    report?.(table, error instanceof Error ? error.message : String(error));
    return null;
  }
}

/** Parses an optional `{ data: string }` row, applying an optional normalizer with fault isolation. */
export function safeParseStoredRow<T>(
  row: { data: string } | undefined | null,
  table: string,
  report?: CorruptRowReporter,
  normalize?: (value: T) => T,
): T | null {
  if (!row) return null;
  const parsed = safeParseStoredJson<T>(row.data, table, report);
  if (!parsed) return null;
  if (!normalize) return parsed;
  try {
    return normalize(parsed);
  } catch (error) {
    report?.(table, `normalize failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** Parses an array of `{ data: string }` rows, skipping corrupt rows instead of throwing. */
export function safeParseStoredRows<T>(
  rows: readonly { data: string }[],
  table: string,
  report?: CorruptRowReporter,
  normalize?: (value: T) => T,
): T[] {
  const out: T[] = [];
  for (const row of rows) {
    const item = safeParseStoredRow<T>(row, table, report, normalize);
    if (item !== null) out.push(item);
  }
  return out;
}
