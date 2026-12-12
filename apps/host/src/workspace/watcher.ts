// Bounded, ref-counted filesystem and Git metadata watcher for actively inspected Workspaces.
// Emits debounced ephemeral invalidation signals so Changes, DiffView and Files stay fresh in real time.
import { existsSync, type FSWatcher, lstatSync, readFileSync, realpathSync, statSync, watch } from "node:fs";
import { join, resolve } from "node:path";
import type { WorkspaceChangesStreamEvent } from "@ramulus/core";

export type WorkspaceDirtyReason = WorkspaceChangesStreamEvent["reason"];

export interface WorkspaceWatcherOptions {
  resolveWorkspace: (
    workspaceId: string,
  ) => { id: string; path: string; archived: boolean; unavailable: string | null } | null;
  onDirty: (
    workspaceId: string,
    workspacePath: string,
    reason: WorkspaceDirtyReason,
    paths?: string[],
    fileSizes?: Record<string, number | null>,
  ) => void;
  maxWatched?: number;
  idleTtlMs?: number;
  debounceMs?: number;
  maxWaitMs?: number;
}

interface WatchedEntry {
  workspaceId: string;
  path: string;
  watchers: FSWatcher[];
  streams: Set<string>;
  lastTouchedAt: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  maxWaitTimer: ReturnType<typeof setTimeout> | null;
  pendingReason: WorkspaceDirtyReason | null;
  pendingPaths: Set<string> | null;
  apiPaths: Set<string>;
}

const DEFAULT_MAX_WATCHED = 8;
const DEFAULT_IDLE_TTL_MS = 3 * 60_000;
const DEFAULT_DEBOUNCE_MS = 280;
const DEFAULT_MAX_WAIT_MS = 1_200;

const IGNORED_PATH_SEGMENTS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  "coverage",
  ".turbo",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".cache",
  ".parcel-cache",
  ".pnpm-store",
  "__pycache__",
  ".venv",
  "target",
  ".DS_Store",
]);

const INTERESTING_GIT_FILES = new Set([
  "HEAD",
  "index",
  "MERGE_HEAD",
  "REBASE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "ORIG_HEAD",
  "packed-refs",
]);

function normalizeWatchName(raw: string | Buffer | null | undefined): string {
  if (!raw) return "";
  return String(raw).replaceAll("\\", "/").replace(/^\/+/, "");
}

function isIgnoredWorkspaceRelPath(raw: string | Buffer | null | undefined): boolean {
  const name = normalizeWatchName(raw);
  if (!name) return false;
  const parts = name.split("/");
  for (const part of parts) {
    if (IGNORED_PATH_SEGMENTS.has(part)) return true;
  }
  const base = parts[parts.length - 1] ?? "";
  if (
    base.endsWith(".swp") ||
    base.endsWith(".swo") ||
    base.endsWith(".tmp") ||
    base.endsWith("~") ||
    base.startsWith(".#") ||
    base === "4913"
  ) {
    return true;
  }
  return false;
}

function isRelevantGitDirFile(raw: string | Buffer | null | undefined): boolean {
  const name = normalizeWatchName(raw);
  if (!name) return true;
  if (name.endsWith(".lock")) return false;
  const top = name.split("/")[0] ?? "";
  return INTERESTING_GIT_FILES.has(top);
}

function isRelevantGitRefFile(raw: string | Buffer | null | undefined): boolean {
  const name = normalizeWatchName(raw);
  if (!name) return true;
  return !name.endsWith(".lock");
}

function resolveGitDirs(root: string): { gitDir: string; commonDir: string } | null {
  const dotGit = join(root, ".git");
  try {
    const st = statSync(dotGit);
    let gitDir: string;
    if (st.isDirectory()) {
      gitDir = realpathSync(dotGit);
    } else if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
      if (!m?.[1]) return null;
      gitDir = realpathSync(resolve(root, m[1].trim()));
    } else {
      return null;
    }
    let commonDir = gitDir;
    const commonFile = join(gitDir, "commondir");
    if (existsSync(commonFile)) {
      const rel = readFileSync(commonFile, "utf8").trim();
      if (rel) commonDir = realpathSync(resolve(gitDir, rel));
    } else if (/[\\/]worktrees[\\/][^\\/]+$/.test(gitDir)) {
      commonDir = realpathSync(resolve(gitDir, "..", ".."));
    }
    return { gitDir, commonDir };
  } catch {
    return null;
  }
}

