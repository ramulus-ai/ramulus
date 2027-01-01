// Compact inline line-numbered diff preview for Level-3 file edit disclosure inside the thread.
// Supports both native unified `patch` (Codex) and `oldText`/`newText` snapshots (Claude/ACP/Pi),
// MultiEdit same-file hunk aggregation, intra-line word-diff highlights, and clickable line numbers.
import { type FileDiff, isFileContentPatch } from "@ramulus/core";
import { memo, useEffect, useMemo, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import {
  computeInlineDiff,
  type DiffSegment,
  diffLineArrays,
  parseUnifiedDiff,
  splitDiffTextLines,
} from "./preview/diff.ts";

export interface InlineDiffRow {
  kind: "ctx" | "add" | "del" | "gap";
  lineNo: number | null;
  text: string;
  segments?: DiffSegment[];
}

const MAX_PREVIEW_ROWS = 48;
const CONTEXT_LINES = 2;

function attachWordDiffs(rows: InlineDiffRow[]) {
  let i = 0;
  while (i < rows.length) {
    if (rows[i]?.kind !== "del") {
      i++;
      continue;
    }
    const delStart = i;
    while (i < rows.length && rows[i]?.kind === "del") i++;
    const addStart = i;
    while (i < rows.length && rows[i]?.kind === "add") i++;
    const pairs = Math.min(addStart - delStart, i - addStart);
    for (let k = 0; k < pairs; k++) {
      const delRow = rows[delStart + k];
      const addRow = rows[addStart + k];
      if (!delRow || !addRow) continue;
      const [delSegs, addSegs] = computeInlineDiff(delRow.text, addRow.text);
      delRow.segments = delSegs;
      addRow.segments = addSegs;
    }
  }
}

function buildRowsFromSingleDiff(diff: FileDiff): InlineDiffRow[] {
  // Prefer native unified diff patch (e.g. Codex `fileChange`).
  if (diff.patch && (diff.patch.trim() || isFileContentPatch(diff))) {
    const patch = diff.patch.replace(/\n…\[diff truncated\]$/, "");
    if (isFileContentPatch(diff)) {
      const kind = diff.changeKind === "delete" ? "del" : "add";
      return splitDiffTextLines(patch).map((text, i) => ({ kind, lineNo: i + 1, text }));
    }
    const parsed = parseUnifiedDiff(patch, 400);
    const out: InlineDiffRow[] = [];
    for (let hi = 0; hi < parsed.hunks.length; hi++) {
      const hunk = parsed.hunks[hi];
      if (!hunk) continue;
      if (hi > 0) out.push({ kind: "gap", lineNo: null, text: hunk.header || "···" });
      for (const line of hunk.lines) {
        if (line.kind === "meta") continue;
        out.push({
          kind: line.kind === "added" ? "add" : line.kind === "removed" ? "del" : "ctx",
          lineNo: line.newLine ?? line.oldLine,
          text: line.text,
          ...(line.segments ? { segments: line.segments } : {}),
        });
      }
    }
    if (out.length > 0) return out;
    // Fallback if patch lacked @@ headers (raw +/- lines).
    const fallback: InlineDiffRow[] = [];
    let ln = 1;
    const lines = splitDiffTextLines(patch);
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i] ?? "";
      if (/^---[ \t]/.test(raw) && /^\+\+\+[ \t]/.test(lines[i + 1] ?? "")) {
        i++;
        continue;
      }
      if (raw.startsWith("diff --git ") || raw.startsWith("\\ No newline")) continue;
      if (raw.startsWith("+")) fallback.push({ kind: "add", lineNo: ln++, text: raw.slice(1) });
      else if (raw.startsWith("-")) fallback.push({ kind: "del", lineNo: ln, text: raw.slice(1) });
      else fallback.push({ kind: "ctx", lineNo: ln++, text: raw.startsWith(" ") ? raw.slice(1) : raw });
    }
    attachWordDiffs(fallback);
    return fallback;
  }

  const before = splitDiffTextLines(diff.oldText);
  const after = splitDiffTextLines(diff.newText);
  const ops = diffLineArrays(before, after);

  const raw: InlineDiffRow[] = ops.map((op) =>
    op.kind === "equal"
      ? { kind: "ctx", lineNo: op.newLine, text: op.text }
      : op.kind === "del"
        ? { kind: "del", lineNo: op.oldLine, text: op.text }
        : { kind: "add", lineNo: op.newLine, text: op.text },
  );

  attachWordDiffs(raw);

  // Filter context lines to stay tight around changed hunks.
  const keep = new Uint8Array(raw.length);
  for (let idx = 0; idx < raw.length; idx++) {
    if (raw[idx]?.kind !== "ctx") {
      const lo = Math.max(0, idx - CONTEXT_LINES);
      const hi = Math.min(raw.length - 1, idx + CONTEXT_LINES);
      for (let k = lo; k <= hi; k++) keep[k] = 1;
    }
  }

  const hunks: InlineDiffRow[] = [];
  let skipping = false;
  for (let idx = 0; idx < raw.length; idx++) {
    if (keep[idx]) {
      if (skipping && hunks.length > 0) hunks.push({ kind: "gap", lineNo: null, text: "···" });
      skipping = false;
      hunks.push(raw[idx] as InlineDiffRow);
    } else {
      skipping = true;
    }
  }
  return hunks;
}

