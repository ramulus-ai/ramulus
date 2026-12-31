import { expect, it, vi } from "vitest";
import { startDeviceDrag } from "./device-drag.ts";

const origin = { x: 12, y: 51 };
it("coalesces motion behind the current receipt and ends once on release", async () => {
  let release!: () => void;
  const first = new Promise<void>((resolve) => {
    release = resolve;
  });
  const send = vi.fn(async (_action: unknown, ok: () => void) => {
    await first;
    ok();
  });
  const drag = startDeviceDrag("a", origin, send);
  drag({ x: 24, y: 44 });
  drag({ x: 33, y: 35 });
  drag({ x: 40, y: 20 }, "up");
  drag({ x: 62, y: 27 }, "cancel");
  expect(send).toHaveBeenCalledOnce();
  release();
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
  const phases = send.mock.calls.map(([action]) => action);
  expect(phases).toEqual([
    expect.objectContaining({ phase: "down", ...origin }),
    expect.objectContaining({ phase: "move", x: 40, y: 20 }),
    expect.objectContaining({ phase: "up", x: 40, y: 20 }),
  ]);
});
it("drops queued movement on blur and never replays a failed command", async () => {
  const send = vi.fn(async (_action: unknown, ok: () => void) => ok());
  const drag = startDeviceDrag("a", origin, send);
  drag({ x: 26, y: 31 });
  drag(origin, "cancel");
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[1]?.[0]).toMatchObject({ phase: "cancel" });
  const unknown = vi.fn(async () => {});
  const next = startDeviceDrag("a", origin, unknown);
  next({ x: 14, y: 28 });
  await Promise.resolve();
  next(origin, "up");
  expect(unknown).toHaveBeenCalledOnce();
});

it("keeps a stationary drag alive until blur and cancels at the last position", async () => {
  vi.useFakeTimers();
  try {
    const send = vi.fn(async (_action: unknown, ok: () => void) => ok());
    const point = { x: 15, y: 25 };
    const drag = startDeviceDrag("a", origin, send);
    drag(point);
    await vi.advanceTimersByTimeAsync(3200);
    drag(undefined, "cancel");
    await vi.advanceTimersByTimeAsync(6000);
    expect(send.mock.calls.map(([action]) => action)).toEqual([
      expect.objectContaining({ phase: "down", ...origin }),
      ...Array.from({ length: 3 }, () => expect.objectContaining({ phase: "move", ...point })),
      expect.objectContaining({ phase: "cancel", ...point }),
    ]);
  } finally {
    vi.useRealTimers();
  }
});

it("preserves the excursion on fast out-and-back drags", async () => {
  const send = vi.fn(async (_action: unknown, ok: () => void) => ok());
  const drag = startDeviceDrag("a", origin, send);
  drag({ x: 40, y: 21 });
  drag({ ...origin }, "up");
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(3));
  expect(send.mock.calls[1]?.[0]).toMatchObject({ phase: "move", x: 40, y: 21 });
  expect(send.mock.calls[2]?.[0]).toMatchObject({ phase: "up", ...origin });
});
