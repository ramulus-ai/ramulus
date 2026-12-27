import {
  type StudioClip,
  type StudioEffect,
  type StudioTimeline,
  studioEffectSpans,
  studioFrameAt,
  studioTimelineEdit,
} from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { breaksLock, dragEffect, duplicateEffect, effectIndex, moveBox, retimeEffect, zoomAt } from "./effects.ts";
import { paintLoupe, protectScreen, showScreen } from "./screen-paint.ts";
import { cutSpeech, segments, splitClip } from "./timeline.ts";

const clip: StudioClip = { id: "c", take: "t", startMs: 0, endMs: 6000, rate: 1 };
function zoom(id: string, fromMs: number, toMs: number): StudioEffect {
  return { kind: "zoom", id, origin: "manual", x: 0.25, y: 0.5, scale: 2, parts: [{ clipId: "c", fromMs, toMs }] };
}
function timeline(...effects: StudioEffect[]): StudioTimeline {
  return { clips: [clip], effects, schemaVersion: 2, fps: 30, aspect: "source" };
}
const view = (t: StudioTimeline) => effectIndex(t, segments(t.clips).spans);

it("adds inside a 300 ms vacancy, rejects 299 ms and reserves disabled blocks through their exclusive end", () => {
  const occupied = { ...zoom("a", 0, 1800), enabled: false };
  const index = view(timeline(occupied, zoom("b", 2100, 5000)));
  expect(zoomAt(index, 1799, "z").existing?.effect).toEqual(occupied);
  expect(zoomAt(index, 1800, "z").effect?.parts).toEqual([{ clipId: "c", fromMs: 1800, toMs: 2100 }]);
  expect(zoomAt(view(timeline(occupied, zoom("b", 2099, 5000))), 1800, "z")).toEqual({
    error: "gap",
    start: 1800,
    end: 2099,
  });
  expect(zoomAt(index, 6000, "z").error).toBe("end");
  expect(zoomAt(index, 2100, "z").existing?.effect.id).toBe("b");
});

it("snaps moves and handles to neighbors without losing a short effect left by a cut", () => {
  const index = view(timeline(zoom("a", 0, 1800), zoom("b", 2100, 2200), zoom("c", 3500, 5100)));
  const b = index.spans[1]!;
  expect(dragEffect(index, b, "move", -299, 2)).toEqual({ startMs: 1800, endMs: 1900 });
  expect(dragEffect(index, b, "move", 5000)).toEqual({ startMs: 3400, endMs: 3500 });
  expect(dragEffect(index, b, "right", -500)).toEqual({ startMs: 2100, endMs: 2200 });
  expect(dragEffect(index, b, "left", -500)).toEqual({ startMs: 1800, endMs: 2200 });
  expect(duplicateEffect(index, b, "new")).toMatchObject({ id: "new", parts: [{ fromMs: 2200, toMs: 2300 }] });
  const crowded = view(timeline(zoom("a", 100, 5900)));
  expect(duplicateEffect(crowded, crowded.spans[0]!, "new")).toBeUndefined();
});

it("permits a connected split, follows source time after 2×, and stops at a speech cut or a different take", () => {
  const t = timeline(zoom("a", 1000, 4000));
  const parts = splitClip(t.clips, 0, 2500, "r");
  const split = studioTimelineEdit(t, parts);
  const changed = studioTimelineEdit(split, parts.with(1, { ...parts[1]!, rate: 2 }));
  const index = view(changed);
  const a = index.spans[0]!;
  expect(a).toMatchObject({ startMs: 1000, endMs: 3250 });
  expect(studioFrameAt(changed, 2750)?.ms).toBe(3000);
  expect(retimeEffect(index.model, a.effect, dragEffect(index, a, "right", 100)).parts[1]?.toMs).toBe(4200);
  const cut = studioTimelineEdit(
    t,
    cutSpeech(t.clips, 0, { take: "t", startMs: 2300, endMs: 2600, text: "remove" }, "b"),
  );
  const result = view(cut);
  expect(result.zooms).toHaveLength(2);
  expect(dragEffect(result, result.zooms[0]!, "right", 1000).endMs).toBe(2300);
  const other = view({
    ...timeline(zoom("a", 100, 1000)),
    clips: [clip, { ...clip, id: "r", take: "other", startMs: 6000, endMs: 9000 }],
  });
  expect(dragEffect(other, other.zooms[0]!, "right", 10000).endMs).toBe(6000);
});

