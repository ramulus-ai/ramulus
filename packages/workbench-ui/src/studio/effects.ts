import {
  type StudioEffect,
  type StudioEffectSpan,
  type StudioTimeline,
  type StudioTimelineV2,
  studioEffectRange,
  studioEffectSpans,
  studioTimelineV2,
} from "@ramulus/core";
import type { segments } from "./timeline.ts";

type Clips = ReturnType<typeof segments>["spans"];
export type EffectRange = Pick<StudioEffectSpan, "startMs" | "endMs">;
export type Edge = "left" | "move" | "right";
export type Mask = Exclude<StudioEffect, { kind: "zoom" }>;
export type Box = Pick<Mask, "x" | "y" | "width" | "height">;
export type Grip = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "move" | "draw";
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const minimumZoom = 300;

export function effectIndex(timeline: StudioTimeline, clips: Clips) {
  const model = studioTimelineV2(timeline);
  const spans = studioEffectSpans(model);
  const byId = new Map(spans.map((s) => [s.effect.id, s]));
  const byClip = new Map(clips.map((s, i) => [s.clip.id, i]));
  const zooms = spans.filter((s) => s.effect.kind === "zoom");
  const masks = spans.filter((s) => s.effect.kind !== "zoom");
  const maskRows: StudioEffectSpan[][] = [[]];
  for (const mask of masks) {
    const row = maskRows.find((r) => (r.at(-1)?.endMs ?? 0) <= mask.startMs);
    if (row) row.push(mask);
    else maskRows.push([mask]);
  }
  const locked = (effect: StudioEffect) => effect.parts.some((p) => clips[byClip.get(p.clipId) ?? -1]?.clip.locked);
  return { model, clips, spans, byId, byClip, zooms, masks, maskRows, locked };
}
export type EffectIndex = ReturnType<typeof effectIndex>;

export function zoomAt(index: EffectIndex, at: number, id: string) {
  const existing = index.zooms.find((s) => s.startMs <= at && at < s.endMs);
  if (existing) return { existing };
  const span = index.clips.find((s) => s.start <= at && at < s.end);
  if (!span) return { error: "end" } as const;
  if (span.clip.locked) return { error: "locked" } as const;
  const left = Math.max(span.start, index.zooms.findLast((s) => s.endMs <= at)?.endMs ?? 0);
  const right = Math.min(span.end, index.zooms.find((s) => s.startMs > at)?.startMs ?? span.end);
  const start = Math.max(left, at - 450);
  const end = Math.min(right, at + 1800);
  if (end - start < minimumZoom) return { error: "gap", start: left, end: right } as const;
  const effect: StudioEffect = {
    id,
    kind: "zoom",
    origin: "manual",
    x: 0.5,
    y: 0.5,
    scale: 1.5,
    parts: studioEffectRange(index.model, start, end),
  };
  return { effect };
}

// Only adjacent source-continuous, unlocked clips share an editing interval.
// Disabled zooms keep their slots and still stop a drag at their boundary.
export function effectLimits(index: EffectIndex, span: StudioEffectSpan) {
  const { clips, byClip, zooms } = index;
  const { effect, startMs, endMs } = span;
  let a = byClip.get(effect.parts[0]?.clipId ?? "") ?? 0;
  let b = byClip.get(effect.parts.at(-1)?.clipId ?? "") ?? a;
  const joined = (i: number) => {
    const left = clips[i]?.clip,
      right = clips[i + 1]?.clip;
    return left && right && !left.locked && !right.locked && left.take === right.take && left.endMs === right.startMs;
  };
  while (joined(a - 1)) a--;
  while (joined(b)) b++;
  const before = effect.kind === "zoom" ? zooms.findLast((s) => s.endMs <= startMs) : undefined;
  const after = effect.kind === "zoom" ? zooms.find((s) => s.startMs >= endMs) : undefined;
  const left = Math.max(clips[a]?.start ?? startMs, before?.endMs ?? 0);
  const right = Math.min(clips[b]?.end ?? endMs, after?.startMs ?? Infinity);
  const min = Math.min(endMs - startMs, effect.kind === "zoom" ? minimumZoom : 1);
  return {
    left,
    right,
    min,
    before: before?.endMs === left ? before : undefined,
    after: after?.startMs === right ? after : undefined,
  };
}

export function dragEffect(index: EffectIndex, span: StudioEffectSpan, edge: Edge, delta: number, snap = 0) {
  const { startMs, endMs } = span;
  const { left, right, min } = effectLimits(index, span);
  const lo = edge === "right" ? startMs + min - endMs : left - startMs;
  const hi = edge === "left" ? endMs - min - startMs : right - endMs;
  const shift = clamp(delta, lo, hi);
  const d = Math.min(shift - lo, hi - shift) > snap ? shift : shift - lo <= hi - shift ? lo : hi;
  return {
    startMs: edge === "right" ? startMs : d === lo ? left : startMs + d,
    endMs: edge === "left" ? endMs : d === hi ? right : endMs + d,
  };
}

