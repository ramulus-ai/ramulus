import { afterEach, expect, it, vi } from "vitest";
import { ViewerFrameQueue } from "./viewer-frame-queue.ts";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function playback(hz: number, allowImmediate = false) {
  const interval = 1000 / hz;
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const ticks = new Set<FrameRequestCallback>();
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
    ticks.add(callback);
    return 1;
  });
  vi.stubGlobal("cancelAnimationFrame", () => ticks.clear());
  const drawn: number[] = [];
  const released: number[] = [];
  const queue = new ViewerFrameQueue<{ readyAt: number; id: number; epoch: number; mediaTimeMs?: number }>(
    (item) => released.push(item.id),
    (a, b) => a.epoch === b.epoch,
  );
  const push = (id: number, at: number, epoch = 1, mediaTimeMs?: number) => {
    now = at;
    const item = { readyAt: at, id, epoch, ...(mediaTimeMs !== undefined && { mediaTimeMs }) };
    queue.push(item, interval, (frame) => drawn.push(frame.id), allowImmediate);
  };
  const tick = (at: number) => {
    now = at;
    const callbacks = [...ticks];
    ticks.clear();
    for (const callback of callbacks) callback(now);
  };
  return { queue, drawn, released, ticks, push, tick, interval };
}

it.each([60, 90, 120])("absorbs jitter across %i Hz refresh boundaries without duplicate paints or idle work", (hz) => {
  const { push, tick, drawn, ticks, released, interval } = playback(hz);
  for (let i = 0; i < hz * 10; i += 2) {
    push(i, (i + 0.1) * interval);
    push(i + 1, (i + 0.9) * interval);
    tick((i + 1) * interval);
    expect(drawn).toHaveLength(i + 1);
    tick((i + 2) * interval);
    expect(drawn).toHaveLength(i + 2);
  }
  expect(drawn).toEqual(Array.from({ length: hz * 10 }, (_, i) => i));
  expect(released).toEqual([]);
  expect(ticks.size).toBe(0);
});

it.each([60, 90, 120])("keeps adjacent %i Hz video timestamps delivered together without queuing bursts", (hz) => {
  const { push, tick, drawn, released, interval, ticks } = playback(hz);
  for (let i = 0; i < hz; i += 2) {
    const ready = (i + 0.75) * interval;
    push(i, ready, 1, i * interval);
    push(i + 1, ready, 1, (i + 1) * interval);
    tick((i + 1) * interval);
    tick((i + 2) * interval);
  }
  expect(drawn).toEqual(Array.from({ length: hz }, (_, i) => i));
  expect(released).toEqual([]);
  expect(ticks.size).toBe(0);
});

it("still drops duplicate, out-of-order, stale and excess video frames", () => {
  const { push, tick, drawn, released } = playback(60);
  push(1, 0, 1, 100);
  push(2, 1, 1, 100);
  push(3, 2, 1, 80);
  push(4, 3, 1, 200);
  push(5, 4, 1, 217);
  push(6, 5, 1, 233);
  expect(released).toEqual([1, 2, 3, 4]);
  tick(45);
  expect(drawn).toEqual([6]);
  expect(released).toEqual([1, 2, 3, 4, 5]);
});

it("bases immediate video paints on the last display tick even after a long decoder gap", () => {
  const { push, tick, drawn } = playback(60, true);
  push(1, 0);
  push(2, 15);
  tick(40);
  push(3, 41);
  expect(drawn).toEqual([1, 2]);
  tick(57);
  expect(drawn).toEqual([1, 2, 3]);
  push(4, 500);
  expect(drawn).toEqual([1, 2, 3, 4]);
});

it("drops stale geometry, paints the latest base before a patch and releases both surfaces on teardown", () => {
  const { queue, drawn, released, ticks, push, tick } = playback(60);
  push(1, 0);
  push(2, 10);
  push(3, 20, 2);
  expect(released).toEqual([1, 2]);
  push(4, 31, 2);
  queue.paintLatest();
  expect(released).toEqual([1, 2, 3]);
  expect(drawn).toEqual([4]);
  expect(ticks.size).toBe(0);
  push(5, 48, 2);
  push(6, 63, 2);
  queue.clear();
  tick(64);
  expect(drawn).toEqual([4]);
  expect(released).toEqual([1, 2, 3, 5, 6]);
});
