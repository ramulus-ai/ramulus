import { z } from "zod";
import { StudioClip, StudioTimeline } from "./studio.ts";
import { studioTimelineV2 } from "./studio-effects.ts";

// This allow-list is also the portability boundary. In particular an
// uploaded image, its path, or a recording device is never in the bundle.
const f = StudioTimeline.shape;
const fields = {
  captionStyle: f.captionStyle,
  backdrop: f.backdrop,
  background: f.background,
  shadow: f.shadow,
  radius: f.radius,
  padding: f.padding,
  wallpaperBlur: f.wallpaperBlur,
  motion: f.motion,
  cursorScale: f.cursorScale,
  cursorStyle: f.cursorStyle,
  cursorSmooth: f.cursorSmooth,
  cursorHideIdle: f.cursorHideIdle,
  cursorEffects: f.cursorEffects,
  clickEffect: f.clickEffect,
};
const Style = z.object(fields).strict();
export const StudioStyle = z
  .object({
    version: z.literal(1),
    name: z
      .string()
      .trim()
      .min(1)
      .max(60)
      .regex(/^[^/\\\p{Cc}]+$/u),
    values: Style,
    camera: StudioClip.shape.camera,
    needsWallpaper: z.boolean().optional(),
  })
  .strict();
export type StudioStyle = z.infer<typeof StudioStyle>;
const keys = Object.keys(fields) as (keyof typeof fields)[];
export function studioStyleFrom(t: StudioTimeline, name: string, clip?: StudioClip): StudioStyle {
  return StudioStyle.parse({
    version: 1,
    name,
    values: Object.fromEntries(keys.map((k) => [k, t[k]])),
    camera: clip?.camera,
    needsWallpaper: !!t.wallpaper,
  });
}
export function studioApplyStyle(t: StudioTimeline, style: StudioStyle, wallpaper?: string): StudioTimeline {
  const safe = StudioStyle.parse(style);
  const camera = safe.camera;
  const advanced =
    !!safe.values.captionStyle || !!camera?.crop || camera?.brightness !== undefined || camera?.warmth !== undefined;
  const next: StudioTimeline = advanced ? studioTimelineV2(t) : { ...t };
  for (const k of keys) delete next[k];
  if (!safe.needsWallpaper || !wallpaper) delete next.wallpaper;
  else next.wallpaper = wallpaper;
  return {
    ...next,
    ...safe.values,
    clips: next.clips.map((c) => (safe.camera && c.camera && !c.locked ? { ...c, camera: { ...safe.camera } } : c)),
  };
}
