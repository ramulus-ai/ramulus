import { useCallback, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { decodeQrFromVideoFrame } from "../../ui/qr-decode.ts";

/** One camera session per visible viewfinder, including the async permission request. */
export function useBrowserQrScanner(enabled: boolean, onCode: (code: string) => void, onError: (err: unknown) => void) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [open, setOpen] = useState(false);
  const release = useRef<(() => void) | null>(null);
  const accept = useEffectEvent(onCode);
  const fail = useEffectEvent(onError);
  const stop = useCallback(() => {
    release.current?.();
    setOpen(false);
  }, []);
  const start = useCallback(() => {
    if (enabled) setOpen(true);
  }, [enabled]);

  useLayoutEffect(() => {
    if (!open) return;
    const video = videoRef.current;
    if (!enabled || !video) {
      setOpen(false);
      return;
    }
    let closed = false;
    let stream: MediaStream | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let decoding = false;
    const dispose = () => {
      if (closed) return;
      closed = true;
      release.current = null;
      clearInterval(timer);
      for (const track of stream?.getTracks() ?? []) track.stop();
      video.srcObject = null;
    };
    release.current = dispose;
    const scan = async () => {
      if (closed || decoding || video.readyState < 2) return;
      decoding = true;
      try {
        const value = await decodeQrFromVideoFrame(video);
        if (!value || closed) return;
        stop();
        accept(value);
      } catch {
        // Keep sampling when an individual frame cannot be decoded.
      } finally {
        decoding = false;
      }
    };
    const capture = async () => {
      try {
        const media = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" } },
          audio: false,
        });
        if (closed) {
          for (const track of media.getTracks()) track.stop();
          return;
        }
        stream = media;
        video.srcObject = media;
        await video.play();
        if (!closed) timer = setInterval(scan, 280);
      } catch (err) {
        if (closed) return;
        stop();
        fail(err);
      }
    };
    void capture();
    return dispose;
  }, [enabled, open, stop]);
  return { open, start, stop, videoRef };
}
