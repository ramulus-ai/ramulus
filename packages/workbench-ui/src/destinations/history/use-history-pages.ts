import {
  cacheScopeKey,
  type HistorySearchQuery,
  type HistorySessionsQuery,
  type HostClient,
  HostRequestError,
} from "@ramulus/client";
import type { HistorySearchResponse, HistorySessionsResponse } from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../../errors.ts";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { useTabHidden } from "../../shell/context.ts";
import { useOverlays } from "../../ui/overlays.tsx";

import { createHistoryRows, EMPTY_HISTORY_ROWS, type HistoryRows } from "./history-rows.ts";

type Query = HistorySessionsQuery | HistorySearchQuery;
type Page = HistorySessionsResponse | HistorySearchResponse;
const NO_HOSTS: Page["hostStates"] = [];

function isDenied(error: unknown) {
  return error instanceof HostRequestError && (error.status === 401 || error.status === 403);
}

// Replacing a grant replaces its directory client even when the source reference,
// grant ID and number of allowed workspaces stay the same.
const clientIds = new WeakMap<HostClient, number>();
let nextClientId = 0;
function clientId(client: HostClient) {
  let id = clientIds.get(client);
  if (id === undefined) {
    id = ++nextClientId;
    clientIds.set(client, id);
  }
  return id;
}

export function useHistoryScope() {
  const host = useHostStore();
  // A filter can target a different Host without changing the user's authorization.
  // Older stores may only expose the permitted workspace IDs through their tree.
  const restricted = useHostTree((s) => {
    if (!s.hostSources?.length) return host.scopeForResource?.()?.grantId ? s.workspaces : null;
    if (host.directory?.clientForHost) return null;
    return s.hostSources.some((source) => source.authorization?.scope === "selected_workspaces") ? s.workspaces : null;
  });
  const authority = useHostTree((s) => {
    if (s.connection === "unauthorized") return null;
    // In the directory the default Host follows connectivity. Resolve each
    // qualified reference separately so failover cannot impersonate a grant change.
    const sources = s.hostSources;
    const local = sources?.length ? null : host.scopeForResource?.();
    return JSON.stringify([
      clientId(host.client),
      sources?.length ? null : local ? cacheScopeKey(local) : [s.host?.id, s.host?.dataEpoch],
      sources?.map((source) => {
        // A directory replaces its peer client on any read authority change,
        // including a same-ID re-pair. Approving a signed route keeps that
        // reader but rotates its private storage namespace.
        const reader = host.directory?.clientForHost?.(source.key);
        const scope =
          source.reference && (!reader || source.local) ? host.scopeForResource?.(`${source.reference}~`) : null;
        return [
          clientId(reader ?? host.client),
          source.key,
          source.reference,
          scope ? cacheScopeKey(scope) : null,
          source.enabled,
          source.capabilities,
          source.authorization,
          source.connection === "unauthorized",
        ];
      }),
    ]);
  });
  return useMemo(
    () => (authority && restricted ? JSON.stringify([authority, restricted.map((w) => w.id).sort()]) : authority),
    [authority, restricted],
  );
}

