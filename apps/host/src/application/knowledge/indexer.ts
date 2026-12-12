// Path-fenced file IO, optimistic concurrency (`expectedDigest`), rebuildable SQLite FTS5
// trigram document indexing, code-anchor verification, and debounced file watching.
import { createHash } from "node:crypto";
import {
  existsSync,
  type FSWatcher,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  watch,
  writeFileSync,
} from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type DocCodeAnchor,
  type DocEntrySummary,
  type DocSearchHit,
  type KnowledgeDomain,
  type KnowledgeScope,
  type KnowledgeSource,
  normalizeRelativePath,
} from "@ramulus/core";
import {
  createSourceDocLinkResolver,
  extractDocumentLinks,
  parseDocumentStructure,
  parseFrontmatter,
} from "@ramulus/documents";
import { safeParseStoredRow, safeParseStoredRows } from "../../runtime/safe-json.ts";
import type { Db } from "../../storage/db.ts";
import { CommandError } from "../command-error.ts";

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".turbo", ".next", ".cache", "out"]);
const MAX_INDEX_FILES = 1500;
const MAX_DOC_BYTES = 2 * 1024 * 1024;
const MAX_ANCHOR_BYTES = 4 * 1024 * 1024;

export function computeSha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function isInsideRoot(rootReal: string, targetReal: string): boolean {
  const rel = relative(rootReal, targetReal);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/**
 * Strictly validates a relative path inside a Knowledge root directory:
 * rejects `.git`, path traversal, and symlink escapes outside the root.
 */
export function safeKnowledgePath(rootDir: string, relInput: string): { abs: string; rel: string } {
  const rel = normalizeRelativePath(relInput);
  if (!rel) throw new CommandError("invalid_path", "Provide a valid relative path");
  if (rel === ".git" || rel.startsWith(".git/") || rel.includes("/.git/")) {
    throw new CommandError("forbidden", "Access to .git directory is forbidden");
  }
  mkdirSync(rootDir, { recursive: true });
  const rootReal = realpathSync(rootDir);
  const abs = resolve(rootReal, rel);
  if (!isInsideRoot(rootReal, abs)) {
    throw new CommandError("invalid_path", "Path escapes document root directory");
  }
  // Walk existing ancestors to ensure no symlink escapes outside rootReal.
  const segments = rel.split("/");
  let cur = rootReal;
  for (const segment of segments) {
    cur = join(cur, segment);
    if (!existsSync(cur)) break;
    const lst = lstatSync(cur);
    if (lst.isSymbolicLink()) {
      const targetReal = realpathSync(cur);
      if (!isInsideRoot(rootReal, targetReal)) {
        throw new CommandError("forbidden", "Symlinks escaping the root directory are rejected");
      }
    }
  }
  return { abs, rel };
}

export function readFencedFile(rootDir: string, relInput: string): { rel: string; content: string; digest: string } {
  const { abs, rel } = safeKnowledgePath(rootDir, relInput);
  if (!existsSync(abs)) {
    throw new CommandError("not_found", `File not found: ${rel}`);
  }
  const st = statSync(abs);
  if (!st.isFile() || st.size > MAX_DOC_BYTES) {
    throw new CommandError("invalid_path", `Unable to read document file: ${rel}`);
  }
  const content = readFileSync(abs, "utf8");
  return { rel, content, digest: computeSha256(content) };
}

export function writeFencedFile(
  rootDir: string,
  relInput: string,
  content: string,
  expectedDigest?: string,
): { rel: string; digest: string; previousContent: string | null } {
  const { abs, rel } = safeKnowledgePath(rootDir, relInput);
  let previousContent: string | null = null;
  if (existsSync(abs)) {
    previousContent = readFileSync(abs, "utf8");
    const currentDigest = computeSha256(previousContent);
    if (expectedDigest && expectedDigest !== currentDigest) {
      throw new CommandError("conflict", `File ${rel} was modified externally; refresh and compare before saving`, {
        currentDigest,
        relPath: rel,
      });
    }
  } else if (expectedDigest) {
    throw new CommandError("conflict", `File ${rel} no longer exists and cannot be saved with expected digest`, {
      relPath: rel,
    });
  }

  mkdirSync(dirname(abs), { recursive: true });
  // Re-verify parent realpath after mkdir.
  const rootReal = realpathSync(rootDir);
  if (!isInsideRoot(rootReal, realpathSync(dirname(abs)))) {
    throw new CommandError("forbidden", "Target directory escapes document root fence");
  }
  writeFileSync(abs, content, "utf8");
  return { rel, digest: computeSha256(content), previousContent };
}

export function listMarkdownFiles(rootDir: string): string[] {
  if (!existsSync(rootDir)) return [];
  const rootReal = realpathSync(rootDir);
  const results: string[] = [];

  const walk = (dir: string, prefix: string) => {
    let entries: string[];
    try {
      entries = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of entries) {
      if (results.length >= MAX_INDEX_FILES) return;
      if (SKIP_DIRS.has(name) || name.startsWith(".")) continue;
      const full = join(dir, name);
      let lst: ReturnType<typeof lstatSync>;
      try {
        lst = lstatSync(full);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        try {
          if (!isInsideRoot(rootReal, realpathSync(full))) continue;
        } catch {
          continue;
        }
      }
      const rel = prefix ? `${prefix}/${name}` : name;
      if (lst.isDirectory()) {
        walk(full, rel);
      } else if (lst.isFile() && /\.md$/i.test(name) && lst.size <= MAX_DOC_BYTES) {
        results.push(rel);
      }
    }
  };

  walk(rootReal, "");
  return results;
}

function anchorProblem(lines: number | null, start: number | null, end: number | null) {
  if (lines === null) return "File not found";
  return (start ?? 0) > lines || (end ?? 0) > lines ? `Exceeds file length (${lines} lines)` : null;
}

function countLines(bytes: Buffer): number {
  if (bytes.length === 0) return 0;
  let count = 1;
  for (let i = bytes.indexOf(10); i !== -1; i = bytes.indexOf(10, i + 1)) count++;
  return count;
}

export function createWorkspaceFileLineInspector(
  workspaceRoot: string | null,
  cache = new Map<string, number | null>(),
) {
  const rootReal = workspaceRoot && existsSync(workspaceRoot) ? realpathSync(workspaceRoot) : null;
  return {
    lineCount(targetPath: string): number | null {
      if (!rootReal) return null;
      const cached = cache.get(targetPath);
      if (cached !== undefined) return cached;
      const norm = normalizeRelativePath(targetPath);
      if (!norm || norm.startsWith(".git")) {
        cache.set(targetPath, null);
        return null;
      }
      const abs = resolve(rootReal, norm);
      if (!isInsideRoot(rootReal, abs) || !existsSync(abs)) {
        cache.set(targetPath, null);
        return null;
      }
      try {
        const st = statSync(abs);
        if (!isInsideRoot(rootReal, realpathSync(abs)) || !st.isFile() || st.size > MAX_ANCHOR_BYTES) {
          cache.set(targetPath, null);
          return null;
        }
        const count = countLines(readFileSync(abs));
        cache.set(targetPath, count);
        return count;
      } catch {
        cache.set(targetPath, null);
        return null;
      }
    },
  };
}

export class KnowledgeIndexer {
  private readonly db: Db;
  private revision = 0;
  get indexRevision(): number {
    return this.revision;
  }
  private readonly watchers = new Map<
    string,
    { watcher: FSWatcher; timer: ReturnType<typeof setTimeout> | null; running: boolean; rerun: boolean }
  >();
  private readonly onReindexed: ((sourceId: string, docCount: number) => void) | undefined;

  constructor(db: Db, opts?: { onReindexed?: (sourceId: string, docCount: number) => void }) {
    this.db = db;
    this.onReindexed = opts?.onReindexed;
  }

  /** Deletes a single `doc_fts` row in O(1) via `doc_fts_map`, falling back only if unmapped. */
  private deleteDocFtsRow(entryId: string): void {
    const mapped = this.db
      .stmt<[string], { fts_rowid: number }>("SELECT fts_rowid FROM doc_fts_map WHERE entry_id = ?")
      .get(entryId);
    if (mapped) {
      this.db.stmt<[number]>("DELETE FROM doc_fts WHERE rowid = ?").run(mapped.fts_rowid);
      this.db.stmt<[string]>("DELETE FROM doc_fts_map WHERE entry_id = ?").run(entryId);
    } else {
      this.db.stmt<[string]>("DELETE FROM doc_fts WHERE entry_id = ?").run(entryId);
    }
  }

  private upsertDocFtsRow(
    entryId: string,
    sourceId: string,
    domain: KnowledgeDomain,
    relPath: string,
    title: string,
    headings: string,
    body: string,
  ): void {
    this.deleteDocFtsRow(entryId);
    const info = this.db
      .stmt<[string, string, string, string, string, string, string]>(
        "INSERT INTO doc_fts (entry_id, source_id, domain, rel_path, title, headings, body) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(entryId, sourceId, domain, relPath, title, headings, body);
    this.db
      .stmt<[string, string, number]>(
        "INSERT OR REPLACE INTO doc_fts_map (entry_id, source_id, fts_rowid) VALUES (?, ?, ?)",
      )
      .run(entryId, sourceId, Number(info.lastInsertRowid));
  }

  /**
   * Incrementally (or fully) indexes all Markdown files under a KnowledgeSource into SQLite + FTS5.
   * Unchanged files (matching `mtime_ms` + `size_bytes`, or `content_sha256`) skip re-reading/re-parsing
   * when `force` is false. File IO runs outside the SQLite write transaction.
   */
  reindexSource(
    source: KnowledgeSource,
    opts?: {
      workspaceRoot?: string | null;
      workspaceId?: string | null;
      force?: boolean;
      now?: number;
    },
  ): { docCount: number; indexedCount: number } {
    const now = opts?.now ?? Date.now();
    const files = listMarkdownFiles(source.rootPath);
    const knownPaths = new Set(files);
    const resolveLinks = createSourceDocLinkResolver(knownPaths);
    const inspector = createWorkspaceFileLineInspector(opts?.workspaceRoot ?? null);

    const existingRows = this.db
      .stmt<[string], { id: string; rel_path: string; content_sha256: string; mtime_ms: number; size_bytes: number }>(
        "SELECT id, rel_path, content_sha256, mtime_ms, size_bytes FROM doc_entries WHERE source_id = ?",
      )
      .all(source.id);
    const existingByPath = new Map(existingRows.map((r) => [r.rel_path, r]));

    const pathsChanged = files.length !== existingRows.length || files.some((path) => !existingByPath.has(path));
    const relink = pathsChanged
      ? new Set(
          this.db
            .stmt<[string], { from_path: string }>(
              "SELECT DISTINCT from_path FROM doc_links WHERE source_id = ? AND kind IN ('relative_doc', 'wikilink')",
            )
            .all(source.id)
            .map((row) => row.from_path),
        )
      : new Set<string>();

    // Perform filesystem stat/read/parse work OUTSIDE the SQLite write transaction.
    type PreparedDoc = {
      relPath: string;
      resolvedLinks: ReturnType<ReturnType<typeof createSourceDocLinkResolver>>;
      full?: {
        summary: DocEntrySummary;
        headingsText: string;
        body: string;
        verifiedAnchors: DocCodeAnchor[];
      };
    };
    const prepared: PreparedDoc[] = [];
    const realSourceRoot = existsSync(source.rootPath) ? realpathSync(source.rootPath) : null;
    if (realSourceRoot) {
      for (const relPath of files) {
        const abs = join(source.rootPath, relPath);
        const existing = existingByPath.get(relPath);
        let st: ReturnType<typeof statSync>;
        try {
          if (!isInsideRoot(realSourceRoot, realpathSync(abs))) continue;
          st = statSync(abs);
          if (!st.isFile() || st.size > MAX_DOC_BYTES) continue;
        } catch {
          continue;
        }
        // Fast stat skip: avoid reading file content when mtime + size are unchanged and no relink is needed.
        if (
          !opts?.force &&
          !relink.has(relPath) &&
          existing &&
          existing.mtime_ms === st.mtimeMs &&
          existing.size_bytes === st.size
        ) {
          continue;
        }
        let content: string;
        try {
          content = readFileSync(abs, "utf8");
        } catch {
          continue;
        }
        const sha = computeSha256(content);
        if (!opts?.force && !relink.has(relPath) && existing && existing.content_sha256 === sha) {
          continue;
        }

        const { links, codeAnchors } = extractDocumentLinks(content, relPath);
        const resolvedLinks = resolveLinks(links);
        if (!opts?.force && existing?.content_sha256 === sha) {
          prepared.push({ relPath, resolvedLinks });
          continue;
        }
        const entryId = existing?.id ?? `${source.id}:${relPath}`;
        const fm = parseFrontmatter(content);
        const structure = parseDocumentStructure(content, relPath.split("/").pop()?.replace(/\.md$/i, "") ?? relPath);
        const verifiedAnchors: DocCodeAnchor[] = codeAnchors.map((a) => {
          if (!opts?.workspaceRoot) {
            return { ...a, targetWorkspaceId: opts?.workspaceId ?? source.workspaceId };
          }
          const reason = anchorProblem(inspector.lineCount(a.targetPath), a.lineStart, a.lineEnd);
          return { ...a, targetWorkspaceId: opts.workspaceId ?? source.workspaceId, broken: reason !== null, reason };
        });
        const summary: DocEntrySummary = {
          id: entryId,
          sourceId: source.id,
          relPath,
          title: structure.title,
          contentSha256: sha,
          sizeBytes: st.size,
          mtimeMs: st.mtimeMs,
          wordCount: structure.words,
          readingMinutes: structure.readingMinutes,
          headings: structure.headings,
          tasks: structure.tasks,
          indexedAt: now,
        };
        prepared.push({
          relPath,
          resolvedLinks,
          full: {
            summary,
            headingsText: structure.headings.map((h) => h.text).join(" "),
            body: fm.body,
            verifiedAnchors,
          },
        });
      }
    }

    const removedRows = existingRows.filter((row) => !knownPaths.has(row.rel_path));
    let indexedCount = 0;
    if (removedRows.length > 0 || prepared.length > 0) {
      this.commitReindexBatch(source, removedRows, prepared, () => {
        indexedCount++;
      });
    }
    if (indexedCount || pathsChanged) this.revision++;
    return { docCount: files.length, indexedCount };
  }

  /**
   * Non-blocking variant of `reindexSource` used by `fs.watch` callbacks so directory scans and
   * file reads yield to the event loop instead of stalling Host HTTP liveness probes.
   */
  async reindexSourceAsync(
    source: KnowledgeSource,
    opts?: {
      workspaceRoot?: string | null;
      workspaceId?: string | null;
      force?: boolean;
      now?: number;
    },
  ): Promise<{ docCount: number; indexedCount: number }> {
    const now = opts?.now ?? Date.now();
    if (!existsSync(source.rootPath)) {
      return this.reindexSource(source, opts);
    }
    let realSourceRoot: string;
    try {
      realSourceRoot = await realpath(source.rootPath);
    } catch {
      return { docCount: 0, indexedCount: 0 };
    }

    // Async markdown walk with periodic event-loop yields.
    const files: string[] = [];
    let walkOps = 0;
    const walk = async (dir: string, prefix: string): Promise<void> => {
      let entries: string[];
      try {
        entries = (await readdir(dir)).sort();
      } catch {
        return;
      }
      for (const name of entries) {
        if (files.length >= MAX_INDEX_FILES) return;
        if (SKIP_DIRS.has(name) || name.startsWith(".")) continue;
        if (++walkOps % 32 === 0) await new Promise<void>((r) => setImmediate(r));
        const full = join(dir, name);
        let lst: Awaited<ReturnType<typeof lstat>>;
        try {
          lst = await lstat(full);
        } catch {
          continue;
        }
        if (lst.isSymbolicLink()) {
          try {
            if (!isInsideRoot(realSourceRoot, await realpath(full))) continue;
          } catch {
            continue;
          }
        }
        const rel = prefix ? `${prefix}/${name}` : name;
        if (lst.isDirectory()) {
          await walk(full, rel);
        } else if (lst.isFile() && /\.md$/i.test(name) && lst.size <= MAX_DOC_BYTES) {
          files.push(rel);
        }
      }
    };
    await walk(realSourceRoot, "");

    const knownPaths = new Set(files);
    const resolveLinks = createSourceDocLinkResolver(knownPaths);
    const existingRows = this.db
      .stmt<[string], { id: string; rel_path: string; content_sha256: string; mtime_ms: number; size_bytes: number }>(
        "SELECT id, rel_path, content_sha256, mtime_ms, size_bytes FROM doc_entries WHERE source_id = ?",
      )
      .all(source.id);
    const existingByPath = new Map(existingRows.map((r) => [r.rel_path, r]));
    const pathsChanged = files.length !== existingRows.length || files.some((path) => !existingByPath.has(path));
    const relink = pathsChanged
      ? new Set(
          this.db
            .stmt<[string], { from_path: string }>(
              "SELECT DISTINCT from_path FROM doc_links WHERE source_id = ? AND kind IN ('relative_doc', 'wikilink')",
            )
            .all(source.id)
            .map((row) => row.from_path),
        )
      : new Set<string>();

    const lineCache = new Map<string, number | null>();
    const wsRootReal =
      opts?.workspaceRoot && existsSync(opts.workspaceRoot)
        ? await realpath(opts.workspaceRoot).catch(() => null)
        : null;
    const countWorkspaceLinesAsync = async (targetPath: string): Promise<number | null> => {
      if (!wsRootReal) return null;
      const cached = lineCache.get(targetPath);
      if (cached !== undefined) return cached;
      const norm = normalizeRelativePath(targetPath);
      if (!norm || norm.startsWith(".git")) {
        lineCache.set(targetPath, null);
        return null;
      }
      const abs = resolve(wsRootReal, norm);
      if (!isInsideRoot(wsRootReal, abs)) {
        lineCache.set(targetPath, null);
        return null;
      }
      try {
        const st = await stat(abs);
        if (!isInsideRoot(wsRootReal, await realpath(abs)) || !st.isFile() || st.size > MAX_ANCHOR_BYTES) {
          lineCache.set(targetPath, null);
          return null;
        }
        const count = countLines(await readFile(abs));
        lineCache.set(targetPath, count);
        return count;
      } catch {
        lineCache.set(targetPath, null);
        return null;
      }
    };

    type PreparedDoc = {
      relPath: string;
      resolvedLinks: ReturnType<ReturnType<typeof createSourceDocLinkResolver>>;
      full?: {
        summary: DocEntrySummary;
        headingsText: string;
        body: string;
        verifiedAnchors: DocCodeAnchor[];
      };
    };
    const prepared: PreparedDoc[] = [];
    let fileOps = 0;
    for (const relPath of files) {
      if (++fileOps % 16 === 0) await new Promise<void>((r) => setImmediate(r));
      const abs = join(source.rootPath, relPath);
      const existing = existingByPath.get(relPath);
      let st: Awaited<ReturnType<typeof stat>>;
      try {
        if (!isInsideRoot(realSourceRoot, await realpath(abs))) continue;
        st = await stat(abs);
        if (!st.isFile() || st.size > MAX_DOC_BYTES) continue;
      } catch {
        continue;
      }
      if (
        !opts?.force &&
        !relink.has(relPath) &&
        existing &&
        existing.mtime_ms === st.mtimeMs &&
        existing.size_bytes === st.size
      ) {
        continue;
      }
      let content: string;
      try {
        content = await readFile(abs, "utf8");
      } catch {
        continue;
      }
      const sha = computeSha256(content);
      if (!opts?.force && !relink.has(relPath) && existing && existing.content_sha256 === sha) {
        continue;
      }
      const { links, codeAnchors } = extractDocumentLinks(content, relPath);
      const resolvedLinks = resolveLinks(links);
      if (!opts?.force && existing?.content_sha256 === sha) {
        prepared.push({ relPath, resolvedLinks });
        continue;
      }
      const entryId = existing?.id ?? `${source.id}:${relPath}`;
      const fm = parseFrontmatter(content);
      const structure = parseDocumentStructure(content, relPath.split("/").pop()?.replace(/\.md$/i, "") ?? relPath);
      const verifiedAnchors: DocCodeAnchor[] = [];
      for (const a of codeAnchors) {
        if (!opts?.workspaceRoot) {
          verifiedAnchors.push({ ...a, targetWorkspaceId: opts?.workspaceId ?? source.workspaceId });
        } else {
          const reason = anchorProblem(await countWorkspaceLinesAsync(a.targetPath), a.lineStart, a.lineEnd);
          verifiedAnchors.push({
            ...a,
            targetWorkspaceId: opts.workspaceId ?? source.workspaceId,
            broken: reason !== null,
            reason,
          });
        }
      }
      prepared.push({
        relPath,
        resolvedLinks,
        full: {
          summary: {
            id: entryId,
            sourceId: source.id,
            relPath,
            title: structure.title,
            contentSha256: sha,
            sizeBytes: st.size,
            mtimeMs: st.mtimeMs,
            wordCount: structure.words,
            readingMinutes: structure.readingMinutes,
            headings: structure.headings,
            tasks: structure.tasks,
            indexedAt: now,
          },
          headingsText: structure.headings.map((h) => h.text).join(" "),
          body: fm.body,
          verifiedAnchors,
        },
      });
    }

    const removedRows = existingRows.filter((row) => !knownPaths.has(row.rel_path));
    let indexedCount = 0;
    if (removedRows.length > 0 || prepared.length > 0) {
      this.commitReindexBatch(source, removedRows, prepared, () => {
        indexedCount++;
      });
    }
    if (indexedCount || pathsChanged) this.revision++;
    return { docCount: files.length, indexedCount };
  }

  private commitReindexBatch(
    source: KnowledgeSource,
    removedRows: ReadonlyArray<{ id: string; rel_path: string }>,
    prepared: ReadonlyArray<{
      relPath: string;
      resolvedLinks: ReturnType<ReturnType<typeof createSourceDocLinkResolver>>;
      full?: {
        summary: DocEntrySummary;
        headingsText: string;
        body: string;
        verifiedAnchors: DocCodeAnchor[];
      };
    }>,
    onIndexed: () => void,
  ): void {
    const tx = this.db.transaction(() => {
      for (const row of removedRows) {
        this.db.stmt<[string]>("DELETE FROM doc_entries WHERE id = ?").run(row.id);
        this.deleteDocFtsRow(row.id);
        this.db
          .stmt<[string, string]>("DELETE FROM doc_links WHERE source_id = ? AND from_path = ?")
          .run(source.id, row.rel_path);
        this.db
          .stmt<[string, string]>("DELETE FROM doc_code_anchors WHERE source_id = ? AND from_path = ?")
          .run(source.id, row.rel_path);
      }

      for (const item of prepared) {
        this.db
          .stmt<[string, string]>("DELETE FROM doc_links WHERE source_id = ? AND from_path = ?")
          .run(source.id, item.relPath);
        for (const link of item.resolvedLinks) {
          this.db
            .stmt<[string, string, string, string | null, string, number, string, number]>(
              "INSERT INTO doc_links (source_id, from_path, to_raw, to_resolved_path, kind, line, label, broken) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .run(
              source.id,
              item.relPath,
              link.raw,
              link.targetPath,
              link.kind,
              link.line,
              link.label,
              link.broken ? 1 : 0,
            );
        }
        if (!item.full) continue;
        const { summary, headingsText, body, verifiedAnchors } = item.full;
        this.db
          .stmt<[string, string, string, string, string, number, number, number, number, string]>(
            `INSERT INTO doc_entries
              (id, source_id, rel_path, title, content_sha256, size_bytes, mtime_ms, word_count, indexed_at, data)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET
              title = excluded.title, content_sha256 = excluded.content_sha256, size_bytes = excluded.size_bytes,
              mtime_ms = excluded.mtime_ms, word_count = excluded.word_count,
              indexed_at = excluded.indexed_at, data = excluded.data`,
          )
          .run(
            summary.id,
            summary.sourceId,
            summary.relPath,
            summary.title,
            summary.contentSha256,
            summary.sizeBytes,
            summary.mtimeMs,
            summary.wordCount,
            summary.indexedAt,
            JSON.stringify(summary),
          );

        this.upsertDocFtsRow(summary.id, source.id, source.domain, item.relPath, summary.title, headingsText, body);

        this.db
          .stmt<[string, string]>("DELETE FROM doc_code_anchors WHERE source_id = ? AND from_path = ?")
          .run(source.id, item.relPath);
        for (const anchor of verifiedAnchors) {
          this.db
            .stmt<
              [
                string,
                string,
                string | null,
                string,
                number | null,
                number | null,
                number,
                string,
                number,
                string | null,
              ]
            >(
              `INSERT INTO doc_code_anchors
                (source_id, from_path, target_workspace_id, target_path, line_start, line_end, source_line, label, broken, reason)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              source.id,
              item.relPath,
              anchor.targetWorkspaceId,
              anchor.targetPath,
              anchor.lineStart,
              anchor.lineEnd,
              anchor.sourceLine,
              anchor.label,
              anchor.broken ? 1 : 0,
              anchor.reason,
            );
        }
        onIndexed();
      }
    });
    tx();
  }

  listEntries(sourceId: string): DocEntrySummary[] {
    const rows = this.db
      .stmt<[string], { data: string }>("SELECT data FROM doc_entries WHERE source_id = ? ORDER BY rel_path")
      .all(sourceId);
    return safeParseStoredRows<DocEntrySummary>(rows, "doc_entries");
  }

  getEntry(sourceId: string, relPath: string): DocEntrySummary | null {
    const row = this.db
      .stmt<[string, string], { data: string }>("SELECT data FROM doc_entries WHERE source_id = ? AND rel_path = ?")
      .get(sourceId, relPath);
    return safeParseStoredRow<DocEntrySummary>(row, "doc_entries");
  }

  listCodeAnchors(sourceId: string, relPath?: string): DocCodeAnchor[] {
    const rows = relPath
      ? this.db
          .stmt<
            [string, string],
            {
              target_workspace_id: string | null;
              target_path: string;
              line_start: number | null;
              line_end: number | null;
              source_line: number;
              label: string;
              broken: number;
              reason: string | null;
            }
          >(
            "SELECT target_workspace_id, target_path, line_start, line_end, source_line, label, broken, reason FROM doc_code_anchors WHERE source_id = ? AND from_path = ? ORDER BY source_line",
          )
          .all(sourceId, relPath)
      : this.db
          .stmt<
            [string],
            {
              target_workspace_id: string | null;
              target_path: string;
              line_start: number | null;
              line_end: number | null;
              source_line: number;
              label: string;
              broken: number;
              reason: string | null;
            }
          >(
            "SELECT target_workspace_id, target_path, line_start, line_end, source_line, label, broken, reason FROM doc_code_anchors WHERE source_id = ? ORDER BY from_path, source_line",
          )
          .all(sourceId);

    return rows.map((r) => ({
      raw: `${r.target_path}${r.line_start ? `#L${r.line_start}${r.line_end && r.line_end !== r.line_start ? `-L${r.line_end}` : ""}` : ""}`,
      label: r.label,
      targetWorkspaceId: r.target_workspace_id,
      targetPath: r.target_path,
      lineStart: r.line_start,
      lineEnd: r.line_end,
      sourceLine: r.source_line,
      broken: r.broken === 1,
      reason: r.reason,
    }));
  }

  /**
   * Full-text search via SQLite FTS5 trigram tokenizer with automatic LIKE fallback for
   * 1-2 character CJK/Latin queries that are shorter than a trigram.
   */
  search(input: {
    query: string;
    domain?: KnowledgeDomain;
    sourceId?: string;
    scope?: KnowledgeScope;
    allowedSourceIds?: readonly string[] | null;
    limit?: number;
  }): DocSearchHit[] {
    const q = input.query.trim();
    if (!q) return [];
    const limit = Math.max(1, Math.min(50, input.limit ?? 20));
    const whereParts: string[] = [];
    const params: unknown[] = [];

    if (input.domain) {
      whereParts.push("s.domain = ?");
      params.push(input.domain);
    }
    if (input.sourceId) {
      whereParts.push("s.id = ?");
      params.push(input.sourceId);
    }
    if (input.scope) {
      whereParts.push("s.scope = ?");
      params.push(input.scope);
    }
    if (input.allowedSourceIds) {
      if (input.allowedSourceIds.length === 0) return [];
      whereParts.push(`s.id IN (${input.allowedSourceIds.map(() => "?").join(", ")})`);
      params.push(...input.allowedSourceIds);
    }

    const filterSql = whereParts.length > 0 ? ` AND ${whereParts.join(" AND ")}` : "";

    type HitRow = {
      entry_id: string;
      source_id: string;
      domain: KnowledgeDomain;
      scope: KnowledgeScope;
      source_label: string;
      rel_path: string;
      title: string;
      snippet: string;
      score: number;
    };

    let rows: HitRow[] = [];
    // Trigram requires >= 3 characters per token; quote query for safe literal phrase matching.
    const safeFts = `"${q.replace(/"/g, '""')}"`;
    if (q.length >= 3) {
      try {
        rows = this.db
          .stmt<unknown[], HitRow>(
            `SELECT f.entry_id, f.source_id, s.domain, s.scope, s.label AS source_label,
                    f.rel_path, f.title,
                    snippet(doc_fts, 6, '«', '»', '…', 24) AS snippet,
                    bm25(doc_fts, 0, 0, 0, 4.0, 8.0, 4.0, 1.0) AS score
             FROM doc_fts f
             JOIN knowledge_sources s ON s.id = f.source_id
             WHERE doc_fts MATCH ?${filterSql}
             ORDER BY score
             LIMIT ?`,
          )
          .all(safeFts, ...params, limit);
      } catch {
        rows = [];
      }
    }

    // Fallback LIKE match for short (<3 chars) queries or when trigram yields zero hits.
    if (rows.length === 0) {
      const like = `%${q.replace(/[%_\\]/g, "\\$&")}%`;
      rows = this.db
        .stmt<unknown[], HitRow>(
          `SELECT f.entry_id, f.source_id, s.domain, s.scope, s.label AS source_label,
                  f.rel_path, f.title,
                  substr(f.body, max(1, instr(lower(f.body), lower(?)) - 40), 160) AS snippet,
                  CASE WHEN lower(f.title) LIKE lower(?) ESCAPE '\\' THEN -10.0 ELSE -1.0 END AS score
           FROM doc_fts f
           JOIN knowledge_sources s ON s.id = f.source_id
           WHERE (lower(f.title) LIKE lower(?) ESCAPE '\\'
              OR lower(f.rel_path) LIKE lower(?) ESCAPE '\\'
              OR lower(f.headings) LIKE lower(?) ESCAPE '\\'
              OR lower(f.body) LIKE lower(?) ESCAPE '\\')${filterSql}
           ORDER BY score, f.title
           LIMIT ?`,
        )
        .all(q, like, like, like, like, like, ...params, limit);
    }

    const anchorsByDoc = new Map<string, DocCodeAnchor[]>();
    if (rows.length > 0) {
      const sourceIds = [...new Set(rows.map((r) => r.source_id))];
      const relPaths = [...new Set(rows.map((r) => r.rel_path))];
      const anchorRows = this.db
        .stmt<
          [string, string],
          {
            source_id: string;
            from_path: string;
            target_workspace_id: string | null;
            target_path: string;
            line_start: number | null;
            line_end: number | null;
            source_line: number;
            label: string;
            broken: number;
            reason: string | null;
          }
        >(
          `SELECT source_id, from_path, target_workspace_id, target_path, line_start, line_end, source_line, label, broken, reason
           FROM doc_code_anchors
           WHERE source_id IN (SELECT value FROM json_each(?))
             AND from_path IN (SELECT value FROM json_each(?))
           ORDER BY source_line ASC`,
        )
        .all(JSON.stringify(sourceIds), JSON.stringify(relPaths));
      for (const a of anchorRows) {
        const key = `${a.source_id}\0${a.from_path}`;
        let list = anchorsByDoc.get(key);
        if (!list) {
          list = [];
          anchorsByDoc.set(key, list);
        }
        if (list.length < 6) {
          list.push({
            raw: `${a.target_path}${a.line_start ? `#L${a.line_start}${a.line_end && a.line_end !== a.line_start ? `-L${a.line_end}` : ""}` : ""}`,
            targetWorkspaceId: a.target_workspace_id,
            targetPath: a.target_path,
            lineStart: a.line_start,
            lineEnd: a.line_end,
            sourceLine: a.source_line,
            label: a.label,
            broken: a.broken === 1,
            reason: a.reason,
          });
        }
      }
    }

    return rows.map((r) => ({
      entryId: r.entry_id,
      sourceId: r.source_id,
      domain: r.domain,
      scope: r.scope,
      sourceLabel: r.source_label,
      relPath: r.rel_path,
      title: r.title,
      snippet: (r.snippet || "").replace(/\s+/g, " ").trim(),
      score: Number.isFinite(r.score) ? r.score : 0,
      codeAnchors: anchorsByDoc.get(`${r.source_id}\0${r.rel_path}`) ?? [],
    }));
  }

  watchSource(source: KnowledgeSource, resolveWorkspaceRoot: () => string | null) {
    this.unwatchSource(source.id);
    if (!existsSync(source.rootPath)) return;
    try {
      const watcher = watch(source.rootPath, { recursive: true, persistent: false }, (_ev, filename) => {
        if (filename) {
          const norm = filename.replace(/\\/g, "/");
          if (
            norm === ".git" ||
            norm.startsWith(".git/") ||
            norm.includes("/.git/") ||
            norm.startsWith("node_modules/") ||
            norm.includes("/node_modules/") ||
            norm.startsWith("dist/") ||
            norm.includes("/dist/") ||
            norm.startsWith(".turbo/") ||
            norm.includes("/.turbo/")
          ) {
            return;
          }
          const base = norm.slice(norm.lastIndexOf("/") + 1);
          const dot = base.lastIndexOf(".");
          if (dot > 0 && !base.toLowerCase().endsWith(".md") && !base.toLowerCase().endsWith(".markdown")) {
            return;
          }
        }
        const entry = this.watchers.get(source.id);
        if (!entry) return;
        if (entry.timer) clearTimeout(entry.timer);
        const runAsync = () => {
          const cur = this.watchers.get(source.id);
          if (!cur) return;
          if (cur.running) {
            cur.rerun = true;
            return;
          }
          cur.running = true;
          cur.rerun = false;
          const before = this.revision;
          void this.reindexSourceAsync(source, {
            workspaceRoot: resolveWorkspaceRoot(),
            workspaceId: source.workspaceId,
          })
            .then((res) => {
              if (this.watchers.has(source.id) && this.revision !== before) {
                this.onReindexed?.(source.id, res.docCount);
              }
            })
            .catch(() => {
              // Best-effort background reindex on fs watch.
            })
            .finally(() => {
              const latest = this.watchers.get(source.id);
              if (!latest) return;
              latest.running = false;
              if (latest.rerun) {
                latest.rerun = false;
                runAsync();
              }
            });
        };
        entry.timer = setTimeout(() => {
          entry.timer = null;
          runAsync();
        }, 250);
        entry.timer.unref?.();
      });
      watcher.on("error", () => {
        this.unwatchSource(source.id);
      });
      this.watchers.set(source.id, { watcher, timer: null, running: false, rerun: false });
    } catch {
      // Recursive fs.watch may be unsupported on some platforms; manual/command reindex remains authoritative.
    }
  }

  unwatchSource(sourceId: string) {
    const existing = this.watchers.get(sourceId);
    if (!existing) return;
    if (existing.timer) clearTimeout(existing.timer);
    try {
      existing.watcher.close();
    } catch {}
    this.watchers.delete(sourceId);
  }

  dispose() {
    for (const id of [...this.watchers.keys()]) {
      this.unwatchSource(id);
    }
  }
}
