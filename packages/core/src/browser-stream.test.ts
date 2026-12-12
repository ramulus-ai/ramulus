import { expect, it, vi } from "vitest";
import { BROWSER_FRAME_LIMIT, BrowserFrameReader, encodeBrowserFrame } from "./browser-stream.ts";

it("reassembles independent frames across chunk boundaries and skips heartbeats", () => {
  const first = new Uint8Array([1, 2, 3]);
  const last = new Uint8Array([4, 5]);
  const bytes = new Uint8Array([
    ...encodeBrowserFrame(first, 390, 844),
    ...encodeBrowserFrame(new Uint8Array(), 0, 0),
    ...encodeBrowserFrame(last, 820, 1180),
  ]);
  for (let size = 1; size <= bytes.length; size++) {
    const emit = vi.fn();
    const reader = new BrowserFrameReader();
    for (let i = 0; i < bytes.length; i += size) reader.push(bytes.subarray(i, i + size), emit);
    expect(emit.mock.calls).toEqual([
      [first, 390, 844],
      [last, 820, 1180],
    ]);
  }
});

it("rejects oversized lengths before receiving the body", () => {
  const header = new Uint8Array(8);
  new DataView(header.buffer).setUint32(0, BROWSER_FRAME_LIMIT + 1);
  expect(() => new BrowserFrameReader().push(header, vi.fn())).toThrow(RangeError);
});
