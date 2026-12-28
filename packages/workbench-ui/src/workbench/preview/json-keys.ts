// FileView validates the current draft once. Keep that object graph for
// display, copy and handoff. Engines can snapshot every property name before
// the first for-in iteration, so large drafts supply the keys from text.
const LARGE_TEXT = 32_768;
const MAX_SOURCE = 4 * 1024 * 1024;
const WIDE = 512;
export const MAX_FLAT_ROWS = 100_000;
export const JSON_TEXT_CHUNK = 4096;
// A step accounts for one visit and optionally a run of UTF-16 code units.
export type JsonStep = void | number;

export interface JsonKeys {
  length: number;
  onlyLeaves?: boolean;
  // Retain canonical path segments only for names too large to quote on demand.
  long?: Map<string, { position: number; segment?: string }> | undefined;
  at(index: number): string | undefined;
  indexOf(name: string): number;
  tail?: (from: number) => Generator<string | undefined>;
}

// Node actions receive just the parsed value. Reuse a live preview's index
// without retaining its source text after that preview has closed.
const indexedKeys = new WeakMap<object, WeakRef<JsonKeys>>();

export function cachedJsonKeys(value: object) {
  return indexedKeys.get(value)?.deref();
}

// Start and stop between complete JSON escapes. Joining the decoded pieces
// also restores pairs split between raw and escaped surrogate code units.
function namePart(text: string, start: number) {
  let i = start;
  let escaped = false;
  while (i < text.length && i - start < JSON_TEXT_CHUNK && text[i] !== '"') {
    if (text[i] === "\\") {
      escaped = true;
      i += text[i + 1] === "u" ? 6 : 2;
    } else i++;
  }
  const raw = text.slice(start, i);
  return { end: i, value: escaped ? (JSON.parse(`"${raw}"`) as string) : raw };
}

function* readName(text: string, start: number, longNames: Map<number, string>): Generator<JsonStep, string> {
  const cached = longNames.get(start);
  if (cached !== undefined) return cached;
  let part = namePart(text, start + 1);
  if (text[part.end] === '"') return part.value;
  const parts = [part.value];
  while (part.end < text.length && text[part.end] !== '"') {
    yield JSON_TEXT_CHUNK;
    part = namePart(text, part.end);
    parts.push(part.value);
  }
  const name = parts.join("");
  longNames.set(start, name);
  return name;
}

// The input is already validated. Only structural tokens and string starts
// are of interest. A very long literal still yields to the traversal budget.
function* tokens(text: string, start: number, end: number, skip?: Map<number, number>) {
  let next = start + 128;
  for (let i = start; i < end; i++) {
    if (i >= next) {
      yield;
      next = i + 128;
    }
    const c = text[i];
    if (c === '"') {
      yield i;
      for (i++; i < end && text[i] !== '"'; i++) {
        if (text[i] === "\\") i++;
        if (i >= next) {
          yield;
          next = i + 128;
        }
      }
    } else if (c === "{" || c === "[") {
      const close = skip?.get(i);
      if (close !== undefined) i = close;
      else yield i;
    } else if (c === "}" || c === "]" || c === ",") yield i;
  }
}

interface Span {
  start: number;
  end: number;
  count: number;
  onlyLeaves: boolean;
}

interface Frame {
  value: unknown;
  start: number;
  count: number;
  onlyLeaves: boolean;
  label: number;
}