/** Keep committed pages and their cursor together. Hiding a tab only tears down the pending read. */
export function useHistoryPages(
  query: Query,
  refreshNonce: number,
  options: { picker?: boolean; revision?: number; rememberBrowse?: boolean },
) {
  const host = useHostStore();
  const api = host.client.history;
  const t = useT();
  const overlays = useOverlays();
  const hidden = useTabHidden() && !options.picker;
  const scope = useHistoryScope();
  const request = useMemo(
    () => ({ api, query, refreshNonce, revision: options.revision, scope }),
    [api, query, refreshNonce, options.revision, scope],
  );
  const [result, setResult] = useState<{
    request: typeof request;
    first: Page | null;
    data: Page | null;
    collection?: { append: ReturnType<typeof createHistoryRows>; rows: HistoryRows };
    error: string | null;
    denied?: boolean;
  } | null>(null);
  // Retain just one expanded browse window while filtering in the same
  // mounted destination. Refresh, data revision and authorization supersede
  // that window. Picker and search results never populate this slot.
  const browse = useRef<typeof result>(null);
  const remember = options.rememberBrowse && !options.picker && !("q" in query);
  const current = result?.request === request ? result : null;
  useEffect(() => {
    const saved = browse.current;
    if (
      saved &&
      (saved.request.api !== api ||
        saved.request.scope !== scope ||
        current?.denied ||
        saved.request.refreshNonce !== refreshNonce ||
        saved.request.revision !== request.revision)
    )
      browse.current = null;
    if (
      remember &&
      current?.first &&
      "items" in current.first &&
      current.collection &&
      current.collection.rows.length > current.first.items.length
    )
      browse.current = current;
  }, [remember, current, api, scope, request.revision, refreshNonce]);
  const settled = current !== null;
  // Refresh the same filter in place. A scope or query change must never inherit the previous rows.
  const visible =
    result?.request.scope === scope && result.request.query === query && result.request.api === api ? result : null;
  const pending = useRef<{ request: typeof request; controller: AbortController } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  // Only non-search picker reads are shared between openings. Never cache a query under an unknown grant.
  const pickerScope =
    scope && options.picker && !("q" in query) && host.scopeForResource?.(query.workspaceId ?? query.projectId);
  const pickerKey = pickerScope ? `history:picker:${JSON.stringify([scope, query])}` : null;
  const warm = !visible && pickerKey ? host.resources.peek<HistorySessionsResponse>(pickerKey) : null;
  const data = visible?.data ?? (warm && !warm.stale ? warm.data : null);
  const warmRows = useMemo(() => (!visible && data ? createHistoryRows()(data) : EMPTY_HISTORY_ROWS), [data, visible]);
  useEffect(() => {
    if (!scope) {
      setResult(null);
      return;
    }
    if (!api || hidden || settled) return;
    const saved = browse.current;
    if (remember && saved && JSON.stringify(saved.request.query) === JSON.stringify(query)) {
      setResult({ ...saved, request });
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const read = async () => {
      try {
        const first =
          "q" in query
            ? await api.search({ ...query, signal })
            : pickerKey
              ? await host.resources.read(pickerKey, (inner) => api.sessions({ ...query, signal: inner }), {
                  signal,
                  staleTimeMs: 15_000,
                  gcTimeMs: 15_000,
                  force: refreshNonce > 0 || Boolean(host.resources.peek(pickerKey)?.stale),
                })
              : await api.sessions({ ...query, signal });
        if (!signal.aborted) {
          const append = createHistoryRows();
          setResult({ request, first, data: first, collection: { append, rows: append(first) }, error: null });
        }
      } catch (error) {
        if (signal.aborted) return;
        if (pickerKey && isDenied(error)) {
          host.resources.invalidate(pickerKey, { hard: true, exact: true });
        }
        setResult({ request, first: null, data: null, error: formatUserError(error, t), denied: isDenied(error) });
      }
    };
    // A focus change or Strict Mode remount can retire this read in the same commit.
    queueMicrotask(() => {
      if (!signal.aborted) void read();
    });
    return () => controller.abort();
  }, [api, scope, hidden, settled, request, query, host, pickerKey, refreshNonce, t, remember]);

  useEffect(() => {
    setLoadingMore(false);
    if (hidden) return;
    return () => {
      if (pending.current?.request !== request) return;
      pending.current.controller.abort();
      pending.current = null;
    };
  }, [request, hidden]);

  const loadMore = useCallback(async () => {
    if (!api || hidden || !current?.collection || !data?.nextCursor || pending.current) return;
    const controller = new AbortController();
    pending.current = { request, controller };
    setLoadingMore(true);
    const { signal } = controller;
    const cursor = data.nextCursor;
    try {
      const next =
        "q" in query
          ? await api.search({ ...query, cursor, signal })
          : await api.sessions({ ...query, cursor, signal });
      if (signal.aborted) return;
      const { append } = current.collection;
      setResult({
        ...current,
        collection: { append, rows: append(next) },
        data: "hits" in data && "hits" in next ? { ...next, truncated: data.truncated || next.truncated } : next,
      });
    } catch (error) {
      if (signal.aborted) return;
      if (isDenied(error)) {
        if (pickerKey) host.resources.invalidate(pickerKey, { hard: true, exact: true });
        setResult({ request, first: null, data: null, error: formatUserError(error, t), denied: true });
      } else {
        overlays.toast(formatUserError(error, t), { kind: "err" });
      }
    } finally {
      if (pending.current?.controller === controller) {
        pending.current = null;
        setLoadingMore(false);
      }
    }
  }, [api, current, data, hidden, host, overlays, pickerKey, query, request, t]);

  const search = data && "hits" in data ? data : null;
  return {
    scope,
    denied: scope === null || current?.denied === true,
    first: visible?.first ?? (warm && !warm.stale ? warm.data : null),
    entries: visible?.collection?.rows ?? warmRows,
    hostStates: data?.hostStates ?? NO_HOSTS,
    totalCount: search?.totalHits ?? data?.facets.total ?? 0,
    nextCursor: data?.nextCursor ?? null,
    hint: search?.truncated
      ? search.shortQueryFallback
        ? "history.shortQueryLimited"
        : "history.searchLimited"
      : search?.shortQueryFallback
        ? "history.shortQueryHint"
        : null,
    loading: Boolean(api && scope && !settled),
    loadingMore,
    loadMore,
    error: scope ? (current?.error ?? null) : t("err.forbidden"),
  } as const;
}
