// Pure unified diff parser: structured hunks, old/new line numbers, addition/deletion counts,
// intra-line word-diff highlights and side-by-side split alignment.

import { diffLineRanges, splitDiffTextLines } from "@ramulus/core";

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

export { splitDiffTextLines };

/** Expand only for a visible preview. Collapsed counters use the shared ranges directly. */
export function diffLineArrays(
  before: readonly string[],
  after: readonly string[],
  maxEditDistance?: number,
): LineDiffOp[] {
  const out: LineDiffOp[] = [];
  let old = 0;
  let next = 0;
  const context = (end: number) => {
    while (old < end) {
      out.push({ kind: "equal", oldLine: old + 1, newLine: next + 1, text: before[old] ?? "" });
      old++;
      next++;
    }
  };
  for (const change of diffLineRanges(before, after, maxEditDistance)) {
    context(change.oldStart);
    for (; old < change.oldEnd; old++) {
      out.push({ kind: "del", oldLine: old + 1, newLine: null, text: before[old] ?? "" });
    }
    for (; next < change.newEnd; next++) {
      out.push({ kind: "add", oldLine: null, newLine: next + 1, text: after[next] ?? "" });
    }
  }
  context(before.length);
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
  const rawLines = splitDiffTextLines(patch);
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
