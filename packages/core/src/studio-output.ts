import { z } from "zod";
import type { StudioTake, StudioTimeline } from "./studio.ts";

// Absent settings preserve the original canvas, CRF and GIF conversion. Settings
// for the inactive format survive a switch, but never affect its encoder.
const resolution = z.enum(["720p", "1080p", "4k"]);
const quality = z.enum(["compact", "balanced", "high"]);
const gifSize = z.literal([480, 800]);
export const StudioOutput = z
  .object({
    resolution: resolution.optional(),
    quality: quality.optional(),
    gifSize: gifSize.optional(),
  })
  .strict();
export type StudioOutput = z.infer<typeof StudioOutput>;

export const StudioOutputCapabilities = z.object({
  formats: z.array(z.enum(["mp4", "gif"])),
  resolutions: z.array(resolution),
  qualities: z.array(quality),
  gifSizes: z.array(gifSize),
  // Bound the actual H.264 canvas rate, including the intermediate for GIF.
  maxPixelsPerSecond: z.number().int().positive(),
});
export type StudioOutputCapabilities = z.infer<typeof StudioOutputCapabilities>;

export const StudioDelivery = z.object({
  version: z.number().int().nonnegative(),
  format: z.enum(["mp4", "gif"]),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  frames: z.number().int().positive(),
  durationMs: z.number().int().positive(),
  fps: z.number().positive(),
  audio: z.boolean(),
  loop: z.boolean(),
  bytes: z.number().int().positive(),
});
export type StudioDelivery = z.infer<typeof StudioDelivery>;

const even = (n: number) => Math.max(2, 2 * Math.floor(n / 2));
const shortSides = { "720p": 720, "1080p": 1080, "4k": 2160 };
const crf = { compact: 23, balanced: 17, high: 14 };

// Preserve the old source cap and even-pixel rounding. A selected tier fits
// source aspect within that tier's landscape or portrait envelope.
function canvasFor(t: StudioTimeline, take: StudioTake) {
  const tier = t.format === "gif" ? undefined : t.output?.resolution;
  const side = tier ? shortSides[tier] : 1080;
  const long = (side * 16) / 9;
  switch (t.aspect) {
    case "16:9":
      return { w: long, h: side };
    case "9:16":
      return { w: side, h: long };
    case "1:1":
      return { w: side, h: side };
    case "source": {
      const scale = Math.min(
        tier ? Infinity : 1,
        (tier ? long : 3840) / Math.max(take.width, take.height),
        (tier ? side : 2160) / Math.min(take.width, take.height),
      );
      return { w: even(take.width * scale), h: even(take.height * scale) };
    }
  }
}

// GIF stores a delay per frame in hundredths of a second. Quantizing absolute
// boundaries yields 8, 9, 8, ... ticks at 12 fps without accumulated drift.
export function studioGifTicks(frame: number) {
  return Math.round((frame * 100) / 12);
}

export function studioOutputPlan(t: StudioTimeline, take: StudioTake) {
  const format = t.format ?? "mp4";
  const gif = format === "gif";
  const canvas = canvasFor(t, take);
  const size = t.output?.gifSize ?? 800;
  const scale = gif ? size / Math.max(canvas.w, canvas.h) : 1;
  const width = Math.max(1, Math.round(canvas.w * scale));
  const height = Math.max(1, Math.round(canvas.h * scale));
  const fps = gif ? 12 : t.fps;
  let ms = 0;
  let editFrames = 0;
  let shortClip: number | undefined;
  for (const [i, c] of t.clips.entries()) {
    ms += (c.endMs - c.startMs) / c.rate;
    const end = Math.round((ms * t.fps) / 1000);
    if (end <= editFrames) shortClip ??= i;
    editFrames = end;
  }
  const frames = Math.round((editFrames * fps) / t.fps);
  const durationMs = gif ? studioGifTicks(frames) * 10 : Math.round((frames * 1000) / fps);
  const mode = gif ? "balanced" : (t.output?.quality ?? "balanced");
  // Heuristic bits per pixel per frame for a screen recording. CRF and GIF
  // delta compression both vary widely with movement, noise and flat areas.
  const pixels = width * height * frames;
  const multiplier = 2 ** ((17 - crf[mode]) / 6);
  const bytes = (bits: number, audioBytesPerMs: number) =>
    Math.ceil(1024 + (pixels * bits * (gif ? 1 : multiplier)) / 8 + (gif ? 0 : audioBytesPerMs * durationMs));
  return {
    requested: {
      format,
      aspect: t.aspect,
      fps: t.fps,
      ...(t.output && { output: { ...t.output } }),
      normalize: t.normalize !== false,
      subtitles: t.subtitles !== false,
    },
    effective: {
      format,
      width,
      height,
      fps,
      frames,
      durationMs,
      loop: gif,
      audio: !gif,
      ...(gif ? { gifSize: size } : { quality: mode, crf: crf[mode], normalize: t.normalize !== false }),
    },
    canvas,
    videoCrf: crf[mode],
    editFrames,
    shortClip,
    upscaled: Math.min(width / take.width, height / take.height) > 1,
    estimatedBytes: { min: bytes(gif ? 0.008 : 0.0006, 1), max: bytes(gif ? 8 : 0.2, 24) },
  };
}
export type StudioOutputPlan = ReturnType<typeof studioOutputPlan>;

export function studioOutputIssue(plan: StudioOutputPlan, caps: StudioOutputCapabilities | undefined, fps120: boolean) {
  const { requested, effective, canvas } = plan;
  if (plan.shortClip !== undefined || !effective.frames) return "studio_clip_too_short";
  if (requested.fps === 120 && !fps120) return "studio_fps_unsupported";
  // Older Hosts only understand the legacy fields. Never drop an advanced
  // selection to make a request fit a less capable Host.
  if (!caps) return requested.output ? "studio_output_unsupported" : undefined;
  if (!caps.formats.includes(effective.format)) return "studio_format_unsupported";
  if (canvas.w * canvas.h * requested.fps > caps.maxPixelsPerSecond) return "studio_output_rate";
  if (effective.format === "gif") {
    if (!caps.gifSizes.includes(requested.output?.gifSize ?? 800)) return "studio_output_unsupported";
  } else if (
    (requested.output?.resolution && !caps.resolutions.includes(requested.output.resolution)) ||
    !caps.qualities.includes(requested.output?.quality ?? "balanced")
  ) {
    return "studio_output_unsupported";
  }
  return undefined;
}
