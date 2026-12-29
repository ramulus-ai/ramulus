// Pure Markdown document parsing for file previews: frontmatter extraction, heading slugs & TOC,
// GitHub-style alerts, KaTeX math tokenization, accurate CJK/Latin word counts and interactive task-list toggling.
import type { Marked, Token, Tokens } from "marked";
import { createRamulusMarked, maskInlineMathForEmStrong } from "../../markdown-extensions.ts";
import { LruCache } from "../rich/lru.ts";

export interface FrontmatterEntry {
  key: string;
  value: string;
}

export interface TocHeading {
  id: string;
  level: number;
  text: string;
}

export interface ParsedMarkdownDoc {
  html: string;
  /** Original UTF-16 offsets of the single editable character in each rendered checkbox. */
  taskOffsets: readonly number[];
  frontmatter: FrontmatterEntry[];
  headings: TocHeading[];
  words: number;
  readingMinutes: number;
}

const ALERT_TYPES = new Set(["note", "tip", "important", "warning", "caution"]);
const parsedDocCache = new LruCache<string, ParsedMarkdownDoc>(
  24,
  4 * 1024 * 1024,
  (key, val) => (key.length + val.html.length) * 2 + val.taskOffsets.length * 8,
);

// Single reusable Marked instance per module, scoped to a synchronous render.
interface ActiveParseState {
  headings: TocHeading[];
  seenSlugs: Map<string, number>;
  checkboxOffsets: Map<Token, number>;
  taskOffsets: number[];
}

let activeParse: ActiveParseState | null = null;

