import { drawCamera, previewSender } from "./camera-surface.ts";

export type PreviewStart = { stream: ReadableStream<VideoFrame>; port: MessagePort; portrait: boolean };
export type PreviewCommand = PreviewStart | { portrait: boolean } | "sampled";
export type PreviewResult = "ready" | "fallback" | ArrayBuffer;

let portrait = false;
let sampling = false;
let thumbnail: OffscreenCanvas | undefined;
let nextMask = 0;
let stopped = false;

function post(result: PreviewResult) {
  self.postMessage(result, { transfer: typeof result === "string" ? [] : [result] });
}

// A slow Workbench or Vision request must never queue thumbnails or hold
// a full-size VideoFrame while the JPEG encoder runs.
async function sample(frame: VideoFrame) {
  sampling = true;
  try {
    thumbnail ??= new OffscreenCanvas(256, 256);
    const ctx = thumbnail.getContext("2d");
    if (ctx) {
      drawCamera(ctx, frame);
      const blob = await thumbnail.convertToBlob({ type: "image/jpeg", quality: 0.82 });
      if (!stopped && portrait && blob.size <= 131072) {
        post(await blob.arrayBuffer());
        return; // Wait until the Workbench has consumed the sample.
      }
    }
  } catch {
    // Mask sampling is optional. Keep delivering the underlying video.
  }
  sampling = false;
}

async function pump({ stream, port }: PreviewStart) {
  const reader = stream.getReader();
  const fallback = () => {
    if (stopped) return;
    stopped = true;
    post("fallback");
    void reader.cancel().catch(() => {});
  };
  const send = previewSender(port, fallback);
  let ready = false;
  try {
    while (!stopped) {
      const { value, done } = await reader.read();
      if (done) break;
      try {
        const now = performance.now();
        if (stopped || !send(value, now)) continue;
        if (!ready) {
          ready = true;
          post("ready");
        }
        if (portrait && !sampling && now >= nextMask) {
          nextMask = now + 50;
          void sample(value);
        }
      } finally {
        value.close();
      }
    }
  } finally {
    fallback();
    port.close();
    reader.releaseLock();
  }
}

self.onmessage = ({ data }: MessageEvent<PreviewCommand>) => {
  if (data === "sampled") {
    sampling = false;
    return;
  }
  portrait = data.portrait;
  if ("stream" in data)
    void pump(data).catch(() => {
      if (!stopped) post("fallback");
    });
};
