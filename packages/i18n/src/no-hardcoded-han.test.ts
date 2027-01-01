// Static i18n governance gate: ensures production source files in @ramulus/workbench-ui,
// @ramulus/agents, @ramulus/engine, and @ramulus/client contain zero hardcoded Han characters
// (excluding comments, Settings search keywords and Computer speech recognition input).
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const HAN_RE = /[\u4e00-\u9fff]/;
const CJK_PUNCT_RE = /[、，；：]/;

/** Files that intentionally inspect CJK punctuation inside regexes or text/speech parsers (never UI prose). */
const ALLOWED_CJK_PUNCT_PARSER_FILES = new Set<string>([
  "packages/workbench-ui/src/markdown.tsx",
  "packages/workbench-ui/src/markdown-extensions.ts",
  "packages/workbench-ui/src/model/ramulus-entities.ts",
  "packages/workbench-ui/src/workbench/Thread.tsx",
  "packages/workbench-ui/src/workbench/export-chat.ts",
  "packages/workbench-ui/src/workbench/rich-copy.ts",
  "packages/workbench-ui/src/workbench/voice-player.ts",
  "packages/workbench-ui/src/workbench/rich/genui-kit.ts",
]);

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../../..");

function collectFiles(rootDir: string, exts: readonly string[], skipFixtures: boolean): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (skipFixtures && entry.name === "fixtures") continue;
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!exts.some((ext) => entry.name.endsWith(ext))) continue;
      if (/\.test\.[cm]?[jt]sx?$/i.test(entry.name)) continue;
      out.push(full);
    }
  };
  walk(rootDir);
  return out.sort();
}

const LIVE_SPEECH = "packages/workbench-ui/src/computer/live-speech.ts";

// These tokens describe recognized input, independent of the UI language.
// Match only at the current code position, never inside strings or comments.
const speechInputTokens = [
  /\/(?![*/])(?:\\.|[^/\\\n])+\/[gi]*u\b/y,
  /const opposite = \{ (?:[上下左右]: "[上下左右]",? ){4}\} as const/y,
  /phrase\.startsWith\("点击"\)/y,
];

/**
 * Strips `//` line comments and `/* ... *\/` block comments from TS/TSX source while
 * preserving line numbers and keeping string / template literals intact.
 */
function stripCommentsPreservingLines(src: string, file?: string): string {
  const out: string[] = [];
  let i = 0;
  const n = src.length;
  let state: "code" | "sq" | "dq" | "tpl" | "line" | "block" = "code";

  while (i < n) {
    const ch = src[i] ?? "";
    const next = src[i + 1] ?? "";

    if (state === "line") {
      if (ch === "\n") {
        out.push("\n");
        state = "code";
      } else {
        out.push(" ");
      }
      i += 1;
      continue;
    }

    if (state === "block") {
      if (ch === "*" && next === "/") {
        out.push("  ");
        i += 2;
        state = "code";
      } else {
        out.push(ch === "\n" ? "\n" : " ");
        i += 1;
      }
      continue;
    }

    if (state === "sq" || state === "dq" || state === "tpl") {
      out.push(ch);
      if (ch === "\\" && i + 1 < n) {
        out.push(next);
        i += 2;
        continue;
      }
      if ((state === "sq" && ch === "'") || (state === "dq" && ch === '"') || (state === "tpl" && ch === "`")) {
        state = "code";
      }
      i += 1;
      continue;
    }

    // state === "code"
    if (file === LIVE_SPEECH) {
      const token = speechInputTokens.find((pattern) => {
        pattern.lastIndex = i;
        return pattern.test(src);
      });
      if (token) {
        out.push(" ".repeat(token.lastIndex - i));
        i = token.lastIndex;
        continue;
      }
    }
    if (ch === "/" && next === "/") {
      out.push("  ");
      i += 2;
      state = "line";
      continue;
    }
    if (ch === "/" && next === "*") {
      out.push("  ");
      i += 2;
      state = "block";
      continue;
    }
    if (ch === "'") {
      state = "sq";
      out.push(ch);
      i += 1;
      continue;
    }
    if (ch === '"') {
      state = "dq";
      out.push(ch);
      i += 1;
      continue;
    }
    if (ch === "`") {
      state = "tpl";
      out.push(ch);
      i += 1;
      continue;
    }
    out.push(ch);
    i += 1;
  }

  return out.join("");
}

/** Masks bilingual search `keywords: [...]` array literals in `settings/registry.ts` while preserving line numbers. */
function maskRegistryKeywordArrays(src: string): string {
  return src.replace(/\bkeywords\s*:\s*\[[\s\S]*?\]/g, (match) => match.replace(/[^\n]/g, " "));
}

