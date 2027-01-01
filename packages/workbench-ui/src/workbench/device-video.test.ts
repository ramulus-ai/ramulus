import type { NativeVideoFrame } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { renderDeviceVideo, videoBackingSize } from "./device-video.ts";
import { surfaceSize } from "./device-viewport.ts";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function harness(stalled = false, desynchronized = false) {
  let tick: FrameRequestCallback | undefined;
  const request = vi.fn((f: FrameRequestCallback) => {
    tick = f;
    return 1;
  });
  vi.stubGlobal("requestAnimationFrame", request);
  const cancel = vi.fn(() => {
    tick = undefined;
  });
  vi.stubGlobal("cancelAnimationFrame", cancel);
  const close = vi.fn(),
    finish = vi.fn();
  const paints: number[] = [];
  const pending: (() => void)[] = [];
  const release = () => {
    const output = pending.shift();
    if (!output) throw new Error("No pending video frame");
    output();
  };
  const context = {
    getContextAttributes: () => ({ desynchronized }),
    drawImage: (f: VideoFrame) => paints.push(f.timestamp),
    setTransform: vi.fn(),
    rotate: vi.fn(),
  };
  const canvas = { width: 0, height: 0, dataset: {}, getContext: () => context } as unknown as HTMLCanvasElement;
  vi.stubGlobal(
    "EncodedVideoChunk",
    class {
      timestamp: number;
      constructor({ timestamp }: EncodedVideoChunkInit) {
        this.timestamp = timestamp;
      }
    },
  );
  vi.stubGlobal(
    "VideoDecoder",
    class {
      output: VideoFrameOutputCallback;
      constructor(init: VideoDecoderInit) {
        this.output = init.output;
      }
      configure = vi.fn();
      close = finish;
      decode({ timestamp }: EncodedVideoChunk) {
        const output = () =>
          this.output({ timestamp, displayWidth: 1080, displayHeight: 2400, close } as unknown as VideoFrame);
        if (stalled) pending.push(output);
        else output();
      }
    },
  );
  const ready = vi.fn();
  const chunk = (timestamp: number, rotation = 0): NativeVideoFrame => ({
    timestamp,
    rotation,
    key: true,
    data: new Uint8Array([0, 0, 0, 1, 103, 100, 0, 51]),
  });
  const render = (video: () => AsyncIterable<NativeVideoFrame>, interacting?: (now: number) => boolean) =>
    renderDeviceVideo(canvas, video, new AbortController().signal, ready, interacting);
  const refresh = (time: number) => {
    const callback = tick;
    tick = undefined;
    callback?.(time);
  };
  return { render, chunk, refresh, paints, ready, context, request, cancel, close, finish, release, canvas };
}

it("keeps logical device coordinates while scaling the canvas backing store to the preview", () => {
  const canvas = {
    width: 1080,
    height: 2400,
    dataset: {},
    clientWidth: 0,
    clientHeight: 0,
    parentElement: { getBoundingClientRect: () => ({ width: 360, height: 800 }) },
  } as unknown as HTMLCanvasElement;
  vi.stubGlobal("window", { devicePixelRatio: 2 });
  expect(videoBackingSize(canvas, 1080, 2400)).toEqual({ width: 720, height: 1600 });
  canvas.dataset.surfaceWidth = "1080";
  canvas.dataset.surfaceHeight = "2400";
  expect(surfaceSize(canvas)).toEqual({ width: 1080, height: 2400 });
});

it("does not enlarge a native-size preview backing store", () => {
  const canvas = {
    width: 1080,
    height: 2400,
    clientWidth: 0,
    clientHeight: 0,
    parentElement: { getBoundingClientRect: () => ({ width: 1440, height: 2600 }) },
  } as unknown as HTMLCanvasElement;
  vi.stubGlobal("window", { devicePixelRatio: 2 });
  expect(videoBackingSize(canvas, 1080, 2400)).toEqual({ width: 1080, height: 2400 });
});

