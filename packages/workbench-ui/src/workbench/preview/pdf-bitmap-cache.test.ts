import { expect, it } from "vitest";
import { PdfBitmapCache } from "./pdf-bitmap-cache.ts";

function page(size: number) {
  return { bitmap: { width: size, height: size } as HTMLCanvasElement, cssWidth: size, cssHeight: size };
}

it("evicts by global pixel bytes across documents while preserving a recently reused page", () => {
  const cache = new PdfBitmapCache(200, 18);
  const a = {},
    b = {};
  const first = page(5),
    second = page(5),
    third = page(4);
  cache.put(a, "one", first);
  cache.put(b, "one", second);
  expect(cache.get(a, "one")).toBe(first);
  cache.put(b, "two", third);
  expect(second.bitmap.width).toBe(0);
  expect(cache.get(b, "one")).toBeUndefined();
  cache.clear(b);
  expect(third.bitmap.width).toBe(0);
  expect(first.bitmap.width).toBe(5);
  cache.clear(a);
  expect(first.bitmap.width).toBe(0);
});

it("bounds page count, frees replaced canvases and ignores oversized copies", () => {
  const cache = new PdfBitmapCache(400, 1);
  const doc = {},
    first = page(2),
    next = page(3);
  cache.put(doc, "page", first);
  cache.put(doc, "page", next);
  expect(first.bitmap.height).toBe(0);
  cache.put(doc, "other", page(5));
  expect(next.bitmap.height).toBe(0);
  cache.put(doc, "big", page(11));
  expect(cache.get(doc, "big")).toBeUndefined();
  expect(cache.get(doc, "other")).toBeDefined();
});