// Retain just a source range per wide object. Never collect the keys of
// unopened descendants. The second pass skips nested wide ranges entirely.
function* locate(
  root: unknown,
  text: string,
  wide: WeakMap<object, Span>,
  skip: Map<number, number>,
  longNames: Map<number, string>,
): Generator<JsonStep> {
  const stack: Frame[] = [];
  let frame: Frame | undefined;
  for (const i of tokens(text, 0, text.length)) {
    if (i === undefined) {
      yield 128;
      continue;
    }
    const c = text[i];
    if (c === "{" || c === "[") {
      let value = root;
      if (frame) {
        frame.onlyLeaves = false;
        const name = text[frame.start] === "{" ? yield* readName(text, frame.label, longNames) : frame.label;
        value =
          frame.value && typeof frame.value === "object" && Object.hasOwn(frame.value, name)
            ? (frame.value as Record<string, unknown>)[name]
            : undefined;
        stack.push(frame);
      }
      frame = { value, start: i, count: 0, label: 0, onlyLeaves: true };
    } else if (frame) {
      const object = text[frame.start] === "{";
      if (c === '"') {
        if (object && !frame.label) {
          frame.label = i;
          frame.count++;
        }
      } else if (c === ",") frame.label = object ? 0 : frame.label + 1;
      else {
        if (object && frame.value && typeof frame.value === "object") {
          if (frame.count >= WIDE) {
            wide.set(frame.value, { start: frame.start, end: i, count: frame.count, onlyLeaves: frame.onlyLeaves });
            skip.set(frame.start, i);
          } else wide.delete(frame.value);
        }
        frame = stack.pop();
      }
    }
  }
}

// Integer property names precede other names in own-key order. Use fixed
// byte passes instead of sorting an arbitrarily large list in one task.
function* sortIndices(values: Uint32Array): Generator<void> {
  let tmp: Uint32Array = new Uint32Array(values.length);
  for (let shift = 0; shift < 32; shift += 8) {
    const counts = new Uint32Array(256);
    for (const value of values) {
      yield;
      const b = (value >>> shift) & 255;
      counts[b] = (counts[b] ?? 0) + 1;
    }
    let start = 0;
    for (const [b, size] of counts.entries()) {
      counts[b] = start;
      start += size;
    }
    for (const value of values) {
      yield;
      const b = (value >>> shift) & 255;
      const i = counts[b] ?? 0;
      tmp[i] = value;
      counts[b] = i + 1;
    }
    [values, tmp] = [tmp, values];
  }
}

// Only requested wide dictionaries get an index. Positions are offsets into
// the original text. Only multi-part names need to retain their decoded form.
// Hash collisions always compare the decoded names. A duplicate keeps its
// first position and obtains its last value from the shared parsed object.
function* order(
  text: string,
  span: Span,
  skip: Map<number, number>,
  longNames: Map<number, string>,
): Generator<JsonStep, JsonKeys> {
  const positions = new Uint32Array(span.count);
  const long: NonNullable<JsonKeys["long"]> = new Map();
  const slots = new Int32Array(2 ** Math.ceil(Math.log2(span.count * 2)));
  const mask = slots.length - 1;
  let strings = 0;
  let numbers: Uint32Array | undefined;
  let indices = 0;
  let unsorted = false;
  function hash(key: string) {
    let hash = 0;
    for (let i = 0; i < key.length; i++) hash = Math.imul(hash ^ key.charCodeAt(i), 16777619);
    return hash & mask;
  }
  function name(slot: number) {
    const start = slot < 0 ? -slot : (positions[slot - 1] ?? 0);
    return longNames.get(start) ?? namePart(text, start + 1).value;
  }

  let depth = 0;
  let wantKey = true;
  for (const i of tokens(text, span.start + 1, span.end, skip)) {
    if (i === undefined) {
      yield 128;
      continue;
    }
    const c = text[i];
    if (c === "{" || c === "[") depth++;
    else if (c === "}" || c === "]") depth--;
    else if (!depth && c === ",") wantKey = true;
    else if (!depth && wantKey && c === '"') {
      wantKey = false;
      const key = yield* readName(text, i, longNames);
      // Long keys cannot be array indices. Keep them out of both the
      // synchronous hash loop and Number(), including during path lookup.
      if (key.length > JSON_TEXT_CHUNK) {
        if (!long.has(key)) {
          long.set(key, { position: strings });
          positions[strings++] = i;
        }
        continue;
      }
      let bucket = hash(key);
      while (slots[bucket] && name(slots[bucket] ?? 0) !== key) {
        if (!(bucket & 7)) yield;
        bucket = (bucket + 1) & mask;
      }
      if (slots[bucket]) continue;
      const index = Number(key);
      if (index >>> 0 === index && index < 0xffff_ffff && String(index) === key) {
        slots[bucket] = -i;
        numbers ??= new Uint32Array(span.count);
        if (index < (numbers[indices - 1] ?? 0)) unsorted = true;
        numbers[indices++] = index;
      } else {
        positions[strings] = i;
        slots[bucket] = ++strings;
      }
    }
  }
  if (unsorted && numbers) yield* sortIndices(numbers.subarray(0, indices));
  return {
    length: indices + strings,
    onlyLeaves: span.onlyLeaves,
    long: long.size ? long : undefined,
    at(i) {
      if (i < 0 || i >= indices + strings) return;
      return i < indices ? String(numbers?.[i]) : name(i - indices + 1);
    },
    indexOf(key) {
      if (key.length > JSON_TEXT_CHUNK) {
        const position = long.get(key)?.position;
        return position === undefined ? -1 : indices + position;
      }
      let i = hash(key);
      while (slots[i]) {
        const pos = slots[i] ?? 0;
        if (name(pos) === key) {
          if (pos > 0) return indices + pos - 1;
          const target = Number(key);
          let lo = 0;
          let hi = indices;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if ((numbers?.[mid] ?? 0) < target) lo = mid + 1;
            else hi = mid;
          }
          return lo;
        }
        i = (i + 1) & mask;
      }
      return -1;
    },
  };
}

