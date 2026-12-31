import { type StudioClip, type StudioTimeline, studioEvaluateZoom, studioZoomAt, studioZoomPlan } from "./studio.ts";
import {
  legacyZoomToleranceMs,
  type StudioEffect,
  type StudioEffectPart,
  type StudioZoomEffect,
} from "./studio-effect-model.ts";
import { studioCameraAt, studioCropPoint, studioFrameIndex } from "./studio-framing.ts";

export type StudioEffectSpan = { effect: StudioEffect; startMs: number; endMs: number };
export type StudioTimelineV2 = StudioTimeline & { schemaVersion: 2; effects: StudioEffect[] };
type Span = { clip: StudioClip; start: number; end: number };
const bounded = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const source = (s: Span, at: number) =>
  at <= s.start
    ? s.clip.startMs
    : at >= s.end
      ? s.clip.endMs
      : bounded(s.clip.startMs + (at - s.start) * s.clip.rate, s.clip.startMs, s.clip.endMs);
const output = (s: Span, at: number) => s.start + (at - s.clip.startMs) / s.clip.rate;
// A legacy lens starts on its clip's first encoded picture. The clip
// boundary itself stays on the authored timeline, even between frames.
function localFrameTime(start: number, at: number, fps: number) {
  const first = Math.round((start * fps) / 1000);
  const frame = studioFrameIndex(at, fps);
  // Use the same origin between frames, so scrubbing past a boundary
  // never moves back to the preceding picture. Subtract whole frames
  // first at exact ticks to avoid cancelling fractional milliseconds.
  return frame === studioFrameIndex(at, fps, "ceil")
    ? ((frame - first) * 1000) / fps
    : Math.max(0, at - (first * 1000) / fps);
}

function legacyOffset(c: StudioClip, at: number, fps: number) {
  const ms = (at - c.startMs) / c.rate;
  const tick = (Math.round((ms * fps) / 1000) * 1000) / fps;
  // Restore an exact frame only if the forward conversion reproduces
  // the stored source value. Leave cuts and sub-frame edits untouched.
  if (at === c.startMs || at === c.endMs) return ms;
  return c.startMs + tick * c.rate === at ? tick : ms;
}

function clipSpans(clips: StudioClip[]) {
  let total = 0;
  return clips.map((clip, i) => {
    const start = total;
    total += (clip.endMs - clip.startMs) / clip.rate;
    return { clip, start, end: total, previous: clips[i - 1] };
  });
}

// Clip IDs can already use all 100 characters. Keep a compact project-local
// key for each instance so deleting an earlier clip cannot renumber its effects.
function legacyClipKey(id: string, used: Set<string>) {
  let hash = 0xcbf29ce484222325n;
  for (const ch of id) hash = BigInt.asUintN(64, (hash ^ BigInt(ch.charCodeAt(0))) * 0x100000001b3n);
  const base = hash.toString(36);
  let key = base;
  for (let i = 1; used.has(key); i++) key = `${base}_${i}`;
  used.add(key);
  return key;
}

export function studioTimelineV2(t: StudioTimeline): StudioTimelineV2 {
  if (t.schemaVersion === 2 && t.effects) return { ...t, schemaVersion: 2, effects: t.effects };
  const effects: StudioEffect[] = [];
  const used = new Set<string>();
  const clips = t.clips.map(({ zoom, masks, ...c }) => {
    if (!zoom && !masks?.length) return c;
    const key = legacyClipKey(c.id, used);
    const part = { clipId: c.id, fromMs: c.startMs, toMs: c.endMs };
    if (zoom) {
      const { startMs, endMs, ...params } = zoom;
      const duration = (c.endMs - c.startMs) / c.rate;
      const fromMs = (startMs ?? 0) >= duration ? c.endMs : c.startMs + (startMs ?? 0) * c.rate;
      const toMs = endMs === undefined || endMs >= duration ? c.endMs : Math.min(c.endMs, c.startMs + endMs * c.rate);
      if (fromMs < toMs) {
        const overrun = Math.min(legacyZoomToleranceMs, (endMs ?? duration) - duration);
        effects.push({
          id: `legacy_z_${key}`,
          origin: "legacy",
          kind: "zoom",
          parts: [{ ...part, fromMs, toMs }],
          ...(overrun > 0 && { legacyOverrunMs: overrun }),
          ...params,
        });
      } else if (fromMs >= c.endMs) {
        // Retain the outgoing focus without inventing a positive source interval.
        const { toX, toY, ...focus } = params;
        c.legacyZoomEnd = { ...focus, atMs: c.endMs, x: toX ?? focus.x, y: toY ?? focus.y };
      }
    }
    masks?.forEach((mask, j) => {
      effects.push({ id: `legacy_m_${key}_${j}`, origin: "legacy", extent: "clip", parts: [part], ...mask });
    });
    return c;
  });
  return { ...t, schemaVersion: 2, clips, effects };
}

