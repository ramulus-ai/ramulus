import { Mp4OutputFormat, NullTarget } from "mediabunny";
import type { CameraFragment } from "./camera-upload.ts";

// A disconnected device can leave its track live and its next read pending
// indefinitely. Cancel only a pending input read so the encoder still flushes
// its last fragment. Encoding and durable storage have their own backpressure.
export async function readCameraFrame<T>(reader: ReadableStreamDefaultReader<T>) {
  const timeout = setTimeout(() => {
    void reader.cancel().catch(() => {});
  }, 1000);
  try {
    return await reader.read();
  } finally {
    clearTimeout(timeout);
  }
}

// Raw stream writes may split a box or span multiple fragments. Only use
// muxer boundaries, with a separate initialization and one track per file.
export function fragmentOutput(emit: (fragment: CameraFragment) => void) {
  const minimumFragmentDuration = 1.9;
  let header: Uint8Array<ArrayBuffer> | undefined;
  let start = 0;
  let last = 0;
  let keys: number[] = [];
  return {
    packet(packet: { type: string; timestamp: number; duration: number }) {
      if (packet.type === "key") keys.push(packet.timestamp);
      last = Math.max(last, packet.timestamp + packet.duration);
    },
    target: new NullTarget(),
    format: new Mp4OutputFormat({
      fastStart: "fragmented",
      minimumFragmentDuration,
      onFtyp(data) {
        header = data.slice();
      },
      onMoov(data) {
        if (!header) throw new Error("studio_camera_invalid");
        emit({ startMs: 0, endMs: 0, chunk: new Blob([header, data.slice()]) });
        header = undefined;
      },
      onMoof(data, _position, timestamp) {
        start = timestamp;
        header = data.slice();
      },
      onMdat(data) {
        if (!header) throw new Error("studio_camera_invalid");
        // A single-video-track fragment is sealed by the next eligible key
        // packet. The last fragment is sealed by finalize() instead.
        keys = keys.filter((key) => key - start >= minimumFragmentDuration);
        const end = keys[0] ?? last;
        emit({
          startMs: Math.round(start * 1000),
          endMs: Math.round(end * 1000),
          chunk: new Blob([header, data.slice()]),
        });
        header = undefined;
      },
    }),
  };
}
