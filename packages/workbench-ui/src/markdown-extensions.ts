// Shared Marked extensions and plain-text Markdown cleaners for Ramulus Workbench:
// - CJK-friendly CommonMark emphasis (`*`, `**`, `***`) and GFM strikethrough (`~~`) so Chinese/Japanese/Korean
//   prose adjacent to punctuation, quotes, parentheses, inline code, links, or math never leaks raw `**`/`~~`
//   or triggers inverted emphasis spans, while preserving standard ASCII CommonMark semantics (`a*(b+c)*d`, `foo_bar`).
// - Guarded inline math (`$...$` / `\(...\)`) tokenizer + `emStrongMask` hook so bold/italic/links wrapping math
//   parse cleanly in a single Marked pass without splitting raw Markdown strings.
// - Single-source plain-text Markdown stripper for reasoning excerpts, live peeks, subagent whispers,
//   QueueDock previews, and quote chips.
import { Marked, type MarkedExtension, type Tokens } from "marked";

const CJK_CHAR_CLASS =
  "[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}\\p{Script=Bopomofo}]";
// East Asian / CJK fullwidth punctuation and typographic quotes that carry intrinsic visual spacing.
const CJK_PUNC_CLASS =
  "[\\u3000-\\u303f\\uff01-\\uff0f\\uff1a-\\uff20\\uff3b-\\uff40\\uff5b-\\uff65\\u2018-\\u201f\\u2014\\u2026]";

const CJK_CHAR_RE = new RegExp(`^${CJK_CHAR_CLASS}$`, "u");
const CJK_PUNC_RE = new RegExp(`^${CJK_PUNC_CLASS}$`, "u");
const AST_PUNCT_RE = /^((?![*_])[\s\p{P}\p{S}])/u;
const DEL_PUNCT_RE = /^((?!~)[\s\p{P}\p{S}])/u;
const EM_STRONG_L_AST = /^\*+(?:((?!\*)(?!~)[\p{P}\p{S}])|([^\s*]))?/u;
const DEL_L = /^~~?(?:((?!~)[\p{P}\p{S}])|[^\s~])/u;

// Right-delimiter scanner for `*` emphasis runs with CJK/CJK-punctuation symmetry:
// - Groups 1, 2, 10: right-flanking only
// - Groups 3, 4, 11: left-flanking only (opens nested run)
// - Groups 5..9:     both left- and right-flanking (subject to CommonMark multiple-of-3 rule)
const EM_STRONG_R_AST = new RegExp(
  [
    "^[^_*]*?__[^_*]*?\\*[^_*]*?(?=__)",
    "[^*]+(?=[^*])",
    // 1: punct + *+ + (ws|$) -> right-only
    "(?!\\*)(?!~)[\\p{P}\\p{S}](\\*+)(?=[\\s]|$)",
    // 2: non-punct + *+ + (ws|$) -> right-only
    "(?:[^\\s\\p{P}\\p{S}]|~)(\\*+)(?!\\*)(?=[\\s]|$)",
    // 3: ws + *+ + non-punct -> left-only
    "[\\s](\\*+)(?=(?:[^\\s\\p{P}\\p{S}]|~))",
    // 4: ws + *+ + punct -> left-only
    "[\\s](\\*+)(?!\\*)(?=(?!~)[\\p{P}\\p{S}])",
    // 5..9: BOTH left- and right-flanking
    `(?!\\*)(?!~)[\\p{P}\\p{S}](\\*+)(?!\\*)(?=(?!~)[\\p{P}\\p{S}]|${CJK_CHAR_CLASS})`,
    `${CJK_PUNC_CLASS}(\\*+)(?!\\*)(?=(?:[^\\s\\p{P}\\p{S}]|~))`,
    `${CJK_CHAR_CLASS}(\\*+)(?!\\*)(?=(?!~)[\\p{P}\\p{S}])`,
    `(?:[^\\s\\p{P}\\p{S}]|~)(\\*+)(?!\\*)(?=${CJK_PUNC_CLASS})`,
    "(?:[^\\s\\p{P}\\p{S}]|~)(\\*+)(?=(?:[^\\s\\p{P}\\p{S}]|~))",
    // 10: fallback right-only (non-CJK non-punct + *+ + non-CJK_PUNC punct)
    "(?:[^\\s\\p{P}\\p{S}]|~)(\\*+)(?!\\*)(?=(?!~)[\\p{P}\\p{S}])",
    // 11: fallback left-only (non-CJK_PUNC punct + *+ + non-CJK non-punct)
    "(?!\\*)(?!~)[\\p{P}\\p{S}](\\*+)(?=(?:[^\\s\\p{P}\\p{S}]|~))",
  ].join("|"),
  "gu",
);

