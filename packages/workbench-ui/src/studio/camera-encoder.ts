import type { CameraFile } from "./camera.ts";
import type { CameraEvent, CameraInput } from "./camera-encoder.worker.ts";

export const cameraLimit = 248 * 1024 * 1024;

type Processor = new (options: {
  track: MediaStreamTrack;
  maxBufferSize: number;
}) => { readable: ReadableStream<VideoFrame> };

// Load the module while the Host is preparing the screen. No track,
// camera frame or recording command is sent to the worker at this point.
export function prepareCameraEncoder() {
  const Processor = (window as Window & { MediaStreamTrackProcessor?: Processor }).MediaStreamTrackProcessor;
  if (!Processor || typeof Worker === "undefined" || typeof VideoEncoder === "undefined") return;
  try {
    const worker = new Worker(new URL("./camera-encoder.worker.ts", import.meta.url), { type: "module" });
    const prepared = { worker, Processor, failed: false };
    worker.onerror = (event) => {
      event.preventDefault();
      prepared.failed = true;
      worker.terminate();
    };
    return prepared;
  } catch {
    // Renderer policy can prohibit dedicated workers.
    return;
  }
}

// Fall back only before the first encoded packet. Once recording has
// started, keep completed MP4 fragments even if the encoder goes away.
export function startCameraEncoder(
  track: MediaStreamTrack,
  rate: number,
  bitrate: number,
  offsetMs: number,
  interrupted: () => void,
  prepared = prepareCameraEncoder(),
) {
  if (!prepared || prepared.failed) return;
  const { worker, Processor } = prepared;
  const origin = performance.timeOrigin + performance.now();
  const chunks: Blob[] = [];
  let started = false,
    finished = false,
    stopping = false;
  let signal!: (success: boolean) => void;
  let deliver!: (file: CameraFile) => void;
  const ready = new Promise<boolean>((resolve) => {
    signal = resolve;
  });
  const file = new Promise<CameraFile>((resolve) => {
    deliver = resolve;
  });
  const finish = (failed: boolean) => {
    if (finished) return;
    finished = true;
    clearTimeout(timeout);
    worker.terminate();
    signal(false);
    deliver({ blob: new Blob(chunks, { type: "video/mp4" }), offsetMs });
    if (failed && started && !stopping) interrupted();
  };
  let timeout = window.setTimeout(() => finish(true), 3000);
  worker.onmessage = ({ data }: MessageEvent<CameraEvent>) => {
    if (finished) return;
    switch (data.kind) {
      case "started":
        if (!stopping) clearTimeout(timeout);
        started = true;
        offsetMs += Math.max(0, Math.round(data.at - origin));
        signal(true);
        break;
      case "data":
        chunks.push(data.chunk);
        break;
      case "limit":
        if (!stopping) interrupted();
        break;
      case "failed":
      case "done":
        finish(data.kind === "failed" || !stopping);
        break;
    }
  };
  worker.onerror = (e) => {
    e.preventDefault();
    finish(true);
  };
  worker.onmessageerror = () => finish(true);
  let stream: ReadableStream<VideoFrame> | undefined;
  try {
    stream = new Processor({ track, maxBufferSize: 4 }).readable;
    worker.postMessage({ stream, rate, bitrate, limit: cameraLimit } satisfies CameraInput, [stream]);
  } catch {
    if (stream && !stream.locked) void stream.cancel().catch(() => {});
    finish(true);
    return;
  }
  return {
    ready,
    stop: () => {
      if (!finished && !stopping) {
        stopping = true;
        clearTimeout(timeout);
        timeout = window.setTimeout(() => finish(true), 5000);
        worker.postMessage("stop");
      }
      return file;
    },
  };
}
