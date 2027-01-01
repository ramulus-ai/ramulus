import type { AgentSoftwareClient, AgentSoftwareUpdateAllResult, HostSourceSummary, HostStore } from "@ramulus/client";
import type { AgentSoftwareExecutor, AgentSoftwareRequest, AgentSoftwareStatus, Host } from "@ramulus/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../../errors.ts";
import type { PlatformKind } from "../../platform.ts";
import { isItemRejection } from "../use-install-batch.ts";

export function canManageAgentSoftware(
  platform: PlatformKind,
  host: Host["kind"] | undefined,
  baseUrl: string,
  source?: HostSourceSummary,
  stepUpElevated?: boolean,
): boolean {
  if (source?.capabilities) {
    return source.capabilities.includes("admin");
  }
  if (baseUrl === "fixture://synthetic") return true;
  if (source && !source.local) {
    return false;
  }
  if (platform === "web" && stepUpElevated) {
    return true;
  }
  if (platform === "desktop" && (host === "local" || !host)) {
    try {
      const url = new URL(baseUrl);
      return (
        url.origin === baseUrl &&
        (url.protocol === "http:" || url.protocol === "https:") &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      );
    } catch {
      return false;
    }
  }
  return false;
}

export function canManageAgentAuth(
  platform: PlatformKind,
  host: Host["kind"] | undefined,
  baseUrl: string,
  source?: HostSourceSummary,
  stepUpElevated?: boolean,
): boolean {
  if (source?.capabilities) {
    return source.capabilities.includes("admin");
  }
  if (baseUrl === "fixture://synthetic") return true;
  if (source && !source.local) {
    return false;
  }
  return canManageAgentSoftware(platform, host, baseUrl, source, stepUpElevated);
}

type BusyPhase = "checking" | "resolving" | "downloading" | "installing" | "verifying" | "activating" | "cancelling";

const BUSY_PHASES = new Set<string>([
  "checking",
  "resolving",
  "downloading",
  "installing",
  "verifying",
  "activating",
  "cancelling",
]);

export function softwareBusy(status: AgentSoftwareStatus): status is AgentSoftwareStatus & { phase: BusyPhase } {
  return BUSY_PHASES.has(status.phase);
}

export function softwareCancellation(
  status: AgentSoftwareStatus,
): Extract<AgentSoftwareRequest, { action: "cancel" }> | null {
  if (status.phase === "queued_until_idle" && status.operationId) {
    return { action: "cancel", operationId: status.operationId };
  }
  return status.operationId &&
    ["checking", "resolving", "downloading", "installing", "verifying"].includes(status.phase)
    ? { action: "cancel", operationId: status.operationId }
    : null;
}

interface UpdateBatch {
  targets: readonly AgentSoftwareStatus[];
  result: AgentSoftwareUpdateAllResult | null;
}

// Update All acknowledges the first wave. Later waves and final outcomes arrive
// through the same software statuses as individual updates.
export function summarizeUpdateBatch(batch: UpdateBatch | null, statuses: ReadonlyMap<string, AgentSoftwareStatus>) {
  if (!batch) return null;
  const { targets, result } = batch;
  let progress: number | null = null;
  const counts = { updated: 0, queued: 0, failed: 0, cancelled: 0, skipped: 0, running: 0 };
  for (const target of targets) {
    const id = target.executor;
    const status = statuses.get(id);
    if (result?.skipped.includes(id)) {
      counts.skipped++;
    } else if (
      status?.operation === "update" &&
      (target.operation !== "update" || status.operationId !== target.operationId || status.phase !== target.phase)
    ) {
      if (status.phase === "complete") counts.updated++;
      else if (status.phase === "queued_until_idle") counts.queued++;
      else if (status.phase === "failed" || status.phase === "cancelled") counts[status.phase]++;
      else if (softwareBusy(status)) {
        counts.running++;
        if (targets.length === 1) progress = status.progress;
      }
    } else if (result?.queued.includes(id) && status?.operationId === target.operationId) {
      counts.queued++;
    } else if (result?.started.includes(id) && status?.operationId === target.operationId) {
      counts.running++;
    }
  }
  const busy = !result || counts.running > 0;
  // The Host may still start another wave. Don't count unchanged rows as successful or explicitly skipped.
  const unconfirmed =
    targets.length - counts.updated - counts.queued - counts.failed - counts.cancelled - counts.skipped;
  return { ...counts, progress, busy, total: targets.length, unconfirmed: busy ? 0 : unconfirmed };
}

