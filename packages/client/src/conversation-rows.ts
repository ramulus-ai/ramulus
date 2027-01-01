// A publish can skip intermediate snapshots. Only apply an edit to its exact
// source array, and keep both keys weak so a live tail never retains its history.
const edits = new WeakMap<readonly unknown[], WeakMap<readonly unknown[], readonly number[]>>();

export function recordRowEdits<T>(before: readonly T[], after: T[], indices: readonly number[]): T[] {
  edits.set(after, new WeakMap<readonly unknown[], readonly number[]>([[before, indices]]));
  return after;
}

/** Replace one row or append the next one without changing any other position. */
export function withRow<T>(before: readonly T[], index: number, row: T): T[] {
  const after = before.slice();
  after[index] = row;
  return recordRowEdits(before, after, [index]);
}

export function projectRows<T extends object>(
  rows: readonly T[],
  previous: readonly T[] | undefined,
  projected: T[] | undefined,
  project: (row: T) => T,
): T[] {
  if (!previous || !projected) return rows.map(project);
  if (previous === rows) return projected;
  const indices = edits.get(rows)?.get(previous);
  if (indices) {
    const next = projected.slice();
    for (const index of indices) {
      const row = rows[index];
      if (row) next[index] = project(row);
    }
    return next;
  }

  // Pages, reorders and coalesced publications can change any subset of rows.
  if (previous.length !== rows.length) {
    return rows.map((row, index) => (previous[index] === row ? (projected[index] ?? project(row)) : project(row)));
  }
  let next: T[] | undefined;
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index];
    if (!row || previous[index] === row) continue;
    next ??= projected.slice();
    next[index] = project(row);
  }
  return next ?? projected;
}
