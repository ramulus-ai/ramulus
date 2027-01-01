// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeQrMatrix } from "./QrCode.tsx";
import {
  decodeQrFromFile,
  decodeQrFromImageData,
  decodeQrFromVideoFrame,
  releaseQrScannerResources,
  requestQrCameraStream,
} from "./qr-decode.ts";

const jsQrMock = vi.hoisted(() =>
  vi.fn(
    (
      _pixels: Uint8ClampedArray,
      _width: number,
      _height: number,
      _options?: { inversionAttempts?: "dontInvert" | "attemptBoth" },
    ): { data: string } | null => null,
  ),
);
vi.mock("jsqr", () => ({ default: jsQrMock }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  jsQrMock.mockReset();
  jsQrMock.mockReturnValue(null);
  releaseQrScannerResources();
});

function rasterize(
  value: string,
  options: { scale?: number; quietZone?: number; invert?: boolean; vignette?: boolean; perspective?: number } = {},
) {
  const qr = encodeQrMatrix(value);
  const scale = options.scale ?? 4;
  const quietZone = options.quietZone ?? 4;
  const dim = (qr.size + quietZone * 2) * scale;
  const rgba = new Uint8ClampedArray(dim * dim * 4);
  for (let y = 0; y < dim; y++) {
    for (let x = 0; x < dim; x++) {
      const perspective = 1 + (options.perspective ?? 0) * (y / dim - 0.5);
      const sourceX = (x - dim / 2) / perspective + dim / 2;
      const mr = Math.floor(y / scale) - quietZone;
      const mc = Math.floor(sourceX / scale) - quietZone;
      const dark = mr >= 0 && mr < qr.size && mc >= 0 && mc < qr.size && Boolean(qr.modules[mr]?.[mc]);
      const shade = options.vignette ? Math.round((22 * Math.hypot(x - dim / 2, y - dim / 2)) / (dim / 2)) : 0;
      const light = Math.min(255, 244 - shade);
      const darkValue = Math.min(255, 24 + shade);
      const valueAtPixel = options.invert ? (dark ? light : darkValue) : dark ? darkValue : light;
      const off = (y * dim + x) * 4;
      rgba[off] = valueAtPixel;
      rgba[off + 1] = valueAtPixel;
      rgba[off + 2] = valueAtPixel;
      rgba[off + 3] = 255;
    }
  }
  return { rgba, width: dim, height: dim, qr };
}

