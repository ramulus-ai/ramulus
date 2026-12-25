// A dedicated reader feeds WebCodecs directly, even while the Workbench is
// blocked. The preview has its own reader and can be hidden independently.
import { AppendOnlyStreamTarget, Mp4OutputFormat, Output, Quality, VideoSample, VideoSampleSource } from "mediabunny";
import { cameraFrameSlot } from "./timeline.ts";

export type CameraInput = { stream: ReadableStream<VideoFrame>; rate: number; bitrate: number; limit: number };
export type CameraEvent =
  { kind: "started"; at: number } | { kind: "data"; chunk: Blob } | { kind: "done" | "failed" | "limit" };
const send = (message: CameraEvent) => self.postMessage(message);

let reader: ReadableStreamDefaultReader<VideoFrame> | undefined;
let stopping = false;
function stop() {
  stopping = true;
  void reader?.cancel().catch(() => {});
}

async function record({ stream, rate, bitrate, limit }: CameraInput) {
  let bytes = 0;
  let first: number | undefined;
  let start = 0;
  let started = false;
  let next = 0;
  const source = new VideoSampleSource({
    codec: "avc",
    quality: new Quality({ bitrate }),
    // Realtime mode can discard the frame after each keyframe. The
    // bounded reader and awaited writes already provide backpressure.
    latencyMode: "quality",
    hardwareAcceleration: "prefer-hardware",
    keyFrameInterval: 1,
    onEncodedPacket(packet) {
      if (!started) {
        started = true;
        send({ kind: "started", at: start });
      }
      bytes += packet.byteLength;
      if (bytes >= limit && !stopping) {
        send({ kind: "limit" });
        stop();
      }
    },
  });
  const output = new Output({
    format: new Mp4OutputFormat({ fastStart: "fragmented", minimumFragmentDuration: 0.5 }),
    target: new AppendOnlyStreamTarget(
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
      const { value, done } = await reader.read();
      if (done) break;
      if (first === undefined) {
        first = value.timestamp;
        start = performance.timeOrigin + performance.now();
      }
      // Preserve gaps on the capture clock. Never generate extra frames to
      // fill an idle slot or let a burst extend the take beyond real time.
      const actual = ((value.timestamp - first) * rate) / 1e6;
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
    send({ kind: started ? "done" : "failed" });
  } finally {
    reader.releaseLock();
  }
}

self.onmessage = ({ data }: MessageEvent<CameraInput | "stop">) => {
  if (data === "stop") stop();
  else void record(data).catch(() => send({ kind: "failed" }));
};
