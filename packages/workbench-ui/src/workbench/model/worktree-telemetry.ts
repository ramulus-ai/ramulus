// Shared Repo-Family Worktree telemetry & 3-minute TTL coalesced PR status hooks.
import type { GitBranchListResult, GitPrStatusResult, Workspace, WorktreeEntry } from "@ramulus/core";
import { useEffect, useMemo } from "react";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";

const PR_STATUS_TTL_MS = 180_000;

/** Shared deduplicated Worktree Family inventory (real ahead/behind, dirty count, upstream, cached PR). */
export function useWorktreeFamilyTelemetry(ws: Workspace | null | undefined, enabled = true) {
  const host = useHostStore();
  const wsId = ws?.id ?? null;
  const repoKey = ws?.git?.repoKey ?? null;
  const connection = useHostTree((s) => (wsId ? (host.connectionForWorkspace?.(wsId) ?? s.connection) : s.connection));
  const live = connection === "live";
  const workspaceWorktrees = host.client.workspaceWorktrees;
  const canRead = Boolean(enabled && wsId && repoKey && !ws?.unavailable && workspaceWorktrees);
  const resourceKey = canRead ? `wt-family:${ws?.hostId ?? "local"}:${repoKey}` : null;
  const tags = useMemo(() => (repoKey ? ["worktrees", `worktrees:${repoKey}`] : ["worktrees"]), [repoKey]);

  const resource = useHostResource<WorktreeEntry[]>(
    host,
    resourceKey,
    (signal) => {
      if (!wsId || !workspaceWorktrees) return Promise.resolve([]);
      return workspaceWorktrees(wsId, signal);
    },
    { staleTimeMs: 30_000, tags, enabled: canRead && live },
  );

  const entry = useMemo(() => {
    if (!wsId || !resource.data) return null;
    return resource.data.find((item) => item.workspaceId === wsId || item.path === ws?.path) ?? null;
  }, [resource.data, ws?.path, wsId]);

  const unmanaged = useMemo(
    () => (resource.data ?? []).filter((item) => !item.registered && !item.prunable),
    [resource.data],
  );

  return {
    entries: resource.data ?? null,
    entry,
    unmanaged,
    loading: resource.loading,
    refreshing: resource.refreshing,
    error: resource.error,
    refresh: resource.refresh,
    live,
  };
}

/** Local & remote Git branches + exact default worktree directory preview for a Git Workspace. */
export function useWorkspaceGitBranches(ws: Workspace | null | undefined, enabled = true) {
  const host = useHostStore();
  const wsId = ws?.id ?? null;
  const gitBranches = host.client.gitBranches;
  const canRead = Boolean(enabled && wsId && ws?.git && !ws?.unavailable && gitBranches);
  const connection = useHostTree((s) => (wsId ? (host.connectionForWorkspace?.(wsId) ?? s.connection) : s.connection));
  const live = connection === "live";
  const tags = useMemo(() => (wsId ? ["changes", "worktrees", `changes:${wsId}`] : ["worktrees"]), [wsId]);

  return useHostResource<GitBranchListResult>(
    host,
    canRead ? `git-branches:${wsId}` : null,
    (signal) => {
      if (!wsId || !gitBranches) return Promise.reject(new Error("Git branches unavailable"));
      return gitBranches(wsId, signal);
    },
    { staleTimeMs: 15_000, tags, enabled: canRead && live },
  );
}

/**
 * Low-frequency PR status hook (Owner Locked Decision 5):
 * - Fetches immediately on open/mount, post-push, post-PR create, or manual refresh;
 * - While window is focused & Host is live, runs a coalesced 3-minute TTL refresh (Host batches per repo).
 */
export function useWorktreePrStatus(
  ws: Workspace | null | undefined,
  options?: { enabled?: boolean; backgroundPoll?: boolean },
) {
  const host = useHostStore();
  const wsId = ws?.id ?? null;
  const enabled = options?.enabled !== false;
  const backgroundPoll = options?.backgroundPoll !== false;
  const connection = useHostTree((s) => (wsId ? (host.connectionForWorkspace?.(wsId) ?? s.connection) : s.connection));
  const live = connection === "live";
  const gitPrStatus = host.client.gitPrStatus;
  const canRead = Boolean(enabled && wsId && ws?.git && !ws?.unavailable && gitPrStatus);
  const tags = useMemo(() => (wsId ? ["worktrees", `pr:${wsId}`] : ["worktrees"]), [wsId]);

  const resource = useHostResource<GitPrStatusResult>(
    host,
    canRead ? `git-pr:${wsId}` : null,
    (signal) => {
      if (!wsId || !gitPrStatus) return Promise.reject(new Error("Git PR status unavailable"));
      return gitPrStatus(wsId, { signal });
    },
    { staleTimeMs: PR_STATUS_TTL_MS, tags, enabled: canRead && live },
  );

  // Coalesced 3-minute low-frequency background refresh while document is visible & focused and Host is live.
  useEffect(() => {
    if (!canRead || !live || !backgroundPoll || typeof window === "undefined") return;
    const tick = () => {
      if (document.visibilityState === "visible" && document.hasFocus()) {
        void resource.refresh(false);
      }
    };
    const timer = window.setInterval(tick, PR_STATUS_TTL_MS);
    return () => window.clearInterval(timer);
  }, [backgroundPoll, canRead, live, resource.refresh]);

  const forceRefresh = async () => {
    if (!wsId || !host.client.gitPrStatus) return null;
    const fresh = await host.client.gitPrStatus(wsId, { refresh: true });
    void resource.refresh(true);
    return fresh;
  };

  return {
    data: resource.data,
    loading: resource.loading,
    refreshing: resource.refreshing,
    error: resource.error,
    refresh: resource.refresh,
    forceRefresh,
    live,
  };
}
