// Horizontal swipe quick-actions row wrapper with direction locking, full-swipe auto-commit,
// singleton open-row coordinator, vertical-scroll reset, and strict `pointercancel` safety.
import {
  type ReactNode,
  type MouseEvent as RMouseEvent,
  type PointerEvent as RPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Icon, type IconName } from "../icons.tsx";
import { isTouchDragging } from "../shell/touch-drag.ts";

import { consumePressClick, watchSingleTouch } from "./single-touch.ts";

export interface SwipeAction {
  id: string;
  label: string;
  icon?: IconName;
  tone?: "accent" | "danger" | "neutral";
  /** Renders muted `aria-disabled="true"` and prevents full-swipe auto-commit (tapping still invokes `onTrigger` so callers can show blocker guidance). */
  disabled?: boolean;
  onTrigger: () => void;
}

type SwipeHapticCue = "selection" | "medium";

export interface SwipeableRowProps {
  id: string;
  leftActions?: readonly SwipeAction[];
  rightActions?: readonly SwipeAction[];
  compact?: boolean;
  disabled?: boolean;
  className?: string;
  onHaptic?: (cue: SwipeHapticCue) => void;
  children: ReactNode;
}

const ACTION_WIDTH_PX = 76;
const COMPACT_ACTION_WIDTH_PX = 94;
const LOCK_THRESHOLD_PX = 10;
const HORIZONTAL_RATIO = 1.4;
const FULL_SWIPE_RATIO = 0.55;
const DEFAULT_ROW_WIDTH_PX = 360;

// Singleton coordinator ensuring at most one swipeable row is open across the viewport.
let activeOpenRow: { id: string; close: () => void } | null = null;

/** Closes whichever SwipeableRow is currently open, if any. */
export function closeAllSwipeableRows(): void {
  const cur = activeOpenRow;
  activeOpenRow = null;
  cur?.close();
}

function eventTimestamp(e: RPointerEvent): number {
  return e.timeStamp && e.timeStamp > 0 ? e.timeStamp : performance.now();
}

interface SwipeDrag {
  pointerId: number;
  startX: number;
  startY: number;
  baseOffset: number;
  width: number;
  zoom: number;
  lastX: number;
  lastTime: number;
  velocityX: number;
  axis: "pending" | "horizontal" | "vertical";
  armedSide: "left" | "right" | null;
}

