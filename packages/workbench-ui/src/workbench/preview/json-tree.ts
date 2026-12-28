import {
  JSON_TEXT_CHUNK,
  type JsonKeySource,
  type JsonKeys,
  type JsonStep,
  jsonKeySource,
  MAX_FLAT_ROWS,
} from "./json-keys.ts";
import { JSON_INLINE_LENGTH, type JsonTextMatch, longJsonMatcher, longJsonSegment } from "./json-tree-text.ts";

function formatJsonPath(parent: string, key: string | number): string {
  if (typeof key === "number") return `${parent}[${key}]`;
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return parent === "$" ? `$.${key}` : `${parent}.${key}`;
  return `${parent}[${JSON.stringify(key)}]`;
}

function* prepareSegment(keys: JsonKeys | undefined, key: string) {
  const entry = keys?.long?.get(key);
  if (entry?.segment) return entry.segment;
  const segment = yield* longJsonSegment(key);
  if (entry) entry.segment = segment;
  return segment;
}

function pathPart(path: string, offset: number, keys: JsonKeys | undefined) {
  // A selected key can be almost as large as the draft. Match its exact
  // spelling before attempting to parse and re-quote a bracketed string.
  if (keys?.long && path.length - offset > JSON_TEXT_CHUNK) {
    for (const [key, { segment }] of keys.long) {
      if (!segment) continue;
      const end = offset + segment.length;
      if ((end === path.length || path[end] === "." || path[end] === "[") && path.slice(offset, end) === segment)
        return { end, position: keys.indexOf(key) };
    }
  }
  const token = /\.([A-Za-z_$][\w$]*)|\[(0|[1-9]\d*|"(?:[^"\\]|\\.)*")\]/y;
  token.lastIndex = offset;
  const part = token.exec(path);
  if (!part) return;
  const end = token.lastIndex;
  if (!keys) {
    if (!part[2] || part[2].startsWith('"')) return;
    return { end, position: Number(part[2]) };
  }
  let key = part[1];
  if (key === undefined && part[2]?.startsWith('"')) {
    try {
      key = JSON.parse(part[2]);
    } catch {
      return;
    }
  }
  if (key === undefined || formatJsonPath("", key) !== part[0]) return;
  return { end, position: keys.indexOf(key) };
}

type JsonKind = "object" | "array" | "string" | "number" | "bool" | "null";

export interface FlatJsonRow {
  path: string;
  parentPath: string | null;
  label: string | number | null;
  value: unknown;
  keys?: JsonKeys | undefined;
  depth: number;
  kind: JsonKind;
  isContainer: boolean;
  childCount: number;
  expanded: boolean;
  directMatch: boolean;
  valueMatch?: JsonTextMatch | undefined;
}

export { MAX_FLAT_ROWS };
export const MAX_TREE_DEPTH = 32;
function kindOf(value: unknown): JsonKind {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  const t = typeof value;
  if (t === "object") return "object";
  if (t === "string") return "string";
  if (t === "number") return "number";
  return "bool";
}

// Search has an independent work budget. A page stores only the matching
// branches, with checkpoints into the traversal for the next/previous buttons.
export const SEARCH_PAGE_SIZE = 2048;
const MAX_SLICE_VISITS = 16_384;
const MAX_SLICE_TEXT = 128 * 1024;
const SLICE_MS = 4;

export interface JsonPage {
  rows: FlatJsonRow[];
  matchIndices: number[];
  truncated: boolean;
  searchIndex?: Pick<JsonRowView, "indexOfPath" | "itemKey"> & { branchEnd(index: number): number };
}

export interface JsonRowView {
  length: number;
  truncated: boolean;
  at(index: number): FlatJsonRow | undefined;
  indexOfPath(path: string): number | undefined;
  itemKey(index: number): number | string;
}

/** A materialized search page or a tree with variable-size branches. */
export function indexJsonPage({ rows, truncated, searchIndex }: JsonPage): JsonRowView {
  if (searchIndex) return { length: rows.length, truncated, at: (i) => rows[i], ...searchIndex };
  const indices = new Map<string, number>();
  for (const [i, row] of rows.entries()) indices.set(row.path, i);
  return {
    length: rows.length,
    truncated,
    at: (i) => rows[i],
    indexOfPath: (path) => indices.get(path),
    itemKey: (i) => rows[i]?.path ?? i,
  };
}

