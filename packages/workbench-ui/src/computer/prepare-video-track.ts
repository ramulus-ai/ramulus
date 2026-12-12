/** Decode a candidate offscreen while HTTP is still serving the current picture. */
export async function prepareVideoTrack(track: MediaStreamTrack, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.srcObject = new MediaStream([track]);
  let frame: number | undefined;
  let cleanup: (() => void) | undefined;
  try {
    await new Promise<void>((resolve, reject) => {
      const aborted = () => reject(signal.reason);
      const failed = () => reject(new Error("Direct video ended before the first frame"));
      const ready = () => {
        if (video.videoWidth && video.videoHeight && video.readyState >= 2) resolve();
        else failed();
      };
      cleanup = () => {
        signal.removeEventListener("abort", aborted);
        track.removeEventListener("ended", failed);
        video.removeEventListener("error", failed);
        video.removeEventListener("loadeddata", ready);
        if (frame !== undefined) video.cancelVideoFrameCallback(frame);
      };
      signal.addEventListener("abort", aborted, { once: true });
      track.addEventListener("ended", failed, { once: true });
      video.addEventListener("error", failed, { once: true });
      if (typeof video.requestVideoFrameCallback === "function") frame = video.requestVideoFrameCallback(ready);
      else video.addEventListener("loadeddata", ready, { once: true });
      void video.play().catch(failed);
    });
  } finally {
    cleanup?.();
    video.pause();
    video.srcObject = null;
  }
}
