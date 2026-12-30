import { encodeBrowserFrame } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { browserLiveFrames } from "./live-frames.ts";

it("keeps an idle direct viewer alive without repeating its last picture or queuing heartbeats", async () => {
  vi.useFakeTimers();
  const stream = browserLiveFrames(
    new AbortController().signal,
    async (push) => {
      push({ dataBase64: "AQ==", mime: "image/jpeg", width: 100, height: 100, timestamp: 1 });
      return () => {};
    },
    () => () => {},
    () => true,
    false,
  );
  const reader = stream.getReader();
  try {
    expect((await reader.read()).value).toHaveLength(9);
    const beat = vi.fn();
    void reader.read().then(beat);
    await vi.advanceTimersByTimeAsync(2999);
    expect(beat).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(beat).toHaveBeenCalledWith({ value: new Uint8Array(8), done: false });
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await reader.read()).value).toEqual(new Uint8Array(8));
    void reader.read().then(beat);
    await vi.advanceTimersByTimeAsync(1);
    expect(beat).toHaveBeenCalledOnce();
  } finally {
    await reader.cancel();
    vi.useRealTimers();
  }
});

it("reports replaced captures and disposes a late subscription after cancellation", async () => {
  const unregister = vi.fn();
  const remove = vi.fn();
  let resolve!: (unsubscribe: () => void) => void;
  const pending = new Promise<() => void>((done) => {
    resolve = done;
  });
  let lifetime!: AbortSignal;
  const stream = browserLiveFrames(
    new AbortController().signal,
    (push, signal) => {
      lifetime = signal;
      const frame = { dataBase64: "AQ==", mime: "image/jpeg", width: 100, height: 100, timestamp: 1 };
      expect(push(frame)).toBe(true);
      expect(push(frame)).toBe(false);
      return pending;
    },
    () => unregister,
    () => true,
  );
  await stream.cancel();
  expect(unregister).toHaveBeenCalledOnce();
  expect(lifetime.aborted).toBe(true);
  resolve(remove);
  await pending;
  expect(remove).toHaveBeenCalledOnce();
});

it("passes the validated Desktop packet through a pull without re-encoding", async () => {
  const packet = encodeBrowserFrame(new Uint8Array([3]), 390, 844);
  const stream = browserLiveFrames(
    new AbortController().signal,
    async (push) => {
      push({
        dataBase64: "",
        jpeg: packet.subarray(8),
        jpegPacket: packet,
        width: 390,
        height: 844,
        mime: "image/jpeg",
        timestamp: 1,
      });
      return () => {};
    },
    () => () => {},
    () => true,
  );
  const reader = stream.getReader();
  try {
    expect((await reader.read()).value).toBe(packet);
  } finally {
    await reader.cancel();
  }
});