function createDocMarked(): Marked {
  const instance = createRamulusMarked({ gfm: true, breaks: false, async: false });
  instance.use({
    hooks: {
      emStrongMask(src: string) {
        return maskInlineMathForEmStrong(src);
      },
    },
    extensions: [
      {
        name: "mathBlock",
        level: "block",
        start(src: string) {
          return src.indexOf("$$");
        },
        tokenizer(src: string) {
          const match = /^\$\$(?:\r?\n)?([\s\S]+?)(?:\r?\n)?\$\$(?:\s*(?:\r?\n|$))/.exec(src);
          if (!match?.[1]?.trim()) return undefined;
          return {
            type: "mathBlock",
            raw: match[0],
            text: match[1].trim(),
          };
        },
        renderer(token) {
          const tex = String(token.text ?? "");
          return `<div class="doc-math-block" data-math-tex="${escapeHtml(tex)}"><pre><code>${escapeHtml(tex)}</code></pre></div>\n`;
        },
      },
      {
        name: "mathInline",
        level: "inline",
        start(src: string) {
          return src.indexOf("$");
        },
        tokenizer(src: string) {
          if (!src.startsWith("$") || src.startsWith("$$")) return undefined;
          // Currency guard: `$5`, `$10.50`, `$ 10` should never be treated as LaTeX math.
          if (/^\$(?:\s|\d+(?:[.,]\d+)?(?:\b|[^\w\\^_{}]))/.test(src)) return undefined;
          let i = 1;
          while (i < src.length) {
            const ch = src[i];
            if (ch === "\\") {
              i += 2;
              continue;
            }
            if (ch === "\n") return undefined;
            if (ch === "$") {
              if (i === 1) return undefined;
              const inner = src.slice(1, i);
              if (!inner.trim() || /^\s|\s$/.test(inner)) return undefined;
              // Guard against `$5 and $10` currency spans and `$HOME/$USER` shell env vars.
              if (/^\d/.test(inner) && !/[\\^_{}=+\-*/()]/.test(inner)) return undefined;
              if (/^[A-Z_][A-Z0-9_]+(?:[/.\s]|$)/.test(inner) && !/[\\^_{}=+\-*<>]/.test(inner)) return undefined;
              return {
                type: "mathInline",
                raw: src.slice(0, i + 1),
                text: inner,
              };
            }
            i++;
          }
          return undefined;
        },
        renderer(token) {
          const tex = String(token.text ?? "");
          return `<span class="doc-math-inline" data-math-tex="${escapeHtml(tex)}"><code>$${escapeHtml(tex)}$</code></span>`;
        },
      },
    ],
    renderer: {
      heading({ tokens, depth }) {
        const inner = this.parser.parseInline(tokens);
        const plain = stripTags(inner);
        const st = activeParse;
        const id = slugifyHeading(plain, st?.seenSlugs ?? new Map());
        if (st && depth >= 1 && depth <= 4) st.headings.push({ id, level: depth, text: plain });
        return `<h${depth} id="${escapeHtml(id)}">${inner}</h${depth}>\n`;
      },
      checkbox(token) {
        const checked = token.checked ? " checked" : "";
        const offset = activeParse?.checkboxOffsets.get(token);
        if (!activeParse || offset === undefined) return `<input type="checkbox" disabled${checked} /> `;
        const index = activeParse.taskOffsets.length;
        activeParse.taskOffsets.push(offset);
        return `<input type="checkbox" data-task-index="${index}"${checked} /> `;
      },
      html({ text }) {
        // Only the checkbox renderer can bind an input to an editable task.
        return text.replace(/<input\b[^>]*>/gi, (input) =>
          input.replace(/\bdata-task-index\b/gi, "data-raw-task-index"),
        );
      },
      blockquote({ tokens }) {
        const inner = this.parser.parse(tokens);
        const alertMatch = /^\s*<p>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(?:<br\s*\/?>|\n)?/i.exec(inner);
        if (alertMatch?.[1]) {
          const kind = alertMatch[1].toLowerCase();
          if (ALERT_TYPES.has(kind)) {
            const cleaned = inner.replace(alertMatch[0], "<p>");
            const label = kind.charAt(0).toUpperCase() + kind.slice(1);
            return `<div class="md-alert" data-alert="${kind}"><div class="md-alert-title">${label}</div>${cleaned}</div>\n`;
          }
        }
        return `<blockquote>\n${inner}</blockquote>\n`;
      },
      code({ text, lang }) {
        const cleanLang = (lang ?? "").trim().split(/\s+/)[0] ?? "";
        const cls = cleanLang ? ` class="language-${escapeHtml(cleanLang)}"` : "";
        return `<pre><code${cls}>${escapeHtml(text)}</code></pre>\n`;
      },
    },
  });
  return instance;
}

const sharedMarked = createDocMarked();

function stripSimpleTags(input: string): string {
  let out = input;
  let prev: string;
  do {
    prev = out;
    out = out.replace(/<[^<>]+>/g, "");
  } while (out !== prev);
  return out;
}

