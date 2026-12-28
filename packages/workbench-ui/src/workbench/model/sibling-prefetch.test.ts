import { createHostClient, createResourceCache, type HostStore } from "@ramulus/client";
import { afterEach, expect, it, vi } from "vitest";
import {
  clearDecodedImageCacheForTest,
  isUrlDecoded,
  predecodeImageUrl,
  warmAdjacentImage,
  warmPreviewImageBlob,
} from "../rich/image-decode-cache.ts";
import { cachedImagePrefetch } from "../rich/image-policy.ts";
import { mediaUrlPool } from "../rich/media-pool.ts";
import { prefetchSiblingImage } from "./file-preload.ts";

afterEach(() => {
  mediaUrlPool.purgeScope("*");
  clearDecodedImageCacheForTest();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Just the PNG signature, IHDR and the start of IDAT. These probes must never
// ask a decoder to find the dimensions or allocate a full-sized raster.
function png(width: number, height: number, animated = false) {
  const header = new Uint8Array(41);
  header.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
  const view = new DataView(header.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  view.setUint32(37, animated ? 0x6163544c : 0x49444154);
  return new Blob([header], { type: "image/png" });
}

function setup() {
  const requests: { signal: AbortSignal; finish: (blob: Blob) => void }[] = [];
  const read = vi.fn(
    (_ws: string, _path: string, signal: AbortSignal) =>
      new Promise<Blob>((finish) => {
        requests.push({ signal, finish });
      }),
  );
  const host = {
    resources: createResourceCache(),
    client: { readFilePreview: read },
    connectionForWorkspace: () => "live",
    routeKindForResource: () => "lan",
  } as unknown as HostStore;
  return { host, read, requests };
}

it("bounds cold source bytes and never decodes late images after twenty changes of direction", async () => {
  const { host, read, requests } = setup();
  const created = vi.spyOn(URL, "createObjectURL");
  for (let i = 0; i < 20; i++) {
    const ac = new AbortController();
    const size = (window.innerWidth < 720 ? 5 : 9) * 1024 * 1024;
    const pending = prefetchSiblingImage(host, "w", { path: `${i}.png`, size }, ac.signal);
    await prefetchSiblingImage(host, "w", { path: "over.png", size }, ac.signal);
    await prefetchSiblingImage(host, "w", { path: "unknown.png", size: null }, ac.signal);
    expect(read).toHaveBeenCalledTimes(i + 1);
    ac.abort();
    await pending;
    expect(requests[i]?.signal.aborted).toBe(true);
    requests[i]?.finish(png(640, 480));
  }
  host.routeKindForResource = () => "relay";
  await prefetchSiblingImage(host, "w", { path: "remote.png", size: 10 }, new AbortController().signal);
  expect(read).toHaveBeenCalledTimes(20);
  expect(created).not.toHaveBeenCalled();
});

it("charges the lightbox and file pane to one budget until the gallery finishes decoding", async () => {
  const { host, read, requests } = setup();
  const ac = new AbortController();
  const size = (window.innerWidth < 720 ? 5 : 9) * 1024 * 1024;
  let release!: () => void;
  const decoding = new Promise<void>((resolve) => {
    release = resolve;
  });
  const warm = vi.fn(() => decoding);
  const gallery = prefetchSiblingImage(host, "w", { path: "gallery.png", size }, ac.signal, warm);
  const blob = png(640, 480);
  Object.defineProperty(blob, "size", { value: size });
  requests[0]!.finish(blob);
  await vi.waitFor(() => expect(warm).toHaveBeenCalledTimes(1));
  await prefetchSiblingImage(host, "w", { path: "pane.png", size }, ac.signal);
  expect(read).toHaveBeenCalledTimes(1);
  release();
  await gallery;
  const pane = prefetchSiblingImage(host, "w", { path: "pane.png", size }, ac.signal);
  expect(read).toHaveBeenCalledTimes(2);
  ac.abort();
  await pane;
});

it("only warms fresh document originals without starting detached revalidation", async () => {
  const { host, read } = setup();
  host.isLocalResource = () => true;
  const api = { host } as NonNullable<Parameters<typeof cachedImagePrefetch>[0]>;
  const key = "previewImg:w:doc.png";
  const prefetch = cachedImagePrefetch(api, "w", key);
  const controller = new AbortController();
  const original = png(320, 240);
  expect(await prefetch(controller.signal)).toBeUndefined();
  host.resources.prime(key, original);
  expect(await prefetch(controller.signal)).toBe(original);
  host.resources.invalidate(key);
  expect(await prefetch(controller.signal)).toBeUndefined();
  controller.abort();
  expect(read).not.toHaveBeenCalled();
});

it.each([false, true])("withdraws only the speculative reader when the file grows (shared=%s)", async (shared) => {
  const { host } = setup();
  const blob = png(320, 240);
  const cancel = vi.fn();
  const body = vi.fn(async () => blob);
  const fetch = vi.fn<typeof globalThis.fetch>(async () => {
    const response = new Response(new ReadableStream({ cancel }), {
      headers: { "content-type": "application/octet-stream", "content-length": String(blob.size) },
    });
    response.blob = body;
    return response;
  });
  const client = createHostClient({ baseUrl: "http://host", fetch });
  const warm = vi.fn(async () => {});
  const key = "filePreview:w:grown.png";
  const pending = prefetchSiblingImage(
    { ...host, client },
    "w",
    { path: "grown.png", size: 1 },
    new AbortController().signal,
    warm,
  );
  const explicit = shared
    ? host.resources.read<Blob>(key, async () => {
        throw new Error("duplicate");
      })
    : null;
  await pending;
  if (explicit) {
    const original = await explicit;
    expect(original.size).toBe(blob.size);
    expect(host.resources.peek(key)?.data).toBe(original);
  } else expect(host.resources.peek(key)).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(body).toHaveBeenCalledTimes(shared ? 1 : 0);
  expect(cancel).toHaveBeenCalledTimes(shared ? 0 : 1);
  expect(warm).not.toHaveBeenCalled();
});

it("accounts for gallery reads and file neighbors together until decode settles", async () => {
  vi.stubGlobal("innerWidth", 390);
  const { host, read } = setup();
  const signal = new AbortController().signal;
  const image = png(320, 240);
  const size = 5 * 1024 * 1024;
  let finish!: (blob: Blob) => void;
  const load = () =>
    new Promise<Blob>((resolve) => {
      finish = resolve;
    });
  const warm = vi.fn(async () => {});
  const pending = warmAdjacentImage({ size, load }, signal, warm);
  await prefetchSiblingImage(host, "w", { path: "over.png", size }, signal);
  expect(read).not.toHaveBeenCalled();
  finish(image);
  await pending;
  expect(warm).toHaveBeenCalledExactlyOnceWith(image);
  const excess = vi.fn(async () => image);
  await warmAdjacentImage({ size: 9 * 1024 * 1024, load: excess }, signal, warm);
  expect(excess).not.toHaveBeenCalled();
});

it("skips stale cache entries instead of creating an uncancellable background refresh", async () => {
  const { host, read } = setup();
  const key = "filePreview:w:stale.png";
  host.resources.prime(key, png(640, 480));
  host.resources.invalidate(key);
  const warm = vi.fn(async () => {});
  await prefetchSiblingImage(host, "w", { path: "stale.png", size: 41 }, new AbortController().signal, warm);
  expect(read).not.toHaveBeenCalled();
  expect(warm).not.toHaveBeenCalled();
});

it("does not publish an obsolete Blob or warm after a switch to Relay during inspection", async () => {
  const { host, read } = setup();
  const key = "filePreview:w:version.png";
  const next = png(320, 240);
  const warm = vi.fn(async (_blob: Blob) => {});
  const inspect = () => prefetchSiblingImage(host, "w", { path: "version.png" }, new AbortController().signal, warm);
  host.resources.prime(key, png(160, 120));
  const old = inspect();
  host.resources.prime(key, next);
  await old;
  const direct = inspect();
  host.routeKindForResource = () => "relay";
  await direct;
  expect(warm).not.toHaveBeenCalled();
  host.routeKindForResource = () => "lan";
  await inspect();
  expect(warm).toHaveBeenCalledExactlyOnceWith(next);
  expect(read).not.toHaveBeenCalled();
});

it("keeps tiny high-pixel, animated and unprobed originals available without creating speculative URLs", async () => {
  const { host, requests } = setup();
  const created = vi.spyOn(URL, "createObjectURL");
  const signal = new AbortController().signal;
  const warm = vi.fn(async () => {});
  const images = [
    ["huge.png", png(30_000, 20_000)],
    ["animation.png", png(64, 64, true)],
    ["truncated.png", png(64, 64).slice(0, 32, "image/png")],
    ["animated.gif", new Blob(["GIF89a"], { type: "image/gif" })],
    ["unknown.avif", new Blob(["avif"], { type: "image/avif" })],
  ] as const;
  for (const [path, blob] of images) {
    const pending = prefetchSiblingImage(host, "w", { path, size: blob.size }, signal);
    requests.at(-1)!.finish(blob);
    await pending;
    await prefetchSiblingImage(host, "w", { path }, signal, warm);
    const explicit = await host.resources.read(`filePreview:w:${path}`, async () => new Blob());
    expect(explicit).toBe(blob);
  }
  expect(created).not.toHaveBeenCalled();
  expect(warm).not.toHaveBeenCalled();
});

it.each([719, 720])("shares the pixel cap across cached files and gallery jobs at %i CSS pixels", async (width) => {
  vi.stubGlobal("innerWidth", width);
  const { host } = setup();
  const height = width < 720 ? 2000 : 4000;
  const exact = png(3000, height);
  const small = png(1, 1);
  host.resources.prime("filePreview:w:edge.png", exact);
  host.resources.prime("filePreview:w:small.png", small);
  const signal = new AbortController().signal;
  const extra = vi.fn(async (_blob: Blob) => {});
  const reenter = vi.fn(async (_blob: Blob) => {
    await warmAdjacentImage(small, signal, extra);
    throw new Error("decode failed");
  });
  await prefetchSiblingImage(host, "w", { path: "edge.png" }, signal, reenter);
  expect(reenter).toHaveBeenCalledWith(exact);
  expect(extra).not.toHaveBeenCalled();
  await warmAdjacentImage(png(3000, height + 1), signal, extra);
  expect(extra).not.toHaveBeenCalled();
  await prefetchSiblingImage(host, "w", { path: "small.png" }, signal, extra);
  expect(extra).toHaveBeenCalledExactlyOnceWith(small);
});

it("reads only a bounded header and does not warm when cancellation wins during the probe", async () => {
  const { host } = setup();
  const ac = new AbortController();
  const blob = png(800, 600);
  const header = blob.slice();
  const bytes = await header.arrayBuffer();
  let finish!: (bytes: ArrayBuffer) => void;
  vi.spyOn(header, "arrayBuffer").mockReturnValue(
    new Promise<ArrayBuffer>((resolve) => {
      finish = resolve;
    }),
  );
  const slice = vi.spyOn(blob, "slice").mockReturnValueOnce(header);
  const whole = vi.spyOn(blob, "arrayBuffer");
  const warm = vi.fn(async (_blob: Blob) => {});
  host.resources.prime("filePreview:w:cached.png", blob);
  const pending = prefetchSiblingImage(host, "w", { path: "cached.png" }, ac.signal, warm);
  expect(slice).toHaveBeenCalledWith(0, 64 * 1024);
  ac.abort();
  finish(bytes);
  await pending;
  expect(whole).not.toHaveBeenCalled();
  expect(warm).not.toHaveBeenCalled();
  await prefetchSiblingImage(host, "w", { path: "cached.png" }, new AbortController().signal, warm);
  expect(warm).toHaveBeenCalledExactlyOnceWith(blob);
});

it("keeps a concurrent explicit resource waiter alive after navigation", async () => {
  const { host, requests } = setup();
  const ac = new AbortController();
  const pending = prefetchSiblingImage(host, "w", { path: "shared.png", size: 32 }, ac.signal);
  await Promise.resolve();
  const duplicate = vi.fn(async () => new Blob());
  const explicit = host.resources.read("filePreview:w:shared.png", duplicate);
  ac.abort();
  await pending;
  expect(requests[0]!.signal.aborted).toBe(false);
  const blob = new Blob(["shared"]);
  requests[0]!.finish(blob);
  expect(await explicit).toBe(blob);
  expect(duplicate).not.toHaveBeenCalled();
});

it("retires only the last decode consumer and revokes abandoned warm leases", async () => {
  const images: StubImage[] = [];
  class StubImage {
    onload: (() => void) | null = null;
    naturalWidth = 10;
    naturalHeight = 12;
    removeAttribute = vi.fn();
    constructor() {
      images.push(this);
    }
  }
  vi.stubGlobal("Image", StubImage);
  const ac = new AbortController();
  const first = predecodeImageUrl("blob:joined", ac.signal);
  const next = predecodeImageUrl("blob:joined");
  ac.abort();
  expect(await first).toBeNull();
  expect(images[0]?.removeAttribute).not.toHaveBeenCalled();
  images[0]!.onload!();
  expect(await next).toEqual({ width: 10, height: 12 });
  vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:abandoned");
  const revoke = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
  const other = new AbortController();
  const pending = warmPreviewImageBlob("test", "abandoned", new Blob(["jpeg"], { type: "image/jpeg" }), other.signal);
  other.abort();
  expect(await pending).toBeNull();
  expect(revoke).toHaveBeenCalledWith("blob:abandoned");
  expect(isUrlDecoded("blob:abandoned")).toBe(false);
});