interface SoftwareView {
  statuses: AgentSoftwareStatus[] | null;
  streamAtRead?: readonly AgentSoftwareStatus[] | undefined;
  listError: string | null;
  errors: Partial<Record<AgentSoftwareExecutor, string>>;
  pending: Set<AgentSoftwareExecutor>;
  checkingAll: boolean;
  batch: UpdateBatch | null;
  reconciling: boolean;
}

const initialView: SoftwareView = {
  statuses: null,
  listError: null,
  errors: {},
  pending: new Set(),
  checkingAll: false,
  batch: null,
  reconciling: false,
};
const FALLBACK_POLL_INTERVAL_MS = 2_500;
const RECONCILE_POLL_INTERVAL_MS = 900;
const SOFTWARE_CACHE_STALE_MS = 15_000;

interface SoftwareSession {
  refresh(force?: boolean): Promise<void>;
  checkAll(): Promise<void>;
  updateAll(targets: readonly AgentSoftwareStatus[]): Promise<void>;
  request(
    executor: AgentSoftwareExecutor,
    request: AgentSoftwareRequest,
  ): Promise<AgentSoftwareStatus | null | undefined>;
}

export interface UseAgentSoftwareOptions {
  host?: HostStore | undefined;
  cacheKey?: string | undefined;
  /** When true (SSE connection === "live"), busy HTTP polling is disabled in favor of live SSE updates. */
  liveStreamActive?: boolean | undefined;
}

