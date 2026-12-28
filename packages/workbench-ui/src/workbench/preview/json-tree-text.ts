import { JSON_TEXT_CHUNK } from "./json-keys.ts";

// A chunk boundary must not change either case conversion or JSON quoting.
function chunkEnd(text: string, start: number) {
  return boundary(text, Math.min(text.length, start + JSON_TEXT_CHUNK));
}

// Default Unicode lowercasing is contextual for Greek capital sigma. The
// nearest non-ignorable code point on each side can be arbitrarily far away.
// Only chunks containing a sigma need this lookaround, and sigma itself is
// not ignorable, so each run of marks is scanned at most once per direction.
function* casedNeighbor(text: string, at: number, before: boolean) {
  let steps = 0;
  let cased = false;
  while (before ? at > 0 : at < text.length) {
    if (before) {
      at--;
      if ((text.codePointAt(at - 1) ?? 0) > 0xffff) at--;
    }
    const letter = String.fromCodePoint(text.codePointAt(at) ?? 0);
    steps += letter.length;
    if (!/\p{Case_Ignorable}/u.test(letter)) {
      cased = /\p{Cased}/u.test(letter);
      break;
    }
    if (!before) at += letter.length;
    if (steps >= JSON_TEXT_CHUNK) {
      yield steps;
      steps = 0;
    }
  }
  if (steps) yield steps;
  return cased;
}

/** Half-open UTF-16 offsets into the decoded string, before case conversion. */
export interface JsonTextMatch {
  start: number;
  end: number;
}

interface Expansion {
  start: number;
  foldedStart: number;
  foldedEnd: number;
}

// Keep one checkpoint per length-changing chunk, even for runs of İ.
// Map the first and last matched units separately so either half of i + dot
// selects the original letter. Only the two boundary chunks need a rescan.
function sourceUnit(text: string, chunks: Expansion[], offset: number) {
  for (let i = chunks.length - 1; i >= 0; i--) {
    const chunk = chunks[i];
    if (!chunk || offset < chunk.foldedStart) continue;
    if (offset >= chunk.foldedEnd) return chunkEnd(text, chunk.start) + offset - chunk.foldedEnd;
    let source = chunk.start;
    let folded = chunk.foldedStart;
    while (folded < offset) {
      // U+0130 is the only expansion under default Unicode lowercasing.
      folded += text.charCodeAt(source) === 0x130 ? 2 : 1;
      if (folded <= offset) source++;
    }
    return source;
  }
  return offset;
}