// A fold hides an interval in the time-sliced search page. Only inspect
// explicit user folds, even for a single match below thousands of ancestors.
export function indexJsonSearch(page: JsonPage, collapsed: ReadonlySet<string>) {
  const source = indexJsonPage(page);
  const folds: { path: string; start: number; end: number }[] = [];
  const index = page.searchIndex;
  if (index) {
    for (const path of collapsed) {
      const start = index.indexOfPath(path);
      if (start !== undefined) folds.push({ path, start, end: index.branchEnd(start) });
    }
  }
  folds.sort((a, b) => a.start - b.start);
  const spans: typeof folds = [];
  let length = source.length;
  for (const fold of folds) {
    if (fold.start < (spans.at(-1)?.end ?? 0)) continue;
    spans.push(fold);
    length -= fold.end - fold.start - 1;
  }
  const visibleIndex = (i: number) => {
    let visible = i;
    for (const { start, end } of spans) {
      if (i <= start) break;
      if (i < end) return;
      visible -= end - start - 1;
    }
    return visible;
  };
  const sourceIndex = (i: number) => {
    for (const { start, end } of spans) {
      if (i <= start) break;
      i += end - start - 1;
    }
    return i;
  };
  const rows: JsonRowView = spans.length
    ? {
        length,
        truncated: source.truncated,
        itemKey: (i) => source.itemKey(sourceIndex(i)),
        indexOfPath(path) {
          const i = source.indexOfPath(path);
          return i === undefined ? undefined : visibleIndex(i);
        },
        at(i) {
          const original = sourceIndex(i);
          const row = source.at(original);
          if (!row || !row.isContainer || !spans.some((s) => s.start === original)) return row;
          return { ...row, path: row.path, parentPath: row.parentPath, expanded: false };
        },
      }
    : source;
  return {
    rows,
    visibleIndex,
    reveal(i: number) {
      const next = new Set(collapsed);
      for (const { path, start, end } of folds) {
        if (i > start && i < end) next.delete(path);
      }
      return next;
    },
  };
}

// Consecutive siblings occupy one run, regardless of the width of the
// container. A nested expansion breaks a run. Only opened branches need
// navigation entries. Primitive rows, paths and values are read on demand.
interface Branch {
  row: FlatJsonRow;
  runs: Run[];
}
interface Run {
  branch: Branch;
  start: number;
  position: number;
}

function preceding(runs: Run[], field: "start" | "position", target: number) {
  let lo = 0;
  let hi = runs.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if ((runs[mid]?.[field] ?? Infinity) <= target) lo = mid + 1;
    else hi = mid;
  }
  return runs[lo - 1];
}

const byPosition = (i: number) => i;
export interface JsonBrowse extends JsonRowView {
  finish?: (signal: AbortSignal, pause?: () => Promise<void>) => Promise<JsonRowView | undefined>;
}