it("applies resize, zoom and pixel density on the next picture without resetting input geometry", async () => {
  const { canvas, render, chunk, refresh, ready, context } = harness();
  const display = { devicePixelRatio: 2 };
  vi.stubGlobal("window", display);
  const bounds = vi.fn(() => ({ width: 400, height: 474 }));
  Object.defineProperty(canvas, "parentElement", { value: { getBoundingClientRect: bounds } });
  async function* video() {
    yield chunk(1);
    refresh(0);
    expect([canvas.width, canvas.height]).toEqual([427, 948]);
    canvas.dataset.previewScale = String(734 / 2400);
    // Resizing a canvas clears it. Keep the idle image until the next paint.
    yield chunk(16668);
    expect(canvas.height).toBe(948);
    refresh(17);
    expect([canvas.width, canvas.height]).toEqual([661, 1468]);
    display.devicePixelRatio = 1;
    yield chunk(33334);
    refresh(34);
    expect([canvas.width, canvas.height]).toEqual([330, 734]);
    canvas.dataset.previewScale = "1.5";
    yield chunk(50001);
    refresh(51);
    expect([canvas.width, canvas.height]).toEqual([1080, 2400]);
    expect(surfaceSize(canvas)).toEqual({ width: 1080, height: 2400 });
    expect(ready).toHaveBeenCalledOnce();
    expect(bounds).toHaveBeenCalledOnce();
    yield chunk(66668, 1);
    refresh(68);
    expect([canvas.width, canvas.height]).toEqual([400, 180]);
    expect(context.rotate).toHaveBeenLastCalledWith(-Math.PI / 2);
    expect(ready).toHaveBeenLastCalledWith(2400, 1080);
  }
  await render(video);
});

it("paces distinct pictures, rotates touch geometry and releases every retained frame", async () => {
  const { render, chunk, refresh, paints, ready, context, cancel, close, finish } = harness();
  async function* video() {
    yield chunk(1);
    yield chunk(2);
    yield chunk(3);
    refresh(0);
    refresh(17);
    expect(paints).toEqual([2, 3]);
    expect(ready).toHaveBeenCalledExactlyOnceWith(1080, 2400);
    yield chunk(3);
    yield chunk(4, 3);
    refresh(33);
    expect(paints).toEqual([2, 3, 5]);
    expect(ready).toHaveBeenLastCalledWith(2400, 1080);
    expect(context.rotate).toHaveBeenCalledWith(-Math.PI * 1.5);
    yield chunk(6, 3);
  }
  await render(video);
  expect(cancel).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledTimes(6);
  expect(finish).toHaveBeenCalledOnce();
});

it("decodes overlapping references without rewinding and replaces pending pictures on rotation", async () => {
  const { render, chunk, refresh, paints, close, ready } = harness();
  async function* video() {
    yield chunk(100);
    refresh(0);
    yield chunk(90, 1);
    yield chunk(95);
    yield chunk(100);
    refresh(16);
    expect(paints).toEqual([100]);
    yield chunk(110);
    yield chunk(110, 1);
    refresh(33);
    expect(paints).toEqual([100, 111]);
    expect(ready).toHaveBeenLastCalledWith(2400, 1080);
  }
  await render(video);
  expect(close).toHaveBeenCalledTimes(6);
});

it("keeps paced frames during input, accelerates a decode burst and expires stalls unconditionally", async () => {
  const { render, chunk, refresh, paints, close } = harness();
  let interacting = false;
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  async function* video() {
    yield chunk(1);
    for (let i = 1; i <= 6; i++) {
      now = (i * 1000) / 60;
      yield chunk(i + 1);
      now += 9;
      refresh(now);
    }
    expect(paints).toEqual([1, 2, 3, 4, 5, 6]);
    interacting = true;
    now += 10;
    yield chunk(8);
    refresh(now);
    expect(paints.at(-1)).toBe(7);
    now += 2;
    yield chunk(9);
    now += 17;
    refresh(now);
    expect(paints.at(-1)).toBe(9);
    interacting = false;
    yield chunk(10);
    now += 17;
    yield chunk(11);
    now += 50;
    refresh(now);
    expect(paints.at(-1)).toBe(11);
  }
  await render(video, () => interacting);
  expect(close).toHaveBeenCalledTimes(11);
});