function slugifyHeading(text: string, seen: Map<string, number>): string {
  const base =
    stripSimpleTags(text.toLowerCase())
      .trim()
      .replace(/[^\p{L}\p{N}\s_-]+/gu, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-") || "section";
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count === 0 ? base : `${base}-${count}`;
}

function extractFrontmatter(src: string): { frontmatter: FrontmatterEntry[]; body: string } {
  const match = /^---(?:\r\n?|\n)([\s\S]*?)(?:\r\n?|\n)---(?:\r\n?|\n|$)/.exec(src);
  if (!match?.[1]) return { frontmatter: [], body: src };
  const entries: FrontmatterEntry[] = [];
  for (const rawLine of match[1].split(/\r\n?|\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const key = line.slice(0, colon).trim();
    const value = line
      .slice(colon + 1)
      .trim()
      .replace(/^["']|["']$/g, "");
    if (key && value) entries.push({ key, value });
  }
  if (!entries.length) return { frontmatter: [], body: src };
  return { frontmatter: entries, body: src.slice(match[0].length) };
}

export function countDocumentWords(text: string): { words: number; readingMinutes: number } {
  const stripped = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`[^`]*`/g, " ")
    .replace(/[#>*_~[\]()!|-]/g, " ");
  const cjk = stripped.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu)?.length ?? 0;
  const latin = stripped
    .replace(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean).length;
  const words = cjk + latin;
  const readingMinutes = Math.max(1, Math.ceil(words / 240));
  return { words, readingMinutes };
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });
}

function stripTags(html: string): string {
  return stripSimpleTags(html)
    .replace(/&(?:amp|lt|gt|quot|#39);/g, (match) => {
      switch (match) {
        case "&amp;":
          return "&";
        case "&lt;":
          return "<";
        case "&gt;":
          return ">";
        case "&quot;":
          return '"';
        default:
          return "'";
      }
    })
    .trim();
}

/**
 * Marked normalizes newlines, expands tabs and strips container prefixes. None
 * of those transformations changes the sequence of opening brackets. Walk the
 * raw leaf blocks in source order, consuming brackets even in code and HTML,
 * and bind only Marked's actual checkbox tokens to the original source.
 */
function locateCheckboxes(tokens: Token[], body: string, bodyStart: number): Map<Token, number> {
  const offsets = new Map<Token, number>();
  if (!/\[[ xX]\]/.test(body)) return offsets;
  let cursor = 0;
  function visit(blocks: Token[]): boolean {
    for (const block of blocks) {
      if (block.type === "list") {
        for (const item of (block as Tokens.List).items) {
          if (!visit(item.tokens)) return false;
        }
      } else if (block.type === "blockquote") {
        if (!visit((block as Tokens.Blockquote).tokens)) return false;
      } else {
        // Loose lists put the checkbox inside the item's first paragraph.
        const first = block.type === "paragraph" ? block.tokens?.[0] : block;
        for (let i = block.raw.indexOf("["); i !== -1; i = block.raw.indexOf("[", i + 1)) {
          const at = body.indexOf("[", cursor);
          if (at === -1) return false;
          if (i === 0 && first?.type === "checkbox") {
            if (!body.startsWith(first.raw.slice(0, 3), at)) return false;
            offsets.set(first, bodyStart + at + 1);
          }
          cursor = at + 1;
        }
      }
    }
    return true;
  }
  // If the lexer ever drops or synthesizes brackets, fail closed.
  if (!visit(tokens) || body.includes("[", cursor)) offsets.clear();
  return offsets;
}

export function parseMarkdownDocument(src: string): ParsedMarkdownDoc {
  const cached = parsedDocCache.get(src);
  if (cached) return cached;
  const { frontmatter, body } = extractFrontmatter(src);
  const tokens = sharedMarked.lexer(body);
  const state: ActiveParseState = {
    headings: [],
    seenSlugs: new Map<string, number>(),
    checkboxOffsets: locateCheckboxes(tokens, body, src.length - body.length),
    taskOffsets: [],
  };
  const prevState = activeParse;
  activeParse = state;
  let html: string;
  try {
    html = sharedMarked.parser(tokens);
  } finally {
    activeParse = prevState;
  }
  const { words, readingMinutes } = countDocumentWords(body);
  const parsed: ParsedMarkdownDoc = {
    html,
    taskOffsets: state.taskOffsets,
    frontmatter,
    headings: state.headings,
    words,
    readingMinutes,
  };
  parsedDocCache.set(src, parsed);
  return parsed;
}

/** Replace just the marker in the same source snapshot used to render the checkbox. */
export function toggleMarkdownTask(src: string, targetIndex: number): string {
  const offset = parseMarkdownDocument(src).taskOffsets[targetIndex];
  if (offset === undefined || src[offset - 1] !== "[" || src[offset + 1] !== "]") return src;
  const mark = src[offset];
  if (mark !== " " && mark !== "x" && mark !== "X") return src;
  return src.slice(0, offset) + (mark === " " ? "x" : " ") + src.slice(offset + 1);
}