export function browseJson(
  root: unknown,
  depth: number,
  overrides: ReadonlyMap<string, boolean>,
  source = jsonKeySource(root),
): JsonBrowse {
  const runs: Run[] = [];
  const branches = new Map<number, Branch>();
  let length = 0;
  let truncated = false;

  function describe(value: unknown, parent: FlatJsonRow | null, label: string | number | null): FlatJsonRow {
    const kind = kindOf(value);
    const isContainer = kind === "object" || kind === "array";
    const segment = typeof label === "string" ? parent?.keys?.long?.get(label)?.segment : undefined;
    const path =
      parent && label !== null ? (segment ? parent.path + segment : formatJsonPath(parent.path, label)) : "$";
    const level = parent ? parent.depth + 1 : 0;
    return {
      value,
      kind,
      isContainer,
      path,
      label,
      depth: level,
      parentPath: parent?.path ?? null,
      childCount: Array.isArray(value) ? value.length : 0,
      expanded:
        isContainer && level < MAX_TREE_DEPTH && ((overrides.size ? overrides.get(path) : undefined) ?? level < depth),
      directMatch: false,
    };
  }
  let first: FlatJsonRow | undefined;

  function* walk(value: unknown, parent: FlatJsonRow | null, label: string | number | null): Generator<JsonStep> {
    const row = describe(value, parent, label);
    if (!parent) first = row;
    const index = length++;
    if (!row.expanded) return;
    if (value && typeof value === "object" && !Array.isArray(value)) {
      row.keys = yield* source.read(value);
      row.childCount = row.keys.length;
    }
    const keys = row.keys;
    if (keys?.long) {
      for (const [key, { position }] of keys.long) {
        if (position >= MAX_FLAT_ROWS - length) break;
        yield* prepareSegment(keys, key);
      }
    }
    const branch: Branch = { row, runs: [] };
    branches.set(index, branch);
    if (!row.childCount) return;
    const terminal = keys?.onlyLeaves || (!overrides.size && row.depth + 1 >= depth);
    for (let pos = 0; pos < row.childCount; pos++) {
      if (length >= MAX_FLAT_ROWS) {
        truncated = true;
        return;
      }
      if (!(pos & 15)) yield;
      if (runs.at(-1)?.branch !== branch) {
        const run = { branch, start: length, position: pos };
        runs.push(run);
        branch.runs.push(run);
      }
      if (terminal) {
        const available = MAX_FLAT_ROWS - length;
        length += Math.min(available, row.childCount);
        if (row.childCount > available) truncated = true;
        return;
      }
      const key = keys?.at(pos) ?? pos;
      const child: unknown = (value as Record<string, unknown>)[key];
      if (child !== null && typeof child === "object") {
        yield* walk(child, row, key);
      } else length++;
    }
  }

  function snapshot(): JsonRowView {
    const size = length;
    const rootRow = first && { ...first };
    const at = (index: number) => {
      if (index < 0 || index >= size) return;
      if (index === 0) return rootRow;
      const open = branches.get(index);
      if (open) return open.row;
      const run = preceding(runs, "start", index);
      if (!run) return;
      const parent = run.branch.row;
      const position = run.position + index - run.start;
      const label = parent.keys?.at(position) ?? position;
      const value: unknown = (parent.value as Record<string, unknown>)[label];
      return describe(value, parent, label);
    };
    return {
      length: size,
      truncated,
      at,
      itemKey: byPosition,
      indexOfPath(path) {
        if (!size || path[0] !== "$") return;
        // Follow the path through visible runs. Avoid hashing and retaining
        // the full path of every expanded sibling under a long property name.
        let index = 0;
        let offset = 1;
        while (offset < path.length) {
          const branch = branches.get(index);
          if (!branch) return;
          const { keys, childCount } = branch.row;
          const part = pathPart(path, offset, keys);
          if (!part) return;
          offset = part.end;
          const position = part.position;
          if (position < 0 || position >= childCount) return;
          const run = preceding(branch.runs, "position", position);
          if (!run) return;
          index = run.start + position - run.position;
          if (index >= size || preceding(runs, "start", index) !== run) return;
        }
        return index;
      },
    };
  }

  const steps = walk(root, null, null);
  if (!source.defer && slice(steps).done) return snapshot();
  return {
    ...snapshot(),
    async finish(signal, pause = nextTask) {
      if (signal.aborted) return;
      await pause();
      if (await complete(steps, signal, pause)) return snapshot();
    },
  };
}

function slice<T>(steps: Generator<JsonStep, T>, visits = MAX_SLICE_VISITS) {
  const deadline = performance.now() + SLICE_MS;
  let text = 0;
  for (let i = 1; ; i++) {
    const result = steps.next();
    if (result.done || i >= visits) return result;
    const chars = typeof result.value === "number" ? result.value : 0;
    text += chars;
    if (text >= MAX_SLICE_TEXT || ((chars >= JSON_TEXT_CHUNK || (i & 7) === 0) && performance.now() >= deadline))
      return result;
  }
}

async function complete<T>(steps: Generator<JsonStep, T>, signal: AbortSignal, pause: () => Promise<void>) {
  while (!signal.aborted) {
    const result = slice(steps);
    if (result.done) return result;
    await pause();
  }
}

function* shortValueToken(value: unknown, source: JsonKeySource): Generator<JsonStep, string> {
  if (value === null) return "null";
  if (Array.isArray(value)) return `[${value.length}]`;
  if (typeof value === "object") return `{${(yield* source.read(value)).length}}`;
  if (typeof value === "string") return JSON.stringify(value.length > 26 ? `${value.slice(0, 25)}…` : value);
  return String(value);
}

export function collapsedSummary(value: unknown, keys: JsonKeys | undefined, source: JsonKeySource) {
  function* summarize() {
    const labels = keys ?? (Array.isArray(value) ? undefined : yield* source.read(value as object));
    const count = labels?.length ?? (value as unknown[]).length;
    const parts: string[] = [];
    for (let i = 0; i < Math.min(3, count); i++) {
      const key = labels?.at(i) ?? i;
      const part = yield* shortValueToken((value as Record<string, unknown>)[key], source);
      parts.push(labels ? `${key}: ${part}` : part);
    }
    if (count > 3) parts.push("…");
    const body = count ? ` ${parts.join(", ")} ` : "";
    return { count, text: labels ? `{${body}}` : `[${body}]` };
  }
  const steps = summarize();
  if (!source.defer) {
    const result = slice(steps, 32);
    if (result.done) return result.value;
  }
  return async (signal: AbortSignal) => {
    await nextTask();
    return (await complete(steps, signal, nextTask))?.value;
  };
}

