// A single viewport observer also accounts for clipping by nested scroll
// containers (tab strips, sidebars, thread panes). No scroll or frame polling.
const listeners = new Map<Element, (visible: boolean) => void>();
let observer: IntersectionObserver | undefined;

export function observeMotionVisibility(node: Element, onVisible: (visible: boolean) => void) {
  if (typeof IntersectionObserver === "undefined") return;
  observer ??= new IntersectionObserver((entries) => {
    for (const entry of entries) listeners.get(entry.target)?.(entry.isIntersecting);
  });
  listeners.set(node, onVisible);
  observer.observe(node);
  return () => {
    listeners.delete(node);
    observer?.unobserve(node);
    if (listeners.size === 0) {
      observer?.disconnect();
      observer = undefined;
    }
  };
}

// Intersection callbacks run after layout. Writing animation styles there
// can force the next scroll handler to lay out the old rows before replacing
// them. Apply just the latest changes after scroll handlers, before paint.
const pending = new Map<HTMLElement, boolean>();
let frame: number | undefined;

function flushVisibility() {
  frame = undefined;
  for (const [node, visible] of pending) {
    if (visible) delete node.dataset.motionHidden;
    else node.dataset.motionHidden = "true";
  }
  pending.clear();
}

function discardPending(node: HTMLElement) {
  if (pending.delete(node) && !pending.size && frame !== undefined) {
    cancelAnimationFrame(frame);
    frame = undefined;
  }
}

/** Stable React ref for live decorations only. Scrolling never renders React. */
export function trackMotionVisibility(node: HTMLElement | null) {
  if (!node) return;
  const stop = observeMotionVisibility(node, (visible) => {
    if (visible === (node.dataset.motionHidden !== "true")) return discardPending(node);
    pending.set(node, visible);
    frame ??= requestAnimationFrame(flushVisibility);
  });
  return () => {
    stop?.();
    discardPending(node);
    delete node.dataset.motionHidden;
  };
}
