import { z } from "zod";
import type { StudioClip, StudioFrameRate, StudioSpeech, StudioTimeline } from "./studio.ts";
import { studioCropPoint } from "./studio-framing.ts";

// Only portable presentation settings belong here. Transcript text and
// timings stay on the Host-owned take, outside the style and save request.
export const StudioCaptionStyle = z
  .object({
    theme: z.enum(["dark", "light"]).optional(),
    size: z.enum(["small", "medium", "large"]).optional(),
    position: z.enum(["auto", "top", "center", "bottom"]).optional(),
    emphasis: z.boolean().optional(),
  })
  .strict();
export type StudioCaptionStyle = z.infer<typeof StudioCaptionStyle>;

export function studioCaptionLook(style?: StudioCaptionStyle) {
  const ink =
    style?.theme === "light"
      ? { text: "#171824", background: "#fffdf6", accent: "#963222" }
      : { text: "#ffffff", background: "#0e0f17", accent: "#ffdb73" };
  const size = style?.size ?? "medium";
  return {
    ...ink,
    font: { small: 34, medium: 42, large: 50 }[size],
    width: { small: 48, medium: 40, large: 34 }[size],
  };
}

type Word = { text: string; startMs: number; endMs: number };
type TimedText = Word & { words?: Word[] | undefined };
const clean = (s: string) => s.replace(/\s+/gu, " ").trim();
const punctuation = /^[\p{P}\s]*$/u;

// Validate the entire alignment, including repeated words, before using
// any timestamp. Offsets are UTF-16 for both DOM slicing and NSString.
export function studioCaptionWords(cue: TimedText) {
  if (!cue.words?.length || cue.words.length > 1200 || cue.text.length > 1200 || !(cue.startMs < cue.endMs)) return;
  const text = clean(cue.text);
  const words: (Word & { at: number; end: number })[] = [];
  let offset = 0,
    previous = cue.startMs;
  for (const word of cue.words) {
    const value = word.text.trim();
    const at = text.indexOf(value, offset);
    if (
      !value ||
      /\s/u.test(value) ||
      at < 0 ||
      !punctuation.test(text.slice(offset, at)) ||
      !Number.isFinite(word.startMs) ||
      !Number.isFinite(word.endMs) ||
      word.startMs < previous ||
      word.endMs <= word.startMs ||
      word.endMs > cue.endMs
    )
      return;
    const last = words.at(-1);
    // Tokenizers can split one Latin word across several timestamps.
    // Preserve the measured outer bounds and never treat part of a name
    // as a filler. Individually timed Han characters stay independent.
    const joined = last && at === offset && /\p{Script=Latin}$/u.test(last.text) && /^\p{Script=Latin}/u.test(value);
    offset = at + value.length;
    previous = word.endMs;
    if (last && joined) {
      last.text += value;
      last.end = offset;
      last.endMs = word.endMs;
    } else words.push({ ...word, text: value, at, end: offset });
  }
  if (punctuation.test(text.slice(offset))) return words;
}

type Range = Pick<StudioClip, "startMs" | "endMs">;
function fragment(s: StudioSpeech, all: NonNullable<ReturnType<typeof studioCaptionWords>>, clip: Range) {
  const words = all.filter((w) => w.startMs < clip.endMs && clip.startMs < w.endMs);
  const first = words[0],
    last = words.at(-1);
  if (!first || !last) return;
  const text = clean(s.text);
  const start = first === all[0] ? 0 : first.at;
  const end = all[all.indexOf(last) + 1]?.at ?? text.length;
  return {
    text: text.slice(start, end).trimEnd(),
    words: words.map((w) => ({ ...w, at: w.at - start, end: w.end - start })),
  };
}

export function studioCaptionFragment(s: StudioSpeech, clip: Range) {
  const words = studioCaptionWords(s);
  if (words) return fragment(s, words, clip);
}

// Match against the pre-edit interval. A previous trim may already have
// shortened the caption. Always slice the original cue so extending the
// clip restores its words, without guessing offsets in corrected text.
export function studioCaptionForRange(clip: StudioClip, speech: readonly StudioSpeech[], range: Range = clip) {
  if (!clip.caption) return;
  const matches = speech.filter((s) => s.take === clip.take && s.startMs < clip.endMs && s.endMs > clip.startMs);
  const s = matches[0];
  if (!s || matches.length !== 1) return;
  const words = studioCaptionWords(s);
  if (!words || (clip.caption !== s.text && clip.caption !== fragment(s, words, clip)?.text)) return;
  // A verified gap is different from missing or unreliable timing.
  return fragment(s, words, range) ?? { text: "", words: [] };
}

export function studioCaptionAlignment(clip: StudioClip, speech: readonly StudioSpeech[]) {
  return studioCaptionForRange(clip, speech)?.words;
}

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
const terms = new Intl.Segmenter("en", { granularity: "word" });
type Line = { text: string; at: number };
export function studioCaptionLines(text: string, width = 40) {
  const lines: Line[] = [];
  let line = "",
    used = 0,
    start = 0;
  function push(value: string, at: number, units: number) {
    if (used + units > width && line) {
      lines.push({ text: line.trimEnd(), at: start });
      line = "";
      used = 0;
    }
    if (!line && !value.trim()) return;
    if (!line) start = at;
    line += value;
    used += units;
  }
  // Keep names and decimals together. Split oversized terms at graphemes.
  const units = (s: string) => (s.charCodeAt(0) < 128 ? 1 : 2);
  for (const { segment, index } of terms.segment(clean(text))) {
    const glyphs = [...graphemes.segment(segment)];
    const length = glyphs.reduce((n, g) => n + units(g.segment), 0);
    if (length <= width) push(segment, index, length);
    else for (const g of glyphs) push(g.segment, index + g.index, units(g.segment));
  }
  if (line) lines.push({ text: line.trimEnd(), at: start });
  return lines;
}

