import { afterEach, expect, it, vi } from "vitest";
import { playQwenStream } from "./qwen-playback.ts";

afterEach(() => vi.unstubAllGlobals());

it("plays split L16 samples before EOF, recovers from a late packet and stops the audio device", async () => {
  let feed!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      feed = controller;
    },
  });
  const samples: Float32Array[] = [];
  const close = vi.fn(async () => {});
  const starts: number[] = [];
  let now = 0;
  vi.stubGlobal(
    "AudioContext",
    class {
      get currentTime() {
        return now;
      }
      destination = {};
      close = close;
      async resume() {}
      createBuffer(_channels: number, length: number, rate: number) {
        const buffer = new Float32Array(length);
        samples.push(buffer);
        return { getChannelData: () => buffer, duration: length / rate };
      }
      createBufferSource() {
        return {
          connect() {},
          disconnect() {},
          start(at: number) {
            starts.push(at);
          },
        };
      }
    },
  );
  const cancel = new AbortController();
  const playing = vi.fn();
  const finished = playQwenStream(["测试"], async () => stream, cancel.signal, playing);
  feed.enqueue(Uint8Array.of(0x40));
  feed.enqueue(Uint8Array.of(0x00, 0x80, 0x00));
  await vi.waitFor(() => expect(playing).toHaveBeenCalledOnce());
  expect([...samples[0]!]).toEqual([0.5, -1]);
  feed.enqueue(Uint8Array.of(0, 0));
  await vi.waitFor(() => expect(starts).toHaveLength(2));
  expect(starts[1]! - starts[0]!).toBeCloseTo(2 / 24000, 10);
  now = 1;
  feed.enqueue(Uint8Array.of(0, 1));
  feed.enqueue(Uint8Array.of(0, 2));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(starts).toHaveLength(2);
  feed.close();
  await vi.waitFor(() => expect(starts).toHaveLength(4));
  expect(starts[3]! - starts[2]!).toBeCloseTo(1 / 24000, 10);
  cancel.abort();
  await expect(finished).rejects.toMatchObject({ name: "AbortError" });
  expect(close).toHaveBeenCalledOnce();
});
