import { probeImageDimensionsFromBytes } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shouldSkipClientThumbnail } from "./image-policy.ts";
import { processImageAttachment } from "./image-processor.ts";

function buildPngHeader(width: number, height: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(32);
  // PNG signature
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  // IHDR chunk length + type
  bytes.set([0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 8);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width, false);
  view.setUint32(20, height, false);
  return bytes;
}

function buildGifHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(14);
  bytes.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61], 0); // GIF89a
  const view = new DataView(bytes.buffer);
  view.setUint16(6, width, true);
  view.setUint16(8, height, true);
  return bytes;
}

function buildJpegHeader(width: number, height: number, sofMarker = 0xc0): Uint8Array {
  // SOI + APP0 (length 4) + SOF0/SOF2 (length 11) + EOI
  const bytes = new Uint8Array(2 + 6 + 13 + 2);
  const view = new DataView(bytes.buffer);
  bytes[0] = 0xff;
  bytes[1] = 0xd8;
  // APP0 marker
  bytes[2] = 0xff;
  bytes[3] = 0xe0;
  view.setUint16(4, 4, false);
  // SOF marker
  bytes[8] = 0xff;
  bytes[9] = sofMarker;
  view.setUint16(10, 11, false);
  bytes[12] = 8; // precision
  view.setUint16(13, height, false);
  view.setUint16(15, width, false);
  // EOI
  bytes[bytes.length - 2] = 0xff;
  bytes[bytes.length - 1] = 0xd9;
  return bytes;
}

function buildWebpVp8xHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(32);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0); // RIFF
  bytes.set([0x57, 0x45, 0x42, 0x50], 8); // WEBP
  bytes.set([0x56, 0x50, 0x38, 0x58], 12); // VP8X
  const wMinus1 = width - 1;
  const hMinus1 = height - 1;
  bytes[24] = wMinus1 & 0xff;
  bytes[25] = (wMinus1 >> 8) & 0xff;
  bytes[26] = (wMinus1 >> 16) & 0xff;
  bytes[27] = hMinus1 & 0xff;
  bytes[28] = (hMinus1 >> 8) & 0xff;
  bytes[29] = (hMinus1 >> 16) & 0xff;
  return bytes;
}

function buildWebpVp8lHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(30);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0);
  bytes.set([0x57, 0x45, 0x42, 0x50], 8);
  bytes.set([0x56, 0x50, 0x38, 0x4c], 12); // VP8L
  bytes[20] = 0x2f; // signature
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  new DataView(bytes.buffer).setUint32(21, bits >>> 0, true);
  return bytes;
}

function buildWebpVp8Header(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(30);
  bytes.set([0x52, 0x49, 0x46, 0x46], 0);
  bytes.set([0x57, 0x45, 0x42, 0x50], 8);
  bytes.set([0x56, 0x50, 0x38, 0x20], 12); // VP8
  bytes[23] = 0x9d;
  bytes[24] = 0x01;
  bytes[25] = 0x2a;
  const view = new DataView(bytes.buffer);
  view.setUint16(26, width & 0x3fff, true);
  view.setUint16(28, height & 0x3fff, true);
  return bytes;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("local attachment upload image fast path", () => {
  it("probes dimensions directly from PNG, GIF, JPEG (SOF0/SOF2), and WebP (VP8X/VP8L/VP8) headers", () => {
    expect(probeImageDimensionsFromBytes(buildPngHeader(2880, 1800), "image/png")).toEqual({
      width: 2880,
      height: 1800,
    });
    expect(probeImageDimensionsFromBytes(buildGifHeader(640, 480), "image/gif")).toEqual({
      width: 640,
      height: 480,
    });
    expect(probeImageDimensionsFromBytes(buildJpegHeader(4032, 3024, 0xc0), "image/jpeg")).toEqual({
      width: 4032,
      height: 3024,
    });
    expect(probeImageDimensionsFromBytes(buildJpegHeader(1920, 1080, 0xc2), "image/jpeg")).toEqual({
      width: 1920,
      height: 1080,
    });
    expect(probeImageDimensionsFromBytes(buildWebpVp8xHeader(3840, 2160), "image/webp")).toEqual({
      width: 3840,
      height: 2160,
    });
    expect(probeImageDimensionsFromBytes(buildWebpVp8lHeader(1440, 900), "image/webp")).toEqual({
      width: 1440,
      height: 900,
    });
    expect(probeImageDimensionsFromBytes(buildWebpVp8Header(1280, 720), "image/webp")).toEqual({
      width: 1280,
      height: 720,
    });
    expect(probeImageDimensionsFromBytes(new Uint8Array([0, 1, 2]), "image/png")).toBeNull();
  });

  it("skips client thumbnail synthesis only for local Hosts within the 8 MiB threshold", () => {
    expect(shouldSkipClientThumbnail({ isLocalHost: true, fileSize: 1024 })).toBe(true);
    expect(shouldSkipClientThumbnail({ isLocalHost: true, fileSize: 8 * 1024 * 1024 })).toBe(true);
    expect(shouldSkipClientThumbnail({ isLocalHost: true, fileSize: 8 * 1024 * 1024 + 1 })).toBe(false);
    expect(shouldSkipClientThumbnail({ isLocalHost: false, fileSize: 1024 })).toBe(false);
  });

  it("bypasses bitmap decoding and thumbnail encoding when skipThumbnail is true", async () => {
    const decodeSpy = vi.fn();
    const prevCreateBitmap = globalThis.createImageBitmap;
    Object.defineProperty(globalThis, "createImageBitmap", {
      value: decodeSpy,
      configurable: true,
      writable: true,
    });
    try {
      const pngBytes = buildPngHeader(2560, 1440);
      const blob = new Blob([pngBytes], { type: "image/png" });
      const processed = await processImageAttachment(blob, {
        name: "retina-screenshot.png",
        skipThumbnail: true,
      });

      expect(decodeSpy).not.toHaveBeenCalled();
      expect(processed.width).toBe(2560);
      expect(processed.height).toBe(1440);
      expect(processed.thumb).toBeNull();
      expect(processed.lqip).toBeNull();
      expect(processed.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(processed.size).toBe(pngBytes.byteLength);
    } finally {
      Object.defineProperty(globalThis, "createImageBitmap", {
        value: prevCreateBitmap,
        configurable: true,
        writable: true,
      });
    }
  });
});
