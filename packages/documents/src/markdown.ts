// Single-source Markdown structure extraction: headings/TOC, interactive task list with
// stable keys and line toggling, Mermaid validation, CJK/Latin word counts and section chunking.
import { createHash } from "node:crypto";
import type { DocHeading, DocMermaidBlock, DocSection, DocTask } from "@ramulus/core";
import { parseFrontmatter, stringFromFrontmatter } from "./frontmatter.ts";

const SUPPORTED_MERMAID_TYPES = new Set([
  "flowchart",
  "graph",
  "sequencediagram",
  "statediagram",
  "statediagram-v2",
  "classdiagram",
  "erdiagram",
  "xychart-beta",
]);

export function slugifyHeading(text: string, seen: Map<string, number>): string {
  const base =
    text
      .toLowerCase()
      .replace(/<[^>]+>/g, "")
      .replace(/`([^`]+)`/g, "$1")
      .trim()
      .replace(/[^\p{L}\p{N}\s_-]+/gu, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-") || "section";
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count === 0 ? base : `${base}-${count}`;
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

export function validateMermaidCode(code: string): {
  diagramType: string | null;
  valid: boolean;
  error: string | null;
} {
  const lines = code
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("%%"));
  if (lines.length === 0) {
    return { diagramType: null, valid: false, error: "Empty mermaid block" };
  }
  const first = lines[0] ?? "";
  const token = first.split(/\s+/)[0]?.toLowerCase() ?? "";
  if (!SUPPORTED_MERMAID_TYPES.has(token)) {
    return {
      diagramType: token || null,
      valid: false,
      error: `Unsupported mermaid diagram type "${token}" (allowed: flowchart, graph, sequenceDiagram, stateDiagram-v2, classDiagram, erDiagram, xychart-beta)`,
    };
  }
  // Basic structural checks: avoid HTML tags inside labels and unbalanced double quotes on a line.
  for (const line of lines.slice(1)) {
    if (/<\/?(?:div|span|br|script|img|a)\b/i.test(line)) {
      return { diagramType: token, valid: false, error: "HTML tags are not permitted inside mermaid diagrams" };
    }
    const quoteCount = (line.match(/(?<!\\)"/g) ?? []).length;
    if (quoteCount % 2 !== 0) {
      return { diagramType: token, valid: false, error: `Unbalanced quotes in mermaid line: ${line.slice(0, 80)}` };
    }
  }
  return { diagramType: token, valid: true, error: null };
}

function stableTaskFingerprint(text: string): string {
  const normalized = text
    .replace(/\[#[A-Za-z0-9_-]+\]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
  return `t_${createHash("sha256").update(normalized).digest("hex").slice(0, 10)}`;
}

export interface ParsedStructure {
  title: string;
  headings: DocHeading[];
  tasks: DocTask[];
  mermaidBlocks: DocMermaidBlock[];
  sections: DocSection[];
  words: number;
  readingMinutes: number;
}

export function parseDocumentStructure(src: string, fallbackTitle = "Untitled"): ParsedStructure {
  const fm = parseFrontmatter(src);
  const allLines = src.split(/\r?\n/);
  const startIdx = Math.max(0, fm.bodyStartLine - 1);

  const headings: DocHeading[] = [];
  const tasks: DocTask[] = [];
  const mermaidBlocks: DocMermaidBlock[] = [];
  const seenSlugs = new Map<string, number>();
  const seenTaskKeys = new Map<string, number>();

  let inFence = false;
  let fenceCloseRe: RegExp | null = null;
  let fenceLang = "";
  let fenceStartLine = 0;
  let fenceLines: string[] = [];

  for (let i = startIdx; i < allLines.length; i++) {
    const lineNum = i + 1;
    const raw = allLines[i] ?? "";

    if (!inFence) {
      const openFence = /^\s*(`{3,}|~{3,})(.*)$/.exec(raw);
      if (openFence) {
        inFence = true;
        const marker = openFence[1] ?? "```";
        const fenceChar = marker[0] ?? "`";
        const fenceLen = marker.length;
        fenceCloseRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
        fenceLang = (openFence[2] ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
        fenceStartLine = lineNum;
        fenceLines = [];
        continue;
      }
    } else {
      if (fenceCloseRe?.test(raw)) {
        if (fenceLang === "mermaid") {
          const code = fenceLines.join("\n");
          const check = validateMermaidCode(code);
          mermaidBlocks.push({
            lineStart: fenceStartLine,
            lineEnd: lineNum,
            diagramType: check.diagramType,
            code,
            valid: check.valid,
            error: check.error,
          });
        }
        inFence = false;
        fenceCloseRe = null;
        fenceLang = "";
        fenceLines = [];
        continue;
      }
      fenceLines.push(raw);
      continue;
    }

    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(raw);
    if (headingMatch) {
      const level = (headingMatch[1] ?? "#").length;
      const text = (headingMatch[2] ?? "").trim();
      const id = slugifyHeading(text, seenSlugs);
      headings.push({ id, level, text, line: lineNum, endLine: allLines.length });
      continue;
    }

    const taskMatch = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.+)$/.exec(raw);
    if (taskMatch) {
      const indent = (taskMatch[1] ?? "").length;
      const checked = (taskMatch[2] ?? " ").toLowerCase() === "x";
      const text = (taskMatch[3] ?? "").trim();
      const explicitMatch = /\[#([A-Za-z0-9_-]+)\]/.exec(text);
      const explicitId = explicitMatch?.[1] ?? null;
      const baseKey = explicitId ?? stableTaskFingerprint(text);
      const dup = seenTaskKeys.get(baseKey) ?? 0;
      seenTaskKeys.set(baseKey, dup + 1);
      const key = dup === 0 ? baseKey : `${baseKey}-${dup + 1}`;
      tasks.push({ key, explicitId, text, checked, line: lineNum, indent });
    }
  }

  // Compute heading endLines in O(H) using a monotonic stack.
  const stack: DocHeading[] = [];
  for (const cur of headings) {
    let top = stack[stack.length - 1];
    while (top && top.level >= cur.level) {
      stack.pop();
      top.endLine = Math.max(top.line, cur.line - 1);
      top = stack[stack.length - 1];
    }
    stack.push(cur);
  }
  for (const prev of stack) {
    prev.endLine = Math.max(prev.line, allLines.length);
  }

  // Build semantic heading sections for FTS5 snippets and section-scoped Agent reads.
  const sections: DocSection[] = [];
  const first = headings[0];
  if (!first) {
    sections.push({
      id: "root",
      heading: stringFromFrontmatter(fm.data, "title") ?? fallbackTitle,
      level: 0,
      lineStart: fm.bodyStartLine,
      lineEnd: Math.max(fm.bodyStartLine, allLines.length),
      content: fm.body.trim(),
    });
  } else {
    if (first.line > fm.bodyStartLine) {
      const preamble = allLines
        .slice(startIdx, first.line - 1)
        .join("\n")
        .trim();
      if (preamble) {
        sections.push({
          id: "preamble",
          heading: stringFromFrontmatter(fm.data, "title") ?? fallbackTitle,
          level: 0,
          lineStart: fm.bodyStartLine,
          lineEnd: first.line - 1,
          content: preamble,
        });
      }
    }
    for (const [i, cur] of headings.entries()) {
      const nextHeading = headings[i + 1];
      const nextLine = nextHeading ? nextHeading.line - 1 : allLines.length;
      const sliceEnd = Math.max(cur.line, nextLine);
      sections.push({
        id: cur.id,
        heading: cur.text,
        level: cur.level,
        lineStart: cur.line,
        lineEnd: sliceEnd,
        content: allLines
          .slice(cur.line - 1, sliceEnd)
          .join("\n")
          .trim(),
      });
    }
  }

  const title =
    stringFromFrontmatter(fm.data, "title") ??
    headings.find((h) => h.level === 1)?.text ??
    headings[0]?.text ??
    fallbackTitle;
  const { words, readingMinutes } = countDocumentWords(fm.body);

  return { title, headings, tasks, mermaidBlocks, sections, words, readingMinutes };
}

