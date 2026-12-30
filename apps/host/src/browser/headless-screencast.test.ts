import { afterEach, expect, it, vi } from "vitest";
import { headlessScreencast } from "./headless-screencast.ts";

afterEach(() => {
  vi.useRealTimers();
});

const full = { maxWidth: 1440, maxHeight: 900 };
const motion = { maxWidth: 1152, maxHeight: 720 };
const delivered = () => Promise.resolve();

function setup(size = full) {
  vi.useFakeTimers();
  const start = vi.fn(async (_size: typeof full) => {});
  const stop = vi.fn(async () => {});
  const cast = headlessScreencast(size, start, stop);
  const frames = (gap: (i: number) => number, age: number) => {
    for (let i = 0; i < 24; i++) {
      vi.advanceTimersByTime(gap(i));
      cast.accept(Date.now() - age);
    }
  };
  const overloaded = () => frames((i) => (i % 5 ? 17 : 33), 24);
  return { cast, start, stop, frames, overloaded };
}

it("leaves steady motion, periodic updates and small captures alone", async () => {
  const { cast, start, frames } = setup();
  frames(() => 17, 25);
  frames(() => 33, 25);
  frames(() => 200, 80);
  frames((i) => (i % 5 ? 17 : 33), 8);
  await vi.advanceTimersByTimeAsync(500);
  expect(start).toHaveBeenCalledOnce();
  await cast.close();
  const small = setup(motion);
  small.overloaded();
  await vi.advanceTimersByTimeAsync(500);
  expect(small.start).toHaveBeenCalledOnce();
  await small.cast.close();
});

it("reduces pixel work once under sustained load and restores the exact original size on idle", async () => {
  const { cast, start, stop, overloaded } = setup();
  overloaded();
  await vi.advanceTimersByTimeAsync(0);
  expect(start.mock.calls).toEqual([[full], [motion]]);
  overloaded();
  await vi.advanceTimersByTimeAsync(399);
  expect(start).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(start.mock.calls).toEqual([[full], [motion], [full]]);
  expect(stop).toHaveBeenCalledTimes(2);
  await cast.close();
  expect(vi.getTimerCount()).toBe(0);
});

it("recovers from rejected resizing without retrying on an idle page", async () => {
  const { cast, start, overloaded } = setup();
  start.mockRejectedValueOnce(new Error("unsupported size"));
  overloaded();
  await vi.advanceTimersByTimeAsync(900);
  expect(start.mock.calls).toEqual([[full], [motion], [full]]);
  expect(vi.getTimerCount()).toBe(0);
  await cast.close();
});

