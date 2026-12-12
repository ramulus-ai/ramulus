// Tracks interactive shell layout drags (sidebar resizer & split pane divider) so heavy
// ResizeObserver consumers (xterm.js PTY fit, compact-composer flips, diff split switches)
// defer expensive reflow/IPC work until the pointer settles, matching keyboard.ts's pattern.

let activeResizeCount = 0;
const listeners = new Set<(resizing: boolean) => void>();

export function isShellResizing(): boolean {
  return activeResizeCount > 0;
}

export function beginShellResize(): () => void {
  let released = false;
  activeResizeCount += 1;
  if (activeResizeCount === 1) {
    for (const listener of listeners) listener(true);
  }
  return () => {
    if (released) return;
    released = true;
    activeResizeCount = Math.max(0, activeResizeCount - 1);
    if (activeResizeCount === 0) {
      for (const listener of listeners) listener(false);
    }
  };
}

export function subscribeShellResizing(listener: (resizing: boolean) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