it("preserves a frame that crosses the refresh boundary by less than a millisecond", async () => {
  const { render, chunk, refresh, paints, close } = harness();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  async function* video() {
    yield chunk(1);
    now = 14.7;
    yield chunk(16668);
    now = 28.2;
    yield chunk(33334);
    now = 29;
    refresh(now);
    now += 16.7;
    refresh(now);
    now += 16.7;
    refresh(now);
  }
  await render(video);
  expect(paints).toEqual([1, 16668, 33334]);
  expect(close).toHaveBeenCalledTimes(3);
});

it("uses capture cadence when three consecutive pictures finish decoding together", async () => {
  const { render, chunk, refresh, paints, close } = harness();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  async function* video() {
    yield chunk(1);
    refresh(now);
    now = 13;
    yield chunk(16668);
    yield chunk(33334);
    yield chunk(50001);
    for (const time of [16, 33, 50]) {
      now = time;
      refresh(now);
    }
  }
  await render(video);
  expect(paints).toEqual([1, 16668, 33334, 50001]);
  expect(close).toHaveBeenCalledTimes(4);
});

it("catches up on the first refresh after an overflowing read and resumes normal pacing", async () => {
  const { render, chunk, refresh, paints, close } = harness();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  async function* video() {
    yield chunk(1);
    refresh(now);
    now = 491;
    for (let i = 1; i <= 19; i++) yield chunk(1 + i * 16667);
    now = 500;
    refresh(now);
    expect(paints).toEqual([1, 316674]);
    now = 505;
    yield chunk(333341);
    now = 515;
    yield chunk(350008);
    now = 517;
    refresh(now);
    now = 534;
    refresh(now);
  }
  await render(video);
  expect(paints).toEqual([1, 316674, 333341, 350008]);
  expect(close).toHaveBeenCalledTimes(22);
});

it.each([true, false])(
  "drains stale references without replaying the backlog (desynchronized=%s)",
  async (lowLatency) => {
    const { render, chunk, refresh, paints, release, close } = harness(true, lowLatency);
    let now = 0;
    const start = 1_798_409_000_000_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    async function* video() {
      yield chunk(start);
      release();
      refresh(now);
      now = 490;
      yield chunk(start + 16667);
      yield chunk(start + 33334);
      yield chunk(start + 500000);
      release();
      now = 496;
      refresh(now);
      release();
      expect(paints).toEqual([start]);
      now = 501;
      release();
      expect(paints).toEqual(lowLatency ? [start, start + 500000] : [start]);
      now = 504;
      refresh(now);
      expect(paints).toEqual([start, start + 500000]);
      now = 517;
      yield chunk(start + 516667);
      release();
      now = 521;
      refresh(now);
      expect(paints.at(-1)).toBe(start + 516667);
    }
    await render(video, () => now > 0);
    expect(close).toHaveBeenCalledTimes(5);
  },
);

it("excludes time waiting for the previous refresh from the recovery budget", async () => {
  const { render, chunk, refresh, paints, release } = harness(true, true);
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  async function* video() {
    yield chunk(1);
    release();
    now = 25;
    refresh(now);
    now = 500;
    yield chunk(16668);
    yield chunk(478001);
    yield chunk(500001);
    release();
    now = 501;
    release();
    expect(paints).toEqual([1]);
    now = 502;
    release();
    expect(paints).toEqual([1, 500001]);
  }
  await render(video);
});

