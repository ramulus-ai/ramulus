// Reusable multi-touch viewport zoom & pan gesture hook for DesignCanvas, ImageStage, PdfPreview, and GraphView.
// - Tracks active pointers in a `Map<number, { x, y }>` for continuous focal-point 2-finger pinch zoom & pan.
// - Supports 1-finger pan (when zoomed or `allowPanAtBase`), custom 280ms pointer double-tap toggle zoom centered
//   on the tap coordinate, exponential cursor-anchored wheel zoom, optional zero-rerender 120fps live rAF transforms,
//   custom transform clamping, and optional base-scale swipe / pull-dismiss hooks.
// - Enforces strict `onPointerCancel` reset that NEVER emits click, double-tap, swipe, or dismiss.
import { type PointerEvent as RPointerEvent, useCallback, useEffect, useRef, useState } from "react";

export interface ViewportTransform {
  scale: number;
  x: number;
  y: number;
}

export interface UseViewportZoomPanOptions {
  minScale?: number;
  maxScale?: number;
  baseScale?: number;
  doubleTapScale?: number;
  doubleTapMs?: number;
  doubleTapDistancePx?: number;
  value?: ViewportTransform;
  initial?: Partial<ViewportTransform>;
  onChange?: (next: ViewportTransform) => void;
  /** High-frequency imperative transform hook called via coalesced rAF during active gestures and on settle. */
  onLiveTransform?: (next: ViewportTransform, meta: { interacting: boolean }) => void;
  /** Optional bounds clamp applied to every transform update before emission/commit. */
  clampTransform?: (next: ViewportTransform) => ViewportTransform;
  /**
   * When true, active pointermove / pinch / wheel gestures update `transformRef` and call `onLiveTransform`
   * in a single coalesced rAF without triggering React state updates on every event, committing to React
   * state once on gesture settle (`pointerup` / `pointercancel` / debounced wheel settle / `zoomAt` / `reset`).
   */
  deferStateDuringGesture?: boolean;
  /** Allow 1-finger pan even when at or below `baseScale` (e.g. DesignCanvas / GraphView). */
  allowPanAtBase?: boolean;
  /** Allow primary-button mouse drag panning. Defaults to true. */
  enableMousePan?: boolean;
  onSingleTap?: (pt: { x: number; y: number }) => void;
  /** Optional custom handler overriding the built-in double-tap zoom toggle. */
  onDoubleTap?: (pt: { x: number; y: number }) => void;
  onSwipe?: (dir: -1 | 1) => void;
  /** High-frequency imperative horizontal swipe preview offset in px while dragging at base scale. */
  onSwipeProgress?: (dx: number, meta: { interacting: boolean }) => void;
  onPullDismiss?: () => void;
  disabled?: boolean;
}

export interface UseViewportZoomPanResult {
  transform: ViewportTransform;
  dragging: boolean;
  pinching: boolean;
  pullY: number;
  setTransform: (next: ViewportTransform) => void;
  zoomAt: (nextScale: number, focalX: number, focalY: number) => void;
  zoomByWheel: (deltaY: number, focalX: number, focalY: number, opts?: { ctrlKey?: boolean }) => void;
  panByWheel: (deltaX: number, deltaY: number) => void;
  reset: () => void;
  onPointerDown: (e: RPointerEvent<HTMLElement>) => void;
  onPointerMove: (e: RPointerEvent<HTMLElement>) => void;
  onPointerUp: (e: RPointerEvent<HTMLElement>) => void;
  onPointerCancel: (e: RPointerEvent<HTMLElement>) => void;
}

const TAP_MOVE_SLOP_PX = 10;
const SWIPE_THRESHOLD_PX = 56;
const SWIPE_FLICK_MIN_PX = 32;
const SWIPE_FLICK_VELOCITY = 0.45;
const PULL_DISMISS_THRESHOLD_PX = 96;
const WHEEL_SETTLE_MS = 120;
const WHEEL_CTRL_MAX_DELTA = 40;
const WHEEL_CTRL_SENSITIVITY = 0.0075;
const WHEEL_PLAIN_MAX_DELTA = 120;
const WHEEL_PLAIN_SENSITIVITY = 0.0025;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function eventTime(e: RPointerEvent): number {
  return e.timeStamp && e.timeStamp > 0 ? e.timeStamp : performance.now();
}

