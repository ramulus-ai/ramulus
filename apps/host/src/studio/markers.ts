// Studio commands are a closed, opt-in vocabulary. They never execute actions,
// parse free-form instructions, or reinterpret text from an imported sidecar.
import {
  type StudioClip,
  type StudioPointerSample,
  type StudioSpeech,
  type StudioTake,
  type StudioTimeline,
  type StudioZoomEffect,
  type StudioZoomSuggestion,
  studioEffectPointer,
  studioTimelineV2,
  studioZoomSuggestions,
} from "@ramulus/core";

const commands = /^剪辑标记[，,。.:：、]?(上一句重来|放大这里|保留这一段|刚才是隐私)[。.!！]?$/u;
const nearbyMs = 3000;

function command(sentence: StudioSpeech) {
  return commands.exec(sentence.text.replace(/\s/gu, ""))?.[1];
}

function replacementText(sentence: StudioSpeech) {
  // Preserve all numbers, qualifiers, case and internal punctuation.
  return sentence.text
    .trim()
    .replace(/\s+/gu, " ")
    .replace(/[。.!！]$/u, "");
}

// The rough-cut stage makes a clip exactly spanning each VAD sentence. If
// someone has since split, re-timed, reused or edited it, leave it for review.
function isolate(clips: StudioClip[], sentence: StudioSpeech) {
  const parts = clips.filter(
    (c) => c.take === sentence.take && c.startMs < sentence.endMs && c.endMs > sentence.startMs,
  );
  const c = parts[0];
  if (
    !c ||
    parts.length !== 1 ||
    c.startMs !== sentence.startMs ||
    c.endMs !== sentence.endMs ||
    c.rate !== 1 ||
    c.caption !== sentence.text ||
    c.muted ||
    c.reason
  )
    return;
  return c;
}

function silence(clip: StudioClip, reason: string) {
  // Keep every frame (including unique demonstrations) and the original source.
  // The source speech stays in the private project as evidence for undo.
  delete clip.caption;
  clip.muted = true;
  clip.locked = true;
  clip.reason = reason;
}

const nativeMic = (take: StudioTake) => take.mic && take.screenStartedAtMs != null;

// Only for freshly transcribed microphone audio. Saved subtitles need the
// additional native source check below.
export function privateMicrophoneCue(sentence: StudioSpeech) {
  return command(sentence) === "刚才是隐私";
}

export function hasPrivateStudioMarker(speech: StudioSpeech[], takes: StudioTake[]) {
  const native = new Set(takes.filter(nativeMic).map((t) => t.id));
  return speech.some((s) => native.has(s.take) && privateMicrophoneCue(s));
}

// Only borrow a verified press from this uninterrupted occurrence. Manual
// lenses and the origin field of a saved effect are not evidence of a click.
function localZoom(
  t: StudioTimeline,
  marker: StudioClip,
  candidates: StudioZoomSuggestion[],
  samples: StudioPointerSample[],
) {
  if (marker.cursorHidden || marker.zoom || marker.endMs - marker.startMs < 300) return;
  if (t.effects?.some((e) => e.kind === "zoom" && e.parts.some((p) => p.clipId === marker.id))) return;
  const i = t.clips.indexOf(marker);
  const eligible = (c: StudioClip | undefined) => c?.take === marker.take && !c.locked && !c.cursorHidden;
  let first = i,
    last = i;
  while (first > 0 && eligible(t.clips[first - 1]) && t.clips[first - 1]?.endMs === t.clips[first]?.startMs) first--;
  while (
    last + 1 < t.clips.length &&
    eligible(t.clips[last + 1]) &&
    t.clips[last]?.endMs === t.clips[last + 1]?.startMs
  )
    last++;
  const run = t.clips.slice(first, last + 1);
  const ids = new Set(run.map((c) => c.id));
  let focus: StudioZoomSuggestion | undefined;
  for (const candidate of candidates) {
    const { sourceMs, clipId, effect } = candidate;
    if (!ids.has(clipId) || sourceMs > marker.endMs + nearbyMs || sourceMs < marker.startMs - nearbyMs) continue;
    if (focus && Math.hypot(focus.effect.x - effect.x, focus.effect.y - effect.y) > 0.08) return;
    focus ??= candidate;
  }
  if (!focus) return;
  const { x, y } = focus.effect;
  const crop = marker.crop;
  if (crop && (x < crop.x || y < crop.y || x > crop.x + crop.width || y > crop.y + crop.height)) return;
  const from = Math.min(marker.startMs, focus.sourceMs),
    to = Math.max(marker.endMs, focus.sourceMs);
  for (const c of run) {
    if (c.endMs <= from || c.startMs > to) continue;
    const track = studioEffectPointer(samples, c, t);
    if (track.events.some((e) => e.kind === "leave" && e.ms >= from && e.ms < to)) return;
    if (
      track.masks.some(
        (m) =>
          (m.fromMs ?? 0) < to &&
          (m.toMs ?? Infinity) > from &&
          x >= m.x &&
          x <= m.x + m.width &&
          y >= m.y &&
          y <= m.y + m.height,
      )
    )
      return;
  }
  return focus.effect;
}

