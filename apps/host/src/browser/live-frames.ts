import { BROWSER_FRAME_LIMIT, encodeBrowserFrame } from "@ramulus/core";
import type { BrowserScreencastFrame } from "./driver.ts";

// Relay pulls only when it has credit. Keep the newest pending capture per
// subscriber. A slow viewer never controls CDP acknowledgments for other viewers.
export function browserLiveFrames(
  signal: AbortSignal,
  subscribe: (push: (frame: BrowserScreencastFrame) => boolean, signal: AbortSignal) => Promise<() => void>,
  registerClose: (close: () => void) => () => void,
  canStream: () => boolean,
  relay = true,
): ReadableStream<Uint8Array> {
  const lifetime = new AbortController();
  let next: BrowserScreencastFrame | null = null;
  let readerWaiting = false;
  let cancelled = false;
  // Keep the older Relay cadence. Paired direct HTTP can detect a dead
  // connection in ten seconds even on a completely static page.
  const idleMs = relay ? 15_000 : 3_000;
  let lastWrite = performance.now();
  let controller: ReadableStreamDefaultController<Uint8Array>;
  let unsubscribe: (() => void) | undefined;
  let unregister: (() => void) | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;

  const close = () => {
    if (lifetime.signal.aborted) return;
    lifetime.abort();
    signal.removeEventListener("abort", close);
    clearInterval(heartbeat);
    next = null;
    unregister?.();
    unsubscribe?.();
    if (!cancelled) controller.close();
  };

  const flush = () => {
    if (lifetime.signal.aborted || !readerWaiting || (!next && performance.now() - lastWrite < idleMs)) return;
    if (!canStream()) return close();
    if (
      next &&
      (next.mime !== "image/jpeg" || (!next.jpeg && next.dataBase64.length > Math.ceil(BROWSER_FRAME_LIMIT / 3) * 4))
    ) {
      return close();
    }
    const jpeg = next ? (next.jpeg ?? Buffer.from(next.dataBase64, "base64")) : new Uint8Array();
    if (jpeg.length > BROWSER_FRAME_LIMIT) return close();
    readerWaiting = false;
    lastWrite = performance.now();
    controller.enqueue(
      next?.jpegPacket ??
        encodeBrowserFrame(jpeg, next?.viewportWidth ?? next?.width ?? 0, next?.viewportHeight ?? next?.height ?? 0),
    );
    next = null;
  };

  return new ReadableStream<Uint8Array>(
    {
      start(target) {
        controller = target;
        if (signal.aborted) return close();
        signal.addEventListener("abort", close, { once: true });
        unregister = registerClose(close);
        heartbeat = setInterval(flush, relay ? 10_000 : idleMs);
        heartbeat.unref();
        void subscribe((frame) => {
          const replaced = next !== null;
          if (!lifetime.signal.aborted) {
            next = frame;
            flush();
          }
          return !replaced;
        }, lifetime.signal).then((remove) => {
          if (lifetime.signal.aborted) remove();
          else unsubscribe = remove;
        }, close);
      },
      pull() {
        readerWaiting = true;
        flush();
      },
      cancel() {
        // The stream has already been closed by the consumer.
        cancelled = true;
        close();
      },
    },
    { highWaterMark: 0 },
  );
}
