// Bounded decoded-image registry & offscreen pre-decoder shared by ImageStage, MediaPreview,
// ImageLightbox, FileView, InlineImage, and DocumentPreview so warm/prefetched images render
// on Frame 0 at exact natural dimensions with zero opacity-0 blink or redundant browser re-decode.
import { probeImageDimensionsFromBytes } from "@ramulus/core";
import { mediaUrlPool } from "./media-pool.ts";
import { getPreparedImageBlobSync, isSvgBlob, prepareImageBlobForImg } from "./svg-utils.ts";

export interface ImageDimensions {
  width: number;
  height: number;
}

const HEADER_BYTES = 64 * 1024;
const MAX_ADJACENT_IMAGES = 4;
let adjacentBytes = 0;
let adjacentReads = 0;
let adjacentImages = 0;
let adjacentPixels = 0;

// The PNG animation control chunk must precede IDAT. A truncated header
// (e.g. a large color profile) cannot establish that this is a still image.
function isStillPng(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 41 || view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452) return false; // IHDR
  for (let offset = 33; offset + 8 <= bytes.length; offset += 12 + view.getUint32(offset)) {
    const type = view.getUint32(offset + 4);
    if (type === 0x6163544c) return false; // acTL
    if (type === 0x49444154) return true; // IDAT
  }
  return false;
}

/**
 * Only speculate on bounded still rasters. Keep the original in the normal
 * resource cache for explicit display, including vectors and animations.
 * Both file panes and gallery neighbors reserve pixels before creating a URL
 * or Image. Unknown dimensions never trigger a trial decode.
 */
export async function warmAdjacentImage(
  source: Blob | { size: number; load: () => Promise<Blob | void> },
  signal: AbortSignal,
  warm: (blob: Blob) => Promise<unknown>,
  fallbackMime?: string,
): Promise<void> {
  const cold = !(source instanceof Blob);
  const limit = (typeof window !== "undefined" && window.innerWidth < 720 ? 8 : 16) * 1024 * 1024;
  let bytesHeld = source.size;
  if (signal.aborted || !Number.isSafeInteger(bytesHeld) || bytesHeld <= 0 || adjacentBytes + bytesHeld > limit) return;
  if (cold && adjacentReads >= 2) return;
  if (cold) adjacentReads++;
  adjacentBytes += bytesHeld;
  let inspecting = false;
  let reserved = 0;
  try {
    const blob = source instanceof Blob ? source : await source.load();
    if (!blob || signal.aborted || adjacentImages >= MAX_ADJACENT_IMAGES) return;
    if (!Number.isSafeInteger(blob.size) || blob.size <= 0 || adjacentBytes - bytesHeld + blob.size > limit) return;
    adjacentBytes += blob.size - bytesHeld;
    bytesHeld = blob.size;
    const mime = blob.type.split(";", 1)[0] || fallbackMime;
    if (mime !== "image/png" && mime !== "image/jpeg" && mime !== "image/webp") return;
    adjacentImages++;
    inspecting = true;
    const bytes = new Uint8Array(await blob.slice(0, HEADER_BYTES).arrayBuffer());
    if (signal.aborted) return;
    const dim = probeImageDimensionsFromBytes(bytes, mime);
    if (!dim || (mime === "image/png" && !isStillPng(bytes))) return;
    // Extended WebP (VP8X) declares animation in bit 1 of its feature flags.
    if (mime === "image/webp" && bytes[15] === 0x58 && ((bytes[20] ?? 0) & 2) !== 0) return;
    const pixels = dim.width * dim.height;
    const budget = typeof window !== "undefined" && window.innerWidth < 720 ? 6_000_000 : 12_000_000;
    if (adjacentPixels + pixels > budget) return;
    adjacentPixels += pixels;
    reserved = pixels;
    await warm(blob);
  } catch {
    // A failed header read or speculative decode must not affect navigation.
  } finally {
    adjacentPixels -= reserved;
    if (inspecting) adjacentImages--;
    adjacentBytes -= bytesHeld;
    if (cold) adjacentReads--;
  }
}

const MAX_DECODED_ENTRIES = 192;
const MAX_DECODED_URL_CHARS = 4 * 1024 * 1024;
const decodedEntries = new Map<string, ImageDimensions | null>();
interface DecodeFlight {
  promise: Promise<ImageDimensions | null>;
  abort: AbortController;
  readers: number;
}
const inFlightDecodes = new Map<string, DecodeFlight>();
let decodedUrlChars = 0;

function removeDecoded(src: string): void {
  if (decodedEntries.delete(src)) decodedUrlChars -= src.length;
}