function toLocalPoint(
  e: RPointerEvent<HTMLElement>,
  cachedRect?: { left: number; top: number } | null,
): { x: number; y: number } {
  const rect = cachedRect ?? e.currentTarget.getBoundingClientRect();
  return {
    x: e.clientX - rect.left,
    y: e.clientY - rect.top,
  };
}

interface PinchSnapshot {
  dist: number;
  midX: number;
  midY: number;
  transform: ViewportTransform;
}

interface SingleGesture {
  pointerId: number;
  startClientX: number;
  startClientY: number;
  startLocalX: number;
  startLocalY: number;
  startTime: number;
  startTransform: ViewportTransform;
  mode: "pan" | "swipe-or-tap";
  axis: "undecided" | "x" | "y";
  moved: boolean;
}

export function useViewportZoomPan({
  minScale = 0.5,
  maxScale = 4,
  baseScale = 1,
  doubleTapScale = 2,
  doubleTapMs = 280,
  doubleTapDistancePx = 28,
  value,
  initial,
  onChange,
  onLiveTransform,
  clampTransform,
  deferStateDuringGesture = false,
  allowPanAtBase = false,
  enableMousePan = true,
  onSingleTap,
  onDoubleTap,
  onSwipe,
  onSwipeProgress,
  onPullDismiss,
  disabled = false,
}: UseViewportZoomPanOptions = {}): UseViewportZoomPanResult {
  const [internal, setInternal] = useState<ViewportTransform>(() => ({
    scale: clamp(initial?.scale ?? baseScale, minScale, maxScale),
    x: initial?.x ?? 0,
    y: initial?.y ?? 0,
  }));
  const [dragging, setDragging] = useState(false);
  const [pinching, setPinching] = useState(false);
  const [pullY, setPullY] = useState(0);

  const transform = value ?? internal;
  const gestureDirtyRef = useRef(false);
  const transformRef = useRef<ViewportTransform>(transform);
  if (value !== undefined && !gestureDirtyRef.current) {
    transformRef.current = value;
  }

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onLiveTransformRef = useRef(onLiveTransform);
  onLiveTransformRef.current = onLiveTransform;
  const clampTransformRef = useRef(clampTransform);
  clampTransformRef.current = clampTransform;
  const deferRef = useRef(deferStateDuringGesture);
  deferRef.current = deferStateDuringGesture;
  const onSingleTapRef = useRef(onSingleTap);
  onSingleTapRef.current = onSingleTap;
  const onDoubleTapRef = useRef(onDoubleTap);
  onDoubleTapRef.current = onDoubleTap;
  const onSwipeRef = useRef(onSwipe);
  onSwipeRef.current = onSwipe;
  const onSwipeProgressRef = useRef(onSwipeProgress);
  onSwipeProgressRef.current = onSwipeProgress;
  const onPullDismissRef = useRef(onPullDismiss);
  onPullDismissRef.current = onPullDismiss;

  // Multi-touch pointer map keyed by pointerId, storing local viewport coordinates.
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const boundsRef = useRef<{ left: number; top: number } | null>(null);
  const pinchRef = useRef<PinchSnapshot | null>(null);
  const singleRef = useRef<SingleGesture | null>(null);
  const multiTouchSessionRef = useRef(false);
  const lastTapRef = useRef<{ x: number; y: number; time: number } | null>(null);

  // Coalesced rAF live transform & wheel settle debounce handles.
  const rafIdRef = useRef<number | null>(null);
  const pendingLiveRef = useRef<ViewportTransform | null>(null);
  const wheelSettleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelPendingRaf = useCallback(() => {
    if (rafIdRef.current !== null) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafIdRef.current);
      }
      rafIdRef.current = null;
    }
    pendingLiveRef.current = null;
  }, []);

  const clearWheelTimer = useCallback(() => {
    if (wheelSettleTimerRef.current !== null) {
      clearTimeout(wheelSettleTimerRef.current);
      wheelSettleTimerRef.current = null;
    }
  }, []);

  useEffect(
    () => () => {
      cancelPendingRaf();
      clearWheelTimer();
    },
    [cancelPendingRaf, clearWheelTimer],
  );

  const normalize = useCallback(
    (next: ViewportTransform): ViewportTransform => {
      const scaled: ViewportTransform = {
        scale: clamp(next.scale, minScale, maxScale),
        x: next.x,
        y: next.y,
      };
      if (!clampTransformRef.current) return scaled;
      const clamped = clampTransformRef.current(scaled);
      return {
        scale: clamp(clamped.scale, minScale, maxScale),
        x: clamped.x,
        y: clamped.y,
      };
    },
    [minScale, maxScale],
  );

  const commit = useCallback(
    (next: ViewportTransform) => {
      cancelPendingRaf();
      clearWheelTimer();
      const clamped = normalize(next);
      transformRef.current = clamped;
      gestureDirtyRef.current = false;
      if (value === undefined) {
        setInternal(clamped);
      }
      onLiveTransformRef.current?.(clamped, { interacting: false });
      onChangeRef.current?.(clamped);
    },
    [cancelPendingRaf, clearWheelTimer, normalize, value],
  );

  const scheduleLive = useCallback(
    (next: ViewportTransform) => {
      const clamped = normalize(next);
      transformRef.current = clamped;
      if (!deferRef.current) {
        gestureDirtyRef.current = false;
        if (value === undefined) {
          setInternal(clamped);
        }
        onLiveTransformRef.current?.(clamped, { interacting: true });
        onChangeRef.current?.(clamped);
        return;
      }
      gestureDirtyRef.current = true;
      pendingLiveRef.current = clamped;
      if (rafIdRef.current === null) {
        if (typeof requestAnimationFrame === "function") {
          rafIdRef.current = requestAnimationFrame(() => {
            rafIdRef.current = null;
            const latest = pendingLiveRef.current;
            pendingLiveRef.current = null;
            if (latest) {
              onLiveTransformRef.current?.(latest, { interacting: true });
            }
          });
        } else {
          const latest = pendingLiveRef.current;
          pendingLiveRef.current = null;
          if (latest) {
            onLiveTransformRef.current?.(latest, { interacting: true });
          }
        }
      }
    },
    [normalize, value],
  );

  const scheduleWheelSettle = useCallback(() => {
    clearWheelTimer();
    wheelSettleTimerRef.current = setTimeout(() => {
      wheelSettleTimerRef.current = null;
      if (gestureDirtyRef.current) {
        commit(transformRef.current);
      } else {
        onLiveTransformRef.current?.(transformRef.current, { interacting: false });
      }
    }, WHEEL_SETTLE_MS);
  }, [clearWheelTimer, commit]);

  const zoomAt = useCallback(
    (nextScale: number, focalX: number, focalY: number) => {
      const cur = transformRef.current;
      const targetScale = clamp(nextScale, minScale, maxScale);
      const safeCurScale = cur.scale > 0 ? cur.scale : 1;
      const contentX = (focalX - cur.x) / safeCurScale;
      const contentY = (focalY - cur.y) / safeCurScale;
      commit({
        scale: targetScale,
        x: focalX - contentX * targetScale,
        y: focalY - contentY * targetScale,
      });
    },
    [minScale, maxScale, commit],
  );

  const zoomByWheel = useCallback(
    (deltaY: number, focalX: number, focalY: number, opts?: { ctrlKey?: boolean }) => {
      if (disabled || !Number.isFinite(deltaY) || deltaY === 0) return;
      const isCtrl = Boolean(opts?.ctrlKey);
      const clampedDelta = isCtrl
        ? clamp(deltaY, -WHEEL_CTRL_MAX_DELTA, WHEEL_CTRL_MAX_DELTA)
        : clamp(deltaY, -WHEEL_PLAIN_MAX_DELTA, WHEEL_PLAIN_MAX_DELTA);
      const sensitivity = isCtrl ? WHEEL_CTRL_SENSITIVITY : WHEEL_PLAIN_SENSITIVITY;
      const factor = Math.exp(-clampedDelta * sensitivity);

      const cur = transformRef.current;
      const targetScale = clamp(cur.scale * factor, minScale, maxScale);
      const safeCurScale = cur.scale > 0 ? cur.scale : 1;
      const contentX = (focalX - cur.x) / safeCurScale;
      const contentY = (focalY - cur.y) / safeCurScale;
      const next: ViewportTransform = {
        scale: targetScale,
        x: focalX - contentX * targetScale,
        y: focalY - contentY * targetScale,
      };

      if (deferRef.current) {
        scheduleLive(next);
        scheduleWheelSettle();
      } else {
        commit(next);
      }
    },
    [disabled, minScale, maxScale, scheduleLive, scheduleWheelSettle, commit],
  );

  const panByWheel = useCallback(
    (deltaX: number, deltaY: number) => {
      if (disabled || (!Number.isFinite(deltaX) && !Number.isFinite(deltaY))) return;
      if (deltaX === 0 && deltaY === 0) return;
      const cur = transformRef.current;
      const next: ViewportTransform = {
        scale: cur.scale,
        x: cur.x + deltaX,
        y: cur.y + deltaY,
      };
      if (deferRef.current) {
        scheduleLive(next);
        scheduleWheelSettle();
      } else {
        commit(next);
      }
    },
    [disabled, scheduleLive, scheduleWheelSettle, commit],
  );

  const reset = useCallback(() => {
    commit({ scale: clamp(baseScale, minScale, maxScale), x: 0, y: 0 });
  }, [baseScale, minScale, maxScale, commit]);

  const startPinchFromMap = useCallback(() => {
    const entries = [...pointersRef.current.values()];
    const p0 = entries[0];
    const p1 = entries[1];
    if (!p0 || !p1) return;
    clearWheelTimer();
    const dist = Math.hypot(p1.x - p0.x, p1.y - p0.y);
    pinchRef.current = {
      dist: Math.max(1, dist),
      midX: (p0.x + p1.x) / 2,
      midY: (p0.y + p1.y) / 2,
      transform: { ...transformRef.current },
    };
    singleRef.current = null;
    multiTouchSessionRef.current = true;
    lastTapRef.current = null;
    onSwipeProgressRef.current?.(0, { interacting: false });
    setPullY(0);
    setDragging(false);
    setPinching(true);
  }, [clearWheelTimer]);

  const canSinglePan = useCallback(
    (scale: number): boolean => allowPanAtBase || scale > baseScale + 0.02,
    [allowPanAtBase, baseScale],
  );

  const onPointerDown = useCallback(
    (e: RPointerEvent<HTMLElement>) => {
      if (disabled) return;
      if (e.pointerType === "mouse") {
        if (!enableMousePan || e.button !== 0) return;
      }

      clearWheelTimer();
      const rect = e.currentTarget.getBoundingClientRect();
      boundsRef.current = { left: rect.left, top: rect.top };
      const local = toLocalPoint(e, boundsRef.current);
      pointersRef.current.set(e.pointerId, local);

      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Synthetic events in tests may not support pointer capture
      }

      if (pointersRef.current.size >= 2) {
        startPinchFromMap();
        return;
      }

      multiTouchSessionRef.current = false;
      const cur = transformRef.current;
      const mode: SingleGesture["mode"] = canSinglePan(cur.scale) ? "pan" : "swipe-or-tap";
      singleRef.current = {
        pointerId: e.pointerId,
        startClientX: e.clientX,
        startClientY: e.clientY,
        startLocalX: local.x,
        startLocalY: local.y,
        startTime: eventTime(e),
        startTransform: { ...cur },
        mode,
        axis: "undecided",
        moved: false,
      };
      if (mode === "pan") setDragging(true);
    },
    [disabled, enableMousePan, clearWheelTimer, startPinchFromMap, canSinglePan],
  );

  const onPointerMove = useCallback(
    (e: RPointerEvent<HTMLElement>) => {
      if (disabled) return;
      if (!pointersRef.current.has(e.pointerId)) return;

      const local = toLocalPoint(e, boundsRef.current);
      pointersRef.current.set(e.pointerId, local);

      // 2-finger continuous focal-point pinch zoom + 2-finger pan
      if (pointersRef.current.size >= 2 && pinchRef.current) {
        const pts = [...pointersRef.current.values()];
        const p0 = pts[0];
        const p1 = pts[1];
        if (!p0 || !p1) return;

        const snap = pinchRef.current;
        const curDist = Math.max(1, Math.hypot(p1.x - p0.x, p1.y - p0.y));
        const curMidX = (p0.x + p1.x) / 2;
        const curMidY = (p0.y + p1.y) / 2;

        const nextScale = clamp(snap.transform.scale * (curDist / snap.dist), minScale, maxScale);
        const safeStartScale = snap.transform.scale > 0 ? snap.transform.scale : 1;
        const contentX = (snap.midX - snap.transform.x) / safeStartScale;
        const contentY = (snap.midY - snap.transform.y) / safeStartScale;

        scheduleLive({
          scale: nextScale,
          x: curMidX - contentX * nextScale,
          y: curMidY - contentY * nextScale,
        });
        return;
      }

      // 1-finger pan or base-scale pull-to-dismiss preview
      const single = singleRef.current;
      if (!single || single.pointerId !== e.pointerId) return;

      const dx = e.clientX - single.startClientX;
      const dy = e.clientY - single.startClientY;
      if (!single.moved && Math.hypot(dx, dy) > TAP_MOVE_SLOP_PX) {
        single.moved = true;
      }

      if (single.mode === "pan") {
        scheduleLive({
          scale: single.startTransform.scale,
          x: single.startTransform.x + dx,
          y: single.startTransform.y + dy,
        });
      } else if (single.moved) {
        if (single.axis === "undecided") {
          if (Math.abs(dx) >= Math.abs(dy) && onSwipeRef.current) {
            single.axis = "x";
          } else if (dy > 12 && Math.abs(dy) > Math.abs(dx) && onPullDismissRef.current) {
            single.axis = "y";
          }
        }
        if (single.axis === "x" && onSwipeRef.current) {
          onSwipeProgressRef.current?.(dx, { interacting: true });
        } else if (single.axis === "y" && onPullDismissRef.current) {
          setPullY(Math.max(0, Math.min(180, dy)));
        }
      }
    },
    [disabled, minScale, maxScale, scheduleLive],
  );

  const onPointerUp = useCallback(
    (e: RPointerEvent<HTMLElement>) => {
      if (!pointersRef.current.has(e.pointerId)) return;
      const local = toLocalPoint(e, boundsRef.current);
      pointersRef.current.delete(e.pointerId);

      // Transition from 2 fingers -> 1 remaining finger smoothly without jumping.
      if (pinchRef.current && pointersRef.current.size === 1) {
        pinchRef.current = null;
        setPinching(false);
        const [remId, remPt] = [...pointersRef.current.entries()][0] ?? [];
        if (remId !== undefined && remPt && canSinglePan(transformRef.current.scale)) {
          const rect = e.currentTarget.getBoundingClientRect();
          singleRef.current = {
            pointerId: remId,
            startClientX: rect.left + remPt.x,
            startClientY: rect.top + remPt.y,
            startLocalX: remPt.x,
            startLocalY: remPt.y,
            startTime: eventTime(e),
            startTransform: { ...transformRef.current },
            mode: "pan",
            axis: "undecided",
            moved: true,
          };
          setDragging(true);
        } else if (gestureDirtyRef.current) {
          commit(transformRef.current);
        }
        return;
      }

      if (pointersRef.current.size === 0) {
        pinchRef.current = null;
        boundsRef.current = null;
        setPinching(false);
        if (gestureDirtyRef.current) {
          commit(transformRef.current);
        } else if (deferRef.current) {
          cancelPendingRaf();
          onLiveTransformRef.current?.(transformRef.current, { interacting: false });
        }
      }

      const single = singleRef.current;
      if (!single || single.pointerId !== e.pointerId) {
        setDragging(false);
        setPullY(0);
        return;
      }
      singleRef.current = null;
      setDragging(false);
      setPullY(0);

      // Never emit tap, double-tap, swipe, or pull-dismiss after a multi-touch session.
      if (multiTouchSessionRef.current) {
        if (pointersRef.current.size === 0) multiTouchSessionRef.current = false;
        return;
      }

      const dx = e.clientX - single.startClientX;
      const dy = e.clientY - single.startClientY;

      if (!single.moved) {
        // Check custom 280ms double-tap toggle zoom centered on tap coordinate.
        const now = eventTime(e);
        const prev = lastTapRef.current;
        if (
          prev &&
          now - prev.time <= doubleTapMs &&
          Math.hypot(local.x - prev.x, local.y - prev.y) <= doubleTapDistancePx
        ) {
          lastTapRef.current = null;
          if (onDoubleTapRef.current) {
            onDoubleTapRef.current(local);
            return;
          }
          const cur = transformRef.current;
          if (cur.scale > baseScale + 0.05) {
            reset();
          } else {
            zoomAt(doubleTapScale, local.x, local.y);
          }
          return;
        }
        lastTapRef.current = { x: local.x, y: local.y, time: now };
        onSingleTapRef.current?.(local);
        return;
      }

      // Moved in base-scale mode: check pull-dismiss & horizontal swipe (distance or velocity flick).
      if (single.mode === "swipe-or-tap") {
        if (single.axis === "x") {
          onSwipeProgressRef.current?.(0, { interacting: false });
        }
        if (
          single.axis !== "x" &&
          dy > PULL_DISMISS_THRESHOLD_PX &&
          Math.abs(dy) > Math.abs(dx) &&
          onPullDismissRef.current
        ) {
          onPullDismissRef.current();
          return;
        }
        const elapsed = Math.max(1, eventTime(e) - single.startTime);
        const velocity = Math.abs(dx) / elapsed;
        const passedDistance = Math.abs(dx) >= SWIPE_THRESHOLD_PX;
        const passedFlick = Math.abs(dx) >= SWIPE_FLICK_MIN_PX && velocity >= SWIPE_FLICK_VELOCITY;
        if (
          single.axis !== "y" &&
          (passedDistance || passedFlick) &&
          Math.abs(dx) > Math.abs(dy) &&
          onSwipeRef.current
        ) {
          onSwipeRef.current(dx < 0 ? 1 : -1);
        }
      }
    },
    [
      canSinglePan,
      commit,
      cancelPendingRaf,
      doubleTapMs,
      doubleTapDistancePx,
      baseScale,
      reset,
      zoomAt,
      doubleTapScale,
    ],
  );

  // Strict pointercancel reset: clears ALL in-flight gesture state, rAFs & timers and NEVER emits click/tap/swipe/dismiss!
  const onPointerCancel = useCallback(
    (e: RPointerEvent<HTMLElement>) => {
      cancelPendingRaf();
      clearWheelTimer();
      pointersRef.current.delete(e.pointerId);
      if (pointersRef.current.size < 2) {
        pinchRef.current = null;
        setPinching(false);
      }
      if (singleRef.current?.pointerId === e.pointerId || pointersRef.current.size === 0) {
        singleRef.current = null;
      }
      if (pointersRef.current.size === 0) {
        multiTouchSessionRef.current = false;
        boundsRef.current = null;
        if (gestureDirtyRef.current) {
          commit(transformRef.current);
        } else {
          onLiveTransformRef.current?.(transformRef.current, { interacting: false });
        }
      }
      lastTapRef.current = null;
      onSwipeProgressRef.current?.(0, { interacting: false });
      setDragging(false);
      setPullY(0);
    },
    [cancelPendingRaf, clearWheelTimer, commit],
  );

  return {
    transform,
    dragging,
    pinching,
    pullY,
    setTransform: commit,
    zoomAt,
    zoomByWheel,
    panByWheel,
    reset,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
  };
}