it("does not extend recovery on each delayed output or lose its fallback when decoding stalls", async () => {
  const { render, chunk, refresh, paints, release, close, finish } = harness(true);
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  async function* video() {
    yield chunk(1);
    release();
    refresh(now);
    now = 300;
    for (const stamp of [16668, 33334, 50001]) yield chunk(stamp);
    release();
    now = 316;
    refresh(now);
    expect(paints).toEqual([1]);
    now = 325;
    release();
    now = 334;
    refresh(now);
    expect(paints).toEqual([1, 33334]);
  }
  await render(video);
  expect(close).toHaveBeenCalledTimes(3);
  expect(finish).toHaveBeenCalledOnce();
});

it("shows a single late update and clears a pending recovery on rotation", async () => {
  const { render, chunk, refresh, paints, release, ready, close } = harness(true);
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  async function* video() {
    yield chunk(1);
    release();
    refresh(now);
    now = 200;
    yield chunk(16668);
    release();
    refresh(now);
    expect(paints).toEqual([1, 16668]);
    now = 500;
    yield chunk(33334);
    yield chunk(33334, 1);
    yield chunk(50001, 1);
    release();
    release();
    refresh(now);
    expect(paints).toEqual([1, 16668, 33335]);
    expect(ready).toHaveBeenLastCalledWith(2400, 1080);
  }
  await render(video);
  expect(close).toHaveBeenCalledTimes(4);
});

it("expires both delayed pictures if a fresh decode lands just before a stalled refresh", async () => {
  const { render, chunk, refresh, paints, close } = harness();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  async function* video() {
    yield chunk(1);
    now = 17;
    yield chunk(2);
    now = 61;
    yield chunk(3);
    now = 62;
    refresh(now);
  }
  await render(video);
  expect(paints).toEqual([3]);
  expect(close).toHaveBeenCalledTimes(3);
});

it("bounds retained GPU surfaces before the first paint and resumes pacing during input", async () => {
  const { render, chunk, refresh, paints, close } = harness();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  async function* video() {
    for (let i = 1; i <= 6; i++) yield chunk(i);
    // Close excess surfaces even while no refresh is available.
    expect(close).toHaveBeenCalledTimes(3);
    refresh(now);
    expect(paints).toEqual([5]);
    now = 17;
    yield chunk(7);
    now = 34;
    yield chunk(8);
    now += 0.5;
    refresh(now);
    expect(paints).toEqual([5, 6]);
    now += 17;
    refresh(now);
    now += 17;
    refresh(now);
    expect(paints).toEqual([5, 6, 7, 8]);
  }
  await render(video, () => true);
  expect(close).toHaveBeenCalledTimes(8);
});

it.each([true, false])("requests one refresh ahead only on a low-latency canvas (%s)", async (lowLatency) => {
  const { render, chunk, refresh, paints, request, cancel, close } = harness(false, lowLatency);
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  async function* video() {
    yield chunk(1);
    refresh(now);
    expect(request).toHaveBeenCalledTimes(lowLatency ? 2 : 1);
    now = 15;
    yield chunk(16_668);
    expect(request).toHaveBeenCalledTimes(2);
    now = 17;
    refresh(now);
    now = 34;
    refresh(now);
    now = 51;
    refresh(now);
    expect(paints).toEqual([1, 16_668]);
    expect(request).toHaveBeenCalledTimes(lowLatency ? 3 : 2);
    now = 80;
    yield chunk(83_334);
    expect(paints).toEqual([1, 16_668]);
    now = 84;
    refresh(now);
    expect(paints).toEqual([1, 16_668, 83_334]);
  }
  await render(video);
  expect(cancel).toHaveBeenCalledTimes(lowLatency ? 1 : 0);
  expect(close).toHaveBeenCalledTimes(3);
});

