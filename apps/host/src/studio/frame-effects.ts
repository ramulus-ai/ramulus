import {
  type StudioClip,
  type StudioEffectSpan,
  type StudioTimeline,
  studioCurveAt,
  studioEffectSpans,
  studioFrameIndex,
  studioGifTicks,
  studioZoomPlan,
} from "@ramulus/core";

type Curve = NonNullable<ReturnType<typeof studioZoomPlan>> & { enter?: number | undefined; exit?: number | undefined };
export type StudioRenderCurve = { x: string; y: string; progress: string; delta: string };

// Expressions use the original clip clock, even across cuts. A group of
// independent zooms does not create audio, subtitle or video segments.
function expression(curve: Curve, fps: number, offset: number) {
  const { ease, instant, entering, exiting, blend } = curve;
  // Rebase whole-millisecond boundaries once. Adding a large offset to every
  // fractional frame before subtracting it again can move a zoompan crop by
  // one pixel after a legacy upgrade. Keep the global clock across a seam
  // or a fractional boundary to avoid rounding the inclusive/exclusive edges.
  const origin = curve.start >= offset && [offset, curve.start, curve.end].every(Number.isSafeInteger) ? offset : 0;
  const start = curve.start - origin,
    end = curve.end - origin;
  const enter = curve.enter ?? ease,
    exit = curve.exit ?? ease;
  // Match the preview clock at fractional boundaries. Adding two rounded
  // frame times can turn an exclusive out point into one extra picture.
  const first = Math.round(((offset - origin) * fps) / 1000);
  const now = `((on+${first})*1000/${fps})`;
  const smooth = (v: string) => `(0.5-0.5*cos(PI*clip(${v},0,1)))`;
  const active = `(gte(${now},${start})*lt(${now},${end}))`;
  const up = entering && enter > 0 ? `(${now}-${start})/${enter}` : "1";
  const down = exiting && exit > 0 ? `(${end}-${now})/${exit}` : "1";
  const progress = instant ? active : `(${active}*${smooth(`min(${up},${down})`)})`;
  const axis = (from: number, at: number, to: number) => {
    const move = blend && from !== at ? `+${at - from}*${smooth(`(${now}-${start})/${blend}`)}` : "";
    const pan = to !== at ? `+${to - at}*${smooth(`(${now}-${start + blend})/${end - start - blend}`)}` : "";
    return `(${active}*(${move ? from : at}${move}${pan}))`;
  };
  return {
    x: axis(curve.fromX, curve.x, curve.toX),
    y: axis(curve.fromY, curve.y, curve.toY),
    progress,
    delta: `(${curve.scale - 1}*${progress})`,
  };
}
function sum(list: string[]): string {
  if (!list.length) return "0";
  if (list.length === 1) return list[0] ?? "0";
  const mid = list.length >> 1;
  return `(${sum(list.slice(0, mid))}+${sum(list.slice(mid))})`;
}
function combine(items: StudioRenderCurve[]): StudioRenderCurve {
  return {
    x: sum(items.map((z) => z.x)),
    y: sum(items.map((z) => z.y)),
    progress: sum(items.map((z) => z.progress)),
    delta: sum(items.map((z) => z.delta)),
  };
}
type Source = {
  clip: StudioClip;
  authored: StudioClip;
  startMs: number;
  frames: number;
  clipIndex: number;
  frameOffset: number;
};
type Mask = NonNullable<StudioClip["masks"]>[number];

// Project onto the actual centisecond display windows, including a cut
// inside one GIF frame. A fixed guard in editing frames both misses cuts
// and hides unrelated footage in the adjacent GIF frames.
function gifBoundary(ms: number, edge: "floor" | "ceil") {
  const nearest = Math.round((ms * 12) / 1000);
  const at = studioGifTicks(nearest) * 10;
  const offset = edge === "ceil" ? Number(at < ms) : -Number(at > ms);
  return studioGifTicks(nearest + offset) * 10;
}

function drawMask(m: Mask, when?: string) {
  const cover = m.kind === "cover";
  // Match the preview's outward rounding and one decoded pixel of
  // resampling margin on *both* sides. Use the actual decoded dimensions.
  const pad = Number(cover);
  const x = `max(0,floor(iw*${m.x})-${pad})`;
  const y = `max(0,floor(ih*${m.y})-${pad})`;
  const w = `min(iw,ceil(iw*${m.x + m.width})+${pad})-x`;
  const h = `min(ih,ceil(ih*${m.y + m.height})+${pad})-y`;
  const enable = when ? `:enable='${when}'` : "";
  return `drawbox=x='${x}':y='${y}':w='${w}':h='${h}':color=${cover ? "black" : "0xFFCE60"}:t=${cover ? "fill" : 4}${enable}`;
}