it("guards indirect retimes and removal while allowing a separate unlock", () => {
  const locked = { ...zoom("a", 0, 6000), locked: true };
  const t = timeline(locked);
  expect(breaksLock(t, studioTimelineEdit(t, [{ ...clip, rate: 2 }]))).toBe(true);
  expect(breaksLock(t, timeline())).toBe(true);
  expect(breaksLock(t, timeline({ ...locked, locked: false }))).toBe(false);
  const copied = studioTimelineEdit(t, [clip, { ...clip, id: "r" }]);
  expect(breaksLock(t, copied)).toBe(false);
  expect(studioEffectSpans(copied)[1]?.effect).toMatchObject({ locked: true, parts: [{ clipId: "r" }] });
});

it("clamps all eight handles, draws in reverse and keeps translations inside the source", () => {
  const box = { x: 0.25, y: 0.25, width: 0.5, height: 0.5 };
  for (const grip of ["nw", "n", "ne", "e", "se", "s", "sw", "w"] as const) {
    const resized = moveBox(box, grip, 0.125, -0.125);
    expect(resized.x).toBe(grip.includes("w") ? 0.375 : 0.25);
    expect(resized.y).toBe(grip.includes("n") ? 0.125 : 0.25);
    expect(resized.x + resized.width).toBe(grip.includes("e") ? 0.875 : 0.75);
    expect(resized.y + resized.height).toBe(grip.includes("s") ? 0.625 : 0.75);
  }
  expect(moveBox(box, "draw", -0.5, -0.5)).toEqual({ x: 0, y: 0, width: 0.25, height: 0.25 });
  expect(moveBox(box, "move", -2, 3)).toEqual({ ...box, x: 0, y: 0.5 });
});

it("repaints the cover above a crossing highlight inside the loupe", () => {
  const ctx = { drawImage: vi.fn(), strokeRect: vi.fn(), clearRect: vi.fn(), fillRect: vi.fn() };
  const canvas = { width: 100, height: 100, getContext: () => ctx } as unknown as HTMLCanvasElement;
  const box = { x: 0.25, y: 0.25, width: 0.25, height: 0.25 };
  paintLoupe(
    { videoWidth: 200, videoHeight: 200 } as HTMLVideoElement,
    canvas,
    { x: 0.5, y: 0.5, width: 0.4, crop: { x: 25, y: 25, size: 100 } },
    { width: 200, height: 200 },
    [
      { ...box, kind: "cover" },
      { ...box, kind: "highlight" },
    ],
  );
  expect(ctx.fillRect).toHaveBeenCalledWith(25, 25, 50, 50);
  expect(ctx.strokeRect.mock.invocationCallOrder[0]).toBeLessThan(ctx.fillRect.mock.invocationCallOrder[0]!);
});

it("redacts a private frame before either visible draw and rounds each edge outward", () => {
  const video = { videoWidth: 100, videoHeight: 50 } as HTMLVideoElement;
  const drawImage = vi.fn(),
    fillRect = vi.fn();
  const canvas = () =>
    ({
      width: 100,
      height: 50,
      getContext: () => ({ drawImage, fillRect, clearRect: vi.fn() }),
    }) as unknown as HTMLCanvasElement;
  const temp = canvas();
  const safe = protectScreen(video, temp, [{ kind: "cover", x: 0.202, y: 0.101, width: 0.21, height: 0.2 }]);
  showScreen(safe, canvas());
  paintLoupe(
    safe,
    canvas(),
    { x: 0.5, y: 0.5, width: 0.2, crop: { x: 0, y: 0, size: 20 } },
    { width: 200, height: 100 },
    [],
  );
  expect(fillRect).toHaveBeenCalledWith(19, 4, 24, 13);
  expect(drawImage.mock.calls.map(([source]) => source)).toEqual([video, temp, temp]);
  expect(fillRect.mock.invocationCallOrder[0]).toBeLessThan(drawImage.mock.invocationCallOrder[1]!);
  fillRect.mockImplementation(() => {
    throw Error("draw failed");
  });
  expect(() => protectScreen(video, temp, [{ kind: "cover", x: 0, y: 0, width: 1, height: 1 }])).toThrow();
  expect(drawImage.mock.calls.filter(([source]) => source === temp)).toHaveLength(2);
});