const DEL_R = new RegExp(
  [
    "^[^~]+(?=[^~])",
    // 1..2: right-only
    "(?!~)[\\p{P}\\p{S}](~~?)(?=[\\s]|$)",
    "[^\\s\\p{P}\\p{S}](~~?)(?!~)(?=[\\s]|$)",
    // 3..4: left-only
    "[\\s](~~?)(?=[^\\s\\p{P}\\p{S}])",
    "[\\s](~~?)(?!~)(?=(?!~)[\\p{P}\\p{S}])",
    // 5..9: BOTH (can close an open `~~`)
    `(?!~)[\\p{P}\\p{S}](~~?)(?!~)(?=(?!~)[\\p{P}\\p{S}]|${CJK_CHAR_CLASS})`,
    `${CJK_PUNC_CLASS}(~~?)(?!~)(?=[^\\s\\p{P}\\p{S}])`,
    `${CJK_CHAR_CLASS}(~~?)(?!~)(?=(?!~)[\\p{P}\\p{S}])`,
    `[^\\s\\p{P}\\p{S}](~~?)(?!~)(?=${CJK_PUNC_CLASS})`,
    "[^\\s\\p{P}\\p{S}](~~?)(?=[^\\s\\p{P}\\p{S}])",
    // 10: fallback right-only
    "[^\\s\\p{P}\\p{S}](~~?)(?!~)(?=(?!~)[\\p{P}\\p{S}])",
    // 11: fallback left-only
    "(?!~)[\\p{P}\\p{S}](~~?)(?=[^\\s\\p{P}\\p{S}])",
  ].join("|"),
  "gu",
);

// 1-slot cache of the rightmost possible closer index per `maskedSrc` to preserve Marked's O(N) anti-ReDoS bound.
let cachedCloserMask = "";
let cachedAstCloser = -1;
let cachedDelCloser = -1;

function findLastCloser(maskedSrc: string, ch: "*" | "~"): number {
  if (maskedSrc !== cachedCloserMask) {
    let ast = -1;
    let del = -1;
    for (let i = maskedSrc.length - 1; i >= 0 && (ast < 0 || del < 0); i--) {
      const c = maskedSrc[i];
      if (c !== "*" && c !== "~") continue;
      let start = i;
      while (start > 0 && maskedSrc[start - 1] === c) start--;
      const prev = start === 0 ? "\n" : maskedSrc[start - 1];
      if (prev !== " " && prev !== "\t" && prev !== "\n" && prev !== "\r" && prev !== "\f") {
        if (c === "*" && ast < 0) ast = start;
        else if (c === "~" && del < 0) del = start;
      }
      i = start;
    }
    cachedCloserMask = maskedSrc;
    cachedAstCloser = ast;
    cachedDelCloser = del;
  }
  return ch === "*" ? cachedAstCloser : cachedDelCloser;
}

/**
 * CJK-friendly Marked extension for `*` emphasis (`*`, `**`, `***`) and GFM strikethrough (`~~`).
 * Delegates `_` emphasis to Marked's default tokenizer so snake_case identifiers stay untouched.
 */
