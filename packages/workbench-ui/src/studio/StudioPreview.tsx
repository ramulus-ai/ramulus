import {
  type StudioAudioBus,
  type StudioClip,
  type StudioCrop,
  type StudioPictureWindow,
  type StudioPointingHand,
  type StudioSpeech,
  type StudioTake,
  type StudioTimeline,
  studioBackdrop,
  studioCameraBounded,
  studioCameraChannels,
  studioCameraRange,
  studioCameraSquare,
  studioCropPixels,
  studioFrameAt,
  studioLoupeFrame,
  studioShadow,
  studioShortcutFrames,
  studioZoomAt,
} from "@ramulus/core";
import {
  type PointerEvent,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { isLocalMediaHost, isSaveDataEnabled } from "../workbench/rich/image-policy.ts";
import type { MixMonitor } from "./audio-mixer.ts";
import { CaptionPreview } from "./CaptionPreview.tsx";
import { CropSurface } from "./FramingTools.tsx";
import { MaskCanvas } from "./MaskCanvas.tsx";
import { PointerPreview, usePointerTrack, type useStudioEvents } from "./PointerPreview.tsx";
import { usePreviewAudio } from "./preview-audio.tsx";
import { MediaRetry, useStudioMedia } from "./studio-media.tsx";
import { defaultCamera, type Playhead, position } from "./timeline.ts";
import type { EffectEditor } from "./use-effect-editor.ts";
import { useScreenPaint } from "./use-screen-paint.ts";

type Point = { x: number; y: number };

function previewFrame(timeline: StudioTimeline, at: number) {
  try {
    return studioFrameAt(timeline, at);
  } catch {
    // Missing or inconsistent coverage must never expose the decoded video.
    return null;
  }
}
export function StudioPreview({
  workspace,
  monitor,
  solo,
  speech,
  events,
  pointingHand,
  take,
  clip,
  timeline,
  pictureWindows,
  effects,
  outputStart,
  maskEditing,
  onCrop,
  panEnd,
  trimTime,
  clock,
  playing,
  setPlaying,
  next,
  index,
  focus,
  changeFocus,
  moveCamera,
  toggle,
}: {
  workspace: string;
  monitor: MixMonitor;
  solo: StudioAudioBus | undefined;
  speech?: readonly StudioSpeech[];
  events: ReturnType<typeof useStudioEvents>;
  pointingHand: StudioPointingHand | undefined;
  take: StudioTake;
  clip: StudioClip;
  timeline: StudioTimeline;
  pictureWindows?: readonly StudioPictureWindow[] | undefined;
  effects: EffectEditor | undefined;
  outputStart: number;
  maskEditing: boolean;
  onCrop?: ((crop: StudioCrop) => void) | undefined;
  panEnd: boolean;
  trimTime: number | undefined;
  clock: Playhead;
  playing: boolean;
  setPlaying: (v: boolean) => void;
  next: () => void;
  index: number;
  focus: boolean;
  changeFocus: (p: Point) => void;
  moveCamera: (p: Point) => void;
  toggle: () => void;
}) {
  const t = useT();
  const pointer = usePointerTrack(clip.cursorHidden ? undefined : events?.events, take, clip, timeline, index);
  const screen = useStudioMedia(workspace, take.screen);
  const { host, ui } = useShell();
  const scrubbing = useSyncExternalStore(clock.subscribe, clock.scrubbing);
  const readAhead =
    scrubbing &&
    !playing &&
    isLocalMediaHost(host, workspace) &&
    !isSaveDataEnabled() &&
    ui?.getState().prefs.lowBandwidthMode !== "on";
  // Give the screen first access to the browser media queue. Once its ticket
  // arrives, keep the other tracks mounted through retries of this same file.
  const sourceFile = useMemo(() => ({ workspace, path: take.screen }), [workspace, take.screen]);
  const [openedFile, setOpenedFile] = useState<typeof sourceFile>();
  useEffect(() => {
    if (screen?.url) setOpenedFile(sourceFile);
  }, [screen?.url, sourceFile]);
  const camera = useStudioMedia(
    workspace,
    !clip.cameraCues?.length && clip.camera?.layout === "hidden" ? undefined : take.camera,
    "track",
  );
  const wallpaper = useStudioMedia(workspace, timeline.wallpaper);
  const video = useRef<HTMLVideoElement>(null);
  const {
    sync: syncAudio,
    ready: audioReady,
    tracks: audioTracks,
  } = usePreviewAudio({
    workspace,
    video,
    monitor,
    solo,
    take,
    clip,
    timeline,
    startMs: outputStart,
    clicks: pointer?.track?.clicks,
    index,
    playing,
    setPlaying,
  });
  const source = useRef<HTMLDivElement>(null);
  const tracks = useRef<HTMLDivElement>(null);
  // A failed ticket must not leave the transport in a phantom playing state.
  useEffect(() => {
    if (screen?.error && playing) setPlaying(false);
  }, [screen?.error, playing, setPlaying]);
  const filterId = useId();
  const [cameraSize, setCameraSize] = useState<{ width: number; height: number }>();
  // Edits use an exclusive out point. Show the last kept frame when the playhead sits on that edge.
  const readFrame = useCallback(
    () => Math.max(clip.startMs, Math.min(trimTime ?? clock.read(clip), clip.endMs - 1)),
    [clip, clock, trimTime],
  );
  // Static video and picture-in-picture are composited by the browser. Do
  // not repaint those trees for a timecode change. Scrubbing stays exact.
  const shortcuts = useMemo(() => studioShortcutFrames(take, clip, timeline.fps, timeline), [take, clip, timeline]);
  const animated =
    shortcuts.length > 0 || !!clip.cameraCues?.length || !!clip.zoom || !!pointer?.sample || !!timeline.effects?.length;
  const frame = useSyncExternalStore(clock.subscribe, () => (playing && !animated ? clip.startMs : readFrame()));
  const outputFrame = Math.floor(((frame - clip.startMs) * timeline.fps) / (1000 * clip.rate));
  const shortcut = shortcuts.find((s) => s.from <= outputFrame && outputFrame < s.to);
  const at = outputStart + (frame - clip.startMs) / clip.rate;
  const plan = useMemo(() => previewFrame(timeline, at), [timeline, at]);
  const current = timeline.schemaVersion === 2 ? plan?.clip : clip;
  const computed =
    plan?.zoom ??
    studioZoomAt(
      clip,
      (outputFrame * 1000) / timeline.fps,
      timeline.motion,
      timeline.clips[index - 1],
      timeline.clips[index + 1],
    );
  const cam: NonNullable<StudioClip["camera"]> = onCrop
    ? { ...defaultCamera, layout: "hidden" as const }
    : (current?.camera ?? defaultCamera);
  const color = studioCameraChannels(cam);
  const crop = studioCropPixels(take.width, take.height, onCrop ? undefined : clip.crop);
  const plain = current?.zoom?.style === "loupe" && (maskEditing || (!!effects && focus && !!effects.active));
  const zoom = onCrop || plain ? { ...computed, scale: 1, progress: 0 } : computed;
  const full = cam.layout === "fullscreen";
  const aspect =
    timeline.aspect === "source"
      ? take.width / take.height
      : timeline.aspect === "16:9"
        ? 16 / 9
        : timeline.aspect === "9:16"
          ? 9 / 16
          : 1;
  const portrait = aspect < 1;
  const offset = take.cameraOffsetMs ?? 0;
  const [measured, setMeasured] = useState<{ path: string; durationMs: number }>();
  const cameraRange = studioCameraRange(clip, take);
  const cameraEnd = measured && measured.path === take.camera ? measured.durationMs + offset : Infinity;
  const cameraVisible = useSyncExternalStore(clock.subscribe, () => {
    const ms = readFrame();
    return !!cameraRange && ms >= cameraRange.startMs && ms < Math.min(cameraRange.endMs, cameraEnd);
  });
  const split = cam.layout === "split" && !!take.camera && (!studioCameraBounded(take) || cameraVisible);
  const maxW = split && !portrait ? 0.66 : 1,
    maxH = split && portrait ? 0.66 : 1;
  const inset = 1 - (timeline.padding ?? 0.05) * 2;
  const faceAspect = full ? aspect : split ? aspect * (portrait ? 1 / 0.34 : 0.34) : 1;
  const cameraAspect = cameraSize ? cameraSize.width / cameraSize.height : 1;
  const square =
    cam.layout === "cutout" && cameraSize && studioCameraSquare(cameraSize.width, cameraSize.height, cam.crop);
  const faceCrop =
    square && cameraSize
      ? {
          x: square.x / cameraSize.width,
          y: square.y / cameraSize.height,
          width: square.size / cameraSize.width,
          height: square.size / cameraSize.height,
        }
      : cam.crop;
  const faceScale = faceCrop ? Math.max(1 / faceCrop.width, cameraAspect / (faceAspect * faceCrop.height)) : 1;
  const faceHeight = (faceScale * faceAspect) / cameraAspect;
  const contentAspect = crop.w / crop.h;
  const sw = Math.min(maxW, (maxH * contentAspect) / aspect) * inset;
  const sh = (sw * aspect) / contentAspect;
  const outputWidth = timeline.aspect === "source" ? take.width : timeline.aspect === "16:9" ? 1920 : 1080;
  const w = Math.min(cam.size, 0.92 * Math.min(1, 1 / aspect)) * (1 - (1 - (cam.zoomFactor ?? 0.67)) * zoom.progress);
  const h = w * aspect;
  const margin = 0.025 * Math.min(1, 1 / aspect);
  const dragging = useRef<{ x: number; y: number; pointer: number; start: Point } | null>(null);
  const [drag, setDrag] = useState<Point>();
  const movable =
    !clip.cameraCues?.some((c) => c.fromMs <= frame && frame < c.toMs) &&
    !split &&
    !full &&
    !clip.locked &&
    !maskEditing &&
    !(effects && focus);
  const xy = drag ?? cam;
  const onDrag = (e: PointerEvent<HTMLVideoElement>) => {
    if (dragging.current?.pointer !== e.pointerId || !tracks.current) return;
    const { start } = dragging.current;
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) < 3) return;
    const rect = tracks.current.getBoundingClientRect();
    const p = position(e.clientX - dragging.current.x, e.clientY - dragging.current.y, rect);
    const snap = (v: number, pixels: number) => {
      const nearest = Math.round(v * 2) / 2;
      return Math.min(1, Math.max(0, Math.abs(v - nearest) * pixels <= 6 ? nearest : v));
    };
    const dx = Math.max(0.01, 1 - w - 2 * margin);
    const dy = Math.max(0.01, 1 - h - 2 * margin * aspect);
    return {
      x: snap((p.x - margin) / dx, dx * rect.width),
      y: snap((p.y - margin * aspect) / dy, dy * rect.height),
    };
  };
  const lensZoom = current?.zoom;
  const relativeLens =
    lensZoom?.style === "loupe" && lensZoom.scale > 1 && zoom.progress > 0 && !plain
      ? studioLoupeFrame(crop.w, crop.h, zoom, lensZoom.scale)
      : undefined;
  const loupe = relativeLens && {
    ...relativeLens,
    crop: { ...relativeLens.crop, x: relativeLens.crop.x + crop.x, y: relativeLens.crop.y + crop.y },
  };
  const {
    screen: protectedCanvas,
    lens,
    guarded,
    paint,
    failed: paintFailed,
    retry,
  } = useScreenPaint({
    video,
    pictureWindows,
    timeline,
    clip,
    current,
    take,
    url: screen?.url,
    frame,
    outputStart,
    playing,
    loupe,
  });
  const face = useRef<HTMLVideoElement>(null);
  const buffering = useRef(false);
  const auxiliary = useRef(camera);
  auxiliary.current = camera;
  const sync = useCallback(
    (source: HTMLVideoElement) => {
      const seconds = source.currentTime;
      const hold = source.paused || source.seeking || buffering.current;
      syncAudio(source, hold);
      const el = face.current;
      if (!el) return;
      const at = seconds - offset / 1000;
      if (at < 0 || at >= el.duration) {
        el.pause();
        return;
      }
      const runningCamera = !hold && !el.paused;
      // A seek can take longer than the sync interval on a busy decoder.
      // Let it finish and gently correct small drift on the silent video.
      if (runningCamera && el.seeking) return;
      const drift = at - el.currentTime;
      let rate = source.playbackRate;
      if (runningCamera) {
        // Use real elapsed seconds for slow motion, with the same upper
        // bound on source drift at normal and accelerated rates.
        const error = Math.abs(drift) / Math.min(1, rate);
        if (error > 0.16) el.currentTime = at;
        else if (error > 0.04) rate = Math.min(16, Math.max(0.25, rate * (drift > 0 ? 1.05 : 0.95)));
      } else if (Math.abs(drift) > (hold ? 0.0005 : 0.08)) el.currentTime = at;
      if (el.playbackRate !== rate) el.playbackRate = rate;
      if (hold) {
        el.pause();
        return;
      }
      if (el.paused) {
        const track = auxiliary.current;
        void el.play().catch((e) => {
          if (e?.name !== "AbortError") track?.fail?.();
        });
      }
    },
    [offset, syncAudio],
  );
  const nextRef = useRef(next);
  nextRef.current = next;
  useEffect(() => {
    const el = video.current;
    if (!el || !screen?.url) return;
    if (!playing) {
      el.pause();
      if (Math.abs(el.currentTime * 1000 - frame) > 0.5) el.currentTime = frame / 1000;
      sync(el);
    }
  }, [frame, playing, screen?.url, sync]);
  const syncAuxiliary = () => {
    if (video.current && screen?.url) sync(video.current);
  };
  const continuation = useRef<StudioClip | undefined>(undefined);
  const extraAudio = !!(timeline.mix?.voiceovers?.length || timeline.mix?.background);
  useEffect(() => {
    const el = video.current;
    if (!el || !screen?.url || !playing) return;
    if (!audioReady) {
      // A new track can first appear at a contiguous split. Keep both
      // decoders at the seam until the ticket and audio data are ready.
      if (continuation.current) {
        continuation.current = undefined;
        el.pause();
        sync(el);
      }
      return;
    }
    let live = true;
    buffering.current = false;
    el.playbackRate = clip.rate;
    el.preservesPitch = true;
    const uninterrupted = continuation.current === clip;
    continuation.current = undefined;
    const start = readFrame() / 1000;
    if (!uninterrupted && Math.abs(el.currentTime - start) > 0.001) el.currentTime = start;
    let raf = 0,
      lastSync = 0,
      lastFrame = -1,
      beforeCamera = el.currentTime * 1000 < offset;
    const advance = () => {
      if (!live) return;
      live = false;
      // A split alone must not restart the decoder or cause a gap in the narration.
      const following = timeline.clips[index + 1];
      if (!el.ended && following?.take === clip.take && following.startMs === clip.endMs)
        continuation.current = following;
      else {
        el.pause();
        sync(el);
      }
      nextRef.current();
    };
    const tick = (now: number) => {
      if (!live || !playing) return;
      const ms = el.currentTime * 1000;
      if (ms >= clip.endMs || el.ended) {
        advance();
        return;
      }
      // Check seams even when a static screen supplies no new decoded frame.
      // Quantize effects on the output clock so a 120 Hz panel doesn't build
      // the same edit multiple times, even with retimed footage.
      const outputFrame = Math.floor(((ms - clip.startMs) * timeline.fps) / (1000 * clip.rate));
      if (!el.seeking && outputFrame >= 0 && outputFrame !== lastFrame) {
        lastFrame = outputFrame;
        clock.seek(ms);
      }
      if (now - lastSync >= 80 || (beforeCamera && ms >= offset)) {
        beforeCamera = ms < offset;
        sync(el);
        lastSync = now;
      } else if (extraAudio) syncAudio(el, el.paused || el.seeking || buffering.current);
      raf = requestAnimationFrame(tick);
    };
    el.addEventListener("ended", advance);
    if (uninterrupted && !el.paused) {
      sync(el);
      raf = requestAnimationFrame(tick);
    } else {
      void el
        .play()
        .then(() => {
          if (live) raf = requestAnimationFrame(tick);
        })
        .catch((err) => {
          if (live && err?.name !== "AbortError") {
            // A denied playback gesture leaves the existing ticket and decoded frame usable.
            if (err?.name !== "NotAllowedError") screen.fail?.();
            setPlaying(false);
          }
        });
    }
    return () => {
      live = false;
      el.removeEventListener("ended", advance);
      if (raf) cancelAnimationFrame(raf);
      if (!continuation.current) {
        el.pause();
        sync(el);
      }
    };
  }, [
    clip,
    screen?.url,
    screen?.fail,
    playing,
    setPlaying,
    sync,
    syncAudio,
    audioReady,
    clock,
    readFrame,
    timeline.clips,
    timeline.fps,
    extraAudio,
    index,
    offset,
  ]);
  const pointerProps =
    current && pointer?.track && pointer.sample && screen?.url
      ? {
          track: pointer.track,
          pointingHand,
          sample: pointer.sample,
          take,
          clip,
          timeline,
          time: frame,
          screenWidth: outputWidth * sw,
          zoom: loupe ? 1 : zoom.scale,
        }
      : undefined;
  const failed = [screen, camera, wallpaper, clip.cursorHidden ? undefined : events].find((media) => media?.error);
  const selected = effects?.active?.effect;
  const target = effects
    ? selected?.kind === "zoom" &&
      !selected.locked &&
      !effects.index.locked(selected) &&
      effects.active &&
      at >= effects.active.startMs &&
      at < effects.active.endMs
      ? selected
      : undefined
    : clip.zoom;
  const f = focus && target && !playing && !clip.locked;
  const targetAt = (k: "x" | "y") => {
    if (!target || !effects) return zoom[k];
    const original = panEnd ? (target[k === "x" ? "toX" : "toY"] ?? target[k]) : target[k];
    const value = k === "x" ? (original * take.width - crop.x) / crop.w : (original * take.height - crop.y) / crop.h;
    return loupe ? value : zoom[k] + (value - zoom[k]) * zoom.scale;
  };
  const placing = !!effects && (maskEditing || f);
  return (
    <div className="vse-viewport" data-unavailable={!screen?.url}>
      <div
        ref={tracks}
        onPointerDownCapture={(e) => {
          if (!placing || (e.target as Element).closest(".vse-cutout")) return;
          effects?.notify(t("studio.effect.target"));
          e.stopPropagation();
        }}
        className="vse-output"
        style={{ aspectRatio: aspect, width: `min(100cqw, ${100 * aspect}cqh)`, background: studioBackdrop(timeline) }}
      >
        {wallpaper?.url ? (
          <img
            alt=""
            src={wallpaper.url}
            onError={wallpaper.fail}
            className="vse-wallpaper"
            data-blurred={!!timeline.wallpaperBlur}
            style={{ filter: `blur(${((timeline.wallpaperBlur ?? 0) * 100) / outputWidth}cqw)` }}
          />
        ) : null}
        <div
          className="vse-cutout"
          style={{
            left: `${(maxW - sw) * 50}%`,
            top: `${(maxH - sh) * 50}%`,
            width: `${sw * 100}%`,
            height: `${sh * 100}%`,
            borderRadius: `${((timeline.radius ?? 22) * 100) / outputWidth}cqw`,
            boxShadow: studioShadow(timeline),
          }}
        >
          <div
            ref={source}
            className="vse-source"
            style={{
              transform: loupe ? "none" : `scale(${zoom.scale})`,
              left: `${(-100 * crop.x) / crop.w}%`,
              top: `${(-100 * crop.y) / crop.h}%`,
              width: `${(100 * take.width) / crop.w}%`,
              height: `${(100 * take.height) / crop.h}%`,
              transformOrigin:
                (100 * (crop.x + crop.w * zoom.x)) / take.width +
                "% " +
                (100 * (crop.y + crop.h * zoom.y)) / take.height +
                "%",
            }}
          >
            <video
              key={take.screen}
              ref={video}
              style={guarded ? { visibility: "hidden" } : undefined}
              disablePictureInPicture={guarded}
              disableRemotePlayback={guarded}
              crossOrigin="anonymous"
              preload={readAhead ? "auto" : undefined}
              src={screen?.url}
              playsInline
              muted
              onPlaying={(e) => {
                buffering.current = false;
                sync(e.currentTarget);
              }}
              onWaiting={(e) => {
                buffering.current = true;
                sync(e.currentTarget);
              }}
              onSeeking={(e) => sync(e.currentTarget)}
              onPause={(e) => sync(e.currentTarget)}
              onLoadedData={(e) => paint(e.currentTarget)}
              onSeeked={(e) => paint(e.currentTarget)}
              onError={(event) => {
                buffering.current = true;
                sync(event.currentTarget);
                screen?.fail?.();
                setPlaying(false);
              }}
            >
              <track kind="captions" />
            </video>
            {guarded ? <canvas className="vse-protected" ref={protectedCanvas} /> : null}
            {pointerProps ? <PointerPreview {...pointerProps} /> : null}
            {current?.masks?.map((mask, i) => (
              <span
                key={i.toString() + mask.kind}
                className={`vse-mask ${mask.kind}`}
                style={{
                  left: `${mask.x * 100}%`,
                  top: `${mask.y * 100}%`,
                  width: `${mask.width * 100}%`,
                  height: `${mask.height * 100}%`,
                }}
              />
            ))}
          </div>
          {loupe ? (
            <div
              className="vse-lens"
              style={{
                left: `${loupe.x * 100}%`,
                top: `${loupe.y * 100}%`,
                width: `${loupe.width * 100}%`,
                transform: `translate(-50%,-50%) scale(${0.6 + 0.4 * zoom.progress})`,
              }}
            >
              <canvas ref={lens} width={420} height={420} />
              {pointerProps ? (
                <PointerPreview {...pointerProps} lens={{ ...loupe.crop, masks: current?.masks }} />
              ) : null}
            </div>
          ) : null}
          {onCrop ? (
            <CropSurface onCommit={onCrop} />
          ) : maskEditing && effects ? (
            <MaskCanvas
              editor={effects}
              ms={at}
              zoom={zoom}
              crop={{
                x: crop.x / take.width,
                y: crop.y / take.height,
                width: crop.w / take.width,
                height: crop.h / take.height,
              }}
              source={source}
            />
          ) : (
            <button
              type="button"
              className="vse-hit"
              data-focus={!!f}
              aria-label={f ? t("studio.edit.focus") : t(playing ? "studio.pause" : "studio.play")}
              onClick={(e) => {
                if (f && e.detail) {
                  const bounds =
                    effects && source.current
                      ? source.current.getBoundingClientRect()
                      : e.currentTarget.getBoundingClientRect();
                  const p = position(e.clientX, e.clientY, bounds);
                  changeFocus(p);
                } else toggle();
              }}
            >
              {f ? (
                <span
                  className="vse-target"
                  style={{ left: `${targetAt("x") * 100}%`, top: `${targetAt("y") * 100}%` }}
                >
                  <Icon name="target" />
                </span>
              ) : null}
            </button>
          )}
        </div>
        {camera?.url && cam.layout !== "hidden" ? (
          <div
            className="vse-camera"
            data-movable={movable}
            data-dragging={!!drag}
            style={{
              pointerEvents: placing ? "auto" : undefined,
              visibility: cameraVisible ? "visible" : "hidden",
              left: full ? 0 : split ? (portrait ? 0 : "66%") : `${100 * (margin + xy.x * (1 - w - 2 * margin))}%`,
              top: full
                ? 0
                : split
                  ? portrait
                    ? "66%"
                    : 0
                  : `${100 * (margin * aspect + xy.y * (1 - h - 2 * margin * aspect))}%`,
              width: full ? "100%" : split ? (portrait ? "100%" : "34%") : `${w * 100}%`,
              height: full ? "100%" : split ? (portrait ? "34%" : "100%") : `${h * 100}%`,
              borderRadius: full || split ? 0 : cam.round ? "var(--radius-round)" : "var(--radius-control)",
              transform: cam.mirror ? "scaleX(-1)" : undefined,
              overflow: "hidden",
            }}
          >
            <svg width="0" height="0" aria-hidden="true" style={{ position: "absolute" }}>
              <filter id={filterId} colorInterpolationFilters="sRGB">
                <feComponentTransfer>
                  <feFuncR type="linear" slope={color.red} />
                  <feFuncG type="linear" slope={color.green} />
                  <feFuncB type="linear" slope={color.blue} />
                </feComponentTransfer>
              </filter>
            </svg>
            <video
              ref={face}
              data-camera=""
              muted
              playsInline
              src={camera.url}
              onError={camera.fail}
              style={{
                position: "absolute",
                width: `${faceScale * 100}%`,
                height: faceCrop ? `${faceHeight * 100}%` : "100%",
                left: faceCrop ? `${(0.5 - (faceCrop.x + faceCrop.width / 2) * faceScale) * 100}%` : 0,
                top: faceCrop ? `${(0.5 - (faceCrop.y + faceCrop.height / 2) * faceHeight) * 100}%` : 0,
                objectFit: faceCrop ? "fill" : "cover",
                filter: cam.brightness || cam.warmth ? `url(#${filterId})` : undefined,
              }}
              onLoadedMetadata={(e) => {
                const { videoWidth: width, videoHeight: height } = e.currentTarget;
                if (width >= 2 && height >= 2) setCameraSize({ width, height });
                e.currentTarget.currentTime = Math.max(0, (readFrame() - offset) / 1000);
                if (take.camera) setMeasured({ path: take.camera, durationMs: e.currentTarget.duration * 1000 });
                syncAuxiliary();
              }}
              onPointerDown={(e) => {
                if (!movable || !e.isPrimary || e.button !== 0) return;
                setPlaying(false);
                const r = (e.currentTarget.parentElement ?? e.currentTarget).getBoundingClientRect();
                dragging.current = {
                  x: e.clientX - r.left,
                  y: e.clientY - r.top,
                  pointer: e.pointerId,
                  start: { x: e.clientX, y: e.clientY },
                };
                e.currentTarget.setPointerCapture(e.pointerId);
              }}
              onPointerMove={(e) => {
                if (dragging.current?.pointer === e.pointerId) setDrag(onDrag(e));
              }}
              onPointerUp={(e) => {
                if (dragging.current?.pointer !== e.pointerId) return;
                const p = onDrag(e);
                if (p && (p.x !== cam.x || p.y !== cam.y)) moveCamera(p);
                setDrag(undefined);
                dragging.current = null;
              }}
              onLostPointerCapture={() => {
                setDrag(undefined);
                dragging.current = null;
              }}
            >
              <track kind="captions" />
            </video>
          </div>
        ) : null}
        {drag?.x === 0.5 ? <i className="vse-center-x" aria-hidden="true" /> : null}
        {drag?.y === 0.5 ? <i className="vse-center-y" aria-hidden="true" /> : null}
        {shortcut ? <kbd className="vse-caption vse-shortcut">{shortcut.label}</kbd> : null}
        {timeline.subtitles !== false && clip.caption ? (
          <CaptionPreview
            timeline={timeline}
            clip={clip}
            speech={speech ?? []}
            startMs={outputStart}
            aspect={aspect}
            hasCamera={!!take.camera}
            clock={clock}
            readFrame={readFrame}
          />
        ) : null}
      </div>
      {screen?.url || openedFile === sourceFile ? audioTracks : null}
      {plain ? <small className="vse-plain">{t("studio.effect.plain")}</small> : null}
      {paintFailed ? (
        <div className="vse-media-error" role="alert">
          {t("studio.effect.protectError")}
          <button type="button" className="btn sm" onClick={retry}>
            {t("common.retry")}
          </button>
        </div>
      ) : failed ? (
        <MediaRetry
          media={failed}
          label={t(
            failed === screen
              ? "studio.screen"
              : failed === camera
                ? "studio.camera"
                : failed === events
                  ? "studio.edit.pointer"
                  : "studio.background",
          )}
        />
      ) : !screen ? (
        <small className="vse-loading">
          <SurfacePending variant="inline" />
        </small>
      ) : null}
    </div>
  );
}
