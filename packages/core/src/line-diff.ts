/** Logical lines used in both file previews and compact conversation counts. */
export function splitDiffTextLines(text: string | null): string[] {
  if (!text) return [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** Zero-based half-open ranges. Lines outside the ranges are unchanged. */
interface LineChange {
  oldStart: number;
  oldEnd: number;
  newStart: number;
  newEnd: number;
}

/**
 * Bounded Myers search shared by the on-screen diff and the Host. Keep only
 * the changed ranges, even for a large file with edits at opposite ends.
 */
export function diffLineRanges(
  before: readonly string[],
  after: readonly string[],
  maxEditDistance = 1024,
): LineChange[] {
  let start = 0;
  let oldEnd = before.length;
  let newEnd = after.length;
  while (start < oldEnd && start < newEnd && before[start] === after[start]) start++;
  while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const n = oldEnd - start;
  const m = newEnd - start;
  if (!n && !m) return [];
  const limit = Math.min(n + m, maxEditDistance);
  if (!n || !m) return [{ oldStart: start, oldEnd, newStart: start, newEnd }];
  if (Math.abs(n - m) > limit) return alignLargeEdit(before, after, start, oldEnd, newEnd);

  // At depth d, a path with j insertions has d-j deletions, so y = x - d + 2*j.
  // Store just the d+1 reachable diagonals for reconstructing the edit script.
  let prev = new Int32Array([0]);
  const trace = [prev];
  // Repeated blocks can extend many paths over the same lines. Bound rescans
  // as well as the number of paths, even for very large, repetitive inputs.
  let matchesLeft = 4 * (n + m) + limit * limit;
  for (let d = 1; d <= limit; d++) {
    const cur = new Int32Array(d + 1);
    for (let j = 0; j <= d; j++) {
      const insert = prev[j - 1] ?? -1;
      const remove = prev[j] ?? -1;
      let x = Math.max(insert, remove + 1);
      let y = x - d + 2 * j;
      while (x < n && y < m && before[start + x] === after[start + y]) {
        if (--matchesLeft < 0) return alignLargeEdit(before, after, start, oldEnd, newEnd);
        x++;
        y++;
      }
      cur[j] = x;
      if (x === n && y === m) return changedRanges(trace, start, j);
    }
    trace.push(cur);
    prev = cur;
  }
  return alignLargeEdit(before, after, start, oldEnd, newEnd);
}

// Past the search budget, preserve ordered matches in linear time instead of
// counting every untouched line between two distant edits as a replacement.
// Greedy matches yield a valid edit script, though not always the shortest.
function alignLargeEdit(
  before: readonly string[],
  after: readonly string[],
  start: number,
  oldEnd: number,
  newEnd: number,
): LineChange[] {
  const first = new Map<string, number>();
  const next = new Int32Array(newEnd - start);
  for (let j = newEnd - 1; j >= start; j--) {
    const line = after[j] ?? "";
    next[j - start] = first.get(line) ?? newEnd;
    first.set(line, j);
  }
  const changes: LineChange[] = [];
  let oldStart = start;
  let newStart = start;
  for (let i = start; i < oldEnd && newStart < newEnd; i++) {
    const line = before[i] ?? "";
    let j = first.get(line);
    if (j === undefined) continue;
    while (j < newStart) j = next[j - start] ?? newEnd;
    if (j === newEnd) {
      first.delete(line);
      continue;
    }
    first.set(line, next[j - start] ?? newEnd);
    if (i !== oldStart || j !== newStart) changes.push({ oldStart, oldEnd: i, newStart, newEnd: j });
    oldStart = i + 1;
    newStart = j + 1;
  }
  if (oldStart < oldEnd || newStart < newEnd) changes.push({ oldStart, oldEnd, newStart, newEnd });
  return changes;
}

function changedRanges(trace: Int32Array[], start: number, insertions: number): LineChange[] {
  const reversed: LineChange[] = [];
  for (let d = trace.length; d > 0; d--) {
    const prev = trace[d - 1];
    if (!prev) break;
    const insert = prev[insertions - 1] ?? -1;
    const remove = prev[insertions] ?? -1;
    const adding = insert > remove;
    if (adding) insertions--;
    const x = start + (adding ? insert : remove);
    const y = x - (d - 1) + 2 * insertions;
    const oldEnd = adding ? x : x + 1;
    const newEnd = adding ? y + 1 : y;
    const next = reversed.at(-1);
    if (next && oldEnd === next.oldStart && newEnd === next.newStart) {
      next.oldStart = x;
      next.newStart = y;
    } else {
      reversed.push({ oldStart: x, oldEnd, newStart: y, newEnd });
    }
  }
  return reversed.reverse();
}
