// Markdown link, [[wikilink]], and verified workspace source CodeAnchor extraction & path resolution.
import { posix } from "node:path";
import type { DocCodeAnchor, DocLink } from "@ramulus/core";
import { parseFrontmatter } from "./frontmatter.ts";

const EXTERNAL_SCHEME_RE = /^(?:https?:|mailto:|tel:|data:|ramulus:)/i;
const CODE_EXT_RE =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|mts|cts|rs|go|py|java|kt|kts|swift|c|cc|cpp|h|hpp|cs|rb|php|sh|zsh|bash|sql|css|scss|less|html|htm|json|jsonc|yaml|yml|toml|xml|gradle|dockerfile|prisma|graphql|proto|vue|svelte|astro)$/i;
const DOC_EXT_RE = /\.(?:md|mdx|markdown)$/i;

export function parseLineFragment(fragment: string | null): { lineStart: number | null; lineEnd: number | null } {
  if (!fragment) return { lineStart: null, lineEnd: null };
  const m = /^L(\d+)(?:-L?(\d+))?$/i.exec(fragment.trim());
  if (!m?.[1]) return { lineStart: null, lineEnd: null };
  const start = Number.parseInt(m[1], 10);
  const end = m[2] ? Number.parseInt(m[2], 10) : start;
  if (!Number.isFinite(start) || start <= 0) return { lineStart: null, lineEnd: null };
  return { lineStart: start, lineEnd: Number.isFinite(end) && end >= start ? end : start };
}

export function resolveRelativeDocPath(fromRelPath: string, rawTarget: string): string | null {
  const cleaned = rawTarget.trim().replace(/\\/g, "/");
  if (!cleaned || cleaned.startsWith("#")) return null;
  if (cleaned.startsWith("/")) {
    const normalized = posix.normalize(cleaned.replace(/^\/+/, ""));
    return normalized.startsWith("..") ? null : normalized;
  }
  const baseDir = posix.dirname(fromRelPath.replace(/\\/g, "/"));
  const joined = baseDir === "." ? cleaned : posix.join(baseDir, cleaned);
  const normalized = posix.normalize(joined);
  if (normalized === ".." || normalized.startsWith("../")) return null;
  return normalized;
}