function indexTimeline(t: StudioTimeline) {
  const clips = clipSpans(t.clips);
  const byId = new Map(clips.map((s) => [s.clip.id, s]));
  const spans: StudioEffectSpan[] = [];
  const masks = new Map<string, StudioEffectSpan[]>();
  const effects = t.effects ?? studioTimelineV2(t).effects;
  for (const effect of effects) {
    const first = effect.parts[0],
      last = effect.parts.at(-1);
    const a = first && byId.get(first.clipId),
      b = last && byId.get(last.clipId);
    if (!first || !last || !a || !b) throw new Error("studio_invalid_timeline");
    const span = { effect, startMs: output(a, first.fromMs), endMs: output(b, last.toMs) };
    spans.push(span);
    if (effect.kind !== "zoom" && effect.enabled !== false)
      for (const part of effect.parts) {
        const arr = masks.get(part.clipId) ?? [];
        arr.push(span);
        masks.set(part.clipId, arr);
      }
  }
  spans.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const zooms = spans.filter((s) => s.effect.kind === "zoom" && s.effect.enabled !== false);
  // Only the original one-lens-per-clip case has a private clock.
  // Independent or spanning lenses continue on the global timeline.
  const legacy = new Map<string, { lookup: number; firstFrame: number; start: number; end: number }>();
  for (const [i, span] of zooms.entries()) {
    const part = span.effect.parts[0];
    if (!part || span.effect.origin !== "legacy" || span.effect.parts.length !== 1) continue;
    const id = part.clipId;
    if (zooms[i - 1]?.effect.parts.at(-1)?.clipId === id || zooms[i + 1]?.effect.parts[0]?.clipId === id) continue;
    const s = byId.get(id);
    if (!s) throw new Error("studio_invalid_timeline");
    legacy.set(id, {
      lookup: span.startMs,
      firstFrame: Math.round((s.start * t.fps) / 1000),
      start: legacyOffset(s.clip, part.fromMs, t.fps),
      end: legacyOffset(s.clip, part.toMs, t.fps),
    });
  }
  return { clips, byId, spans, masks, zooms, legacy };
}
// Timeline values are immutable editor snapshots. No source frames or media are cached.
const cache = new WeakMap<StudioTimeline, ReturnType<typeof indexTimeline>>();
function index(t: StudioTimeline) {
  let view = cache.get(t);
  if (!view) {
    view = indexTimeline(t);
    cache.set(t, view);
  }
  return view;
}
export function studioEffectSpans(t: StudioTimeline) {
  return index(t).spans.slice();
}
// Source packet windows are transient. They broaden protection only during
// playback, analysis and delivery. Never replace the user's editable ranges.
export type StudioPictureWindow = { ms: number; before: number; after: number };

export function studioCoverPoints(t: StudioTimeline, take: string) {
  const clips = new Set(t.clips.filter((c) => c.take === take).map((c) => c.id));
  const points = new Set<number>();
  for (const e of t.effects ?? []) {
    if (e.kind !== "cover" || e.enabled === false) continue;
    const first = e.parts[0],
      last = e.parts.at(-1);
    if (!first || !last || !clips.has(first.clipId)) continue;
    points.add(first.fromMs);
    points.add(last.toMs);
  }
  return [...points].sort((a, b) => a - b);
}