export function SwipeableRow({
  id,
  leftActions,
  rightActions,
  compact = false,
  disabled = false,
  className,
  onHaptic,
  children,
}: SwipeableRowProps) {
  const actionWidthPx = compact ? COMPACT_ACTION_WIDTH_PX : ACTION_WIDTH_PX;
  const hasLeft = Boolean(leftActions && leftActions.length > 0);
  const hasRight = Boolean(rightActions && rightActions.length > 0);
  const leftTrayWidth = hasLeft ? (leftActions?.length ?? 0) * actionWidthPx : 0;
  const rightTrayWidth = hasRight ? (rightActions?.length ?? 0) * actionWidthPx : 0;

  const [openSide, setOpenSide] = useState<"left" | "right" | null>(null);
  const [armedSide, setArmedSide] = useState<"left" | "right" | null>(null);
  const [dragging, setDragging] = useState(false);

  const rowRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<SwipeDrag | null>(null);
  const contacts = useRef<AbortController | undefined>(undefined);
  const offsetRef = useRef(0);
  const drawRafRef = useRef<number | null>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const leftTray = useRef<HTMLDivElement>(null);
  const rightTray = useRef<HTMLDivElement>(null);
  const draw = useCallback(
    (offset: number) => {
      offsetRef.current = offset;
      const px = Math.round(offset);
      if (contentRef.current) contentRef.current.style.transform = px ? `translateX(${px}px)` : "";
      if (rowRef.current) {
        if (px) rowRef.current.dataset.swipeSide = px > 0 ? "left" : "right";
        else delete rowRef.current.dataset.swipeSide;
      }
      const trayStyle = (tray: HTMLElement | null, minWidth: number, revealed: number, left: boolean) => {
        if (!tray) return;
        const width = Math.max(minWidth, revealed);
        const clip = width - revealed;
        tray.style.width = `${width}px`;
        tray.style.clipPath = left ? `inset(0 ${clip}px 0 0)` : `inset(0 0 0 ${clip}px)`;
        if (revealed) tray.removeAttribute("aria-hidden");
        else tray.setAttribute("aria-hidden", "true");
      };
      trayStyle(leftTray.current, leftTrayWidth, Math.max(0, px), true);
      trayStyle(rightTray.current, rightTrayWidth, Math.max(0, -px), false);
    },
    [leftTrayWidth, rightTrayWidth],
  );
  useLayoutEffect(() => draw(offsetRef.current), [draw]);

  const closeRow = useCallback(() => {
    if (drawRafRef.current !== null) {
      cancelAnimationFrame(drawRafRef.current);
      drawRafRef.current = null;
    }
    contacts.current?.abort();
    dragRef.current = null;
    draw(0);
    setOpenSide(null);
    setArmedSide(null);
    setDragging(false);
    if (activeOpenRow?.id === id) {
      activeOpenRow = null;
    }
  }, [id, draw]);

  // Register/unregister singleton coordinator when open state or unmount changes.
  useEffect(() => {
    if (openSide !== null) {
      if (activeOpenRow && activeOpenRow.id !== id) {
        activeOpenRow.close();
      }
      activeOpenRow = { id, close: closeRow };
    } else if (activeOpenRow?.id === id) {
      activeOpenRow = null;
    }
  }, [id, openSide, closeRow]);

  // Reset open row if list scrolls vertically.
  useEffect(() => {
    if (openSide === null || typeof window === "undefined") return;
    const onScroll = () => closeRow();
    window.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => window.removeEventListener("scroll", onScroll, { capture: true });
  }, [openSide, closeRow]);

  useEffect(() => {
    if (disabled) closeRow();
  }, [disabled, closeRow]);

  useEffect(() => {
    return () => {
      if (drawRafRef.current !== null) cancelAnimationFrame(drawRafRef.current);
      contacts.current?.abort();
      if (activeOpenRow?.id === id) activeOpenRow = null;
    };
  }, [id]);

  const onPointerDown = useCallback(
    (e: RPointerEvent<HTMLDivElement>) => {
      if (dragRef.current || (e.pointerType === "touch" && e.isPrimary === false)) {
        closeRow();
        return;
      }
      if (disabled || (!hasLeft && !hasRight) || isTouchDragging()) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      const targetEl = e.target instanceof Element ? e.target : null;
      if (
        targetEl?.closest(
          'input, textarea, [contenteditable="true"], [draggable="true"], [data-swipe-ignore="true"], [data-drag-armed="true"]',
        )
      ) {
        return;
      }

      // Close any OTHER open row immediately when user begins touching a new row.
      if (activeOpenRow && activeOpenRow.id !== id) {
        activeOpenRow.close();
      }

      if (e.pointerType === "touch") contacts.current = watchSingleTouch(closeRow);
      const width = rowRef.current?.offsetWidth || DEFAULT_ROW_WIDTH_PX;
      const zoom = (rowRef.current?.getBoundingClientRect().width || width) / width;
      dragRef.current = {
        width,
        zoom,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        baseOffset: offsetRef.current,
        lastX: e.clientX,
        lastTime: eventTimestamp(e),
        velocityX: 0,
        axis: "pending",
        armedSide: null,
      };
    },
    [disabled, hasLeft, hasRight, id, closeRow],
  );

  const onPointerMove = useCallback(
    (e: RPointerEvent<HTMLDivElement>) => {
      const d = dragRef.current;
      if (!d || d.pointerId !== e.pointerId) return;
      if (isTouchDragging()) {
        closeRow();
        return;
      }

      const dx = (e.clientX - d.startX) / d.zoom;
      const dy = (e.clientY - d.startY) / d.zoom;
      const absDx = Math.abs(dx);
      const absDy = Math.abs(dy);

      if (d.axis === "vertical") return;

      if (d.axis === "pending") {
        if (absDx <= LOCK_THRESHOLD_PX && absDy <= LOCK_THRESHOLD_PX) return;
        if (absDx > absDy * HORIZONTAL_RATIO && absDx > LOCK_THRESHOLD_PX) {
          // Only engage if moving toward an available action tray or returning an already-open row.
          const candidateOffset = d.baseOffset + dx;
          if (candidateOffset > 0 && !hasLeft && d.baseOffset === 0) {
            d.axis = "vertical";
            return;
          }
          if (candidateOffset < 0 && !hasRight && d.baseOffset === 0) {
            d.axis = "vertical";
            return;
          }
          d.axis = "horizontal";
          setDragging(true);
          try {
            // Touch has implicit capture. Transferring it here strands the child press.
            if (e.pointerType === "mouse") e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // Synthetic events in tests may not support pointer capture
          }
        } else {
          d.axis = "vertical";
          if (openSide !== null) closeRow();
          return;
        }
      }

      const now = eventTimestamp(e);
      const dt = Math.max(1, now - d.lastTime);
      const instantV = (e.clientX - d.lastX) / (dt * d.zoom);
      d.velocityX = d.velocityX * 0.35 + instantV * 0.65;
      d.lastX = e.clientX;
      d.lastTime = now;

      const rowWidth = d.width;
      const fullThreshold = rowWidth * FULL_SWIPE_RATIO;
      let nextOffset = d.baseOffset + dx;
      if (!hasLeft && nextOffset > 0) nextOffset = 0;
      if (!hasRight && nextOffset < 0) nextOffset = 0;

      // Clamp to 85% of row width so row stays anchored smoothly.
      const maxExtent = Math.max(leftTrayWidth, rightTrayWidth, Math.round(rowWidth * 0.85));
      nextOffset = Math.max(-maxExtent, Math.min(maxExtent, nextOffset));

      const leftFullAction = leftActions?.[0];
      const rightFullAction = rightActions?.[rightActions.length - 1];
      let nextArmed: "left" | "right" | null = null;
      if (hasLeft && !leftFullAction?.disabled && nextOffset >= fullThreshold) nextArmed = "left";
      else if (hasRight && !rightFullAction?.disabled && -nextOffset >= fullThreshold) nextArmed = "right";

      if (nextArmed !== d.armedSide) {
        d.armedSide = nextArmed;
        setArmedSide(nextArmed);
        if (nextArmed !== null) {
          onHaptic?.("medium");
        }
      }

      offsetRef.current = nextOffset;
      if (typeof requestAnimationFrame === "function") {
        if (drawRafRef.current === null) {
          drawRafRef.current = requestAnimationFrame(() => {
            drawRafRef.current = null;
            draw(offsetRef.current);
          });
        }
      } else {
        draw(nextOffset);
      }
    },
    [hasLeft, hasRight, leftActions, rightActions, openSide, closeRow, draw, leftTrayWidth, rightTrayWidth, onHaptic],
  );

  const onPointerUp = useCallback(
    (e: RPointerEvent<HTMLDivElement>) => {
      const d = dragRef.current;
      if (!d || d.pointerId !== e.pointerId) return;
      if (isTouchDragging()) {
        closeRow();
        return;
      }
      contacts.current?.abort();
      dragRef.current = null;

      if (d.axis !== "horizontal") {
        setDragging(false);
        return;
      }

      consumePressClick(e.pointerId, true);

      const finalOffset = offsetRef.current;
      const vx = d.velocityX;
      const rowWidth = d.width;
      const fullThreshold = rowWidth * FULL_SWIPE_RATIO;

      setDragging(false);
      setArmedSide(null);

      // Full-swipe auto-commit past 55% row width: trigger the outermost action on each side
      // (`leftActions[0]` on leading swipe, `rightActions[last]` on trailing swipe — matching iOS/Android convention).
      if (hasLeft && finalOffset >= fullThreshold) {
        const primary = leftActions?.[0];
        if (primary && !primary.disabled) {
          closeRow();
          primary.onTrigger();
          return;
        }
      }
      if (hasRight && -finalOffset >= fullThreshold) {
        const primary = rightActions?.[rightActions.length - 1];
        if (primary && !primary.disabled) {
          closeRow();
          primary.onTrigger();
          return;
        }
      }

      // Snap open or closed
      if (hasLeft && (finalOffset >= leftTrayWidth * 0.45 || (vx > 0.45 && finalOffset > 20))) {
        draw(leftTrayWidth);
        setOpenSide("left");
        onHaptic?.("selection");
        return;
      }

      if (hasRight && (-finalOffset >= rightTrayWidth * 0.45 || (vx < -0.45 && finalOffset < -20))) {
        draw(-rightTrayWidth);
        setOpenSide("right");
        onHaptic?.("selection");
        return;
      }

      closeRow();
    },
    [hasLeft, hasRight, leftActions, rightActions, leftTrayWidth, rightTrayWidth, draw, closeRow, onHaptic],
  );

  // Strict pointercancel: abort & snap back cleanly, never trigger actions.
  const onPointerCancel = useCallback(
    (e: RPointerEvent<HTMLDivElement>) => {
      const d = dragRef.current;
      if (!d || d.pointerId !== e.pointerId) return;
      closeRow();
    },
    [closeRow],
  );

  const onContentClickCapture = useCallback(
    (e: RMouseEvent<HTMLDivElement>) => {
      if (openSide !== null) {
        e.preventDefault();
        e.stopPropagation();
        closeRow();
      }
    },
    [openSide, closeRow],
  );

  return (
    <div
      ref={rowRef}
      className={`swipe-row${compact ? " is-compact" : ""}${className ? ` ${className}` : ""}`}
      data-swipe-id={id}
      data-swipe-actions-right={hasRight || undefined}
      data-swipe-open={openSide ?? undefined}
      data-swipe-armed={armedSide ?? undefined}
      data-dragging={dragging ? "true" : undefined}
    >
      {hasLeft ? (
        <div className="swipe-actions is-left" ref={leftTray}>
          {leftActions?.map((action) => (
            <button
              key={action.id}
              type="button"
              className={`swipe-act is-${action.tone ?? "neutral"}`}
              aria-disabled={action.disabled ? "true" : undefined}
              tabIndex={openSide === "left" ? 0 : -1}
              onClick={() => {
                closeRow();
                action.onTrigger();
              }}
            >
              {action.icon ? <Icon name={action.icon} cls={compact ? "xs" : "sm"} /> : null}
              <span>{action.label}</span>
            </button>
          ))}
        </div>
      ) : null}

      {hasRight ? (
        <div className="swipe-actions is-right" ref={rightTray}>
          {rightActions?.map((action) => (
            <button
              key={action.id}
              type="button"
              className={`swipe-act is-${action.tone ?? "neutral"}`}
              aria-disabled={action.disabled ? "true" : undefined}
              tabIndex={openSide === "right" ? 0 : -1}
              onClick={() => {
                closeRow();
                action.onTrigger();
              }}
            >
              {action.icon ? <Icon name={action.icon} cls={compact ? "xs" : "sm"} /> : null}
              <span>{action.label}</span>
            </button>
          ))}
        </div>
      ) : null}

      <div
        className="swipe-content"
        ref={contentRef}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onClickCapture={onContentClickCapture}
      >
        {children}
      </div>
    </div>
  );
}