it("keeps a delayed decode and its successor on separate refreshes after a source gap", async () => {
  const { render, chunk, refresh, paints, release, close } = harness(true, true);
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  async function* video() {
    yield chunk(1);
    release();
    refresh(now);
    now = 17;
    refresh(now);
    now = 35;
    yield chunk(33_334);
    yield chunk(50_001);
    release();
    now = 49;
    release();
    expect(paints).toEqual([1]);
    now = 50;
    refresh(now);
    expect(paints).toEqual([1, 33_334]);
    now = 67;
    refresh(now);
    expect(paints).toEqual([1, 33_334, 50_001]);
  }
  await render(video);
  expect(close).toHaveBeenCalledTimes(3);
});

it("submits the first input after idle early without overwriting a moving picture", async () => {
  const { render, chunk, refresh, paints, close, cancel } = harness(false, true);
  let active = false;
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  async function* video() {
    yield chunk(1);
    expect(paints).toEqual([]);
    refresh(0);
    active = true;
    now = 1;
    yield chunk(2);
    expect(paints).toEqual([1]);
    now = 17;
    refresh(now);
    expect(paints).toEqual([1, 2]);
    now = 80;
    yield chunk(3);
    expect(cancel).toHaveBeenCalledOnce();
    expect(paints).toEqual([1, 2, 3]);
    yield chunk(4);
    now = 83;
    refresh(now);
    expect(paints).toEqual([1, 2, 3]);
    now = 100;
    refresh(now);
    expect(paints).toEqual([1, 2, 3, 4]);
    now = 101;
    yield chunk(5);
  }
  await render(video, () => active);
  expect(close).toHaveBeenCalledTimes(5);
  expect(cancel).toHaveBeenCalledTimes(2);
});

it("falls back if the capture clock resets instead of freezing the last picture", async () => {
  const { render, chunk, refresh, close } = harness();
  async function* video() {
    yield chunk(2_000_000);
    refresh(0);
    yield chunk(1);
  }
  await expect(render(video)).rejects.toThrow("capture clock reset");
  expect(close).toHaveBeenCalledOnce();
});

it("unblocks the bounded submission queue when a decoder accepts data but never outputs", async () => {
  vi.useFakeTimers();
  const { render, chunk, finish, paints } = harness(true);
  let submitted = 0;
  async function* video() {
    while (submitted < 20) yield chunk(++submitted);
  }
  const stopped = expect(render(video)).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(1499);
  expect(submitted).toBe(7);
  await vi.advanceTimersByTimeAsync(1);
  await stopped;
  expect(finish).toHaveBeenCalledOnce();
  expect(paints).toEqual([]);
  expect(vi.getTimerCount()).toBe(0);
});

it("shows a distinct picture per refresh when input and decode cross the same boundary", async () => {
  const { render, chunk, refresh, paints, close } = harness(false, true);
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const visible: number[] = [];
  async function* video() {
    // Build a one-frame lead, then alternate which side of the refresh
    // the next decode falls on. An immediate draw after a paced one can
    // look correct in the draw count while replacing its predecessor.
    yield chunk(1);
    for (let i = 2; i <= 120; i++) {
      const vsync = ((i - 1) * 1000) / 60;
      const late = i % 2 === 1;
      now = vsync - 1;
      if (!late) yield chunk(i);
      now = vsync;
      refresh(now);
      now = vsync + 1;
      if (late) yield chunk(i);
      visible.push(paints.at(-1) ?? 0);
    }
    now += 1000 / 60;
    refresh(now);
    visible.push(paints.at(-1) ?? 0);
  }
  await render(video, (time) => time > 50);
  expect(visible).toEqual(Array.from({ length: 120 }, (_, i) => i + 1));
  expect(close).toHaveBeenCalledTimes(120);
});

it.each([120, 240])("gives a fresh picture at most one spare refresh at %i Hz", async (hz) => {
  const { render, chunk, refresh, paints, close } = harness();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  async function* video() {
    yield chunk(1);
    refresh(now);
    now = 1000 / hz;
    yield chunk(16_668);
    refresh(now);
    expect(paints).toEqual([1]);
    now += 1000 / hz;
    refresh(now);
    expect(paints).toEqual([1, 16_668]);
  }
  await render(video);
  expect(close).toHaveBeenCalledTimes(2);
});

