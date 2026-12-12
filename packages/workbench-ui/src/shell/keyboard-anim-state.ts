// Lightweight keyboard-animation pub/sub state split out of keyboard-motion.ts so
// Desktop startup never bundles the 72 KB mobile/tablet soft-keyboard choreography engine.

let activeMotionCount = 0;
const motionListeners = new Set<(animating: boolean) => void>();

export function isKeyboardAnimating(): boolean {
  return activeMotionCount > 0;
}

export function subscribeKeyboardAnimating(listener: (animating: boolean) => void): () => void {
  motionListeners.add(listener);
  return () => {
    motionListeners.delete(listener);
  };
}

export function setKeyboardMotionCount(next: number): void {
  const prevActive = activeMotionCount > 0;
  activeMotionCount = Math.max(0, next);
  const nextActive = activeMotionCount > 0;
  if (prevActive !== nextActive) {
    if (typeof document !== "undefined") {
      if (nextActive) document.documentElement.dataset.kbAnimating = "true";
      else delete document.documentElement.dataset.kbAnimating;
    }
    for (const fn of motionListeners) fn(nextActive);
  }
}

export function bumpKeyboardMotionCount(delta: number): void {
  setKeyboardMotionCount(activeMotionCount + delta);
}
