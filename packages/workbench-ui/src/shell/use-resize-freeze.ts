// Freezes heavy embedded layout surfaces (`<webview>`, `<iframe>`) at their pre-drag pixel box
// while interactive shell layout drags (`isShellResizing()`) are active, preventing per-frame
// cross-process VisualProperties IPC / full-page guest reflows and Viz surface sync stalls.
// Releases cleanly on `pointerup` / resize settle so the embedded surface reflows once.
import { type RefObject, useEffect } from "react";
import { isShellResizing, subscribeShellResizing } from "./resize-phase.ts";

function applyFreeze(el: HTMLElement): boolean {
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  if (w <= 0 || h <= 0) return false;
  el.style.setProperty("--resize-freeze-w", `${w}px`);
  el.style.setProperty("--resize-freeze-h", `${h}px`);
  el.dataset.resizeFrozen = "true";
  return true;
}

function releaseFreeze(el: HTMLElement): void {
  delete el.dataset.resizeFrozen;
  el.style.removeProperty("--resize-freeze-w");
  el.style.removeProperty("--resize-freeze-h");
}

/**
 * Locks `targetRef` to its pre-drag pixel dimensions via CSS custom properties + `data-resize-frozen`
 * whenever `isShellResizing()` is active (split divider, sidebar resizer, DevTools resizer, OS window resize).
 * Using CSS custom properties avoids clobbering React-managed inline styles.
 */
export function useResizeBoxFreeze(targetRef: RefObject<HTMLElement | null>, enabled: boolean): void {
  useEffect(() => {
    const el = targetRef.current;
    if (!el || !enabled) {
      if (el?.dataset.resizeFrozen) releaseFreeze(el);
      return;
    }
    let frozen = false;
    const sync = (resizing: boolean) => {
      const node = targetRef.current;
      if (!node) return;
      if (resizing) {
        if (!frozen) frozen = applyFreeze(node);
      } else if (frozen || node.dataset.resizeFrozen) {
        frozen = false;
        releaseFreeze(node);
      }
    };
    if (isShellResizing()) sync(true);
    const unsub = subscribeShellResizing(sync);
    return () => {
      unsub();
      if (frozen || el.dataset.resizeFrozen) releaseFreeze(el);
    };
  }, [enabled, targetRef]);
}
