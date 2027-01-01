// Client-side image preprocessing pipeline: MIME/size validation, SHA-256 content hashing,
// natural dimension decoding, ~150B LQIP generation, aspect-aware high-DPI WebP thumbnail
// synthesis with progressive downscaling, and opt-in mobile weak-network downscaling.
import { probeImageDimensionsFromBytes } from "@ramulus/core";
import { type MessageKey, type MessageValues, resolveLocalePreference, translateLoaded } from "@ramulus/i18n/runtime";
import { EXTREME_ASPECT_RATIO } from "./image-policy.ts";

function localizedImageError(key: MessageKey, values?: MessageValues): Error {
  const locale = resolveLocalePreference(typeof document !== "undefined" ? document.documentElement.lang : undefined);
  return new Error(translateLoaded(locale, key, values));
}

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_MOBILE_DIMENSION = 2560;
export const MOBILE_COMPRESS_THRESHOLD = Math.round(1.5 * 1024 * 1024);
const MOBILE_COMPRESS_QUALITY = 0.86;
const THUMB_MAX_EDGE = 1280;
const THUMB_LONG_SHORT_EDGE = 960;
const THUMB_LONG_MAX_EDGE = 2560;
const THUMB_WEBP_QUALITY = 0.88;

const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/avif",
  "image/svg+xml",
]);

export interface ProcessedImage {
  name: string;
  mime: string;
  blob: Blob;
  thumb: Blob | null;
  size: number;
  sha256: string;
  width: number | null;
  height: number | null;
  lqip: string | null;
}

// Pure-JS FIPS 180-4 SHA-256 fallback for non-secure LAN HTTP origins where `crypto.subtle` is absent.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

export function sha256HexSync(data: ArrayBuffer): string {
  const bytes = new Uint8Array(data);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15] ?? 0;
      const w2 = w[i - 2] ?? 0;
      const w16 = w[i - 16] ?? 0;
      const w7 = w[i - 7] ?? 0;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      w[i] = (w16 + s0 + w7 + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + (SHA256_K[i] ?? 0) + (w[i] ?? 0)) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

export async function sha256Hex(data: ArrayBuffer): Promise<string> {
  if (globalThis.crypto?.subtle) {
    const hash = await globalThis.crypto.subtle.digest("SHA-256", data);
    return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return sha256HexSync(data);
}

function inferImageMime(file: File | Blob, name: string): string {
  const raw = (file.type || "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (ALLOWED_IMAGE_MIMES.has(raw)) return raw;
  const ext = name.split(".").pop()?.toLowerCase();
  if (ext === "png") return "image/png";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "webp") return "image/webp";
  if (ext === "gif") return "image/gif";
  if (ext === "avif") return "image/avif";
  if (ext === "svg") return "image/svg+xml";
  return raw;
}

async function decodeBitmap(
  blob: Blob,
): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void } | null> {
  if (typeof createImageBitmap === "function") {
    try {
      const bmp = await createImageBitmap(blob);
      return { source: bmp, width: bmp.width, height: bmp.height, close: () => bmp.close() };
    } catch {
      /* fallback to HTMLImageElement */
    }
  }
  if (typeof Image === "undefined" || typeof URL === "undefined") return null;
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = reject;
      el.src = url;
    });
    return {
      source: img,
      width: img.naturalWidth,
      height: img.naturalHeight,
      close: () => URL.revokeObjectURL(url),
    };
  } catch {
    URL.revokeObjectURL(url);
    return null;
  }
}

/**
 * Computes crisp thumbnail dimensions while preserving readable short-axis detail on tall/wide
 * screenshots. Returns `null` when the source already fits cleanly and needs no thumbnail.
 */
