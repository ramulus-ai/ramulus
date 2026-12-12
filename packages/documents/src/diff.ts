// Pure line-level unified diff generator used for Spec revisions, Delta merges,
// and Global -> Project promote previews.
import type { UnifiedDiffFile } from "@ramulus/core";

interface DiffOp {
  kind: "equal" | "del" | "add";
  line: string;
}

const MAX_MYERS_D = 1024;

function normalizeDelBeforeAdd(ops: DiffOp[]): DiffOp[] {
  const out: DiffOp[] = [];
  let i = 0;
  while (i < ops.length) {
    const current = ops[i];
    if (!current) break;
    if (current.kind === "equal") {
      out.push(current);
      i++;
      continue;
    }
    const dels: DiffOp[] = [];
    const adds: DiffOp[] = [];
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

function diffLines(before: readonly string[], after: readonly string[]): DiffOp[] {
  const m = before.length;
  const n = after.length;

  // Trim common prefix and suffix to keep search tiny on typical edits.
  let prefix = 0;
  while (prefix < m && prefix < n && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (suffix < m - prefix && suffix < n - prefix && before[m - 1 - suffix] === after[n - 1 - suffix]) {
    suffix++;
  }

  const midA = before.slice(prefix, m - suffix);
  const midB = after.slice(prefix, n - suffix);
  const ops: DiffOp[] = [];
  for (let i = 0; i < prefix; i++) {
    const line = before[i];
    if (line !== undefined) ops.push({ kind: "equal", line });
  }

  const aLen = midA.length;
  const bLen = midB.length;
  if (aLen === 0) {
    for (const line of midB) ops.push({ kind: "add", line });
  } else if (bLen === 0) {
    for (const line of midA) ops.push({ kind: "del", line });
  } else {
    const maxD = Math.min(aLen + bLen, MAX_MYERS_D);
    const trace: Int32Array[] = [];
    let finalD = -1;

    const v0 = new Int32Array(1);
    let x0 = 0;
    let y0 = 0;
    while (x0 < aLen && y0 < bLen && midA[x0] === midB[y0]) {
      x0++;
      y0++;
    }
    v0[0] = x0;
    trace.push(v0);
    if (x0 === aLen && y0 === bLen) finalD = 0;

    for (let d = 1; d <= maxD && finalD === -1; d++) {
      const prev = trace[d - 1];
      if (!prev) break;
      const cur = new Int32Array(2 * d + 1).fill(-1);
      for (let k = -d; k <= d; k += 2) {
        const prevIns = k < d ? (prev[k + 1 + d - 1] ?? -1) : -1;
        const canIns = prevIns >= 0 && prevIns - (k + 1) < bLen;
        const prevDel = k > -d ? (prev[k - 1 + d - 1] ?? -1) : -1;
        const canDel = prevDel >= 0 && prevDel < aLen;
        if (!canIns && !canDel) continue;

        let x: number;
        if (canIns && (!canDel || prevDel < prevIns)) {
          x = prevIns;
        } else {
          x = prevDel + 1;
        }
        let y = x - k;
        while (x < aLen && y < bLen && midA[x] === midB[y]) {
          x++;
          y++;
        }
        cur[k + d] = x;
        if (x === aLen && y === bLen) {
          finalD = d;
          break;
        }
      }
      trace.push(cur);
    }

    if (finalD !== -1) {
      const midRev: DiffOp[] = [];
      let x = aLen;
      let y = bLen;
      for (let d = finalD; d > 0; d--) {
        const prev = trace[d - 1];
        if (!prev) break;
        const k = x - y;
        const prevIns = k < d ? (prev[k + 1 + d - 1] ?? -1) : -1;
        const canIns = prevIns >= 0 && prevIns - (k + 1) < bLen;
        const prevDel = k > -d ? (prev[k - 1 + d - 1] ?? -1) : -1;
        const canDel = prevDel >= 0 && prevDel < aLen;
        const choseIns = canIns && (!canDel || prevDel < prevIns);
        const prevK = choseIns ? k + 1 : k - 1;
        const prevX = choseIns ? prevIns : prevDel;
        const prevY = prevX - prevK;
        while (x > prevX && y > prevY) {
          x--;
          y--;
          midRev.push({ kind: "equal", line: midB[y] ?? "" });
        }
        if (choseIns) {
          y--;
          midRev.push({ kind: "add", line: midB[y] ?? "" });
        } else {
          x--;
          midRev.push({ kind: "del", line: midA[x] ?? "" });
        }
      }
      while (x > 0 && y > 0) {
        x--;
        y--;
        midRev.push({ kind: "equal", line: midB[y] ?? "" });
      }
      midRev.reverse();
      ops.push(...normalizeDelBeforeAdd(midRev));
    } else {
      for (const line of midA) ops.push({ kind: "del", line });
      for (const line of midB) ops.push({ kind: "add", line });
    }
  }

  for (let i = m - suffix; i < m; i++) {
    const line = before[i];
    if (line !== undefined) ops.push({ kind: "equal", line });
  }
  return ops;
}

export function buildUnifiedDiff(
  path: string,
  beforeText: string | null,
  afterText: string | null,
  contextLines = 3,
): UnifiedDiffFile {
  if (beforeText === afterText) {
    return { path, status: "unchanged", additions: 0, deletions: 0, patch: "" };
  }
  const status: UnifiedDiffFile["status"] = beforeText === null ? "added" : afterText === null ? "deleted" : "modified";
  const aLines = beforeText === null ? [] : beforeText.replace(/\r\n/g, "\n").split("\n");
  const bLines = afterText === null ? [] : afterText.replace(/\r\n/g, "\n").split("\n");
  const ops = diffLines(aLines, bLines);

  let additions = 0;
  let deletions = 0;
  for (const op of ops) {
    if (op.kind === "add") additions++;
    else if (op.kind === "del") deletions++;
  }

  // Group changed indices into context-bounded hunks.
  const changedIndices: number[] = [];
  for (const [i, op] of ops.entries()) {
    if (op.kind !== "equal") changedIndices.push(i);
  }
  if (changedIndices.length === 0) {
    return { path, status: "unchanged", additions: 0, deletions: 0, patch: "" };
  }

  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = hunks[hunks.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      hunks.push({ start, end });
    }
  }

  const out: string[] = [
    `--- ${beforeText === null ? "/dev/null" : `a/${path}`}`,
    `+++ ${afterText === null ? "/dev/null" : `b/${path}`}`,
  ];

  // Track 1-based line numbers before each op.
  const aNumBefore: number[] = [];
  const bNumBefore: number[] = [];
  let curA = 1;
  let curB = 1;
  for (const op of ops) {
    aNumBefore.push(curA);
    bNumBefore.push(curB);
    if (op.kind === "equal") {
      curA++;
      curB++;
    } else if (op.kind === "del") {
      curA++;
    } else {
      curB++;
    }
  }

  for (const h of hunks) {
    const slice = ops.slice(h.start, h.end + 1);
    const aCount = slice.filter((o) => o.kind !== "add").length;
    const bCount = slice.filter((o) => o.kind !== "del").length;
    const aStart = aCount === 0 ? Math.max(0, (aNumBefore[h.start] ?? 1) - 1) : (aNumBefore[h.start] ?? 1);
    const bStart = bCount === 0 ? Math.max(0, (bNumBefore[h.start] ?? 1) - 1) : (bNumBefore[h.start] ?? 1);
    out.push(`@@ -${aStart},${aCount} +${bStart},${bCount} @@`);
    for (const op of slice) {
      const prefix = op.kind === "add" ? "+" : op.kind === "del" ? "-" : " ";
      out.push(`${prefix}${op.line}`);
    }
  }

  return { path, status, additions, deletions, patch: out.join("\n") };
}
