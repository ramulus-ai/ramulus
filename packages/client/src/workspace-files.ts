import type { FileEntry, WorkspaceTree } from "@ramulus/core";
import { type HostClient, HostRequestError } from "./host-client.ts";

const ignoredDirectories = new Set([
  "node_modules",
  ".git",
  "dist",
  ".turbo",
  "target",
  ".venv",
  "venv",
  "vendor",
  ".next",
  ".nuxt",
  "build",
  "out",
  "DerivedData",
  ".cache",
  "__pycache__",
]);
const fileLimit = 1_500;
const directoryLimit = 300;
const reuseMs = 30_000;
const warmWorkspaceLimit = 16;
const warmFileLimit = 20_000;
const scanConcurrency = 4;

export interface WorkspaceFileIndex {
  files: FileEntry[];
  limited: boolean;
  /** Resume through HostClient.workspaceTree(workspaceId, signal, nextCursor). */
  nextCursor?: string;
}

const treeProjections = new WeakMap<WorkspaceTree, WorkspaceFileIndex>();
const treePaths = new WeakMap<WorkspaceFileIndex, Set<string>>();

export type WorkspaceFilesInvalidatedListener = (
  workspaceId: string,
  paths?: readonly string[],
  fileSizes?: Readonly<Record<string, number | null>>,
  pathIndexChanged?: boolean,
) => void;

async function scanViaTree(
  client: HostClient,
  workspaceId: string,
  signal: AbortSignal,
): Promise<WorkspaceFileIndex | null> {
  if (!client.workspaceTree) return null;
  try {
    const tree = await client.workspaceTree(workspaceId, signal);
    signal.throwIfAborted();
    const prior = treeProjections.get(tree);
    if (prior) return prior;
    const index: WorkspaceFileIndex = {
      files: tree.files.map((filePath) => {
        const slash = filePath.lastIndexOf("/");
        return {
          name: slash >= 0 ? filePath.slice(slash + 1) : filePath,
          path: filePath,
          kind: "file" as const,
          size: null,
        };
      }),
      limited: tree.truncated,
      ...(tree.nextCursor ? { nextCursor: tree.nextCursor } : {}),
    };
    treeProjections.set(tree, index);
    treePaths.set(index, new Set(tree.files));
    return index;
  } catch (error) {
    if (signal.aborted) throw error;
    if (error instanceof HostRequestError && error.status === 404) return null;
    throw error;
  }
}

async function scanViaBfs(client: HostClient, workspaceId: string, signal: AbortSignal): Promise<WorkspaceFileIndex> {
  const files: FileEntry[] = [];
  const queue = [""];
  const seen = new Set<string>([""]);
  let cursor = 0;
  let limited = false;
  let firstError: unknown = null;

  const visitDir = async (path: string) => {
    try {
      const entries = await client.listFiles(workspaceId, path, signal);
      if (signal.aborted) return;
      for (const entry of entries) {
        if (entry.kind === "dir") {
          if (ignoredDirectories.has(entry.name) || seen.has(entry.path)) continue;
          seen.add(entry.path);
          if (queue.length < directoryLimit) queue.push(entry.path);
          else limited = true;
        } else {
          if (files.length < fileLimit) files.push(entry);
          else {
            limited = true;
            break;
          }
        }
      }
    } catch (error) {
      const missingDirectory = error instanceof HostRequestError && error.code === "file_access";
      if (path === "" || !missingDirectory || signal.aborted) {
        firstError ??= error;
      }
    }
  };

  while (cursor < queue.length && cursor < directoryLimit && files.length < fileLimit && firstError === null) {
    signal.throwIfAborted();
    const end = Math.min(queue.length, directoryLimit, cursor + scanConcurrency);
    const batch = queue.slice(cursor, end);
    cursor = end;
    await Promise.all(batch.map((dirPath) => visitDir(dirPath)));
  }
  if (firstError !== null) throw firstError;
  signal.throwIfAborted();
  return { files, limited: limited || files.length >= fileLimit };
}