export function studioRenderEffects(
  t: StudioTimeline,
  segment: Source,
  gifRanges?: ReadonlyMap<string, StudioEffectSpan>,
) {
  const { clip, frames } = segment;
  const fps = t.fps;
  const startFrame = Math.round((segment.startMs * fps) / 1000);
  const classic: StudioRenderCurve[] = [];
  const lenses = new Map<number, StudioRenderCurve[]>();
  const sourceCovers: string[] = [];
  const covers: string[] = [];
  const highlights: string[] = [];
  const focus: NonNullable<StudioClip["zoom"]>[] = [];
  const add = (curve: Curve, loupe: boolean, offset: number) => {
    const entry = expression(curve, fps, offset);
    if (clip.crop) {
      const { x, y, width, height } = clip.crop;
      entry.x = `clip((${entry.x}-${x})/${width},0,1)`;
      entry.y = `clip((${entry.y}-${y})/${height},0,1)`;
    }
    if (loupe) {
      const group = lenses.get(curve.scale) ?? [];
      group.push(entry);
      lenses.set(curve.scale, group);
    } else classic.push(entry);
  };
  if (!t.effects) {
    // A camera boundary only partitions the picture. Legacy zoom times
    // and matching neighbours still refer to the original timeline cut.
    const i = segment.clipIndex;
    const { authored } = segment;
    const curve = studioZoomPlan(authored, t.motion, t.clips[i - 1], t.clips[i + 1]);
    if (curve && authored.zoom) {
      add(curve, authored.zoom.style === "loupe", (segment.frameOffset * 1000) / fps);
      focus.push(authored.zoom);
    }
  }
  for (const span of studioEffectSpans(t)) {
    const { effect: e, startMs, endMs } = span;
    if (e.enabled === false) continue;
    const part = e.parts.find((p) => p.clipId === clip.id);
    if (e.kind === "zoom") {
      if (!t.effects || !part) continue;
      const curve = studioCurveAt(t, startMs);
      if (!curve) throw new Error("studio_invalid_timeline");
      const local = curve.clipClock;
      const offset = startFrame - (local?.firstFrame ?? 0);
      add(local ? { ...curve, ...local } : curve, e.style === "loupe", (offset * 1000) / fps);
      focus.push(e);
      continue;
    }
    const cover = e.kind === "cover";
    if (!part && !cover) continue;
    // Compare each clock to the authored interval independently. Rounding
    // an already expanded source hold to GIF ticks hides the next picture
    // even when the GIF samples it after the hold has ended.
    const gif = cover && t.format === "gif" ? (gifRanges?.get(e.id) ?? span) : undefined;
    const fromMs = gif ? Math.min(startMs, gifBoundary(gif.startMs, "floor")) : startMs;
    const toMs = gif ? Math.max(endMs, gifBoundary(gif.endMs, "ceil")) : endMs;
    const from = studioFrameIndex(fromMs, fps, cover ? "floor" : "ceil") - startFrame;
    const to = studioFrameIndex(toMs, fps, "ceil") - startFrame;

    // fps and tpad can present one decoded picture several times. Redact
    // that picture on its input clock as well as checking each output
    // window. Preroll can have negative PTS after a seek or camera switch.
    if (cover && part && (from > 0 || to < frames)) {
      // A sub-frame cover also protects a picture already on screen at
      // the in-point. Project back to that picture before fps duplicates
      // it. Allow for microsecond seek rounding at a fractional cut.
      const start = (part.fromMs <= clip.startMs ? 0 : part.fromMs) / 1000 - clip.startMs / 1000 - 0.000001;
      // Compare exclusive out-points on the same microsecond time base
      // as the probed PTS. Subtracting a nonzero in-point in floating
      // point can otherwise include the next picture and all its copies.
      const endUs = Math.round((part.toMs - clip.startMs) * 1000);
      sourceCovers.push(drawMask(e, `gte(t,${start})*lt(round(t*1000000),${endUs})`));
    }
    if (from >= frames || to <= 0) continue;
    const when = from <= 0 && to >= frames ? undefined : `between(n,${Math.max(0, from)},${Math.min(to, frames) - 1})`;
    (cover ? covers : highlights).push(drawMask(e, when));
  }
  return {
    sourceCovers,
    covers,
    highlights,
    focus,
    classic: classic.length ? combine(classic) : undefined,
    lenses: [...lenses.entries()].map(([scale, list]) => ({ scale, curve: combine(list) })),
    progress: sum([...classic, ...[...lenses.values()].flat()].map((z) => z.progress)),
  };
}
