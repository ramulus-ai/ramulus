import { type StudioClip, type StudioTimeline, studioTimelineV2 } from "@ramulus/core";
import { useCallback, useEffect, useState } from "react";
import { createPlayhead, locate, type Playhead, segments } from "./timeline.ts";

export type TranscriptAudition = {
  id: string;
  clipId: string;
  timeline: StudioTimeline;
  startMs: number;
  endMs: number;
};

type Session = {
  base: StudioTimeline;
  selected: StudioClip;
  request: TranscriptAudition;
  source?: { timeline: StudioTimeline; origins: ReadonlyMap<string, string> };
  spans: ReturnType<typeof segments>["spans"];
  index: number;
  clock: Playhead;
};

// Borrow the actual preview player but never its editing clock or selection.
// A before/after audition can cross cuts within the take and ends with a
// little context. Pausing, navigating or replacing the draft restores it.
export function useTranscriptAudition(timeline: StudioTimeline, clip: StudioClip | undefined, enabled: boolean) {
  const [session, setSession] = useState<Session>();
  const active = enabled && session?.base === timeline && session.selected === clip ? session : undefined;
  const span = active?.spans[active.index];
  useEffect(() => {
    if (!active || !span) {
      setSession(undefined);
      return;
    }
    return active.clock.subscribe(() => {
      const time = span.start + (active.clock.read(span.clip) - span.clip.startMs) / span.clip.rate;
      if (time >= active.request.endMs + 900) setSession(undefined);
    });
  }, [active, span]);

  const stop = useCallback(() => setSession(undefined), []);
  const setPlaying = useCallback(
    (playing: boolean) => {
      if (!playing) stop();
    },
    [stop],
  );

  const audition = (request?: TranscriptAudition) => {
    if (!request || !clip) return setSession(undefined);
    const { spans } = segments(request.timeline.clips);
    // Keep the context on this occurrence of the take. A short take may
    // otherwise start its preview inside an earlier unrelated shot.
    const hit = locate(spans, request.startMs);
    if (!hit) return;
    let index = hit.index;
    if (spans[index]?.clip.take !== clip.take) index--;
    if (spans[index]?.clip.take !== clip.take) return;
    while (spans[index - 1]?.clip.take === clip.take && (spans[index]?.start ?? 0) > request.startMs - 900) index--;
    const at = locate(spans, Math.max(spans[index]?.start ?? 0, request.startMs - 900));
    if (!at || spans[at.index]?.clip.take !== clip.take) return;
    const clock = createPlayhead();
    clock.seek(at.ms);
    const session: Session = { base: timeline, selected: clip, request, spans, index: at.index, clock };
    if (request.timeline !== timeline) {
      // One suggestion can split only its own clip. Preserve that identity
      // even when another occurrence of the same source precedes the edit.
      const known = new Set(timeline.clips.map((c) => c.id));
      const origins = new Map<string, string>();
      for (const c of request.timeline.clips) if (!known.has(c.id)) origins.set(c.id, request.clipId);
      session.source = { timeline: studioTimelineV2(timeline), origins };
    }
    setSession(session);
  };
  const player =
    active && span
      ? {
          clip: span.clip,
          index: active.index,
          outputStart: span.start,
          trimTime: undefined,
          clock: active.clock,
          playing: true,
          setPlaying,
          focus: false,
          toggle: stop,
          next: () => {
            const next = active.spans[active.index + 1];
            if (!next || next.clip.take !== active.selected.take || next.start >= active.request.endMs + 900)
              return stop();
            active.clock.seek(next.clip.startMs);
            setSession({ ...active, index: active.index + 1 });
          },
        }
      : undefined;
  const read =
    active && span ? () => span.start + (active.clock.read(span.clip) - span.clip.startMs) / span.clip.rate : undefined;
  // The editor must resolve picture protection for the audition's cuts.
  // Never let player overrides replace the resulting playback timeline.
  return {
    audition,
    stop,
    active: active?.request.id,
    timeline: active?.request.timeline,
    source: active?.source,
    player,
    read,
    total: active?.spans.at(-1)?.end,
  };
}