// For a long query, carrying the whole overlapping suffix between chunks
// would repeatedly rescan it. Grow the KMP table only for prefixes that
// actually need a fallback and reuse its blocks across rows of this scan.
export function longJsonMatcher(needle: string) {
  const blocks: Uint32Array[] = [];
  let built = 1;
  function fallback(length: number) {
    const i = length - 1;
    return blocks[Math.floor(i / JSON_TEXT_CHUNK)]?.[i % JSON_TEXT_CHUNK] ?? 0;
  }
  function* extendPrefix(length: number) {
    let matched = fallback(built);
    let steps = 0;
    while (built < length) {
      const block = Math.floor(built / JSON_TEXT_CHUNK);
      blocks[block] ??= new Uint32Array(JSON_TEXT_CHUNK);
      if (needle[built] === needle[matched]) {
        blocks[block][built % JSON_TEXT_CHUNK] = ++matched;
        built++;
      } else if (matched) matched = fallback(matched);
      else built++;
      if (++steps === JSON_TEXT_CHUNK) {
        yield steps;
        steps = 0;
      }
    }
    if (steps) yield steps;
  }

  return function* matches(text: string): Generator<number, JsonTextMatch | undefined> {
    // Default lowercasing can expand a UTF-16 unit to two (İ → i + dot).
    if (!needle || needle.length > text.length * 2) return;
    const expansions: Expansion[] = [];
    let foldedStart = 0;
    let matched = 0;
    let overlap = "";
    for (let start = 0; start < text.length; ) {
      const end = chunkEnd(text, start);
      let part = text.slice(start, end);
      if (part.includes("Σ")) {
        const left = (yield* casedNeighbor(text, start, true)) ? "A" : " ";
        const right = (yield* casedNeighbor(text, end, false)) ? "A" : " ";
        part = (left + part + right).toLowerCase().slice(1, -1);
      } else part = part.toLowerCase();

      const foldedEnd = foldedStart + part.length;
      if (part.length !== end - start) expansions.push({ start, foldedStart, foldedEnd });
      let hitEnd = 0;
      if (needle.length > JSON_TEXT_CHUNK) {
        let steps = 0;
        for (let i = 0; i < part.length && !hitEnd; ) {
          if (part[i] === needle[matched]) {
            i++;
            if (++matched === needle.length) hitEnd = foldedStart + i;
          } else if (matched) {
            if (matched > built) yield* extendPrefix(matched);
            matched = fallback(matched);
          } else i++;
          // A single mismatch can unwind a very long matching prefix.
          if (++steps === JSON_TEXT_CHUNK) {
            yield steps;
            steps = 0;
          }
        }
        if (steps) yield steps;
      } else {
        const combined = overlap + part;
        const index = combined.indexOf(needle);
        if (index >= 0) hitEnd = foldedStart - overlap.length + index + needle.length;
        else if (needle.length > 1) overlap = combined.slice(1 - needle.length);
      }
      yield end - start;
      if (hitEnd) {
        return {
          start: sourceUnit(text, expansions, hitEnd - needle.length),
          end: sourceUnit(text, expansions, hitEnd - 1) + 1,
        };
      }
      foldedStart = foldedEnd;
      start = end;
    }
  };
}

export const JSON_INLINE_LENGTH = 512;

function boundary(text: string, offset: number) {
  return (text.codePointAt(offset - 1) ?? 0) > 0xffff ? offset - 1 : offset;
}

// The row and native tooltip share this bounded string. Put a late hit
// first so even a narrow column has room to show the matching text.
export function jsonStringExcerpt(value: string, match?: JsonTextMatch) {
  if (value.length <= JSON_INLINE_LENGTH) return JSON.stringify(value);
  const start = boundary(value, match?.start ?? 0);
  const end = boundary(value, Math.min(value.length, start + JSON_INLINE_LENGTH));
  return JSON.stringify((start ? "…" : "") + value.slice(start, end) + (end < value.length ? "…" : ""));
}

// Adjacent pages share the same cut even for a pair spanning two pages.
export function jsonStringPage(value: string, match?: JsonTextMatch, requested?: number) {
  const pages = Math.ceil(value.length / JSON_TEXT_CHUNK);
  const hit = boundary(value, match?.start ?? 0);
  const candidate = Math.floor(hit / JSON_TEXT_CHUNK) + 1;
  const page = requested ?? (hit < boundary(value, candidate * JSON_TEXT_CHUNK) ? candidate : candidate + 1);
  const start = boundary(value, (page - 1) * JSON_TEXT_CHUNK);
  const end = boundary(value, Math.min(page * JSON_TEXT_CHUNK, value.length));
  const from = Math.min(end, Math.max(start, hit));
  const hitEnd = match?.end ?? 0;
  const until = boundary(value, hitEnd) === hitEnd ? hitEnd : hitEnd + 1;
  const to = Math.max(from, Math.min(end, until));
  return { page, pages, before: value.slice(start, from), hit: value.slice(from, to), after: value.slice(to, end) };
}

export function* longJsonSegment(key: string) {
  let identifier = /^[A-Za-z_$]/.test(key);
  const quoted: string[] = [];
  for (let start = 0; start < key.length; ) {
    const end = chunkEnd(key, start);
    const part = key.slice(start, end);
    identifier &&= /^[\w$]*$/.test(part);
    quoted.push(JSON.stringify(part).slice(1, -1));
    yield end - start;
    start = end;
  }
  return identifier ? `.${key}` : `["${quoted.join("")}"]`;
}