export function useAgentSoftware(
  client: AgentSoftwareClient | undefined,
  connected: boolean,
  liveStreamStatuses?: readonly AgentSoftwareStatus[],
  options?: UseAgentSoftwareOptions,
) {
  const host = options?.host;
  const cacheKey = options?.cacheKey;
  const liveStreamActive = Boolean(options?.liveStreamActive);
  const liveStreamActiveRef = useRef(liveStreamActive);
  liveStreamActiveRef.current = liveStreamActive;
  const streamRef = useRef(liveStreamStatuses);
  streamRef.current = liveStreamStatuses;

  const [view, setView] = useState<SoftwareView>(() => {
    const cached =
      client && connected && host && cacheKey ? host.resources.peek<AgentSoftwareStatus[]>(cacheKey)?.data : null;
    return cached ? { ...initialView, statuses: cached } : initialView;
  });
  const session = useRef<SoftwareSession>(null);

  useEffect(() => {
    if (!client || !connected) {
      setView(initialView);
      return;
    }
    const cached = host && cacheKey ? (host.resources.peek<AgentSoftwareStatus[]>(cacheKey)?.data ?? null) : null;
    const seeded: SoftwareView = cached ? { ...initialView, statuses: cached } : initialView;
    setView(seeded);

    const lifetime = new AbortController();
    let current = seeded;
    let read: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const primeCache = (statuses: AgentSoftwareStatus[]) => {
      if (host && cacheKey) {
        host.resources.prime(cacheKey, statuses, { staleTimeMs: SOFTWARE_CACHE_STALE_MS, tags: ["agentSoftware"] });
      }
    };

    const publish = (patch: Partial<SoftwareView>) => {
      current = { ...current, ...patch };
      setView(current);
    };

    const scheduleFallbackPoll = () => {
      clearTimeout(timer);
      if (lifetime.signal.aborted) return;
      if (current.reconciling) {
        timer = setTimeout(() => void refresh(true), RECONCILE_POLL_INTERVAL_MS);
      } else if (!liveStreamActiveRef.current && current.statuses?.some(softwareBusy)) {
        // Fallback polling only runs when SSE live updates are unavailable.
        timer = setTimeout(() => void refresh(true), FALLBACK_POLL_INTERVAL_MS);
      }
    };

    const refresh = async (force = false) => {
      if (read || current.pending.size || lifetime.signal.aborted) return;
      clearTimeout(timer);
      const controller = new AbortController();
      const streamAtRead = force ? streamRef.current : undefined;
      read = controller;
      try {
        const statuses =
          host && cacheKey
            ? await host.resources.read(cacheKey, (sig) => client.list(sig), {
                staleTimeMs: SOFTWARE_CACHE_STALE_MS,
                tags: ["agentSoftware"],
                force,
                signal: controller.signal,
              })
            : await client.list(controller.signal);
        if (!controller.signal.aborted) {
          publish({ statuses, streamAtRead, listError: null, reconciling: false });
        }
      } catch (error) {
        if (!controller.signal.aborted) publish({ listError: formatUserError(error) });
      } finally {
        if (read === controller) {
          read = null;
          scheduleFallbackPoll();
        }
      }
    };

    session.current = {
      refresh,
      async checkAll() {
        if (current.checkingAll || lifetime.signal.aborted) return;
        publish({ checkingAll: true, listError: null, batch: null });
        try {
          const statuses = await client.checkAll(lifetime.signal);
          if (!lifetime.signal.aborted) {
            primeCache(statuses);
            publish({ statuses, listError: null });
          }
        } catch (error) {
          if (!lifetime.signal.aborted) {
            publish({ listError: formatUserError(error) });
          }
        } finally {
          if (!lifetime.signal.aborted) publish({ checkingAll: false });
        }
      },
      async updateAll(targets) {
        if (!targets.length || current.batch?.result === null || lifetime.signal.aborted) return;
        read?.abort();
        read = null;
        publish({ batch: { targets, result: null }, listError: null });
        try {
          const result = await client.updateAll(lifetime.signal);
          if (lifetime.signal.aborted) return;
          publish({ batch: { targets, result } });
          void refresh(true);
        } catch (error) {
          if (!lifetime.signal.aborted) {
            publish({ batch: null, listError: formatUserError(error) });
          }
        }
      },
      async request(executor, request) {
        if (current.pending.has(executor) || lifetime.signal.aborted) return;
        clearTimeout(timer);
        read?.abort();
        read = null;
        const streamBefore = streamRef.current?.find((item) => item.executor === executor);
        const nextPending = new Set(current.pending);
        nextPending.add(executor);
        const newOperation = request.action !== "cancel" && current.batch?.targets.some((s) => s.executor === executor);
        publish({
          pending: nextPending,
          errors: { ...current.errors, [executor]: undefined },
          ...(newOperation ? { batch: null } : {}),
        });
        try {
          const result = await client.request(executor, request, lifetime.signal);
          if (lifetime.signal.aborted) return;
          const prev = current.statuses ?? [];
          const exists = prev.some((item) => item.executor === executor);
          const statuses = exists
            ? prev.map((item) => (item.executor === executor ? result : item))
            : [...prev, result];
          primeCache(statuses);
          // Ignore the pre-admission event for this executor only. Other parallel
          // installers may have emitted newer events while the request was in flight.
          const streamAtRead = current.streamAtRead?.filter((item) => item.executor !== executor) ?? [];
          if (streamBefore) streamAtRead.push(streamBefore);
          publish({ statuses, streamAtRead });
          return result;
        } catch (error) {
          if (lifetime.signal.aborted) return;
          const rejected = isItemRejection(error);
          publish({
            errors: { ...current.errors, [executor]: formatUserError(error) },
            reconciling: current.reconciling || !rejected,
          });
          if (rejected) return null;
        } finally {
          if (!lifetime.signal.aborted) {
            const cleaned = new Set(current.pending);
            cleaned.delete(executor);
            publish({ pending: cleaned });
            if (!cleaned.size) void refresh(true);
          }
        }
      },
    };
    void refresh(false);

    return () => {
      session.current = null;
      lifetime.abort();
      clearTimeout(timer);
      read?.abort();
      read = null;
    };
  }, [client, connected, host, cacheKey]);

  // Merge ephemeral SSE status updates seamlessly over fetched statuses for real-time ring progress.
  const mergedStatuses = useMemo(() => {
    const base = view.statuses;
    if (!liveStreamStatuses?.length) return base;
    if (!base) return [...liveStreamStatuses];
    const map = new Map(base.map((s) => [s.executor, s]));
    for (const ev of liveStreamStatuses) {
      // A forced read supersedes the retained SSE rows it started with, never events received during the read.
      if (view.streamAtRead?.includes(ev)) continue;
      map.set(ev.executor, ev);
    }
    return [...map.values()];
  }, [view.statuses, view.streamAtRead, liveStreamStatuses]);

  // Keep SWR cache warm with live SSE software updates so reopening Settings renders instantaneously.
  useEffect(() => {
    if (!client || !connected || !host || !cacheKey || !liveStreamStatuses?.length || !mergedStatuses?.length) return;
    host.resources.prime(cacheKey, mergedStatuses, { staleTimeMs: SOFTWARE_CACHE_STALE_MS, tags: ["agentSoftware"] });
  }, [client, connected, host, cacheKey, liveStreamStatuses, mergedStatuses]);

  return {
    ...(client && connected ? view : initialView),
    statuses: client && connected ? mergedStatuses : null,
    pendingSet: client && connected ? view.pending : initialView.pending,
    pending: client && connected ? ([...view.pending][0] ?? null) : null,
    refresh: () => session.current?.refresh(true),
    checkAll: () => session.current?.checkAll(),
    updateAll: (targets: readonly AgentSoftwareStatus[]) => session.current?.updateAll(targets),
    request: (executor: AgentSoftwareExecutor, request: AgentSoftwareRequest) =>
      session.current?.request(executor, request),
  };
}
