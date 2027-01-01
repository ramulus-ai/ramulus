import { NATIVE_PREVIEW_RENEW } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { DevicePreviews } from "./device-preview.ts";

const jpg = Buffer.from("ffd801020304ffd9", "hex");
const png = Buffer.from("89504e470d0a1a0a", "hex");

afterEach(() => {
  vi.useRealTimers();
});

it("uses compact frames in motion, confirms repeats and upgrades the settled image once", async () => {
  vi.useFakeTimers();
  const sessions = new DevicePreviews();
  const read = vi.fn(async (lossless: boolean) => (lossless ? png : jpg));
  const reader = sessions.open("a", read, new AbortController().signal).getReader();
  expect((await reader.read()).value).toEqual(Uint8Array.of(0, 0, 0, 8, ...jpg));
  for (const length of [0, 0, 8, 0]) {
    const packet = reader.read();
    await vi.advanceTimersByTimeAsync(2000);
    expect((await packet).value?.length).toBe(4 + length);
  }
  expect(read.mock.calls.map(([lossless]) => lossless)).toEqual([false, false, false, true, false]);
  const before = read.mock.calls.length;
  sessions.wake("b");
  await vi.advanceTimersByTimeAsync(1);
  expect(read).toHaveBeenCalledTimes(before);
  sessions.wake("a");
  const next = reader.read();
  await vi.advanceTimersByTimeAsync(1);
  expect((await next).value?.length).toBe(4);
  await reader.cancel();
  await vi.advanceTimersByTimeAsync(10000);
  expect(read).toHaveBeenCalledTimes(before + 1);
});

it("aborts an in-flight capture and frees the viewer slot even if the request is abandoned", async () => {
  const sessions = new DevicePreviews();
  const request = new AbortController();
  const capture = vi.fn(
    (_lossless: boolean, signal: AbortSignal) =>
      new Promise<Buffer>((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted")));
      }),
  );
  const readers = Array.from({ length: 4 }, () => sessions.open("a", capture, request.signal).getReader());
  expect(() => sessions.open("b", capture, request.signal)).toThrow("busy");
  await Promise.resolve();
  expect(capture).toHaveBeenCalledTimes(4);
  request.abort();
  for (const reader of readers) expect((await reader.read()).done).toBe(true);
  expect(capture.mock.calls.every(([, signal]) => signal.aborted)).toBe(true);
  await sessions.open("b", capture, new AbortController().signal).cancel();
});

it("rejects tool diagnostics and ends a healthy lease at a frame boundary", async () => {
  vi.useFakeTimers();
  const sessions = new DevicePreviews();
  const signal = new AbortController().signal;
  const bad = sessions.open("a", async () => Buffer.from("usage: screencap"), signal).getReader();
  await expect(bad.read()).rejects.toThrow("interrupted");
  const read = vi.fn(async () => jpg);
  const viewer = sessions.open("b", read, signal).getReader();
  await vi.advanceTimersByTimeAsync(61000);
  expect(read).toHaveBeenCalledTimes(1);
  await viewer.read();
  const marker = await viewer.read();
  expect(new DataView(marker.value!.buffer).getUint32(0)).toBe(NATIVE_PREVIEW_RENEW);
  expect((await viewer.read()).done).toBe(true);
});