function scanForHardcodedHan(files: readonly string[], maskRegistryKeywords = false): string[] {
  const violations: string[] = [];
  for (const file of files) {
    const rel = relative(REPO_ROOT, file).replace(/\\/g, "/");
    const raw = readFileSync(file, "utf8");
    let cleaned = stripCommentsPreservingLines(raw, rel);
    if (maskRegistryKeywords && rel.endsWith("packages/workbench-ui/src/settings/registry.ts")) {
      cleaned = maskRegistryKeywordArrays(cleaned);
    }
    const lines = cleaned.split("\n");
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx] ?? "";
      if (HAN_RE.test(line)) {
        violations.push(`${rel}:${idx + 1}: ${line.trim()}`);
      }
    }
  }
  return violations;
}

function scanForLeakedCjkPunctuation(files: readonly string[]): string[] {
  const violations: string[] = [];
  for (const file of files) {
    const rel = relative(REPO_ROOT, file).replace(/\\/g, "/");
    if (ALLOWED_CJK_PUNCT_PARSER_FILES.has(rel)) continue;
    const raw = readFileSync(file, "utf8");
    let cleaned = stripCommentsPreservingLines(raw, rel);
    if (rel.endsWith("packages/workbench-ui/src/settings/registry.ts")) {
      cleaned = maskRegistryKeywordArrays(cleaned);
    }
    const lines = cleaned.split("\n");
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx] ?? "";
      if (CJK_PUNCT_RE.test(line)) {
        violations.push(`${rel}:${idx + 1}: ${line.trim()}`);
      }
    }
  }
  return violations;
}

describe("no hardcoded Han characters in production UI, agent, engine & client sources", () => {
  it("finds zero hardcoded Han characters in packages/workbench-ui/src/**/*.{ts,tsx}", () => {
    const dir = join(REPO_ROOT, "packages/workbench-ui/src");
    const files = collectFiles(dir, [".ts", ".tsx"], true);
    expect(files.length).toBeGreaterThan(0);
    const violations = scanForHardcodedHan(files, true);
    expect(violations).toEqual([]);
  });

  it("finds zero leaked CJK full-width list/clause punctuation in packages/workbench-ui/src/**/*.{ts,tsx}", () => {
    const dir = join(REPO_ROOT, "packages/workbench-ui/src");
    const files = collectFiles(dir, [".ts", ".tsx"], true);
    expect(files.length).toBeGreaterThan(0);
    const violations = scanForLeakedCjkPunctuation(files);
    expect(violations).toEqual([]);
  });

  it("recognizes speech grammar only in the input parser and still checks adjacent UI strings", () => {
    const pattern = "/不要|don['’]?t|[，、]/iu";
    const prose = 'const label = "暂停，继续";';
    const sample = [`const stop = ${pattern}; // 停止`, prose, `const help = "${pattern}";`].join("\n");
    const lines = stripCommentsPreservingLines(sample, LIVE_SPEECH).split("\n");
    expect(lines.map((line) => HAN_RE.test(line))).toEqual([false, true, true]);
    expect(lines.map((line) => CJK_PUNCT_RE.test(line))).toEqual([false, true, true]);
    expect(stripCommentsPreservingLines(sample, "other.ts")).toContain(pattern);
    const adjacent = stripCommentsPreservingLines(`const stop = ${pattern}; ${prose}`, LIVE_SPEECH);
    expect(adjacent).not.toContain(pattern);
    expect(adjacent).toContain(prose);
    expect(stripCommentsPreservingLines('phrase.startsWith("点击") && warn("请重试")', LIVE_SPEECH)).toMatch(
      /^ +&& warn\("请重试"\)$/,
    );
  });

  it("detects hardcoded Han in strings and JSX while ignoring comments", () => {
    const sample = [
      "// 中文注释应忽略",
      "/* 多行中文注释",
      "   也应忽略 */",
      'const url = "https://example.com/path"; // comment',
      'const bad = "硬编码文案";',
    ].join("\n");
    const cleaned = stripCommentsPreservingLines(sample);
    const matchingLines = cleaned
      .split("\n")
      .map((line, i) => ({ line, num: i + 1 }))
      .filter((x) => HAN_RE.test(x.line));
    expect(matchingLines.map((x) => x.num)).toEqual([5]);
  });

  it("finds zero hardcoded Han characters in packages/agents/src/**/*.ts", () => {
    const dir = join(REPO_ROOT, "packages/agents/src");
    const files = collectFiles(dir, [".ts"], false);
    expect(files.length).toBeGreaterThan(0);
    const violations = scanForHardcodedHan(files, false);
    expect(violations).toEqual([]);
  });

  it("finds zero hardcoded Han characters in packages/engine/src/**/*.ts", () => {
    const dir = join(REPO_ROOT, "packages/engine/src");
    const files = collectFiles(dir, [".ts"], false);
    expect(files.length).toBeGreaterThan(0);
    const violations = scanForHardcodedHan(files, false);
    expect(violations).toEqual([]);
  });

  it("finds zero hardcoded Han characters in packages/client/src/**/*.ts", () => {
    const dir = join(REPO_ROOT, "packages/client/src");
    const files = collectFiles(dir, [".ts"], false);
    expect(files.length).toBeGreaterThan(0);
    const violations = scanForHardcodedHan(files, false);
    expect(violations).toEqual([]);
  });
});
