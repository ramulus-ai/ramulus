// Trackpad two-finger horizontal swipe controller for discrete prev/next paging
// across ImageStage (MediaPreview & ImageLightbox), PdfPreview, and OfficePreview.
// - Enforces horizontal dominance (`|deltaX| > |deltaY| * 1.15`) and ignores pinch (`ctrlKey`/`metaKey`).
// - Absorbs macOS / precision-touchpad momentum inertia tails so 1 flick = 1 clean flip,
//   while still allowing intentional reverse or sharply re-accelerated consecutive swipes.
// - Optionally streams damped visual follow offsets via `onProgress` for tactile rubber-band feedback.
import { type RefObject, useEffect, useRef } from "react";

export interface WheelSwipeOptions {
  onSwipe: (dir: -1 | 1) => void;
  onProgress?: ((offsetPx: number, interacting: boolean) => void) | undefined;
  /** Accumulated horizontal wheel pixels required to trigger a page flip. Defaults to 48px. */
  thresholdPx?: number | undefined;
  /** Minimum ms before a re-accelerated same-direction gesture can unlock an inertia tail. Defaults to 240ms. */
  cooldownMs?: number | undefined;
  /** Silence gap after which the gesture + momentum tail is considered finished. Defaults to 140ms. */
  idleResetMs?: number | undefined;
}

export interface WheelSwipeController {
  /** Processes a WheelEvent; returns true when horizontal swipe consumed and prevented default on the event. */
  handleWheel: (e: WheelEvent) => boolean;
  /** Clears any in-flight swipe accumulation and resets progress to 0. */
  reset: () => void;
  /** Disposes internal timers on unmount. */
  dispose: () => void;
}

const DEFAULT_THRESHOLD_PX = 48;
const DEFAULT_COOLDOWN_MS = 240;
const DEFAULT_IDLE_RESET_MS = 140;
const HORIZONTAL_DOMINANCE = 1.15;
const MAX_VISUAL_OFFSET_PX = 72;

function normalizeWheelDelta(delta: number, mode: number): number {
  if (mode === 1) return delta * 16;
  if (mode === 2) return delta * 120;
  return delta;
}

export function createWheelSwipeController({
  onSwipe,
  onProgress,
  thresholdPx = DEFAULT_THRESHOLD_PX,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  idleResetMs = DEFAULT_IDLE_RESET_MS,
}: WheelSwipeOptions): WheelSwipeController {
  let accumX = 0;
  let locked = false;
  let triggeredAt = 0;
  let triggeredDir: -1 | 0 | 1 = 0;
  let prevAbsDx = 0;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

  const clearIdle = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  };

  const reset = () => {
    clearIdle();
    const hadProgress = accumX !== 0;
    accumX = 0;
    locked = false;
    triggeredDir = 0;
    prevAbsDx = 0;
    if (hadProgress) onProgress?.(0, false);
  };

  const armIdle = () => {
    clearIdle();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      reset();
    }, idleResetMs);
  };

  const handleWheel = (e: WheelEvent): boolean => {
    if (e.ctrlKey || e.metaKey || e.deltaX === 0) return false;
    const dx = normalizeWheelDelta(e.deltaX, e.deltaMode);
    const dy = normalizeWheelDelta(e.deltaY, e.deltaMode);
    const absDx = Math.abs(dx);
    const absDy = Math.abs(dy);
    if (absDx <= absDy * HORIZONTAL_DOMINANCE) return false;

    e.preventDefault();
    armIdle();

    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    const dir: -1 | 1 = dx > 0 ? 1 : -1;

    if (locked) {
      const elapsed = now - triggeredAt;
      const reversed = dir !== triggeredDir && absDx >= 8 && elapsed >= 160;
      const reaccelerated = absDx > Math.max(14, prevAbsDx * 2.2) && elapsed >= cooldownMs;
      prevAbsDx = absDx;
      if (!reversed && !reaccelerated) {
        return true;
      }
      locked = false;
      accumX = 0;
    }

    accumX += dx;
    prevAbsDx = absDx;

    if (Math.abs(accumX) >= thresholdPx) {
      const swipeDir: -1 | 1 = accumX > 0 ? 1 : -1;
      locked = true;
      triggeredAt = now;
      triggeredDir = swipeDir;
      accumX = 0;
      onProgress?.(0, false);
      onSwipe(swipeDir);
      return true;
    }

    const visual = -Math.sign(accumX) * Math.min(MAX_VISUAL_OFFSET_PX, Math.abs(accumX) * 0.55);
    onProgress?.(visual, true);
    return true;
  };

  return {
    handleWheel,
    reset,
    dispose: reset,
  };
}

export function useWheelSwipe(
  ref: RefObject<HTMLElement | null>,
  {
    enabled,
    onSwipe,
    onProgress,
    thresholdPx,
    cooldownMs,
    idleResetMs,
    canSwipe,
  }: {
    enabled: boolean;
    onSwipe: (dir: -1 | 1) => void;
    onProgress?: ((offsetPx: number, interacting: boolean) => void) | undefined;
    thresholdPx?: number | undefined;
    cooldownMs?: number | undefined;
    idleResetMs?: number | undefined;
    canSwipe?: ((e: WheelEvent) => boolean) | undefined;
  },
): void {
  const onSwipeRef = useRef(onSwipe);
  onSwipeRef.current = onSwipe;
  const onProgressRef = useRef(onProgress);
  onProgressRef.current = onProgress;
  const canSwipeRef = useRef(canSwipe);
  canSwipeRef.current = canSwipe;

  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled) return;
    const ctrl = createWheelSwipeController({
      onSwipe: (dir) => onSwipeRef.current(dir),
      onProgress: (offset, interacting) => onProgressRef.current?.(offset, interacting),
      thresholdPx,
      cooldownMs,
      idleResetMs,
    });
    const onWheel = (e: WheelEvent) => {
      if (canSwipeRef.current && !canSwipeRef.current(e)) return;
      ctrl.handleWheel(e);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      el.removeEventListener("wheel", onWheel);
      ctrl.dispose();
    };
  }, [cooldownMs, enabled, idleResetMs, ref, thresholdPx]);
}