export function applyStudioMarkers(
  timeline: StudioTimeline,
  speech: StudioSpeech[],
  takes: StudioTake[],
  tracks: ReadonlyMap<string, StudioPointerSample[]>,
  useEffects = timeline.schemaVersion === 2,
): { timeline: StudioTimeline; warnings: string[]; private: boolean } {
  // Imports can carry an external SRT even when they have a microphone file.
  const source = new Map(takes.filter(nativeMic).map((t) => [t.id, t]));
  if (hasPrivateStudioMarker(speech, takes)) return { timeline, warnings: ["studio_marker_private"], private: true };
  const byTake = new Map<string, StudioSpeech[]>();
  for (const sentence of speech) {
    if (!source.has(sentence.take)) continue;
    const list = byTake.get(sentence.take) ?? [];
    list.push(sentence);
    byTake.set(sentence.take, list);
  }
  const result = timeline.clips.map((c) => ({ ...c }));
  const marked: StudioTimeline = { ...timeline, clips: result };
  const zooms: StudioZoomEffect[] = [];
  let review = false;
  for (const [id, lines] of byTake) {
    const take = source.get(id);
    if (!take || !lines.some(command)) continue;
    if (
      lines.some(
        (s, i) =>
          !(
            s.startMs >= 0 &&
            s.startMs < s.endMs &&
            s.endMs <= take.durationMs &&
            (lines[i - 1]?.endMs ?? 0) <= s.startMs
          ),
      )
    ) {
      review = true;
      continue;
    }
    let candidates: StudioZoomSuggestion[] | undefined;
    // Resolve "keep" before any retake, even if the keep instruction occurs later.
    for (const intent of ["保留这一段", "上一句重来", "放大这里"]) {
      for (const [index, s] of lines.entries()) {
        if (command(s) !== intent) continue;
        const marker = isolate(result, s);
        if (!marker || marker.locked) {
          if (
            !result.some(
              (c) =>
                c.take === id &&
                c.startMs === s.startMs &&
                c.endMs === s.endMs &&
                c.muted &&
                c.locked &&
                c.reason === "studio_spoken_marker",
            )
          )
            review = true;
          continue;
        }
        if (intent === "放大这里") {
          const samples = tracks.get(id) ?? [];
          candidates ??= studioZoomSuggestions(marked, id, samples).suggestions;
          const z = localZoom(marked, marker, candidates, samples);
          if (!z) {
            review = true;
            continue;
          }
          if (useEffects) {
            if (zooms.some((e) => e.id === z.id)) {
              review = true;
              continue;
            }
            const part = { clipId: marker.id, fromMs: marker.startMs, toMs: marker.endMs };
            zooms.push({ ...z, parts: [part] });
          } else marker.zoom = { x: z.x, y: z.y, scale: z.scale };
        } else {
          const previous = lines[index - 1];
          const prior = previous && isolate(result, previous);
          if (
            !previous ||
            !prior ||
            command(previous) ||
            s.startMs - previous.endMs > nearbyMs ||
            result.indexOf(prior) >= result.indexOf(marker)
          ) {
            review = true;
            continue;
          }
          if (intent === "保留这一段") {
            prior.locked = true;
          } else {
            const next = lines[index + 1];
            const replacement = next && isolate(result, next);
            if (
              !next ||
              !replacement ||
              command(next) ||
              prior.locked ||
              replacement.locked ||
              next.startMs - s.endMs > nearbyMs ||
              result.indexOf(replacement) <= result.indexOf(marker) ||
              !replacementText(previous) ||
              replacementText(previous) !== replacementText(next) ||
              take.markers.some((ms) => ms >= prior.startMs && ms < prior.endMs)
            ) {
              review = true;
              continue;
            }
            silence(prior, "studio_verified_retake");
            replacement.locked = true;
          }
        }
        silence(marker, "studio_spoken_marker");
      }
    }
  }
  const v2 = zooms.length ? studioTimelineV2(marked) : undefined;
  return {
    timeline: v2 ? { ...v2, effects: [...v2.effects, ...zooms] } : marked,
    warnings: review ? ["studio_marker_review"] : [],
    private: false,
  };
}