// Directory replacements and symlinks can change a whole subtree and always need a refresh.
function fileRowState(path: string): number | "missing" | undefined {
  try {
    const stat = lstatSync(path);
    return stat.isFile() ? stat.size : undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : undefined;
  }
}

function tryWatch(
  dirPath: string,
  recursive: boolean,
  onEvent: (filename: string | Buffer | null) => void,
): FSWatcher | null {
  try {
    const watcher = watch(dirPath, { recursive, persistent: false }, (_event, filename) => {
      onEvent(filename ?? null);
    });
    watcher.on("error", () => {
      try {
        watcher.close();
      } catch {}
    });
    return watcher;
  } catch {
    if (!recursive) return null;
    try {
      const watcher = watch(dirPath, { recursive: false, persistent: false }, (_event, filename) => {
        onEvent(filename ?? null);
      });
      watcher.on("error", () => {
        try {
          watcher.close();
        } catch {}
      });
      return watcher;
    } catch {
      return null;
    }
  }
}

export class WorkspaceChangesWatcher {
  private readonly resolveWorkspace: WorkspaceWatcherOptions["resolveWorkspace"];
  private readonly onDirty: WorkspaceWatcherOptions["onDirty"];
  private readonly maxWatched: number;
  private readonly idleTtlMs: number;
  private readonly debounceMs: number;
  private readonly maxWaitMs: number;
  private readonly entries = new Map<string, WatchedEntry>();
  private readonly streamTargets = new Map<string, string>();
  private closed = false;