async function scan(client: HostClient, workspaceId: string, signal: AbortSignal): Promise<WorkspaceFileIndex> {
  const fromTree = await scanViaTree(client, workspaceId, signal);
  if (fromTree) return fromTree;
  return scanViaBfs(client, workspaceId, signal);
}

/** The store owns successful scans and in-flight reads for its current Host client. */
export function createWorkspaceFileIndex(client: HostClient) {
  const scans = new Map<
    string,
    { result: Promise<WorkspaceFileIndex>; abort: AbortController; expiry: ReturnType<typeof setTimeout> | null }
  >();
  const warm = new Map<string, WorkspaceFileIndex>();
  let warmFiles = 0;
  const invalidationListeners = new Set<WorkspaceFilesInvalidatedListener>();

  function peek(workspaceId: string): WorkspaceFileIndex | null {
    const value = warm.get(workspaceId);
    if (!value) return null;
    warm.delete(workspaceId);
    warm.set(workspaceId, value);
    return value;
  }

  return {
    peek,
    read(workspaceId: string, refresh = false) {
      const current = scans.get(workspaceId);
      if (current && !refresh) {
        peek(workspaceId);
        return current.result;
      }
      if (current) {
        if (current.expiry !== null) clearTimeout(current.expiry);
        else current.abort.abort(new DOMException("Workspace file index refreshed", "AbortError"));
        scans.delete(workspaceId);
      }
      const abort = new AbortController();
      const entry = {
        abort,
        expiry: null as ReturnType<typeof setTimeout> | null,
        result: scan(client, workspaceId, abort.signal).then(
          (files) => {
            if (scans.get(workspaceId) === entry) {
              warmFiles += files.files.length - (warm.get(workspaceId)?.files.length ?? 0);
              warm.delete(workspaceId);
              warm.set(workspaceId, files);
              for (const [oldId, oldIndex] of warm) {
                if (warm.size <= warmWorkspaceLimit && warmFiles <= warmFileLimit) break;
                warm.delete(oldId);
                warmFiles -= oldIndex.files.length;
                const oldScan = scans.get(oldId);
                if (oldScan && (oldScan.expiry !== null || oldScan === entry)) {
                  if (oldScan.expiry !== null) clearTimeout(oldScan.expiry);
                  scans.delete(oldId);
                }
              }
              if (scans.get(workspaceId) !== entry) return files;
              entry.expiry = setTimeout(() => {
                if (scans.get(workspaceId) === entry) scans.delete(workspaceId);
              }, reuseMs);
            }
            return files;
          },
          (error: unknown) => {
            if (scans.get(workspaceId) === entry) scans.delete(workspaceId);
            throw error;
          },
        ),
      };
      scans.set(workspaceId, entry);
      return entry.result;
    },
    invalidate(workspaceId: string, paths?: readonly string[], fileSizes?: Readonly<Record<string, number | null>>) {
      const current = scans.get(workspaceId);
      const index = warm.get(workspaceId);
      const listed = index && treePaths.get(index);
      // A known regular file still present at its previous path only changes its contents.
      // Keep reusing warm path listings even after the 30s scan TTL expires (unless a fresh scan is still in flight).
      const samePaths = Boolean(
        (!current || current.expiry !== null) &&
          listed &&
          paths?.length &&
          fileSizes &&
          paths.every((p) => typeof fileSizes[p] === "number" && listed.has(p)),
      );
      if (current && !samePaths) {
        current.abort.abort(new DOMException("Workspace file index invalidated", "AbortError"));
        if (current.expiry !== null) clearTimeout(current.expiry);
        scans.delete(workspaceId);
      }
      for (const listener of invalidationListeners) listener(workspaceId, paths, fileSizes, !samePaths);
    },
    subscribe(listener: WorkspaceFilesInvalidatedListener) {
      invalidationListeners.add(listener);
      return () => invalidationListeners.delete(listener);
    },
    clear() {
      for (const entry of scans.values()) {
        entry.abort.abort();
        if (entry.expiry !== null) clearTimeout(entry.expiry);
      }
      scans.clear();
      warm.clear();
      warmFiles = 0;
    },
  };
}
