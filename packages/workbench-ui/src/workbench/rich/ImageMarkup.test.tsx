import { act, cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DrawStroke } from "../drawing.ts";
import { imagePoint, MarkupLayer, markedPng, useImageMarkup } from "./ImageMarkup.tsx";

const rect: DrawStroke = {
  id: "box",
  color: "#e5484d",
  tool: "rect",
  width: 3,
  points: [
    { x: 120, y: 80 },
    { x: 10, y: 20 },
  ],
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Image lightbox markup", () => {
  it.each([
    [0, 50, 30],
    [90, 60, 75],
    [180, 150, 70],
    [270, 140, 25],
  ])("maps display coordinates through %i degrees to the original pixels", (rotation, x, y) => {
    expect(imagePoint(0.25, 0.3, rotation, 200, 100)).toEqual({ x, y });
    expect(imagePoint(-1, 2, 0, 200, 100)).toEqual({ x: 0, y: 100 });
  });

  it("keeps slide histories separate, supports undo after clearing and discards the old redo branch", () => {
    const { result, rerender } = renderHook((index: number) => useImageMarkup(index), { initialProps: 0 });
    act(() => result.current.add(rect));
    const firstExport = result.current.exported;
    act(() => result.current.add({ ...rect, id: "second" }));
    act(() => firstExport());
    expect(result.current.dirty).toBe(true);
    act(() => result.current.add(null));
    expect(result.current.marked).toBe(false);
    act(() => result.current.move(-1));
    expect(result.current.history.cursor).toBe(2);
    expect(result.current.marked).toBe(true);
    act(() => result.current.move(-1));
    expect(result.current.history.cursor).toBe(1);
    act(() => result.current.exported());
    expect(result.current.dirty).toBe(false);
    act(() => result.current.move(-1));
    act(() => result.current.add({ ...rect, id: "replacement" }));
    expect(result.current.dirty).toBe(true);
    expect(result.current.history.strokes).toHaveLength(1);
    rerender(1);
    expect(result.current.history.cursor).toBe(0);
    expect(result.current.otherDirty).toBe(true);
    rerender(0);
    expect(result.current.history.strokes[0]?.id).toBe("replacement");
  });

  it("releases a cancelled pointer and commits exactly one drag in image space", () => {
    const { result } = renderHook(() => useImageMarkup(0));
    act(() => {
      result.current.setEditing(true);
      result.current.setTool("rect");
    });
    const { container } = render(<MarkupLayer markup={result.current} width={200} height={100} rotation={90} />);
    const c = container.querySelector("canvas")!;
    c.setPointerCapture = vi.fn();
    vi.spyOn(c, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 30, 50, 100));
    const begin = { pointerId: 1, isPrimary: true, button: 0, clientX: 20, clientY: 40 };
    fireEvent.pointerDown(c, begin);
    fireEvent.pointerMove(c, { ...begin, clientY: 60 });
    fireEvent.pointerCancel(c, begin);
    fireEvent.pointerUp(c, begin);
    expect(result.current.history.cursor).toBe(0);
    fireEvent.pointerDown(c, begin);
    fireEvent.pointerUp(c, { ...begin, clientX: 60, clientY: 120 });
    expect(result.current.history.cursor).toBe(1);
    expect(result.current.history.strokes[0]?.points).toEqual([
      { x: 20, y: 80 },
      { x: 180, y: 0 },
    ]);
  });

  it("exports only committed marks over the rotated full-size bitmap, leaving the source untouched", async () => {
    const img = document.createElement("img");
    Object.defineProperties(img, { naturalWidth: { value: 640 }, naturalHeight: { value: 360 } });
    const canvas = document.createElement("canvas");
    const ctx = {
      rotate: vi.fn(),
      translate: vi.fn(),
      drawImage: vi.fn(),
      strokeRect: vi.fn(),
      ellipse: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      beginPath: vi.fn(),
      stroke: vi.fn(),
    };
    vi.spyOn(document, "createElement").mockReturnValue(canvas);
    vi.spyOn(canvas, "getContext").mockReturnValue(ctx as unknown as CanvasRenderingContext2D);
    const png = new Blob(["edited"], { type: "image/png" });
    vi.spyOn(canvas, "toBlob").mockImplementation((cb) => cb(png));
    const history = { strokes: [rect, { ...rect, tool: "ellipse" as const }, rect], cursor: 2, exported: 0 };
    expect(await markedPng(img, history, 90)).toBe(png);
    expect([canvas.width, canvas.height]).toEqual([360, 640]);
    expect(ctx.rotate).toHaveBeenCalledWith(Math.PI / 2);
    expect(ctx.drawImage).toHaveBeenCalledWith(img, 0, 0, 640, 360);
    expect(ctx.strokeRect).toHaveBeenCalledExactlyOnceWith(10, 20, 110, 60);
    expect(ctx.ellipse).toHaveBeenCalledWith(65, 50, 55, 30, 0, 0, 2 * Math.PI);
  });
});
