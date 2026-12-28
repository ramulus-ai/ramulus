import { expect, it } from "vitest";
import { scrollGesture, wheelPixels } from "./device-scroll.ts";

const screen = { width: 1080, height: 2400 };

it("normalizes trackpad, line and page wheel deltas", () => {
  const delta = { deltaX: 1, deltaY: -2 };
  expect(wheelPixels({ ...delta, deltaMode: 0 }, screen)).toEqual({ x: 1, y: -2 });
  expect(wheelPixels({ ...delta, deltaMode: 1 }, screen)).toEqual({ x: 16, y: -32 });
  expect(wheelPixels({ ...delta, deltaMode: 2 }, screen)).toEqual({ x: 1080, y: -4800 });
});

it("scrolls opposite the finger motion and keeps a full swipe away from system edges", () => {
  const start = { x: 1079, y: 1 };
  const gesture = scrollGesture(screen, start, { x: -2500, y: 4400 })!;
  expect(gesture.endX - gesture.x).toBe(648);
  expect(gesture.endY - gesture.y).toBe(-1440);
  expect(gesture.x).toBeGreaterThan(0);
  expect(gesture.endX).toBeLessThan(1080);
  expect(gesture.endY).toBeGreaterThan(0);
  expect(gesture.y).toBeLessThan(2400);
  expect(gesture.duration).toBeLessThanOrEqual(360);
  expect(scrollGesture(screen, start, { x: 1, y: 1 })).toBeNull();
  expect(scrollGesture({ width: 0, height: 1 }, start, start)).toBeNull();
});
