import { expect, it } from "vitest";
import type { StudioCamera, StudioClip, StudioTimeline } from "./studio.ts";
import { studioFrameAt } from "./studio-effects.ts";
import { studioCameraAt, studioCameraSections, studioFrameIndex } from "./studio-framing.ts";

const clip: StudioClip = { id: "main", take: "take", startMs: 0, endMs: 6000, rate: 1 };
const camera: StudioCamera = { layout: "overlay", x: 0.2, y: 0.3, size: 0.19 };

it.each([30, 60, 120] as const)("preserves the exact %i fps edge and covers a flash inside that frame", (fps) => {
  const at = (frame: number) => (frame * 1000) / fps;
  for (let i = 0; i < 6 * fps; i++) {
    expect(studioFrameIndex(at(i), fps)).toBe(i);
    const fromCut = 2000 + at(i) - 2000;
    expect(studioFrameIndex(fromCut, fps, "ceil")).toBe(i);
    expect(studioFrameIndex(fromCut, fps)).toBe(i);
    expect(studioFrameIndex(at(i), fps, "ceil")).toBe(i);
    if (i) expect(studioFrameIndex(at(i) - 0.001, fps)).toBe(i - 1);
    expect(studioFrameIndex(at(i) + 0.001, fps, "ceil")).toBe(i + 1);
  }
  const t: StudioTimeline = {
    aspect: "source",
    fps,
    clips: [clip],
    schemaVersion: 2,
    effects: [
      {
        kind: "cover",
        id: "protect",
        origin: "manual",
        extent: "range",
        x: 0.25,
        y: 0.25,
        width: 0.5,
        height: 0.5,
        parts: [{ clipId: clip.id, fromMs: at(31) + 0.25, toMs: at(31) + 0.5 }],
      },
    ],
  };
  for (const i of [32, 31, 30, 31]) expect(studioFrameAt(t, at(i))?.clip.masks?.length).toBe(i === 31 ? 1 : 0);
});

it("uses the union when a frame straddles a cut without importing highlights from another clip", () => {
  const t: StudioTimeline = {
    aspect: "source",
    fps: 30,
    clips: [
      { ...clip, endMs: 67 },
      { ...clip, id: "next", startMs: 67 },
    ],
    schemaVersion: 2,
    effects: (["cover", "highlight"] as const).map((kind) => ({
      kind,
      id: kind,
      origin: "manual",
      extent: "range",
      x: 0.25,
      y: 0.25,
      width: 0.5,
      height: 0.5,
      parts: [{ clipId: "next", fromMs: 68, toMs: 73 }],
    })),
  };
  expect(studioFrameAt(t, 2000 / 30)?.clip.masks?.map((m) => m.kind)).toEqual(["cover"]);
  expect(studioFrameAt(t, 70)?.clip.masks?.map((m) => m.kind)).toEqual(["highlight", "cover"]);
  expect(studioFrameAt(t, 100)?.clip.masks).toEqual([]);
});

it.each([0.25, 1, 1.5, 16])("keeps camera switches on the original presentation clock at %ix", (rate) => {
  const prior = 118;
  const c: StudioClip = {
    ...clip,
    startMs: 800,
    rate,
    camera,
    cameraCues: [
      { id: "between", fromMs: 809, toMs: 809.1, camera: { ...camera, layout: "hidden" } },
      { id: "first", fromMs: 908, toMs: 1457, camera: { ...camera, layout: "split" } },
      { id: "second", fromMs: 1457, toMs: 3211, camera: { ...camera, layout: "fullscreen" } },
      { id: "end", fromMs: 4822, toMs: 6000, camera: { ...camera, mirror: true } },
    ],
  };
  const sections = studioCameraSections(c, 30, prior);
  expect(sections[0]?.startMs).toBe(c.startMs);
  expect(sections.at(-1)?.endMs).toBe(c.endMs);
  const frame = (ms: number) => Math.round(((prior + (ms - c.startMs) / rate) * 30) / 1000);
  for (const [i, part] of sections.entries()) {
    if (i) expect(part.startMs).toBe(sections[i - 1]?.endMs);
    expect(frame(part.endMs)).toBeGreaterThan(frame(part.startMs));
    for (let n = frame(part.startMs); n < frame(part.endMs); n++) {
      const ms = Math.max(c.startMs, c.startMs + ((n * 1000) / 30 - prior) * rate);
      expect(part.camera).toEqual(studioCameraAt(c, ms));
    }
  }
});
