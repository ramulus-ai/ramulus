import type { HostStore } from "@ramulus/client";
import { rememberCompanionMessagePrefetch } from "../companion/companion-message-prefetch.ts";
import { companionIdOfTabKey, isBorrowedWorkbenchTabKey } from "../companion/keys.ts";
import { keyType } from "../shell/api.ts";
import { prefetchWorkbenchTab } from "../workbench/model/file-preload.ts";

export type CompanionTabPrefetchPriority = "surface" | "hover" | "commit";
export type CompanionSurfacePreloader = (key: string) => Promise<void>;

const IDLE_PREWARM_DELAY_MS = 600;

function isDataSaverEnabled(): boolean {
  if (typeof navigator === "undefined") return false;
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  return Boolean(conn?.saveData || conn?.effectiveType === "2g" || conn?.effectiveType === "slow-2g");
}

function isWorkbenchTab(key: string): boolean {
  const type = keyType(key);
  return type === "file" || type === "diff" || type === "wtdiff" || isBorrowedWorkbenchTabKey(key);
}

/** Preloads one Companion surface and warms only the safe Talk tail on navigation intent. */
export function prefetchCompanionTab(
  host: HostStore,
  key: string,
  priority: CompanionTabPrefetchPriority,
  preloadSurface: CompanionSurfacePreloader,
): Promise<void> {
  if (!key) return Promise.resolve();
  if (isWorkbenchTab(key)) {
    prefetchWorkbenchTab(host, key, priority);
    return Promise.resolve();
  }

  const surface = preloadSurface(key).catch(() => undefined);
  if (priority !== "surface" && keyType(key) === "companion-talk") {
    const companionId = companionIdOfTabKey(key);
    if (companionId) {
      const read = host.prefetchCompanionMessages?.(companionId, priority === "commit" ? "commit" : "hover");
      if (read) rememberCompanionMessagePrefetch(host, companionId, null, Promise.resolve(read));
    }
  }
  return surface;
}

/** Warm nearby Companion tabs one at a time during idle time. Talk data remains store-guarded and bounded. */
export function scheduleAdjacentCompanionTabs(
  host: HostStore,
  keys: readonly string[],
  preloadSurface: CompanionSurfacePreloader,
): (() => void) | undefined {
  if (keys.length === 0 || typeof window === "undefined" || isDataSaverEnabled()) return undefined;
  const steps = keys.map((key) => () => prefetchCompanionTab(host, key, "hover", preloadSurface));
  let cancelled = false;
  let timer: number | undefined;
  let idle: number | undefined;

  const schedule = () => {
    if (cancelled || steps.length === 0) return;
    if (document.hidden) {
      document.addEventListener("visibilitychange", schedule, { once: true });
      return;
    }
    timer = window.setTimeout(() => {
      if (typeof window.requestIdleCallback === "function") {
        idle = window.requestIdleCallback(runNext, { timeout: 1500 });
      } else {
        runNext();
      }
    }, IDLE_PREWARM_DELAY_MS);
  };
  const runNext = () => {
    if (cancelled) return;
    if (document.hidden) return schedule();
    if (isDataSaverEnabled()) return;
    const task = steps.shift();
    if (task) void task().then(schedule, schedule);
  };

  schedule();
  return () => {
    cancelled = true;
    window.clearTimeout(timer);
    if (idle !== undefined) window.cancelIdleCallback?.(idle);
    document.removeEventListener("visibilitychange", schedule);
  };
}