export function computeThumbnailDimensions(width: number, height: number): { width: number; height: number } | null {
  if (width <= 0 || height <= 0) return null;
  const longSide = Math.max(width, height);
  const shortSide = Math.min(width, height);
  const aspect = longSide / shortSide;
  const scale =
    aspect >= EXTREME_ASPECT_RATIO
      ? Math.min(1, THUMB_LONG_SHORT_EDGE / shortSide, THUMB_LONG_MAX_EDGE / longSide)
      : Math.min(1, THUMB_MAX_EDGE / longSide);
  if (scale >= 0.98) return null;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function drawCrispResampled(
  ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
  source: CanvasImageSource,
  sourceWidth: number,
  sourceHeight: number,
  targetWidth: number,
  targetHeight: number,
  createScratch: (w: number, h: number) => OffscreenCanvas | HTMLCanvasElement | null,
): void {
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  // Progressive 2x intermediate downscale avoids aliasing on thin 1px UI lines/text when shrinking >2x.
  if (sourceWidth > targetWidth * 2 && sourceHeight > targetHeight * 2) {
    const midW = Math.max(targetWidth * 2, Math.round(sourceWidth * 0.5));
    const midH = Math.max(targetHeight * 2, Math.round(sourceHeight * 0.5));
    const scratch = createScratch(midW, midH);
    const sctx = scratch?.getContext("2d") as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
    if (scratch && sctx) {
      sctx.imageSmoothingEnabled = true;
      sctx.imageSmoothingQuality = "high";
      sctx.drawImage(source, 0, 0, midW, midH);
      ctx.drawImage(scratch, 0, 0, targetWidth, targetHeight);
      return;
    }
  }
  ctx.drawImage(source, 0, 0, targetWidth, targetHeight);
}

async function renderCanvasBlob(
  source: CanvasImageSource,
  sourceWidth: number,
  sourceHeight: number,
  width: number,
  height: number,
  mime: string,
  quality: number,
): Promise<Blob | null> {
  if (typeof OffscreenCanvas !== "undefined") {
    try {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      drawCrispResampled(ctx, source, sourceWidth, sourceHeight, width, height, (w, h) => new OffscreenCanvas(w, h));
      return await canvas.convertToBlob({ type: mime, quality });
    } catch {
      /* fallback */
    }
  }
  if (typeof document === "undefined") return null;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  drawCrispResampled(ctx, source, sourceWidth, sourceHeight, width, height, (w, h) => {
    const c = document.createElement("canvas");
    c.width = w;
    c.height = h;
    return c;
  });
  return new Promise<Blob | null>((resolve) => canvas.toBlob((b) => resolve(b), mime, quality));
}

async function renderLqip(source: CanvasImageSource, width: number, height: number): Promise<string | null> {
  const maxDim = 16;
  const scale = Math.min(1, maxDim / Math.max(width, height, 1));
  const w = Math.max(2, Math.round(width * scale));
  const h = Math.max(2, Math.round(height * scale));
  if (typeof document === "undefined") return null;
  try {
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(source, 0, 0, w, h);
    const dataUrl = canvas.toDataURL("image/webp", 0.35);
    return dataUrl.length <= 2048 ? dataUrl : canvas.toDataURL("image/jpeg", 0.3);
  } catch {
    return null;
  }
}

export async function processImageAttachment(
  file: File | Blob,
  opts?: { name?: string; mobileOptimize?: boolean; skipThumbnail?: boolean },
): Promise<ProcessedImage> {
  const name = opts?.name ?? ("name" in file && file.name ? file.name : `image-${Date.now()}.png`);
  const mime = inferImageMime(file, name);
  if (!ALLOWED_IMAGE_MIMES.has(mime)) {
    throw localizedImageError("composer.attach.imageUnsupportedFormat", { mime: mime || "unknown" });
  }
  if (file.size <= 0) throw localizedImageError("composer.attach.imageEmpty");
  if (file.size > MAX_IMAGE_BYTES) {
    throw localizedImageError("composer.attach.imageTooLargeDetail", {
      max: Math.round(MAX_IMAGE_BYTES / (1024 * 1024)),
      size: (file.size / 1024 / 1024).toFixed(1),
    });
  }

  let finalBlob: Blob = file;
  let finalMime = mime;
  let width: number | null = null;
  let height: number | null = null;
  let thumb: Blob | null = null;
  let lqip: string | null = null;

  // Fast path for local loopback uploads: skip full bitmap decoding, progressive 2x canvas downscale,
  // and WebP thumbnail encoding when the local Host serves the original directly. Read bytes once to
  // probe natural dimensions from the file header and compute SHA-256 without blocking the main thread.
  if (opts?.skipThumbnail && !opts.mobileOptimize && mime !== "image/svg+xml") {
    const rawBuf = await finalBlob.arrayBuffer();
    const probed = probeImageDimensionsFromBytes(new Uint8Array(rawBuf), mime);
    if (probed) {
      width = probed.width;
      height = probed.height;
    }
    const sha256 = await sha256Hex(rawBuf);
    return {
      name,
      mime: finalMime,
      blob: finalBlob,
      thumb: null,
      size: finalBlob.size,
      sha256,
      width,
      height,
      lqip: null,
    };
  }

  // Raster images (except animated GIF and vector SVG) can be decoded for dimensions, LQIP, thumb & mobile compression.
  if (mime !== "image/svg+xml") {
    const decoded = await decodeBitmap(file);
    if (decoded) {
      try {
        const sourceW = decoded.width;
        const sourceH = decoded.height;
        width = sourceW > 0 ? sourceW : null;
        height = sourceH > 0 ? sourceH : null;

        // Downscale oversized mobile weak-network photos (non-GIF) while preserving readable short-axis detail.
        if (
          opts?.mobileOptimize &&
          mime !== "image/gif" &&
          width &&
          height &&
          (file.size > MOBILE_COMPRESS_THRESHOLD || Math.max(width, height) > MAX_MOBILE_DIMENSION)
        ) {
          const longSide = Math.max(width, height);
          const shortSide = Math.min(width, height);
          const scale =
            longSide / shortSide >= EXTREME_ASPECT_RATIO
              ? Math.min(1, 1440 / shortSide, 4096 / longSide)
              : Math.min(1, MAX_MOBILE_DIMENSION / longSide);
          const tw = Math.max(1, Math.round(width * scale));
          const th = Math.max(1, Math.round(height * scale));
          const targetMime = mime === "image/png" ? "image/webp" : "image/jpeg";
          const compressed = await renderCanvasBlob(
            decoded.source,
            sourceW,
            sourceH,
            tw,
            th,
            targetMime,
            MOBILE_COMPRESS_QUALITY,
          );
          if (compressed && compressed.size < file.size) {
            finalBlob = compressed;
            const actualMime = (compressed.type || "").split(";", 1)[0]?.trim().toLowerCase() ?? "";
            finalMime = ALLOWED_IMAGE_MIMES.has(actualMime) ? actualMime : targetMime;
            width = tw;
            height = th;
          }
        }

        // Generate aspect-aware high-DPI WebP thumbnail when source meaningfully exceeds display bounds.
        if (width && height && mime !== "image/gif") {
          const thumbDim = computeThumbnailDimensions(width, height);
          if (thumbDim) {
            const candidate = await renderCanvasBlob(
              decoded.source,
              sourceW,
              sourceH,
              thumbDim.width,
              thumbDim.height,
              "image/webp",
              THUMB_WEBP_QUALITY,
            );
            // Skip storing a lossy thumbnail unless it materially saves bytes over the original.
            if (candidate && candidate.size < finalBlob.size * 0.85) {
              thumb = candidate;
            }
          }
        }

        if (width && height) {
          lqip = await renderLqip(decoded.source, width, height);
        }
      } finally {
        decoded.close();
      }
    }
  }

  const sha256 = await sha256Hex(await finalBlob.arrayBuffer());
  return {
    name,
    mime: finalMime,
    blob: finalBlob,
    thumb,
    size: finalBlob.size,
    sha256,
    width,
    height,
    lqip,
  };
}
