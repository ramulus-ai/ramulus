// A dedicated reader feeds WebCodecs directly, even while the Workbench is
// blocked. The preview has its own reader and can be hidden independently.
import {
  AppendOnlyStreamTarget,
  canEncodeVideo,
  Mp4OutputFormat,
  Output,
  Quality,
  VideoSample,
  VideoSampleSource,
} from "mediabunny";
import { fragmentOutput, readCameraFrame } from "./camera-fragments.ts";
import type { CameraFragment } from "./camera-upload.ts";
import { cameraFrameSlot } from "./timeline.ts";

export type CameraInput = {
  stream: ReadableStream<VideoFrame>;
  rate: number;
  bitrate: number;
  limit: number;
  fragmented?: boolean;
};
export type CameraProbe = { kind: "probe"; width: number; height: number; rate: number; bitrate: number };
export type CameraEvent =
  | { kind: "started"; at: number }
  | ({ kind: "fragment" } & CameraFragment)
  | { kind: "data"; chunk: Blob }
  | { kind: "done" | "failed" | "limit" };
const send = (message: CameraEvent) => self.postMessage(message);

let reader: ReadableStreamDefaultReader<VideoFrame> | undefined;
let stopping = false;
function stop() {
  stopping = true;
  void reader?.cancel().catch(() => {});
}

let uncommitted = 0;
let stored: (() => void) | undefined;
async function record({ stream, rate, bitrate, limit, fragmented }: CameraInput) {
  const fragments = fragmented
    ? fragmentOutput((fragment) => {
        if (fragment.chunk.size > limit || uncommitted >= 3) throw new Error("studio_camera_cache");
        uncommitted++;
        send({ kind: "fragment", ...fragment });
      })
    : undefined;
  let bytes = 0;
  let first: number | undefined;
  let start = 0;
  let started = false;
  let interrupted = false;
  let next = 0;
  const source = new VideoSampleSource({
    codec: "avc",
    quality: new Quality({ bitrate }),
    // Realtime mode can discard the frame after each keyframe. The
    // bounded reader and awaited writes already provide backpressure.
    latencyMode: "quality",
    hardwareAcceleration: "prefer-hardware",
    keyFrameInterval: fragmented ? 2 : 1,
    onEncodedPacket(packet) {
      if (!started) {
        started = true;
        send({ kind: "started", at: start });
      }
      if (fragments) return fragments.packet(packet);
      bytes += packet.byteLength;
      if (bytes >= limit && !stopping) {
        send({ kind: "limit" });
        stop();
      }
    },
  });
  const output = new Output({
    format: fragments?.format ?? new Mp4OutputFormat({ fastStart: "fragmented", minimumFragmentDuration: 0.5 }),
    target:
      fragments?.target ??
      new AppendOnlyStreamTarget(
        new WritableStream<Uint8Array>({
          write(data) {
            send({ kind: "data", chunk: new Blob([data.slice()]) });
          },
        }),
      ),
  });
  output.addVideoTrack(source, { frameRate: rate });
  reader = stream.getReader();
  try {
    await output.start();
    while (!stopping) {
      if (uncommitted >= 2)
        await new Promise<void>((resolve) => {
          stored = resolve;
        });
      if (stopping) break;
      const { value, done } = await (fragmented && first !== undefined ? readCameraFrame(reader) : reader.read());
      if (done) {
        interrupted = !stopping;
        break;
      }
      if (first === undefined) {
        first = value.timestamp;
        start = performance.timeOrigin + performance.now();
      }
      // Preserve gaps on the capture clock. Never generate extra frames to
      // fill an idle slot or let a burst extend the take beyond real time.
      const actual = ((value.timestamp - first) * rate) / 1e6;
      // A stalled device must leave a recoverable prefix, never a held
      // frame spanning a disconnect.
      if (fragmented && actual - next > rate * 0.25) {
        interrupted = true;
        value.close();
        break;
      }
      const slot = cameraFrameSlot(actual, next);
      if (slot === undefined) {
        value.close();
        continue;
      }
      next = slot + 1;
      const sample = new VideoSample(value, { timestamp: slot / rate, duration: 1 / rate });
      try {
        await source.add(sample);
      } finally {
        sample.close();
      }
    }
    await output.finalize();
    send({ kind: started && !interrupted ? "done" : "failed" });
  } finally {
    reader.releaseLock();
  }
}

self.onmessage = ({ data }: MessageEvent<CameraInput | CameraProbe | "stop" | "stored">) => {
  if (data === "stored") {
    uncommitted--;
    stored?.();
    stored = undefined;
  } else if (data === "stop") {
    stop();
    stored?.();
  } else if ("kind" in data) {
    const { width, height, rate, bitrate } = data;
    void canEncodeVideo("avc", {
      width,
      height,
      frameRate: rate,
      quality: new Quality({ bitrate }),
      hardwareAcceleration: "prefer-hardware",
      latencyMode: "quality",
    })
      .catch(() => false)
      .then((supported) => self.postMessage({ kind: "support", supported }));
  } else void record(data).catch(() => send({ kind: "failed" }));
};
