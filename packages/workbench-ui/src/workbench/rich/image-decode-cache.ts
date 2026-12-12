// Bounded decoded-image registry & offscreen pre-decoder shared by ImageStage, MediaPreview,
// ImageLightbox, FileView, InlineImage, and DocumentPreview so warm/prefetched images render
// on Frame 0 at exact natural dimensions with zero opacity-0 blink or redundant browser re-decode.
import { mediaUrlPool } from "./media-pool.ts";
import { getPreparedImageBlobSync, isSvgBlob, prepareImageBlobForImg } from "./svg-utils.ts";

export interface ImageDimensions {
  width: number;
  height: number;
}

const MAX_DECODED_ENTRIES = 192;
const decodedEntries = new Map<string, ImageDimensions | null>();
const inFlightDecodes = new Map<string, Promise<ImageDimensions | null>>();

function touchDecoded(src: string, dim: ImageDimensions | null): void {
  if (!src) return;
  const existing = decodedEntries.get(src);
  const nextDim = dim && dim.width > 0 && dim.height > 0 ? dim : (existing ?? null);
  if (decodedEntries.has(src)) decodedEntries.delete(src);
  decodedEntries.set(src, nextDim);
  while (decodedEntries.size > MAX_DECODED_ENTRIES) {
    const oldest = decodedEntries.keys().next().value;
    if (oldest === undefined) break;
    decodedEntries.delete(oldest);
  }
}

export function isUrlDecoded(src: string | null | undefined): boolean {
  if (!src) return false;
  return decodedEntries.has(src);
}

export function getCachedImageDim(src: string | null | undefined): ImageDimensions | null {
  if (!src) return null;
  return decodedEntries.get(src) ?? null;
}

export function markUrlDecoded(src: string | null | undefined, dim?: ImageDimensions | null): void {
  if (!src) return;
  touchDecoded(src, dim ?? null);
}

export function forgetDecodedImageUrl(src: string | null | undefined): void {
  if (!src) return;
  decodedEntries.delete(src);
  inFlightDecodes.delete(src);
}

mediaUrlPool.onDrop((url) => {
  forgetDecodedImageUrl(url);
});

export function clearDecodedImageCacheForTest(): void {
  decodedEntries.clear();
  inFlightDecodes.clear();
}

/**
 * Decodes an image URL offscreen once and records both decoded status and natural dimensions.
 * Deduplicates concurrent callers for the same URL and safely degrades in non-browser/test DOMs.
 */
export function predecodeImageUrl(src: string, signal?: AbortSignal): Promise<ImageDimensions | null> {
  if (!src) return Promise.resolve(null);
  if (decodedEntries.has(src)) {
    return Promise.resolve(decodedEntries.get(src) ?? null);
  }
  if (signal?.aborted) return Promise.resolve(null);
  if (typeof Image === "undefined") return Promise.resolve(null);

  let task = inFlightDecodes.get(src);
  if (!task) {
    task = new Promise<ImageDimensions | null>((resolve) => {
      const img = new Image();
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        inFlightDecodes.delete(src);
        if (!ok) {
          resolve(null);
          return;
        }
        const dim =
          img.naturalWidth > 0 && img.naturalHeight > 0 ? { width: img.naturalWidth, height: img.naturalHeight } : null;
        touchDecoded(src, dim);
        resolve(dim);
      };

      img.decoding = "async";
      img.onload = () => {
        if (typeof img.decode === "function") {
          void img
            .decode()
            .then(() => finish(true))
            .catch(() => finish(img.naturalWidth > 0));
        } else {
          finish(true);
        }
      };
      img.onerror = () => finish(false);
      img.src = src;

      if (img.complete && img.naturalWidth > 0) {
        if (typeof img.decode === "function") {
          void img
            .decode()
            .then(() => finish(true))
            .catch(() => finish(true));
        } else {
          finish(true);
        }
      }
    });
    inFlightDecodes.set(src, task);
  }

  if (!signal) return task;
  return new Promise<ImageDimensions | null>((resolve) => {
    const onAbort = () => resolve(null);
    signal.addEventListener("abort", onAbort, { once: true });
    void task.then((dim) => {
      signal.removeEventListener("abort", onAbort);
      resolve(signal.aborted ? null : dim);
    });
  });
}

/**
 * Normalizes (if SVG), leases into `mediaUrlPool`, pre-decodes offscreen, and releases into
 * the pool's 30s warm grace window so switching to an adjacent image renders on Frame 0.
 */
export async function warmPreviewImageBlob(
  scopeKey: string,
  key: string,
  blob: Blob,
  signal?: AbortSignal,
): Promise<string | null> {
  if (signal?.aborted) return null;
  const syncPrepared = getPreparedImageBlobSync(blob);
  const prepared = syncPrepared ?? (isSvgBlob(blob) ? await prepareImageBlobForImg(blob).catch(() => blob) : blob);
  if (signal?.aborted) return null;
  const url = mediaUrlPool.acquire(scopeKey, key, prepared);
  try {
    await predecodeImageUrl(url, signal);
    return signal?.aborted ? null : url;
  } finally {
    mediaUrlPool.release(url);
  }
}
