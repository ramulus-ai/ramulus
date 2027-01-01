import { NATIVE_VIDEO_TYPE, NativeRead, NativeVideoPackets } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { deviceVideo } from "./device-video.ts";
import { DeviceVideoEmptyStream, DeviceVideoKeyframeTimeout } from "./errors.ts";

function packet(flags = 1, bytes = [0, 0, 0, 1, 103]) {
  const out = new Uint8Array(16 + bytes.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, bytes.length);
  out[4] = flags;
  view.setBigUint64(8, 1798392900123456n);
  out.set(bytes, 16);
  return out;
}
const response = (...chunks: Uint8Array[]) =>
  new Response(
    new ReadableStream({
      start(c) {
        for (const p of chunks) c.enqueue(p);
        c.close();
      },
    }),
    { headers: { "content-type": NATIVE_VIDEO_TYPE } },
  );
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});
it("requires the AVD name and never accepts a supplied port or path", () => {
  const req = { kind: "video", id: "android:1:emulator-5554" };
  expect(NativeRead.safeParse(req).success).toBe(false);
  expect(NativeRead.safeParse({ ...req, avd: "Phone", port: 5554 }).success).toBe(false);
  expect(NativeRead.safeParse({ ...req, avd: "../Phone" }).success).toBe(false);
  expect(NativeRead.safeParse({ ...req, avd: "Phone" }).success).toBe(true);
});
it("reassembles every possible header split, payload split and coalesced heartbeat", () => {
  const first = packet(7),
    idle = packet(0, []),
    delta = packet(6, [0, 0, 1, 65]);
  const data = Uint8Array.of(...first, ...idle, ...delta);
  for (let i = 0; i <= data.length; i++) {
    const packets = new NativeVideoPackets();
    expect([...packets.push(data.subarray(0, i)), ...packets.push(data.subarray(i))]).toEqual([first, idle, delta]);
    const owned = new NativeVideoPackets();
    const received: Uint8Array[] = [];
    for (const bytes of [data.slice(0, i), data.slice(i)]) {
      for (const frame of owned.push(bytes, "take"))
        received.push(structuredClone(frame, { transfer: [frame.buffer] }));
    }
    expect(received).toEqual([first, idle, delta]);
  }
});
it("transfers an isolated fetch buffer to the decoder without copying or detaching its successor", async () => {
  const key = packet();
  const delta = packet(0);
  const frames = deviceVideo(async () => response(key, delta), new AbortController().signal);
  try {
    for (const bytes of [key, delta]) {
      const frame = await frames.next();
      if (frame.done) throw new Error("missing frame");
      expect(frame.value.data.buffer).toBe(bytes.buffer);
      const copy = structuredClone(frame.value.data, { transfer: [frame.value.data.buffer] });
      expect(copy).toEqual(packet().subarray(16));
      expect(bytes.byteLength).toBe(0);
    }
  } finally {
    await frames.return(undefined);
  }
});
it("keeps borrowed buffers and pooled views isolated even when they contain one complete frame", () => {
  const packets = new NativeVideoPackets();
  const borrowed = packet();
  const slab = Uint8Array.of(0, ...borrowed, 0);
  const [copy] = packets.push(borrowed);
  const [view] = packets.push(slab.subarray(1, -1), "take");
  expect(copy).toEqual(borrowed);
  expect(copy?.buffer).not.toBe(borrowed.buffer);
  expect(view).toEqual(borrowed);
  expect(view?.buffer).not.toBe(slab.buffer);
});
it("rejects invalid lengths, reserved bits, missing keyframes and truncated reads", async () => {
  const large = packet();
  large[0] = 255;
  const reserved = packet();
  reserved[6] = 3;
  for (const invalid of [large, packet(8), reserved, packet(0), packet().slice(0, 18)]) {
    const frames = deviceVideo(async () => response(invalid), new AbortController().signal);
    await expect(frames.next()).rejects.toThrow();
  }
});
it("distinguishes an empty video response from a truncated or malformed first packet", async () => {
  const signal = new AbortController().signal;
  for (const chunks of [[], [new Uint8Array()]]) {
    await expect(deviceVideo(async () => response(...chunks), signal).next()).rejects.toBeInstanceOf(
      DeviceVideoEmptyStream,
    );
  }
  for (const invalid of [packet().slice(0, 1), packet(0), packet(8)]) {
    const frames = deviceVideo(async () => response(invalid), signal);
    await expect(frames.next()).rejects.not.toBeInstanceOf(DeviceVideoEmptyStream);
  }
});

it("distinguishes an accepted stream waiting for a keyframe from caller cancellation", async () => {
  vi.useFakeTimers();
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  for (const cancel of [false, true]) {
    clock.mockReturnValue(0);
    const controller = new AbortController();
    const release = vi.fn();
    const frames = deviceVideo(
      async () =>
        new Response(
          new ReadableStream({
            start(c) {
              c.enqueue(packet().slice(0, 17));
            },
            cancel: release,
          }),
          { headers: { "content-type": NATIVE_VIDEO_TYPE } },
        ),
      controller.signal,
    );
    const result = cancel
      ? expect(frames.next()).rejects.toMatchObject({ name: "AbortError" })
      : expect(frames.next()).rejects.toBeInstanceOf(DeviceVideoKeyframeTimeout);
    clock.mockReturnValue(6499);
    await vi.advanceTimersByTimeAsync(6499);
    expect(release).not.toHaveBeenCalled();
    if (cancel) controller.abort();
    clock.mockReturnValue(6500);
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(release).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  }
});

