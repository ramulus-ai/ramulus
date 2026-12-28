import { isIncompleteRamulusDirectiveLine } from "@ramulus/core";
import { Lexer, type Tokens } from "marked";
import { matchInlineMathAtStart } from "./markdown-extensions.ts";

const SINGLE_STAR_BEFORE_RE = /[\s\u3000-\u303f\u4e00-\u9fff\uff00-\uffef（([【「『]/;

// Only the prefix ending at a real newline is stable. Revisit the partial
// row even when the previous preview appended a synthetic inline closer.
export function tableWindow(tail: string, previous: Tokens.Table) {
  const raw = previous.raw;
  const closed = raw.lastIndexOf("\n") + 1;
  const headerEnd = raw.indexOf("\n", raw.indexOf("\n") + 1) + 1;
  // Compare equal-length slices so the engine can use string equality on
  // the entire prefix, including corrections in the middle of a long table.
  if (!headerEnd || closed < headerEnd || raw[closed - 2] === "\n" || tail.slice(0, closed) !== raw.slice(0, closed)) {
    return;
  }
  const remaining = tail.slice(closed);
  return { closed, headerEnd, source: raw.slice(0, headerEnd) + remaining };
}

// Use the same GFM grammar as the block lexer. When the header is known,
// the grammar only sees that header and the new or unfinished rows. On a
// cold start validate column counts and block precedence before treating
// ordinary prose containing pipes as a table.
function activeTableEnd(out: string, previous?: Tokens.Table): number {
  const window = previous && tableWindow(out, previous);
  const source = window?.source ?? out;
  const first = source.indexOf("\n");
  if (first < 0 || source[first + 1] === "\n" || source.includes("\r")) return 0;
  const match = Lexer.rules.block.gfm.table.exec(source);
  if (!match) return 0;
  if (!window) {
    const headerEnd = source.indexOf("\n", first + 1);
    if (headerEnd < 0 || Lexer.lex(source.slice(0, headerEnd + 1))[0]?.type !== "table") return 0;
  }
  return match[0].length + (window ? window.closed - window.headerEnd : 0);
}

/**
 * Finds the start index of the active inline-formatting block at the tail of `out`:
 * - For GFM table rows, restricts stabilization to the active trailing cell after the last `|`
 *   so an unclosed `**` never leaks across cell boundaries.
 * - For paragraphs, list items, and blockquotes, walks back across single-newline soft wraps while
 *   stopping at blank lines, fenced blocks, headings, HRs, list starts, or preceding table rows.
 */
function findActiveInlineStart(out: string, previous?: Tokens.Table): number {
  const lastNl = out.lastIndexOf("\n");
  const lastLine = lastNl >= 0 ? out.slice(lastNl + 1) : out;
  const outerPipe = /^[ \t]{0,3}\|/.test(lastLine);
  const tableEnd = !outerPipe && lastNl >= 0 && (previous || out.includes("|")) ? activeTableEnd(out, previous) : 0;
  if (outerPipe || tableEnd === out.length) {
    const lineStart = lastNl + 1;
    for (let i = out.length - 1; i >= lineStart; i--) {
      if (out[i] !== "|") continue;
      let escapes = 0;
      while (out[i - escapes - 1] === "\\") escapes++;
      if (escapes % 2 === 0) return i + 1;
    }
    return lineStart;
  }

  let blockStart = lastNl >= 0 ? lastNl + 1 : 0;
  let cursor = lastNl;
  while (cursor > tableEnd) {
    const prevNl = out.lastIndexOf("\n", cursor - 1);
    const line = out.slice(prevNl + 1, cursor);
    const trimmed = line.replace(/^[ \t]{0,3}/, "");
    if (!trimmed) break;
    if (/^(?:`{3,}|~{3,})/.test(trimmed)) break;
    if (/^#{1,6}(?:[ \t]|$)/.test(trimmed)) break;
    if (/^(?:[-*_][ \t]*){3,}$/.test(trimmed)) break;
    if (/^\|/.test(trimmed)) break;
    blockStart = prevNl + 1;
    if (/^(?:[*+-]|\d+[.)])[ \t]+/.test(trimmed)) break;
    cursor = prevNl;
  }
  return blockStart;
}

type InlineRange = [start: number, end: number];

// Code and math are individually ordered, but math can straddle a code
// span. Keep a cursor per sequence so neither needs sorting or a search
// from the beginning for every character in a long, rich paragraph.
function rangeCursor(ranges: InlineRange[]) {
  let index = 0;
  return (pos: number) => {
    let range = ranges[index];
    while (range && pos >= range[1]) range = ranges[++index];
    return range && pos >= range[0] ? range[1] : 0;
  };
}

function stabilizeInlineSegment(segment: string): string {
  if (!segment) return segment;

  // 1. Pair multi-backtick inline code spans per CommonMark (respecting `\` escapes outside code).
  let seg = segment;
  const code: InlineRange[] = [];
  {
    let i = 0;
    while (i < seg.length) {
      if (seg[i] === "\\") {
        i += 2;
        continue;
      }
      if (seg[i] !== "`") {
        i++;
        continue;
      }
      let ticks = 0;
      while (i + ticks < seg.length && seg[i + ticks] === "`") ticks++;
      const closer = "`".repeat(ticks);
      let scan = i + ticks;
      let closeIdx = -1;
      while (scan < seg.length) {
        const hit = seg.indexOf(closer, scan);
        if (hit < 0) break;
        const beforeTick = hit > 0 && seg[hit - 1] === "`";
        const afterTick = seg[hit + ticks] === "`";
        if (!beforeTick && !afterTick) {
          closeIdx = hit;
          break;
        }
        scan = hit + ticks;
        while (seg[scan] === "`") scan++;
      }
      if (closeIdx >= 0) {
        code.push([i, closeIdx + ticks]);
        i = closeIdx + ticks;
      } else {
        // Unclosed inline code span: avoid emitting empty `` (literal backticks in CommonMark).
        const afterOpen = seg.slice(i + ticks);
        if (!afterOpen) {
          seg = seg.slice(0, i);
        } else {
          let trailingTicks = 0;
          while (trailingTicks < afterOpen.length && afterOpen[afterOpen.length - 1 - trailingTicks] === "`") {
            trailingTicks++;
          }
          if (trailingTicks > 0 && trailingTicks < ticks) {
            seg = `${seg}${"`".repeat(ticks - trailingTicks)}`;
          } else {
            seg = `${seg}${closer}`;
          }
          code.push([i, seg.length]);
        }
        break;
      }
    }
  }

  // Also protect completed inline `$...$` / `\(...\)` math spans so `*` inside math never trips emphasis balancing.
  const math: InlineRange[] = [];
  if (seg.includes("$") || seg.includes("\\(")) {
    const codeEnd = rangeCursor(code);
    for (let i = 0; i < seg.length; ) {
      const existing = codeEnd(i);
      if (existing) {
        i = existing;
        continue;
      }
      if (seg[i] === "\\") {
        if (seg[i + 1] === "(") {
          const prevCh = i > 0 ? (seg[i - 1] ?? "") : "";
          const hit = matchInlineMathAtStart(seg.slice(i), prevCh);
          if (hit) {
            math.push([i, i + hit.raw.length]);
            i += hit.raw.length;
            continue;
          }
        }
        i += 2;
        continue;
      }
      if (seg[i] === "$") {
        const prevCh = i > 0 ? (seg[i - 1] ?? "") : "";
        const hit = matchInlineMathAtStart(seg.slice(i), prevCh);
        if (hit) {
          math.push([i, i + hit.raw.length]);
          i += hit.raw.length;
          continue;
        }
      }
      i++;
    }
  }

  // 2. Incomplete markdown link/image `[label](https://...` outside protected spans -> close paren linearly.
  const openLinkIdx = seg.lastIndexOf("](");
  if (openLinkIdx > 0) {
    const openBracket = seg.lastIndexOf("[", openLinkIdx - 1);
    const inside = ([start, end]: InlineRange) =>
      (start <= openBracket && openBracket < end) || (start <= openLinkIdx && openLinkIdx < end);
    if (
      openBracket >= 0 &&
      !code.some(inside) &&
      !math.some(inside) &&
      !seg.slice(openBracket + 1, openLinkIdx).includes("]") &&
      !/[)\s]/.test(seg.slice(openLinkIdx + 2))
    ) {
      seg = `${seg})`;
    }
  }

  // 3. Linear delimiter-stack scan for `*` / `**` / `***` and `~~` outside code/math/escapes/list-markers.
  // Preserve trailing whitespace so synthetic closers insert right before spaces/newlines (CommonMark rule).
  if (!seg.includes("*") && !seg.includes("~~")) return seg;
  let end = seg.length;
  while (end > 0 && (seg[end - 1] === " " || seg[end - 1] === "\t" || seg[end - 1] === "\n")) end--;
  const trailingWs = seg.slice(end);
  let body = seg.slice(0, end);

  const bulletStarIndices = new Set<number>();
  {
    let lineStart = 0;
    while (lineStart < body.length) {
      const nl = body.indexOf("\n", lineStart);
      const lineEnd = nl < 0 ? body.length : nl;
      const line = body.slice(lineStart, lineEnd);
      const m = /^[ \t]{0,3}(?:>[ \t]?)*[ \t]{0,3}(\*)[ \t]+/.exec(line);
      if (m) {
        bulletStarIndices.add(lineStart + m[0].indexOf("*"));
      }
      if (nl < 0) break;
      lineStart = nl + 1;
    }
  }

  const starStack: Array<{ len: number; pos: number }> = [];
  let strikeOpenPos = -1;

  const codeEnd = rangeCursor(code);
  const mathEnd = rangeCursor(math);
  for (let i = 0; i < body.length; ) {
    const protectedEnd = codeEnd(i) || mathEnd(i);
    if (protectedEnd) {
      i = protectedEnd;
      continue;
    }
    if (body[i] === "\\") {
      i += 2;
      continue;
    }
    if (body[i] === "~" && body[i + 1] === "~") {
      let run = 0;
      while (i + run < body.length && body[i + run] === "~") run++;
      if (run === 2) {
        const prev = i > 0 ? (body[i - 1] ?? "") : "";
        const next = i + 2 < body.length ? (body[i + 2] ?? "") : "";
        if (strikeOpenPos >= 0 && prev && !/\s/.test(prev)) {
          strikeOpenPos = -1;
        } else if (strikeOpenPos < 0 && (!next || !/\s/.test(next))) {
          strikeOpenPos = i;
        }
      }
      i += run;
      continue;
    }
    if (body[i] === "*") {
      let run = 0;
      while (i + run < body.length && body[i + run] === "*") run++;
      if (run === 1 && bulletStarIndices.has(i)) {
        i += 1;
        continue;
      }
      if (run >= 1 && run <= 3) {
        const prev = i > 0 ? (body[i - 1] ?? "") : "";
        const next = i + run < body.length ? (body[i + run] ?? "") : "";
        const atEnd = i + run === body.length;
        const prevIsWs = !prev || /\s/.test(prev);
        const nextIsWs = !next || /\s/.test(next);

        if (atEnd) {
          if (starStack.length === 0) {
            if (run >= 2 || !prev || SINGLE_STAR_BEFORE_RE.test(prev)) {
              body = body.slice(0, i);
              break;
            }
          } else {
            const top = starStack[starStack.length - 1];
            if (prevIsWs) {
              body = body.slice(0, i);
              break;
            }
            if (top && top.len === run) {
              starStack.pop();
            } else if (top && top.len > run) {
              body = `${body}${"*".repeat(top.len - run)}`;
              starStack.pop();
              break;
            } else {
              let rem = run;
              while (rem > 0 && starStack.length > 0) {
                const peek = starStack[starStack.length - 1];
                if (!peek || peek.len > rem) break;
                rem -= peek.len;
                starStack.pop();
              }
              const cur = starStack[starStack.length - 1];
              if (rem > 0 && cur) {
                body = `${body}${"*".repeat(cur.len - rem)}`;
                starStack.pop();
                break;
              }
            }
          }
          i += run;
          continue;
        }

        const canClose = !prevIsWs;
        const canOpen = !nextIsWs && (run >= 2 || !prev || SINGLE_STAR_BEFORE_RE.test(prev));

        let rem = run;
        if (canClose && starStack.length > 0) {
          const top = starStack[starStack.length - 1];
          const second = starStack[starStack.length - 2];
          if (top && top.len === rem) {
            starStack.pop();
            rem = 0;
          } else if (rem === 3 && top && second && top.len + second.len === 3) {
            starStack.pop();
            starStack.pop();
            rem = 0;
          } else if (top && top.len === 3 && (rem === 1 || rem === 2)) {
            top.len -= rem;
            rem = 0;
          }
        }
        if (rem > 0 && canOpen) {
          starStack.push({ len: rem, pos: i });
        }
      }
      i += run;
      continue;
    }
    i++;
  }

  if (strikeOpenPos >= 0) {
    if (strikeOpenPos + 2 === body.length) {
      body = body.slice(0, strikeOpenPos);
    } else if (body.endsWith("~") && !body.endsWith("~~")) {
      body = `${body}~`;
    } else {
      body = `${body}~~`;
    }
  }

  while (starStack.length > 0) {
    const top = starStack.pop();
    if (!top) break;
    if (top.pos + top.len === body.length) {
      body = body.slice(0, top.pos);
    } else {
      body = `${body}${"*".repeat(top.len)}`;
    }
  }

  return body + trailingWs;
}

/**
 * Returns true when a fenced Markdown code block's raw source ends with a real matching closing fence
 * (as opposed to hitting EOF without a closing fence). Indented code blocks return true.
 */
export function hasClosingFence(rawBlock: string): boolean {
  if (!rawBlock) return false;
  const open = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(rawBlock);
  if (!open?.[1]) return true;
  // Only the last nonblank line can close the block. Avoid allocating a
  // string per line for the entire body just to compare the two delimiters.
  let end = rawBlock.length;
  while (end > 0) {
    let start = end;
    while (start > 0 && rawBlock[start - 1] !== "\n" && rawBlock[start - 1] !== "\r") start--;
    if (start === 0) return false;
    const line = rawBlock.slice(start, end);
    if (line.trim()) {
      const close = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      return !!close?.[1] && close[1].startsWith(open[1]);
    }
    end = start - 1;
  }
  return false;
}

export interface StreamingBlockState {
  source: string;
  openFenceChar: "`" | "~" | null;
  openFenceLen: number;
  mathOpen: boolean;
  bracketMathOpen: boolean;
}

/**
 * Stabilizes streaming Markdown and reports whether an open trailing code fence was synthetically closed.
 */
export function stabilizeStreamingMarkdownWithMeta(
  src: string,
  cursor?: { current: StreamingBlockState | null },
  previousTable?: Tokens.Table,
): {
  text: string;
  syntheticFenceClosed: boolean;
} {
  if (!src) return { text: src, syntheticFenceClosed: false };
  const out = src;

  // 1. Scan lines tracking exact CommonMark fence char & length AND display math (`$$` / `\[`) outside fences.
  const prior =
    cursor?.current && out.slice(0, cursor.current.source.length) === cursor.current.source ? cursor.current : null;
  let openFenceChar = prior?.openFenceChar ?? null;
  let openFenceLen = prior?.openFenceLen ?? 0;
  let mathOpen = prior?.mathOpen ?? false;
  let bracketMathOpen = prior?.bracketMathOpen ?? false;
  const rest = out.slice(prior?.source.length ?? 0);
  const lines = openFenceChar || /`{3}|~{3}|\$\$|\\[[\]]/.test(rest) ? rest.split("\n") : [];
  if (cursor && !lines.length && rest.includes("\n")) {
    cursor.current = {
      source: out.slice(0, out.lastIndexOf("\n") + 1),
      openFenceChar,
      openFenceLen,
      mathOpen,
      bracketMathOpen,
    };
  }
  for (const [index, line] of lines.entries()) {
    if (cursor && index === lines.length - 1) {
      cursor.current = {
        source: out.slice(0, out.length - line.length),
        openFenceChar,
        openFenceLen,
        mathOpen,
        bracketMathOpen,
      };
    }
    const trimmed = line.replace(/^[ \t]{0,3}/, "");
    if (openFenceChar) {
      const closeRe = openFenceChar === "`" ? /^(`{3,})[ \t]*$/ : /^(~{3,})[ \t]*$/;
      const m = closeRe.exec(trimmed);
      if (m?.[1] && m[1].length >= openFenceLen) {
        openFenceChar = null;
        openFenceLen = 0;
      }
      continue;
    }
    const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (openMatch?.[1]) {
      const ch = openMatch[1][0] as "`" | "~";
      const info = openMatch[2] ?? "";
      // Backtick fences cannot contain backticks in their info string (CommonMark rule).
      if (ch === "~" || !info.includes("`")) {
        openFenceChar = ch;
        openFenceLen = openMatch[1].length;
        continue;
      }
    }
    if (/^\$\$[ \t]*$/.test(trimmed)) {
      mathOpen = !mathOpen;
    } else if (!mathOpen) {
      if (/^\\\[[ \t]*$/.test(trimmed)) bracketMathOpen = true;
      else if (bracketMathOpen && /^\\\][ \t]*$/.test(trimmed)) bracketMathOpen = false;
    }
  }
  if (openFenceChar) {
    // A closing fence may arrive a character at a time. Complete its prefix
    // in place so it never flashes as an extra line of code before disappearing.
    const fence = openFenceChar.repeat(openFenceLen);
    const last = lines.at(-1) ?? "";
    const marker = last.replace(/^[ \t]{0,3}/, "");
    const partial = marker.length < openFenceLen && fence.startsWith(marker);
    const body = partial ? out.slice(0, out.length - last.length) : `${out}\n`;
    return { text: body + fence, syntheticFenceClosed: true };
  }
  if (mathOpen) {
    return { text: `${out}\n$$`, syntheticFenceClosed: false };
  }
  if (bracketMathOpen) {
    return { text: `${out}\n\\]`, syntheticFenceClosed: false };
  }

  // 2. Guard block-prefix flickers on the trailing line (fences, Setext underlines, empty headings/HRs, directives).
  const lastNl = out.lastIndexOf("\n");
  const head = lastNl >= 0 ? out.slice(0, lastNl + 1) : "";
  const tailLine = lastNl >= 0 ? out.slice(lastNl + 1) : out;

  if (/^[ \t]{0,3}(?:`{1,2}|~{1,2})$/.test(tailLine)) {
    return { text: head, syntheticFenceClosed: false };
  }

  const previousNl = lastNl > 0 ? out.lastIndexOf("\n", lastNl - 1) : -1;
  const isFreshBlockLine = !head || (previousNl >= 0 && /^[ \t]*$/.test(out.slice(previousNl + 1, lastNl)));
  if (!isFreshBlockLine && /^[ \t]{0,3}(?:[-=]+[ \t]*|-[ \t]+)$/.test(tailLine)) {
    return { text: head, syntheticFenceClosed: false };
  }

  if (
    isFreshBlockLine &&
    (/^[ \t]{0,3}#{1,6}[ \t]*$/.test(tailLine) || /^[ \t]{0,3}(?:[-*_][ \t]*){1,2}$/.test(tailLine))
  ) {
    return { text: head, syntheticFenceClosed: false };
  }

  if (isIncompleteRamulusDirectiveLine(tailLine)) {
    return { text: head, syntheticFenceClosed: false };
  }

  // 3. Stabilize inline delimiters across the active paragraph/list-item/table-cell segment (linear-time, no ReDoS).
  const inlineStart = findActiveInlineStart(out, previousTable);
  const segment = out.slice(inlineStart);
  const stable = stabilizeInlineSegment(segment);
  return {
    text: stable === segment ? out : out.slice(0, inlineStart) + stable,
    syntheticFenceClosed: false,
  };
}

/**
 * Gracefully auto-closes dangling streaming syntax (fences, `$$` math blocks, inline backticks,
 * bold `**` / `***`, italic `*`, strikethrough `~~`, incomplete links) so mid-token streaming
 * never flashes raw syntax across soft line wraps, lists, or table cells.
 */
export function stabilizeStreamingMarkdown(src: string): string {
  return stabilizeStreamingMarkdownWithMeta(src).text;
}