export const cjkFriendlyMarkdownExtension: MarkedExtension = {
  tokenizer: {
    emStrong(src: string, maskedSrc: string, prevChar = ""): Tokens.Strong | Tokens.Em | undefined | false {
      if (src[0] !== "*") return false;
      const match = EM_STRONG_L_AST.exec(src);
      if (!match || (!match[1] && !match[2])) return undefined;

      const prevSame = prevChar === "*";
      const offset = maskedSrc.length - src.length;
      let runStart = offset;
      while (!this.options.pedantic && runStart > 0 && maskedSrc[runStart - 1] === "*") runStart--;
      const beforeRun = [...maskedSrc.slice(Math.max(0, runStart - 2), runStart)].at(-1) ?? "";
      const beforeRunIsPunct = beforeRun === "*" || beforeRun === "_" || AST_PUNCT_RE.test(beforeRun);
      const effectivePrev = runStart < offset ? beforeRun : prevChar;
      const prevIsPunct =
        runStart < offset
          ? beforeRunIsPunct
          : effectivePrev === "*" || effectivePrev === "_" || AST_PUNCT_RE.test(effectivePrev);
      const prevIsCjk = effectivePrev ? CJK_CHAR_RE.test(effectivePrev) : false;
      const nextPunct = match[1] ?? "";
      const nextIsCjkPunc = nextPunct ? CJK_PUNC_RE.test(nextPunct) : false;

      if (!nextPunct || !effectivePrev || prevIsPunct || prevIsCjk || nextIsCjkPunc) {
        const initLen = [...match[0]].length - 1;
        let openCount = initLen;
        let middleAcc = 0;
        const openerRunLen = offset - runStart + initLen;
        const openerAlsoRight = !this.options.pedantic && !!beforeRun.trim() && (!!nextPunct || !beforeRunIsPunct);
        const lastIdx = findLastCloser(maskedSrc, "*");
        const startIdx = offset + initLen;
        if (lastIdx < startIdx) return undefined;

        const slice = maskedSrc.slice(startIdx);
        const limit = lastIdx - startIdx;
        EM_STRONG_R_AST.lastIndex = 0;
        for (let rMatch = EM_STRONG_R_AST.exec(slice); rMatch !== null; rMatch = EM_STRONG_R_AST.exec(slice)) {
          if (rMatch.index > limit) break;
          const isLeft = Boolean(rMatch[3] || rMatch[4] || rMatch[11]);
          const isBoth = Boolean(rMatch[5] || rMatch[6] || rMatch[7] || rMatch[8] || rMatch[9]);
          const rDelim =
            rMatch[1] ||
            rMatch[2] ||
            rMatch[3] ||
            rMatch[4] ||
            rMatch[5] ||
            rMatch[6] ||
            rMatch[7] ||
            rMatch[8] ||
            rMatch[9] ||
            rMatch[10] ||
            rMatch[11];
          if (!rDelim) continue;
          let closeLen = [...rDelim].length;
          if (isLeft) {
            openCount += closeLen;
            continue;
          }
          if (isBoth || openerAlsoRight) {
            if (prevSame && isBoth) break;
            if (openerRunLen % 3 && !((openerRunLen + closeLen) % 3)) {
              middleAcc += closeLen;
              continue;
            }
          }
          openCount -= closeLen;
          if (openCount > 0) continue;
          closeLen = Math.min(closeLen, closeLen + openCount + middleAcc);
          const leadLen = ([...rMatch[0]][0] ?? "").length;
          const raw = src.slice(0, initLen + rMatch.index + leadLen + closeLen);
          if (Math.min(initLen, closeLen) % 2) {
            const inner = raw.slice(1, -1);
            return { type: "em", raw, text: inner, tokens: this.lexer.inlineTokens(inner) };
          }
          const inner = raw.slice(2, -2);
          return { type: "strong", raw, text: inner, tokens: this.lexer.inlineTokens(inner) };
        }
      }
      return undefined;
    },

    del(src: string, maskedSrc: string, prevChar = ""): Tokens.Del | undefined | false {
      if (src[0] !== "~" || !this.options.gfm) return false;
      const match = DEL_L.exec(src);
      if (!match) return undefined;

      const nextPunct = match[1] ?? "";
      const prevIsCjk = prevChar ? CJK_CHAR_RE.test(prevChar) : false;
      const nextIsCjkPunc = nextPunct ? CJK_PUNC_RE.test(nextPunct) : false;

      if (!nextPunct || !prevChar || DEL_PUNCT_RE.test(prevChar) || prevIsCjk || nextIsCjkPunc) {
        const initLen = [...match[0]].length - 1;
        let openCount = initLen;
        const offset = maskedSrc.length - src.length;
        const lastIdx = findLastCloser(maskedSrc, "~");
        const startIdx = offset + initLen;
        if (lastIdx < startIdx) return undefined;

        const slice = maskedSrc.slice(startIdx);
        const limit = lastIdx - startIdx;
        DEL_R.lastIndex = 0;
        for (let rMatch = DEL_R.exec(slice); rMatch !== null; rMatch = DEL_R.exec(slice)) {
          if (rMatch.index > limit) break;
          const isLeft = Boolean(rMatch[3] || rMatch[4] || rMatch[11]);
          const rDelim =
            rMatch[1] ||
            rMatch[2] ||
            rMatch[3] ||
            rMatch[4] ||
            rMatch[5] ||
            rMatch[6] ||
            rMatch[7] ||
            rMatch[8] ||
            rMatch[9] ||
            rMatch[10] ||
            rMatch[11];
          if (!rDelim) continue;
          let closeLen = [...rDelim].length;
          if (closeLen !== initLen) continue;
          if (isLeft) {
            openCount += closeLen;
            continue;
          }
          openCount -= closeLen;
          if (openCount > 0) continue;
          closeLen = Math.min(closeLen, closeLen + openCount);
          const leadLen = ([...rMatch[0]][0] ?? "").length;
          const raw = src.slice(0, initLen + rMatch.index + leadLen + closeLen);
          const inner = raw.slice(initLen, -initLen);
          return { type: "del", raw, text: inner, tokens: this.lexer.inlineTokens(inner) };
        }
      }
      return undefined;
    },
  },
};