function nextTask() {
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

// A checkpoint points at one immutable row. Its parent and sibling position
// are enough to resume DFS, even if a page ends at the bottom of a long branch.
// Never concatenate or hash the entire path of each successive ancestor.
class SearchRow implements FlatJsonRow {
  readonly parent: SearchRow | undefined;
  readonly position: number;
  readonly ordinal: number;
  readonly keys: JsonKeys | undefined;
  readonly segment: string;
  readonly pathLength: number;
  readonly label: string | number | null;
  readonly value: unknown;
  readonly depth: number;
  readonly kind: JsonKind;
  readonly isContainer: boolean;
  readonly childCount: number;
  readonly directMatch: boolean;
  readonly valueMatch: JsonTextMatch | undefined;

  constructor(
    parent: SearchRow | undefined,
    position: number,
    ordinal: number,
    label: string | number | null,
    value: unknown,
    kind: JsonKind,
    directMatch: boolean,
    keys: JsonKeys | undefined,
    segment: string,
    valueMatch: JsonTextMatch | undefined,
  ) {
    this.parent = parent;
    this.position = position;
    this.ordinal = ordinal;
    this.label = label;
    this.value = value;
    this.kind = kind;
    this.directMatch = directMatch;
    this.valueMatch = valueMatch;
    this.isContainer = kind === "object" || kind === "array";
    this.keys = keys;
    this.childCount = Array.isArray(value) ? value.length : (this.keys?.length ?? 0);
    this.depth = parent ? parent.depth + 1 : 0;
    this.segment = segment;
    this.pathLength = (parent?.pathLength ?? 0) + this.segment.length;
  }

  get expanded() {
    return this.isContainer;
  }

  get path(): string {
    const parts = new Array<string>(this.depth + 1);
    for (let row: SearchRow | undefined = this; row; row = row.parent) parts[row.depth] = row.segment;
    return parts.join("");
  }

  get parentPath() {
    return this.parent?.path ?? null;
  }

  matchesPath(path: string) {
    for (let row: SearchRow | undefined = this; row; row = row.parent) {
      const start = row.pathLength - row.segment.length;
      if (
        row.segment.length > JSON_TEXT_CHUNK
          ? path.slice(start, row.pathLength) !== row.segment
          : !path.startsWith(row.segment, start)
      )
        return false;
    }
    return true;
  }
}

function searchPage() {
  const rows: SearchRow[] = [];
  const open: number[] = [];
  const ends: number[] = [];
  // Index compact path lengths while the scan is still time-sliced. Resolve
  // equal lengths by comparing segments, starting at the leaf.
  const lengths = new Map<number, number[]>();
  const page: JsonPage = {
    rows,
    matchIndices: [],
    truncated: false,
    searchIndex: {
      branchEnd: (i) => ends[i] ?? rows.length,
      itemKey: (index) => rows[index]?.ordinal ?? index,
      indexOfPath: (path) => lengths.get(path.length)?.find((i) => rows[i]?.matchesPath(path)),
    },
  };
  function append(row: SearchRow) {
    const bucket = lengths.get(row.pathLength);
    if (bucket) bucket.push(rows.length);
    else lengths.set(row.pathLength, [rows.length]);
    if (row.childCount) open[row.depth] = rows.length;
    else ends[rows.length] = rows.length + 1;
    rows.push(row);
  }
  function leave(row: SearchRow) {
    const i = open[row.depth];
    if (i !== undefined && rows[i] === row) ends[i] = rows.length;
  }
  return { page, append, leave };
}

// With no checkpoints the result needs only the page, even on a miss. Keep
// its reader outside the closure that holds the draft, query and key source.
function singlePageReader(page: JsonPage) {
  return async (index: number, cancel: AbortSignal) => (index === 0 && !cancel.aborted ? page : undefined);
}

/** Count every match, retaining only the first page and a shared cursor at
 * the first match of each later page. A jump skips the intervening misses. */
export async function searchJson(
  root: unknown,
  needle: string,
  signal: AbortSignal,
  pause = nextTask,
  source = jsonKeySource(root),
) {
  const checkpoints: SearchRow[] = [];
  function* scan(start: SearchRow | undefined, limit = Infinity) {
    const matchLong = longJsonMatcher(needle);
    const { page, append, leave } = searchPage();
    let parent = start?.parent;
    let position = start?.position ?? 0;
    let shownDepth = -1;
    let count = 0;
    let visited = 0;
    const missing: SearchRow[] = [];
    const tails = new WeakMap<SearchRow, Generator<string | undefined>>();
    for (;;) {
      if (parent && position === parent.childCount) {
        yield;
        leave(parent);
        position = parent.position + 1;
        parent = parent.parent;
        if (!parent) break;
        shownDepth = Math.min(shownDepth, parent.depth);
        continue;
      }
      let label: number | string | null = parent ? position : null;
      if (parent?.keys) {
        let key = parent.keys.at(position);
        if (key === undefined && parent.keys.tail) {
          const tail = tails.get(parent) ?? parent.keys.tail(position);
          tails.set(parent, tail);
          while (key === undefined) {
            yield;
            const step = tail.next();
            if (step.done) throw new Error("JSON preview keys changed during search");
            key = step.value;
          }
        }
        label = key ?? position;
      }
      const value = parent && label !== null ? (parent.value as Record<string, unknown>)[label] : root;
      const kind = kindOf(value);
      const container = kind === "object" || kind === "array";
      const longKey = typeof label === "string" && label.length > JSON_TEXT_CHUNK ? label : undefined;
      // Charge small fields with the row visit so tiny scalars don't need
      // extra generator steps. Flush a full step before a second field.
      let chars = 0;
      let matched = false;
      let valueMatch: JsonTextMatch | undefined;
      if (needle && label !== null) {
        if (longKey) matched = !!(yield* matchLong(longKey));
        else {
          const key = String(label);
          chars = key.length;
          matched = key.toLowerCase().includes(needle);
        }
      }
      if (needle && !matched && !container) {
        const text = String(value);
        if (chars && chars + text.length > JSON_TEXT_CHUNK) {
          yield chars;
          chars = 0;
        }
        if (text.length > JSON_INLINE_LENGTH) {
          valueMatch = yield* matchLong(text);
          matched = !!valueMatch;
        } else {
          chars += text.length;
          matched = text.toLowerCase().includes(needle);
        }
      }
      yield chars;
      const ordinal = (start?.ordinal ?? 0) + visited++;
      if (matched) count++;
      const visible = matched && count <= SEARCH_PAGE_SIZE;
      const checkpoint = matched && count > SEARCH_PAGE_SIZE && (count - 1) % SEARCH_PAGE_SIZE === 0;
      // Past the visible page only a checkpoint needs a primitive row.
      if (container || visible || checkpoint) {
        const keys = kind === "object" ? yield* source.read(value as object) : undefined;
        let row = start && visited === 1 ? start : undefined;
        if (!row) {
          const segment =
            label === null ? "$" : longKey ? yield* prepareSegment(parent?.keys, longKey) : formatJsonPath("", label);
          row = new SearchRow(parent, position, ordinal, label, value, kind, matched, keys, segment, valueMatch);
        }
        if (checkpoint) checkpoints.push(row);
        if (visible) {
          // Only collect the suffix below the last displayed common ancestor.
          // Deep single-hit pages also yield while collecting and emitting it.
          if (!page.truncated) {
            const remaining = MAX_FLAT_ROWS - SEARCH_PAGE_SIZE - page.rows.length;
            for (let ancestor = parent; ancestor && ancestor.depth > shownDepth; ancestor = ancestor.parent) {
              yield;
              if (ancestor.depth - shownDepth <= remaining) missing.push(ancestor);
              else page.truncated = true;
            }
            while (missing.length) {
              yield;
              const ancestor = missing.pop();
              if (ancestor) append(ancestor);
            }
          }
          page.matchIndices.push(page.rows.length);
          append(row);
          shownDepth = row.childCount ? row.depth : row.depth - 1;
          if (count === limit) break;
        }
        if (row.childCount) {
          parent = row;
          position = 0;
          continue;
        }
      }
      if (!parent) break;
      position++;
    }
    return { page, count, visited };
  }
  if (signal.aborted) return;
  if (source.defer) await pause();
  const first = (await complete(scan(undefined), signal, pause))?.value;
  if (!first || signal.aborted) return;
  if (!checkpoints.length) return { ...first, readPage: singlePageReader(first.page) };
  return {
    ...first,
    async readPage(index: number, cancel: AbortSignal) {
      if (cancel.aborted) return;
      if (index === 0) return first.page;
      const checkpoint = checkpoints[index - 1];
      if (!checkpoint) return;
      const limit = Math.min(SEARCH_PAGE_SIZE, first.count - index * SEARCH_PAGE_SIZE);
      const result = await complete(scan(checkpoint, limit), cancel, pause);
      if (!cancel.aborted) return result?.value.page;
    },
  };
}