/**
 * Truncates long inline previews to `maxRows` while preventing a large contiguous deletion block
 * inside a replacement hunk (`del` immediately followed by `add`) from starving all green `+` lines.
 */
function truncatePreviewRows(
  combined: readonly InlineDiffRow[],
  maxRows: number,
): { rows: InlineDiffRow[]; truncated: boolean } {
  if (combined.length <= maxRows) {
    return { rows: [...combined], truncated: false };
  }
  const out: InlineDiffRow[] = [];
  let i = 0;
  while (i < combined.length && out.length < maxRows) {
    const row = combined[i];
    if (!row) break;
    if (row.kind === "del") {
      let delEnd = i;
      while (delEnd < combined.length && combined[delEnd]?.kind === "del") delEnd++;
      const delLen = delEnd - i;
      const followedByAdd = combined[delEnd]?.kind === "add";
      const remaining = maxRows - out.length;
      if (followedByAdd && remaining >= 10 && delLen + 6 > remaining) {
        const keepDel = Math.max(4, Math.floor((remaining - 1) / 2));
        for (let k = 0; k < keepDel; k++) {
          const item = combined[i + k];
          if (item) out.push(item);
        }
        out.push({ kind: "gap", lineNo: null, text: "···" });
        i = delEnd;
        continue;
      }
      const take = Math.min(delLen, remaining);
      for (let k = 0; k < take; k++) {
        const item = combined[i + k];
        if (item) out.push(item);
      }
      i += take;
      continue;
    }
    out.push(row);
    i++;
  }
  return { rows: out, truncated: true };
}

/** Computes compact unified diff rows with context collapsing and safe bounding for large files. */
export function buildInlineDiffRows(diff: FileDiff | readonly FileDiff[]): {
  rows: InlineDiffRow[];
  truncated: boolean;
} {
  const list = Array.isArray(diff) ? diff : [diff];
  const combined: InlineDiffRow[] = [];
  for (const item of list) {
    const part = buildRowsFromSingleDiff(item);
    if (part.length === 0) continue;
    if (combined.length > 0) combined.push({ kind: "gap", lineNo: null, text: "···" });
    for (const row of part) combined.push(row);
  }
  const preview = truncatePreviewRows(combined, MAX_PREVIEW_ROWS);
  if (list.some((item: FileDiff) => item.patch?.endsWith("\n…[diff truncated]"))) preview.truncated = true;
  return preview;
}

