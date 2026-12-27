import {
  type StudioClip,
  type StudioPictureWindow,
  type StudioTake,
  type StudioTimeline,
  studioFrameAt,
  type studioLoupeFrame,
} from "@ramulus/core";
import { type RefObject, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { paintLoupe, protectScreen, showScreen } from "./screen-paint.ts";

type Props = {
  video: RefObject<HTMLVideoElement | null>;
  timeline: StudioTimeline;
  pictureWindows: readonly StudioPictureWindow[] | undefined;
  clip: StudioClip;
  current: StudioClip | undefined;
  take: StudioTake;
  url: string | undefined;
  frame: number;
  outputStart: number;
  playing: boolean;
  loupe: ReturnType<typeof studioLoupeFrame> | undefined;
};

function heldPicture(windows: readonly StudioPictureWindow[] | undefined, pts: number, time: number) {
  return windows?.find((w) => time >= w.before && time < w.after && Math.abs(w.before - pts) < 0.001);
}

export function useScreenPaint({
  video,
  timeline,
  pictureWindows,
  clip,
  current,
  take,
  url,
  frame,
  outputStart,
  playing,
  loupe,
}: Props) {
  const lens = useRef<HTMLCanvasElement>(null);
  const screen = useRef<HTMLCanvasElement>(null);
  const scratch = useRef<HTMLCanvasElement | null>(null);
  const [failed, fail] = useState(false);
  // Never toggle the decoded element back on at a cover's out point. A late
  // frame, rapid seek or clip change could otherwise expose protected pixels.
  const protectedTrack = useMemo(
    () =>
      timeline.effects?.some((e) => e.kind === "cover" && e.enabled !== false) ||
      timeline.clips.some((c) => c.masks?.some((m) => m.kind === "cover")),
    [timeline],
  );
  const guarded = !!protectedTrack || !current;
  const hide = useCallback(() => {
    if (screen.current) screen.current.style.visibility = "hidden";
    if (lens.current) lens.current.style.visibility = "hidden";
  }, []);
  // Keep the last presentation even on an unprotected draft. Adding a cover while
  // paused must be able to repaint without seeking or trusting currentTime alone.
  const lastFrame = useRef<{ source: HTMLVideoElement; url: string; clock: number; ms: number }>(undefined);
  const paint = useCallback(
    (source: HTMLVideoElement) => {
      if (!guarded && !loupe) return;
      if (!url || source !== video.current || source.seeking || source.readyState < 2) return;
      const actual = source.currentTime * 1000;
      if (!Number.isFinite(actual) || (!playing && Math.abs(actual - frame) > 1)) return;
      try {
        if (!current || current.id !== clip.id) throw Error("studio_preview_unavailable");
        const masks = current.masks?.slice() ?? [];
        let image: HTMLVideoElement | HTMLCanvasElement = source;
        if (guarded) {
          if (!screen.current) return;
          // Combine the requested frame with the decoder's clock and reported
          // presentation timestamp. Never apply a previous clip's plan.
          let presented: number | undefined;
          if (typeof source.requestVideoFrameCallback === "function") {
            const shown = lastFrame.current;
            if (!shown || shown.url !== url || shown.source !== source || !Number.isFinite(shown.ms)) return;
            // seeked and loadeddata can precede presentation. Ignore an old
            // decoder callback even when currentTime already equals the target.
            // A VFR seek into the same picture may produce no new callback.
            // Accept its original PTS across a split only when the Host has
            // confirmed the complete hold and expanded protection over it.
            const held = heldPicture(pictureWindows, shown.ms, actual);
            if (!playing && !held && (Math.abs(shown.clock - actual) > 1 || Math.abs(shown.ms - actual) > 100)) return;
            presented = held ? actual : shown.ms;
          } else if (playing) {
            // Without a presentation clock the video element can lag by one frame.
            presented = Math.max(clip.startMs, actual - (1000 * clip.rate) / timeline.fps);
          }
          for (const ms of [actual, presented]) {
            if (ms === undefined || ms === frame) continue;
            if (ms < clip.startMs || ms >= clip.endMs) return;
            const decoded = studioFrameAt(timeline, outputStart + (ms - clip.startMs) / clip.rate);
            if (decoded?.clip.id !== clip.id) return;
            if (decoded.clip.masks) masks.push(...decoded.clip.masks);
          }
          scratch.current ??= document.createElement("canvas");
          image = protectScreen(source, scratch.current, masks);
          showScreen(image, screen.current);
        }
        if (loupe && lens.current) paintLoupe(image, lens.current, loupe, take, masks);
        if (screen.current) screen.current.style.visibility = "visible";
        if (lens.current) lens.current.style.visibility = "visible";
        fail(false);
      } catch {
        hide();
        fail(true);
      }
    },
    [clip, current, frame, guarded, hide, loupe, outputStart, playing, take, timeline, url, video, pictureWindows],
  );

  const painted = useRef<{ timeline: StudioTimeline; id: string; url: string | undefined }>(undefined);
  useLayoutEffect(() => {
    // Clear stale pixels synchronously, including an old lens when a new
    // protection range is saved, before waiting for any media events.
    const prev = painted.current;
    if (!playing || prev?.timeline !== timeline || prev.id !== clip.id || prev.url !== url) hide();
    painted.current = { timeline, id: clip.id, url };
    if (!guarded) scratch.current = null;
    const source = video.current;
    if (!source) return;
    if (!guarded || !playing || !source.requestVideoFrameCallback) {
      paint(source);
      return;
    }
    // A split inside one long VFR picture has no new presentation callback.
    // Repaint under the new clip's protection synchronously, only when the
    // Host verified that both clocks are still inside the displayed picture.
    const shown = lastFrame.current;
    if (shown?.source !== source || shown.url !== url || screen.current?.style.visibility !== "hidden") return;
    const held = heldPicture(pictureWindows, shown.ms, source.currentTime * 1000);
    if (held && frame >= held.before && frame < held.after) paint(source);
  }, [hide, guarded, timeline, clip.id, url, paint, playing, video, pictureWindows, frame]);

  const latest = useRef(paint);
  useLayoutEffect(() => {
    latest.current = paint;
  }, [paint]);
  useLayoutEffect(() => {
    const source = video.current;
    if (!url || !source?.requestVideoFrameCallback) return;
    let live = true;
    const update: VideoFrameRequestCallback = (_, meta) => {
      if (!live) return;
      lastFrame.current = { source, url, clock: source.currentTime * 1000, ms: meta.mediaTime * 1000 };
      latest.current(source);
      id = source.requestVideoFrameCallback(update);
    };
    let id = source.requestVideoFrameCallback(update);
    return () => {
      live = false;
      source.cancelVideoFrameCallback(id);
    };
  }, [video, url]);
  return {
    screen,
    lens,
    guarded,
    paint,
    failed,
    retry: () => {
      if (video.current) paint(video.current);
    },
  };
}
