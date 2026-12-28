import { cacheScopeKey, HostRequestError, type HostStore, isTransientHostReadError } from "@ramulus/client";
import type { FileEntry } from "@ramulus/core";
import { createContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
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
  scope: string | null;
  workspaceId: string;
  files: FileEntry[] | null;
  limited: boolean;
  nextCursor?: string | undefined;
  error: string | null;
}

function fileScopeKey(host: HostStore, workspaceId: string) {
  const value = host.scopeForResource?.(workspaceId);
  return value ? cacheScopeKey(value) : null;
}

// A directory can retire a grant before it publishes the replacement tree.
// Check the live owner before accepting a result or following its cursor.
function ownsFileRead(host: HostStore, workspaceId: string, scope: string | null) {
  return (
    (host.connectionForWorkspace?.(workspaceId) ?? host.getState().connection) !== "unauthorized" &&
    fileScopeKey(host, workspaceId) === scope
  );
}

export function useWorkspaceFiles(workspaceId: string | null, enabled: boolean) {
  const host = useHostStore();
  const connection = useHostTree((s) => (workspaceId && host.connectionForWorkspace?.(workspaceId)) || s.connection);
  const scope = useHostTree(() => (workspaceId ? fileScopeKey(host, workspaceId) : null));
  const [read, setRead] = useState<FileRead | null>(() => {
    if (!workspaceId || connection === "unauthorized") return null;
    const cached = host.peekWorkspaceFiles?.(workspaceId);
    return cached
      ? {
          host,
          scope,
          workspaceId,
          files: cached.files,
          limited: cached.limited,
          nextCursor: cached.nextCursor,
          error: null,
        }
      : null;
  });
  const [attempt, setAttempt] = useState(0);
  const invalidations = useRef(0);
  const [refreshing, setRefreshing] = useState(false);
  const refresh = useRef(false);
  const pendingRetryRef = useRef<((ok: boolean) => void) | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: retries belong to their original workspace and grant
  useLayoutEffect(
    () => () => {
      refresh.current = false;
      pendingRetryRef.current?.(false);
      pendingRetryRef.current = null;
    },
    [host, scope, workspaceId],
  );

  // Warm data can seed a different workspace, never a replaced grant on
  // the same workspace. Only a new read can confirm that grant's listing.
  const sameWorkspace = !!read && read.host === host && read.workspaceId === workspaceId;
  const replaced = sameWorkspace && read.scope !== scope;
  const unauthorized = connection === "unauthorized";
  const matching = sameWorkspace && !replaced && !unauthorized ? read : null;
  const peeked =
    !sameWorkspace && workspaceId && !unauthorized ? (host.peekWorkspaceFiles?.(workspaceId) ?? null) : null;

  // The SDK intentionally keeps a warm listing across invalidation. Retire a
  // retained listing even while @ is closed, without starting a background scan.
  // An explicit empty read also suppresses fallback to the obsolete warm cursor.
  const watchIndex = enabled || Boolean(matching?.files || peeked?.files);
  useLayoutEffect(() => {
    if (!workspaceId) return;
    if (replaced || unauthorized) {
      invalidations.current++;
      setRead({ host, scope, workspaceId, files: null, limited: false, error: null });
    }
    if (!watchIndex || unauthorized || !host.subscribeWorkspaceFilesInvalidated) return;
    return host.subscribeWorkspaceFilesInvalidated((wsId, _paths, _sizes, pathIndexChanged) => {
      if (wsId !== workspaceId || pathIndexChanged === false) return;
      invalidations.current++;
      setRead({ host, scope, workspaceId, files: null, limited: false, error: null });
      if (enabled) setAttempt((n) => n + 1);
    });
  }, [enabled, host, replaced, scope, unauthorized, watchIndex, workspaceId]);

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
    const version = invalidations.current;
    const ownsRead = () => current && version === invalidations.current && ownsFileRead(host, workspaceId, scope);
    setRefreshing(true);
    const manual = refresh.current;
    const request = host.workspaceFiles(workspaceId, manual);
    refresh.current = false;
    request.then(
      ({ files, limited, nextCursor }) => {
        if (!ownsRead()) return;
        setRefreshing(false);
        settleRetry(true);
        setRead((prev) =>
          prev &&
          prev.host === host &&
          prev.scope === scope &&
          prev.workspaceId === workspaceId &&
          prev.files === files &&
          prev.limited === limited &&
          prev.nextCursor === nextCursor &&
          prev.error === null
            ? prev
            : { host, scope, workspaceId, files, limited, nextCursor, error: null },
        );
      },
      (error: unknown) => {
        // Ignore aborts triggered by index invalidation; the invalidation subscription schedules a fresh read.
        if (!ownsRead() || (error instanceof DOMException && error.name === "AbortError")) return;
        setRefreshing(false);
        settleRetry(false);
        const message = formatUserError(error);
        setRead((prev) => {
          const sameScope = prev && prev.host === host && prev.scope === scope && prev.workspaceId === workspaceId;
          const peeked =
            !prev || prev.host !== host || prev.workspaceId !== workspaceId
              ? (host.peekWorkspaceFiles?.(workspaceId) ?? null)
              : null;
          const files = sameScope ? prev.files : (peeked?.files ?? null);
          const keepCached = !manual && files !== null && isTransientHostReadError(error);
          if (sameScope && keepCached) return prev;
          return {
            host,
            scope,
            workspaceId,
            files: isTransientHostReadError(error) ? files : null,
            limited: sameScope ? prev.limited : (peeked?.limited ?? false),
            nextCursor: isTransientHostReadError(error)
              ? sameScope
                ? prev.nextCursor
                : peeked?.nextCursor
              : undefined,
            error: keepCached ? null : message,
          };
        });
      },
    );
    return () => {
      current = false;
    };
  }, [attempt, connection, enabled, host, scope, workspaceId]);

  return {
    fileScope: scope,
    files: matching ? matching.files : (peeked?.files ?? null),
    limited: matching ? matching.limited : (peeked?.limited ?? false),
    nextCursor: matching ? matching.nextCursor : peeked?.nextCursor,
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

export function useWorkspaceFileSearch(workspaceId: string, enabled: boolean, needle: string) {
  const search = useWorkspaceFileContinuation(workspaceId, enabled, needle, containsPath);
  const { files, additionalFiles } = search;
  const matches = useMemo(() => {
    if (!files || !needle) return [];
    const paths = files.filter((entry) => entry.path.toLowerCase().includes(needle));
    return additionalFiles?.length ? paths.concat(additionalFiles) : paths;
  }, [files, needle, additionalFiles]);
  return { ...search, matches };
}

function containsPath(needle: string, lowerPath: string) {
  return lowerPath.includes(needle);
}

/** Keep the shared first window intact so callers can rank it with their own cached index. */
export function useWorkspaceFileContinuation(
  workspaceId: string,
  enabled: boolean,
  needle: string,
  matchesPath: (needle: string, lowerPath: string) => boolean,
) {
  const host = useHostStore();
  const index = useWorkspaceFiles(workspaceId, enabled);
  const { fileScope, files, nextCursor, live, refreshing } = index;
  const search = useMemo(
    () => ({ host, fileScope, workspaceId, needle, enabled, live, matchesPath }),
    [host, fileScope, workspaceId, needle, enabled, live, matchesPath],
  );
  const scope = useMemo(() => ({ search, files, nextCursor, refreshing }), [search, files, nextCursor, refreshing]);
  const [restart, setRestart] = useState<{ search: typeof search; ready: boolean } | null>(null);
  const [tail, setTail] = useState<{
    scope: typeof scope;
    matches: FileEntry[];
    evicted: boolean;
    cursor: string | undefined;
    limited: boolean;
    error: string | null;
    pending: boolean;
  } | null>(null);
  const active = useRef<AbortController | null>(null);
  // Cancel before the next view can handle input. A passive cleanup can otherwise
  // abort a new Show more request that already owns the shared controller.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each scope owns its in-flight continuation
  useLayoutEffect(
    () => () => {
      active.current?.abort();
      active.current = null;
    },
    [scope],
  );
  useEffect(() => {
    setTail((prior) => (prior?.scope === scope ? prior : null));
  }, [scope]);

  const current = tail?.scope === scope ? tail : null;
  const cursor = current ? current.cursor : nextCursor;
  const readMore = async (resumed: boolean) => {
    if (active.current || !cursor || !host.client.workspaceTree || !enabled || !live || refreshing) return;
    if (!ownsFileRead(host, workspaceId, fileScope)) return;
    const controller = new AbortController();
    const ownsPage = () => !controller.signal.aborted && ownsFileRead(host, workspaceId, fileScope);
    active.current = controller;
    const prior = current?.matches ?? [];
    const evicted = current?.evicted ?? false;
    setTail({ scope, matches: prior, evicted, cursor, limited: true, error: null, pending: true });
    try {
      let id: string | undefined = cursor;
      const added: FileEntry[] = [];
      const indexed = files && workspaceReferencePaths(files);
      const seen = new Set(prior.map((entry) => entry.path));
      // Skip sparse pages, but leave further traversal under user control.
      for (let i = 0; i < 8 && id; i++) {
        const page = await host.client.workspaceTree(workspaceId, controller.signal, id);
        if (!ownsPage()) return;
        for (const path of page.files) {
          if (indexed?.has(path) || seen.has(path) || !matchesPath(needle, path.toLowerCase())) continue;
          seen.add(path);
          added.push({ path, name: path.slice(path.lastIndexOf("/") + 1), kind: "file", size: null });
        }
        const repeat: boolean = page.nextCursor === id;
        id = repeat ? undefined : page.nextCursor;
        if (added.length || !id || i === 7) {
          // Keep the shared first window and a bounded set of recent search
          // hits. A broad query must never lose access to the next page.
          const hits = prior.concat(added);
          const dropped = evicted || hits.length > 5000;
          setTail({
            scope,
            matches: dropped ? hits.slice(-5000) : hits,
            evicted: dropped,
            cursor: id,
            limited: dropped || repeat || !!id || page.truncated,
            error: null,
            pending: false,
          });
          return;
        }
      }
    } catch (error) {
      if (!ownsPage()) return;
      if (error instanceof HostRequestError && error.code === "tree_cursor_expired" && !resumed) {
        // Rebuild from the first page, then finish the original request once.
        // A changed query, workspace or authorization must not inherit it.
        setTail(null);
        const pending = { search, ready: false };
        setRestart(pending);
        void index.retry().then((ok) => {
          setRestart((value) => (value !== pending ? value : ok ? { search, ready: true } : null));
        });
      } else {
        setTail({
          scope,
          matches: prior,
          evicted,
          cursor,
          limited: true,
          error: formatUserError(error),
          pending: false,
        });
      }
    } finally {
      if (active.current === controller) active.current = null;
    }
  };
  // Use the committed cursor only after the shared index has settled.
  useEffect(() => {
    if (!restart) return;
    if (restart.search !== search) {
      setRestart(null);
      return;
    }
    if (!restart.ready || refreshing) return;
    setRestart(null);
    if (cursor && !index.error) void readMore(true);
  });
  return {
    ...index,
    additionalFiles: current?.matches,
    limited: current?.limited ?? index.limited,
    error: current?.error ?? index.error,
    more: enabled && cursor && host.client.workspaceTree ? () => readMore(false) : null,
    refreshing: refreshing || !!current?.pending || restart?.search === search,
  };
}
