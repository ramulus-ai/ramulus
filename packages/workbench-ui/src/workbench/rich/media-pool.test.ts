import { afterEach, expect, it, vi } from "vitest";
import {
  clearDecodedImageCacheForTest,
  getCachedImageDim,
  isUrlDecoded,
  markUrlDecoded,
} from "./image-decode-cache.ts";
import { mediaUrlPool } from "./media-pool.ts";
import { getPreparedImageBlobSync, prepareSvgTextBlob } from "./svg-utils.ts";

afterEach(() => {
  mediaUrlPool.purgeScope("*");
  clearDecodedImageCacheForTest();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("keeps referenced versions alive, and purges every version of the retired scope", () => {
  vi.useFakeTimers();
  let sequence = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:test-${++sequence}`);
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const first = mediaUrlPool.acquire("first-host", "picture", new Blob(["a"]));
  const next = mediaUrlPool.acquire("first-host", "picture", new Blob(["b"]));
  const other = mediaUrlPool.acquire("second-host", "picture", new Blob(["c"]));
  vi.advanceTimersByTime(31_000);
  expect(revoke).not.toHaveBeenCalled();
  mediaUrlPool.release(first);
  expect(revoke.mock.calls).toEqual([[first]]);
  const latest = mediaUrlPool.acquire("first-host", "picture", new Blob(["d"]));
  mediaUrlPool.purgeScope("first-host");
  expect(revoke.mock.calls).toEqual([[first], [next], [latest]]);
  expect(mediaUrlPool.peek("second-host", "picture")).toBe(other);
});

it("drops an oversized idle Blob immediately and preserves the live thumbnail", () => {
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  let sequence = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:test-${++sequence}`);
  const small = mediaUrlPool.acquire("host", "thumb", new Blob(["x"]));
  const large = new Blob(["oversized"]);
  Object.defineProperty(large, "size", { value: 49 * 1024 * 1024 });
  const url = mediaUrlPool.acquire("host", "preview", large);
  mediaUrlPool.release(url);
  expect(revoke.mock.calls).toEqual([[url]]);
  expect(mediaUrlPool.peek("host", "thumb")).toBe(small);
  expect(mediaUrlPool.peek("host", "preview")).toBeNull();
});

it("matches exact Blobs via peekBlob and evicts decodedImageCache entries when URLs drop", () => {
  let seq = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:decoded-${++seq}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

  const blobA = new Blob(["a"], { type: "image/png" });
  const blobB = new Blob(["b"], { type: "image/png" });
  const urlA = mediaUrlPool.acquire("file-preview", "ws1:a.png", blobA);

  expect(mediaUrlPool.peekBlob("file-preview", "ws1:a.png", blobA)).toBe(urlA);
  expect(mediaUrlPool.peekBlob("file-preview", "ws1:a.png", blobB)).toBeNull();

  markUrlDecoded(urlA, { width: 1200, height: 800 });
  expect(isUrlDecoded(urlA)).toBe(true);
  expect(getCachedImageDim(urlA)).toEqual({ width: 1200, height: 800 });

  mediaUrlPool.purgeScope("file-preview");
  expect(isUrlDecoded(urlA)).toBe(false);
  expect(getCachedImageDim(urlA)).toBeNull();
});

it("reuses prepared SVG Blob identity across prefetch and preview for Frame-0 peekBlob hits", () => {
  let seq = 0;
  vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:svg-${++seq}`);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

  const markup = '<svg viewBox="0 0 120 80"><rect width="120" height="80" fill="#3a6" /></svg>';
  const prefetched = prepareSvgTextBlob(markup);
  const rendered = prepareSvgTextBlob(markup);
  expect(prefetched).toBeInstanceOf(Blob);
  expect(rendered).toBe(prefetched);
  expect(getPreparedImageBlobSync(prefetched!)).toBe(prefetched);

  const url = mediaUrlPool.acquire("file-preview", "ws1:prism.svg", prefetched!);
  expect(mediaUrlPool.peekBlob("file-preview", "ws1:prism.svg", rendered!)).toBe(url);
});
