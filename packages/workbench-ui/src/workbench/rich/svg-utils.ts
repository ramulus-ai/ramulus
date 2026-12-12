// Shared SVG normalization utilities for isolated <img src="blob:image/svg+xml"> rendering
// across InlineImage, InlineHtmlCard, InlineMermaid (Lightbox/export), MediaPreview, and DocumentPreview.

const VIEWBOX_RE =
  /\bviewBox\s*=\s*["']\s*[-+]?(?:\d+\.?\d*|\.\d+)[\s,]+[-+]?(?:\d+\.?\d*|\.\d+)[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/i;
const WIDTH_ATTR_RE = /\bwidth\s*=\s*["']([^"']*)["']/i;
const HEIGHT_ATTR_RE = /\bheight\s*=\s*["']([^"']*)["']/i;
const PERCENT_OR_EMPTY_RE = /^\s*(?:[\d.]+%\s*)?$/;

function parseSvgViewBox(attrs: string): { w: number; h: number } | null {
  const m = VIEWBOX_RE.exec(attrs);
  if (!m?.[1] || !m[2]) return null;
  const w = Number.parseFloat(m[1]);
  const h = Number.parseFloat(m[2]);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return null;
  return { w, h };
}

function formatSvgDim(n: number): string {
  return String(Math.round(n * 100) / 100);
}

/**
 * Ensures an SVG document is self-contained for strict XML `image/svg+xml` `<img src="blob:...">` rendering:
 * - Strips UTF-8 BOM and leading whitespace.
 * - Guarantees `xmlns="http://www.w3.org/2000/svg"` (required by browsers for SVG-in-`<img>`).
 * - Guarantees `xmlns:xlink="http://www.w3.org/1999/xlink"` whenever `xlink:` attributes appear.
 * - Replaces missing or percentage (`100%`) root `width`/`height` with numeric dimensions derived from `viewBox`
 *   so browsers do not collapse the image to 300×150 or 0×0 inside flex/grid containers or Lightbox/canvas exports.
 */
export function ensureSvgStandaloneMarkup(raw: string): string {
  const trimmed = raw.replace(/^\uFEFF/, "").trim();
  if (!trimmed) return "";
  const needsXlinkNs = /\bxlink:[a-z]/i.test(trimmed);
  return trimmed.replace(/<svg\b([^>]*)>/i, (_full, attrs: string) => {
    let next = attrs;
    if (!/\bxmlns\s*=/i.test(next)) {
      next += ' xmlns="http://www.w3.org/2000/svg"';
    }
    if (needsXlinkNs && !/\bxmlns:xlink\s*=/i.test(next)) {
      next += ' xmlns:xlink="http://www.w3.org/1999/xlink"';
    }
    const vb = parseSvgViewBox(next);
    if (vb) {
      const wMatch = WIDTH_ATTR_RE.exec(next);
      const hMatch = HEIGHT_ATTR_RE.exec(next);
      const wMissingOrPct = !wMatch || PERCENT_OR_EMPTY_RE.test(wMatch[1] ?? "");
      const hMissingOrPct = !hMatch || PERCENT_OR_EMPTY_RE.test(hMatch[1] ?? "");

      if (wMissingOrPct && hMissingOrPct) {
        if (wMatch) next = next.replace(WIDTH_ATTR_RE, `width="${formatSvgDim(vb.w)}"`);
        else next += ` width="${formatSvgDim(vb.w)}"`;
        if (hMatch) next = next.replace(HEIGHT_ATTR_RE, `height="${formatSvgDim(vb.h)}"`);
        else next += ` height="${formatSvgDim(vb.h)}"`;
      } else if (wMissingOrPct && hMatch) {
        const hNum = Number.parseFloat(hMatch[1] ?? "");
        const derivedW = Number.isFinite(hNum) && hNum > 0 ? (hNum * vb.w) / vb.h : vb.w;
        if (wMatch) next = next.replace(WIDTH_ATTR_RE, `width="${formatSvgDim(derivedW)}"`);
        else next += ` width="${formatSvgDim(derivedW)}"`;
      } else if (hMissingOrPct && wMatch) {
        const wNum = Number.parseFloat(wMatch[1] ?? "");
        const derivedH = Number.isFinite(wNum) && wNum > 0 ? (wNum * vb.h) / vb.w : vb.h;
        if (hMatch) next = next.replace(HEIGHT_ATTR_RE, `height="${formatSvgDim(derivedH)}"`);
        else next += ` height="${formatSvgDim(derivedH)}"`;
      }
    }
    return `<svg${next}>`;
  });
}

const preparedSvgBlobCache = new WeakMap<Blob, Blob>();
const alreadyPreparedSvgBlobs = new WeakSet<Blob>();
const MAX_SVG_TEXT_BLOB_ENTRIES = 32;
const MAX_SVG_TEXT_CACHE_CHARS = 512 * 1024;
const preparedSvgTextBlobCache = new Map<string, Blob>();

export function isSvgBlob(blob: Blob): boolean {
  return blob.type.toLowerCase().startsWith("image/svg+xml");
}

/**
 * Synchronous fast-path: returns a normalized Blob immediately if `blob` is non-SVG or was
 * already prepared earlier (e.g. via sibling prewarming or standalone SVG serialization).
 */
export function getPreparedImageBlobSync(blob: Blob): Blob | null {
  if (!isSvgBlob(blob)) return blob;
  if (alreadyPreparedSvgBlobs.has(blob)) return blob;
  return preparedSvgBlobCache.get(blob) ?? null;
}

/** Marks an already-normalized standalone SVG Blob so `prepareImageBlobForImg` skips async re-reading. */
export function markSvgBlobPrepared(blob: Blob): Blob {
  if (isSvgBlob(blob)) alreadyPreparedSvgBlobs.add(blob);
  return blob;
}

/**
 * Normalizes standalone SVG markup into a prepared `image/svg+xml` Blob, reusing the same
 * Blob reference across sibling prefetching, `FileView`, and `ImageLightbox` so `mediaUrlPool`
 * and `decodedImageCache` hit synchronously on Frame 0.
 */
export function prepareSvgTextBlob(raw: string): Blob | null {
  if (!raw) return null;
  if (raw.length <= MAX_SVG_TEXT_CACHE_CHARS) {
    const cached = preparedSvgTextBlobCache.get(raw);
    if (cached) {
      preparedSvgTextBlobCache.delete(raw);
      preparedSvgTextBlobCache.set(raw, cached);
      return cached;
    }
  }
  const normalized = ensureSvgStandaloneMarkup(raw);
  if (!normalized) return null;
  const blob = markSvgBlobPrepared(new Blob([normalized], { type: "image/svg+xml;charset=utf-8" }));
  if (raw.length <= MAX_SVG_TEXT_CACHE_CHARS) {
    preparedSvgTextBlobCache.set(raw, blob);
    while (preparedSvgTextBlobCache.size > MAX_SVG_TEXT_BLOB_ENTRIES) {
      const oldest = preparedSvgTextBlobCache.keys().next().value;
      if (oldest === undefined) break;
      preparedSvgTextBlobCache.delete(oldest);
    }
  }
  return blob;
}

/**
 * Normalizes `image/svg+xml` Blobs so they decode reliably in `<img src="blob:...">` even when
 * the source file omitted `xmlns` or used `width="100%"` + `viewBox`. Non-SVG Blobs pass through unchanged.
 */
export async function prepareImageBlobForImg(blob: Blob): Promise<Blob> {
  const sync = getPreparedImageBlobSync(blob);
  if (sync) return sync;
  const raw = await blob.text();
  const normalized = ensureSvgStandaloneMarkup(raw);
  const result =
    !normalized || normalized === raw
      ? blob.type.includes("charset")
        ? blob
        : blob.slice(0, blob.size, "image/svg+xml;charset=utf-8")
      : new Blob([normalized], { type: "image/svg+xml;charset=utf-8" });
  preparedSvgBlobCache.set(blob, result);
  alreadyPreparedSvgBlobs.add(result);
  return result;
}
