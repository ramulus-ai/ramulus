// Pure Spec discovery: detects both plain generic Markdown documents and structured
// changes/specs/archive layouts (including openspec/ compatibility) with zero FS coupling.
import type { SpecChangeFile, SpecMode } from "@ramulus/core";
import { parseDocumentStructure, parseFrontmatter, stringFromFrontmatter } from "@ramulus/documents";

export interface SpecFileInput {
  relPath: string;
  content: string;
  sizeBytes: number;
  digest: string;
}

export interface DiscoveredSpecEntry {
  slug: string;
  mode: SpecMode;
  segment: "changes" | "specs" | "archive";
  title: string;
  relPath: string;
  primaryFile: string;
  files: SpecChangeFile[];
  frontmatterStatus: string | null;
  taskTotal: number;
  taskDone: number;
}

export interface SpecDiscoveryResult {
  layoutHint: "structured" | "openspec" | "generic";
  entries: DiscoveredSpecEntry[];
}

export function slugifySpecName(input: string): string {
  const ascii = input
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, "")
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
  return (ascii || "change").slice(0, 72);
}

export function classifySpecFileRole(relPath: string): SpecChangeFile["role"] {
  const lower = relPath.toLowerCase();
  const base = lower.split("/").pop() ?? lower;
  if (base === "proposal.md") return "proposal";
  if (base === "design.md") return "design";
  if (base === "tasks.md") return "tasks";
  if (lower.includes("/specs/") && base.endsWith(".md")) return "delta";
  if (base === "spec.md" || base === "readme.md") return "spec";
  return "other";
}

function pickPrimaryFile(files: readonly SpecChangeFile[]): string {
  const priority: Array<SpecChangeFile["role"]> = ["proposal", "spec", "design", "delta", "tasks", "other"];
  for (const role of priority) {
    const found = files.find((f) => f.role === role);
    if (found) return found.relPath;
  }
  return files[0]?.relPath ?? "spec.md";
}

function summarizeGroup(
  slug: string,
  segment: "changes" | "specs" | "archive",
  relPath: string,
  items: readonly SpecFileInput[],
  forcedMode?: SpecMode,
): DiscoveredSpecEntry {
  let taskTotal = 0;
  let taskDone = 0;
  let fmStatus: string | null = null;
  const specFiles: SpecChangeFile[] = [];
  const titles = new Map<string, string>();

  for (const item of items) {
    const fm = parseFrontmatter(item.content);
    const structure = parseDocumentStructure(item.content, slug);
    const role = classifySpecFileRole(item.relPath);
    if (!fmStatus) fmStatus = stringFromFrontmatter(fm.data, "status");
    taskTotal += structure.tasks.length;
    taskDone += structure.tasks.filter((t) => t.checked).length;
    titles.set(item.relPath, structure.title);
    specFiles.push({
      relPath: item.relPath,
      role,
      title: structure.title,
      sizeBytes: item.sizeBytes,
      digest: item.digest,
      openComments: 0,
    });
  }

  specFiles.sort((a, b) => a.relPath.localeCompare(b.relPath));
  const primaryFile = pickPrimaryFile(specFiles);
  const title = titles.get(primaryFile) ?? slug;
  const hasStructuredRoles =
    specFiles.some((f) => f.role === "proposal" || f.role === "design" || f.role === "delta" || f.role === "tasks") ||
    specFiles.length > 1;
  const mode: SpecMode = forcedMode ?? (hasStructuredRoles ? "structured" : "quick");

  return {
    slug,
    mode,
    segment,
    title,
    relPath,
    primaryFile,
    files: specFiles,
    frontmatterStatus: fmStatus,
    taskTotal,
    taskDone,
  };
}

/**
 * Discovers all Spec changes, main specs, archive entries, and plain generic Markdown docs
 * inside a mounted source directory without imposing mandatory folder structures.
 */