function touchDecoded(src: string, dim: ImageDimensions | null): void {
  if (!src || src.length > MAX_DECODED_URL_CHARS) return;
  const existing = decodedEntries.get(src);
  const nextDim = dim && dim.width > 0 && dim.height > 0 ? dim : (existing ?? null);
  removeDecoded(src);
  decodedEntries.set(src, nextDim);
  decodedUrlChars += src.length;
  while (decodedEntries.size > MAX_DECODED_ENTRIES || decodedUrlChars > MAX_DECODED_URL_CHARS) {
    const oldest = decodedEntries.keys().next().value;
    if (oldest === undefined) break;
    removeDecoded(oldest);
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
  removeDecoded(src);
  const flight = inFlightDecodes.get(src);
  inFlightDecodes.delete(src);
  flight?.abort.abort();
}

mediaUrlPool.onDrop((url) => {
  forgetDecodedImageUrl(url);
});

export function clearDecodedImageCacheForTest(): void {
  decodedEntries.clear();
  decodedUrlChars = 0;
  for (const src of inFlightDecodes.keys()) forgetDecodedImageUrl(src);
}

function decodeOffscreen(src: string, signal: AbortSignal): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    if (signal.aborted) return resolve(null);
    let settled = false;
    const cancel = () => {
      finish(false);
      img.removeAttribute?.("src");
    };
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", cancel);
      img.onload = null;
      img.onerror = null;
      resolve(ok ? img : null);
    };
    const decode = () => {
      if (!img.onload) return;
      img.onload = null;
      if (typeof img.decode !== "function") {
        finish(true);
        return;
      }
      try {
        void img.decode().then(
          () => finish(true),
          () => finish(img.naturalWidth > 0),
        );
      } catch {
        finish(img.naturalWidth > 0);
      }
    };
    img.decoding = "async";
    img.onload = decode;
    img.onerror = () => finish(false);
    if (signal.aborted) return finish(false);
    signal.addEventListener("abort", cancel, { once: true });
    img.src = src;
    if (img.complete && img.naturalWidth > 0) decode();
  });
}

/**
 * Decodes an image URL offscreen once and records both decoded status and natural dimensions.
 * Deduplicates concurrent callers for the same URL and safely degrades in non-browser/test DOMs.
 */
export function predecodeImageUrl(src: string, signal?: AbortSignal): Promise<ImageDimensions | null> {
  if (!src || signal?.aborted) return Promise.resolve(null);
  if (decodedEntries.has(src)) {
    return Promise.resolve(decodedEntries.get(src) ?? null);
  }
  if (typeof Image === "undefined") return Promise.resolve(null);

  const existing = inFlightDecodes.get(src);
  if (existing) return joinDecode(src, existing, signal);

  // Install the flight and its first waiter before Image construction or src
  // assignment can synchronously re-enter, retire the URL or abort the reader.
  let complete!: (dim: ImageDimensions | null) => void;
  const promise = new Promise<ImageDimensions | null>((resolve) => {
    complete = resolve;
  });
  const flight = { promise, abort: new AbortController(), readers: 0 };
  inFlightDecodes.set(src, flight);
  const result = joinDecode(src, flight, signal);
  const leased = mediaUrlPool.retainUrl(src);
  void decodeOffscreen(src, flight.abort.signal)
    .catch(() => null)
    .then((img) => {
      const current = inFlightDecodes.get(src) === flight;
      if (current) inFlightDecodes.delete(src);
      let dim: ImageDimensions | null = null;
      if (current && img) {
        if (img.naturalWidth > 0 && img.naturalHeight > 0) dim = { width: img.naturalWidth, height: img.naturalHeight };
        touchDecoded(src, dim);
      }
      if (leased) mediaUrlPool.release(src, !current || !img);
      complete(dim);
    });
  return result;
}

function joinDecode(src: string, flight: DecodeFlight, signal?: AbortSignal) {
  flight.readers++;
  if (!signal) return flight.promise;
  return new Promise<ImageDimensions | null>((resolve) => {
    const onAbort = () => {
      if (--flight.readers === 0 && inFlightDecodes.get(src) === flight) {
        inFlightDecodes.delete(src);
        flight.abort.abort();
      }
      resolve(null);
    };
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    void flight.promise.then((dim) => {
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
    if (signal?.aborted || !isUrlDecoded(url) || mediaUrlPool.peekBlob(scopeKey, key, prepared) !== url) return null;
    return url;
  } finally {
    mediaUrlPool.release(url, signal?.aborted || !isUrlDecoded(url));
  }
}
