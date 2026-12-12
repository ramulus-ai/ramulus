// Unified press-and-hold auto-repeat hook for stepper/paging/zoom buttons across mouse, touch and pen.
// - Fires immediately on primary pointerdown (and once on keyboard/synthetic click without double-firing).
// - After `delayMs` (340ms), engages continuous repeating (`140ms` gently accelerating to `70ms`).
// - Cancels cleanly on pointerup, pointercancel, pointer drift outside the button, window blur, disable, or unmount.
import {
  type MouseEvent as RMouseEvent,
  type PointerEvent as RPointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

export interface UseHoldRepeatOptions {
  onStep: () => void;
  disabled?: boolean | undefined;
  /** Delay before continuous auto-repeat starts after initial press. Defaults to 340ms. */
  delayMs?: number | undefined;
  /** Starting repeat interval once holding engages. Defaults to 140ms. */
  initialIntervalMs?: number | undefined;
  /** Fastest repeat interval after gentle acceleration. Defaults to 70ms. */
  minIntervalMs?: number | undefined;
  /** Interval decrement per tick during sustained holds. Defaults to 14ms. */
  accelStepMs?: number | undefined;
  /** Optional haptic feedback fired on repeat ticks (touch/pen). */
  haptic?: (() => void) | undefined;
}

export interface HoldRepeatBind {
  "data-holding"?: "true" | undefined;
  onPointerDown: (e: RPointerEvent<HTMLButtonElement>) => void;
  onClick: (e: RMouseEvent<HTMLButtonElement>) => void;
  onContextMenu: (e: RMouseEvent<HTMLButtonElement>) => void;
}

export interface UseHoldRepeatResult {
  holding: boolean;
  bind: HoldRepeatBind;
}

const DEFAULT_DELAY_MS = 340;
const DEFAULT_INITIAL_INTERVAL_MS = 140;
const DEFAULT_MIN_INTERVAL_MS = 70;
const DEFAULT_ACCEL_STEP_MS = 14;
const POINTER_SLOP_PX = 18;
const CLICK_SUPPRESS_MS = 450;

export function useHoldRepeat({
  onStep,
  disabled = false,
  delayMs = DEFAULT_DELAY_MS,
  initialIntervalMs = DEFAULT_INITIAL_INTERVAL_MS,
  minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
  accelStepMs = DEFAULT_ACCEL_STEP_MS,
  haptic,
}: UseHoldRepeatOptions): UseHoldRepeatResult {
  const [holding, setHolding] = useState(false);

  const onStepRef = useRef(onStep);
  onStepRef.current = onStep;
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const hapticRef = useRef(haptic);
  hapticRef.current = haptic;

  const activePointerIdRef = useRef<number | null>(null);
  const pointerTypeRef = useRef<string>("mouse");
  const buttonElRef = useRef<HTMLButtonElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressClickUntilRef = useRef(0);
  const holdingRef = useRef(false);
  const cleanupWindowRef = useRef<(() => void) | null>(null);

  const setHoldingSafe = useCallback((next: boolean) => {
    if (holdingRef.current === next) return;
    holdingRef.current = next;
    setHolding(next);
  }, []);

  const stop = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (cleanupWindowRef.current) {
      cleanupWindowRef.current();
      cleanupWindowRef.current = null;
    }
    activePointerIdRef.current = null;
    buttonElRef.current = null;
    setHoldingSafe(false);
  }, [setHoldingSafe]);

  useEffect(() => {
    if (disabled) stop();
  }, [disabled, stop]);

  useEffect(() => () => stop(), [stop]);

  const onPointerDown = useCallback(
    (e: RPointerEvent<HTMLButtonElement>) => {
      if (disabledRef.current) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;

      stop();
      activePointerIdRef.current = e.pointerId;
      pointerTypeRef.current = e.pointerType;
      buttonElRef.current = e.currentTarget;
      suppressClickUntilRef.current = Date.now() + CLICK_SUPPRESS_MS;

      // Fire step 1 immediately for instant tactile feedback.
      onStepRef.current();

      const scheduleTick = (intervalMs: number) => {
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          if (activePointerIdRef.current === null || disabledRef.current) {
            stop();
            return;
          }
          setHoldingSafe(true);
          suppressClickUntilRef.current = Date.now() + CLICK_SUPPRESS_MS;
          if (pointerTypeRef.current === "touch" || pointerTypeRef.current === "pen") {
            hapticRef.current?.();
          }
          onStepRef.current();
          if (disabledRef.current) {
            stop();
            return;
          }
          const nextInterval = Math.max(minIntervalMs, intervalMs - accelStepMs);
          scheduleTick(nextInterval);
        }, intervalMs);
      };

      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        if (activePointerIdRef.current === null || disabledRef.current) {
          stop();
          return;
        }
        setHoldingSafe(true);
        suppressClickUntilRef.current = Date.now() + CLICK_SUPPRESS_MS;
        if (pointerTypeRef.current === "touch" || pointerTypeRef.current === "pen") {
          hapticRef.current?.();
        }
        onStepRef.current();
        if (disabledRef.current) {
          stop();
          return;
        }
        scheduleTick(initialIntervalMs);
      }, delayMs);

      if (typeof window !== "undefined") {
        const onMove = (ev: PointerEvent) => {
          if (ev.pointerId !== activePointerIdRef.current) return;
          const el = buttonElRef.current;
          if (!el || !el.isConnected) {
            stop();
            return;
          }
          const rect = el.getBoundingClientRect();
          if (rect.width <= 0 && rect.height <= 0) return;
          if (
            ev.clientX < rect.left - POINTER_SLOP_PX ||
            ev.clientX > rect.right + POINTER_SLOP_PX ||
            ev.clientY < rect.top - POINTER_SLOP_PX ||
            ev.clientY > rect.bottom + POINTER_SLOP_PX
          ) {
            stop();
          }
        };
        const onEnd = (ev: PointerEvent) => {
          if (ev.pointerId !== activePointerIdRef.current) return;
          suppressClickUntilRef.current = Date.now() + CLICK_SUPPRESS_MS;
          stop();
        };
        const onBlur = () => stop();
        window.addEventListener("pointermove", onMove, { passive: true });
        window.addEventListener("pointerup", onEnd);
        window.addEventListener("pointercancel", onEnd);
        window.addEventListener("blur", onBlur);
        cleanupWindowRef.current = () => {
          window.removeEventListener("pointermove", onMove);
          window.removeEventListener("pointerup", onEnd);
          window.removeEventListener("pointercancel", onEnd);
          window.removeEventListener("blur", onBlur);
        };
      }
    },
    [accelStepMs, delayMs, initialIntervalMs, minIntervalMs, setHoldingSafe, stop],
  );

  const onClick = useCallback((_e: RMouseEvent<HTMLButtonElement>) => {
    if (disabledRef.current) return;
    // Pointer interactions already executed step 1 on pointerdown (and any repeats while held).
    // Preserve native click for keyboard activation (Enter/Space) and synthetic click triggers.
    if (Date.now() <= suppressClickUntilRef.current) {
      suppressClickUntilRef.current = 0;
      return;
    }
    onStepRef.current();
  }, []);

  const onContextMenu = useCallback((e: RMouseEvent<HTMLButtonElement>) => {
    if (
      activePointerIdRef.current !== null &&
      (pointerTypeRef.current === "touch" || pointerTypeRef.current === "pen")
    ) {
      e.preventDefault();
    }
  }, []);

  return {
    holding,
    bind: {
      "data-holding": holding ? "true" : undefined,
      onPointerDown,
      onClick,
      onContextMenu,
    },
  };
}
