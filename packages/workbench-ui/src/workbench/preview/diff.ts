// Pure unified diff parser: structured hunks, old/new line numbers, addition/deletion counts,
// intra-line word-diff highlights and side-by-side split alignment.

export interface DiffSegment {
  text: string;
  changed: boolean;
}

export interface DiffLine {
  kind: "context" | "added" | "removed" | "meta";
  oldLine: number | null;
  newLine: number | null;
  text: string;
  segments?: DiffSegment[];
}

export interface DiffHunk {
  index: number;
  header: string;
  oldStart: number;
  newStart: number;
  lines: DiffLine[];
}

export interface ParsedDiff {
  hunks: DiffHunk[];
  additions: number;
  deletions: number;
  truncated: boolean;
}

export interface SplitDiffRow {
  left: DiffLine | null;
  right: DiffLine | null;
}

export interface LineDiffOp {
  kind: "equal" | "del" | "add";
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

const DEFAULT_MAX_MYERS_D = 1024;

/** Splits a file snapshot into lines, normalizing CRLF and ignoring one trailing newline. */
export function splitDiffTextLines(text: string | null): string[] {
  if (text === null || text === "") return [];
  return text.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
}

function normalizeDelBeforeAdd(ops: LineDiffOp[]): LineDiffOp[] {
  const out: LineDiffOp[] = [];
  let i = 0;
  while (i < ops.length) {
    const cur = ops[i];
    if (!cur) break;
    if (cur.kind === "equal") {
      out.push(cur);
      i++;
      continue;
    }
    const dels: LineDiffOp[] = [];
    const adds: LineDiffOp[] = [];
    while (i < ops.length) {
      const op = ops[i];
      if (!op || op.kind === "equal") break;
      if (op.kind === "del") dels.push(op);
      else adds.push(op);
      i++;
    }
    out.push(...dels, ...adds);
  }
  return out;
}

/**
 * Computes a minimal line-level edit script using common prefix/suffix trimming + compact-trace
 * Myers O((N + M) * D) search. Keeps memory O(D^2) independent of file length so scattered edits
 * in multi-thousand-line files stay exact and sub-millisecond.
 */
export function diffLineArrays(
  before: readonly string[],
  after: readonly string[],
  maxEditDistance = DEFAULT_MAX_MYERS_D,
): LineDiffOp[] {
  const totalBefore = before.length;
  const totalAfter = after.length;
  if (totalBefore === 0 && totalAfter === 0) return [];

  let pre = 0;
  while (pre < totalBefore && pre < totalAfter && before[pre] === after[pre]) pre++;
  let suf = 0;
  while (
    suf < totalBefore - pre &&
    suf < totalAfter - pre &&
    before[totalBefore - 1 - suf] === after[totalAfter - 1 - suf]
  ) {
    suf++;
  }

  const out: LineDiffOp[] = [];
  for (let i = 0; i < pre; i++) {
    out.push({ kind: "equal", oldLine: i + 1, newLine: i + 1, text: after[i] ?? "" });
  }

  const n = totalBefore - pre - suf;
  const m = totalAfter - pre - suf;

  if (n === 0) {
    for (let j = 0; j < m; j++) {
      out.push({ kind: "add", oldLine: null, newLine: pre + j + 1, text: after[pre + j] ?? "" });
    }
  } else if (m === 0) {
    for (let i = 0; i < n; i++) {
      out.push({ kind: "del", oldLine: pre + i + 1, newLine: null, text: before[pre + i] ?? "" });
    }
  } else {
    const maxD = Math.min(n + m, maxEditDistance);
    const trace: Int32Array[] = [];
    let finalD = -1;

    // Compact V storage: at depth d, only diagonals k in [-d, d] are reachable -> index = k + d.
    const v0 = new Int32Array(1);
    let x0 = 0;
    let y0 = 0;
    while (x0 < n && y0 < m && before[pre + x0] === after[pre + y0]) {
      x0++;
      y0++;
    }
    v0[0] = x0;
    trace.push(v0);
    if (x0 === n && y0 === m) {
      finalD = 0;
    }

    for (let d = 1; d <= maxD && finalD === -1; d++) {
      const prev = trace[d - 1];
      if (!prev) break;
      const cur = new Int32Array(2 * d + 1).fill(-1);
      for (let k = -d; k <= d; k += 2) {
        const prevIns = k < d ? (prev[k + 1 + d - 1] ?? -1) : -1;
        const canIns = prevIns >= 0 && prevIns - (k + 1) < m;
        const prevDel = k > -d ? (prev[k - 1 + d - 1] ?? -1) : -1;
        const canDel = prevDel >= 0 && prevDel < n;
        if (!canIns && !canDel) continue;

        let x: number;
        if (canIns && (!canDel || prevDel < prevIns)) {
          x = prevIns;
        } else {
          x = prevDel + 1;
        }
        let y = x - k;
        while (x < n && y < m && before[pre + x] === after[pre + y]) {
          x++;
          y++;
        }
        cur[k + d] = x;
        if (x === n && y === m) {
          finalD = d;
          break;
        }
      }
      trace.push(cur);
    }

    if (finalD !== -1) {
      const midRev: LineDiffOp[] = [];
      let x = n;
      let y = m;
      for (let d = finalD; d > 0; d--) {
        const prev = trace[d - 1];
        if (!prev) break;
        const k = x - y;
        const prevIns = k < d ? (prev[k + 1 + d - 1] ?? -1) : -1;
        const canIns = prevIns >= 0 && prevIns - (k + 1) < m;
        const prevDel = k > -d ? (prev[k - 1 + d - 1] ?? -1) : -1;
        const canDel = prevDel >= 0 && prevDel < n;
        const choseIns = canIns && (!canDel || prevDel < prevIns);
        const prevK = choseIns ? k + 1 : k - 1;
        const prevX = choseIns ? prevIns : prevDel;
        const prevY = prevX - prevK;
        while (x > prevX && y > prevY) {
          x--;
          y--;
          midRev.push({
            kind: "equal",
            oldLine: pre + x + 1,
            newLine: pre + y + 1,
            text: after[pre + y] ?? "",
          });
        }
        if (choseIns) {
          y--;
          midRev.push({ kind: "add", oldLine: null, newLine: pre + y + 1, text: after[pre + y] ?? "" });
        } else {
          x--;
          midRev.push({ kind: "del", oldLine: pre + x + 1, newLine: null, text: before[pre + x] ?? "" });
        }
      }
      while (x > 0 && y > 0) {
        x--;
        y--;
        midRev.push({
          kind: "equal",
          oldLine: pre + x + 1,
          newLine: pre + y + 1,
          text: after[pre + y] ?? "",
        });
      }
      midRev.reverse();
      out.push(...normalizeDelBeforeAdd(midRev));
    } else {
      // Bounded fallback only when edit distance itself exceeds maxEditDistance (>1000 changed lines).
      for (let i = 0; i < n; i++) {
        out.push({ kind: "del", oldLine: pre + i + 1, newLine: null, text: before[pre + i] ?? "" });
      }
      for (let j = 0; j < m; j++) {
        out.push({ kind: "add", oldLine: null, newLine: pre + j + 1, text: after[pre + j] ?? "" });
      }
    }
  }

  for (let s = 0; s < suf; s++) {
    const oldIdx = totalBefore - suf + s;
    const newIdx = totalAfter - suf + s;
    out.push({ kind: "equal", oldLine: oldIdx + 1, newLine: newIdx + 1, text: after[newIdx] ?? "" });
  }

  return out;
}

const HUNK_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/;

/** Computes fast prefix/suffix word-level diff highlights for a modified line pair. */
export function computeInlineDiff(oldText: string, newText: string): [DiffSegment[], DiffSegment[]] {
  if (oldText.length > 600 || newText.length > 600 || oldText === newText) {
    return [[{ text: oldText, changed: false }], [{ text: newText, changed: false }]];
  }
  const a = oldText.match(/\w+|\s+|[^\w\s]+/g) ?? [oldText];
  const b = newText.match(/\w+|\s+|[^\w\s]+/g) ?? [newText];

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;

  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA--;
    endB--;
  }

