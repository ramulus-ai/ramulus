// Live Interactive Remote Browser Canvas for Web/H5, Tablet, and Phone clients.
// Streams CDP frames over an authenticated WebSocket or a binary Relay response
// and forwards pointer/touch clicks, drags, scrolls, keyboard, IME, and Voice input directly to the Host Browser.
import {
  type BrowserStreamCallbacks,
  type BrowserStreamConnection,
  type BrowserStreamFrame,
  cacheScopeKey,
  HostRequestError,
} from "@ramulus/client";
import type { BrowserRawInputAction, BrowserSession, BrowserStreamMode } from "@ramulus/core";
import { ViewerFramePacer } from "@ramulus/core/viewer-timing";
import {
  type KeyboardEvent,
  memo,
  type Ref,
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { formatUserError } from "../../errors.ts";
import { useHostStore, useVisibleHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";
import { useShell } from "../../shell/context.ts";
import { isMacPlatform } from "../../state/shortcuts.ts";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { ViewerPanSurface, ViewerZoom } from "../../ui/ViewerZoom.tsx";
import { boundViewerPan, MAX_VIEWER_ZOOM, stepViewerZoom, type ZoomStep } from "../../ui/viewer-zoom.ts";
import { useVoiceDictation } from "../use-voice-dictation.ts";
import { VoiceDictationBar, VoiceDictationButton } from "../VoiceDictationBar.tsx";

import { BrowserAgentCursor } from "./BrowserAgentCursor.tsx";
import { remoteFrameDeadline, remoteInputQueue } from "./remote-input.ts";

function base64ToBlob(dataBase64: string, mime: string): Blob {
  const bin = atob(dataBase64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new Blob([bytes], { type: mime });
}

let cachedBrowserH264Codec: Promise<string | null> | null = null;

/** Probe hardware-preferred WebCodecs H.264 decoder availability for dynamic browser video streams. */
function probeBrowserH264Codec(): Promise<string | null> {
  if (cachedBrowserH264Codec) return cachedBrowserH264Codec;
  cachedBrowserH264Codec = (async () => {
    if (
      typeof VideoDecoder === "undefined" ||
      typeof EncodedVideoChunk === "undefined" ||
      typeof VideoDecoder.isConfigSupported !== "function"
    ) {
      return null;
    }
    const candidates = ["avc1.64002a", "avc1.4D4028", "avc1.42E01F"];
    for (const codec of candidates) {
      try {
        const res = await VideoDecoder.isConfigSupported({
          codec,
          hardwareAcceleration: "prefer-hardware",
          optimizeForLatency: true,
        });
        if (res.supported) return codec;
      } catch {
        // try next H.264 profile
      }
    }
    return null;
  })();
  return cachedBrowserH264Codec;
}

const AUTO_RECONNECT_DELAYS_MS = [800, 1600, 3200] as const;
const H264_FIRST_OUTPUT_MS = 2_000;

import { ViewerFrameQueue } from "../../viewer-frame-queue.ts";
import { ViewerRefresh } from "../../viewer-refresh.ts";

type PaintedMode = BrowserStreamMode | "webrtc";

type PointerButton = Extract<BrowserRawInputAction, { kind: "pointer_down" }>["button"];
type BrowserPress = {
  clientX: number;
  clientY: number;
  clicks: number;
  button: PointerButton;
  pointerId: number;
  moved: boolean;
};
type BrowserClick = Pick<BrowserPress, "clientX" | "clientY" | "clicks"> & { at: number; source: "pointer" | "touch" };

// PointerEvent.detail is usually zero. Match the Computer viewer's multi-click
// window so the count is known before the browser emits a local dblclick.
function clickCount(previous: BrowserClick | null, source: BrowserClick["source"], x: number, y: number, detail = 0) {
  if (detail > 0) return Math.min(detail, 3);
  return previous?.source === source &&
    performance.now() - previous.at <= 360 &&
    Math.hypot(x - previous.clientX, y - previous.clientY) <= 6
    ? Math.min(previous.clicks + 1, 3)
    : 1;
}

type TrackProcessor = new (options: {
  track: MediaStreamTrack;
  maxBufferSize: number;
}) => { readable: ReadableStream<VideoFrame> };

function openVideoReader(track: MediaStreamTrack) {
  const Processor = (window as Window & { MediaStreamTrackProcessor?: TrackProcessor }).MediaStreamTrackProcessor;
  try {
    return Processor && new Processor({ track, maxBufferSize: 1 }).readable.getReader();
  } catch {
    // Some WebViews expose the processor but reject remote tracks.
    return undefined;
  }
}

interface ReadyPaint {
  source: CanvasImageSource | null;
  readyAt: number;
  mediaTimeMs?: number;
  mode: PaintedMode;
  srcW: number;
  srcH: number;
  cssViewportW?: number | undefined;
  cssViewportH?: number | undefined;
  screenshot?: string | undefined;
  gen: number;
  inputExpiresAt?: number | undefined;
  onPainted?: (() => void) | undefined;
}

export interface BrowserViewportHandle {
  zoom(): number;
  step(direction: ZoomStep): void;
}

export interface BrowserRemoteCanvasProps {
  toolbarHost?: HTMLDivElement | null;
  viewportRef?: Ref<BrowserViewportHandle>;
  session: BrowserSession;
  hidden?: boolean;
  onWakeSession?: () => void;
  onOpenExternal?: () => void;
}

export const BrowserRemoteCanvas = memo(function BrowserRemoteCanvas({
  toolbarHost,
  viewportRef,
  session,
  hidden = false,
  onWakeSession,
  onOpenExternal,
}: BrowserRemoteCanvasProps) {
  const api = useShell();
  const t = useT();
  const stageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const surfaceRef = useRef<{
    canvas: HTMLCanvasElement;
    ratioW: number;
    ratioH: number;
    ctx: CanvasRenderingContext2D;
    screenshot?: string | undefined;
  } | null>(null);
  const inputRef = useRef<ReturnType<typeof remoteInputQueue> | null>(null);
  const frameDeadline = useRef<ReturnType<typeof remoteFrameDeadline> | null>(null);
  const inputFactoryRef = useRef<(() => ReturnType<typeof remoteInputQueue>) | null>(null);
  const reportError = useRef((reason: unknown) => api.overlays.toast(formatUserError(reason, t), { kind: "err" }));
  reportError.current = (reason) => api.overlays.toast(formatUserError(reason, t), { kind: "err" });
  const cachedRectRef = useRef<DOMRect | null>(null);
  const pointerDownRef = useRef<BrowserPress | null>(null);
  const lastClick = useRef<BrowserClick | null>(null);
  const menuSource = useRef<"pointer" | "keyboard" | null>(null);
  const touchStateRef = useRef<{
    mode: "none" | "single" | "scroll" | "pinch";
    lastX: number;
    lastY: number;
    startDist: number;
    startZoom: number;
    didTransform: boolean;
  }>({ mode: "none", lastX: 0, lastY: 0, startDist: 0, startZoom: 1, didTransform: false });

  // Keep only the newest compressed JPEG. A second decoded surface can absorb arrival jitter.
  const refresh = useRef(new ViewerRefresh());
  const pendingFrameRef = useRef<BrowserStreamFrame | null>(null);
  const [paints] = useState(
    () =>
      new ViewerFrameQueue<ReadyPaint>(
        (item) => item.onPainted?.(),
        (a, b) =>
          a.gen === b.gen &&
          a.mode === b.mode &&
          a.srcW === b.srcW &&
          a.srcH === b.srcH &&
          a.cssViewportW === b.cssViewportW &&
          a.cssViewportH === b.cssViewportH,
      ),
  );
  const decodingRef = useRef(false);
  const jpegStartedAt = useRef(-Infinity);
  const jpegDecoder = useRef<ImageDecoder | null>(null);
  const useBitmapFallback = useRef(false);
  const decodeGenRef = useRef(0);
  const imageUrlRef = useRef<string | null>(null);
  const h264DecoderRef = useRef<VideoDecoder | null>(null);
  const firstOutputTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const h264CodecRef = useRef<string | null>(null);
  const h264WaitKeyRef = useRef(true);
  const h264ViewportRef = useRef<{ w?: number | undefined; h?: number | undefined }>({});
  const h264TsUsRef = useRef(0);
  const connectedRef = useRef(false);
  const streamErrorRef = useRef<string | null>(null);
  const streamModeRef = useRef<PaintedMode>("still_jpeg");
  const autoReconnectAttemptsRef = useRef(0);
  const autoReconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Coalesced high-frequency input queues (rAF-paced)
  const movePendingRef = useRef<{ nx: number; ny: number } | null>(null);
  const moveRafRef = useRef<number | null>(null);
  const wheelPendingRef = useRef<{ nx: number; ny: number; dx: number; dy: number } | null>(null);
  const wheelRafRef = useRef<number | null>(null);
  const [touchPacer] = useState(() => new ViewerFramePacer());
  const transformRafRef = useRef<number | null>(null);

  const [hasFrame, setHasFrame] = useState(false);
  const [connected, setConnected] = useState(false);
  const [streamError, setStreamError] = useState<string | null>(null);
  const [streamClosed, setStreamClosed] = useState(false);
  const [streamMode, setStreamMode] = useState<PaintedMode>("still_jpeg");
  const [reconnectSeq, setReconnectSeq] = useState(0);
  const [pageHidden, setPageHidden] = useState(() => globalThis.document?.hidden === true);
  const toolsId = useId();
  const toolsToggle = useRef<HTMLButtonElement>(null);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [panning, setPanning] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const zoomRef = useRef(1);
  const panRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const [imeOpen, setImeOpen] = useState(false);
  const [imeText, setImeText] = useState("");
  const imeComposingRef = useRef(false);
  const imeInputRef = useRef<HTMLInputElement>(null);

  // After a Host restart, resume only the foreground page that actually
  // painted here. Reopen its authenticated stream, never replay navigation,
  // a control lease or an input. Ordinary idle hibernation stays manual.
  const store = useHostStore();
  const owner = useVisibleHostTree((s) =>
    store.directory ? store.directory.sourceForWorkspace(session.workspaceId ?? session.id)?.host : s.host,
  );
  const scope = store.scopeForResource?.(session.id);
  const identity =
    !hidden &&
    !pageHidden &&
    session.backend === "headless_cdp" &&
    session.ownerKind === "user" &&
    session.lifecycle === "workspace" &&
    !session.agentId &&
    !session.handoff &&
    session.controller.kind !== "agent" &&
    session.url &&
    owner?.instanceId &&
    owner.dataEpoch &&
    scope?.hostId === owner.id &&
    scope.dataEpoch === owner.dataEpoch
      ? JSON.stringify([cacheScopeKey(scope), session.id, session.workspaceId, session.profileId, session.url])
      : null;
  const [lastLive, setLastLive] = useState<{ identity: string; instance: string } | null>(null);
  const resume =
    session.state === "hibernated" &&
    !!identity &&
    lastLive?.identity === identity &&
    lastLive.instance !== owner?.instanceId;
  const isHibernated = (session.state === "hibernated" && !resume) || session.backend === "unavailable";
  useEffect(() => {
    if (!identity || !owner?.instanceId || isHibernated || streamClosed || streamError) {
      setLastLive(null);
    } else if (resume || (!connected && lastLive)) {
      // Do not wake a page after a long absence or keep trying on an older Host.
      const timeout = setTimeout(() => setLastLive(null), 15_000);
      return () => clearTimeout(timeout);
    } else if (connected && (lastLive?.identity !== identity || lastLive.instance !== owner.instanceId)) {
      setLastLive({ identity, instance: owner.instanceId });
    }
  }, [connected, identity, isHibernated, lastLive, owner?.instanceId, resume, streamClosed, streamError]);

  // Measure only on resize or gesture start. Client events include Workbench CSS zoom,
  // whereas the canvas transform, object-fit letterboxing and agent overlay use layout pixels.
  const bounds = useRef({ width: 0, height: 0, frameW: 0, frameH: 0, cx: 0, cy: 0, scale: 1 });
  const measureViewport = useCallback(() => {
    const stage = stageRef.current;
    const canvas = canvasRef.current;
    if (!stage || !canvas || !stage.clientWidth || !canvas.width || !canvas.height) return;
    const rect = stage.getBoundingClientRect();
    const fit = Math.min(canvas.clientWidth / canvas.width, canvas.clientHeight / canvas.height);
    bounds.current = {
      width: stage.clientWidth,
      height: stage.clientHeight,
      frameW: canvas.width * fit,
      frameH: canvas.height * fit,
      cx: rect.left + rect.width / 2,
      cy: rect.top + rect.height / 2,
      scale: rect.width / stage.clientWidth || 1,
    };
  }, []);

  const moveViewport = useCallback((dx: number, dy: number, nextZoom = zoomRef.current, anchorX = 0, anchorY = 0) => {
    const { width, height, frameW, frameH } = bounds.current;
    const ratio = nextZoom / zoomRef.current;
    const pan = panRef.current;
    // Keep the source pixel under the pinch midpoint while both fingers move.
    panRef.current = {
      x: boundViewerPan(anchorX + (pan.x - anchorX) * ratio + dx, frameW, width, nextZoom),
      y: boundViewerPan(anchorY + (pan.y - anchorY) * ratio + dy, frameH, height, nextZoom),
    };
    zoomRef.current = nextZoom;
    cachedRectRef.current = null;
  }, []);

  const applyCanvasTransform = useCallback((nextPan: { x: number; y: number }, nextZoom: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const stage = stageRef.current;
    if (stage) {
      stage.style.setProperty("--wbb-pan-x", `${nextPan.x}px`);
      stage.style.setProperty("--wbb-pan-y", `${nextPan.y}px`);
      stage.style.setProperty("--wbb-zoom", String(nextZoom));
    }
    canvas.style.transform =
      nextZoom === 1 && nextPan.x === 0 && nextPan.y === 0
        ? ""
        : `translate3d(${nextPan.x}px, ${nextPan.y}px, 0) scale(${nextZoom})`;
  }, []);

  const scheduleTransformPaint = useCallback(() => {
    if (typeof requestAnimationFrame !== "function") {
      applyCanvasTransform(panRef.current, zoomRef.current);
      return;
    }
    if (transformRafRef.current !== null) return;
    transformRafRef.current = requestAnimationFrame(() => {
      transformRafRef.current = null;
      applyCanvasTransform(panRef.current, zoomRef.current);
    });
  }, [applyCanvasTransform]);

  const commitViewport = useCallback(() => {
    if (transformRafRef.current !== null) {
      cancelAnimationFrame(transformRafRef.current);
      transformRafRef.current = null;
    }
    applyCanvasTransform(panRef.current, zoomRef.current);
    setZoom(zoomRef.current);
    setPan(panRef.current);
    if (zoomRef.current === 1) setPanning(false);
  }, [applyCanvasTransform]);
  const stepZoom = useCallback(
    (direction: ZoomStep) => {
      measureViewport();
      moveViewport(0, 0, stepViewerZoom(zoomRef.current, direction));
      commitViewport();
    },
    [commitViewport, measureViewport, moveViewport],
  );
  useImperativeHandle(viewportRef, () => ({ zoom: () => zoomRef.current, step: stepZoom }), [stepZoom]);

  const paint = useCallback((ready: ReadyPaint) => {
    if (decodeGenRef.current !== ready.gen || frameDeadline.current?.expired()) {
      ready.onPainted?.();
      return;
    }
    const canvas = canvasRef.current;
    try {
      if (!canvas || !ready.source) return;
      const w = Math.max(1, ready.srcW);
      const h = Math.max(1, ready.srcH);
      const ratioW = ready.cssViewportW ?? w;
      const ratioH = ready.cssViewportH ?? h;
      if (canvas.width !== w || canvas.height !== h) {
        cachedRectRef.current = null;
        canvas.width = w;
        canvas.height = h;
      }
      // Cache only the live canvas. Reading a serialized CSS ratio on each
      // frame also needlessly invalidates geometry if CSS normalizes a value.
      const previous = surfaceRef.current;
      if (previous?.canvas !== canvas || previous.ratioW !== ratioW || previous.ratioH !== ratioH) {
        cachedRectRef.current = null;
        canvas.style.aspectRatio = `${ratioW} / ${ratioH}`;
        // Motion can use fewer pixels than the page. Keep the same fitted
        // viewport and hit targets across quality changes and idle refreshes.
        canvas.style.width = `min(${ratioW}px, 100cqw, ${(100 * ratioW) / ratioH}cqh)`;
        const ctx = canvas.getContext("2d", { alpha: false });
        if (!ctx) return;
        surfaceRef.current = { canvas, ratioW, ratioH, ctx };
      }
      const surface = surfaceRef.current;
      if (!surface) return;
      surface.ctx.drawImage(ready.source, 0, 0, w, h);
      surface.screenshot = ready.screenshot;
      frameDeadline.current?.painted(ready.inputExpiresAt);
    } finally {
      ready.onPainted?.();
    }
    if (streamModeRef.current !== ready.mode) {
      streamModeRef.current = ready.mode;
      setStreamMode(ready.mode);
    }
    if (!connectedRef.current) {
      connectedRef.current = true;
      autoReconnectAttemptsRef.current = 0;
      streamErrorRef.current = null;
      setStreamError(null);
      setStreamClosed(false);
      setConnected(true);
      setHasFrame(true);
    }
    return true;
  }, []);

  const commitSharedDrawable = useCallback(
    (
      source: CanvasImageSource | null,
      mode: BrowserStreamMode,
      srcW: number,
      srcH: number,
      gen: number,
      cssViewportW?: number,
      cssViewportH?: number,
      onPainted?: () => void,
      screenshot?: string,
      inputExpiresAt?: number,
    ) => {
      const readyAt = performance.now();
      refresh.current.sample();
      const ready = {
        source,
        readyAt,
        mode,
        srcW,
        srcH,
        cssViewportW,
        cssViewportH,
        gen,
        onPainted,
        screenshot,
        inputExpiresAt,
      };
      // After reconnect, wait for a display tick before enabling input on the retained picture.
      paints.push(ready, refresh.current.interval, paint, mode === "dynamic_h264" && connectedRef.current);
    },
    [paint, paints],
  );

  const closeH264Decoder = useCallback(() => {
    if (firstOutputTimer.current !== null) clearTimeout(firstOutputTimer.current);
    firstOutputTimer.current = null;
    const dec = h264DecoderRef.current;
    h264DecoderRef.current = null;
    h264WaitKeyRef.current = true;
    if (dec) {
      try {
        if (dec.state !== "closed") dec.close();
      } catch {
        // ignore
      }
    }
  }, []);

  const feedH264Frame = useCallback(
    (frame: Extract<BrowserStreamFrame, { h264: Uint8Array<ArrayBuffer> }>, fallback: () => void) => {
      if (typeof VideoDecoder === "undefined" || typeof EncodedVideoChunk === "undefined") return fallback();
      const gen = decodeGenRef.current;
      h264ViewportRef.current = {
        w: frame.viewportWidth && frame.viewportWidth > 0 ? frame.viewportWidth : undefined,
        h: frame.viewportHeight && frame.viewportHeight > 0 ? frame.viewportHeight : undefined,
      };
      if (h264WaitKeyRef.current && !frame.isKeyframe) return;

      let dec = h264DecoderRef.current;
      if (!dec || dec.state !== "configured") {
        closeH264Decoder();
        const codec = h264CodecRef.current ?? "avc1.64002a";
        const failed = () => {
          if (decodeGenRef.current === gen && h264DecoderRef.current === dec) fallback();
        };
        try {
          dec = new VideoDecoder({
            output: (videoFrame) => {
              if (decodeGenRef.current !== gen || h264DecoderRef.current !== dec) {
                videoFrame.close();
                return;
              }
              if (firstOutputTimer.current !== null) clearTimeout(firstOutputTimer.current);
              firstOutputTimer.current = null;
              const w = videoFrame.displayWidth || videoFrame.codedWidth || frame.width;
              const h = videoFrame.displayHeight || videoFrame.codedHeight || frame.height;
              const vp = h264ViewportRef.current;
              commitSharedDrawable(videoFrame, "dynamic_h264", w, h, gen, vp.w, vp.h, () => {
                videoFrame.close();
              });
            },
            error: failed,
          });
          h264DecoderRef.current = dec;
          dec.configure({
            codec,
            hardwareAcceleration: "prefer-hardware",
            optimizeForLatency: true,
          });
          firstOutputTimer.current = setTimeout(failed, H264_FIRST_OUTPUT_MS);
        } catch {
          return fallback();
        }
      }

      if (dec.decodeQueueSize > 6 && !frame.isKeyframe) return fallback();
      h264WaitKeyRef.current = false;
      const tsUs = Math.max(h264TsUsRef.current + 1, Math.round(frame.timestamp * 1000));
      h264TsUsRef.current = tsUs;
      try {
        dec.decode(
          new EncodedVideoChunk({
            type: frame.isKeyframe ? "key" : "delta",
            timestamp: tsUs,
            data: frame.h264,
          }),
        );
      } catch {
        fallback();
      }
    },
    [closeH264Decoder, commitSharedDrawable],
  );

  const drainNextFrame = useCallback(() => {
    const next = pendingFrameRef.current;
    if (!next || (!next.jpeg && !next.dataBase64)) {
      pendingFrameRef.current = null;
      decodingRef.current = false;
      return;
    }
    // HTTP polling often returns the very same image. Only skip an exact
    // match with the painted surface, never a pending or failed decode.
    const surface = surfaceRef.current;
    if (
      next.dataBase64 &&
      !("inputExpiresAt" in next && next.inputExpiresAt !== undefined) &&
      surface?.screenshot === next.dataBase64 &&
      !paints.latest &&
      !h264DecoderRef.current &&
      surface.ratioW === (next.viewportWidth || next.width) &&
      surface.ratioH === (next.viewportHeight || next.height)
    ) {
      pendingFrameRef.current = null;
      return;
    }
    // Allow the next decode to overlap a pending paint. During a burst, keep
    // replacing compressed bytes until the next refresh can use another image.
    const now = performance.now();
    if (
      paints.size === 2 ||
      (paints.latest?.mode === "still_jpeg" && now - jpegStartedAt.current < refresh.current.interval / 4)
    )
      return;
    jpegStartedAt.current = now;
    decodingRef.current = true;
    pendingFrameRef.current = null;
    // Static crisp JPEG supersedes in-flight H.264 motion without clearing the canvas.
    closeH264Decoder();
    const gen = decodeGenRef.current;
    const mime = next.mime || "image/jpeg";
    const fallbackW = next.width;
    const fallbackH = next.height;
    const cssViewportW = next.viewportWidth && next.viewportWidth > 0 ? next.viewportWidth : undefined;
    const cssViewportH = next.viewportHeight && next.viewportHeight > 0 ? next.viewportHeight : undefined;

    const finish = () => {
      if (decodeGenRef.current !== gen) return;
      decodingRef.current = false;
      if (pendingFrameRef.current) drainNextFrame();
    };

    const commitDrawable = (source: CanvasImageSource | null, srcW: number, srcH: number, release?: () => void) => {
      commitSharedDrawable(
        source,
        "still_jpeg",
        srcW,
        srcH,
        gen,
        cssViewportW,
        cssViewportH,
        () => {
          release?.();
          if (decodeGenRef.current === gen && !decodingRef.current && pendingFrameRef.current) drainNextFrame();
        },
        next.dataBase64,
        "inputExpiresAt" in next ? next.inputExpiresAt : undefined,
      );
      finish();
    };

    const decodeWithImage = () => {
      if (typeof Image === "undefined") {
        commitDrawable(null, fallbackW, fallbackH);
        return;
      }
      const img = new Image();
      img.decoding = "async";
      img.onload = () => {
        if (decodeGenRef.current !== gen) return;
        commitDrawable(img, img.naturalWidth || fallbackW, img.naturalHeight || fallbackH);
      };
      img.onerror = finish;
      if (next.jpeg) {
        const url = URL.createObjectURL(new Blob([next.jpeg], { type: mime }));
        imageUrlRef.current = url;
        const release = () => {
          URL.revokeObjectURL(url);
          if (imageUrlRef.current === url) imageUrlRef.current = null;
        };
        img.addEventListener("load", release, { once: true });
        img.addEventListener("error", release, { once: true });
        img.src = url;
      } else {
        img.src = `data:${mime};base64,${next.dataBase64}`;
      }
    };

    const decodeBitmap = () => {
      if (typeof createImageBitmap === "function" && typeof Blob !== "undefined") {
        try {
          const blob = next.jpeg ? new Blob([next.jpeg], { type: mime }) : base64ToBlob(next.dataBase64, mime);
          void createImageBitmap(blob).then(
            (bitmap) => {
              if (decodeGenRef.current !== gen) {
                bitmap.close();
                return;
              }
              commitDrawable(bitmap, bitmap.width || fallbackW, bitmap.height || fallbackH, () => {
                bitmap.close();
              });
            },
            () => {
              if (decodeGenRef.current !== gen) return;
              decodeWithImage();
            },
          );
          return;
        } catch {
          // Fall through to Image decode if Blob/base64 fails
        }
      }
      decodeWithImage();
    };

    // A binary JPEG can go straight to WebCodecs. The original view (often
    // offset into a socket packet) stays intact for the portable fallback.
    if (next.jpeg && mime === "image/jpeg" && !useBitmapFallback.current && typeof ImageDecoder !== "undefined") {
      try {
        const decoder = new ImageDecoder({ type: mime, data: next.jpeg, preferAnimation: false });
        jpegDecoder.current = decoder;
        void decoder.decode().then(
          ({ image }) => {
            if (jpegDecoder.current !== decoder) {
              image.close();
              return;
            }
            jpegDecoder.current = null;
            decoder.close();
            commitDrawable(image, image.displayWidth, image.displayHeight, () => image.close());
          },
          () => {
            if (jpegDecoder.current !== decoder) return;
            jpegDecoder.current = null;
            decoder.close();
            useBitmapFallback.current = true;
            decodeBitmap();
          },
        );
        return;
      } catch {
        jpegDecoder.current?.close();
        jpegDecoder.current = null;
        useBitmapFallback.current = true;
      }
    }
    decodeBitmap();
  }, [closeH264Decoder, commitSharedDrawable, paints]);

  const clearAutoReconnect = useCallback(() => {
    if (autoReconnectTimerRef.current !== null) {
      clearTimeout(autoReconnectTimerRef.current);
      autoReconnectTimerRef.current = null;
    }
  }, []);

  const cancelJpeg = useCallback(() => {
    decodeGenRef.current++;
    jpegDecoder.current?.close();
    jpegDecoder.current = null;
    jpegStartedAt.current = -Infinity;
    paints.clear();
    pendingFrameRef.current = null;
    decodingRef.current = false;
  }, [paints]);

  // Pause in-flight decode/paint work without erasing the last painted canvas frame so hiding a tab,
  // switching windows, or transiently reconnecting never flashes a blank loading screen.
  const pauseStreamDecoding = useCallback(() => {
    refresh.current.cancel();
    cancelJpeg();
    closeH264Decoder();
    if (imageUrlRef.current) URL.revokeObjectURL(imageUrlRef.current);
    imageUrlRef.current = null;
    surfaceRef.current = null;
    if (streamModeRef.current !== "still_jpeg") {
      streamModeRef.current = "still_jpeg";
      setStreamMode("still_jpeg");
    }
  }, [cancelJpeg, closeH264Decoder]);

  const discardFrames = useCallback(() => {
    pauseStreamDecoding();
    const canvas = canvasRef.current;
    if (canvas) canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
    setHasFrame(false);
  }, [pauseStreamDecoding]);

  // A resize can drop Electron's composited layer while the backing pixels stay
  // valid. Let the resized layer commit, then resubmit the existing canvas once.
  // A one-pixel self-copy needs no readback, retained decoder or network frame.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!hasFrame || !canvas || typeof ResizeObserver === "undefined") return;
    let initial = true;
    let redraw: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(([entry]) => {
      cachedRectRef.current = null;
      if (zoomRef.current > 1 && stageRef.current?.clientWidth && canvas.clientWidth) {
        measureViewport();
        const prev = panRef.current;
        moveViewport(0, 0);
        if (prev.x !== panRef.current.x || prev.y !== panRef.current.y) commitViewport();
      }
      clearTimeout(redraw);
      if (!initial && entry?.contentRect.width && entry.contentRect.height) {
        // Layer replacement can finish several refreshes after the resize event.
        // Collapse a drag into one repaint, including on high-refresh displays.
        redraw = setTimeout(() => {
          if (!paints.latest && !document.hidden)
            canvas.getContext("2d", { alpha: false })?.drawImage(canvas, 0, 0, 1, 1, 0, 0, 1, 1);
        }, 80);
      }
      initial = false;
    });
    observer.observe(canvas);
    if (stageRef.current) observer.observe(stageRef.current);
    return () => {
      observer.disconnect();
      clearTimeout(redraw);
    };
  }, [commitViewport, hasFrame, measureViewport, moveViewport, paints]);

  // Reset zoom when switching sessions. Never present a previous subscription's pending decode.
  const prevSessionIdRef = useRef(session.id);
  useEffect(() => {
    if (prevSessionIdRef.current === session.id) return;
    prevSessionIdRef.current = session.id;
    useBitmapFallback.current = false;
    clearAutoReconnect();
    autoReconnectAttemptsRef.current = 0;
    discardFrames();
    connectedRef.current = false;
    streamErrorRef.current = null;
    zoomRef.current = 1;
    panRef.current = { x: 0, y: 0 };
    applyCanvasTransform(panRef.current, 1);
    setConnected(false);
    setStreamError(null);
    setStreamClosed(false);
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setPanning(false);
    setImeOpen(false);
    setImeText("");
  }, [applyCanvasTransform, clearAutoReconnect, session.id, discardFrames]);

  useEffect(() => {
    if (isHibernated) {
      clearAutoReconnect();
      autoReconnectAttemptsRef.current = 0;
      discardFrames();
    }
  }, [clearAutoReconnect, discardFrames, isHibernated]);

  // Cancel any pending decode / rAF work on unmount
  useEffect(
    () => () => {
      clearAutoReconnect();
      discardFrames();
      if (moveRafRef.current !== null) cancelAnimationFrame(moveRafRef.current);
      if (wheelRafRef.current !== null) cancelAnimationFrame(wheelRafRef.current);
      if (transformRafRef.current !== null) cancelAnimationFrame(transformRafRef.current);
    },
    [clearAutoReconnect, discardFrames],
  );

  // Connect live WebSocket / Relay HTTP stream whenever visible & active
  useEffect(() => {
    const update = () => setPageHidden(document.hidden);
    document.addEventListener("visibilitychange", update);
    update();
    return () => document.removeEventListener("visibilitychange", update);
  }, []);

  const triggerManualReconnect = useCallback(() => {
    clearAutoReconnect();
    autoReconnectAttemptsRef.current = 0;
    setReconnectSeq((n) => n + 1);
  }, [clearAutoReconnect]);

  useEffect(() => {
    void reconnectSeq;
    connectedRef.current = false;
    setConnected(false);
    if (hidden || pageHidden || isHibernated || !api.host.client.browser?.connectStream) {
      clearAutoReconnect();
      autoReconnectAttemptsRef.current = 0;
      return;
    }
    clearAutoReconnect();
    streamErrorRef.current = null;
    setStreamError(null);
    setStreamClosed(false);
    let disposed = false;
    const browser = api.host.client.browser;
    // An unfinished gesture must never acquire a new grant on release.
    const resetInput = () => {
      pointerDownRef.current = null;
      lastClick.current = null;
      menuSource.current = null;
      if (touchStateRef.current.didTransform || transformRafRef.current !== null) commitViewport();
      touchStateRef.current.mode = "none";
      touchStateRef.current.didTransform = false;
      cachedRectRef.current = null;
      movePendingRef.current = null;
      wheelPendingRef.current = null;
      inputRef.current?.dispose();
      inputRef.current = null;
      if (stageRef.current) {
        stageRef.current.style.cursor = "";
        stageRef.current.removeAttribute("aria-busy");
      }
    };
    const suspend = () => {
      frameDeadline.current?.clear();
      pauseStreamDecoding();
      connectedRef.current = false;
      setConnected(false);
      imeComposingRef.current = false;
      setImeText("");
      setImeOpen(false);
      setPanning(false);
      resetInput();
    };
    const deadline = remoteFrameDeadline(suspend);
    frameDeadline.current = deadline;
    let videoFailed = false;
    const fallbackToJpeg = () => {
      if (disposed || videoFailed) return;
      videoFailed = true;
      suspend();
      queueMicrotask(() => {
        if (!disposed) conn.sendCapabilities?.({ h264: false });
      });
    };
    let conn: BrowserStreamConnection;
    const inputFailed = (error: unknown) => {
      if (disposed || !inputRef.current) return;
      resetInput();
      reportError.current(error);
    };
    const callbacks: BrowserStreamCallbacks = {
      getDisplayHz: () => refresh.current.sample(),
      hasPendingInput: () => inputRef.current?.busy === true,
      onVideoTrack: ({ track, width, height, signal, presented, failed }) => {
        if (disposed || signal.aborted) return;
        let started = false;
        const frame = (source: CanvasImageSource, srcW: number, srcH: number): ReadyPaint => {
          if (!started) {
            started = true;
            deadline.expired();
            cancelJpeg();
            closeH264Decoder();
          }
          return {
            source,
            readyAt: performance.now(),
            mode: "webrtc",
            srcW,
            srcH,
            cssViewportW: width,
            cssViewportH: height,
            gen: decodeGenRef.current,
          };
        };
        const display = (ready: ReadyPaint) => {
          try {
            if (paint(ready)) presented(refresh.current.sample());
            else failed();
          } catch {
            failed();
          }
        };
        // Read decoded pictures before a second, independent video compositor
        // can skip one. Only acknowledge frames actually painted on the canvas.
        const reader = openVideoReader(track);
        if (reader) {
          signal.addEventListener(
            "abort",
            () => {
              if (paints.latest?.mode === "webrtc") paints.clear();
              void reader.cancel().catch(() => {});
            },
            { once: true },
          );
          const read = async () => {
            while (!signal.aborted && !disposed) {
              const { done, value } = await reader.read();
              if (signal.aborted || disposed) {
                value?.close();
                return;
              }
              if (done) return failed();
              const ready = frame(value, value.displayWidth, value.displayHeight);
              ready.mediaTimeMs = value.timestamp / 1000;
              ready.onPainted = () => value.close();
              paints.push(ready, refresh.current.interval, display, false);
            }
          };
          void read().catch(() => {
            if (!signal.aborted && !disposed) failed();
          });
          return;
        }
        const video = document.createElement("video");
        if (typeof video.requestVideoFrameCallback !== "function") return failed();
        video.muted = true;
        video.playsInline = true;
        video.srcObject = new MediaStream([track]);
        let callback: number;
        const draw = () => {
          if (signal.aborted || disposed) return;
          if (!video.videoWidth || !video.videoHeight) return failed();
          display(frame(video, video.videoWidth, video.videoHeight));
          if (!signal.aborted) callback = video.requestVideoFrameCallback(draw);
        };
        signal.addEventListener(
          "abort",
          () => {
            video.cancelVideoFrameCallback(callback);
            video.pause();
            video.srcObject = null;
          },
          { once: true },
        );
        callback = video.requestVideoFrameCallback(draw);
        void video.play().catch(failed);
      },
      onReconnecting: () => {
        if (!disposed) suspend();
      },
      onReady: (info) => {
        // A failed push stream can leave a static picture with no polling deadline.
        if (!disposed && info?.backend === "http_fallback") suspend();
      },
      onInputError: inputFailed,
      onFrame: (next) => {
        if (disposed) return;
        clearAutoReconnect();
        if ("inputExpiresAt" in next && next.inputExpiresAt !== undefined) {
          deadline.expired();
          deadline.received(next.inputExpiresAt);
        } else if (deadline.polling()) {
          // A static socket may send just one frame. Retire a stalled screenshot
          // decoder immediately so it cannot hold or overwrite that frame.
          suspend();
        }
        if ("h264" in next && next.h264) {
          if (videoFailed) return;
          if (next.isKeyframe && (decodingRef.current || paints.latest?.mode === "still_jpeg")) {
            cancelJpeg();
          }
          feedH264Frame(next, fallbackToJpeg);
          return;
        }
        // JPEG remains live until the first video paint. A late preview
        // must not displace that decoded picture just before its display tick.
        if (paints.latest?.mode === "webrtc") return;
        pendingFrameRef.current = next;
        if (!decodingRef.current) {
          drainNextFrame();
        }
      },
      onError: (err) => {
        if (disposed) return;
        suspend();
        streamErrorRef.current = err.message;
        setStreamError(err.message);
      },
      onClose: () => {
        if (disposed) return;
        suspend();
        const attempt = autoReconnectAttemptsRef.current;
        if (!streamErrorRef.current && attempt < AUTO_RECONNECT_DELAYS_MS.length) {
          const delay = AUTO_RECONNECT_DELAYS_MS[attempt] ?? 3200;
          autoReconnectAttemptsRef.current = attempt + 1;
          clearAutoReconnect();
          autoReconnectTimerRef.current = setTimeout(() => {
            autoReconnectTimerRef.current = null;
            setReconnectSeq((n) => n + 1);
          }, delay);
          return;
        }
        setStreamClosed(true);
      },
    };
    try {
      conn = api.host.client.browser.connectStream(session.id, callbacks);
    } catch (error) {
      // A restored session can precede its Host directory entry. Route a
      // synchronous failure through the same bounded recovery as a socket close.
      if (!(error instanceof HostRequestError && error.code === "host_resource_missing")) {
        callbacks.onError?.(error instanceof Error ? error : new Error(String(error)));
      }
      callbacks.onClose?.();
      return () => {
        disposed = true;
        deadline.clear();
        frameDeadline.current = null;
        clearAutoReconnect();
      };
    }
    if (conn.sendCapabilities) {
      void probeBrowserH264Codec().then((codec) => {
        if (disposed || !codec || videoFailed) return;
        h264CodecRef.current = codec;
        conn.sendCapabilities?.({ h264: true });
      });
    }
    inputFactoryRef.current = () =>
      remoteInputQueue({
        take: () => conn.takeControl?.() ?? browser.takeControl(session.id),
        renew: (id, signal) => browser.renewLease(session.id, id, signal),
        release: (id) => browser.releaseControl(session.id, id),
        prepareInput: () => conn.prepareInput?.(),
        canPipelineWheel: () => conn.canPipelineWheel === true,
        canBatchWheel: () => conn.canBatchWheel === true,
        send: (action, signal) => (deadline.expired() ? Promise.resolve() : conn.sendInput(action, signal)),
        waiting: (active) => {
          if (stageRef.current) {
            stageRef.current.style.cursor = active ? "progress" : "";
            stageRef.current.setAttribute("aria-busy", String(active));
          }
        },
        error: inputFailed,
      });
    return () => {
      disposed = true;
      clearAutoReconnect();
      inputFactoryRef.current = null;
      suspend();
      frameDeadline.current = null;
      conn.close();
    };
  }, [
    api.host.client.browser,
    cancelJpeg,
    clearAutoReconnect,
    commitViewport,
    closeH264Decoder,
    drainNextFrame,
    feedH264Frame,
    hidden,
    isHibernated,
    pageHidden,
    paint,
    paints,
    pauseStreamDecoding,
    reconnectSeq,
    session.id,
  ]);

  const inputQueue = useCallback(() => {
    if (!connectedRef.current || document.hidden || !inputFactoryRef.current || frameDeadline.current?.expired())
      return;
    inputRef.current ??= inputFactoryRef.current();
    return inputRef.current;
  }, []);
  const sendRawInput = useCallback((action: BrowserRawInputAction) => inputQueue()?.send(action), [inputQueue]);

  const flushPendingMove = useCallback(() => {
    if (moveRafRef.current !== null) {
      cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = null;
    }
    const pending = movePendingRef.current;
    if (!pending) return;
    movePendingRef.current = null;
    sendRawInput({ kind: "pointer_move", nx: pending.nx, ny: pending.ny });
  }, [sendRawInput]);

  const scheduleMoveFlush = useCallback(() => {
    if (typeof requestAnimationFrame !== "function") {
      flushPendingMove();
      return;
    }
    if (moveRafRef.current !== null) return;
    moveRafRef.current = requestAnimationFrame(() => {
      moveRafRef.current = null;
      const pending = movePendingRef.current;
      if (!pending) return;
      movePendingRef.current = null;
      sendRawInput({ kind: "pointer_move", nx: pending.nx, ny: pending.ny });
    });
  }, [flushPendingMove, sendRawInput]);

  const flushPendingWheel = useCallback(() => {
    if (wheelRafRef.current !== null) cancelAnimationFrame(wheelRafRef.current);
    wheelRafRef.current = null;
    const pending = wheelPendingRef.current;
    if (!pending) return;
    wheelPendingRef.current = null;
    const dx = Math.round(pending.dx);
    const dy = Math.round(pending.dy);
    if (dx === 0 && dy === 0) return;
    sendRawInput({
      kind: "wheel",
      nx: pending.nx,
      ny: pending.ny,
      deltaX: dx,
      deltaY: dy,
    });
  }, [sendRawInput]);

  // Touch events can straddle a paint and then arrive together before
  // the next rAF. Send a due sample now. Faster moves share one pending
  // delta, including when a refresh follows immediately after dispatch.
  const flushTouch = useCallback(
    function flush() {
      if (!wheelPendingRef.current) return;
      const now = performance.now();
      const interval = 1000 / (refresh.current.rate ?? 60);
      if (!touchPacer.remainingMs(now, interval)) {
        touchPacer.advance(now, interval);
        flushPendingWheel();
      } else if (wheelRafRef.current === null) {
        wheelRafRef.current = requestAnimationFrame(() => {
          wheelRafRef.current = null;
          flush();
        });
      }
    },
    [flushPendingWheel, touchPacer],
  );

  const queueWheelDelta = useCallback(
    (nx: number, ny: number, deltaX: number, deltaY: number, touch = false) => {
      lastClick.current = null;
      const pending = wheelPendingRef.current;
      if (pending) {
        pending.nx = nx;
        pending.ny = ny;
        pending.dx += deltaX;
        pending.dy += deltaY;
      } else {
        wheelPendingRef.current = { nx, ny, dx: deltaX, dy: deltaY };
      }
      if (typeof requestAnimationFrame !== "function") {
        flushPendingWheel();
      } else if (touch) {
        flushTouch();
      } else if (wheelRafRef.current === null) {
        wheelRafRef.current = requestAnimationFrame(flushPendingWheel);
      }
    },
    [flushPendingWheel, flushTouch],
  );

  const voice = useVoiceDictation({
    reviewBeforeInput: true,
    targetKey: `browser-remote:${session.id}:${session.url}:${connected}`,
    workspaceId: session.workspaceId ?? undefined,
    disabled: isHibernated || hidden || !connected,
    onCommitText: (committed) => {
      const clean = committed.trim();
      if (!clean || !connected || hidden || isHibernated) return;

      sendRawInput({ kind: "text", text: clean });
    },
  });

  // Map viewport client coords -> normalized [0..1] coordinates inside the rendered browser canvas
  const toNorm = useCallback(
    (clientX: number, clientY: number, useCached = false, clamp = false): { nx: number; ny: number } | null => {
      const canvas = canvasRef.current;
      if (!canvas || !connectedRef.current) return null;
      const rect = (useCached ? cachedRectRef.current : null) ?? canvas.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      // The transformed canvas may be letterboxed by object-fit: contain.
      const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height);
      const w = canvas.width * scale;
      const h = canvas.height * scale;
      const x = clientX - rect.left - (rect.width - w) / 2;
      const y = clientY - rect.top - (rect.height - h) / 2;
      if (!clamp && (x < 0 || y < 0 || x >= w || y >= h)) return null;
      const nx = Math.max(0, Math.min(1, x / w));
      const ny = Math.max(0, Math.min(1, y / h));
      return { nx, ny };
    },
    [],
  );

  // Attach native non-passive wheel listener so preventDefault actually stops scroll bounce and
  // trackpad wheel events coalesce into a single rAF-paced frame per refresh.
  useEffect(() => {
    if (isHibernated) return;
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      const pt = toNorm(e.clientX, e.clientY);
      if (!pt) return;
      e.preventDefault();
      queueWheelDelta(pt.nx, pt.ny, e.deltaX, e.deltaY);
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      stage.removeEventListener("wheel", onWheel);
    };
  }, [isHibernated, queueWheelDelta, toNorm]);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType === "touch") return; // Handled by touch gesture handler for pinch/scroll disambiguation
      if (pointerDownRef.current || e.button < 0 || e.button > 2) return;
      menuSource.current = null;
      const previous = lastClick.current;
      lastClick.current = null;
      const canvas = canvasRef.current;
      cachedRectRef.current = canvas ? canvas.getBoundingClientRect() : null;
      const pt = toNorm(e.clientX, e.clientY, true);
      if (!pt) return;
      e.currentTarget.setPointerCapture?.(e.pointerId);
      stageRef.current?.focus();
      flushPendingWheel();

      const { clientX, clientY, pointerId } = e;
      const right = e.button === 2 || (e.button === 0 && e.ctrlKey && isMacPlatform());
      const button = right ? "right" : e.button === 1 ? "middle" : "left";
      const clicks = button === "left" ? clickCount(previous, "pointer", clientX, clientY, e.detail) : 1;
      if (right) menuSource.current = "pointer";
      pointerDownRef.current = { clientX, clientY, pointerId, button, clicks, moved: false };
      sendRawInput({ kind: "pointer_down", ...pt, button, clicks });
    },
    [flushPendingWheel, sendRawInput, toNorm],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const down = pointerDownRef.current;
      if (e.pointerType === "touch" || !down || down.pointerId !== e.pointerId) return;
      const pt = toNorm(e.clientX, e.clientY, true, true);
      if (!pt) return;
      if (Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) > 5) down.moved = true;
      movePendingRef.current = pt;
      scheduleMoveFlush();
    },
    [scheduleMoveFlush, toNorm],
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.pointerType === "touch") return;
      const down = pointerDownRef.current;
      if (!down || down.pointerId !== e.pointerId) return;
      pointerDownRef.current = null;
      flushPendingMove();
      const pt = toNorm(e.clientX, e.clientY, true, true);
      cachedRectRef.current = null;
      if (!pt) return;
      if (
        e.type === "pointerup" &&
        down.button === "left" &&
        !down.moved &&
        Math.hypot(e.clientX - down.clientX, e.clientY - down.clientY) <= 5
      ) {
        lastClick.current = {
          source: "pointer",
          clientX: down.clientX,
          clientY: down.clientY,
          at: performance.now(),
          clicks: down.clicks,
        };
      }
      sendRawInput({ kind: "pointer_up", ...pt, button: down.button, clicks: down.clicks });
    },
    [flushPendingMove, sendRawInput, toNorm],
  );

  const handleContextMenu = useCallback(
    (e: React.MouseEvent<HTMLDivElement>) => {
      e.preventDefault();
      // Browsers fire contextmenu either before or after the right-button release.
      const source = menuSource.current;
      menuSource.current = null;
      if (source === "pointer") return;
      lastClick.current = null;
      if (touchStateRef.current.mode === "single") touchStateRef.current.mode = "none";
      // Keyboard/assistive menus may have no pointer coordinates.
      const pt =
        source === "keyboard" || (!e.clientX && !e.clientY) ? { nx: 0.5, ny: 0.5 } : toNorm(e.clientX, e.clientY);
      if (pt) sendRawInput({ kind: "click", ...pt, button: "right", clicks: 1 });
    },
    [sendRawInput, toNorm],
  );

  const handleTouchStart = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      if (!connectedRef.current) return;
      menuSource.current = null;
      if (e.touches.length !== 1) lastClick.current = null;
      const canvas = canvasRef.current;
      cachedRectRef.current = canvas ? canvas.getBoundingClientRect() : null;
      if (e.touches.length === 2 || zoomRef.current > 1) measureViewport();
      if (e.touches.length === 2) {
        lastClick.current = null;
        const a = e.touches[0];
        const b = e.touches[1];
        if (!a || !b) return;
        touchStateRef.current = {
          mode: "pinch",
          lastX: (a.clientX + b.clientX) / 2,
          lastY: (a.clientY + b.clientY) / 2,
          startDist: Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY) || 1,
          startZoom: zoomRef.current,
          didTransform: false,
        };
      } else if (e.touches.length === 1) {
        const a = e.touches[0];
        if (!a) return;
        if (zoomRef.current <= 1) {
          flushPendingWheel();
          touchPacer.reset();
          inputQueue()?.prepareInput();
        }
        touchStateRef.current = {
          mode: "single",
          lastX: a.clientX,
          lastY: a.clientY,
          startDist: 0,
          startZoom: zoomRef.current,
          didTransform: false,
        };
      }
    },
    [flushPendingWheel, inputQueue, measureViewport, touchPacer],
  );

  const scrollTouch = useCallback(
    (x: number, y: number) => {
      const st = touchStateRef.current;
      // Round endpoints instead of individual deltas. Slow subpixel moves
      // and coalesced touch events then cover the same distance.
      const dx = Math.round(st.lastX * 1.4) - Math.round(x * 1.4);
      const dy = Math.round(st.lastY * 1.4) - Math.round(y * 1.4);
      st.lastX = x;
      st.lastY = y;
      if (!dx && !dy) return;
      const pt = toNorm(x, y, true);
      if (pt) queueWheelDelta(pt.nx, pt.ny, dx, dy, true);
    },
    [queueWheelDelta, toNorm],
  );

  const handleTouchMove = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      const st = touchStateRef.current;
      if (st.mode === "pinch" && e.touches.length === 2) {
        const a = e.touches[0];
        const b = e.touches[1];
        if (!a || !b) return;
        const dist = Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY);
        const nextZoom = Math.max(1, Math.min(MAX_VIEWER_ZOOM, st.startZoom * (dist / st.startDist)));
        const midX = (a.clientX + b.clientX) / 2;
        const midY = (a.clientY + b.clientY) / 2;
        const dx = midX - st.lastX;
        const dy = midY - st.lastY;
        const { scale, cx, cy } = bounds.current;
        moveViewport(dx / scale, dy / scale, nextZoom, (st.lastX - cx) / scale, (st.lastY - cy) / scale);
        st.lastX = midX;
        st.lastY = midY;
        st.didTransform = true;
        scheduleTransformPaint();
      } else if ((st.mode === "single" || st.mode === "scroll") && e.touches.length === 1) {
        const a = e.touches[0];
        if (!a) return;
        const dx = a.clientX - st.lastX;
        const dy = a.clientY - st.lastY;
        if (st.mode === "scroll" || Math.hypot(dx, dy) > 8) {
          lastClick.current = null;
          st.mode = "scroll";
          if (zoomRef.current > 1) {
            st.lastX = a.clientX;
            st.lastY = a.clientY;
            st.didTransform = true;
            moveViewport(dx / bounds.current.scale, dy / bounds.current.scale);
            scheduleTransformPaint();
          } else {
            scrollTouch(a.clientX, a.clientY);
          }
        }
      }
    },
    [moveViewport, scheduleTransformPaint, scrollTouch],
  );

  const handleTouchEnd = useCallback(
    (e: React.TouchEvent<HTMLDivElement>) => {
      const st = touchStateRef.current;
      if (e.type === "touchend" && !e.touches.length && e.changedTouches.length === 1) {
        const a = e.changedTouches[0];
        if (a && st.mode === "single" && Math.hypot(a.clientX - st.lastX, a.clientY - st.lastY) <= 8) {
          const pt = toNorm(a.clientX, a.clientY, true);
          if (pt) {
            flushPendingWheel();
            const { clientX, clientY } = a;
            const clicks = clickCount(lastClick.current, "touch", clientX, clientY);
            lastClick.current = { source: "touch", clientX, clientY, clicks, at: performance.now() };
            if (clicks === 1) sendRawInput({ kind: "click", ...pt, button: "left", clicks });
            else {
              // A BiDi click with clicks=2 would synthesize two more presses.
              sendRawInput({ kind: "pointer_down", ...pt, button: "left", clicks });
              sendRawInput({ kind: "pointer_up", ...pt, button: "left", clicks });
            }
          }
        } else if (a && (st.mode === "scroll" || st.mode === "single") && !st.didTransform && zoomRef.current <= 1) {
          // The release can carry the last movement before the next paint.
          scrollTouch(a.clientX, a.clientY);
          flushPendingWheel();
        }
      }
      if (e.type === "touchcancel" || e.touches.length === 0) {
        if (e.type === "touchcancel") lastClick.current = null;
        cachedRectRef.current = null;
        if (st.didTransform) {
          if (zoomRef.current <= 1.02) moveViewport(0, 0, 1);
          commitViewport();
        }
        touchStateRef.current.mode = "none";
        touchStateRef.current.didTransform = false;
      }
    },
    [commitViewport, flushPendingWheel, moveViewport, scrollTouch, sendRawInput, toNorm],
  );

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (!connectedRef.current || e.target !== e.currentTarget || e.nativeEvent.isComposing || e.keyCode === 229)
        return;
      // Let the local menu key produce a single contextmenu, without an extra key press.
      if (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey)) {
        menuSource.current = "keyboard";
        return;
      }
      const modifiers: ("meta" | "ctrl" | "alt" | "shift")[] = [];
      if (e.metaKey) modifiers.push("meta");
      if (e.ctrlKey) modifiers.push("ctrl");
      if (e.altKey) modifiers.push("alt");
      if (e.shiftKey) modifiers.push("shift");
      if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();

        sendRawInput({ kind: "text", text: e.key });
        return;
      }
      e.preventDefault();

      sendRawInput({
        kind: "key_press",
        key: e.key,
        modifiers,
      });
    },
    [sendRawInput],
  );

  const commitImeText = useCallback(() => {
    const clean = imeText;
    if (!clean || !connectedRef.current || document.hidden) return;

    sendRawInput({ kind: "text", text: clean });
    setImeText("");
  }, [imeText, sendRawInput]);

  if (isHibernated) {
    return (
      <div className="wbb-remote-empty">
        <EmptyState
          surface="section"
          scene="stage"
          title={t("browser.remote.hibernatedTitle")}
          body={t("browser.remote.hibernatedBody")}
          actions={
            <div className="wbb-remote-empty-acts">
              {onWakeSession ? (
                <button type="button" className="btn sm primary" onClick={onWakeSession}>
                  <Icon name="play" cls="xs" />
                  <span>{t("browser.remote.wake")}</span>
                </button>
              ) : null}
              {onOpenExternal ? (
                <button type="button" className="btn sm" onClick={onOpenExternal}>
                  <Icon name="externalLink" cls="xs" />
                  <span>{t("browser.openSystem")}</span>
                </button>
              ) : null}
            </div>
          }
        />
      </div>
    );
  }

  const failed = Boolean(streamError || streamClosed);
  const status = connected
    ? t("browser.remote.live")
    : failed
      ? t("host.disconnected")
      : hasFrame
        ? t("conn.reconnecting")
        : t("browser.remote.connecting");
  const backendBadge = t(session.backend === "headless_cdp" ? "browser.backend.headless" : "browser.backend.desktop");

  const streamLabel = `${status} · ${backendBadge}`;
  const showRetry = hasFrame && failed;
  const toggleLabel = `${t(toolsOpen ? "computer.hud.collapse" : "computer.hud.expand")} · ${streamLabel}`;
  const closeTools = () => {
    setToolsOpen(false);
    setPanning(false);
    toolsToggle.current?.focus({ preventScroll: true });
  };
  const handleToolsKey = (event: KeyboardEvent) => {
    const toggle = toolsToggle.current;
    if (event.key !== "Escape" || !toolsOpen || !toggle || getComputedStyle(toggle).display === "none") return;
    event.preventDefault();
    event.stopPropagation();
    closeTools();
  };

  // Only the compact layout needs a disclosure. Keep one set of controls and
  // leave Retry directly reachable even when the user had folded the toolbar.
  const tools = (
    <>
      {toolbarHost && !showRetry ? (
        <button
          ref={toolsToggle}
          type="button"
          className="wbb-stream-toggle"
          aria-label={toggleLabel}
          data-tip={toggleLabel}
          aria-expanded={toolsOpen}
          aria-controls={toolsId}
          onClick={() => (toolsOpen ? closeTools() : setToolsOpen(true))}
          onKeyDown={handleToolsKey}
        >
          <span className="wbb-stream-monitor">
            <Icon name="monitor" />
            <span className={`wbb-remote-dot is-${connected ? "accent" : "muted"}`} aria-hidden="true" />
          </span>
          {zoom > 1 && !toolsOpen ? <span className="num">{Math.round(zoom * 100)}%</span> : null}
          <Icon name="chev" cls="xs wbb-stream-chev" />
        </button>
      ) : null}
      <fieldset
        id={toolsId}
        className="wbb-remote-bar viewer-tools"
        aria-label={streamLabel}
        onFocus={showRetry ? undefined : () => setToolsOpen(true)}
        onKeyDown={handleToolsKey}
      >
        <span role="status" className={`wbb-remote-pill${connected ? " is-live" : ""}`} title={streamLabel}>
          <span className={`wbb-remote-dot is-${connected ? "accent" : "muted"}`} aria-hidden="true" />
          <span className="ell">{status}</span>
          {connected ? (
            <span className="wbb-remote-backend">
              <span className="wbb-remote-sep">·</span>
              {backendBadge}
            </span>
          ) : null}
          {connected && streamMode !== "still_jpeg" ? (
            <span className="wbb-remote-format">
              <span className="wbb-remote-sep">·</span>
              <span className="wbb-remote-codec" data-testid="browser-stream-codec">
                {streamMode === "webrtc" ? "WebRTC" : "H.264"}
              </span>
            </span>
          ) : null}
        </span>

        {showRetry ? (
          <button type="button" className="btn xs" onClick={triggerManualReconnect}>
            <Icon name="reload" cls="xs" />
            <span>{t("common.retry")}</span>
          </button>
        ) : null}
        {hasFrame && connected ? (
          <ViewerZoom
            zoom={zoom}
            onStep={stepZoom}
            panning={panning}
            onPanToggle={() => {
              measureViewport();
              setPanning((v) => !v);
            }}
          />
        ) : null}
        <div className="wbb-remote-bar-acts">
          <button
            type="button"
            disabled={!connected || voice.phase !== "idle"}
            className={`ibtn sm${imeOpen ? " is-on" : ""}`}
            aria-pressed={imeOpen}
            aria-label={t("browser.remote.keyboard")}
            data-tip={t("browser.remote.keyboard")}
            onClick={() => {
              setImeOpen((v) => !v);
              requestAnimationFrame(() => imeInputRef.current?.focus());
            }}
          >
            <Icon name="keyboard" />
          </button>
          <VoiceDictationButton voice={voice} disabled={!connected} />
        </div>
      </fieldset>
    </>
  );

  return (
    <div className="wbb-remote-stage-wrap">
      {toolbarHost ? createPortal(tools, toolbarHost) : tools}

      <div className="wbb-remote-view">
        <div
          ref={stageRef}
          className="wbb-remote-stage"
          data-gesture-lock="all"
          inert={panning || (hasFrame && !connected) || undefined}
          tabIndex={panning || !connected ? -1 : 0}
          role="application"
          aria-label={session.title || session.url || t("browser.remote.live")}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          onContextMenu={handleContextMenu}
          onTouchStart={handleTouchStart}
          onTouchMove={handleTouchMove}
          onTouchEnd={handleTouchEnd}
          onTouchCancel={handleTouchEnd}
          onKeyDown={handleKeyDown}
        >
          <canvas
            ref={canvasRef}
            aria-label={session.title || session.url || t("browser.remote.live")}
            className="wbb-remote-frame"
            data-ready={hasFrame ? "true" : "false"}
            data-stream-mode={streamMode}
            style={{
              display: hasFrame ? undefined : "none",
              transform:
                zoom === 1 && pan.x === 0 && pan.y === 0
                  ? undefined
                  : `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})`,
            }}
          />
          {hasFrame && connected && !hidden && !pageHidden && !streamError ? (
            <BrowserAgentCursor
              key={`${session.id}:${session.url}`}
              session={session}
              canvas={canvasRef}
              zoom={zoom}
              pan={pan}
            />
          ) : null}
          {!hasFrame ? (
            streamError || streamClosed ? (
              <div className="wbb-remote-loading" role="status">
                <Icon name="info" cls="sm" />
                <span>{streamError || t("error.network_error")}</span>
                <button type="button" className="btn xs" onClick={triggerManualReconnect}>
                  <Icon name="reload" cls="xs" />
                  <span>{t("common.retry")}</span>
                </button>
              </div>
            ) : (
              <div className="wbb-remote-loading">
                <span className="spin" />
                <span>{t("browser.remote.connecting")}</span>
              </div>
            )
          ) : null}
        </div>

        {connected && panning ? (
          <ViewerPanSurface
            onPan={(dx, dy, done) => {
              const { width, height } = bounds.current;
              moveViewport(dx * width, dy * height);
              if (done) commitViewport();
              else scheduleTransformPaint();
            }}
            onExit={() => setPanning(false)}
          />
        ) : null}
        {hasFrame && !connected ? (
          <div className="wbb-remote-frozen" role="status">
            {failed ? <Icon name="info" cls="sm" /> : <span className="spin" />}
            <div>
              <strong>{t("viewer.frozen")}</strong>
              {streamError ? <div className="wbb-remote-err">{streamError}</div> : null}
            </div>
          </div>
        ) : null}
      </div>
      {/* Floating Voice Status Bar */}
      {voice.phase !== "idle" ? (
        <div className="wbb-remote-voice-wrap" data-computer-swipe-lock="true">
          <VoiceDictationBar voice={voice} compact />
        </div>
      ) : null}

      {/* Floating IME / Mobile Keyboard Pill */}
      {imeOpen && connected ? (
        <form
          className="wbb-remote-ime"
          onSubmit={(e) => {
            e.preventDefault();
            if (imeText) {
              commitImeText();
            } else {
              sendRawInput({ kind: "key_press", key: "Enter", modifiers: [] });
            }
          }}
        >
          <input
            ref={imeInputRef}
            type="text"
            className="input wbb-remote-ime-input"
            placeholder={t("browser.remote.imePlaceholder")}
            value={imeText}
            onCompositionStart={() => {
              imeComposingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              imeComposingRef.current = false;
              const val = e.currentTarget.value;
              if (val) {
                sendRawInput({ kind: "text", text: val });
                setImeText("");
              }
            }}
            onChange={(e) => setImeText(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (imeComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "Backspace" && !imeText) {
                e.preventDefault();
                sendRawInput({ kind: "key_press", key: "Backspace", modifiers: [] });
              } else if (e.key === "Escape") {
                e.preventDefault();
                setImeOpen(false);
              }
            }}
          />
          <button type="submit" className="btn xs primary">
            <Icon name="arrowUp" cls="xs" />
            <span>{t("common.send")}</span>
          </button>
          <button type="button" className="ibtn sm" aria-label={t("common.close")} onClick={() => setImeOpen(false)}>
            <Icon name="x" cls="xs" />
          </button>
        </form>
      ) : null}
    </div>
  );
});
