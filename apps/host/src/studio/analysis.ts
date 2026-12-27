// No edits based solely on silence: a silent screen may contain the only demonstration.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  type StudioClip,
  type StudioPointerSample,
  type StudioResult,
  type StudioSpeech,
  type StudioTake,
  type StudioTimeline,
  type StudioZoomEffect,
  studioTimelineEdit,
  studioTimelineV2,
  studioZoomSuggestions,
} from "@ramulus/core";
import { type LocalVoiceManager, wrapPcm16kMonoWav } from "../voice/stt-manager.ts";
import { VoiceActivityDetector } from "../voice/vad.ts";
import { fileInput } from "./media.ts";
import { studioTokenTiming } from "./subtitles.ts";

const run = promisify(execFile);
const byteMs = 32;
export function speechRanges(pcm: Buffer) {
  const detector = new VoiceActivityDetector();
  const ranges: { start: number; end: number }[] = [];
  let start = -1;
  for (const frame of detector.processAudio(pcm, 0)) {
    if (frame.transition === "speech_start") start = Math.max(0, frame.tsMs - frame.speechDurationMs - 120);
    if (start >= 0 && frame.transition === "speech_end") {
      ranges.push({ start, end: Math.min(frame.tsMs, frame.tsMs - frame.silenceDurationMs + 160) });
      start = -1;
    }
  }
  const end = Math.floor(pcm.byteLength / byteMs);
  if (start >= 0 && start < end) ranges.push({ start, end });
  return ranges;
}

export async function transcribeTake(
  take: StudioTake,
  voice: Pick<LocalVoiceManager, "transcribeAudio">,
  signal: AbortSignal,
) {
  const out: StudioSpeech[] = [];
  if (!take.hasAudio && !take.mic) return out;
  for (let base = 0; base < take.durationMs; base += 45000) {
    signal.throwIfAborted();
    const { stdout } = await run(
      "ffmpeg",
      [
        "-nostdin",
        "-v",
        "error",
        "-ss",
        String(base / 1000),
        ...fileInput,
        "-i",
        take.mic ?? take.screen,
        "-t",
        "45",
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-f",
        "s16le",
        "pipe:1",
      ],
      { encoding: "buffer", signal, timeout: 60000, maxBuffer: 2 * 1024 * 1024 },
    );
    for (const range of speechRanges(stdout)) {
      for (let a = range.start; a < range.end; a += 15000) {
        const b = Math.min(a + 15000, range.end, take.durationMs - base);
        if (b - a < 100) continue;
        signal.throwIfAborted();
        let timing: [unknown, unknown, unknown] | undefined;
        const r = await voice.transcribeAudio({
          onTokenTiming: (...tokens) => {
            timing = tokens;
          },
          bytes: wrapPcm16kMonoWav(stdout.subarray(a * byteMs, b * byteMs)),
          mime: "audio/wav",
          fileName: "studio.wav",
          signal,
        });
        if (r.text.trim()) {
          const cue: StudioSpeech = {
            take: take.id,
            startMs: base + a,
            endMs: base + b,
            text: r.text.trim().slice(0, 1200),
          };
          const words = timing && studioTokenTiming(cue, ...timing);
          if (words) cue.words = words;
          out.push(cue);
        }
      }
    }
  }
  return out;
}

export function roughCut(takes: StudioTake[], speech: StudioSpeech[]): StudioClip[] {
  const clips: StudioClip[] = [];
  for (const take of takes) {
    let start = 0;
    function add(endMs: number, caption?: string) {
      if (endMs <= start) return;
      const clip: StudioClip = { id: `clip-${clips.length}`, take: take.id, startMs: start, endMs, rate: 1 };
      if (caption) clip.caption = caption;
      if (take.camera)
        clip.camera = { layout: take.cameraCutout ? "cutout" : "overlay", size: 0.21, x: 1, y: 1, zoomFactor: 0.67 };
      clips.push(clip);
      start = endMs;
    }
    for (const sentence of speech.filter((s) => s.take === take.id)) {
      add(sentence.startMs);
      add(sentence.endMs, sentence.text);
    }
    add(take.durationMs);
  }
  return clips;
}