export const InlineDiff = memo(function InlineDiff({
  diff,
  diffs,
  onOpenFull,
  onOpenAtLine,
}: {
  diff?: FileDiff | undefined;
  diffs?: readonly FileDiff[] | undefined;
  onOpenFull?: (() => void) | undefined;
  onOpenAtLine?: ((line: number) => void) | undefined;
}) {
  const t = useT();
  const primary = diff ?? diffs?.[0];
  const source = useMemo(() => (diffs && diffs.length > 0 ? diffs : diff ? [diff] : []), [diff, diffs]);
  const { rows, truncated } = useMemo(() => buildInlineDiffRows(source), [source]);
  const keyedRows = useMemo(() => {
    const seen = new Map<string, number>();
    return rows.map((row, rowPos) => {
      const base = row.kind === "gap" ? `gap:${row.text}` : `${row.kind}:${row.lineNo ?? "na"}:${row.text}`;
      const count = (seen.get(base) ?? 0) + 1;
      seen.set(base, count);
      const key = count === 1 ? base : `${base}#${count}`;
      let segments: Array<{ key: string; text: string; changed: boolean }> | undefined;
      if (row.segments) {
        const segSeen = new Map<string, number>();
        segments = row.segments.map((seg) => {
          const segBase = `${seg.changed ? "c" : "u"}:${seg.text}`;
          const segCount = (segSeen.get(segBase) ?? 0) + 1;
          segSeen.set(segBase, segCount);
          return { key: segCount === 1 ? segBase : `${segBase}#${segCount}`, text: seg.text, changed: seg.changed };
        });
      }
      return { key, row, rowPos, segments };
    });
  }, [rows]);
  const [highlighted, setHighlighted] = useState<{ rows: typeof rows; path: string; lines: string[] } | null>(null);
  const path = primary?.path ?? "";

  const hlLines = highlighted?.rows === rows && highlighted.path === path ? highlighted.lines : null;
  useEffect(() => {
    if (!path || rows.length === 0) {
      setHighlighted(null);
      return;
    }
    let alive = true;
    void import("./preview/source-highlight.ts")
      .then((m) =>
        alive
          ? m.highlightLinesToHtml(
              rows.map((r) => (r.kind === "gap" || r.segments ? "" : r.text)),
              path,
            )
          : null,
      )
      .then((lines) => {
        if (alive && lines) setHighlighted({ rows, path, lines });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [path, rows]);

  if (!primary) return null;

  return (
    <div className="inline-diff">
      <section className="inline-diff-body" aria-label={primary.path}>
        {keyedRows.map(({ key: rowKey, row, rowPos, segments }) =>
          row.kind === "gap" ? (
            <div key={rowKey} className="idiff-row is-gap">
              <span className="idiff-ln" aria-hidden="true" />
              <span className="idiff-sg" aria-hidden="true" />
              <span className="idiff-code">{row.text}</span>
            </div>
          ) : (
            <div key={rowKey} className={`idiff-row is-${row.kind}`}>
              {row.lineNo !== null && row.kind !== "del" && onOpenAtLine ? (
                <button
                  type="button"
                  className="idiff-ln idiff-ln-btn num"
                  onClick={() => {
                    if (row.lineNo !== null) onOpenAtLine(row.lineNo);
                  }}
                >
                  {row.lineNo}
                </button>
              ) : (
                <span className="idiff-ln num">{row.lineNo ?? ""}</span>
              )}
              <span className="idiff-sg" aria-hidden="true">
                {row.kind === "add" ? "+" : row.kind === "del" ? "−" : " "}
              </span>
              <span className="idiff-code">
                {segments ? (
                  segments.map((seg) =>
                    seg.changed ? (
                      <mark key={seg.key} className="idiff-mark">
                        {seg.text}
                      </mark>
                    ) : (
                      <span key={seg.key}>{seg.text}</span>
                    ),
                  )
                ) : hlLines?.[rowPos] ? (
                  // biome-ignore lint/security/noDangerouslySetInnerHtml: Lezer highlightLinesToHtml escapes all HTML entities
                  <span dangerouslySetInnerHTML={{ __html: hlLines[rowPos] as string }} />
                ) : (
                  row.text || " "
                )}
              </span>
            </div>
          ),
        )}
      </section>
      {truncated || onOpenFull ? (
        <div className="inline-diff-foot">
          {truncated ? <span className="idiff-trunc">{t("tool.diffTruncated")}</span> : <span />}
          {onOpenFull ? (
            <button type="button" className="link-btn idiff-open" onClick={onOpenFull}>
              <Icon name="splitR" cls="xs" />
              <span>{t("tool.openDiff")}</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});
