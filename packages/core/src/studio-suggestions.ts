import type { StudioClip, StudioTimeline } from "./studio.ts";
import type { StudioZoomEffect } from "./studio-effect-model.ts";
import { studioEffectRange, studioEffectSpans, studioFrameAt } from "./studio-effects.ts";
import { type Sample, studioClipPointer, studioEffectPointer } from "./studio-pointer.ts";

type Group = {
  first: number;
  last: number;
  count: number;
  x: number;
  y: number;
  source: number;
  clipId: string;
  hash: number;
  lo: number;
  hi: number;
};
export type StudioZoomSuggestion = {
  effect: StudioZoomEffect;
  startMs: number;
  endMs: number;
  count: number;
  clipId: string;
  sourceMs: number;
};
type Window = Group & { startMs: number; endMs: number };

// Decisions follow the same source presses and clip instances. A changed
// neighbour may trim the output window without changing the decision.
function pressHash(hash: number, clip: StudioClip, ms: number, x: number, y: number) {
  for (const c of JSON.stringify([clip.take, clip.id, clip.rate, ms, x, y]))
    hash = Math.imul(hash ^ c.charCodeAt(0), 16777619);
  return hash >>> 0;
}
const candidateId = (g: Group) => `focus2_${g.hash.toString(36)}_${Math.round(g.source)}`;

// A pure split (including a speech boundary) does not shorten a lens.
// Removed material, another occurrence, a hidden cursor or a lock ends it.
function editableRuns(t: StudioTimeline, take: string) {
  let elapsed = 0;
  let run: { start: number; end: number } | undefined;
  return t.clips.map((clip, i) => {
    const offset = elapsed;
    elapsed += (clip.endMs - clip.startMs) / clip.rate;
    if (clip.take !== take || clip.locked || clip.cursorHidden) run = undefined;
    else if (run && t.clips[i - 1]?.endMs === clip.startMs) run.end = elapsed;
    else run = { start: offset, end: elapsed };
    return { clip, offset, run };
  });
}

export function studioZoomSuggestions(t: StudioTimeline, take: string, samples: Sample[]) {
  const groups: Group[] = [];
  const skipped = { protected: 0, locked: 0, occupied: 0, short: 0, dismissed: 0 };
  const taken = studioEffectSpans(t).filter((s) => s.effect.kind === "zoom");
  const dismissed = new Set(t.dismissedZooms);
  const ids = new Set(t.effects?.map((e) => e.id));
  let group: Group | undefined;
  let occupied = 0;
  for (const { clip, offset, run } of editableRuns(t, take)) {
    if (!run) {
      if (clip.take === take && clip.locked) skipped.locked++;
      continue;
    }
    if (run.start === offset) group = undefined;
    const track = studioEffectPointer(samples, clip, t);
    if (track.masks.length)
      skipped.protected += studioClipPointer(samples, clip, []).clicks.length - track.clicks.length;
    for (const e of track.events) {
      if (e.kind === "leave") {
        group = undefined;
        continue;
      }
      if (e.kind !== "down") continue;
      const at = offset + (e.ms - clip.startMs) / clip.rate;
      const { crop } = clip;
      if (crop && (e.x < crop.x || e.y < crop.y || e.x > crop.x + crop.width || e.y > crop.y + crop.height)) {
        group = undefined;
        continue;
      }
      // The presentation frame can overlap a timed cover even when the
      // exact event instant is just outside its half-open source interval.
      if (
        track.masks.length &&
        studioFrameAt(t, at)?.clip.masks?.some(
          (m) => m.kind === "cover" && e.x >= m.x && e.x <= m.x + m.width && e.y >= m.y && e.y <= m.y + m.height,
        )
      ) {
        skipped.protected++;
        group = undefined;
        continue;
      }
      while ((taken[occupied]?.endMs ?? Infinity) <= at) occupied++;
      const next = taken[occupied];
      if (next && next.startMs <= at) {
        group = undefined;
        skipped.occupied++;
        continue;
      }
      const lo = Math.max(run.start, taken[occupied - 1]?.endMs ?? 0);
      const hi = Math.min(run.end, next?.startMs ?? Infinity);
      if (group && group.last >= lo && at - group.last < 1250 && Math.hypot(group.x - e.x, group.y - e.y) < 0.16) {
        group.last = at;
        group.count++;
        group.hash = pressHash(group.hash, clip, e.ms, e.x, e.y);
      } else {
        group = {
          first: at,
          last: at,
          x: e.x,
          y: e.y,
          count: 1,
          source: e.ms,
          clipId: clip.id,
          hash: pressHash(2166136261, clip, e.ms, e.x, e.y),
          lo,
          hi,
        };
        groups.push(group);
      }
    }
  }
  const stack: Window[] = [];
  for (const g of groups) {
    const id = candidateId(g);
    if (dismissed.has(id)) {
      skipped.dismissed++;
      continue;
    }
    if (ids.has(id)) {
      skipped.occupied++;
      continue;
    }
    let startMs = Math.max(g.lo, g.first - 450);
    const endMs = Math.min(g.hi, g.last + 1300);
    if (endMs - startMs < 300) {
      skipped.short++;
      continue;
    }
    while (stack.length) {
      const prev = stack.at(-1);
      if (!prev || prev.endMs <= startMs) break;
      const split = (prev.last + g.first) / 2;
      if (split - prev.startMs >= 300 && endMs - split >= 300) {
        prev.endMs = split;
        startMs = split;
        break;
      }
      skipped.short++;
      if (g.count <= prev.count) {
        startMs = endMs;
        break;
      }
      stack.pop();
      // A losing middle group may already have shortened its predecessor.
      const prior = stack.at(-1);
      if (prior) prior.endMs = Math.min(prior.hi, prior.last + 1300);
    }
    if (endMs > startMs) stack.push({ ...g, startMs, endMs });
  }
  const suggestions: StudioZoomSuggestion[] = [];
  for (const g of stack) {
    const parts = studioEffectRange(t, g.startMs, g.endMs);
    const id = candidateId(g);
    if (!parts.length || ids.has(id)) continue;
    ids.add(id);
    suggestions.push({
      startMs: g.startMs,
      endMs: g.endMs,
      count: g.count,
      clipId: g.clipId,
      sourceMs: g.source,
      effect: { id, parts, kind: "zoom", origin: "analysis", scale: 1.45, x: g.x, y: g.y, style: "classic" },
    });
  }
  return { suggestions, skipped };
}
