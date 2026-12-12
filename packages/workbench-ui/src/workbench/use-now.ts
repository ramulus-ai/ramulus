import { useEffect, useState, useSyncExternalStore } from "react";
import { useTabHidden } from "../shell/context.ts";

interface Clock {
  listeners: Set<(time: number) => void>;
  timer: ReturnType<typeof setInterval>;
}

const clocks = new Map<number, Clock>();
const visibilityListeners = new Set<() => void>();
const windowInactiveListeners = new Set<() => void>();
let windowInactiveState = false;

/** Minimum tick interval (ms) used by `useNow` when the window is visible but unfocused (e.g. second monitor). */
export const WINDOW_INACTIVE_TICK_FLOOR_MS = 15_000;

function readPageHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function onVisibilityChange(): void {
  for (const listener of visibilityListeners) listener();
}

function subscribePageHidden(listener: () => void): () => void {
  if (typeof document === "undefined") return () => {};
  if (visibilityListeners.size === 0) {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }
  visibilityListeners.add(listener);
  return () => {
    visibilityListeners.delete(listener);
    if (visibilityListeners.size === 0) {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
  };
}

export function isWindowInactive(): boolean {
  return windowInactiveState;
}

function readWindowInactive(): boolean {
  return windowInactiveState;
}

export function subscribeWindowInactive(listener: () => void): () => void {
  windowInactiveListeners.add(listener);
  return () => {
    windowInactiveListeners.delete(listener);
  };
}

/**
 * Marks the host window as inactive/unfocused (for example when sitting visible on a secondary monitor
 * while the user works in another app). Syncs `:root[data-window-inactive="true"]` so CSS pauses
 * infinite decorative animations and slows `useNow` clocks without losing live data updates.
 */
export function setWindowInactive(inactive: boolean): void {
  const next = Boolean(inactive);
  if (typeof document !== "undefined") {
    if (next) document.documentElement.dataset.windowInactive = "true";
    else delete document.documentElement.dataset.windowInactive;
  }
  if (windowInactiveState === next) return;
  windowInactiveState = next;
  for (const listener of windowInactiveListeners) listener();
}

/** Shared single-listener page visibility state (`true` while the OS window or browser tab is hidden). */
export function usePageHidden(): boolean {
  return useSyncExternalStore(subscribePageHidden, readPageHidden, () => false);
}

/** Shared window activity state (`true` while the OS window has been unfocused past the idle grace window). */
export function useWindowInactive(): boolean {
  return useSyncExternalStore(subscribeWindowInactive, readWindowInactive, () => false);
}

/**
 * Share elapsed-time ticks across visible views at the same cadence.
 * Automatically stops background timers whenever the enclosing tab OR the OS window is hidden,
 * slows sub-15s ticks while the window is unfocused, and immediately resynchronizes on return.
 */
export function useNow(active: boolean, ms = 1000): number {
  const tabHidden = useTabHidden();
  const pageHidden = usePageHidden();
  const windowInactive = useWindowInactive();
  const hidden = tabHidden || pageHidden;
  const effectiveMs = windowInactive && ms < WINDOW_INACTIVE_TICK_FLOOR_MS ? WINDOW_INACTIVE_TICK_FLOOR_MS : ms;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active || hidden) return;
    let clock = clocks.get(effectiveMs);
    if (!clock) {
      const listeners = new Set<(time: number) => void>();
      const timer = setInterval(() => {
        const time = Date.now();
        for (const update of listeners) update(time);
      }, effectiveMs);
      clock = { listeners, timer };
      clocks.set(effectiveMs, clock);
    }
    const { listeners, timer } = clock;
    listeners.add(setNow);
    setNow(Date.now());
    return () => {
      listeners.delete(setNow);
      if (listeners.size === 0) {
        clearInterval(timer);
        clocks.delete(effectiveMs);
      }
    };
  }, [active, effectiveMs, hidden]);
  return now;
}
