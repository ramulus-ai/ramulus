import { studioCameraLimits } from "@ramulus/core";
import type { CameraFile } from "./camera.ts";
import type { CameraEvent, CameraInput, CameraProbe } from "./camera-encoder.worker.ts";
import type { CameraSink } from "./camera-upload.ts";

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

// Exercise the worker's actual codec configuration without opening another device.
export async function probeCameraEncoder(worker: Worker, probe: CameraProbe) {
  return new Promise<boolean>((resolve) => {
    const finish = (supported: boolean) => {
      clearTimeout(timer);
      worker.removeEventListener("message", message);
      worker.removeEventListener("error", failed);
      resolve(supported);
    };
    const message = ({ data }: MessageEvent) => {
      if (data?.kind === "support") finish(data.supported === true);
    };
    const failed = () => finish(false);
    const timer = window.setTimeout(failed, 3000);
    worker.addEventListener("message", message);
    worker.addEventListener("error", failed);
    worker.postMessage(probe);
  }).catch(() => false);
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
  sink?: CameraSink,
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
    const result = { blob: new Blob(chunks, { type: "video/mp4" }), offsetMs };
    if (sink)
      void sink.seal(!failed && started).then(
        () => deliver(result),
        () => deliver(result),
      );
    else deliver(result);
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
        sink?.start(offsetMs);
        signal(true);
        break;
      case "fragment":
        if (!sink || !started) return finish(true);
        void sink.store(data).then(
          () => {
            if (!finished) worker.postMessage("stored");
          },
          () => finish(true),
        );
        break;
      case "data":
        if (sink) return finish(true);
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
    worker.postMessage(
      {
        stream,
        rate,
        bitrate,
        limit: sink ? studioCameraLimits.maxBytes : cameraLimit,
        fragmented: !!sink,
      } satisfies CameraInput,
      [stream],
    );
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