  constructor(options: WorkspaceWatcherOptions) {
    this.resolveWorkspace = options.resolveWorkspace;
    this.onDirty = options.onDirty;
    this.maxWatched = Math.max(1, options.maxWatched ?? DEFAULT_MAX_WATCHED);
    this.idleTtlMs = Math.max(5_000, options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS);
    this.debounceMs = Math.max(20, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.maxWaitMs = Math.max(this.debounceMs, options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS);
  }

  /** Pins an SSE stream to watch a workspace (or clears the pin when `workspaceId` is null). */
  setStreamWorkspace(streamKey: string, workspaceId: string | null): void {
    if (this.closed || !streamKey) return;
    const prev = this.streamTargets.get(streamKey) ?? null;
    if (prev === workspaceId) {
      if (workspaceId) this.touchWorkspace(workspaceId);
      return;
    }
    if (prev) {
      this.streamTargets.delete(streamKey);
      const prevEntry = this.entries.get(prev);
      if (prevEntry) {
        prevEntry.streams.delete(streamKey);
        this.armIdleTimer(prevEntry);
      }
    }
    if (!workspaceId) return;
    const entry = this.ensureEntry(workspaceId);
    if (!entry) return;
    this.streamTargets.set(streamKey, workspaceId);
    entry.streams.add(streamKey);
    this.clearIdleTimer(entry);
  }

  /** Releases a stream's watch pin when its SSE connection closes. */
  removeStream(streamKey: string): void {
    const prev = this.streamTargets.get(streamKey);
    if (!prev) return;
    this.streamTargets.delete(streamKey);
    const entry = this.entries.get(prev);
    if (!entry) return;
    entry.streams.delete(streamKey);
    this.armIdleTimer(entry);
  }

  /** Keeps a workspace watcher warm briefly after `/changes` or `/diff` reads even without a stream pin. */
  touchWorkspace(workspaceId: string): void {
    if (this.closed || !workspaceId) return;
    const entry = this.ensureEntry(workspaceId);
    if (!entry) return;
    entry.lastTouchedAt = Date.now();
    if (entry.streams.size === 0) this.armIdleTimer(entry);
  }

  /** Drops any active watcher for a workspace (e.g., when archived or removed). */
  dropWorkspace(workspaceId: string): void {
    const entry = this.entries.get(workspaceId);
    if (!entry) return;
    for (const streamKey of entry.streams) {
      if (this.streamTargets.get(streamKey) === workspaceId) this.streamTargets.delete(streamKey);
    }
    this.disposeEntry(entry);
  }

  /** Merges any concurrent watcher paths before the API publishes its own invalidation. */
  acknowledgeMutation(workspaceId: string, paths?: string[], reason?: WorkspaceDirtyReason): string[] | undefined {
    const entry = this.entries.get(workspaceId);
    if (!entry) return paths;
    // A Git-only notification cannot carry a pending filesystem refresh. Let its timer deliver it.
    if (reason === "git" && entry.pendingReason === "fs") return paths;
    // A delayed native watcher callback can confirm individual file rows after
    // an API write. Only recently mutated paths merit a stat during that callback.
    for (const path of paths ?? []) entry.apiPaths.add(path);
    if (entry.apiPaths.size > 64) entry.apiPaths.clear();
    const combined = paths && entry.pendingPaths ? [...new Set([...paths, ...entry.pendingPaths])] : undefined;
    this.clearDebounceTimers(entry);
    entry.pendingReason = null;
    entry.pendingPaths = new Set();
    return combined;
  }

  activeCount(): number {
    return this.entries.size;
  }

  close(): void {
    this.closed = true;
    this.streamTargets.clear();
    for (const entry of [...this.entries.values()]) {
      this.disposeEntry(entry);
    }
    this.entries.clear();
  }

  private ensureEntry(workspaceId: string): WatchedEntry | null {
    const ws = this.resolveWorkspace(workspaceId);
    if (!ws || ws.archived || ws.unavailable) {
      this.dropWorkspace(workspaceId);
      return null;
    }
    const normalizedPath = resolve(ws.path);
    const existing = this.entries.get(workspaceId);
    if (existing) {
      if (existing.path === normalizedPath) {
        existing.lastTouchedAt = Date.now();
        return existing;
      }
      this.disposeEntry(existing);
    }
    this.evictIfNeeded();
    const entry: WatchedEntry = {
      workspaceId,
      path: normalizedPath,
      watchers: [],
      streams: new Set(),
      lastTouchedAt: Date.now(),
      idleTimer: null,
      debounceTimer: null,
      maxWaitTimer: null,
      pendingReason: null,
      pendingPaths: new Set(),
      apiPaths: new Set(),
    };

    const rootWatcher = tryWatch(normalizedPath, true, (filename) => {
      if (isIgnoredWorkspaceRelPath(filename)) return;
      const path = normalizeWatchName(filename);
      // An unnamed event or a large batch requires a workspace-wide revalidation.
      if (path && entry.pendingPaths) {
        entry.pendingPaths.add(path);
        if (entry.pendingPaths.size > 64) entry.pendingPaths = null;
      } else {
        entry.pendingPaths = null;
      }
      this.scheduleDirty(entry, "fs");
    });
    if (rootWatcher) entry.watchers.push(rootWatcher);

    const gitDirs = resolveGitDirs(normalizedPath);
    if (gitDirs) {
      const gitDirWatcher = tryWatch(gitDirs.gitDir, false, (filename) => {
        if (!isRelevantGitDirFile(filename)) return;
        this.scheduleDirty(entry, "git");
      });
      if (gitDirWatcher) entry.watchers.push(gitDirWatcher);

      const refsDir = join(gitDirs.commonDir, "refs");
      const headsDir = join(refsDir, "heads");
      if (existsSync(refsDir)) {
        const refsWatcher = tryWatch(refsDir, true, (filename) => {
          if (!isRelevantGitRefFile(filename)) return;
          this.scheduleDirty(entry, "git");
        });
        if (refsWatcher) entry.watchers.push(refsWatcher);
      } else if (existsSync(headsDir)) {
        const headsWatcher = tryWatch(headsDir, false, (filename) => {
          if (!isRelevantGitRefFile(filename)) return;
          this.scheduleDirty(entry, "git");
        });
        if (headsWatcher) entry.watchers.push(headsWatcher);
      }
    }

    if (entry.watchers.length === 0) return null;
    this.entries.set(workspaceId, entry);
    return entry;
  }

  private scheduleDirty(entry: WatchedEntry, reason: WorkspaceDirtyReason): void {
    if (this.closed || this.entries.get(entry.workspaceId) !== entry) return;
    // Prefer "fs" when both fs and git fire together, so Files tree also refreshes alongside Changes.
    entry.pendingReason = entry.pendingReason === "fs" || reason === "fs" ? "fs" : reason;

    const flush = () => {
      this.clearDebounceTimers(entry);
      const nextReason = entry.pendingReason;
      entry.pendingReason = null;
      if (!nextReason || this.closed || this.entries.get(entry.workspaceId) !== entry) return;
      const paths = entry.pendingPaths?.size ? [...entry.pendingPaths] : undefined;
      const sizes: [string, number | null][] = [];
      for (const path of paths ?? []) {
        if (!entry.apiPaths.delete(path)) continue;
        const state = fileRowState(join(entry.path, path));
        if (state !== undefined) sizes.push([path, state === "missing" ? null : state]);
      }
      entry.pendingPaths = new Set();
      this.onDirty(
        entry.workspaceId,
        entry.path,
        nextReason,
        paths,
        sizes.length ? Object.fromEntries(sizes) : undefined,
      );
    };

    if (entry.debounceTimer !== null) clearTimeout(entry.debounceTimer);
    entry.debounceTimer = setTimeout(flush, this.debounceMs);
    entry.debounceTimer.unref?.();

    if (entry.maxWaitTimer === null) {
      entry.maxWaitTimer = setTimeout(flush, this.maxWaitMs);
      entry.maxWaitTimer.unref?.();
    }
  }

  private evictIfNeeded(): void {
    while (this.entries.size >= this.maxWatched) {
      let victim: WatchedEntry | null = null;
      for (const entry of this.entries.values()) {
        if (entry.streams.size > 0) continue;
        if (!victim || entry.lastTouchedAt < victim.lastTouchedAt) victim = entry;
      }
      if (!victim) {
        for (const entry of this.entries.values()) {
          if (!victim || entry.lastTouchedAt < victim.lastTouchedAt) victim = entry;
        }
      }
      if (!victim) break;
      this.disposeEntry(victim);
    }
  }

  private armIdleTimer(entry: WatchedEntry): void {
    this.clearIdleTimer(entry);
    if (entry.streams.size > 0 || this.closed) return;
    entry.idleTimer = setTimeout(() => {
      if (entry.streams.size === 0 && this.entries.get(entry.workspaceId) === entry) {
        this.disposeEntry(entry);
      }
    }, this.idleTtlMs);
    entry.idleTimer.unref?.();
  }

  private clearIdleTimer(entry: WatchedEntry): void {
    if (entry.idleTimer !== null) {
      clearTimeout(entry.idleTimer);
      entry.idleTimer = null;
    }
  }

  private clearDebounceTimers(entry: WatchedEntry): void {
    if (entry.debounceTimer !== null) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = null;
    }
    if (entry.maxWaitTimer !== null) {
      clearTimeout(entry.maxWaitTimer);
      entry.maxWaitTimer = null;
    }
  }

  private disposeEntry(entry: WatchedEntry): void {
    this.clearIdleTimer(entry);
    this.clearDebounceTimers(entry);
    this.entries.delete(entry.workspaceId);
    for (const streamKey of entry.streams) {
      if (this.streamTargets.get(streamKey) === entry.workspaceId) {
        this.streamTargets.delete(streamKey);
      }
    }
    entry.streams.clear();
    for (const watcher of entry.watchers) {
      try {
        watcher.close();
      } catch {}
    }
    entry.watchers = [];
  }
}