function looksLikeCurrencyOrEnvMath(body: string): boolean {
  if (!body || /^\s|\s$/.test(body)) return true;
  if (/^\d[\d,.]*%?$/.test(body)) return true;
  if (/^[A-Z_][A-Z0-9_]*$/.test(body)) return true;
  if (/^[A-Z_][A-Z0-9_]*\//.test(body)) return true;
  if (/[，。；：、！？]/.test(body)) return true;
  if (body.includes("**")) return true;
  // Guard currency/range spans like `$5 USD` or `$10 to $20` while allowing math expressions like `$2 + 2$`.
  if (/^\d/.test(body) && !/[=<>^_{}\\+\-*()|]/.test(body)) return true;
  return false;
}

/**
 * Matches a guarded inline LaTeX span (`$...$` or `\(...\)`) anchored at the start of `src`,
 * rejecting currency amounts (`$10`, `$5-$10`, `**$5**`), shell variables (`$HOME/bin/$USER`),
 * and code spans.
 */
export function matchInlineMathAtStart(src: string, prevCh = ""): { raw: string; text: string } | null {
  if (src.startsWith("\\(")) {
    if (prevCh === "\\") return null;
    const close = src.indexOf("\\)", 2);
    if (close < 0) return null;
    const raw = src.slice(0, close + 2);
    if (raw.includes("\n")) return null;
    const body = src.slice(2, close).trim();
    if (!body) return null;
    return { raw, text: body };
  }
  if (!src.startsWith("$") || src.startsWith("$$")) return null;
  if (prevCh && /[A-Za-z0-9_\\$]/.test(prevCh)) return null;

  let i = 1;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "\n" || ch === "`") return null;
    if (ch === "$") {
      if (i === 1) return null;
      const after = src[i + 1] ?? "";
      // Reject `$5-$x`, `$HOME/bin/$USER`, `$10 to $20`, and `**$5** and **$foo**` while allowing
      // trailing CJK (`$O(n)$很低`), punctuation (`($x$)`), whitespace, and emphasis (`**$x$**`).
      if (after && /[A-Za-z0-9_$]/.test(after)) return null;
      const body = src.slice(1, i);
      if (looksLikeCurrencyOrEnvMath(body)) return null;
      return { raw: src.slice(0, i + 1), text: body };
    }
    i++;
  }
  return null;
}