it("authenticates the next lease during playback and releases both readers", async () => {
  vi.useFakeTimers();
  const { frames, signals, streams, parent } = liveReaders(true);
  expect((await frames.next()).value).toMatchObject({ key: true, rotation: 1, timestamp: 1798392900123456 });
  vi.spyOn(performance, "now").mockReturnValue(55000);
  streams[0]?.enqueue(packet(2));
  const delta = await frames.next();
  expect(delta.value).toMatchObject({ key: false });
  expect(signals).toHaveLength(2);
  expect((await frames.next()).value).toMatchObject({ key: true });
  expect(signals[0]?.aborted).toBe(true);
  const pending = frames.next();
  parent.abort();
  await expect(pending).rejects.toThrow();
  expect(signals[1]?.aborted).toBe(true);
});

function liveReaders(immediate = false) {
  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const signals: AbortSignal[] = [];
  const parent = new AbortController();
  const frames = deviceVideo(async (signal) => {
    signals.push(signal);
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          streams.push(controller);
          if (immediate || streams.length === 1) controller.enqueue(packet(3));
        },
      }),
      { headers: { "content-type": NATIVE_VIDEO_TYPE } },
    );
  }, parent.signal);
  return { frames, streams, signals, parent };
}

it("keeps playing through split renewal headers and hands off even when the old reader stalls", async () => {
  vi.useFakeTimers();
  const { frames, streams, signals } = liveReaders();
  await frames.next();
  vi.spyOn(performance, "now").mockReturnValue(55_000);
  streams[0]?.enqueue(packet(0));
  await frames.next();
  const first = packet(3);
  streams[1]?.enqueue(first.subarray(0, 18));
  await vi.advanceTimersByTimeAsync(1);
  expect(signals[0]?.aborted).toBe(false);
  streams[0]?.enqueue(packet(2));
  expect((await frames.next()).value).toMatchObject({ key: false, rotation: 1 });
  const awaiting = frames.next();
  streams[1]?.enqueue(Uint8Array.of(...first.subarray(18), ...packet(4)));
  expect((await awaiting).value).toMatchObject({ key: true, rotation: 1 });
  expect(signals[0]?.aborted).toBe(true);
  expect((await frames.next()).value).toMatchObject({ key: false, rotation: 2 });
  await frames.return(undefined);
  expect(signals[1]?.aborted).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it("stops a blocked old reader immediately when the replacement loses authorization", async () => {
  vi.useFakeTimers();
  const { frames, streams, signals } = liveReaders();
  await frames.next();
  vi.spyOn(performance, "now").mockReturnValue(55_000);
  streams[0]?.enqueue(packet(0));
  await frames.next();
  const awaiting = frames.next();
  streams[1]?.error(new Error("Access denied"));
  await expect(awaiting).rejects.toThrow("Access denied");
  expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
  expect(vi.getTimerCount()).toBe(0);
});

it("expires silent streams after the last complete packet, including a heartbeat", async () => {
  vi.useFakeTimers();
  const { frames, streams } = liveReaders();
  await frames.next();
  await vi.advanceTimersByTimeAsync(3000);
  streams[0]?.enqueue(packet(0, []));
  await frames.next();
  const awaiting = expect(frames.next()).rejects.toThrow();
  await vi.advanceTimersByTimeAsync(3499);
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(2);
  await awaiting;
  expect(vi.getTimerCount()).toBe(0);
});

it("stops sustained drift with independent clocks but tolerates transient delay", async () => {
  vi.useFakeTimers();
  const { frames, streams } = liveReaders();
  await frames.next();
  for (const [offset, timestamp] of [
    [300, 1],
    [310, 310000],
    [600, 310001],
    [900, 310002],
  ] as const) {
    await vi.advanceTimersByTimeAsync(offset - performance.now());
    const data = packet(0);
    new DataView(data.buffer).setBigUint64(8, 1798392900123456n + BigInt(timestamp));
    streams[0]?.enqueue(data);
    if (offset === 900) await expect(frames.next()).rejects.toThrow("falling behind");
    else expect((await frames.next()).done).toBe(false);
  }
});

it("does not count repeated static keyframes as a growing transport delay", async () => {
  vi.useFakeTimers();
  const { frames, streams } = liveReaders();
  await frames.next();
  for (let i = 0; i < 4; i++) {
    await vi.advanceTimersByTimeAsync(1000);
    streams[0]?.enqueue(packet());
    expect((await frames.next()).done).toBe(false);
  }
  await frames.return(undefined);
});

it("cancels both leases during a partial keyframe without waiting for another packet", async () => {
  vi.useFakeTimers();
  const { frames, streams, signals, parent } = liveReaders();
  await frames.next();
  vi.spyOn(performance, "now").mockReturnValue(55_000);
  streams[0]?.enqueue(packet(0));
  await frames.next();
  streams[1]?.enqueue(packet().slice(0, 17));
  const pending = frames.next();
  parent.abort();
  await expect(pending).rejects.toThrow();
  expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
  expect(vi.getTimerCount()).toBe(0);
});