export function studioPictureTimeline(
  t: StudioTimeline,
  take: string,
  windows: readonly StudioPictureWindow[],
): StudioTimeline {
  if (!t.effects) return t;
  const times = new Map(windows.map((w) => [w.ms, w]));
  const order = new Map(t.clips.map((c, i) => [c.id, i]));
  let count = 0;
  const ids = new Set(t.effects.map((e) => e.id));
  let serial = 0;
  const effects = t.effects.flatMap((e): StudioEffect | StudioEffect[] => {
    if (e.kind !== "cover" || e.enabled === false) return e;
    const first = e.parts[0],
      last = e.parts.at(-1);
    if (!first || !last) throw Error("studio_invalid_timeline");
    let i = order.get(first.clipId);
    if (i === undefined || t.clips[i]?.take !== take) return e;
    // On a missing timestamp (offline or still probing), protect the entire
    // contiguous stretch. Never infer a safe duration from the average fps.
    const from = Math.min(first.fromMs, times.get(first.fromMs)?.before ?? 0);
    const to = Math.max(last.toMs, times.get(last.toMs)?.after ?? Infinity);
    if (first.fromMs === from && last.toMs === to) return e;
    // Removing time inside one held picture can leave both sides of
    // the cut showing that picture. Follow forward cuts on this take,
    // stopping at a replay or at the edge of the verified hold.
    while (i > 0) {
      const prev = t.clips[i - 1],
        cur = t.clips[i];
      if (!prev || !cur || prev.take !== take || prev.endMs > cur.startMs || prev.endMs <= from) break;
      i--;
    }
    const parts: StudioEffectPart[] = [];
    for (; i < t.clips.length; i++) {
      const c = t.clips[i];
      if (!c || c.take !== take || c.startMs >= to || c.startMs < (parts.at(-1)?.toMs ?? 0)) break;
      if (++count > 132000) throw Error("studio_invalid_timeline");
      parts.push({ clipId: c.id, fromMs: Math.max(from, c.startMs), toMs: Math.min(to, c.endMs) });
    }
    // Keep separate source intervals valid without changing the saved edit.
    return splitParts(parts, order, t.clips, new Set()).map((group): StudioEffect => {
      let id = e.id;
      if (!group.some((part) => part.clipId === first.clipId)) {
        do {
          id = `hold_${++serial}`;
        } while (ids.has(id));
        ids.add(id);
      }
      return { ...e, id, extent: "range", parts: group };
    });
  });
  return { ...t, effects };
}

export function studioEffectRange(t: StudioTimeline, startMs: number, endMs: number): StudioEffectPart[] {
  const parts: StudioEffectPart[] = [];
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs >= endMs) return parts;
  for (const s of index(t).clips) {
    if (s.start >= endMs) break;
    if (s.end <= startMs) continue;
    const fromMs = source(s, startMs),
      toMs = source(s, endMs);
    if (fromMs < toMs) parts.push({ clipId: s.clip.id, fromMs, toMs });
  }
  return parts;
}
function splitParts(
  parts: StudioEffectPart[],
  clips: Map<string, number>,
  list: StudioClip[],
  copies: ReadonlySet<string>,
) {
  const groups: StudioEffectPart[][] = [];
  let last = -1;
  for (const p of parts) {
    const i = clips.get(p.clipId);
    if (i === undefined) continue;
    const prev = groups.at(-1);
    if (
      i === last + 1 &&
      prev &&
      !copies.has(p.clipId) &&
      !copies.has(list[last]?.id ?? "") &&
      list[last]?.take === list[i]?.take &&
      prev.at(-1)?.toMs === p.fromMs &&
      list[last]?.endMs === p.fromMs &&
      list[i]?.startMs === p.fromMs
    )
      prev.push(p);
    else groups.push([p]);
    last = i;
  }
  return groups;
}

