import { createHash } from "node:crypto";
import type { Dir, Dirent } from "node:fs";
import { lstat, opendir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { WorkspaceTree } from "@ramulus/core";
import { FileAccessError, isHiddenEntry, isInside } from "./file-access.ts";

const TREE_WALK_CONCURRENCY = 16;
const DEFAULT_TREE_MAX_FILES = 5_000;
const DEFAULT_TREE_MAX_DEPTH = 10;
const TREE_SKIP_DIRS = new Set([
  ".git",
  ".DS_Store",
  "node_modules",
  ".turbo",
  "dist",
  ".next",
  "target",
  ".cache",
  "__pycache__",
  ".venv",
  ".nuxt",
  ".svelte-kit",
  ".parcel-cache",
  ".pnpm-store",
]);

export interface ReadWorkspaceTreeOptions {
  maxFiles?: number;
  maxDepth?: number;
  maxDirectories?: number;
  maxEntries?: number;
  maxBytes?: number;
  signal?: AbortSignal;
}

interface WalkDirectory {
  abs: string;
  rel: string;
  depth: number;
  handle?: Dir;
  pending?: Dirent;
  exhausted?: boolean;
  stamp?: string;
}

async function directoryStamp(path: string): Promise<string | null> {
  const st = await lstat(path, { bigint: true }).catch(() => null);
  return st?.isDirectory() ? `${st.dev}:${st.ino}:${st.mtimeNs}:${st.ctimeNs}` : null;
}

export function staleTreeCursor(): FileAccessError {
  return new FileAccessError(409, "Workspace tree changed or expired. Restart the scan.", {
    code: "tree_cursor_expired",
  });
}

function treeEtag(tree: WorkspaceTree) {
  // Only names and coverage affect this projection. No unbounded mtime list.
  const digest = createHash("sha1")
    .update(JSON.stringify([tree.files, tree.truncated]))
    .digest("hex");
  return `W/"tree-${digest.slice(0, 20)}"`;
}

/**
 * Keep an open directory's position instead of collecting an entire wide layer
 * or rescanning a growing prefix. Each level queues at most one group of 16
 * children. Only the current stack and a bounded set of symlink targets survive
 * a page. The caller must close the walk when it no longer needs the cursor.
 */
export class WorkspaceTreeWalk {
  private readonly stack: WalkDirectory[] = [];
  private readonly linked = new Set<string>();
  private linkBytes = 0;
  private openCount = 0;
  private limited = false;
  private filesInWindow = 0;
  private root: string | undefined;

  close(): void {
    for (const dir of this.stack) {
      try {
        dir.handle?.closeSync();
      } catch {
        // Release all remaining handles even if one directory has disappeared.
      }
    }
    this.stack.length = 0;
    this.openCount = 0;
    this.linked.clear();
  }

  async read(path: string, options: ReadWorkspaceTreeOptions = {}) {
    const maxFiles = Math.max(1, Math.trunc(options.maxFiles ?? DEFAULT_TREE_MAX_FILES));
    const maxDepth = Math.max(0, Math.trunc(options.maxDepth ?? DEFAULT_TREE_MAX_DEPTH));
    const maxDirectories = Math.max(1, Math.trunc(options.maxDirectories ?? 1024));
    const maxEntries = Math.max(1, Math.trunc(options.maxEntries ?? 8192));
    const maxBytes = Math.max(1, Math.trunc(options.maxBytes ?? 1024 * 1024));
    const { signal } = options;
    signal?.throwIfAborted();
    const root = await realpath(path).catch(() => null);
    if (!root) throw new FileAccessError(404, "Workspace not found");
    if (!this.root) {
      this.root = root;
      this.linked.add(root);
      this.stack.push({ abs: root, rel: "", depth: 0 });
    } else {
      if (this.root !== root) throw staleTreeCursor();
      // A paused handle can outlive an unlink, rename or symlink swap.
      for (const dir of this.stack) {
        if (!dir.handle) continue;
        signal?.throwIfAborted();
        if ((await directoryStamp(dir.abs)) !== dir.stamp) throw staleTreeCursor();
      }
    }

    let directories = 0;
    let entries = 0;
    let bytes = 0;
    let peakQueued = this.stack.length;
    const files: string[] = [];
    let paused = false;
    let fileLimitReached = false;
    while (this.stack.length && !paused) {
      signal?.throwIfAborted();
      const current = this.stack.at(-1);
      if (!current) break;
      if (!current.handle) {
        if (directories >= maxDirectories) break;
        // The rest of the stack may contain suspended parents. Open siblings
        // concurrently, reserving a single slot for deeper descent.
        const count = Math.min(maxDirectories - directories, Math.max(1, TREE_WALK_CONCURRENCY - this.openCount));
        const batch: WalkDirectory[] = [];
        while (batch.length < count && this.stack.length && !this.stack.at(-1)?.handle) {
          const dir = this.stack.pop();
          if (dir) batch.push(dir);
        }
        directories += batch.length;
        await Promise.all(
          batch.map(async (dir) => {
            const stamp = await directoryStamp(dir.abs);
            if (!stamp || signal?.aborted) return;
            const canonical = await realpath(dir.abs).catch(() => null);
            if (canonical !== dir.abs || signal?.aborted) return;
            const handle = await opendir(dir.abs).catch(() => null);
            if (handle) {
              dir.stamp = stamp;
              dir.handle = handle;
            }
          }),
        );
        for (const dir of batch.reverse()) {
          if (dir.handle) {
            this.stack.push(dir);
            this.openCount++;
          } else {
            this.limited = true;
          }
        }
        signal?.throwIfAborted();
        continue;
      }
      const children: WalkDirectory[] = [];
      while (children.length < TREE_WALK_CONCURRENCY) {
        signal?.throwIfAborted();
        if (entries >= maxEntries || bytes >= maxBytes) {
          paused = true;
          break;
        }
        const entry = current.exhausted
          ? null
          : (current.pending ??
            (await current.handle.read().catch(() => {
              this.limited = true;
              return null;
            })));
        delete current.pending;
        if (!entry) {
          // Keep the parent's identity until its final queued children have
          // been visited, even when the directory fit in a single batch.
          if (children.length) {
            current.exhausted = true;
            break;
          }
          current.handle.closeSync();
          this.openCount--;
          this.stack.pop();
          break;
        }
        const rel = current.rel ? `${current.rel}/${entry.name}` : entry.name;
        const cost = Buffer.byteLength(JSON.stringify(rel)) + 1;
        if (cost > maxBytes) throw new FileAccessError(413, "File path exceeds workspace tree page budget");
        if (bytes + cost > maxBytes) {
          current.pending = entry;
          paused = true;
          break;
        }
        bytes += cost;
        entries++;
        if (isHiddenEntry(entry.name)) continue;
        let abs = join(current.abs, entry.name);
        let isFile = entry.isFile();
        let isDir = entry.isDirectory();
        if (entry.isSymbolicLink()) {
          signal?.throwIfAborted();
          const target = await realpath(abs).catch(() => null);
          if (!target || !isInside(root, target)) continue;
          signal?.throwIfAborted();
          const st = await lstat(target).catch(() => null);
          if (!st) continue;
          isFile = st.isFile();
          isDir = st.isDirectory();
          if (isDir) {
            if (this.linked.has(target) || TREE_SKIP_DIRS.has(entry.name)) continue;
            this.linkBytes += Buffer.byteLength(target);
            if (this.linkBytes > 1024 * 1024) {
              this.limited = true;
              continue;
            }
            this.linked.add(target);
            abs = target;
          }
        }
        if (isFile) {
          if (this.filesInWindow >= maxFiles) {
            // Look ahead so exactly maxFiles without a successor stays complete.
            // A legacy read closes here. A paged reader can request the next
            // window without losing the first file or any queued directories.
            current.pending = entry;
            this.filesInWindow = 0;
            fileLimitReached = true;
            paused = true;
            break;
          }
          files.push(rel);
          this.filesInWindow++;
        } else if (isDir && !TREE_SKIP_DIRS.has(entry.name)) {
          if (current.depth < maxDepth) children.push({ abs, rel, depth: current.depth + 1 });
          else this.limited = true;
        }
      }
      this.stack.push(...children.reverse());
      peakQueued = Math.max(peakQueued, this.stack.length);
    }
    signal?.throwIfAborted();
    const more = this.stack.length > 0;
    const tree: WorkspaceTree = { files: files.sort(), truncated: more || this.limited, scannedAt: Date.now() };
    return { tree, etag: treeEtag(tree), more, fileLimitReached, directories, entries, bytes, peakQueued };
  }
}

/** Legacy one-shot readers get the existing shape and an honest truncation flag. */
export async function readWorkspaceTree(
  root: string,
  options: ReadWorkspaceTreeOptions = {},
): Promise<{ tree: WorkspaceTree; etag: string }> {
  const walk = new WorkspaceTreeWalk();
  try {
    const first = await walk.read(root, options);
    // Legacy callers cannot follow a cursor. Bound each batch, but keep
    // walking past empty directories up to the original file/depth limit.
    // Explicit per-call budgets still request a single bounded batch.
    if (
      !first.more ||
      first.fileLimitReached ||
      options.maxDirectories !== undefined ||
      options.maxEntries !== undefined ||
      options.maxBytes !== undefined
    ) {
      return { tree: first.tree, etag: first.etag };
    }
    const files = first.tree.files;
    let page = first;
    while (page.more && !page.fileLimitReached) {
      page = await walk.read(root, options);
      files.push(...page.tree.files);
    }
    const tree = { ...page.tree, files: files.sort() };
    return { tree, etag: treeEtag(tree) };
  } finally {
    walk.close();
  }
}