// A validation-only caller may not have the original draft. JavaScript
// exposes no resumable ownKeys primitive. Retain at most the browsing prefix
// and replay the iterator cooperatively for searches beyond it.
function* nativeKeys(value: object): Generator<void, JsonKeys> {
  const names: string[] & JsonKeys = [];
  let length = 0;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (length++ < MAX_FLAT_ROWS) {
      if (key.length > JSON_TEXT_CHUNK) {
        names.long ??= new Map();
        names.long.set(key, { position: names.length });
      }
      names.push(key);
    }
    yield;
  }
  if (length === names.length) return names;
  return {
    length,
    long: names.long,
    at: (i) => names[i],
    indexOf: (name) => names.indexOf(name),
    *tail(from) {
      let i = 0;
      for (const key in value) {
        if (Object.hasOwn(value, key)) yield i++ < from ? undefined : key;
      }
    },
  };
}

export function jsonKeySource(root: unknown, text?: string) {
  const wide = new WeakMap<object, Span>();
  const skip = new Map<number, number>();
  const longNames = new Map<number, string>();
  const running = new WeakMap<object, Generator<JsonStep, JsonKeys>>();
  const ready = new WeakMap<object, JsonKeys>();
  let nativeBudget = MAX_FLAT_ROWS;
  let scan =
    text && text.length >= LARGE_TEXT && text.length <= MAX_SOURCE
      ? locate(root, text, wide, skip, longNames)
      : undefined;
  return {
    defer: text === undefined || text.length > MAX_SOURCE,
    // A cancelled query can leave the shared directory partially filled.
    // Another query or the browser continues the same cursor.
    *read(value: object): Generator<JsonStep, JsonKeys> {
      while (scan) {
        const next = scan.next();
        if (next.done) scan = undefined;
        else yield next.value;
      }
      for (;;) {
        const cached = ready.get(value);
        if (cached) return cached;
        const span = wide.get(value);
        if (!span || !text) {
          const keys = yield* nativeKeys(value);
          const retained = Math.min(keys.length, MAX_FLAT_ROWS);
          if ((retained >= WIDE || keys.long) && retained <= nativeBudget) {
            nativeBudget -= retained;
            ready.set(value, keys);
          }
          return keys;
        }
        let pending = running.get(value);
        if (!pending) {
          pending = order(text, span, skip, longNames);
          running.set(value, pending);
        }
        const next = pending.next();
        if (next.done) {
          running.delete(value);
          ready.set(value, next.value);
          indexedKeys.set(value, new WeakRef(next.value));
          return next.value;
        }
        yield next.value;
      }
    },
  };
}
export type JsonKeySource = ReturnType<typeof jsonKeySource>;
