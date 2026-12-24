import type { PreviewCommand, PreviewResult, PreviewStart } from "./camera-preview.worker.ts";
import { drawCamera, previewSender } from "./camera-surface.ts";

type Bridge = {
  previewFrame?(frame: ArrayBuffer, maskOnly?: boolean): void;
  directPreview?: boolean;
};

type TrackProcessor = new (options: {
  track: MediaStreamTrack;
  maxBufferSize: number;
}) => {
  readable: ReadableStream<VideoFrame>;
};

export function startPreview(video: HTMLVideoElement, track: MediaStreamTrack, portrait: boolean, failed: () => void) {
  const bridge = (window as Window & { ramulusStudio?: Bridge }).ramulusStudio;
  const session = bridge?.directPreview ? crypto.randomUUID?.() : undefined;
  const waitUntil = session ? performance.now() + 300 : 0;
  let closed = false;
  let port: MessagePort | undefined;
  let send: ReturnType<typeof previewSender> | undefined;
  let worker: Worker | undefined;
  let startup: number | undefined;
  let encoding = false;
  let nextMask = 0;
  let jpeg: HTMLCanvasElement | undefined;
  let callback: number | undefined;
  const videoClock = typeof video.requestVideoFrameCallback === "function";

  function disconnect() {
    port?.close();
    port = undefined;
    send = undefined;
  }
  function stopTick() {
    if (callback === undefined) return;
    if (videoClock) video.cancelVideoFrameCallback(callback);
    else window.cancelAnimationFrame(callback);
    callback = undefined;
  }
  function stopWorker() {
    window.clearTimeout(startup);
    worker?.terminate();
    worker = undefined;
  }
  function resumeVideo() {
    void video.play().then(
      () => tick(performance.now()),
      () => {
        if (!closed) failed();
      },
    );
  }
  function fallback() {
    if (!worker || closed) return;
    stopWorker();
    // A transferred port cannot be reclaimed. The JPEG bridge is independent.
    resumeVideo();
  }
  // Move the camera reader and popup port together. Transferring only
  // individual frames from this renderer would still block on layout or GC.
  function offload(channel: MessagePort) {
    const Processor = (window as Window & { MediaStreamTrackProcessor?: TrackProcessor }).MediaStreamTrackProcessor;
    if (!Processor || typeof Worker === "undefined" || typeof OffscreenCanvas === "undefined") return false;
    let stream: ReadableStream<VideoFrame> | undefined;
    try {
      const target = new Worker(new URL("./camera-preview.worker.ts", import.meta.url), { type: "module" });
      worker = target;
      target.onerror = (e) => {
        e.preventDefault();
        fallback();
      };
      target.onmessageerror = fallback;
      target.onmessage = ({ data }: MessageEvent<PreviewResult>) => {
        if (closed || target !== worker) return;
        if (data === "fallback") return fallback();
        if (data === "ready") {
          window.clearTimeout(startup);
          video.pause();
          return;
        }
        try {
          if (portrait) bridge?.previewFrame?.(data, true);
        } finally {
          target.postMessage("sampled" satisfies PreviewCommand);
        }
      };
      stream = new Processor({ track, maxBufferSize: 1 }).readable;
      target.postMessage({ stream, port: channel, portrait } satisfies PreviewStart, [stream, channel]);
      stopTick();
      startup = window.setTimeout(fallback, 8000);
      return true;
    } catch {
      stopWorker();
      if (stream && !stream.locked) void stream.cancel().catch(() => {});
      return false;
    }
  }
  function connect(event: MessageEvent) {
    if (event.source !== window || event.data?.studioPreview !== session || !event.ports[0]) return;
    window.removeEventListener("message", connect);
    if (offload(event.ports[0])) return;
    port = event.ports[0];
    send = previewSender(port, disconnect);
  }

  // Compatibility path for clients without transferable camera streams.
  function sample(maskOnly: boolean) {
    if (encoding) return;
    const size = maskOnly ? 256 : 360;
    jpeg ??= document.createElement("canvas");
    if (jpeg.width !== size) jpeg.width = jpeg.height = size;
    const ctx = jpeg.getContext("2d");
    if (!ctx) return;
    drawCamera(ctx, video);
    encoding = true;
    jpeg.toBlob(
      async (blob) => {
        try {
          if (closed || worker || !blob || blob.size > 131072) return;
          const frame = await blob.arrayBuffer();
          if (closed || worker) return;
          if (maskOnly) {
            if (portrait) bridge?.previewFrame?.(frame, true);
          } else if (!port) bridge?.previewFrame?.(frame);
        } catch {
          if (!closed && !maskOnly) failed();
        } finally {
          encoding = false;
        }
      },
      "image/jpeg",
      0.82,
    );
  }
  let lastTime = -1;
  function tick(now: number) {
    if (closed || worker) return;
    callback = videoClock ? video.requestVideoFrameCallback(tick) : window.requestAnimationFrame(tick);
    if (!videoClock && video.currentTime === lastTime) return;
    lastTime = video.currentTime;
    if ((!send && now < waitUntil) || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;
    try {
      if (send && !send(video, now)) return;
    } catch {
      disconnect();
    }
    try {
      if (!port) sample(false);
      else if (portrait && now >= nextMask) {
        nextMask = now + 50;
        sample(true);
      }
    } catch {
      if (!port)
        queueMicrotask(() => {
          if (!closed) failed();
        });
    }
  }
  if (session) window.addEventListener("message", connect);
  window.dispatchEvent(new CustomEvent("ramulus:studio-camera", { detail: { active: true, session } }));
  if (bridge?.previewFrame && !worker) {
    if (video.paused) resumeVideo();
    else tick(performance.now());
  }
  return {
    setPortrait(enabled: boolean) {
      portrait = enabled;
      worker?.postMessage({ portrait } satisfies PreviewCommand);
    },
    stop() {
      closed = true;
      window.removeEventListener("message", connect);
      stopWorker();
      disconnect();
      stopTick();
    },
  };
}