export function retimeEffect(model: StudioTimelineV2, effect: StudioEffect, range: EffectRange): StudioEffect {
  const parts = studioEffectRange(model, range.startMs, range.endMs);
  return effect.kind === "zoom" ? { ...effect, parts } : { ...effect, extent: "range", parts };
}

export function duplicateEffect(index: EffectIndex, span: StudioEffectSpan, id: string): StudioEffect | undefined {
  const { effect, startMs, endMs } = span;
  if (effect.kind !== "zoom") {
    const shift = (v: number, size: number) => clamp(v + (v + size + 0.04 <= 1 ? 0.04 : -0.04), 0, 1 - size);
    return { ...effect, id, origin: "manual", x: shift(effect.x, effect.width), y: shift(effect.y, effect.height) };
  }
  // Prefer the next available gap in the same continuous take, then the previous one.
  const { left, right } = effectLimits({ ...index, zooms: [] }, span);
  const length = endMs - startMs;
  let cursor = left,
    prior: number | undefined;
  for (const s of index.zooms) {
    if (s.endMs <= left || s.startMs >= right) continue;
    if (s.startMs - cursor >= length) {
      if (cursor >= endMs) break;
      prior = s.startMs - length;
    }
    cursor = s.endMs;
  }
  const from = right - cursor >= length ? cursor : prior;
  if (from === undefined) return;
  return { ...effect, id, origin: "manual", parts: studioEffectRange(index.model, from, from + length) };
}

export function moveBox(box: Box, grip: Grip, dx: number, dy: number): Box {
  if (grip === "move")
    return { ...box, x: clamp(box.x + dx, 0, 1 - box.width), y: clamp(box.y + dy, 0, 1 - box.height) };
  const axis = (start: number, length: number, delta: number, low: string, high: string) => {
    const end = start + length;
    if (grip === "draw") {
      const to = clamp(start + delta, 0, 1);
      return [Math.min(start, to), Math.abs(start - to)] as const;
    }
    const min = Math.min(length, 0.001);
    const a = grip.includes(low) ? clamp(start + delta, 0, end - min) : start;
    const b = grip.includes(high) ? clamp(end + delta, start + min, 1) : end;
    return [a, b - a] as const;
  };
  const [x, width] = axis(box.x, box.width, dx, "w", "e");
  const [y, height] = axis(box.y, box.height, dy, "n", "s");
  return { x, y, width, height };
}

// JSON round trips and schema parsing may re-order object keys. Preserve
// array order (notably the order of source parts) when comparing locks.
export function sameContent(a: unknown, b: unknown) {
  if (a === b) return true;
  const serialize = (v: unknown) =>
    JSON.stringify(v, (_, value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
        : value,
    );
  return serialize(a) === serialize(b);
}

// A child of a locked clip cannot be edited via JSON or an indirect clip operation.
// Unlocking is a separate edit. Duplicates may retain the original lock.
export function breaksLock(before: StudioTimeline, after: StudioTimeline) {
  const a = studioTimelineV2(before),
    b = studioTimelineV2(after);
  const oldClips = new Map(a.clips.map((c) => [c.id, c]));
  const clips = new Map(b.clips.map((c) => [c.id, c]));
  const effects = new Map(b.effects.map((e) => [e.id, e]));
  const effectsBefore = new Map(a.effects.map((e) => [e.id, e]));
  const inLocked = (e: StudioEffect) => e.parts.some((p) => oldClips.get(p.clipId)?.locked);
  for (const c of a.clips) {
    if (!c.locked) continue;
    const next = clips.get(c.id);
    if (!next || !sameContent({ ...c, locked: false }, { ...next, locked: false })) return true;
  }
  for (const e of a.effects) {
    const parent = inLocked(e);
    if (!e.locked && !parent) continue;
    const next = effects.get(e.id);
    if (
      !next ||
      (parent && next.locked !== e.locked) ||
      !sameContent({ ...e, locked: false }, { ...next, locked: false })
    )
      return true;
    if (
      e.parts.some(({ clipId }) => {
        const c = oldClips.get(clipId),
          edited = clips.get(clipId);
        return (
          !c ||
          !edited ||
          c.take !== edited.take ||
          c.rate !== edited.rate ||
          c.startMs !== edited.startMs ||
          c.endMs !== edited.endMs
        );
      })
    )
      return true;
  }
  return b.effects.some((e) => inLocked(e) && !sameContent(effectsBefore.get(e.id), e));
}
