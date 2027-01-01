import {
  NATIVE_VIDEO_HEADER,
  NATIVE_VIDEO_LEASE_MS,
  NATIVE_VIDEO_TYPE,
  type NativeVideoFrame,
  NativeVideoPackets,
} from "@ramulus/core";
import { DeviceVideoEmptyStream, DeviceVideoKeyframeTimeout } from "./errors.ts";

type Open = (signal: AbortSignal) => Promise<Response>;

function lease(open: Open, parent: AbortSignal) {
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, parent]);
  const started = performance.now();
  const renew = started + NATIVE_VIDEO_LEASE_MS - 5500;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let initial = true;
  const cancel = () => void reader?.cancel().catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  // Move a single deadline forward. Steady playback need not allocate
  // and clear one timer per packet.
  let deadline = started + 6500;
  const check = () => {
    const remaining = deadline - performance.now();
    if (remaining > 0) {
      timer = setTimeout(check, remaining);
    } else if (reader && initial) {
      // The Host accepted the stream but the encoder never supplied a
      // complete keyframe. Keep this distinct from a caller cancelling.
      controller.abort(new DeviceVideoKeyframeTimeout());
    } else controller.abort();
  };
  let timer = setTimeout(check, 6500);
  async function* read(): AsyncGenerator<NativeVideoFrame> {
    const res = await open(signal);
    reader = res.body?.getReader();
    try {
      if (signal.aborted) cancel();
      signal.throwIfAborted();
      if (!reader || res.headers.get("content-type")?.split(";")[0] !== NATIVE_VIDEO_TYPE)
        throw new Error("Invalid device video");
      const packets = new NativeVideoPackets();
      let receivedBytes = false;
      while (true) {
        const chunk = await reader.read();
        signal.throwIfAborted();
        if (chunk.done) {
          if (!receivedBytes) throw new DeviceVideoEmptyStream();
          if (initial) throw new Error("Missing device keyframe");
          return;
        }
        if (initial && chunk.value.byteLength) receivedBytes = true;
        for (const packet of packets.push(chunk.value, "take")) {
          const flags = packet[4] ?? 0;
          const key = !!(flags & 1);
          const data = packet.subarray(NATIVE_VIDEO_HEADER);
          const timestamp = Number(new DataView(packet.buffer, packet.byteOffset).getBigUint64(8));
          if (!timestamp || !Number.isSafeInteger(timestamp) || (initial && !(key && data.length)))
            throw new Error("Invalid device video frame");
          deadline = performance.now() + 3500;
          if (initial) {
            clearTimeout(timer);
            timer = setTimeout(check, 3500);
            initial = false;
          }
          yield { data, key, rotation: flags >> 1, timestamp };
          signal.throwIfAborted();
        }
      }
    } catch (cause) {
      // Fetch can reject a pending read with its own generic AbortError.
      signal.throwIfAborted();
      throw cause;
    } finally {
      cancel();
      reader?.releaseLock();
      reader = undefined;
    }
  }
  const frames = read();
  return {
    renew,
    signal,
    frames,
    first: frames.next(),
    cancel,
    close() {
      clearTimeout(timer);
      controller.abort();
      void frames.return(undefined).catch(() => {});
    },
  };
}

// Prefetch exactly one complete keyframe from a separately authorized lease.
// Cancelling the old read also wakes a stalled stream without racing a promise
// on every packet. A rejected renewal terminates playback just as promptly.
export async function* deviceVideo(open: Open, signal: AbortSignal): AsyncGenerator<NativeVideoFrame> {
  signal.throwIfAborted();
  let current = lease(open, signal);
  let next: ReturnType<typeof lease> | undefined;
  let latestCapture = 0;
  let minimumDelay = Infinity;
  let lateSince: number | undefined;
  try {
    while (true) {
      let frame = await current.first;
      let replaced = false;
      while (!frame.done && !replaced) {
        current.signal.throwIfAborted();
        const { data, timestamp } = frame.value;
        const now = performance.now();
        // Measure growth, independent of the client and emulator clock offset.
        // An IDR can repeat a static image after a minute of heartbeats.
        // Its capture age is unrelated to link congestion.
        if (data.length && timestamp > latestCapture) {
          latestCapture = timestamp;
          const delay = now - timestamp / 1000;
          minimumDelay = Math.min(minimumDelay, delay);
          if (delay - minimumDelay > 250) {
            lateSince ??= now;
            if (now - lateSince > 250) throw new Error("Device video falling behind");
          } else lateSince = undefined;
        }
        if (!next && now >= current.renew) {
          const previous = current;
          const handoff = () => {
            replaced = true;
            previous.cancel();
          };
          next = lease(open, signal);
          next.first.then(handoff, handoff);
        }
        yield frame.value;
        current.signal.throwIfAborted();
        if (!replaced) frame = await current.frames.next();
      }
      if (!next) throw new Error("Interrupted device video");
      current.close();
      current = next;
      next = undefined;
    }
  } finally {
    current.close();
    next?.close();
  }
}
