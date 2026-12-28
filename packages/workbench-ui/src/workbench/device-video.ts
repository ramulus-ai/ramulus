import type { NativeVideoFrame } from "@ramulus/core";
import { streamCodecString } from "../computer/stream-codec.ts";
import type { Size } from "./device-viewport.ts";

// The native producer is capped at 60 Hz, including on faster displays.
const SOURCE_INTERVAL_MS = 1000 / 60;
const REFRESH_SLACK_MS = SOURCE_INTERVAL_MS / 4;
// At 90 Hz, adjacent refreshes are necessary to sustain 60 pictures/s.
const FAST_REFRESH_MS = 1000 / 100;
// Pacing needs the oldest picture and two following capture times to
// distinguish a decoder burst from a stalled stream. Release excess GPU
// surfaces immediately even when the next display callback is delayed.
const PICTURE_QUEUE_CAPACITY = 3;
const MAX_DEVICE_PIXEL_RATIO = 2;

function initialScale(canvas: HTMLCanvasElement, width: number, height: number) {
  const host = canvas.parentElement?.getBoundingClientRect();
  const availableWidth = host?.width || canvas.clientWidth || width;
  const availableHeight = host?.height || canvas.clientHeight || height;
  return Math.min(1, availableWidth / width, availableHeight / height);
}

function previewPixelRatio() {
  return Math.min(
    MAX_DEVICE_PIXEL_RATIO,
    Math.max(1, typeof window === "undefined" ? 1 : window.devicePixelRatio || 1),
  );
}

export function videoBackingSize(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
  scale = initialScale(canvas, width, height) * previewPixelRatio(),
): Size {
  return {
    width: Math.max(1, Math.min(width, Math.round(width * scale))),
    height: Math.max(1, Math.min(height, Math.round(height * scale))),
  };
}

