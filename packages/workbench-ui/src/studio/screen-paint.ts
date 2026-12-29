import type { StudioClip, StudioTimeline, studioLoupeFrame } from "@ramulus/core";

type Masks = NonNullable<StudioClip["masks"]>;
type Lens = ReturnType<typeof studioLoupeFrame>;

export function hasScreenCover(timeline: StudioTimeline) {
  return (
    timeline.effects?.some((e) => e.kind === "cover" && e.enabled !== false) ||
    timeline.clips.some((c) => c.masks?.some((m) => m.kind === "cover"))
  );
}

function context(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext("2d");
  if (!ctx || ctx.isContextLost?.()) throw Error("studio_preview_unavailable");
  return ctx;
}

export function coverBounds(mask: Masks[number], w: number, h: number) {
  const left = Math.floor(mask.x * w) - 1,
    top = Math.floor(mask.y * h) - 1;
  const right = Math.ceil((mask.x + mask.width) * w) + 1,
    bottom = Math.ceil((mask.y + mask.height) * h) + 1;
  return { left, top, right, bottom };
}

// Only the private scratch buffer receives unprotected pixels. Paint at decoded
// resolution, rounding outwards with a resampling margin before scaling or cropping.
export function protectScreen(video: HTMLVideoElement, buffer: HTMLCanvasElement, masks: Masks) {
  const w = video.videoWidth,
    h = video.videoHeight;
  if (!w || !h) throw Error("studio_preview_unavailable");
  if (buffer.width !== w || buffer.height !== h) {
    buffer.width = w;
    buffer.height = h;
  }
  const ctx = context(buffer);
  ctx.drawImage(video, 0, 0);
  ctx.fillStyle = "black";
  for (const mask of masks) {
    if (mask.kind !== "cover") continue;
    const { left, top, right, bottom } = coverBounds(mask, w, h);
    if (!(right > left && bottom > top)) throw Error("studio_preview_unavailable");
    ctx.fillRect(left, top, right - left, bottom - top);
  }
  if (ctx.isContextLost?.()) throw Error("studio_preview_unavailable");
  return buffer;
}

export function showScreen(buffer: HTMLCanvasElement, canvas: HTMLCanvasElement) {
  if (buffer.width !== canvas.width || buffer.height !== canvas.height) {
    canvas.width = buffer.width;
    canvas.height = buffer.height;
  }
  context(canvas).drawImage(buffer, 0, 0);
}

export function paintLoupe(
  source: HTMLVideoElement | HTMLCanvasElement,
  canvas: HTMLCanvasElement,
  lens: Lens,
  take: { width: number; height: number },
  masks: Masks,
) {
  const { x, y, size } = lens.crop;
  if (size < 1) throw Error("studio_preview_unavailable");
  const ctx = context(canvas);
  const dx = ("videoWidth" in source ? source.videoWidth : source.width) / take.width;
  const dy = ("videoHeight" in source ? source.videoHeight : source.height) / take.height;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(source, x * dx, y * dy, size * dx, size * dy, 0, 0, canvas.width, canvas.height);
  for (const mask of masks) {
    if (mask.kind !== "highlight") continue;
    ctx.strokeStyle = "gold";
    ctx.lineWidth = 4;
    ctx.strokeRect(
      ((mask.x * take.width - x) / size) * canvas.width,
      ((mask.y * take.height - y) / size) * canvas.height,
      ((mask.width * take.width) / size) * canvas.width,
      ((mask.height * take.height) / size) * canvas.height,
    );
  }
  // Keep covers above highlight strokes even inside the magnifier.
  ctx.fillStyle = "black";
  for (const mask of masks) {
    if (mask.kind !== "cover") continue;
    const left = Math.floor(((mask.x * take.width - x) / size) * canvas.width);
    const top = Math.floor(((mask.y * take.height - y) / size) * canvas.height);
    const right = Math.ceil((((mask.x + mask.width) * take.width - x) / size) * canvas.width);
    const bottom = Math.ceil((((mask.y + mask.height) * take.height - y) / size) * canvas.height);
    ctx.fillRect(left, top, right - left, bottom - top);
  }
  if (ctx.isContextLost?.()) throw Error("studio_preview_unavailable");
}
