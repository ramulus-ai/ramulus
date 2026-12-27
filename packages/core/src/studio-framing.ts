import type { StudioCamera, StudioClip, StudioCrop, StudioTake, StudioTimeline } from "./studio.ts";
export const studioFullFrame: StudioCrop = { x: 0, y: 0, width: 1, height: 1 };
export function studioCropPixels(width: number, height: number, crop = studioFullFrame) {
  const x = Math.min(width - 2, Math.floor(crop.x * width)),
    y = Math.min(height - 2, Math.floor(crop.y * height));
  const w = Math.max(2, Math.min(width, Math.ceil((crop.x + crop.width) * width)) - x);
  const h = Math.max(2, Math.min(height, Math.ceil((crop.y + crop.height) * height)) - y);
  return { x, y, w, h };
}
// Center the cutout in source pixels. Rounding each scaled frame separately
// would shift the edges between preview, segmentation and export.
export function studioCameraSquare(width: number, height: number, crop?: StudioCrop) {
  const { x, y, w, h } = studioCropPixels(width, height, crop);
  const size = Math.min(w, h);
  return { x: x + Math.floor((w - size) / 2), y: y + Math.floor((h - size) / 2), size };
}
export function studioCropPoint(crop: StudioCrop | undefined, x: number, y: number) {
  return crop
    ? {
        x: Math.max(0, Math.min(1, (x - crop.x) / crop.width)),
        y: Math.max(0, Math.min(1, (y - crop.y) / crop.height)),
      }
    : { x, y };
}
export function studioCameraAt(clip: StudioClip, sourceMs: number) {
  return clip.cameraCues?.find((c) => c.fromMs <= sourceMs && sourceMs < c.toMs)?.camera ?? clip.camera;
}
type CameraSource = Pick<StudioTake, "camera" | "cameraOffsetMs" | "cameraReceipt" | "cameraDurationMs">;

// A chunk receipt and a measured single file both bound the camera clock.
// Older projects without either keep their authored split layout.
export function studioCameraBounded(take: CameraSource) {
  return !!take.cameraReceipt || take.cameraDurationMs !== undefined;
}
export function studioCameraRange(clip: Pick<StudioClip, "startMs" | "endMs">, take: CameraSource) {
  if (!take.camera || take.cameraReceipt?.state === "cancelled") return;
  const offset = take.cameraOffsetMs ?? 0;
  const startMs = Math.max(clip.startMs, offset);
  const endMs = Math.min(
    clip.endMs,
    offset + Math.min(take.cameraReceipt?.durationMs ?? Infinity, take.cameraDurationMs ?? Infinity),
  );
  if (endMs > startMs) return { startMs, endMs };
}

// Camera coverage uses screen time before edits or speed changes.
export function studioCameraCoverage(take: CameraSource & Pick<StudioTake, "durationMs">) {
  if (!studioCameraBounded(take)) return;
  const screenMs = take.durationMs;
  const range = studioCameraRange({ startMs: 0, endMs: screenMs }, take);
  const gaps = [];
  if (!range) gaps.push({ startMs: 0, endMs: screenMs });
  else {
    if (range.startMs > 0) gaps.push({ startMs: 0, endMs: range.startMs });
    if (range.endMs < screenMs) gaps.push({ startMs: range.endMs, endMs: screenMs });
  }
  return { state: take.cameraReceipt?.state ?? "file", screenMs, range: range ?? null, gaps };
}

export function studioCameraChannels(camera: StudioCamera) {
  const gain = 1 + (camera.brightness ?? 0),
    shift = (camera.warmth ?? 0) * 0.25;
  return { red: gain * (1 + shift), green: gain, blue: gain * (1 - shift) };
}
// Comparing with the actual frame timestamp avoids rounding a frame such
// as 31 * 1000 / 30 back down to 30 when mapping it to the editing clock.
export function studioFrameIndex(ms: number, fps: number, edge: "floor" | "ceil" = "floor") {
  const near = Math.round((ms * fps) / 1000);
  const at = (near * 1000) / fps;
  // Subtracting the source in-point can leave a fraction of a nanosecond
  // at an exact frame boundary. Allow only double-precision roundoff for
  // the maximum 24-hour source clock at the slowest (0.25x) rate.
  if (Math.abs(ms - at) <= Number.EPSILON * 86_400_000 * 4) return near;
  return edge === "ceil" ? near + Number(ms > at) : near - Number(ms < at);
}

// A camera switch affects the render plan only. It cannot introduce edits
// into the timeline or alter the user's text, track ids or source ranges.
export function studioCameraSections(
  clip: StudioClip,
  fps: StudioTimeline["fps"],
  priorMs: number,
  take?: CameraSource,
) {
  if (!clip.camera && !clip.cameraCues?.length) return [clip];
  const range = take && studioCameraBounded(take) ? studioCameraRange(clip, take) : clip;
  if (!range) return [{ ...clip, camera: undefined, cameraCues: undefined }];
  if (!clip.cameraCues?.length && range.startMs === clip.startMs && range.endMs === clip.endMs) return [clip];
  // A cue starts on the first presented frame at or after its in-point.
  // Keep the outer clip's cumulative rounding, including a fractional cut.
  const first = Math.round((priorMs * fps) / 1000);
  const last = Math.round(((priorMs + (clip.endMs - clip.startMs) / clip.rate) * fps) / 1000);
  const sourceAt = (n: number) => clip.startMs + ((n * 1000) / fps - priorMs) * clip.rate;
  const boundary = (ms: number) => {
    if (ms === clip.startMs) return first;
    if (ms === clip.endMs) return last;
    const nearest = Math.round(((priorMs + (ms - clip.startMs) / clip.rate) * fps) / 1000);
    return Math.min(last, Math.max(first, nearest + Number(sourceAt(nearest) < ms)));
  };
  const sections: StudioClip[] = [];
  let cursor = first;
  function append(until: number, camera: StudioCamera | undefined) {
    if (until <= cursor) return;
    const startMs = cursor === first ? clip.startMs : sourceAt(cursor);
    const endMs = until === last ? clip.endMs : sourceAt(until);
    sections.push({ ...clip, startMs, endMs, camera, cameraCues: undefined });
    cursor = until;
  }
  const cameraStart = boundary(range.startMs);
  const cameraEnd = boundary(range.endMs);
  append(cameraStart, undefined);
  for (const cue of clip.cameraCues ?? []) {
    const from = Math.max(cameraStart, boundary(cue.fromMs)),
      to = Math.min(cameraEnd, boundary(cue.toMs));
    if (from >= to) continue;
    append(from, clip.camera);
    append(to, cue.camera);
  }
  append(cameraEnd, clip.camera);
  append(last, undefined);
  return sections.length ? sections : [clip];
}