// Only first paint and orientation changes enter React. The emulator and
// compositor run on independent clocks. Keep a small jitter buffer between
// decoder callbacks and the display clock without allowing an old backlog to
// grow without bound.
export async function renderDeviceVideo(
  canvas: HTMLCanvasElement,
  open: (signal: AbortSignal) => AsyncIterable<NativeVideoFrame>,
  signal: AbortSignal,
  ready: (width: number, height: number) => void,
  interacting: (now: number) => boolean = () => false,
) {
  const context = canvas.getContext("2d", { alpha: false, desynchronized: true });
  if (!context) throw new Error("Missing video context");
  const lowLatency = context.getContextAttributes?.().desynchronized === true;
  const stop = new AbortController();
  const lifetime = AbortSignal.any([stop.signal, signal]);
  const rotations = new Map<number, number>();
  const pictures: { frame: VideoFrame; turn: number; readyAt: number }[] = [];
  let overflowed = false;
  let lastPaint = -Infinity;
  let lastRefresh = -Infinity;
  let lastReadyAt = -Infinity;
  let lastCapture = 0;
  let recoverBy: number | undefined;
  let configured = false;
  let rotation = -1;
  let backingScale: number | undefined;
  let submitted = 0;
  let previousTime = 0;
  let previousTurn = -1;
  let tick: number | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const fail = () => stop.abort();
  let deadline = 0;
  const checkDecoder = () => {
    timeout = undefined;
    if (!rotations.size) return;
    const remaining = deadline - performance.now();
    if (remaining <= 0) fail();
    else timeout = setTimeout(checkDecoder, remaining);
  };
  // Compare elapsed intervals, never absolute Host and browser clocks. Use
  // decode time so waiting for an earlier refresh doesn't inflate the budget.
  const delayGrowth = (frame: VideoFrame, now: number) => now - lastReadyAt - (frame.timestamp - lastCapture) / 1000;
  const paint = (frameTime?: number) => {
    tick = undefined;
    const now = performance.now();
    const latest = pictures.at(-1);
    if (
      recoverBy !== undefined &&
      now < recoverBy &&
      rotations.size &&
      latest &&
      delayGrowth(latest.frame, now) > REFRESH_SLACK_MS
    ) {
      // Newer pictures have already entered the decoder. Retain the latest
      // output as a fallback, even if the remaining callbacks never arrive.
      tick = requestAnimationFrame(paint);
      return;
    }
    // At 120 Hz, decode jitter can put two 60 Hz pictures on adjacent
    // refreshes. The compositor may merge them. Use the refresh clock to
    // distinguish this from a late callback at 60 Hz. Only spend spare
    // time on a single fresh picture and never hold the same one twice.
    if (
      frameTime !== undefined &&
      frameTime > lastRefresh &&
      frameTime - lastRefresh < FAST_REFRESH_MS &&
      now - lastPaint < SOURCE_INTERVAL_MS - REFRESH_SLACK_MS &&
      pictures.length === 1 &&
      latest &&
      latest.turn === rotation &&
      recoverBy === undefined &&
      !overflowed &&
      now - latest.readyAt < SOURCE_INTERVAL_MS / 2 &&
      Math.abs((latest.frame.timestamp - lastCapture) / 1000 - SOURCE_INTERVAL_MS) <= REFRESH_SLACK_MS &&
      !interacting(now)
    ) {
      lastRefresh = -Infinity;
      tick = requestAnimationFrame(paint);
      return;
    }
    recoverBy = undefined;
    let picture = pictures.shift();
    if (!picture) return;
    // A callback can run late even when the display didn't miss a refresh.
    // Discount only the overrun since the previous paint, bounded by both
    // the callback delay and a quarter frame. Never extend a stalled queue.
    const elapsed = now - lastPaint;
    const slip =
      frameTime !== undefined && elapsed < 2 * SOURCE_INTERVAL_MS
        ? Math.max(0, Math.min(REFRESH_SLACK_MS, now - frameTime, elapsed - SOURCE_INTERVAL_MS))
        : 0;
    // When a blocked reader delivers several frames together, their decode
    // times can be nearly identical. Once we have already lost a picture,
    // catch up to the newest output instead of replaying a full queue.
    const catchUp = overflowed && lastPaint !== -Infinity;
    overflowed = false;
    while (pictures[0]) {
      const next = pictures[0];
      const third = pictures[1];
      const age = now - picture.readyAt;
      const stale = age > 2 * SOURCE_INTERVAL_MS + REFRESH_SLACK_MS + slip;
      // A brief decoder stall can also bunch three normally spaced captures.
      // Use their relative timestamps, independent of the Host clock offset.
      const paced =
        third &&
        elapsed < 2 * SOURCE_INTERVAL_MS &&
        Math.abs((third.frame.timestamp - picture.frame.timestamp) / 1000 - 2 * SOURCE_INTERVAL_MS) <= REFRESH_SLACK_MS;
      const crowded =
        third &&
        (now - third.readyAt > REFRESH_SLACK_MS || (!paced && third.readyAt - picture.readyAt < SOURCE_INTERVAL_MS));
      const burst = age > SOURCE_INTERVAL_MS && next.readyAt - picture.readyAt < REFRESH_SLACK_MS && interacting(now);
      if (!catchUp && !stale && !crowded && !burst) break;
      picture.frame.close();
      pictures.shift();
      picture = next;
    }
    const { frame, turn } = picture;
    try {
      if (lifetime.aborted) return;
      const width = turn % 2 ? frame.displayHeight : frame.displayWidth;
      const height = turn % 2 ? frame.displayWidth : frame.displayHeight;
      const changed =
        rotation !== turn ||
        Number(canvas.dataset.surfaceWidth) !== width ||
        Number(canvas.dataset.surfaceHeight) !== height;
      // The viewport already observes pane size and zoom. Reuse its scale
      // without reading layout on each draw. On rotation the old view still
      // describes the previous picture until ready() updates the viewport.
      const scale = changed ? undefined : Number(canvas.dataset.previewScale) * previewPixelRatio() || undefined;
      if (changed || backingScale !== scale) {
        rotation = turn;
        backingScale = scale;
        const backing = videoBackingSize(canvas, width, height, scale);
        canvas.dataset.surfaceWidth = String(width);
        canvas.dataset.surfaceHeight = String(height);
        if (canvas.width !== backing.width) canvas.width = backing.width;
        if (canvas.height !== backing.height) canvas.height = backing.height;
        const scaleX = backing.width / width;
        const scaleY = backing.height / height;
        context.setTransform(
          scaleX,
          0,
          0,
          scaleY,
          turn >= 2 ? backing.width : 0,
          turn === 1 || turn === 2 ? backing.height : 0,
        );
        if (turn) context.rotate((-turn * Math.PI) / 2);
      }
      context.drawImage(frame, 0, 0);
      lastPaint = now;
      lastRefresh = frameTime ?? -Infinity;
      lastReadyAt = picture.readyAt;
      lastCapture = frame.timestamp;
      if (changed) ready(width, height);
      // Keep the next begin frame scheduled while a low-latency canvas is
      // moving. Waiting for decode to request it can cost a full compositor
      // interval. An empty callback returns above without drawing or rearming.
      if (pictures.length || (lowLatency && frameTime !== undefined)) tick = requestAnimationFrame(paint);
    } catch {
      fail();
    } finally {
      frame.close();
    }
  };
  let resume: (() => void) | undefined;
  const wake = () => resume?.();
  lifetime.addEventListener("abort", wake, { once: true });
  const decoder = new VideoDecoder({
    error: fail,
    output(frame) {
      const turn = rotations.get(frame.timestamp);
      rotations.delete(frame.timestamp);
      wake();
      if (lifetime.aborted || turn === undefined) {
        frame.close();
        return;
      }
      if (rotations.size) deadline = performance.now() + 1500;
      if (turn === -1) {
        frame.close();
        return;
      }
      const readyAt = performance.now();
      if (turn !== rotation) recoverBy = undefined;
      else if (rotations.size && delayGrowth(frame, readyAt) > 4 * SOURCE_INTERVAL_MS) {
        // A blocked read just released a backlog. Decode every reference,
        // but give the decoder at most two intervals to reach live output.
        recoverBy ??= readyAt + 2 * SOURCE_INTERVAL_MS;
      }
      if (recoverBy !== undefined || (pictures.length && pictures[0]?.turn !== turn)) {
        for (const picture of pictures) picture.frame.close();
        pictures.length = 0;
        overflowed = false;
      }
      if (pictures.length === PICTURE_QUEUE_CAPACITY) {
        pictures.shift()?.frame.close();
        overflowed = true;
      }
      // An empty queue after a paced paint can already have a refresh
      // pending. After an immediate paint that refresh is reserved instead.
      const awaitingDecode = !pictures.length && lastRefresh !== -Infinity;
      pictures.push({ frame, turn, readyAt });
      if (recoverBy !== undefined) {
        if (!lowLatency || delayGrowth(frame, readyAt) > REFRESH_SLACK_MS) {
          tick ??= requestAnimationFrame(paint);
          return;
        }
      } else if (tick !== undefined && !awaitingDecode) return;
      if (
        lowLatency &&
        readyAt - lastPaint > 2 * SOURCE_INTERVAL_MS &&
        (recoverBy !== undefined || interacting(readyAt))
      ) {
        // After idle, submit the first response immediately and reserve
        // its refresh. During motion an early paint can overwrite a
        // picture drawn in the same refresh, even with an empty queue.
        if (tick !== undefined) cancelAnimationFrame(tick);
        paint();
        if (!lifetime.aborted) {
          tick = requestAnimationFrame(() => {
            tick = pictures.length ? requestAnimationFrame(paint) : undefined;
          });
        }
      } else tick ??= requestAnimationFrame(paint);
    },
  });
  try {
    for await (const { key, data, timestamp, rotation: turn } of open(lifetime)) {
      lifetime.throwIfAborted();
      if (!data.length) continue;
      if (!configured) {
        const codec = key && streamCodecString("h264_annexb", data);
        if (!codec) throw new Error("Missing video parameters");
        decoder.configure({ codec, optimizeForLatency: true, hardwareAcceleration: "prefer-hardware" });
        configured = true;
      }
      // Preserve reference continuity during cold decoder startup. Bound
      // in-flight submissions and let the read watchdog retire a hung stream.
      if (rotations.size >= 6) {
        await new Promise<void>((resolve) => {
          resume = resolve;
        });
        resume = undefined;
        lifetime.throwIfAborted();
      }
      submitted = Math.max(submitted + 1, timestamp);
      // The previous reader can advance past the replacement IDR during
      // handoff. Decode the overlap as references without rewinding the
      // display. A new orientation can reuse a static capture.
      if (previousTime - timestamp > 1_000_000) throw new Error("Device capture clock reset");
      const overlap = timestamp < previousTime || (timestamp === previousTime && previousTurn === turn);
      rotations.set(submitted, overlap ? -1 : turn);
      if (!overlap) {
        previousTime = timestamp;
        previousTurn = turn;
      }
      if (rotations.size === 1) deadline = performance.now() + 1500;
      timeout ??= setTimeout(checkDecoder, 1500);
      // Each access unit owns its packet. Transfer it to WebCodecs instead
      // of retaining a second copy across the decoder boundary.
      const chunk: EncodedVideoChunkInit & { transfer: ArrayBuffer[] } = {
        type: key ? "key" : "delta",
        timestamp: submitted,
        data,
        transfer: [data.buffer],
      };
      decoder.decode(new EncodedVideoChunk(chunk));
    }
  } finally {
    clearTimeout(timeout);
    stop.abort();
    if (tick !== undefined) cancelAnimationFrame(tick);
    for (const { frame } of pictures) frame.close();
    if (decoder.state !== "closed") decoder.close();
  }
}