describe("qr-decode fallback", () => {
  it("decodes a dense Version 15+ invite with local brightness variation and module noise", () => {
    const invite = `ramulus-invite:${"dense-pairing-payload-0123456789abcdef".repeat(20)}`;
    const image = rasterize(invite, { scale: 4, vignette: true, perspective: 0.005 });
    expect(image.qr.version).toBeGreaterThanOrEqual(15);
    // Flip two complete module samples. The block-level Reed–Solomon pass
    // should recover the resulting codeword errors.
    for (const [mx, my] of [
      [20, 22],
      [image.qr.size - 23, image.qr.size - 24],
      [34, 41],
      [48, 56],
    ] as const) {
      const x = (mx + 4) * 4 + 1;
      const y = (my + 4) * 4 + 1;
      const off = (y * image.width + x) * 4;
      image.rgba[off] = 255 - image.rgba[off]!;
      image.rgba[off + 1] = image.rgba[off];
      image.rgba[off + 2] = image.rgba[off];
    }
    expect(decodeQrFromImageData(image.rgba, image.width, image.height)).toBe(invite);
  });

  it("accepts inverted QR polarity", () => {
    const invite = "https://relay.example.test/invite#dense-inverted";
    const image = rasterize(invite, { invert: true });
    expect(decodeQrFromImageData(image.rgba, image.width, image.height)).toBe(invite);
  });

  it("requests a 720p rear camera first and retries baseline constraints on WebKit", async () => {
    const getUserMedia = vi
      .fn()
      .mockRejectedValueOnce(Object.assign(new Error("too large"), { name: "OverconstrainedError" }))
      .mockResolvedValueOnce({ getTracks: () => [] } as unknown as MediaStream);
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia } });

    await requestQrCameraStream();

    expect(getUserMedia).toHaveBeenNthCalledWith(1, {
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
      audio: false,
    });
    expect(getUserMedia).toHaveBeenNthCalledWith(2, {
      video: { facingMode: { ideal: "environment" } },
      audio: false,
    });
  });

  it("limits each video decode to one 768px canvas sample and one jsQR call", async () => {
    const drawImage = vi.fn();
    const getImageData = vi.fn(
      (_sx: number, _sy: number, width: number, height: number) => new ImageData(width, height),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
      getImageData,
      imageSmoothingEnabled: true,
    } as unknown as CanvasRenderingContext2D);
    const video = { readyState: 3, videoWidth: 1920, videoHeight: 1080 } as HTMLVideoElement;

    await decodeQrFromVideoFrame(video);

    expect(drawImage).toHaveBeenCalledTimes(1);
    expect(getImageData).toHaveBeenCalledTimes(1);
    expect(jsQrMock).toHaveBeenCalledTimes(1);
    expect(drawImage.mock.calls[0]?.[3]).toBeCloseTo(810, 0);
    expect(drawImage.mock.calls[0]?.[4]).toBeCloseTo(810, 0);
    expect(getImageData.mock.calls[0]?.[2]).toBeLessThanOrEqual(768);
    expect(getImageData.mock.calls[0]?.[3]).toBeLessThanOrEqual(768);
  });

  it("round-robins four lightweight video passes across frames", async () => {
    const drawImage = vi.fn();
    const getImageData = vi.fn(
      (_sx: number, _sy: number, width: number, height: number) => new ImageData(width, height),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
      getImageData,
      imageSmoothingEnabled: true,
    } as unknown as CanvasRenderingContext2D);
    const video = { readyState: 3, videoWidth: 1920, videoHeight: 1080 } as HTMLVideoElement;

    await decodeQrFromVideoFrame(video);
    await decodeQrFromVideoFrame(video);
    await decodeQrFromVideoFrame(video);
    await decodeQrFromVideoFrame(video);

    expect(drawImage).toHaveBeenCalledTimes(4);
    expect(getImageData).toHaveBeenCalledTimes(4);
    expect(jsQrMock).toHaveBeenCalledTimes(4);
    expect(drawImage.mock.calls.map((call) => call[3])).toEqual([810, 594, 810, 1920]);
    expect(jsQrMock.mock.calls.map((call) => call[3]?.inversionAttempts)).toEqual([
      "dontInvert",
      "dontInvert",
      "attemptBoth",
      "dontInvert",
    ]);
  });

  it("recovers a Version 23 invite on a separate bounded frame and from a photo when jsQR misses", async () => {
    const invite = `ramulus-invite:${"abcdefgh0123456789".repeat(55)}`;
    const image = rasterize(invite, { scale: 4, quietZone: 13 });
    expect(image.qr.version).toBe(23);
    const { default: jsQR } = await vi.importActual<typeof import("jsqr")>("jsqr");
    jsQrMock.mockImplementation((data, width, height, options) => jsQR(data, width, height, options));
    vi.stubGlobal("BarcodeDetector", undefined);
    const getImageData = vi.fn((_x: number, _y: number, width: number, height: number) =>
      width === image.width && height === image.height
        ? new ImageData(image.rgba.slice(), width, height)
        : new ImageData(width, height),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage: vi.fn(),
      getImageData,
    } as unknown as CanvasRenderingContext2D);
    const video = { readyState: 3, videoWidth: 1280, videoHeight: 720 } as HTMLVideoElement;
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await decodeQrFromVideoFrame(video));
    expect(results).toContain(invite);
    expect(getImageData).toHaveBeenCalledTimes(5);
    expect(getImageData.mock.calls[4]?.slice(2)).toEqual([540, 540]);
    expect(jsQrMock).toHaveBeenCalledTimes(4);

    const bitmap = { width: image.width, height: image.height, close: vi.fn() };
    vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue(bitmap));
    const result = await decodeQrFromFile(new Blob(["photo"], { type: "image/png" }));
    expect(result).toEqual({ ok: true, value: invite, engine: "js" });
    expect(bitmap.close).toHaveBeenCalledTimes(1);
  });

  it("shrinks the scratch canvas and resets the round-robin pass", async () => {
    const drawImage = vi.fn();
    const getImageData = vi.fn(
      (_sx: number, _sy: number, width: number, height: number) => new ImageData(width, height),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
      getImageData,
      imageSmoothingEnabled: true,
    } as unknown as CanvasRenderingContext2D);
    const widthSetter = vi.spyOn(HTMLCanvasElement.prototype, "width", "set");
    const heightSetter = vi.spyOn(HTMLCanvasElement.prototype, "height", "set");
    const video = { readyState: 3, videoWidth: 1920, videoHeight: 1080 } as HTMLVideoElement;

    await decodeQrFromVideoFrame(video);
    releaseQrScannerResources();

    expect(widthSetter.mock.calls.at(-1)?.[0]).toBe(1);
    expect(heightSetter.mock.calls.at(-1)?.[0]).toBe(1);
    await decodeQrFromVideoFrame(video);
    expect(drawImage.mock.calls[1]?.[3]).toBeCloseTo(810, 0);
  });

  it("bounds album decoding to four jsQR passes at 1200px without upscaling", async () => {
    const drawImage = vi.fn();
    const getImageData = vi.fn(
      (_sx: number, _sy: number, width: number, height: number) => new ImageData(width, height),
    );
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
      drawImage,
      getImageData,
      imageSmoothingEnabled: true,
    } as unknown as CanvasRenderingContext2D);
    const widthSetter = vi.spyOn(HTMLCanvasElement.prototype, "width", "set");
    const bitmap = { width: 3000, height: 2000, close: vi.fn() } as unknown as ImageBitmap;
    vi.stubGlobal("createImageBitmap", vi.fn().mockResolvedValue(bitmap));

    const result = await decodeQrFromFile(new Blob(["photo"], { type: "image/jpeg" }));

    expect(result.ok).toBe(false);
    expect(drawImage).toHaveBeenCalledTimes(3);
    expect(jsQrMock).toHaveBeenCalledTimes(4);
    expect(getImageData.mock.calls.every((call) => call[2] <= 1200 && call[3] <= 1200)).toBe(true);
    expect(widthSetter.mock.calls.at(-1)?.[0]).toBe(1);
    expect(bitmap.close).toHaveBeenCalledTimes(1);
  });
});