it("budgets only high-bandwidth paired motion and restores detail for a local viewer or still page", async () => {
  const { cast, start } = setup();
  const burst = async (bytes: number, gap = 17) => {
    for (let i = 0; i < 12; i++) {
      vi.advanceTimersByTime(gap);
      cast.accept(Date.now(), bytes);
    }
    await vi.advanceTimersByTimeAsync(0);
  };
  await burst(50_000);
  cast.setRemoteOnly(true);
  await burst(16_000);
  await burst(50_000, 80);
  expect(start).toHaveBeenCalledOnce();
  await burst(35_000);
  const compact = { maxWidth: 960, maxHeight: 600, quality: 64 };
  expect(start).toHaveBeenLastCalledWith(compact);
  cast.setRemoteOnly(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(start).toHaveBeenLastCalledWith(full);
  cast.setRemoteOnly(true);
  await burst(50_000);
  await vi.advanceTimersByTimeAsync(400);
  expect(start.mock.calls).toEqual([
    [full],
    [compact],
    [full],
    [{ maxWidth: 768, maxHeight: 480, quality: 54 }],
    [full],
  ]);
  await cast.close();
});

it("detects half-rate capture during fast remote scrolling even below the JPEG bandwidth threshold", async () => {
  const { cast, start } = setup();
  const scroll = async (moves: number) => {
    for (let i = 0; i < 7; i++) {
      for (let n = 0; n < moves; n++) void cast.wheel(delivered);
      vi.advanceTimersByTime(33);
      cast.accept(Date.now(), 44_000);
    }
    await vi.advanceTimersByTimeAsync(0);
  };
  await scroll(2);
  cast.setRemoteOnly(true);
  await scroll(0);
  await vi.advanceTimersByTimeAsync(501);
  await scroll(1);
  expect(start).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(501);
  await scroll(2);
  expect(start.mock.calls).toEqual([[full], [{ maxWidth: 768, maxHeight: 480, quality: 54 }]]);
  await scroll(2);
  expect(start).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(400);
  expect(start).toHaveBeenLastCalledWith(full);
  await cast.close();
});

it("reacts if capture slows partway through the first bandwidth sample", async () => {
  const { cast, start } = setup();
  cast.setRemoteOnly(true);
  for (const gap of [17, 17, 16, 17, 17, 16, 50, 34, 33, 33]) {
    expect(start).toHaveBeenCalledOnce();
    for (let n = 0; n < Math.round(gap / 17); n++) void cast.wheel(delivered);
    vi.advanceTimersByTime(gap);
    cast.accept(Date.now(), 46_000);
    await vi.advanceTimersByTimeAsync(0);
  }
  expect(start).toHaveBeenLastCalledWith({ maxWidth: 768, maxHeight: 480, quality: 54 });
  await cast.close();
});

async function pairedSwipe() {
  const { cast, start } = setup();
  cast.setRemoteOnly(true);
  for (let i = 0; i < 3; i++) cast.backpressure();
  await vi.advanceTimersByTimeAsync(0);
  for (let i = 0; i < 10; i++) {
    cast.accept(Date.now());
    void cast.wheel(delivered);
    await vi.advanceTimersByTimeAsync(17);
    void cast.wheel(delivered);
    await vi.advanceTimersByTimeAsync(16);
  }
  expect(start).toHaveBeenCalledTimes(2);
  return cast;
}

it("separates paired wheel updates at a repeated half-rate capture boundary without restarting capture", async () => {
  const cast = await pairedSwipe();
  const send = vi.fn(delivered);
  cast.accept(Date.now() + 2);
  const receipt = cast.wheel(send);
  expect(send).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(9);
  await receipt;
  expect(send).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(15);
  void cast.wheel(send);
  expect(send).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(100);
  cast.accept(Date.now());
  void cast.wheel(send);
  expect(send).toHaveBeenCalledTimes(3);
  await cast.close();
});

it("keeps a single dispatch cadence across small shifts near the middle of a refresh", async () => {
  const cast = await pairedSwipe();
  const sent: number[] = [];
  for (const phase of [8, 9, 10, 9, 8, 7, 6, 9]) {
    cast.accept(Date.now() - phase);
    const at = Date.now();
    const receipt = cast.wheel(async () => sent.push(Date.now() - at));
    await vi.advanceTimersByTimeAsync(17);
    await receipt;
  }
  expect(sent).toEqual([0, 0, 11, 12, 12, 12, 0, 0]);
  await cast.close();
});

it("never delays clean scrolling, sparse input or input with a local viewer", async () => {
  const { cast } = setup();
  cast.setRemoteOnly(true);
  const send = vi.fn(delivered);
  for (let i = 1; i <= 30; i++) {
    cast.accept(Date.now());
    void cast.wheel(send);
    expect(send).toHaveBeenCalledTimes(i);
    await vi.advanceTimersByTimeAsync(i < 15 ? 17 : 50);
  }
  await cast.close();
  const paired = await pairedSwipe();
  paired.setRemoteOnly(false);
  paired.accept(Date.now());
  void paired.wheel(send);
  expect(send).toHaveBeenCalledTimes(31);
  await paired.close();
});

it("flushes a waiting wheel before later input and keeps its receipt tied to the driver", async () => {
  const cast = await pairedSwipe();
  cast.accept(Date.now());
  let finish!: () => void;
  const result = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const send = vi.fn(() => result);
  const confirmed = vi.fn();
  const receipt = cast.wheel(send).then(confirmed);
  expect(send).not.toHaveBeenCalled();
  cast.flushWheel();
  expect(send).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(50);
  expect(confirmed).not.toHaveBeenCalled();
  finish();
  await receipt;
  expect(confirmed).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
  await cast.close();
});

it("sends a burst in order and never replays a flushed wheel", async () => {
  const cast = await pairedSwipe();
  const moves: number[] = [];
  const send = (delta: number) => cast.wheel(async () => moves.push(delta));
  cast.accept(Date.now());
  const first = send(12);
  expect(moves).toEqual([]);
  const second = send(-4);
  expect(moves).toEqual([12]);
  await vi.advanceTimersByTimeAsync(16);
  await Promise.all([first, second]);
  expect(moves).toEqual([12, -4]);
  await cast.close();
});

it.each(["abort", "close"])("discards a pending wheel on %s", async (reason) => {
  const cast = await pairedSwipe();
  const controller = new AbortController();
  const send = vi.fn(delivered);
  cast.accept(Date.now());
  const result = expect(cast.wheel(send, controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  if (reason === "abort") controller.abort();
  else await cast.close();
  await result;
  await vi.advanceTimersByTimeAsync(50);
  expect(send).not.toHaveBeenCalled();
  if (reason === "abort") await cast.close();
  expect(vi.getTimerCount()).toBe(0);
});

it("shrinks once when all paired viewers keep falling behind and restores detail after motion", async () => {
  const { cast, start } = setup();
  cast.setRemoteOnly(true);
  for (let i = 0; i < 8; i++) {
    await vi.advanceTimersByTimeAsync(32);
    cast.accept(Date.now(), 30_000);
    cast.backpressure();
  }
  expect(start.mock.calls).toEqual([[full], [{ maxWidth: 768, maxHeight: 480, quality: 54 }]]);
  await vi.advanceTimersByTimeAsync(401);
  expect(start).toHaveBeenLastCalledWith(full);
  await cast.close();
});

it("continues checking paired capture pressure after the first bandwidth reduction", async () => {
  const { cast, start, overloaded, frames } = setup();
  cast.setRemoteOnly(true);
  for (let i = 0; i < 12; i++) {
    vi.advanceTimersByTime(17);
    cast.accept(Date.now(), 35_000);
  }
  await vi.advanceTimersByTimeAsync(0);
  expect(start).toHaveBeenLastCalledWith({ maxWidth: 960, maxHeight: 600, quality: 64 });
  frames(() => 17, 5);
  expect(start).toHaveBeenCalledTimes(2);
  overloaded();
  await vi.advanceTimersByTimeAsync(0);
  expect(start).toHaveBeenLastCalledWith({ maxWidth: 768, maxHeight: 480, quality: 54 });
  overloaded();
  expect(start).toHaveBeenCalledTimes(3);
  cast.setRemoteOnly(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(start).toHaveBeenLastCalledWith(full);
  await cast.close();
});

it("keeps a busy paired page compact across stalls without reducing low-rate clean updates", async () => {
  const { cast, start } = setup();
  cast.setRemoteOnly(true);
  const update = async (age: number) => {
    await vi.advanceTimersByTimeAsync(130);
    cast.accept(Date.now() - age, 50_000);
    await vi.advanceTimersByTimeAsync(0);
  };
  for (let n = 0; n < 6; n++) await update(5);
  expect(start).toHaveBeenCalledOnce();
  for (let n = 0; n < 10; n++) await update(75);
  expect(start.mock.calls).toEqual([[full], [{ maxWidth: 768, maxHeight: 480, quality: 54 }]]);
  await vi.advanceTimersByTimeAsync(401);
  expect(start).toHaveBeenLastCalledWith(full);
  await cast.close();
});

it("does not loop when the target rejects a stop while restoring a local viewer", async () => {
  const { cast, start, stop } = setup();
  cast.setRemoteOnly(true);
  for (let i = 0; i < 3; i++) cast.backpressure();
  await vi.advanceTimersByTimeAsync(0);
  stop.mockRejectedValueOnce(new Error("target closed"));
  cast.setRemoteOnly(false);
  await vi.advanceTimersByTimeAsync(500);
  expect(stop).toHaveBeenCalledTimes(2);
  expect(start).toHaveBeenCalledTimes(2);
  await cast.close();
});

it("never restarts a closed page during resizing or an idle timeout", async () => {
  for (const duringStop of [true, false]) {
    const { cast, start, overloaded } = setup();
    overloaded();
    if (!duringStop) await vi.advanceTimersByTimeAsync(0);
    await cast.close();
    await vi.advanceTimersByTimeAsync(500);
    expect(start).toHaveBeenCalledTimes(duringStop ? 1 : 2);
    expect(vi.getTimerCount()).toBe(0);
  }
});
