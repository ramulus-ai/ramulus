import type { Point, Size } from "./device-viewport.ts";

// Wheel deltas describe scrolling through content, opposite the direction
// of a finger swipe. Stay away from the system edges even near a corner.
export function scrollGesture(frame: Size, anchor: Point, delta: Point) {
  function axis(length: number, position: number, distance: number) {
    const inset = Math.ceil(length * 0.08);
    const span = Math.round(Math.max(-length * 0.6, Math.min(length * 0.6, distance)));
    const lower = inset + Math.max(0, span);
    const upper = length - 1 - inset + Math.min(0, span);
    const start = Math.round(Math.min(upper, Math.max(lower, position + span / 2)));
    return [start, start - span] as const;
  }
  if (frame.width < 32 || frame.height < 32) return null;
  const [x, endX] = axis(frame.width, anchor.x, delta.x);
  const [y, endY] = axis(frame.height, anchor.y, delta.y);
  const distance = Math.hypot((x - endX) / frame.width, (y - endY) / frame.height);
  if (!Number.isFinite(distance) || distance < 0.012) return null;
  return { x, y, endX, endY, duration: Math.round(Math.min(360, 130 + distance * 360)) };
}

export function wheelPixels(event: Pick<WheelEvent, "deltaMode" | "deltaX" | "deltaY">, viewport: Size) {
  const { deltaMode, deltaX, deltaY } = event;
  const factor = (span: number) => (deltaMode === 2 ? span : deltaMode === 1 ? 16 : 1);
  return { x: deltaX * factor(viewport.width), y: deltaY * factor(viewport.height) };
}
