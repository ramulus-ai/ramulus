import {
  type StudioClip,
  type StudioSpeech,
  type StudioTimeline,
  studioCameraSections,
  studioCaptionLook,
  studioCaptionPages,
  studioCaptionPosition,
} from "@ramulus/core";
import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { Playhead } from "./timeline.ts";

export function CaptionPreview({
  clip,
  timeline,
  clock,
  readFrame,
  aspect,
  hasCamera,
  speech,
  startMs,
}: {
  clip: StudioClip;
  timeline: StudioTimeline;
  clock: Playhead;
  readFrame: () => number;
  aspect: number;
  hasCamera: boolean;
  speech: readonly StudioSpeech[];
  startMs: number;
}) {
  const { fps, captionStyle: style } = timeline;
  const look = studioCaptionLook(style);
  const frames = Math.max(
    1,
    Math.round(((startMs + (clip.endMs - clip.startMs) / clip.rate) * fps) / 1000) - Math.round((startMs * fps) / 1000),
  );
  const pages = useMemo(() => studioCaptionPages(clip, speech, style, fps, frames), [clip, speech, style, fps, frames]);
  const sections = useMemo(() => studioCameraSections(clip, fps, startMs), [clip, fps, startMs]);
  const section = useSyncExternalStore(clock.subscribe, () => {
    const ms = readFrame();
    return sections.find((s) => s.startMs <= ms && ms < s.endMs) ?? clip;
  });
  const position = useMemo(() => {
    const frame = (ms: number) =>
      Math.round(((startMs + (ms - clip.startMs) / clip.rate) * fps) / 1000) - Math.round((startMs * fps) / 1000);
    const lines = pages
      .filter((p) => p.to > frame(section.startMs) && p.from < frame(section.endMs))
      .flatMap((p) => p.lines);
    return studioCaptionPosition(section, hasCamera, aspect, lines, style, undefined, timeline.effects);
  }, [clip, fps, startMs, section, hasCamera, aspect, pages, style, timeline.effects]);
  // Only the visible page or active word needs to re-render during playback.
  const run = useSyncExternalStore(clock.subscribe, () => {
    const n = Math.min(frames - 1, Math.floor(((readFrame() - clip.startMs) * fps) / (1000 * clip.rate)));
    const page = pages.find((p) => p.from <= n && n < p.to);
    return page?.runs.find((r) => r.from <= n && n < r.to);
  });
  const page = run && pages.find((p) => p.from <= run.from && run.from < p.to);
  const width = Math.min(84, 90 / aspect);
  const font = (width * look.font) / 1000;
  const label = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = label.current;
    const parent = el?.parentElement;
    if (!el || !parent || !page) return;
    // A line of wide glyphs may exceed the shared wrapping estimate.
    // Fit the same two lines as the painter instead of clipping the text.
    const fitLines = () => {
      el.style.fontSize = `${font}cqw`;
      const limit = (parent.clientWidth * width) / 100;
      const measured =
        Math.max(...Array.from(el.children, (line) => line.getBoundingClientRect().width)) +
        (parent.clientWidth * font * 1.04) / 100;
      if (limit > 0 && measured > limit) el.style.fontSize = `${(font * limit) / measured}cqw`;
    };
    fitLines();
    const observer = new ResizeObserver(fitLines);
    observer.observe(parent);
    return () => observer.disconnect();
  }, [page, font, width]);
  if (!page || !run) return null;
  const { mark } = run;
  return (
    <span
      ref={label}
      className="vse-caption"
      data-position={position}
      style={{
        fontSize: `${font}cqw`,
        maxWidth: `${width}%`,
        color: look.text,
        backgroundColor: `${look.background}de`,
      }}
    >
      {page.lines.map((line, i) => (
        <span key={i === 0 ? "first" : "second"}>
          {mark?.line === i ? (
            <>
              {line.slice(0, mark.offset)}
              <mark style={{ color: look.accent }}>{line.slice(mark.offset, mark.offset + mark.length)}</mark>
              {line.slice(mark.offset + mark.length)}
            </>
          ) : (
            line
          )}
        </span>
      ))}
    </span>
  );
}
