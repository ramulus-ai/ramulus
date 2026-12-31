import { getKeyboardState } from "../shell/keyboard.ts";

/**
 * Returns true if a nested scrollable element inside `scroller` (such as a tool output log,
 * code block, or table) can still scroll in the requested vertical direction and will consume
 * the gesture before it reaches the outer thread scroller.
 */
export function canNestedScrollConsumeY(target: EventTarget | null, scroller: HTMLElement, deltaY: number): boolean {
  if (typeof Element === "undefined" || typeof getComputedStyle !== "function") return false;
  let node: Element | null =
    target instanceof Element
      ? target
      : target && "parentElement" in target
        ? ((target as Node).parentElement ?? null)
        : null;
  while (node && node !== scroller) {
    if (node.scrollHeight > node.clientHeight + 1) {
      const ovY = getComputedStyle(node).overflowY;
      if (ovY === "auto" || ovY === "scroll" || ovY === "overlay") {
        if (deltaY < 0 && node.scrollTop > 0.5) return true;
        if (deltaY > 0 && node.scrollTop + node.clientHeight < node.scrollHeight - 0.5) return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

// Allow a little movement during a tap, and accumulate slow swipes across events.
const SWIPE_SLOP_PX = 6;

/** Observe vertical swipes without intercepting native scrolling or text selection. */
export function observeThreadTouch(
  scroller: HTMLElement,
  options: { dismissKeyboard: () => boolean; onUp?: () => void; onDown?: () => void },
) {
  let start: Touch | undefined;
  let lastY = 0;
  let dismissed = false;
  const begin = (event: TouchEvent) => {
    start = event.touches.length === 1 ? event.touches[0] : undefined;
    lastY = start?.clientY ?? 0;
    dismissed = false;
  };
  const move = (event: TouchEvent) => {
    const touch = event.touches[0];
    if (event.touches.length !== 1) start = undefined;
    if (!touch || !start) return;
    const distance = touch.clientY - start.clientY;
    const dx = Math.abs(touch.clientX - start.clientX);
    const dy = touch.clientY - lastY;
    // A sideways pan inside a code block can have a few vertical-only samples.
    // Use the full gesture for its axis and recent travel for reversals.
    if (Math.abs(distance) < dx) {
      lastY = touch.clientY;
      return;
    }
    const swipe = Math.abs(dy) >= SWIPE_SLOP_PX;
    const dismiss = !dismissed && dy > 0 && distance > 28 && distance > dx * 1.3;
    if (swipe) lastY = touch.clientY;
    if ((!swipe && !dismiss) || canNestedScrollConsumeY(event.target, scroller, -dy)) return;
    if (swipe) {
      if (dy > 0) options.onUp?.();
      else options.onDown?.();
    }
    if (!dismiss) return;
    if (!getKeyboardState().open || !options.dismissKeyboard() || globalThis.getSelection?.()?.toString().trim())
      return;
    const field = document.activeElement;
    if (!(field instanceof HTMLElement) || !scroller.closest(".conv, .companion-talk-stage")?.contains(field)) return;
    dismissed = true;
    field.blur();
  };
  scroller.addEventListener("touchstart", begin, { passive: true });
  scroller.addEventListener("touchmove", move, { passive: true });
  return () => {
    scroller.removeEventListener("touchstart", begin);
    scroller.removeEventListener("touchmove", move);
  };
}
