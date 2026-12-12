// Compact FileDiff & tool-input bounding utilities so full-file before/after snapshots
// (e.g. 600 KB + 600 KB ACP diffs) are persisted as concise unified patches instead of
// multi-megabyte SQLite items/events and IndexedDB blobs.
import type { ExecutorInfo, FileDiff, ModelOption } from "./agent-protocol.ts";
import type { Item, ItemOf } from "./items.ts";
import type { Agent } from "./model.ts";

/** Small diffs at or below this combined `oldText + newText` length stay inline verbatim. */
export const INLINE_DIFF_TEXT_MAX_CHARS = 8 * 1024;
/** Hard upper bound on a persisted unified `patch` string (UTF-16 code units). */
export const MAX_COMPACT_PATCH_CHARS = 48 * 1024;
/** Context lines preserved above and below each changed hunk when compacting full-file diffs. */
const COMPACT_DIFF_CONTEXT_LINES = 3;
/** Maximum Myers edit distance before falling back to a single bounded replacement hunk. */
const COMPACT_DIFF_MAX_EDIT_DISTANCE = 600;
/** Default per-string cap for persisted `tool_call.input` leaf strings. */
export const MAX_TOOL_INPUT_STRING_CHARS = 16 * 1024;
/** Inline thresholds for compact conversation read projections (`?compact=1`). */
export const COMPACT_READ_OUTPUT_MAX_CHARS = 512;
export const COMPACT_READ_INPUT_MAX_CHARS = 512;
export const COMPACT_READ_DIFF_MAX_CHARS = 1024;
const COMPACT_INPUT_PREVIEW_MAX_CHARS = 240;
const COMPACT_INPUT_PREVIEW_KEYS = ["command", "path", "file_path", "query", "url", "pattern"] as const;
const utf8Encoder = new TextEncoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).byteLength;
}

/** Compute added and removed line counts for a `FileDiff` without requiring full Myers diffing. */
export function computeFileDiffLineStats(diff: FileDiff): { addedLines: number; removedLines: number } {
  if (typeof diff.addedLines === "number" && typeof diff.removedLines === "number") {
    return { addedLines: diff.addedLines, removedLines: diff.removedLines };
  }
  if (diff.patch && diff.patch.trim().length > 0) {
    let addedLines = 0;
    let removedLines = 0;
    for (const line of diff.patch.split("\n")) {
      if (line.startsWith("+++") || line.startsWith("---")) continue;
      if (line.startsWith("+")) addedLines++;
      else if (line.startsWith("-")) removedLines++;
    }
    return { addedLines, removedLines };
  }
  if (diff.oldText === null && diff.newText === "") {
    return { addedLines: 0, removedLines: 0 };
  }
  const before = diff.oldText === null ? [] : diff.oldText.split("\n");
  const after = diff.newText === "" ? [] : diff.newText.split("\n");
  if (before.length === 0) return { addedLines: after.length, removedLines: 0 };
  if (after.length === 0) return { addedLines: 0, removedLines: before.length };
  const pool = new Map<string, number>();
  for (const line of before) pool.set(line, (pool.get(line) ?? 0) + 1);
  let addedLines = 0;
  for (const line of after) {
    const remaining = pool.get(line) ?? 0;
    if (remaining > 0) pool.set(line, remaining - 1);
    else addedLines++;
  }
  let removedLines = 0;
  for (const remaining of pool.values()) removedLines += remaining;
  return { addedLines, removedLines };
}

function splitLines(text: string | null | undefined): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function truncatePatch(patch: string, maxChars: number): string {
  if (patch.length <= maxChars) return patch;
  const suffix = "\n…[diff truncated]";
  const budget = Math.max(0, maxChars - suffix.length);
  let cut = patch.lastIndexOf("\n", budget);
  if (cut < Math.floor(budget * 0.5)) cut = budget;
  return `${patch.slice(0, cut)}${suffix}`;
}