// A split or a sentence cut preserves the left id and creates a new right
// instance. Callers duplicating a non-adjacent clip may pass an explicit origin.
export function studioTimelineEdit(
  t: StudioTimeline,
  clips: StudioClip[],
  origins: ReadonlyMap<string, string> = new Map(),
): StudioTimeline {
  if (!t.effects) return { ...t, clips };
  const old = new Map(t.clips.map((c) => [c.id, c]));
  const order = new Map(clips.map((c, i) => [c.id, i]));
  const derived = new Map<string, StudioClip[]>();
  for (const [i, c] of clips.entries()) {
    let origin = old.get(origins.get(c.id) ?? c.id);
    if (!origin) {
      const left = clips[i - 1];
      const prev = left && old.get(left.id);
      const matches = (o: StudioClip) => o.take === c.take && o.startMs <= c.startMs && o.endMs >= c.endMs;
      origin = prev && matches(prev) ? prev : t.clips.find(matches);
    }
    if (!origin || c.take !== origin.take) continue;
    const list = derived.get(origin.id) ?? [];
    list.push(c);
    derived.set(origin.id, list);
  }
  // An origin can produce non-overlapping pieces (a split or sentence cut)
  // or an overlapping copy. Only the former may continue into the next clip.
  const copies = new Set<string>();
  for (const [id, list] of derived) {
    const original = list.find((c) => c.id === id);
    if (!original) continue;
    for (const c of list) {
      if (c !== original && c.startMs < original.endMs && c.endMs > original.startMs) copies.add(c.id);
    }
  }
  const effects: StudioEffect[] = [];
  const ids = new Set(t.effects.map((e) => e.id));
  let sequence = 0;
  const fresh = () => {
    let id: string;
    do {
      id = `effect_${++sequence}`;
    } while (ids.has(id));
    ids.add(id);
    return id;
  };
  for (const e of t.effects) {
    const all = e.kind !== "zoom" && e.extent === "clip";
    const parts = e.parts
      .flatMap((p) =>
        (derived.get(p.clipId) ?? []).flatMap((c) => {
          const fromMs = all ? c.startMs : Math.max(c.startMs, p.fromMs);
          const toMs = all ? c.endMs : Math.min(c.endMs, p.toMs);
          return fromMs < toMs ? [{ clipId: c.id, fromMs, toMs }] : [];
        }),
      )
      .sort((a, b) => (order.get(a.clipId) ?? 0) - (order.get(b.clipId) ?? 0));
    const groups = splitParts(parts, order, clips, copies);
    const original = groups.find((group) => group.some((p) => old.has(p.clipId))) ?? groups[0];
    for (const group of groups) effects.push({ ...e, id: group === original ? e.id : fresh(), parts: group });
  }
  return {
    ...t,
    clips: clips.map(({ zoom: _z, masks: _m, ...clip }) => {
      if (clip.legacyZoomEnd && clip.legacyZoomEnd.atMs !== clip.endMs) delete clip.legacyZoomEnd;
      if (!clip.cameraCues) return clip;
      return {
        ...clip,
        cameraCues: clip.cameraCues.flatMap((cue) => {
          const fromMs = Math.max(cue.fromMs, clip.startMs),
            toMs = Math.min(cue.toMs, clip.endMs);
          return fromMs < toMs ? [{ ...cue, fromMs, toMs }] : [];
        }),
      };
    }),
    effects,
  };
}

function lastBefore<T>(list: T[], time: number, start: (item: T) => number) {
  let lo = 0,
    hi = list.length;
  while (lo < hi) {
    const i = (lo + hi) >>> 1;
    const item = list[i];
    if (item && start(item) <= time) lo = i + 1;
    else hi = i;
  }
  return lo - 1;
}
export function studioZoomParameters(e: StudioZoomEffect): NonNullable<StudioClip["zoom"]> {
  const { scale, x, y, toX, toY, style } = e;
  return { scale, x, y, toX, toY, style };
}

