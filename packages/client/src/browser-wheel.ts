import type { BrowserRawInputAction, BrowserWheelPosition } from "@ramulus/core";
import { withBrowserReceipt } from "./browser-receipt.ts";

export const WHEEL_PROGRESS_MS = 180;
const SAMPLE_WINDOW_MS = 40;
const BATCH_RTT_MS = 75;

// Only absolute positions on the same live stream can recover across
// transports. A socket write never waits for a receipt within a swipe.
export function wheelProgress(
  streamId: string,
  options: {
    samples: boolean;
    write(position: BrowserWheelPosition, signal: AbortSignal): Promise<unknown>;
    probe(): void;
    error(error: Error): void;
    refresh(): void;
  },
) {
  let seq = 0;
  let acknowledged = 0;
  let received = 0;
  let latest: BrowserWheelPosition | undefined;
  let lastAt = -Infinity;
  let lastProgress = -Infinity;
  let steady = 0;
  let lifetime: AbortSignal | undefined;
  let correction: AbortController | undefined;
  let wait = WHEEL_PROGRESS_MS;
  let batchable = false;
  let batch:
    | {
        signal: AbortSignal;
        position: BrowserWheelPosition;
        at: number;
        samples: NonNullable<BrowserWheelPosition["samples"]>;
        result: Promise<void>;
        finish: (result: Promise<void>) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let boundary: Promise<boolean> | undefined;
  let finish: ((confirmed: boolean) => void) | undefined;
  const connection = new AbortController();
  const writes = new Map<number, () => void>();
  const stop = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const reset = (confirmed = false) => {
    stop();
    discard();
    correction?.abort();
    correction = undefined;
    latest = undefined;
    lastProgress = -Infinity;
    steady = 0;
    if (finish) lifetime?.removeEventListener("abort", cancel);
    finish?.(confirmed);
    finish = undefined;
    boundary = undefined;
  };
  const cancel = () => reset();
  const acknowledge = (id: number) => {
    if (!latest || id <= acknowledged || id < latest.start) return;
    acknowledged = id;
    const now = performance.now();
    // During a sustained swipe the Host should already be dispatching
    // several later updates. A gap in that cadence costs less to detect
    // than another full round trip. Sparse gestures retain the RTT budget.
    // A busy event loop can release a whole group at once. Count that
    // group as one interval without losing an established cadence.
    const interval = now - lastProgress;
    if (seq - id < 2 || interval > 40) steady = 0;
    else if (interval >= 5) steady++;
    lastProgress = now;
    if (id === seq && finish) return reset(true);
    if (timer === undefined) return;
    stop();
    if (id < seq) {
      // With a sustained train of receipts and an entire round trip on
      // the wire we can detect a stall after three missed refreshes.
      let budget = steady >= 4 && seq - id >= 4 ? 67 : 100;
      if (batchable && steady >= 12 && seq - id >= 6) budget = 50;
      arm(steady ? Math.min(budget, wait) : wait);
    }
  };
  const post = async (position: BrowserWheelPosition, signal: AbortSignal) => {
    const submitted = performance.now();
    await withBrowserReceipt<void>(
      AbortSignal.any([signal, connection.signal]),
      wait,
      (confirm) => {
        writes.set(position.seq, confirm);
        return () => writes.delete(position.seq);
      },
      async (transport) => {
        await options.write(position, transport);
      },
    );
    if (!signal.aborted && !connection.signal.aborted) {
      // A broken uplink may have lost the very first ping.
      if (options.samples && !position.samples && performance.now() - submitted >= BATCH_RTT_MS) batchable = true;
      acknowledge(position.seq);
      options.refresh();
    }
  };
  const takeBatch = () => {
    const pending = batch;
    if (pending) {
      batch = undefined;
      clearTimeout(pending.timer);
      pending.signal.removeEventListener("abort", discard);
    }
    return pending;
  };
  function discard() {
    const pending = takeBatch();
    pending?.finish(Promise.reject(pending.signal.reason ?? new DOMException("Closed", "AbortError")));
  }
  const flush = () => {
    const pending = takeBatch();
    if (!pending) return;
    const { position, samples, signal } = pending;
    pending.finish(post(samples.length ? { ...position, samples } : position, signal));
  };
  const arm = (delay = wait) => {
    timer = setTimeout(() => {
      timer = undefined;
      if (!latest || !lifetime || lifetime.aborted || globalThis.document?.hidden) return;
      options.probe();
      if (!latest || lifetime.aborted) return;
      correction?.abort();
      correction = new AbortController();
      const signal = AbortSignal.any([lifetime, correction.signal]);
      void post(latest, AbortSignal.any([signal, AbortSignal.timeout(2_500)])).catch((error) => {
        if (!signal.aborted) {
          reset();
          options.error(error);
        }
      });
    }, delay);
  };
  return {
    receive(id: number) {
      // Writes can complete out of order. Only the exact receipt settles
      // a write, even if a later position has already advanced the stream.
      if (!Number.isSafeInteger(id) || id > seq) return false;
      writes.get(id)?.();
      if (!latest || id < latest.start || id <= received) return false;
      received = id;
      acknowledge(id);
      return true;
    },
    get batchable() {
      return batchable;
    },
    post(position: BrowserWheelPosition, signal: AbortSignal) {
      // The correction and first contact go straight through. When four
      // HTTP/1 connections cannot sustain 60 writes/s, share one request
      // between up to three real moves. All wait for the final receipt.
      if (
        !batchable ||
        position.seq === position.start ||
        (!batch && writes.size === 0 && acknowledged === position.seq - 1)
      )
        return post(position, signal);
      const at = performance.now();
      if (!batch) {
        let finish!: (result: Promise<void>) => void;
        const result = new Promise<void>((resolve) => {
          finish = resolve;
        });
        batch = { signal, position, at, samples: [], result, finish, timer: setTimeout(flush, SAMPLE_WINDOW_MS) };
        signal.addEventListener("abort", discard, { once: true });
        return result;
      }
      const {
        result,
        samples,
        position: { nx, ny, x, y },
      } = batch;
      samples.push({ nx, ny, x, y, intervalMs: Math.min(17, at - batch.at) });
      batch.position = position;
      batch.at = at;
      if (samples.length === 2) flush();
      return result;
    },
    reset,
    close() {
      reset();
      connection.abort();
    },
    observeRtt(ms: number) {
      wait = Math.max(80, Math.min(400, ms * 1.5 + 20));
      batchable = options.samples && ms >= BATCH_RTT_MS;
    },
    // Preserve the last position at its original coordinates. Let its
    // existing timeout run while the next finger is still down.
    prepare() {
      flush();
      if (!latest || seq === acknowledged || lifetime?.aborted) return reset();
      if (boundary) return;
      lifetime?.addEventListener("abort", cancel, { once: true });
      boundary = new Promise<boolean>((resolve) => {
        finish = resolve;
      });
    },
    get boundary() {
      return boundary;
    },
    get posting() {
      return !!latest && (writes.size > 0 || !!batch);
    },
    advance(action: Extract<BrowserRawInputAction, { kind: "wheel" }>, socket: boolean, signal: AbortSignal) {
      const now = performance.now();
      if (socket && batch) flush();
      if (signal !== lifetime || (now - lastAt > 500 && acknowledged === seq)) reset();
      lifetime = signal;
      lastAt = now;
      const { nx, ny, deltaX, deltaY } = action;
      latest = {
        kind: "wheel_position",
        streamId,
        seq: ++seq,
        start: latest?.start ?? seq,
        nx,
        ny,
        x: (latest?.x ?? 0) + deltaX,
        y: (latest?.y ?? 0) + deltaY,
      };
      if (!socket) stop();
      else if (timer === undefined) arm();
      return latest;
    },
  };
}