interface LineOp {
  kind: "equal" | "del" | "add";
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

function computeLineOps(before: readonly string[], after: readonly string[]): LineOp[] {
  const totalBefore = before.length;
  const totalAfter = after.length;
  let pre = 0;
  const minLen = Math.min(totalBefore, totalAfter);
  while (pre < minLen && before[pre] === after[pre]) pre++;
  let suf = 0;
  while (suf < minLen - pre && before[totalBefore - 1 - suf] === after[totalAfter - 1 - suf]) {
    suf++;
  }

  const out: LineOp[] = [];
  for (let i = 0; i < pre; i++) {
    out.push({ kind: "equal", oldLine: i + 1, newLine: i + 1, text: before[i] ?? "" });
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
    const maxD = Math.min(n + m, COMPACT_DIFF_MAX_EDIT_DISTANCE);
    const trace: Int32Array[] = [];
    let finalD = -1;

    let initX = 0;
    while (initX < n && initX < m && before[pre + initX] === after[pre + initX]) initX++;
    trace.push(new Int32Array([initX]));
    if (initX === n && initX === m) finalD = 0;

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

        let x = canIns && (!canDel || prevDel < prevIns) ? prevIns : prevDel + 1;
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
      const midRev: LineOp[] = [];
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
      out.push(...midRev);
    } else {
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

function buildUnifiedPatch(before: readonly string[], after: readonly string[], maxChars: number): string {
  const ops = computeLineOps(before, after);
  const changedIndices: number[] = [];
  for (let i = 0; i < ops.length; i++) {
    if (ops[i]?.kind !== "equal") changedIndices.push(i);
  }
  if (changedIndices.length === 0) return "";

  const ranges: Array<[number, number]> = [];
  for (const idx of changedIndices) {
    const lo = Math.max(0, idx - COMPACT_DIFF_CONTEXT_LINES);
    const hi = Math.min(ops.length - 1, idx + COMPACT_DIFF_CONTEXT_LINES);
    const prev = ranges[ranges.length - 1];
    if (prev && lo <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], hi);
    } else {
      ranges.push([lo, hi]);
    }
  }

  const lines: string[] = [];
  let charCount = 0;
  let truncated = false;
  for (const [lo, hi] of ranges) {
    let oldStart = 0;
    let newStart = 0;
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let i = lo; i <= hi; i++) {
      const op = ops[i];
      if (!op) continue;
      if (op.kind === "equal") {
        if (oldStart === 0 && op.oldLine !== null) oldStart = op.oldLine;
        if (newStart === 0 && op.newLine !== null) newStart = op.newLine;
        oldCount++;
        newCount++;
        body.push(` ${op.text}`);
      } else if (op.kind === "del") {
        if (oldStart === 0 && op.oldLine !== null) oldStart = op.oldLine;
        oldCount++;
        body.push(`-${op.text}`);
      } else {
        if (newStart === 0 && op.newLine !== null) newStart = op.newLine;
        newCount++;
        body.push(`+${op.text}`);
      }
    }
    if (oldStart === 0) oldStart = oldCount === 0 ? 0 : 1;
    if (newStart === 0) newStart = newCount === 0 ? 0 : 1;
    const header = `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
    if (charCount + header.length + 1 > maxChars) {
      truncated = true;
      break;
    }
    lines.push(header);
    charCount += header.length + 1;
    for (const row of body) {
      if (charCount + row.length + 1 > maxChars) {
        truncated = true;
        break;
      }
      lines.push(row);
      charCount += row.length + 1;
    }
    if (truncated) break;
  }

  const joined = lines.join("\n");
  return truncated ? `${joined}\n…[diff truncated]` : joined;
}

/**
 * Compacts an oversized `FileDiff` (`oldText`/`newText` full-file snapshots or huge `patch`) into a
 * bounded unified `patch` with ±3 lines of context, preserving `changeKind` and `external` metadata.
 * Small edits (`<= INLINE_DIFF_TEXT_MAX_CHARS`) are returned untouched.
 */
export function compactFileDiff(diff: FileDiff, opts?: { inlineMaxChars?: number; maxPatchChars?: number }): FileDiff {
  const inlineMax = opts?.inlineMaxChars ?? INLINE_DIFF_TEXT_MAX_CHARS;
  const maxPatch = opts?.maxPatchChars ?? MAX_COMPACT_PATCH_CHARS;
  const oldLen = diff.oldText?.length ?? 0;
  const newLen = diff.newText.length;

  if (diff.patch && diff.patch.trim().length > 0) {
    const nextPatch = truncatePatch(diff.patch, maxPatch);
    if (oldLen + newLen <= inlineMax && nextPatch === diff.patch) return diff;
    return {
      ...diff,
      oldText: null,
      newText: "",
      patch: nextPatch,
    };
  }

  if (oldLen + newLen <= inlineMax) return diff;

  if (diff.changeKind === "rename" && diff.oldText === diff.newText) {
    return {
      ...diff,
      oldText: null,
      newText: "",
    };
  }

  const before = splitLines(diff.oldText);
  const after = splitLines(diff.newText);
  let patch: string;
  if (diff.oldText === null) {
    const header = `@@ -0,0 +1,${after.length} @@`;
    const body = [header];
    let chars = header.length + 1;
    let cut = false;
    for (const line of after) {
      if (chars + line.length + 2 > maxPatch) {
        cut = true;
        break;
      }
      body.push(`+${line}`);
      chars += line.length + 2;
    }
    patch = cut ? `${body.join("\n")}\n…[diff truncated]` : body.join("\n");
  } else if (diff.newText === "") {
    const header = `@@ -1,${before.length} +0,0 @@`;
    const body = [header];
    let chars = header.length + 1;
    let cut = false;
    for (const line of before) {
      if (chars + line.length + 2 > maxPatch) {
        cut = true;
        break;
      }
      body.push(`-${line}`);
      chars += line.length + 2;
    }
    patch = cut ? `${body.join("\n")}\n…[diff truncated]` : body.join("\n");
  } else {
    patch = buildUnifiedPatch(before, after, maxPatch);
  }

  const inferredKind = diff.changeKind ?? (diff.oldText === null ? "create" : diff.newText === "" ? "delete" : "edit");
  const stats = computeFileDiffLineStats(diff);

  return {
    path: diff.path,
    ...(diff.external ? { external: true } : {}),
    changeKind: inferredKind,
    oldText: null,
    newText: "",
    ...(patch ? { patch } : {}),
    addedLines: stats.addedLines,
    removedLines: stats.removedLines,
  };
}

export function compactFileDiffs(diffs: readonly FileDiff[]): FileDiff[] {
  if (diffs.length === 0) return [];
  let changed = false;
  const out = diffs.map((d) => {
    const next = compactFileDiff(d);
    if (next !== d) changed = true;
    return next;
  });
  return changed ? out : (diffs as FileDiff[]);
}

function compactInputValue(value: unknown, maxStringChars: number, depth: number): unknown {
  if (typeof value === "string") {
    if (value.length <= maxStringChars) return value;
    return `${value.slice(0, maxStringChars)}\n…[truncated ${value.length - maxStringChars} chars]`;
  }
  if (depth >= 6 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const next = compactInputValue(item, maxStringChars, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  const rec = value as Record<string, unknown>;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    const next = compactInputValue(v, maxStringChars, depth + 1);
    if (next !== v) changed = true;
    out[k] = next;
  }
  return changed ? out : rec;
}

/** Bounds oversized string fields inside persisted `tool_call.input` payloads (e.g. full-file `Write.content`). */
export function compactToolInput<T>(input: T, maxStringChars = MAX_TOOL_INPUT_STRING_CHARS): T {
  return compactInputValue(input, maxStringChars, 0) as T;
}

const REDUNDANT_EDIT_INPUT_KEYS = new Set([
  "Target",
  "Replacement",
  "Content",
  "Edits",
  "ReplacementContent",
  "CodeContent",
  "ReplacementChunks",
  "old_string",
  "new_string",
  "oldString",
  "newString",
  "oldText",
  "newText",
  "old_text",
  "new_text",
  "content",
  "file_text",
  "new_content",
  "patch",
  "diff",
  "edits",
  "changes",
]);

const REDUNDANT_EDIT_ARRAY_COUNT_KEYS = new Set(["Edits", "edits", "ReplacementChunks"]);
const REDUNDANT_RAW_EDIT_INPUT_MAX_CHARS = 512;

/**
 * Strips bulky edit/write payload fields from `tool_call.input` when authoritative `diffs`
 * are already stored on the item, avoiding storing every file edit twice in SQLite.
 * Preserves concise metadata (`path`, `file_path`, `Path`, `editsCount`, overwrite/append flags).
 */
export function stripRedundantEditToolInput(toolKind: string, input: unknown, diffs: readonly FileDiff[]): unknown {
  if ((toolKind !== "edit" && toolKind !== "write") || diffs.length === 0 || input == null) {
    return input;
  }
  if (typeof input === "string") {
    return input.length > REDUNDANT_RAW_EDIT_INPUT_MAX_CHARS ? null : input;
  }
  if (typeof input !== "object" || Array.isArray(input)) {
    return input;
  }
  const rec = input as Record<string, unknown>;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (REDUNDANT_EDIT_INPUT_KEYS.has(k)) {
      changed = true;
      if (REDUNDANT_EDIT_ARRAY_COUNT_KEYS.has(k) && Array.isArray(v) && v.length > 0 && out.editsCount === undefined) {
        out.editsCount = v.length;
      }
      continue;
    }
    out[k] = v;
  }
  if (!changed) return input;
  return Object.keys(out).length === 0 ? null : out;
}

function compactReadInputPreview(input: unknown, hasNestedCalls: boolean): { input: unknown; omitted: boolean } {
  if (input == null) return { input, omitted: false };
  if (typeof input === "string") {
    if (input.length <= COMPACT_READ_INPUT_MAX_CHARS) return { input, omitted: false };
    return { input: input.slice(0, COMPACT_INPUT_PREVIEW_MAX_CHARS), omitted: true };
  }
  let serializedLen = 0;
  try {
    serializedLen = JSON.stringify(input).length;
  } catch {
    return { input: null, omitted: true };
  }
  if (serializedLen <= COMPACT_READ_INPUT_MAX_CHARS) return { input, omitted: false };
  if (typeof input === "object" && !Array.isArray(input)) {
    const rec = input as Record<string, unknown>;
    for (const key of COMPACT_INPUT_PREVIEW_KEYS) {
      const val = rec[key];
      if (typeof val === "string" && val.trim()) {
        return {
          input: {
            [key]: val.length > COMPACT_INPUT_PREVIEW_MAX_CHARS ? val.slice(0, COMPACT_INPUT_PREVIEW_MAX_CHARS) : val,
          },
          omitted: true,
        };
      }
    }
    // Preserve first-line script summary for codemode calls lacking nestedCalls so the collapsed header stays descriptive.
    if (!hasNestedCalls && typeof rec.code === "string" && rec.code.trim()) {
      return {
        input: { code: rec.code.slice(0, COMPACT_INPUT_PREVIEW_MAX_CHARS) },
        omitted: true,
      };
    }
  }
  return { input: null, omitted: true };
}

/**
 * Projects a settled `tool_call` item for compact conversation reads (`?compact=1`), stripping bulky
 * `diffs` text, `output`, and `input` while keeping collapsed-row metadata (`+N −M` counts, arg preview,
 * `locations`, `nestedCalls`, and `outputTotalBytes`). Running tool calls stay untouched.
 */
export function projectCompactToolCallItem(item: ItemOf<"tool_call">): ItemOf<"tool_call"> {
  if (item.status === "running") return item;
  let omitted = Boolean(item.detailOmitted);

  let nextOutput = item.output;
  let nextOutputTotalBytes = item.outputTotalBytes;
  if (item.output.length > COMPACT_READ_OUTPUT_MAX_CHARS) {
    nextOutput = "";
    nextOutputTotalBytes = item.outputTotalBytes ?? utf8ByteLength(item.output);
    omitted = true;
  }

  const inputProj = compactReadInputPreview(item.input, Boolean(item.nestedCalls?.length));
  if (inputProj.omitted) omitted = true;

  let diffsChanged = false;
  const nextDiffs = item.diffs.map((d) => {
    const rawLen = (d.oldText?.length ?? 0) + d.newText.length + (d.patch?.length ?? 0);
    if (rawLen <= COMPACT_READ_DIFF_MAX_CHARS) return d;
    diffsChanged = true;
    omitted = true;
    const stats = computeFileDiffLineStats(d);
    const changeKind =
      d.changeKind ?? (d.oldText === null && !d.patch ? "create" : d.newText === "" && !d.patch ? "delete" : "edit");
    return {
      path: d.path,
      ...(d.external ? { external: true } : {}),
      changeKind,
      oldText: null,
      newText: "",
      addedLines: stats.addedLines,
      removedLines: stats.removedLines,
    } satisfies FileDiff;
  });

  if (!omitted && !diffsChanged && nextOutput === item.output && inputProj.input === item.input) {
    return item;
  }
  return {
    ...item,
    input: inputProj.input,
    output: nextOutput,
    diffs: diffsChanged ? nextDiffs : item.diffs,
    ...(nextOutputTotalBytes !== undefined ? { outputTotalBytes: nextOutputTotalBytes } : {}),
    detailOmitted: true,
  };
}

/**
 * Projects a stored conversation `Item` for HTTP/SSE delivery:
 * - `compact: true`: strips bulky settled `tool_call` bodies for on-demand detail hydration.
 * - `compact: false` (default): compacts legacy oversized `oldText`/`newText` diffs into bounded unified patches.
 */
export function projectReadItem(item: Item, options?: { compact?: boolean }): Item {
  if (item.kind !== "tool_call") return item;
  if (options?.compact) return projectCompactToolCallItem(item);
  if (item.diffs.length === 0) return item;
  const compacted = compactFileDiffs(item.diffs);
  return compacted === item.diffs ? item : { ...item, diffs: compacted };
}

export function projectReadItems(items: readonly Item[], options?: { compact?: boolean }): Item[] {
  let changed = false;
  const out = items.map((item) => {
    const next = projectReadItem(item, options);
    if (next !== item) changed = true;
    return next;
  });
  return changed ? out : (items as Item[]);
}

/**
 * Projects an `ExecutorInfo` for compact snapshots and non-local SSE updates, keeping only the
 * default model (or first model) plus any actively referenced model IDs while recording `modelCount`
 * and `modelsOmitted: true`. Full catalogs are hydrated on demand via `GET /api/executors/models`.
 */
export function projectCompactExecutor(exec: ExecutorInfo, keepModelIds?: ReadonlySet<string>): ExecutorInfo {
  const models = exec.readiness.models;
  const totalCount = exec.readiness.modelCount ?? models.length;
  if (models.length === 0) return exec;
  const hasDefault = models.some((m) => m.isDefault);
  const kept: ModelOption[] = [];
  for (let i = 0; i < models.length; i++) {
    const m = models[i];
    if (!m) continue;
    const isFallbackDefault = !hasDefault && i === 0;
    if (
      m.isDefault ||
      isFallbackDefault ||
      keepModelIds?.has(m.id) ||
      (m.resolvedModel != null && keepModelIds?.has(m.resolvedModel))
    ) {
      kept.push(m);
    }
  }
  if (kept.length >= models.length) {
    if (exec.readiness.modelsOmitted) return exec;
    return exec.readiness.modelCount === totalCount
      ? exec
      : { ...exec, readiness: { ...exec.readiness, modelCount: totalCount } };
  }
  return {
    ...exec,
    readiness: {
      ...exec.readiness,
      models: kept,
      modelsOmitted: true,
      modelCount: totalCount,
    },
  };
}

/**
 * Merges a full executor models catalog (`GET /api/executors/models`) back into an executor list,
 * clearing `modelsOmitted` and updating `modelCount`.
 */
export function mergeExecutorModels(
  executors: readonly ExecutorInfo[],
  catalog: Readonly<Record<string, readonly ModelOption[]>>,
): ExecutorInfo[] {
  let changed = false;
  const out = executors.map((exec) => {
    const fullModels = catalog[exec.id];
    if (!fullModels) return exec;
    const models = [...fullModels];
    const nextReadiness = {
      ...exec.readiness,
      models,
      modelCount: models.length,
    };
    delete nextReadiness.modelsOmitted;
    changed = true;
    return { ...exec, readiness: nextReadiness };
  });
  return changed ? out : (executors as ExecutorInfo[]);
}

/**
 * Preserves previously hydrated full model lists in client RAM when a subsequent compact snapshot or
 * `executors.updated` SSE frame arrives with `modelsOmitted: true` for an unchanged executor probe.
 */
export function preserveHydratedExecutorModels(
  prev: readonly ExecutorInfo[],
  incoming: readonly ExecutorInfo[],
): ExecutorInfo[] {
  if (prev.length === 0 || incoming.length === 0) return incoming as ExecutorInfo[];
  const prevById = new Map<string, ExecutorInfo>();
  for (const exec of prev) {
    if (!exec.readiness.modelsOmitted && exec.readiness.models.length > 0) {
      prevById.set(exec.id, exec);
    }
  }
  if (prevById.size === 0) return incoming as ExecutorInfo[];
  let changed = false;
  const out = incoming.map((exec) => {
    if (!exec.readiness.modelsOmitted) return exec;
    const prevExec = prevById.get(exec.id);
    if (!prevExec) return exec;
    const sameProbe =
      prevExec.readiness.status === exec.readiness.status &&
      prevExec.readiness.modelRevision === exec.readiness.modelRevision &&
      prevExec.auth?.activeAccountId === exec.auth?.activeAccountId &&
      prevExec.readiness.version === exec.readiness.version &&
      (exec.readiness.modelCount === undefined || exec.readiness.modelCount === prevExec.readiness.models.length);
    if (!sameProbe || prevExec.readiness.models.length <= exec.readiness.models.length) return exec;
    changed = true;
    const nextReadiness = {
      ...exec.readiness,
      models: prevExec.readiness.models,
      modelCount: prevExec.readiness.models.length,
    };
    delete nextReadiness.modelsOmitted;
    return { ...exec, readiness: nextReadiness };
  });
  return changed ? out : (incoming as ExecutorInfo[]);
}

/**
 * Projects an archived `Agent` summary for compact `/api/snapshot?compact=1` payloads, omitting
 * heavy historical session/usage structures that are only needed when opening the thread
 * (which hydrates the full `Agent` via `GET /api/agents/:id/conversation`).
 */
export function projectCompactSnapshotAgent(agent: Agent): Agent {
  if (!agent.archived) return agent;
  if (
    agent.nativeSessions === undefined &&
    agent.lastContextUsage === undefined &&
    agent.usage === undefined &&
    agent.pendingExecutorSwitch === undefined &&
    agent.pendingNativeFork === undefined
  ) {
    return agent;
  }
  const next: Agent = { ...agent };
  delete next.nativeSessions;
  delete next.lastContextUsage;
  delete next.usage;
  delete next.pendingExecutorSwitch;
  delete next.pendingNativeFork;
  return next;
}
