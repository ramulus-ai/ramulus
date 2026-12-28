import { z } from "zod";
import type { ComputerTarget } from "./computer.ts";
import type { StudioClip, StudioFrameRate, StudioTake, StudioTimeline } from "./studio.ts";

export const StudioCursorTarget = z.enum(["window", "display", "region"]);
export type StudioCursorTarget = z.infer<typeof StudioCursorTarget>;

// A missing list identifies the original window-only protocol. An explicit
// empty list is authoritative, even if a cached legacy flag is still true.
export function studioCursorAllowed(
  caps: { separateCursorTargets?: StudioCursorTarget[] | undefined; cursorEvents?: boolean | undefined },
  source: StudioCursorTarget,
) {
  return caps.separateCursorTargets?.includes(source) ?? (source === "window" && caps.cursorEvents === true);
}

// Keep only identity and geometry. In particular a window title is never
// needed to bind a paused take to the source confirmed by the operator.
export const StudioInputSource = z
  .object({
    kind: z.enum(["window", "display"]),
    windowId: z.number().int().nullable(),
    pid: z.number().int().nullable(),
    displayId: z.number().int().nullable(),
    geometryEpoch: z.number().int().nonnegative(),
    pixelScale: z.number().positive().nullable(),
    x: z.number(),
    y: z.number(),
    width: z.number().positive(),
    height: z.number().positive(),
  })
  .strict();
export function studioInputSource(target: ComputerTarget): z.infer<typeof StudioInputSource> {
  const {
    kind,
    windowId,
    pid,
    displayId,
    geometryEpoch,
    pixelScale,
    bounds: { x, y, width, height },
  } = target;
  return {
    kind,
    windowId: windowId ?? null,
    pid: pid ?? null,
    displayId: displayId ?? null,
    geometryEpoch,
    pixelScale: pixelScale ?? null,
    x,
    y,
    width,
    height,
  };
}
export function studioInputMatches(confirmed: z.infer<typeof StudioInputSource>, target: ComputerTarget) {
  const actual = studioInputSource(target);
  return (
    target.onCurrentSpace !== false && StudioInputSource.keyof().options.every((key) => confirmed[key] === actual[key])
  );
}

const shortcutLabels = { save: "⌘S", undo: "⌘Z", redo: "⇧⌘Z" } as const;
const shortcut = z
  .object({
    ms: z.number().int().nonnegative(),
    endMs: z.number().int().positive().max(86_400_000),
    action: z.enum(["save", "undo", "redo"]),
  })
  .strict()
  .refine(({ ms, endMs }) => endMs > ms && endMs - ms <= 900);
export const StudioShortcuts = z
  .array(shortcut)
  .max(4096)
  .refine((a) => a.every((s, i) => s.ms >= (a[i - 1]?.endMs ?? 0)));

// Never extend a hint beyond the last verified safe source sample. A frame
// must fit entirely inside the interval. Exclude clipped-out key presses.
export function studioShortcutFrames(
  take: Pick<StudioTake, "shortcuts">,
  clip: StudioClip,
  fps: StudioFrameRate,
  timeline?: StudioTimeline,
) {
  if (!clip.showShortcuts || !take.shortcuts || clip.masks?.some((m) => m.kind === "cover")) return [];
  const frame = (ms: number) => ((ms - clip.startMs) * fps) / (1000 * clip.rate);
  return take.shortcuts.flatMap((s) => {
    if (s.ms < clip.startMs || s.ms >= clip.endMs) return [];
    if (
      timeline?.effects?.some(
        (e) =>
          e.kind === "cover" &&
          e.enabled !== false &&
          e.parts.some((p) => p.clipId === clip.id && p.fromMs < s.endMs && s.ms < p.toMs),
      )
    )
      return [];
    const from = Math.ceil(frame(s.ms));
    const to = Math.floor(frame(Math.min(s.endMs, clip.endMs)));
    return from < to ? [{ from, to, label: shortcutLabels[s.action] }] : [];
  });
}
