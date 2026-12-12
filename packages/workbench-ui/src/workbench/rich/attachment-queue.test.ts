import { expect, it, vi } from "vitest";
import { AttachmentSlots, reserveImageProcessing } from "./attachment-queue.ts";

it("allows two small decodes, one large or compact decode, and releases the budget after cancellation", async () => {
  const png = (width: number, height: number) => {
    const bytes = new Uint8Array(24);
    bytes.set([0x89, 0x50, 0x4e, 0x47]);
    const view = new DataView(bytes.buffer);
    view.setUint32(16, width);
    view.setUint32(20, height);
    return new File([bytes], "test.png", { type: "image/png" });
  };
  const small = png(2000, 3000);
  const large = png(2001, 3000);
  const { signal } = new AbortController();
  const first = await reserveImageProcessing(small, false, signal);
  const second = await reserveImageProcessing(small, false, signal);
  first();
  for (const [file, compact] of [
    [large, false],
    [small, true],
    [new File([], "unknown.heic"), false],
  ] as const) {
    const abort = new AbortController();
    const paused = reserveImageProcessing(file, compact, abort.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    abort.abort();
    await expect(paused).rejects.toMatchObject({ name: "AbortError" });
  }
  second();
  (await reserveImageProcessing(large, false, signal))();
  const early = new AbortController();
  early.abort();
  await expect(reserveImageProcessing(small, false, early.signal)).rejects.toMatchObject({ name: "AbortError" });
});

it("bounds a batch and preserves FIFO order even when a full-budget image is waiting", async () => {
  const slots = new AttachmentSlots(2);
  const { signal } = new AbortController();
  const release = await slots.acquire(signal);
  const order: string[] = [];
  const photo = slots.acquire(signal, 2).then((done) => {
    order.push("photo");
    return done;
  });
  const file = slots.acquire(signal).then((done) => {
    order.push("file");
    return done;
  });
  await Promise.resolve();
  expect(order).toEqual([]);
  release();
  release();
  const finish = await photo;
  expect(order).toEqual(["photo"]);
  finish();
  (await file)();
  expect(order).toEqual(["photo", "file"]);
});

it("removes an aborted pending job and wakes the next file immediately", async () => {
  const slots = new AttachmentSlots(2);
  const { signal } = new AbortController();
  const release = await slots.acquire(signal);
  const abort = new AbortController();
  const start = vi.fn();
  const pending = slots.acquire(abort.signal, 2).then(start);
  const next = slots.acquire(signal);
  abort.abort();
  await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  expect(start).not.toHaveBeenCalled();
  (await next)();
  release();
});