  const build = (tokens: string[], midEnd: number): DiffSegment[] => {
    const out: DiffSegment[] = [];
    const prefix = tokens.slice(0, start).join("");
    const middle = tokens.slice(start, midEnd + 1).join("");
    const suffix = tokens.slice(midEnd + 1).join("");
    if (prefix) out.push({ text: prefix, changed: false });
    if (middle) out.push({ text: middle, changed: true });
    if (suffix) out.push({ text: suffix, changed: false });
    return out.length ? out : [{ text: "", changed: false }];
  };

  return [build(a, endA), build(b, endB)];
}

function attachInlineDiffs(lines: DiffLine[]) {
  let i = 0;
  while (i < lines.length) {
    if (lines[i]?.kind !== "removed") {
      i++;
      continue;
    }
    const delStart = i;
    while (i < lines.length && lines[i]?.kind === "removed") i++;
    const addStart = i;
    while (i < lines.length && lines[i]?.kind === "added") i++;
    const pairCount = Math.min(addStart - delStart, i - addStart);
    for (let k = 0; k < pairCount; k++) {
      const removed = lines[delStart + k];
      const added = lines[addStart + k];
      if (!removed || !added) continue;
      const [remSegs, addSegs] = computeInlineDiff(removed.text, added.text);
      removed.segments = remSegs;
      added.segments = addSegs;
    }
  }
}