/**
 * Masks inline `$...$` / `\(...\)` spans with equal-length `[aaa]` placeholders for Marked's
 * `hooks.emStrongMask` so `*`, `_`, and `~` inside LaTeX never interfere with surrounding bold/italic.
 */
export function maskInlineMathForEmStrong(maskedSrc: string): string {
  if (!maskedSrc.includes("$") && !maskedSrc.includes("\\(")) return maskedSrc;
  let out = "";
  let i = 0;
  let last = 0;
  while (i < maskedSrc.length) {
    const ch = maskedSrc[i];
    if (ch === "$" || (ch === "\\" && maskedSrc[i + 1] === "(")) {
      const prevCh = i > 0 ? (maskedSrc[i - 1] ?? "") : "";
      const hit = matchInlineMathAtStart(maskedSrc.slice(i), prevCh);
      if (hit) {
        if (i > last) out += maskedSrc.slice(last, i);
        out += `[${"a".repeat(hit.raw.length - 2)}]`;
        i += hit.raw.length;
        last = i;
        continue;
      }
    }
    i++;
  }
  if (last === 0) return maskedSrc;
  return out + maskedSrc.slice(last);
}

function escapeHtmlText(value: string): string {
  return value.replace(/[&<>]/g, (ch) => (ch === "&" ? "&amp;" : ch === "<" ? "&lt;" : "&gt;"));
}

/**
 * Creates a Marked inline math extension (`$...$` / `\(...\)`) paired with `hooks.emStrongMask`.
 * When `renderTex` returns a non-null string, it is emitted as HTML; otherwise the escaped literal
 * source is emitted (e.g., while streaming or for plain `parseMarkdown()`).
 */
export function createInlineMathExtension(renderTex?: (tex: string, raw: string) => string | null): MarkedExtension {
  return {
    hooks: {
      emStrongMask(src: string) {
        return maskInlineMathForEmStrong(src);
      },
    },
    extensions: [
      {
        name: "mathInline",
        level: "inline",
        start(src: string) {
          const dollar = src.indexOf("$");
          const paren = src.indexOf("\\(");
          if (dollar < 0) return paren < 0 ? undefined : paren;
          if (paren < 0) return dollar;
          return Math.min(dollar, paren);
        },
        tokenizer(src: string, tokens) {
          const prev = tokens.at(-1);
          const prevCh = prev?.type === "text" && prev.raw.length > 0 ? (prev.raw[prev.raw.length - 1] ?? "") : "";
          const hit = matchInlineMathAtStart(src, prevCh);
          if (!hit) return undefined;
          return { type: "mathInline", raw: hit.raw, text: hit.text };
        },
        renderer(token) {
          const raw = String(token.raw ?? "");
          const tex = String(token.text ?? "");
          const rendered = renderTex?.(tex, raw);
          return rendered !== null && rendered !== undefined ? rendered : escapeHtmlText(raw);
        },
      },
    ],
  };
}

/** Creates a Marked instance preconfigured with Ramulus's CJK-friendly emphasis/strikethrough rules. */
export function createRamulusMarked(...extensions: MarkedExtension[]): Marked {
  const instance = new Marked(cjkFriendlyMarkdownExtension, ...extensions);
  return instance;
}