it.each([
  { mode: "90 Hz", refreshMs: 1000 / 90 },
  { mode: "60 Hz with a late previous callback", refreshMs: 1000 / 60 },
  { mode: "input", refreshMs: 8 },
  { mode: "rotation", refreshMs: 8 },
  { mode: "backlog", refreshMs: 8 },
  { mode: "old picture", refreshMs: 9 },
  { mode: "capture burst", refreshMs: 8 },
])("does not add a refresh for $mode", async ({ mode, refreshMs }) => {
  const { render, chunk, refresh, paints, close } = harness(false, true);
  let now = refreshMs > 15 ? 8 : 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const next = mode === "capture burst" ? 5000 : 16_668;
  async function* video() {
    yield chunk(1);
    refresh(0);
    now = mode === "old picture" ? 0 : refreshMs;
    yield chunk(next, mode === "rotation" ? 1 : 0);
    if (mode === "backlog") yield chunk(33_334);
    now = refreshMs;
    refresh(now);
    expect(paints).toEqual([1, next]);
  }
  await render(video, (time) => mode === "input" && time > 0);
  expect(close).toHaveBeenCalledTimes(mode === "backlog" ? 3 : 2);
});

it("paces 7200 full intervals through two overlapping renewals with delayed decoder output", async () => {
  const { render, chunk, refresh, paints, close, ready, release } = harness(true, true);
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  const expected: number[] = [];
  async function* video() {
    for (let i = 1; i <= 7201; i++) {
      now = (i * 1000) / 60;
      const stamp = Math.round(now * 1000);
      // The replacement reader can repeat one or more old references.
      // Let the decoder receive the live picture before releasing the batch.
      const overlap = i === 3270 ? 1 : i === 6540 ? 2 : 0;
      for (let j = overlap; j > 0; j--) yield chunk(expected.at(-j)!);
      expected.push(stamp);
      yield chunk(stamp);
      now += 3;
      for (let j = 0; j <= overlap; j++) release();
      now += 1;
      refresh(now);
    }
  }
  await render(video);
  expect(paints).toEqual(expected);
  expect(ready).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledTimes(7204);
});

it.each([5, 10])("keeps adjacent frames after a late decode even with %i ms of spare time", async (lead) => {
  const { render, chunk, refresh, paints } = harness();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  async function* video() {
    yield chunk(1);
    refresh(0);
    // Miss one refresh, then receive two pictures before the next one.
    now = 1000 / 60;
    refresh(now);
    now += 1;
    yield chunk(2);
    for (let i = 2; i < 12; i++) {
      now = (i * 1000) / 60 - lead;
      yield chunk(i + 1);
      now += lead;
      refresh(now);
    }
    refresh(now + 1000 / 60);
  }
  await render(video);
  expect(paints).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
});

it.each([
  { fired: 55.6, scheduled: 49, expected: [1, 2, 3] },
  { fired: 55.6, scheduled: 55.6, expected: [1, 3] },
  { fired: 59, scheduled: 49, expected: [1, 3] },
])(
  "accounts for a late refresh callback at $fired ms scheduled for $scheduled ms",
  async ({ fired, scheduled, expected }) => {
    const { render, chunk, refresh, paints, close } = harness();
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    async function* video() {
      // A measured 60 Hz sequence. The second callback ran 6.6 ms after
      // its frame timestamp even though the refresh clock stayed regular.
      yield chunk(1);
      now = 17;
      yield chunk(2);
      now = 33.7;
      yield chunk(3);
      now = 34.5;
      refresh(32.3);
      now = fired;
      refresh(scheduled);
      now = 67.6;
      refresh(65.7);
    }
    await render(video);
    expect(paints).toEqual(expected);
    expect(close).toHaveBeenCalledTimes(3);
  },
);
