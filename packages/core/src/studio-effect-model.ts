import { z } from "zod";
import type { StudioClip } from "./studio.ts";

const unit = z.number().min(0).max(1);
const time = z.number().min(0).max(86_400_000);
const key = z.string().regex(/^[A-Za-z0-9_-]{1,100}$/);
export const legacyZoomToleranceMs = 0.001;
const part = z
  .object({ clipId: key, fromMs: time, toMs: time })
  .strict()
  .refine((p) => p.fromMs < p.toMs);
export type StudioEffectPart = z.infer<typeof part>;

const common = {
  id: key,
  origin: z.enum(["manual", "analysis", "legacy"]),
  parts: z.array(part).min(1).max(2000),
  enabled: z.boolean().optional(),
  locked: z.boolean().optional(),
  x: unit,
  y: unit,
};

export const StudioEffect = z.discriminatedUnion("kind", [
  z
    .object({
      ...common,
      kind: z.literal("zoom"),
      scale: z.number().min(1).max(6),
      toX: unit.optional(),
      toY: unit.optional(),
      style: z.enum(["classic", "loupe", "instant"]).optional(),
      enterMs: time.optional(),
      exitMs: time.optional(),
      legacyOverrunMs: z.number().positive().max(legacyZoomToleranceMs).optional(),
    })
    .strict(),
  z
    .object({
      ...common,
      kind: z.enum(["cover", "highlight"]),
      extent: z.enum(["range", "clip"]),
      width: unit.positive(),
      height: unit.positive(),
    })
    .strict()
    .refine((m) => m.x + m.width <= 1.000001 && m.y + m.height <= 1.000001),
]);
export type StudioEffect = z.infer<typeof StudioEffect>;
export type StudioZoomEffect = Extract<StudioEffect, { kind: "zoom" }>;

type Track = { clips: StudioClip[]; schemaVersion?: 2 | undefined; effects?: StudioEffect[] | undefined };

export function validStudioEffects(t: Track) {
  if (t.schemaVersion === undefined) return t.effects === undefined;
  if (!t.effects || t.clips.some((c) => c.zoom !== undefined || c.masks !== undefined)) return false;
  const index = new Map(t.clips.map((c, i) => [c.id, i]));
  const ids = new Set<string>();
  const edges = new Map<string, { at: number; zoom: number; mask: number }[]>();
  for (const e of t.effects) {
    if (ids.has(e.id)) return false;
    ids.add(e.id);
    let last: number | undefined;
    let prev: StudioEffectPart | undefined;
    for (const p of e.parts) {
      const i = index.get(p.clipId);
      if (i === undefined) return false;
      const c = t.clips[i];
      if (!c || p.fromMs < c.startMs || p.toMs > c.endMs) return false;
      if (e.kind !== "zoom" && e.extent === "clip" && (c.startMs !== p.fromMs || c.endMs !== p.toMs)) return false;
      if (
        last !== undefined &&
        (i !== last + 1 ||
          t.clips[last]?.take !== c.take ||
          prev?.toMs !== p.fromMs ||
          c.startMs !== p.fromMs ||
          t.clips[last]?.endMs !== prev.toMs)
      )
        return false;
      last = i;
      prev = p;
      const list = edges.get(p.clipId) ?? [];
      const zoom = e.kind === "zoom" ? 1 : 0;
      list.push({ at: p.fromMs, zoom, mask: 1 - zoom }, { at: p.toMs, zoom: -zoom, mask: zoom - 1 });
      edges.set(p.clipId, list);
    }
  }
  for (const list of edges.values()) {
    let zoom = 0,
      mask = 0;
    // End is exclusive, including when two distinct effects touch.
    for (const e of list.sort((a, b) => a.at - b.at || a.zoom + a.mask - (b.zoom + b.mask))) {
      zoom += e.zoom;
      mask += e.mask;
      if (zoom > 1 || mask > 32) return false;
    }
  }
  return true;
}