/**
 * Strips Markdown formatting from a single line for compact plain-text surfaces
 * (reasoning excerpts, live thinking peeks, subagent whispers, QueueDock previews, quote chips).
 * Preserves mathematical `*` (`2 * 3 = 6`) and snake_case identifiers (`my_var_name`), while
 * removing paired or mid-stream unclosed `**`, `*`, `~~`, `` ` ``, links, headings, and list markers.
 */
export function stripMarkdownLine(line: string): string {
  let s = line.trim();
  if (!s) return "";
  // Skip standalone code fence delimiters and horizontal rules.
  if (/^(?:`{3,}|~{3,})[^\n]*$/.test(s)) return "";
  if (/^(?:[-*_][ \t]*){3,}$/.test(s)) return "";

  // Strip block prefixes carefully: require whitespace after `*` so leading `**bold**` is never
  // misclassified as a bullet marker and left with a dangling trailing `**`.
  for (let pass = 0; pass < 4; pass++) {
    const next = s
      .replace(/^#{1,6}[ \t]+/, "")
      .replace(/^>[ \t]?/, "")
      .replace(/^(?:[-*+•]|\d+[.)])[ \t]+\[[ xX]\][ \t]+/, "")
      .replace(/^(?:[-*+•]|\d+[.)])[ \t]+/, "");
    if (next === s) break;
    s = next.trimStart();
  }
  if (!s) return "";

  // Images, links, and incomplete streaming links `[label](https://...`
  s = s
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]\n]+)\]\([^)\n]*$/, "$1");

  // Inline code spans (supports multi-backtick spans like ``a`b``)
  s = s.replace(/(`+)([^`]+?)\1/g, "$2");

  // Paired emphasis and strikethrough (iterative to unwind nested `**_x_**` or `**a *b* c**`).
  for (let pass = 0; pass < 3; pass++) {
    const prev = s;
    s = s
      .replace(/\*\*\*([^*\n]+?)\*\*\*/g, "$1")
      .replace(/\*\*([^*\n]+?)\*\*/g, "$1")
      .replace(/(^|[^\w])__([^_\n]+?)__(?=[^\w]|$)/g, "$1$2")
      .replace(/~~([^~\n]+?)~~/g, "$1")
      .replace(
        /(^|[\s\u3000-\u303f\u4e00-\u9fff\uff00-\uffef（([【「『《“"‘'.,;:!?])\*([^\s*\n](?:[^*\n]*?[^\s*\n])?)\*(?=[\s\u3000-\u303f\u4e00-\u9fff\uff00-\uffef）)\]】」』》”"’'.,;:!?]|$)/g,
        "$1$2",
      )
      .replace(/(^|[^\w])_([^\s_\n](?:[^_\n]*?[^\s_\n])?)_(?=[^\w]|$)/g, "$1$2");
    if (s === prev) break;
  }

  // Strip unclosed streaming/dangling inline delimiters (`**Heading`, `Heading**`, `foo **bar`, `` `code``)
  s = s
    .replace(/^\*{1,3}(?=\S)/, "")
    .replace(/(?<=\S)\*{1,3}$/, "")
    .replace(/^~~(?=\S)/, "")
    .replace(/(?<=\S)~~$/, "")
    .replace(/^`+(?=\S)/, "")
    .replace(/(?<=\S)`+$/, "")
    .replace(/(^|[\s\u3000-\u303f\u4e00-\u9fff\uff00-\uffef（([【「『])\*\*(?=\S)/g, "$1")
    .replace(/(^|[\s\u3000-\u303f\u4e00-\u9fff\uff00-\uffef（([【「『])~~(?=\S)/g, "$1");

  // Strip a single unclosed mid-line backtick during live streaming (e.g. `Checking `markdown`)
  const remainingTicks = (s.match(/`/g) ?? []).length;
  if (remainingTicks % 2 === 1) {
    const lastTick = s.lastIndexOf("`");
    if (lastTick >= 0) s = s.slice(0, lastTick) + s.slice(lastTick + 1);
  }

  return s
    .replace(/\\([\\`*_{}[\]()#+\-.!~])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}