export function normalizeCodeAnchorPath(rawTarget: string): string | null {
  let cleaned = rawTarget.trim();
  if (cleaned.startsWith("code:")) cleaned = cleaned.slice("code:".length);
  cleaned = cleaned.replace(/^\/+/, "").replace(/^\.\//, "").replace(/\\/g, "/");
  if (!cleaned) return null;
  const normalized = posix.normalize(cleaned);
  if (normalized === "." || normalized === ".." || normalized.startsWith("../")) return null;
  return normalized;
}

export interface ExtractedLinks {
  links: DocLink[];
  codeAnchors: DocCodeAnchor[];
}

/**
 * Extracts standard Markdown links, [[wikilinks]], and workspace source CodeAnchors
 * while ignoring fenced code blocks and inline code spans.
 */
export function extractDocumentLinks(src: string, fromRelPath: string): ExtractedLinks {
  const fm = parseFrontmatter(src);
  const lines = src.split(/\r?\n/);
  const startIdx = Math.max(0, fm.bodyStartLine - 1);

  const links: DocLink[] = [];
  const codeAnchors: DocCodeAnchor[] = [];

  let inFence = false;
  let fenceCloseRe: RegExp | null = null;

  for (let i = startIdx; i < lines.length; i++) {
    const lineNum = i + 1;
    const raw = lines[i] ?? "";

    if (!inFence) {
      const open = /^\s*(`{3,}|~{3,})/.exec(raw);
      if (open?.[1]) {
        inFence = true;
        const fenceChar = open[1][0] ?? "`";
        const fenceLen = open[1].length;
        fenceCloseRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
        continue;
      }
    } else {
      if (fenceCloseRe?.test(raw)) {
        inFence = false;
        fenceCloseRe = null;
      }
      continue;
    }

    // Mask inline code spans so example links inside backticks are not treated as real references.
    const masked = raw.replace(/`[^`]*`/g, (m) => " ".repeat(m.length));

    // 1. Standard Markdown links: [label](href) (skipping images ![alt](src))
    const mdRe = /(?<!!)\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
    for (const m of masked.matchAll(mdRe)) {
      const label = (m[1] ?? "").trim();
      const href = (m[2] ?? "").trim();
      if (!href || href.startsWith("#")) continue;

      if (EXTERNAL_SCHEME_RE.test(href)) {
        links.push({
          raw: href,
          targetPath: null,
          fragment: null,
          label,
          kind: "external",
          line: lineNum,
          broken: false,
        });
        continue;
      }

      const hashIdx = href.indexOf("#");
      const rawPath = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
      const fragment = hashIdx >= 0 ? href.slice(hashIdx + 1) : null;
      const decodedPath = (() => {
        try {
          return decodeURIComponent(rawPath);
        } catch {
          return rawPath;
        }
      })();
      const lineRange = parseLineFragment(fragment);
      const isCodeScheme = decodedPath.startsWith("code:");
      const hasLineRange = lineRange.lineStart !== null;
      const isDoc = !isCodeScheme && !hasLineRange && DOC_EXT_RE.test(decodedPath);
      const isCode = isCodeScheme || hasLineRange || (!isDoc && CODE_EXT_RE.test(decodedPath));

      if (isCode) {
        // Support both workspace-root paths ("apps/host/src/x.ts") and relative paths ("../../apps/host/src/x.ts").
        const strippedLeadingDots = decodedPath.replace(/^(?:\.\.\/)+/, "");
        const targetPath = normalizeCodeAnchorPath(isCodeScheme ? decodedPath : strippedLeadingDots);
        if (targetPath) {
          links.push({
            raw: href,
            targetPath,
            fragment,
            label,
            kind: "code_anchor",
            line: lineNum,
            broken: false,
          });
          codeAnchors.push({
            raw: href,
            label,
            targetWorkspaceId: null,
            targetPath,
            lineStart: lineRange.lineStart,
            lineEnd: lineRange.lineEnd,
            sourceLine: lineNum,
            broken: false,
            reason: null,
          });
        }
        continue;
      }

      const resolved = resolveRelativeDocPath(fromRelPath, decodedPath);
      links.push({
        raw: href,
        targetPath: resolved,
        fragment,
        label,
        kind: "relative_doc",
        line: lineNum,
        broken: false,
      });
    }

    // 2. [[wikilink]] or [[target#heading|Alias]]
    const wikiRe = /\[\[([^\]|#]+?)(?:#([^\]|]+))?(?:\|([^\]]+))?\]\]/g;
    for (const m of masked.matchAll(wikiRe)) {
      const rawTarget = (m[1] ?? "").trim();
      const fragment = m[2]?.trim() || null;
      const label = (m[3] ?? rawTarget).trim();
      if (!rawTarget) continue;
      const withExt = DOC_EXT_RE.test(rawTarget) ? rawTarget : `${rawTarget}.md`;
      links.push({
        raw: m[0],
        targetPath: withExt.replace(/^\/+/, ""),
        fragment,
        label,
        kind: "wikilink",
        line: lineNum,
        broken: false,
      });
    }
  }

  return { links, codeAnchors };
}

/**
 * Resolves a set of extracted doc links against known relative paths in a source,
 * matching wikilinks by exact path or unique basename stem.
 */
export function resolveSourceDocLinks(links: readonly DocLink[], knownPaths: ReadonlySet<string>): DocLink[] {
  return createSourceDocLinkResolver(knownPaths)(links);
}

/** Build path and basename lookups once for all documents in this source. */
export function createSourceDocLinkResolver(knownPaths: ReadonlySet<string>) {
  const byStem = new Map<string, string[]>();
  const lowerMap = new Map<string, string>();
  for (const p of knownPaths) {
    lowerMap.set(p.toLowerCase(), p);
    const stem = posix.basename(p).replace(DOC_EXT_RE, "").toLowerCase();
    const list = byStem.get(stem) ?? [];
    list.push(p);
    byStem.set(stem, list);
  }

  return (links: readonly DocLink[]): DocLink[] =>
    links.map((link) => {
      if (link.kind === "external" || link.kind === "code_anchor") return link;
      if (!link.targetPath) return { ...link, broken: true };

      const direct = lowerMap.get(link.targetPath.toLowerCase());
      if (direct) return { ...link, targetPath: direct, broken: false };

      if (!DOC_EXT_RE.test(link.targetPath)) {
        const withMd = lowerMap.get(`${link.targetPath.toLowerCase()}.md`);
        if (withMd) return { ...link, targetPath: withMd, broken: false };
        const withIndex = lowerMap.get(`${link.targetPath.toLowerCase().replace(/\/+$/, "")}/index.md`);
        if (withIndex) return { ...link, targetPath: withIndex, broken: false };
        const withReadme = lowerMap.get(`${link.targetPath.toLowerCase().replace(/\/+$/, "")}/readme.md`);
        if (withReadme) return { ...link, targetPath: withReadme, broken: false };
      }

      if (link.kind === "wikilink") {
        const stem = posix.basename(link.targetPath).replace(DOC_EXT_RE, "").toLowerCase();
        const candidates = byStem.get(stem);
        const [candidate] = candidates ?? [];
        if (candidate && candidates?.length === 1) {
          return { ...link, targetPath: candidate, broken: false };
        }
      }

      return { ...link, broken: true };
    });
}