export function parseUnifiedDiff(patch: string, maxLines = 5000): ParsedDiff {
  const rawLines = patch.replace(/\n$/, "").split("\n");
  const truncated = rawLines.length > maxLines;
  const slice = rawLines.slice(0, maxLines);

  const hunks: DiffHunk[] = [];
  let current: DiffHunk | null = null;
  let oldNum = 0;
  let newNum = 0;
  let additions = 0;
  let deletions = 0;

  for (const raw of slice) {
    const hunkMatch = HUNK_RE.exec(raw);
    if (hunkMatch?.[1] && hunkMatch[2]) {
      oldNum = Number(hunkMatch[1]);
      newNum = Number(hunkMatch[2]);
      current = {
        index: hunks.length,
        header: raw,
        oldStart: oldNum,
        newStart: newNum,
        lines: [],
      };
      hunks.push(current);
      continue;
    }
    if (!current) continue;
    if (raw.startsWith("diff --git ")) {
      current = null;
      continue;
    }
    if (raw.startsWith("+")) {
      additions++;
      current.lines.push({ kind: "added", oldLine: null, newLine: newNum++, text: raw.slice(1) });
    } else if (raw.startsWith("-")) {
      deletions++;
      current.lines.push({ kind: "removed", oldLine: oldNum++, newLine: null, text: raw.slice(1) });
    } else if (raw.startsWith("\\")) {
      current.lines.push({ kind: "meta", oldLine: null, newLine: null, text: raw });
    } else {
      const content = raw.startsWith(" ") ? raw.slice(1) : raw;
      current.lines.push({ kind: "context", oldLine: oldNum++, newLine: newNum++, text: content });
    }
  }

  for (const hunk of hunks) attachInlineDiffs(hunk.lines);
  return { hunks, additions, deletions, truncated };
}

export function buildSplitRows(lines: readonly DiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] as DiffLine;
    if (line.kind === "context") {
      rows.push({ left: line, right: line });
      i++;
      continue;
    }
    if (line.kind === "meta") {
      rows.push({ left: line, right: null });
      i++;
      continue;
    }
    const removed: DiffLine[] = [];
    const added: DiffLine[] = [];
    while (i < lines.length && lines[i]?.kind === "removed") {
      removed.push(lines[i] as DiffLine);
      i++;
    }
    while (i < lines.length && lines[i]?.kind === "added") {
      added.push(lines[i] as DiffLine);
      i++;
    }
    const count = Math.max(removed.length, added.length);
    for (let k = 0; k < count; k++) {
      rows.push({ left: removed[k] ?? null, right: added[k] ?? null });
    }
  }
  return rows;
}