export function studioCurveAt(t: StudioTimeline, atMs: number) {
  const view = index(t);
  const i = lastBefore(view.zooms, atMs, (s) => s.startMs);
  const span = view.zooms[i];
  if (!span || span.effect.kind !== "zoom" || atMs >= span.endMs) return null;
  // The old easing clock could run just past the cut. Keep the source
  // intersection and the active span above strictly half-open.
  const lastPart =
    span.effect.origin === "legacy" && span.effect.legacyOverrunMs ? span.effect.parts.at(-1) : undefined;
  const overrun =
    lastPart && lastPart.toMs === view.byId.get(lastPart.clipId)?.clip.endMs ? (span.effect.legacyOverrunMs ?? 0) : 0;
  const first = span.effect.parts[0];
  const local = first && view.legacy.get(first.clipId);
  const duration = (local ? local.end - local.start : span.endMs - span.startMs) + overrun;
  const virtual = (s: StudioEffectSpan | undefined): StudioClip | undefined => {
    const part = s?.effect.parts[0];
    const c = part && view.byId.get(part.clipId)?.clip;
    if (!s || s.effect.kind !== "zoom" || !c) return;
    return {
      ...c,
      startMs: 0,
      endMs: s === span ? duration : s.endMs - s.startMs,
      rate: 1,
      zoom: studioZoomParameters(s.effect),
    };
  };
  const current = virtual(span);
  if (!current) return null;
  const connect = (a: StudioEffectSpan | undefined, b: StudioEffectSpan | undefined) => {
    if (!a || !b) return false;
    const last = a.effect.parts.at(-1),
      first = b.effect.parts[0];
    if (!last || !first) return false;
    if (a.effect.origin !== "legacy" || b.effect.origin !== "legacy")
      return a.endMs === b.startMs && last.toMs === first.fromMs;
    if (a.endMs === b.startMs) return true;
    // Only a legacy exit can round short. Test it on the local output
    // clock, without moving either effect's exclusive endpoint.
    const left = view.byId.get(last.clipId),
      right = view.byId.get(first.clipId);
    if (!left || !right || left.end !== right.start || first.fromMs !== right.clip.startMs) return false;
    const { startMs, endMs, rate } = left.clip;
    return last.toMs >= startMs + ((endMs - startMs) / rate - legacyZoomToleranceMs) * rate;
  };
  const prev = view.zooms[i - 1],
    next = view.zooms[i + 1];
  const clip = view.byId.get(current.id);
  const prior = clip?.previous;
  const anchor =
    span.effect.origin === "legacy" && span.startMs === clip?.start && prior?.legacyZoomEnd
      ? { ...prior, zoom: prior.legacyZoomEnd }
      : undefined;
  const plan = studioZoomPlan(
    current,
    t.motion,
    connect(prev, span) ? virtual(prev) : anchor,
    connect(span, next) ? virtual(next) : undefined,
  );
  if (!plan) return null;
  const enter = span.effect.enterMs ?? plan.ease,
    exit = span.effect.exitMs ?? plan.ease;
  const k = Math.min(1, duration / (enter + exit || 1));
  return {
    ...plan,
    start: span.startMs,
    end: span.endMs + overrun,
    enter: enter * k,
    exit: exit * k,
    effect: span.effect,
    clipClock: local && { firstFrame: local.firstFrame, start: local.start, end: local.end + overrun },
  };
}

export function studioFrameAt(t: StudioTimeline, atMs: number) {
  const view = index(t);
  const i = lastBefore(view.clips, atMs, (s) => s.start);
  const s = view.clips[i];
  if (!s || atMs >= s.end || !Number.isFinite(atMs)) return null;
  const ms = source(s, atMs);
  if (!t.effects) {
    const zoom = s.clip.zoom,
      local = localFrameTime(s.start, atMs, t.fps);
    const active = zoom && local >= (zoom.startMs ?? 0) && local < (zoom.endMs ?? Infinity);
    return {
      clip: s.clip,
      ms,
      zoom: active
        ? studioZoomAt(s.clip, local, t.motion, t.clips[i - 1], t.clips[i + 1])
        : studioEvaluateZoom(null, atMs),
    };
  }
  const lens = view.legacy.get(s.clip.id);
  const time = lens ? localFrameTime(s.start, atMs, t.fps) : atMs;
  const plan = lens && (time < lens.start || time >= lens.end) ? null : studioCurveAt(t, lens?.lookup ?? atMs);
  const masks: NonNullable<StudioClip["masks"]> = [];
  const frame = studioFrameIndex(atMs, t.fps);
  const from = (frame * 1000) / t.fps;
  const to = ((frame + 1) * 1000) / t.fps;
  // A cut can put a cover on a different clip within this exposure.
  // Combine the active rectangles once, even across duplicate instances.
  const seen = from < s.start || to > s.end ? new Set<string>() : undefined;
  const first = from < s.start ? lastBefore(view.clips, from, (item) => item.start) : i;
  for (let j = first; j < view.clips.length; j++) {
    const item = view.clips[j];
    if (!item || item.start >= to) break;
    for (const { effect: e, startMs, endMs } of view.masks.get(item.clip.id) ?? []) {
      if (e.kind === "zoom") continue;
      if (e.kind === "cover" ? to <= startMs || from >= endMs : j !== i || atMs < startMs || atMs >= endMs) continue;
      const { x, y, width, height, kind } = e;
      if (kind === "cover" && seen) {
        const key = `${x},${y},${width},${height}`;
        if (seen.has(key)) continue;
        seen.add(key);
      }
      masks.push({ x, y, width, height, kind });
    }
  }
  masks.sort((a, b) => Number(a.kind === "cover") - Number(b.kind === "cover"));
  const clip: StudioClip = {
    ...s.clip,
    camera: studioCameraAt(s.clip, ms),
    zoom: plan ? studioZoomParameters(plan.effect) : undefined,
    masks,
  };
  const zoom = studioEvaluateZoom(plan?.clipClock ? { ...plan, ...plan.clipClock } : plan, time);
  return { clip, ms, zoom: { ...zoom, ...studioCropPoint(s.clip.crop, zoom.x, zoom.y) } };
}

