// Compact FileDiff & tool-input bounding utilities so full-file before/after snapshots
// (e.g. 600 KB + 600 KB ACP diffs) are persisted as concise unified patches instead of
// multi-megabyte SQLite items/events and IndexedDB blobs.
import type { ExecutorInfo, FileDiff, ModelOption } from "./agent-protocol.ts";
import type { Item, ItemOf } from "./items.ts";
import { diffLineRanges, splitDiffTextLines } from "./line-diff.ts";
import type { Agent } from "./model.ts";

/** Small diffs at or below this combined `oldText + newText` length stay inline verbatim. */
export const INLINE_DIFF_TEXT_MAX_CHARS = 8 * 1024;
/** Hard upper bound on a persisted unified `patch` string (UTF-16 code units). */
export const MAX_COMPACT_PATCH_CHARS = 48 * 1024;
/** Context lines preserved above and below each changed hunk when compacting full-file diffs. */
const COMPACT_DIFF_CONTEXT_LINES = 3;
const PATCH_TRUNCATION_SUFFIX = "\n…[diff truncated]";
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

type LineStats = { addedLines: number; removedLines: number };

function storedStats(diff: FileDiff): LineStats | null {
  const { addedLines, removedLines } = diff;
  return typeof addedLines === "number" && typeof removedLines === "number" ? { addedLines, removedLines } : null;
}

function countChanges(changes: ReturnType<typeof diffLineRanges>): LineStats {
  let addedLines = 0;
  let removedLines = 0;
  for (const change of changes) {
    addedLines += change.newEnd - change.newStart;
    removedLines += change.oldEnd - change.oldStart;
  }
  return { addedLines, removedLines };
}

/** Count physical lines without allocating an array for a large creation or deletion. */
function lineCount(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; ) {
    count++;
    const end = text.indexOf("\n", i);
    if (end === -1) break;
    i = end + 1;
  }
  return count;
}

/** Some native create/delete events carry the whole file in the patch field. */
export function isFileContentPatch(diff: FileDiff): boolean {
  const { changeKind } = diff;
  if (!diff.patch || (changeKind !== "create" && changeKind !== "delete")) return false;
  const patch = diff.patch.endsWith(PATCH_TRUNCATION_SUFFIX)
    ? diff.patch.slice(0, -PATCH_TRUNCATION_SUFFIX.length)
    : diff.patch;
  if (/^(?:GIT binary patch|Binary files .+ differ)\r?$/m.test(patch)) return false;
  if (
    /^(?:@@(?: |$)|diff --git |---[ \t].*\r?\n\+\+\+[ \t]|\*\*\* (?:Begin Patch|Add File:|Delete File:)|\\ No newline)/m.test(
      patch,
    )
  )
    return false;
  // Also accept headerless, marker-prefixed native patches.
  return changeKind === "create" ? /(?:^|\n)[^+]/.test(patch) : /(?:^|\n)[^-]/.test(patch);
}

function patchStats(patch: string): LineStats {
  let addedLines = 0;
  let removedLines = 0;
  let inHunk = false;
  // Scan without building rows or slicing the text of potentially huge lines.
  for (let i = 0; i < patch.length; ) {
    const end = patch.indexOf("\n", i);
    const next = end === -1 ? patch.length : end + 1;
    if (patch.startsWith("@@", i)) inHunk = true;
    else if (patch.startsWith("diff --git ", i)) inHunk = false;
    else if (
      !inHunk &&
      (patch.startsWith("--- ", i) || patch.startsWith("---\t", i)) &&
      (patch.startsWith("+++ ", next) || patch.startsWith("+++\t", next))
    ) {
      // Skip a header pair only outside the hunk. Source lines can start with ++ or --.
      const secondEnd = patch.indexOf("\n", next);
      i = secondEnd === -1 ? patch.length : secondEnd + 1;
      continue;
    } else if (patch[i] === "+") addedLines++;
    else if (patch[i] === "-") removedLines++;
    i = next;
  }
  return { addedLines, removedLines };
}

/** Use complete counts when available, including on projections with omitted or truncated bodies. */
export function computeFileDiffLineStats(diff: FileDiff): LineStats {
  const stored = storedStats(diff);
  if (stored) return stored;
  const { oldText, newText, patch } = diff;
  if (patch && isFileContentPatch(diff)) {
    const count = lineCount(patch) - Number(patch.endsWith(PATCH_TRUNCATION_SUFFIX));
    return diff.changeKind === "create"
      ? { addedLines: count, removedLines: 0 }
      : { addedLines: 0, removedLines: count };
  }
  if (patch?.trim()) return patchStats(patch);
  if (!oldText) return { addedLines: lineCount(newText), removedLines: 0 };
  if (!newText) return { addedLines: 0, removedLines: lineCount(oldText) };
  if (oldText === newText) return { addedLines: 0, removedLines: 0 };
  return countChanges(diffLineRanges(splitDiffTextLines(oldText), splitDiffTextLines(newText)));
}

