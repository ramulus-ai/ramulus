import type { HostStore } from "@ramulus/client";
import { prefetchCompanionTalk } from "../companion/companion-message-prefetch.ts";
import { companionIdOfTabKey, isBorrowedWorkbenchTabKey } from "../companion/keys.ts";
import { keyType } from "../shell/api.ts";
import { isDataSaverEnabled, prefetchWorkbenchTab, scheduleIdleSteps } from "../workbench/model/file-preload.ts";

export type CompanionTabPrefetchPriority = "surface" | "hover" | "commit";
export type CompanionSurfacePreloader = (key: string) => Promise<void>;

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
    if (companionId) void prefetchCompanionTalk(host, companionId, priority);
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
  return scheduleIdleSteps(
    // A Talk can prepare its messages while the other panels only need code.
    [...keys]
      .sort((a, b) => Number(keyType(b) === "companion-talk") - Number(keyType(a) === "companion-talk"))
      .map(
        (key) => () =>
          prefetchCompanionTab(host, key, keyType(key) === "companion-talk" ? "hover" : "surface", preloadSurface),
      ),
    undefined,
    220,
  );
}
