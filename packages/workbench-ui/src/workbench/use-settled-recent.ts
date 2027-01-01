// Calm re-ranking for the Workbench "Recent activity" (`recent`) Agent sort:
// live turns and status transitions can advance `agent.updatedAt` repeatedly across concurrent
// sessions, causing sidebar rows to reshuffle mid-scan or slide out from under the pointer.
// This hook snapshots timestamps on activation and seeds newly arrived Agents immediately,
// while coalescing `updatedAt` updates for existing Agents onto an unhurried throttle window
// (and pausing automatic re-ranks while the pointer hovers over the list).
import type { Agent } from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

/** Minimum interval between automatic re-ranks of existing Agents in `"recent"` sort mode. */
export const RECENT_SORT_REFRESH_MS = 30_000;
/** Brief grace delay after hover ends before flushing a due re-rank. */
export const RECENT_SORT_HOVER_RELEASE_MS = 600;

export interface SettledRecentOptions {
  /** Throttle interval for live `updatedAt` re-ranks (ms). */
  refreshMs?: number;
  /** Pause automatic re-ranking while true (e.g. pointer hovering over the sidebar tree). */
  paused?: boolean;
  /** Grace delay after `paused` turns false before flushing a due re-rank (ms). */
  hoverReleaseMs?: number;
}

export interface SettledRecentResult {
  /** Effective `updatedAt` map for `"recent"` sorting, or `undefined` when inactive. */
  timestamps: ReadonlyMap<string, number> | undefined;
  /** Immediately commits all live `agent.updatedAt` values (e.g. when re-selecting "Recent activity"). */
  flush: () => void;
  /** Imperatively pauses/resumes re-ranking (e.g. pointer hover) without triggering React re-renders. */
  setPaused: (paused: boolean) => void;
}

interface SettledSnapshot {
  active: boolean;
  map: Map<string, number>;
}

function snapshotTimestamps(agents: readonly Pick<Agent, "id" | "updatedAt">[]): Map<string, number> {
  const map = new Map<string, number>();
  for (const a of agents) map.set(a.id, a.updatedAt);
  return map;
}

export function useSettledRecentTimestamps(
  agents: readonly Pick<Agent, "id" | "updatedAt">[],
  active: boolean,
  options?: SettledRecentOptions,
): SettledRecentResult {
  const refreshMs = options?.refreshMs ?? RECENT_SORT_REFRESH_MS;
  const paused = Boolean(options?.paused);
  const hoverReleaseMs = options?.hoverReleaseMs ?? RECENT_SORT_HOVER_RELEASE_MS;

  const [settled, setSettled] = useState<SettledSnapshot>(() => ({
    active,
    map: active ? snapshotTimestamps(agents) : new Map(),
  }));

  const latestAgentsRef = useRef(agents);
  latestAgentsRef.current = agents;
  const activeRef = useRef(active);
  activeRef.current = active;
  const propPausedRef = useRef(paused);
  propPausedRef.current = paused;
  const imperativePausedRef = useRef(false);
  const refreshMsRef = useRef(refreshMs);
  refreshMsRef.current = refreshMs;
  const hoverReleaseMsRef = useRef(hoverReleaseMs);
  hoverReleaseMsRef.current = hoverReleaseMs;
  const dirtySinceRef = useRef<number | null>(null);
  const wasPausedRef = useRef(paused);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  let currentMap = settled.map;
  if (active) {
    let needsSync = !settled.active;
    if (!needsSync) {
      let seenCount = 0;
      const seen = new Set<string>();
      for (const a of agents) {
        if (seen.has(a.id)) continue;
        seen.add(a.id);
        seenCount += 1;
        if (!currentMap.has(a.id)) {
          needsSync = true;
          break;
        }
      }
      if (!needsSync && seenCount !== currentMap.size) {
        needsSync = true;
      }
    }
    if (needsSync) {
      const next = new Map<string, number>();
      for (const a of agents) {
        next.set(a.id, settled.active ? (currentMap.get(a.id) ?? a.updatedAt) : a.updatedAt);
      }
      currentMap = next;
      setSettled({ active: true, map: next });
    }
  } else if (settled.active) {
    currentMap = new Map();
    setSettled({ active: false, map: currentMap });
  }

  const hasDrift = useMemo(() => {
    if (!active) return false;
    for (const a of agents) {
      const prev = currentMap.get(a.id);
      if (prev !== undefined && prev !== a.updatedAt) return true;
    }
    return false;
  }, [active, agents, currentMap]);

  const hasDriftRef = useRef(hasDrift);
  hasDriftRef.current = hasDrift;

  const scheduleTimer = useCallback(
    (justUnpaused: boolean, isActive: boolean, drifted: boolean, intervalMs: number, releaseMs: number) => {
      clearTimer();
      if (!isActive || !drifted) {
        dirtySinceRef.current = null;
        return;
      }
      const now = Date.now();
      if (dirtySinceRef.current === null) {
        dirtySinceRef.current = now;
      }
      if (propPausedRef.current || imperativePausedRef.current) return;

      const elapsed = now - dirtySinceRef.current;
      const remaining = Math.max(0, intervalMs - elapsed);
      const delay = justUnpaused ? Math.max(remaining, releaseMs) : remaining;

      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        dirtySinceRef.current = null;
        setSettled((prev) => (prev.active ? { active: true, map: snapshotTimestamps(latestAgentsRef.current) } : prev));
      }, delay);
    },
    [clearTimer],
  );

  const flush = useCallback(() => {
    clearTimer();
    dirtySinceRef.current = null;
    setSettled((prev) => (prev.active ? { active: true, map: snapshotTimestamps(latestAgentsRef.current) } : prev));
  }, [clearTimer]);

  const setPaused = useCallback(
    (nextPaused: boolean) => {
      if (imperativePausedRef.current === nextPaused) return;
      const prevCombined = propPausedRef.current || imperativePausedRef.current;
      imperativePausedRef.current = nextPaused;
      const nextCombined = propPausedRef.current || imperativePausedRef.current;
      wasPausedRef.current = nextCombined;
      scheduleTimer(
        prevCombined && !nextCombined,
        activeRef.current,
        hasDriftRef.current,
        refreshMsRef.current,
        hoverReleaseMsRef.current,
      );
    },
    [scheduleTimer],
  );

  useEffect(() => {
    const combinedPaused = paused || imperativePausedRef.current;
    const justUnpaused = wasPausedRef.current && !combinedPaused;
    wasPausedRef.current = combinedPaused;
    scheduleTimer(justUnpaused, active, hasDrift, refreshMs, hoverReleaseMs);
    return clearTimer;
  }, [active, hasDrift, paused, refreshMs, hoverReleaseMs, scheduleTimer, clearTimer]);

  return {
    timestamps: active ? currentMap : undefined,
    flush,
    setPaused,
  };
}