function truncatePatch(patch: string, maxChars: number): string {
  if (patch.length <= maxChars) return patch;
  if (maxChars <= PATCH_TRUNCATION_SUFFIX.length) return PATCH_TRUNCATION_SUFFIX.slice(0, Math.max(0, maxChars));
  const budget = maxChars - PATCH_TRUNCATION_SUFFIX.length;
  let cut = patch.lastIndexOf("\n", budget);
  if (cut < Math.floor(budget * 0.5)) cut = budget;
  return `${patch.slice(0, cut)}${PATCH_TRUNCATION_SUFFIX}`;
}

function buildUnifiedPatch(
  before: readonly string[],
  after: readonly string[],
  changes: ReturnType<typeof diffLineRanges>,
  maxChars: number,
): string {
  const lines: string[] = [];
  let chars = 0;
  const append = (line: string) => {
    chars += line.length + 1;
    if (chars > maxChars) return false;
    lines.push(line);
    return true;
  };
  const truncated = () => truncatePatch(`${lines.join("\n")}${PATCH_TRUNCATION_SUFFIX}`, maxChars);
  const context = COMPACT_DIFF_CONTEXT_LINES;
  // Coalesce nearby changes. Only materialize rows that fit in the preview.
  for (let i = 0; i < changes.length; ) {
    const first = changes[i];
    if (!first) break;
    let end = i + 1;
    let last = first;
    while (end < changes.length) {
      const next = changes[end];
      if (!next || next.oldStart - last.oldEnd > 2 * context) break;
      last = next;
      end++;
    }
    const oldStart = Math.max(0, first.oldStart - context);
    const newStart = Math.max(0, first.newStart - context);
    const oldEnd = Math.min(before.length, last.oldEnd + context);
    const newEnd = Math.min(after.length, last.newEnd + context);
    const header = `@@ -${before.length ? oldStart + 1 : 0},${oldEnd - oldStart} +${after.length ? newStart + 1 : 0},${newEnd - newStart} @@`;
    if (!append(header)) return truncated();
    let old = oldStart;
    for (; i < end; i++) {
      const change = changes[i];
      if (!change) continue;
      while (old < change.oldStart) if (!append(` ${before[old++]}`)) return truncated();
      while (old < change.oldEnd) if (!append(`-${before[old++]}`)) return truncated();
      for (let j = change.newStart; j < change.newEnd; j++) {
        if (!append(`+${after[j]}`)) return truncated();
      }
    }
    while (old < oldEnd) if (!append(` ${before[old++]}`)) return truncated();
  }
  return lines.join("\n");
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

  if (diff.patch && (diff.patch.trim() || isFileContentPatch(diff))) {
    const nextPatch = truncatePatch(diff.patch, maxPatch);
    if (oldLen + newLen <= inlineMax && nextPatch === diff.patch) return diff;
    return {
      ...diff,
      oldText: null,
      newText: "",
      patch: nextPatch,
      ...computeFileDiffLineStats(diff),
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

  const before = splitDiffTextLines(diff.oldText);
  const after = splitDiffTextLines(diff.newText);
  const changes = diffLineRanges(before, after);
  const patch = buildUnifiedPatch(before, after, changes, maxPatch);
  const stats = storedStats(diff) ?? countChanges(changes);

  const inferredKind = diff.changeKind ?? (diff.oldText === null ? "create" : diff.newText === "" ? "delete" : "edit");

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

function boundedJsonLength(value: unknown, limit: number, seen = new Set<object>()): number | null {
  if (value === null) return 4;
  if (typeof value === "string") {
    // Encoding a short string gives the exact escaping cost for controls and lone surrogates.
    return value.length + 2 > limit ? limit + 1 : JSON.stringify(value).length;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    const raw = JSON.stringify(value);
    return raw === undefined ? null : raw.length;
  }
  if (typeof value !== "object") return null;
  if (seen.has(value) || "toJSON" in value) return null;
  if (limit < 2) return limit + 1;
  seen.add(value);
  try {
    let length = 2;
    if (Array.isArray(value)) {
      for (const entry of value) {
        const child = boundedJsonLength(entry, limit - length, seen);
        if (child === null) return null;
        length += (length > 2 ? 1 : 0) + child;
        if (length > limit) return limit + 1;
      }
      return length;
    }
    for (const [key, entry] of Object.entries(value)) {
      const keyLength = boundedJsonLength(key, limit - length, seen);
      if (keyLength === null) return null;
      if (length + keyLength + 1 > limit) return limit + 1;
      const child = boundedJsonLength(entry, limit - length - keyLength - 1, seen);
      if (child === null) return null;
      length += (length > 2 ? 1 : 0) + keyLength + 1 + child;
      if (length > limit) return limit + 1;
    }
    return length;
  } finally {
    seen.delete(value);
  }
}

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
  let serializedLen = boundedJsonLength(input, COMPACT_READ_INPUT_MAX_CHARS);
  if (serializedLen === null) {
    try {
      serializedLen = JSON.stringify(input).length;
    } catch {
      return { input: null, omitted: true };
    }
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