type Area = Pick<Exclude<StudioEffect, StudioZoomEffect>, "x" | "y" | "width" | "height">;
function covers(rect: Area, candidates: Area[]) {
  const right = rect.x + rect.width,
    bottom = rect.y + rect.height;
  const xs = [
    rect.x,
    ...candidates.flatMap((r) => [r.x, r.x + r.width]).filter((x) => x > rect.x && x < right),
    right,
  ].sort((a, b) => a - b);
  const lines = candidates.slice().sort((a, b) => a.y - b.y);
  for (let i = 0; i < xs.length - 1; i++) {
    const a = xs[i],
      b = xs[i + 1];
    if (a === undefined || b === undefined || a === b) continue;
    let y = rect.y;
    for (const r of lines) {
      if (r.y > y) break;
      if (r.x <= a && r.x + r.width >= b) y = Math.max(y, r.y + r.height);
      if (y >= bottom) break;
    }
    if (y < bottom) return false;
  }
  return true;
}

function protectedParts(t: StudioTimeline) {
  const byId = new Map<string, (StudioEffectPart & Area)[]>();
  for (const e of t.effects ?? studioTimelineV2(t).effects) {
    if (e.kind !== "cover" || e.enabled === false) continue;
    for (const p of e.parts) {
      const list = byId.get(p.clipId) ?? [];
      list.push({ ...p, x: e.x, y: e.y, width: e.width, height: e.height });
      byId.set(p.clipId, list);
    }
  }
  return byId;
}

// Prove coverage over surviving source frames, including re-keyed cuts. An
// ambiguous newly introduced instance must preserve every applicable cover.
export function studioProtectionReduced(before: StudioTimeline, after: StudioTimeline) {
  const a = protectedParts(before);
  if (!a.size) return false;
  const b = protectedParts(after);
  const originals = new Map(before.clips.map((c) => [c.id, c]));
  for (const c of after.clips) {
    const original = originals.get(c.id);
    const same = original?.take === c.take ? original : undefined;
    const prior =
      same && same.startMs <= c.startMs && same.endMs >= c.endMs
        ? [same]
        : before.clips.filter((p) => p.take === c.take);
    const next = b.get(c.id) ?? [];
    for (const p of prior)
      for (const rectangle of a.get(p.id) ?? []) {
        const start = Math.max(rectangle.fromMs, c.startMs),
          end = Math.min(rectangle.toMs, c.endMs);
        if (start >= end) continue;
        const candidates = next.filter((q) => q.fromMs < end && q.toMs > start);
        // An extension (e.g. restoring a pre-split revision) inherits covers
        // from the reintroduced frames. Inside the retained interval only the
        // original instance is authoritative, even when this take also replays.
        const retained = same && p !== same ? same : undefined;
        const edges = candidates.flatMap((q) => [q.fromMs, q.toMs]);
        if (retained) edges.push(retained.startMs, retained.endMs);
        const points = [start, ...edges.filter((t) => t > start && t < end)];
        for (const point of points)
          if (
            !(retained && retained.startMs <= point && point < retained.endMs) &&
            !covers(
              rectangle,
              candidates.filter((q) => q.fromMs <= point && point < q.toMs),
            )
          )
            return true;
      }
  }
  return false;
}