// Split only an intact source on its first transcription. Keep clip instances,
// layout, rate, user text and effect identities attached to their source frames.
export function roughCutTimeline(timeline: StudioTimeline, takes: StudioTake[], speech: StudioSpeech[]) {
  if (!speech.length || timeline.dismissedZooms?.length) return timeline;
  const ids = new Set(timeline.clips.map((c) => c.id));
  const locked = new Set(timeline.effects?.filter((e) => e.locked).flatMap((e) => e.parts.map((p) => p.clipId)));
  const origins = new Map<string, string>();
  let serial = 0;
  const clips = timeline.clips.flatMap((c) => {
    const take = takes.find((t) => t.id === c.take);
    if (
      !take ||
      c.locked ||
      locked.has(c.id) ||
      c.zoom ||
      c.startMs !== 0 ||
      c.endMs !== take.durationMs ||
      c.rate !== 1 ||
      c.caption !== undefined ||
      c.reason ||
      c.muted ||
      timeline.clips.some((other) => other !== c && other.take === c.take)
    )
      return [c];
    const lines = speech.filter((s) => s.take === c.take);
    if (
      !lines.length ||
      lines.some((s, i) => s.startMs < (lines[i - 1]?.endMs ?? 0) || s.startMs >= s.endMs || s.endMs > take.durationMs)
    )
      return [c];
    return roughCut([take], lines).map(({ startMs, endMs, caption }, i) => {
      let id = c.id;
      if (i) {
        do {
          id = `speech_${++serial}`;
        } while (ids.has(id));
        ids.add(id);
        origins.set(id, c.id);
      }
      return { ...c, id, startMs, endMs, ...(caption ? { caption } : {}) };
    });
  });
  if (clips.length > 2000 || (clips.every((c, i) => c === timeline.clips[i]) && clips.length === timeline.clips.length))
    return timeline;
  return studioTimelineEdit(timeline, clips, origins);
}

type Tracks = ReadonlyMap<string, StudioPointerSample[]>;
type Skipped = NonNullable<StudioResult["suggestions"]>["skipped"];

// Preview and automatic application use exactly the same decisions. Only
// return eligible effects to the caller, never discarded event coordinates.
export function suggestStudioZooms(timeline: StudioTimeline, tracks: Tracks) {
  const skipped: Skipped = { protected: 0, locked: 0, occupied: 0, short: 0, dismissed: 0 };
  const groups = [];
  for (const [take, samples] of tracks) {
    const found = studioZoomSuggestions(timeline, take, samples);
    for (const item of found.suggestions) groups.push(item);
    for (const key of Object.keys(skipped) as (keyof Skipped)[]) skipped[key] += found.skipped[key];
  }
  const effects: StudioZoomEffect[] = groups.sort((a, b) => a.startMs - b.startMs).map((s) => s.effect);
  return { effects, skipped };
}

export function applyStudioZooms(
  timeline: StudioTimeline,
  tracks: Tracks,
  useEffects: boolean,
  decisions?: ReturnType<typeof suggestStudioZooms>,
) {
  if (!useEffects) {
    const clips = timeline.clips.map((c) => ({ ...c }));
    let applied = false;
    for (const [take, samples] of tracks) if (focusClicks(clips, take, samples)) applied = true;
    return applied ? { ...timeline, clips, clickEffect: timeline.clickEffect ?? ("ripple" as const) } : timeline;
  }
  const { effects } = decisions ?? suggestStudioZooms(timeline, tracks);
  if (!effects.length) return timeline;
  const upgraded = studioTimelineV2(timeline);
  return {
    ...upgraded,
    effects: [...upgraded.effects, ...effects],
    clickEffect: timeline.clickEffect ?? ("ripple" as const),
  };
}

// Legacy timelines can represent one lens per clip. Select the busiest
// eligible group without discarding leave events or deriving presses from moves.
export function focusClicks(
  clips: StudioClip[],
  take: string,
  events: (StudioPointerSample | { ms: number; x: number; y: number })[],
) {
  const samples = events.map((e) => ("kind" in e ? e : { ...e, kind: "down" as const }));
  let applied = false;
  for (const clip of clips) {
    if (clip.take !== take || clip.locked || clip.cursorHidden || clip.zoom) continue;
    const { suggestions } = studioZoomSuggestions({ clips: [clip], fps: 30, aspect: "source" }, take, samples);
    const best = suggestions.sort((a, b) => b.count - a.count)[0];
    if (!best) continue;
    const { x, y, scale } = best.effect;
    clip.zoom = { x, y, scale, startMs: best.startMs, endMs: best.endMs };
    applied = true;
  }
  return applied;
}