/** Toggles a task checkbox by stable taskKey (or 1-based line number) without disturbing surrounding lines. */
export function toggleMarkdownTask(
  src: string,
  target: { taskKey?: string; line?: number },
  checked: boolean,
): { updated: boolean; content: string; task: DocTask | null } {
  const { tasks } = parseDocumentStructure(src);
  const task =
    (target.taskKey ? tasks.find((t) => t.key === target.taskKey || t.explicitId === target.taskKey) : undefined) ??
    (target.line ? tasks.find((t) => t.line === target.line) : undefined) ??
    null;
  if (!task) return { updated: false, content: src, task: null };

  const eol = src.includes("\r\n") ? "\r\n" : "\n";
  const lines = src.split(/\r?\n/);
  const idx = task.line - 1;
  const line = lines[idx];
  if (line === undefined) return { updated: false, content: src, task: null };

  const mark = checked ? "x" : " ";
  const replaced = line.replace(/^(\s*[-*+]\s+\[)[ xX](\])/, `$1${mark}$2`);
  if (replaced === line) return { updated: false, content: src, task };
  lines[idx] = replaced;
  return { updated: true, content: lines.join(eol), task: { ...task, checked } };
}

/** Extracts a specific heading section by slug/id (including nested subsections under that heading). */
export function extractSectionBySlug(src: string, sectionId: string): DocSection | null {
  const { headings, sections } = parseDocumentStructure(src);
  const needle = sectionId.trim().toLowerCase();
  const heading = headings.find((h) => h.id.toLowerCase() === needle || h.text.toLowerCase() === needle);
  if (heading) {
    const lines = src.split(/\r?\n/);
    return {
      id: heading.id,
      heading: heading.text,
      level: heading.level,
      lineStart: heading.line,
      lineEnd: heading.endLine,
      content: lines
        .slice(heading.line - 1, heading.endLine)
        .join("\n")
        .trim(),
    };
  }
  return sections.find((s) => s.id.toLowerCase() === needle) ?? null;
}
