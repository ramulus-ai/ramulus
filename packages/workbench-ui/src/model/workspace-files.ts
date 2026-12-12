import { type HostStore, isTransientHostReadError } from "@ramulus/client";
import type { FileEntry } from "@ramulus/core";
import { createContext, useEffect, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostStore, useHostTree } from "../host.tsx";

/** A visible Markdown row requests the path index once its parsed content can use file links. */
export const WorkspaceFileLookupContext = createContext<(() => void) | null>(null);

const referencePaths = new WeakMap<FileEntry[], ReadonlySet<string>>();
export function workspaceReferencePaths(files: FileEntry[]): ReadonlySet<string> {
  const hit = referencePaths.get(files);
  if (hit) return hit;
  const paths = new Set(files.map((file) => file.path));
  referencePaths.set(files, paths);
  return paths;
}

interface FileRead {
  host: HostStore;
  workspaceId: string;
  files: FileEntry[] | null;
  limited: boolean;
  error: string | null;
}

export function useWorkspaceFiles(workspaceId: string | null, enabled: boolean) {
  const host = useHostStore();
  const connection = useHostTree((s) => (workspaceId && host.connectionForWorkspace?.(workspaceId)) || s.connection);
  const [read, setRead] = useState<FileRead | null>(() => {
    if (!workspaceId) return null;
    const cached = host.peekWorkspaceFiles?.(workspaceId);
    return cached ? { host, workspaceId, files: cached.files, limited: cached.limited, error: null } : null;
  });
  const [attempt, setAttempt] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useRef(false);
  const pendingRetryRef = useRef<((ok: boolean) => void) | null>(null);

  useEffect(
    () => () => {
      if (pendingRetryRef.current) {
        pendingRetryRef.current(false);
        pendingRetryRef.current = null;
      }
    },
    [],
  );

  // Re-fetch silently when Agent edits or manual file writes invalidate this workspace's file index.
  useEffect(() => {
    if (!workspaceId || !enabled || !host.subscribeWorkspaceFilesInvalidated) return;
    return host.subscribeWorkspaceFilesInvalidated((wsId, _paths, _sizes, pathIndexChanged) => {
      if (wsId === workspaceId && pathIndexChanged !== false) setAttempt((n) => n + 1);
    });
  }, [enabled, host, workspaceId]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt counter intentionally triggers re-fetching on manual retry and workspace invalidation
  useEffect(() => {
    const settleRetry = (ok: boolean) => {
      const resolve = pendingRetryRef.current;
      if (resolve) {
        pendingRetryRef.current = null;
        resolve(ok);
      }
    };
    if (!workspaceId || !enabled || connection !== "live") {
      setRefreshing(false);
      settleRetry(false);
      return;
    }
    let current = true;
    setRefreshing(true);
    const manual = refresh.current;
    const request = host.workspaceFiles(workspaceId, manual);
    refresh.current = false;
    request.then(
      ({ files, limited }) => {
        if (!current) return;
        setRefreshing(false);
        settleRetry(true);
        setRead((prev) =>
          prev &&
          prev.host === host &&
          prev.workspaceId === workspaceId &&
          prev.files === files &&
          prev.limited === limited &&
          prev.error === null
            ? prev
            : { host, workspaceId, files, limited, error: null },
        );
      },
      (error: unknown) => {
        // Ignore aborts triggered by index invalidation; the invalidation subscription schedules a fresh read.
        if (!current || (error instanceof DOMException && error.name === "AbortError")) return;
        setRefreshing(false);
        settleRetry(false);
        const message = formatUserError(error);
        setRead((prev) => {
          const sameScope = prev && prev.host === host && prev.workspaceId === workspaceId;
          const peeked = !sameScope ? (host.peekWorkspaceFiles?.(workspaceId) ?? null) : null;
          const files = sameScope ? prev.files : (peeked?.files ?? null);
          const keepCached = !manual && files !== null && isTransientHostReadError(error);
          if (sameScope && keepCached) return prev;
          return {
            host,
            workspaceId,
            files,
            limited: sameScope ? prev.limited : (peeked?.limited ?? false),
            error: keepCached ? null : message,
          };
        });
      },
    );
    return () => {
      current = false;
    };
  }, [attempt, connection, enabled, host, workspaceId]);

  const matching =
    read?.host === host && read.workspaceId === workspaceId && connection !== "unauthorized" ? read : null;
  // Also fall back synchronously to peekWorkspaceFiles when workspaceId switches on a mounted consumer.
  const peeked =
    !matching && workspaceId && connection !== "unauthorized" ? (host.peekWorkspaceFiles?.(workspaceId) ?? null) : null;

  return {
    files: matching ? matching.files : (peeked?.files ?? null),
    limited: matching ? matching.limited : (peeked?.limited ?? false),
    error: matching?.error ?? null,
    refreshing,
    live: connection === "live",
    retry(): Promise<boolean> {
      if (pendingRetryRef.current) {
        pendingRetryRef.current(false);
        pendingRetryRef.current = null;
      }
      return new Promise<boolean>((resolve) => {
        pendingRetryRef.current = resolve;
        refresh.current = true;
        setRead((prev) => (prev ? { ...prev, error: null } : prev));
        setAttempt((n) => n + 1);
      });
    },
  };
}
