// Unified zero-rerender, zoom-aware, shell-resize-safe GPU sliding pill indicator hook.
// Drives `--tx`, `--ty`, `--tw`, `--th` directly on the thumb element:
// - Animates smoothly ONLY when `activeKey` actually changes (never drifts on async badge reflows).
// - Re-measures cleanly whenever a container emerges from `content-visibility: hidden` (0x0 -> visible).
import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { getActiveCssZoom } from "../shell/context.ts";
import { isShellResizing, subscribeShellResizing } from "../shell/resize-phase.ts";

export interface UseSlidingThumbOptions {
  /** Whether the segmented track is currently visible/interactive. */
  active?: boolean;
  /** Optional signature (e.g. option labels/counts/count) that triggers a non-animated geometry re-snap. */
  measureDeps?: string | number;
  /** Axis: horizontal pill (default) or vertical rail indicator. */
  axis?: "x" | "y";
}

export interface SlidingThumbBindings<T extends HTMLElement = HTMLElement> {
  trackRef: RefObject<T | null>;
  thumbRef: RefObject<HTMLSpanElement | null>;
  setItemRef: (key: string) => (node: HTMLElement | null) => void;
  remeasure: () => void;
}

interface ThumbRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function useSlidingThumb<T extends HTMLElement = HTMLElement>(
  activeKey: string | null | undefined,
  options?: UseSlidingThumbOptions,
): SlidingThumbBindings<T> {
  const active = options?.active ?? true;
  const measureDeps = options?.measureDeps ?? 0;

  const trackRef = useRef<T | null>(null);
  const thumbRef = useRef<HTMLSpanElement | null>(null);
  const itemRefs = useRef<Map<string, HTMLElement>>(new Map());
  const refCallbacks = useRef<Map<string, (node: HTMLElement | null) => void>>(new Map());
  const activeKeyRef = useRef<string | null | undefined>(activeKey);
  activeKeyRef.current = activeKey;
  const lastRectRef = useRef<ThumbRect | null>(null);
  const prevKeyRef = useRef<string | null | undefined>(null);
  const hasMeasuredRef = useRef(false);

  const setItemRef = useCallback((key: string) => {
    let cb = refCallbacks.current.get(key);
    if (!cb) {
      cb = (node: HTMLElement | null) => {
        if (node) itemRefs.current.set(key, node);
        else itemRefs.current.delete(key);
      };
      refCallbacks.current.set(key, cb);
    }
    return cb;
  }, []);

  const applyMeasure = useCallback((animate: boolean) => {
    const track = trackRef.current;
    const thumb = thumbRef.current;
    const key = activeKeyRef.current;
    const item = key ? itemRefs.current.get(key) : undefined;
    if (!track || !thumb || !item) {
      if (thumb) delete thumb.dataset.ready;
      if (track) delete track.dataset.thumbReady;
      lastRectRef.current = null;
      return;
    }
    let next: ThumbRect;
    if (item.offsetParent === track && item.offsetWidth > 0 && item.offsetHeight > 0) {
      // Prefer layout-box offset coordinates when `item` is directly offset-parented by `track`:
      // immune to ancestor CSS `transform: scale(...)` entrance animations (sheets, popovers, dialogs),
      // CSS `zoom` rounding drift, and border-box vs padding-box mismatches.
      next = {
        x: Math.round(item.offsetLeft * 10) / 10,
        y: Math.round(item.offsetTop * 10) / 10,
        w: Math.round(item.offsetWidth * 10) / 10,
        h: Math.round(item.offsetHeight * 10) / 10,
      };
    } else {
      const tr = track.getBoundingClientRect();
      const ir = item.getBoundingClientRect();
      if (ir.width === 0 || ir.height === 0 || tr.width === 0 || tr.height === 0) return;

      const zoom = getActiveCssZoom();
      next = {
        x: Math.round(((ir.left - tr.left) / zoom + track.scrollLeft - track.clientLeft) * 10) / 10,
        y: Math.round(((ir.top - tr.top) / zoom + track.scrollTop - track.clientTop) * 10) / 10,
        w: Math.round((ir.width / zoom) * 10) / 10,
        h: Math.round((ir.height / zoom) * 10) / 10,
      };
    }

    const prev = lastRectRef.current;
    const rectChanged = !prev || prev.x !== next.x || prev.y !== next.y || prev.w !== next.w || prev.h !== next.h;
    if (rectChanged) {
      // Gate CSS transition strictly to explicit activeKey transitions so async badge/layout
      // width changes snap in place without drifting sideways, while unchanged ResizeObserver
      // ticks never cancel an in-flight animated slide.
      if (animate && hasMeasuredRef.current && !isShellResizing()) {
        track.dataset.animated = "true";
      } else {
        delete track.dataset.animated;
      }
      lastRectRef.current = next;
      thumb.style.setProperty("--tx", `${next.x}px`);
      thumb.style.setProperty("--ty", `${next.y}px`);
      thumb.style.setProperty("--tw", `${next.w}px`);
      thumb.style.setProperty("--th", `${next.h}px`);
    }

    if (thumb.dataset.ready !== "true") thumb.dataset.ready = "true";
    if (track.dataset.thumbReady !== "true") track.dataset.thumbReady = "true";
    hasMeasuredRef.current = true;
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-snap thumb geometry when option labels/counts change
  useLayoutEffect(() => {
    if (!active) {
      if (trackRef.current) delete trackRef.current.dataset.animated;
      return;
    }
    const keyChanged = prevKeyRef.current !== null && prevKeyRef.current !== activeKey;
    prevKeyRef.current = activeKey;
    applyMeasure(keyChanged);
  }, [active, activeKey, applyMeasure, measureDeps]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: re-observe item nodes when option count/labels change without tearing down on activeKey switch
  useEffect(() => {
    if (!active) return;
    const track = trackRef.current;
    if (!track) return;

    const stopShellResize = subscribeShellResizing((resizing) => {
      if (resizing) {
        delete track.dataset.animated;
      } else {
        applyMeasure(false);
      }
    });

    const onZoom = () => applyMeasure(false);
    window.addEventListener("ramulus:zoom-change", onZoom);

    if (typeof ResizeObserver === "undefined") {
      return () => {
        stopShellResize();
        window.removeEventListener("ramulus:zoom-change", onZoom);
      };
    }

    const ro = new ResizeObserver(() => applyMeasure(false));
    ro.observe(track);
    for (const node of itemRefs.current.values()) ro.observe(node);

    return () => {
      stopShellResize();
      ro.disconnect();
      window.removeEventListener("ramulus:zoom-change", onZoom);
    };
  }, [active, applyMeasure, measureDeps]);

  const remeasure = useCallback(() => applyMeasure(false), [applyMeasure]);

  return { trackRef, thumbRef, setItemRef, remeasure };
}