export type StudioCaptionMark = { line: number; offset: number; length: number };
export type StudioCaptionRun = { from: number; to: number; mark?: StudioCaptionMark };
export type StudioCaptionPage = { lines: string[]; from: number; to: number; runs: StudioCaptionRun[] };

// Frame numbers are local to the encoded segment and the out point is
// exclusive. The caller supplies the cumulative frame budget, including the
// last frame lost/gained to rounding. Never invent word times for a page.
export function studioCaptionPages(
  clip: StudioClip,
  speech: readonly StudioSpeech[],
  style: StudioCaptionStyle | undefined,
  fps: StudioFrameRate,
  frames: number,
): StudioCaptionPage[] {
  // Older saved edits can still carry the full cue after a trim or split.
  // Resolve text and UTF-16 marks together, even with emphasis turned off.
  const caption = studioCaptionForRange(clip, speech);
  const lines = studioCaptionLines(caption?.text ?? clip.caption ?? "", studioCaptionLook(style).width);
  const count = Math.ceil(lines.length / 2);
  if (!count || frames <= 0) return [];
  const words = style?.emphasis ? caption?.words : undefined;
  const frame = (ms: number) =>
    Math.max(0, Math.min(frames, Math.ceil(((ms - clip.startMs) * fps) / (1000 * clip.rate) - 1e-8)));
  const pages: StudioCaptionPage[] = [];
  let from = 0;
  for (let i = 0; i < count; i++) {
    const pair = lines.slice(i * 2, i * 2 + 2);
    const next = lines[i * 2 + 2];
    const firstWord = next && words?.find((w) => w.at >= next.at);
    const boundary = firstWord ? frame(firstWord.startMs) : Math.round((frames * (i + 1)) / count);
    const to = next ? Math.max(from + 1, Math.min(frames - (count - i - 1), boundary)) : frames;
    const runs: StudioCaptionRun[] = [];
    let cursor = from;
    for (const w of words ?? []) {
      const line = pair.findIndex((l) => w.at >= l.at && w.end <= l.at + l.text.length);
      const target = pair[line];
      if (!target) continue;
      const start = Math.max(cursor, frame(w.startMs));
      const end = Math.min(to, frame(w.endMs));
      if (start >= end) continue;
      if (start > cursor) runs.push({ from: cursor, to: start });
      runs.push({ from: start, to: end, mark: { line, offset: w.at - target.at, length: w.text.length } });
      cursor = end;
    }
    if (cursor < to) runs.push({ from: cursor, to });
    pages.push({ lines: pair.map((l) => l.text), from, to, runs });
    from = to;
  }
  return pages;
}

export function studioCaptionPosition(
  clip: StudioClip,
  hasCamera: boolean,
  aspect: number,
  lines: string[],
  style?: StudioCaptionStyle,
  repositioned?: { x: number; y: number },
  effects?: StudioTimeline["effects"],
) {
  if (style?.position && style.position !== "auto") return style.position;
  const w = aspect,
    h = 1,
    width = Math.min(w * 0.84, h * 0.9);
  // Prefer the lower safe area. Switch edges only when the rendered text
  // would actually compete with the speaker or a bottom-screen focus.
  const camera = clip.camera;
  const anchor = repositioned ?? camera;
  const presenter = !!(hasCamera && camera && camera.layout !== "hidden" && camera.layout !== "fullscreen");
  const focus =
    effects?.flatMap((effect) =>
      effect.kind === "zoom" &&
      effect.enabled !== false &&
      effect.parts.some((p) => p.clipId === clip.id && p.fromMs < clip.endMs && clip.startMs < p.toMs)
        ? [effect]
        : [],
    ) ?? (clip.zoom ? [clip.zoom] : []);
  const y = (value: number) => studioCropPoint(clip.crop, 0, value).y;
  const bottomFocus = focus.some((z) => y(z.y) > 0.75 || y(z.toY ?? z.y) > 0.75);
  const units = (line: string) =>
    [...graphemes.segment(line)].reduce((v, { segment: s }) => v + (s.charCodeAt(0) < 128 ? 0.64 : 1), 0);
  const textWidth = Math.min(
    width,
    width * (0.05 + (studioCaptionLook(style).font / 950) * Math.max(0, ...lines.map(units))),
  );
  const presenterOverlap =
    presenter &&
    camera &&
    anchor &&
    anchor.y > 0.5 &&
    (camera.layout === "split" ||
      Math.abs(anchor.x - 0.5) * (w - camera.size * w - 0.05 * Math.min(w, h)) <
        (textWidth + camera.size * w) / 2 + width * 0.03);
  const upper = bottomFocus || (presenterOverlap && !focus.some((z) => y(z.y) < 0.25));
  return upper ? "top" : "bottom";
}
