import type { StudioClip, StudioSpeech, StudioTake, StudioTimeline } from "./studio.ts";
import { studioCaptionFragment, studioCaptionWords } from "./studio-captions.ts";
import { studioProtectionReduced, studioTimelineEdit, studioTimelineV2 } from "./studio-effects.ts";
import { type Sample, studioEffectPointer } from "./studio-pointer.ts";

export type StudioTranscriptInput = {
  timeline: StudioTimeline;
  speech: readonly StudioSpeech[];
  take: StudioTake & { shortcuts?: readonly { ms: number; endMs: number }[] | undefined };
  events?: Sample[] | undefined;
};

export type StudioTranscriptSuggestion = {
  id: string;
  kind: "pause" | "filler" | "input" | "gap";
  clipId: string;
  fromMs: number;
  toMs: number;
  startMs: number;
  endMs: number;
  rate?: number | undefined;
  sentence?: StudioSpeech | undefined;
};

const filler = /^(?:u+h+|u+m+|erm+|呃+)[,.!…，。！]?$/iu;
const protectedSpeech =
  /[\p{N}零〇一二三四五六七八九十百千亿万不未非无没别勿禁否]|\b(?:not|no|never|none|without|cannot|nothing|neither|nor)\b|n['’]t\b/iu;
const intersects = (a: number, b: number, c: number, d: number) => a < d && c < b;

// Stable for the same edit instance. Never put transcript text in decision
// keys. Decisions are preferences, not authority to submit an edit.
function decisionId(clip: StudioClip, kind: string, from: number, to: number, text: string) {
  let key = 0;
  for (const c of [clip.take, clip.id, clip.rate, kind, from, to, text].join("|"))
    key = (Math.imul(31, key) + c.charCodeAt(0)) >>> 0;
  return `speech1_${kind}_${Math.round(from)}_${key.toString(36)}`;
}

export function studioTranscriptLocked(t: StudioTimeline, c: StudioClip) {
  return !!c.locked || !!t.effects?.some((e) => e.locked && e.parts.some((part) => part.clipId === c.id));
}

// No action is performed until the user reviews one specific interval.
// Gaps are bounded by the original transcript, never by arbitrary silence.
// A text-shaped pointer is only a hint. No keyboard input is read or saved.
export function studioTranscriptSuggestions({ timeline: t, speech, take, events }: StudioTranscriptInput) {
  const cues = speech.filter((s) => s.take === take.id).sort((a, b) => a.startMs - b.startMs);
  const suggestions: StudioTranscriptSuggestion[] = [];
  if (
    cues.some(
      (s, i) =>
        !(s.startMs >= (cues[i - 1]?.endMs ?? 0) && s.endMs > s.startMs && s.endMs <= take.durationMs && s.text.trim()),
    )
  )
    return suggestions;
  // Until the recorded clicks arrive a proposed cut might remove the
  // user's only demonstration. Never infer "no clicks" from a failed read.
  if (take.events && !events) return suggestions;
  const dismissed = new Set(t.dismissedTranscript);
  const blocked = new Set(t.effects?.filter((e) => e.locked).flatMap((e) => e.parts.map((p) => p.clipId)));
  let offset = 0;
  for (const [index, clip] of t.clips.entries()) {
    const base = offset;
    offset += (clip.endMs - clip.startMs) / clip.rate;
    if (clip.take !== take.id || clip.locked || blocked.has(clip.id) || clip.reason || clip.muted || clip.rate !== 1)
      continue;
    const track = events ? studioEffectPointer(events, clip, t) : undefined;
    const overlaps = cues.filter((s) => intersects(clip.startMs, clip.endMs, s.startMs, s.endMs));
    const sentence = overlaps.length === 1 ? overlaps[0] : undefined;
    if (clip.caption !== undefined) {
      if (!sentence || !clip.caption) continue;
      const text = sentence.words
        ? studioCaptionFragment(sentence, clip)?.text
        : sentence.startMs >= clip.startMs && sentence.endMs <= clip.endMs
          ? sentence.text
          : undefined;
      if (text !== clip.caption) continue;
    }
    function add(kind: StudioTranscriptSuggestion["kind"], from: number, to: number, cue?: StudioSpeech) {
      const rate = kind === "gap" || kind === "input" ? 2 : undefined;
      const before = from - clip.startMs,
        after = clip.endMs - to;
      const pieces = Number(before > 0) + Number(after > 0) + Number(!!rate);
      const count = t.clips.length - 1 + pieces;
      if (
        count < 1 ||
        count > 2000 ||
        (!pieces && t.clips[index - 1]?.take !== clip.take && t.clips[index + 1]?.take !== clip.take) ||
        from >= to ||
        before < 0 ||
        after < 0 ||
        (before > 0 && before < 1000 / t.fps) ||
        (after > 0 && after < 1000 / t.fps) ||
        take.markers.some((ms) => from <= ms && ms < to) ||
        take.shortcuts?.some((hint) => intersects(from, to, hint.ms, hint.endMs)) ||
        clip.masks?.length ||
        clip.zoom ||
        clip.cameraCues?.some((c) => intersects(from, to, c.fromMs, c.toMs)) ||
        t.effects?.some((e) => e.parts.some((p) => p.clipId === clip.id && intersects(from, to, p.fromMs, p.toMs))) ||
        (!rate && track?.clicks.some((c) => c.ms >= from && c.ms < to))
      )
        return;
      const id = decisionId(clip, kind, from, to, cue?.text ?? "");
      if (!dismissed.has(id))
        suggestions.push({
          id,
          kind,
          clipId: clip.id,
          fromMs: from,
          toMs: to,
          startMs: base + before,
          endMs: base + to - clip.startMs,
          rate,
          sentence: cue,
        });
    }
    function pause(start: number, end: number, cue?: StudioSpeech) {
      if (start < clip.startMs || end > clip.endMs || end - start < 900) return;
      // Keep breathing room around the original speech boundaries.
      // Speed up long waits without removing a source interval.
      const from = start + 160,
        to = end - 160;
      if (end - start >= 3500) {
        const typing =
          !clip.cursorHidden &&
          track?.events.some((e) => e.kind === "down" && e.shape === "text" && e.ms >= start && e.ms < end);
        add(typing ? "input" : "gap", from, to, cue);
      } else add("pause", from, to, cue);
    }
    for (const [i, s] of cues.entries()) {
      const previous = cues[i - 1];
      if (previous && !clip.caption) pause(previous.endMs, s.startMs);
      if (
        s.startMs >= clip.endMs ||
        s.endMs <= clip.startMs ||
        (clip.caption && s !== sentence) ||
        protectedSpeech.test(s.text)
      )
        continue;
      if (filler.test(s.text.trim())) {
        if (s.endMs - s.startMs <= 1200) add("filler", s.startMs, s.endMs, s);
        continue;
      }
      const words = studioCaptionWords(s);
      if (!words) continue;
      const text = s.text.replace(/\s+/gu, " ").trim();
      for (const [j, w] of words.entries()) {
        const prev = words[j - 1];
        if (prev) pause(prev.endMs, w.startMs, s);
        if (!filler.test(w.text) || w.endMs - w.startMs > 1200) continue;
        // A decoder token such as "um" inside a product name is not a filler.
        if (
          /^[a-z]/iu.test(w.text) &&
          (/[\p{L}_’'-]$/iu.test(text.slice(0, w.at)) || /^[\p{L}_’'-]/iu.test(text.slice(w.end)))
        )
          continue;
        add("filler", w.startMs, w.endMs, s);
      }
    }
    // A silent demonstration can still contain an input wait, but a blank
    // audio track alone is never evidence. Require a bounded cursor action.
    if (!cues.length && !take.hasAudio && !take.mic && !take.system && track && !clip.cursorHidden) {
      let focus: number | undefined;
      for (const e of track.events) {
        if (e.kind === "leave") focus = undefined;
        else if (e.kind === "down") {
          if (focus !== undefined && e.ms - focus >= 3500) add("input", focus + 160, e.ms - 160);
          focus = e.shape === "text" ? e.ms : undefined;
        }
      }
    }
  }
  return suggestions.sort((a, b) => a.startMs - b.startMs);
}

// Both a manual sentence cut and a reviewed suggestion are one timeline
// operation. Explicit provenance prevents repeated takes inheriting the
// wrong effect set when the middle interval is sped up.
function replaceRange(
  t: StudioTimeline,
  clip: StudioClip,
  from: number,
  to: number,
  rate?: number,
  cue?: StudioSpeech,
) {
  if (studioTranscriptLocked(t, clip) || !(clip.startMs <= from && from < to && to <= clip.endMs)) return;
  const base = studioTimelineV2(t);
  const origin = base.clips.find((c) => c.id === clip.id);
  if (!origin) return;
  const match =
    cue && clip.caption && (clip.caption === cue.text || clip.caption === studioCaptionFragment(cue, clip)?.text);
  const pieces: StudioClip[] = [];
  const ids = new Set(t.clips.map((c) => c.id));
  const origins = new Map<string, string>();
  let seq = 0;
  const add = (startMs: number, endMs: number, speed = clip.rate) => {
    if (startMs >= endMs) return;
    let id = clip.id;
    if (pieces.length) {
      do {
        id = `speech_${++seq}`;
      } while (ids.has(id));
      ids.add(id);
      origins.set(id, clip.id);
    }
    const part = { ...origin, id, startMs, endMs, rate: speed };
    if (cue && match) part.caption = studioCaptionFragment(cue, part)?.text;
    pieces.push(part);
  };
  add(clip.startMs, from);
  if (rate) add(from, to, rate);
  add(to, clip.endMs);
  const clips = base.clips.toSpliced(base.clips.indexOf(origin), 1, ...pieces);
  if (!clips.length || clips.length > 2000) return;
  let elapsed = 0;
  for (const c of clips) {
    const start = Math.round((elapsed * t.fps) / 1000);
    elapsed += (c.endMs - c.startMs) / c.rate;
    if (Math.round((elapsed * t.fps) / 1000) <= start) return;
  }
  const next = studioTimelineEdit(base, clips, origins);
  if (!studioProtectionReduced(t, next)) return next;
}

export function studioCutSentence(t: StudioTimeline, clip: StudioClip, cue: StudioSpeech) {
  if (clip.take !== cue.take || !t.clips.includes(clip)) return;
  return replaceRange(t, clip, Math.max(clip.startMs, cue.startMs), Math.min(clip.endMs, cue.endMs), undefined, cue);
}

export function studioReviewTranscript(input: StudioTranscriptInput, id: string, decision: "accept" | "reject") {
  const item = studioTranscriptSuggestions(input).find((s) => s.id === id);
  const t = input.timeline;
  const clip = t.clips.find((c) => c.id === item?.clipId);
  if (!item || !clip) return;
  if (decision === "reject") {
    const dismissed = t.dismissedTranscript ?? [];
    if (dismissed.length >= 10000) return;
    return { ...studioTimelineV2(t), dismissedTranscript: [...dismissed, id] };
  }
  const next = replaceRange(t, clip, item.fromMs, item.toMs, item.rate, item.sentence);
  if (!next || !t.dismissedTranscript?.length) return next;
  // A cut may give the surviving right half of this instance a new id.
  // Carry only that instance's prior decisions across the split.
  const known = new Set(t.clips.map((c) => c.id));
  const created = next.clips.filter((c) => !known.has(c.id));
  if (!created.length) return next;
  const previous = studioTranscriptSuggestions({
    ...input,
    timeline: { ...t, dismissedTranscript: undefined },
  });
  const keys = new Map(previous.filter((s) => s.clipId === clip.id).map((s) => [s.id, s]));
  next.dismissedTranscript = t.dismissedTranscript.map((key) => {
    const old = keys.get(key);
    const copy = old && created.find((c) => c.startMs <= old.fromMs && old.toMs <= c.endMs && c.rate === clip.rate);
    return old && copy ? decisionId(copy, old.kind, old.fromMs, old.toMs, old.sentence?.text ?? "") : key;
  });
  return next;
}