export function discoverSpecEntries(files: readonly SpecFileInput[]): SpecDiscoveryResult {
  const mdFiles = files
    .filter((f) => /\.md$/i.test(f.relPath))
    .map((f) => ({ ...f, norm: f.relPath.replace(/\\/g, "/").replace(/^\/+/, "") }));

  // Detect optional openspec/ or ramulus/spec/ prefix inside the mounted root.
  const hasOpenspecPrefix = mdFiles.some((f) => /^openspec\/(?:changes|specs|archive)\//i.test(f.norm));
  const hasTopStructured = mdFiles.some((f) => /^(?:changes|specs|archive)\//i.test(f.norm));
  const prefix = !hasTopStructured && hasOpenspecPrefix ? "openspec/" : "";
  const layoutHint: SpecDiscoveryResult["layoutHint"] = hasTopStructured
    ? "structured"
    : hasOpenspecPrefix
      ? "openspec"
      : "generic";

  const changeGroups = new Map<string, SpecFileInput[]>();
  const archiveGroups = new Map<string, SpecFileInput[]>();
  const specGroups = new Map<string, SpecFileInput[]>();
  const genericEntries: DiscoveredSpecEntry[] = [];

  for (const file of mdFiles) {
    const trimmed = prefix && file.norm.startsWith(prefix) ? file.norm.slice(prefix.length) : file.norm;
    const parts = trimmed.split("/");
    const [part0, part1, part2] = parts;

    // 1. changes/archive/<slug>/... or archive/<slug>/...
    if (part0 === "changes" && part1 === "archive" && part2 !== undefined) {
      const slug = part2.replace(/\.md$/i, "");
      const key = `${prefix}changes/archive/${slug}`;
      const list = archiveGroups.get(key) ?? [];
      list.push(file);
      archiveGroups.set(key, list);
      continue;
    }
    if (part0 === "archive" && part1 !== undefined) {
      const slug = part1.replace(/\.md$/i, "");
      const key = `${prefix}archive/${slug}`;
      const list = archiveGroups.get(key) ?? [];
      list.push(file);
      archiveGroups.set(key, list);
      continue;
    }

    // 2. changes/<slug>/... or changes/<slug>.md
    if (part0 === "changes" && part1 !== undefined) {
      const slug = part1.replace(/\.md$/i, "");
      const key = parts.length === 2 ? `${prefix}changes/${part1}` : `${prefix}changes/${slug}`;
      const list = changeGroups.get(key) ?? [];
      list.push(file);
      changeGroups.set(key, list);
      continue;
    }

    // 3. specs/<domain>/spec.md or specs/<name>.md
    if (part0 === "specs" && part1 !== undefined) {
      const domain = parts.length === 2 ? part1.replace(/\.md$/i, "") : parts.slice(1, -1).join("/");
      const key = `${prefix}specs/${domain}`;
      const list = specGroups.get(key) ?? [];
      list.push(file);
      specGroups.set(key, list);
      continue;
    }

    // 4. Generic standalone Markdown document (RFC, ADR, design doc, note)
    const slug = slugifySpecName(trimmed.replace(/\.md$/i, "").replace(/\//g, "-"));
    genericEntries.push(summarizeGroup(slug, "changes", file.norm, [file], "generic"));
  }

  const entries: DiscoveredSpecEntry[] = [];
  for (const [relPath, group] of changeGroups) {
    const slug = relPath.split("/").pop()?.replace(/\.md$/i, "") ?? "change";
    entries.push(summarizeGroup(slug, "changes", relPath, group));
  }
  for (const [relPath, group] of specGroups) {
    const domain = relPath.replace(new RegExp(`^${prefix}specs/`), "");
    entries.push(summarizeGroup(domain, "specs", relPath, group, "structured"));
  }
  for (const [relPath, group] of archiveGroups) {
    const slug = relPath.split("/").pop()?.replace(/\.md$/i, "") ?? "archived";
    entries.push(summarizeGroup(slug, "archive", relPath, group));
  }
  entries.push(...genericEntries);

  entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { layoutHint, entries };
}
