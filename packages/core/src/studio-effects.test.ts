import { expect, it } from "vitest";
import { type StudioClip, StudioTimeline } from "./studio.ts";
import type { StudioEffect } from "./studio-effect-model.ts";
import {
  studioCoverPoints,
  studioCurveAt,
  studioEffectRange,
  studioEffectSpans,
  studioFrameAt,
  studioPictureTimeline,
  studioProtectionReduced,
  studioTimelineEdit,
  studioTimelineV2,
} from "./studio-effects.ts";

const clip: StudioClip = { id: "a", take: "garden", startMs: 0, endMs: 6000, rate: 1 };
const timeline: StudioTimeline = { aspect: "source", fps: 30, clips: [clip] };
const zoom: StudioEffect = {
  id: "first",
  kind: "zoom",
  origin: "manual",
  parts: studioEffectRange(timeline, 0, 1800),
  x: 0.25,
  y: 0.55,
  scale: 2,
  toX: 0.85,
};
const mask: StudioEffect = {
  id: "m1",
  kind: "cover",
  origin: "manual",
  extent: "range",
  parts: studioEffectRange(timeline, 2000, 4000),
  x: 0.5,
  y: 0.5,
  width: 0.25,
  height: 0.25,
};
const two = StudioTimeline.parse({
  ...timeline,
  schemaVersion: 2,
  effects: [zoom, { ...zoom, id: "second", parts: studioEffectRange(timeline, 3650, 5900) }, mask],
});

it("evaluates two independent lenses and a timed cover without splitting the take", () => {
  expect(two.clips).toEqual([clip]);
  expect(studioFrameAt(two, 900)?.zoom.scale).toBe(2);
  expect(studioFrameAt(two, 2200)?.zoom.scale).toBe(1);
  expect(studioFrameAt(two, 4100)?.zoom.scale).toBeGreaterThan(1);
  expect(studioFrameAt(two, 6000)).toBeNull();
  for (let i = 0; i < 180; i++)
    expect(studioFrameAt(two, (i * 1000) / 30)?.clip.masks?.length).toBe(i >= 60 && i < 120 ? 1 : 0);
});
it("rejects ambiguous, overlapping, dangling, duplicated and malformed effects", () => {
  for (const invalid of [
    { ...two, clips: [{ ...clip, zoom: { x: 0, y: 0, scale: 1.5 } }] },
    { ...two, effects: [zoom, { ...zoom, id: "duplicate" }] },
    { ...two, effects: [mask, mask] },
    { ...two, effects: [{ ...mask, kind: "secret" }] },
    { ...two, effects: [{ ...mask, x: 0.9 }] },
    { ...two, effects: [{ ...mask, parts: [{ clipId: "b", fromMs: 10, toMs: 20 }] }] },
    { ...two, effects: [{ ...mask, parts: [{ clipId: "a", fromMs: 20, toMs: 20 }] }] },
    { ...two, effects: [{ ...mask, extent: "clip" }] },
    { ...two, effects: Array.from({ length: 33 }, (_, i) => ({ ...mask, id: String(i) })) },
    { ...two, schemaVersion: undefined },
  ])
    expect(StudioTimeline.safeParse(invalid).success).toBe(false);
  expect(
    StudioTimeline.safeParse({
      ...two,
      effects: [zoom, { ...zoom, id: "other", parts: studioEffectRange(timeline, 1800, 1900) }],
    }).success,
  ).toBe(true);
});
it("retains a single animation across a pure split and anchors masks when retiming either half", () => {
  const t: StudioTimeline = {
    ...two,
    effects: [zoom, mask].map((e) => ({ ...e, parts: studioEffectRange(timeline, 1000, 4000) })),
  };
  const clips = [
    { ...clip, endMs: 2500 },
    { ...clip, startMs: 2500, id: "b" },
  ];
  const split = StudioTimeline.parse(studioTimelineEdit(t, clips));
  expect(split.effects).toHaveLength(2);
  for (let i = 0; i < 180; i++) {
    const ms = (i * 1000) / 30;
    expect(studioFrameAt(split, ms)?.zoom).toEqual(studioFrameAt(t, ms)?.zoom);
  }
  const fast = StudioTimeline.parse(
    studioTimelineEdit(
      split,
      clips.map((c) => ({ ...c, rate: c.id === "b" ? 2 : 1 })),
    ),
  );
  for (const span of studioEffectSpans(fast)) expect(span).toMatchObject({ startMs: 1000, endMs: 3250 });
  expect(studioFrameAt(fast, 2750)?.ms).toBe(3000);
  expect(studioProtectionReduced(t, fast)).toBe(false);
});
it("preserves legacy source times without rewriting the old revision or changing its framing", () => {
  const old: StudioTimeline = {
    ...timeline,
    clips: [
      {
        ...clip,
        startMs: 1000,
        endMs: 7000,
        rate: 2,
        zoom: { startMs: 500, endMs: 1500, x: 0.2, y: 0.2, scale: 1.5 },
        masks: [{ kind: "cover", x: 0.1, y: 0.1, width: 0.3, height: 0.3 }],
      },
    ],
  };
  const raw = JSON.stringify(old);
  const next = StudioTimeline.parse(studioTimelineV2(old));
  expect(next.effects?.[0]?.parts).toEqual([{ clipId: "a", fromMs: 2000, toMs: 4000 }]);
  expect(next.effects?.[1]?.parts).toEqual([{ clipId: "a", fromMs: 1000, toMs: 7000 }]);
  expect(studioTimelineV2(next)).toEqual(next);
  for (let i = 0; i < 90; i++)
    expect(studioFrameAt(next, (i * 1000) / 30)?.zoom).toEqual(studioFrameAt(old, (i * 1000) / 30)?.zoom);
  expect(JSON.stringify(old)).toBe(raw);
});
it("F4 fractional frame edges survive the source clock round trip for instant lenses", () => {
  for (const fps of [30, 60, 120] as const) {
    for (const rate of [0.25, 1.5, 16]) {
      const startMs = 1000 / fps;
      const endMs = 5000 / fps;
      const zoom = { x: 0.2, y: 0.35, style: "instant" as const, scale: 2, startMs, endMs };
      const shot = { ...clip, startMs: 2345, endMs: 5345, rate, zoom };
      const old = StudioTimeline.parse({ ...timeline, fps, clips: [shot] });
      const next = StudioTimeline.parse(JSON.parse(JSON.stringify(studioTimelineV2(old))));
      for (const at of [startMs - 0.000001, startMs, endMs - 0.000001, endMs]) {
        expect(studioFrameAt(next, at)?.zoom.scale).toBe(studioFrameAt(old, at)?.zoom.scale);
      }
      const offGrid = studioTimelineV2({
        ...old,
        clips: [{ ...shot, zoom: { ...zoom, startMs: startMs + 0.000001, endMs: endMs + 0.000001 } }],
      });
      expect(studioFrameAt(offGrid, startMs)?.zoom.scale).toBe(1);
      expect(studioFrameAt(offGrid, endMs)?.zoom.scale).toBe(2);
    }
  }
});

it("F4 fractional cuts keep a single legacy lens on its own frame clock", () => {
  const zoom = { x: 0.2, y: 0.35, style: "instant" as const, scale: 2, startMs: 1000 / 30, endMs: 5000 / 30 };
  for (const endMs of [196, 200, 204]) {
    const old = StudioTimeline.parse({
      ...timeline,
      clips: [
        { ...clip, endMs },
        { ...clip, id: "right", startMs: 2345, zoom },
      ],
    });
    const next = StudioTimeline.parse(studioTimelineV2(old));
    for (const t of [old, next]) {
      expect(studioFrameAt(t, endMs)?.clip.id).toBe("right");
      expect(studioFrameAt(t, endMs - 0.001)?.clip.id).toBe("a");
      for (const offset of [-0.01, 0, 0.01]) {
        expect(studioFrameAt(t, 7000 / 30 + offset)?.zoom.scale).toBe(offset < 0 ? 1 : 2);
        expect(studioFrameAt(t, 11000 / 30 + offset)?.zoom.scale).toBe(offset < 0 ? 2 : 1);
      }
      expect([7, 8, 9, 10, 11].map((i) => studioFrameAt(t, (i * 1000) / 30)?.zoom.scale)).toEqual([2, 2, 2, 2, 1]);
    }
  }
});

it("keeps the legacy 0.001 ms exit tolerance only at a clip seam, without extending any ranges", () => {
  const lens = { x: 0.25, y: 0.4, scale: 2 };
  const cover = { kind: "cover", x: 0.1, y: 0.2, width: 0.2, height: 0.2 } as const;
  for (const [rate, endMs, startMs, connected] of [
    [1.5, 666.666, 0, true],
    [1.5, 666.667, 0, true],
    [1.5, 666.665, 0, false],
    [1, 999.999, 0, true],
    [1, 999.9995, 0.0001, false],
  ] as const) {
    const old = StudioTimeline.parse({
      ...timeline,
      fps: 60,
      clips: [
        { ...clip, startMs: 300, endMs: 1300, rate, zoom: { ...lens, endMs }, masks: [cover] },
        { ...clip, id: "b", startMs: 1300, endMs: 2800, rate: 1.5, zoom: { ...lens, x: 0.75, startMs } },
      ],
    });
    const next = StudioTimeline.parse(studioTimelineV2(old));
    const seam = 1000 / rate;
    expect(studioCurveAt(next, 0)?.exiting).toBe(!connected);
    expect(studioCurveAt(next, seam + 1)?.entering).toBe(!connected);
    if (endMs < seam) expect(studioCurveAt(next, (endMs + seam) / 2)).toBeNull();
    expect(studioEffectSpans(next)[0]?.endMs).toBeLessThanOrEqual(seam);
    expect(studioCoverPoints(next, clip.take)).toEqual([300, 1300]);
    for (let frame = 0; frame < 100; frame++) {
      const at = (frame * 1000) / 60;
      const prior = studioFrameAt(old, at)!.zoom;
      const result = studioFrameAt(next, at)!.zoom;
      expect(result.scale).toBeCloseTo(prior.scale, 9);
      expect(result.x).toBeCloseTo(prior.x, 9);
    }
    const manual = StudioTimeline.parse({ ...next, effects: next.effects!.map((e) => ({ ...e, origin: "manual" })) });
    expect(studioCurveAt(manual, 0)?.exiting).toBe(endMs < seam);
    expect(studioCurveAt(manual, 0)?.end).toBeLessThanOrEqual(seam);
  }
});
it("retains the next lens focus when a legacy zoom starts at the exclusive end of its clip", () => {
  const lens = { x: 0.25, y: 0.4, scale: 2 };
  const old = StudioTimeline.parse({
    ...timeline,
    clips: [
      {
        ...clip,
        startMs: 300,
        endMs: 1300,
        zoom: { ...lens, startMs: 1000, endMs: 1000.0005 },
        masks: [{ kind: "cover", x: 0, y: 0, width: 0.2, height: 0.3 }],
      },
      { ...clip, id: "b", startMs: 1300, endMs: 2800, rate: 1.5, zoom: { ...lens, x: 0.75 } },
    ],
  });
  const next = StudioTimeline.parse(JSON.parse(JSON.stringify(studioTimelineV2(old))));
  expect(studioEffectSpans(next).map((s) => [s.effect.kind, s.startMs, s.endMs])).toEqual([
    ["cover", 0, 1000],
    ["zoom", 1000, 2000],
  ]);
  expect(studioCurveAt(next, 999.9999)).toBeNull();
  expect(studioCoverPoints(next, clip.take)).toEqual([300, 1300]);
  expect(studioProtectionReduced(old, next)).toBe(false);
  for (const ms of [0, 999, 1000, 1100, 1600])
    expect(studioFrameAt(next, ms)?.zoom).toEqual(studioFrameAt(old, ms)?.zoom);
  const trimmed = studioTimelineEdit(next, next.clips.slice(1));
  expect(studioCurveAt(trimmed, 0)?.entering).toBe(true);
  const cut = studioTimelineEdit(next, [{ ...next.clips[0]!, endMs: 1200 }, next.clips[1]!]);
  expect(StudioTimeline.parse(cut).clips[0]?.legacyZoomEnd).toBeUndefined();
  expect(studioCurveAt(cut, 900)?.entering).toBe(true);
  expect(StudioTimeline.safeParse({ ...old, clips: next.clips }).success).toBe(false);
});
it("checks both extensions of retained clip IDs without inheriting covers from unchanged replays", () => {
  const clips = [
    { ...clip, id: "left", endMs: 2000 },
    { ...clip, startMs: 2000, endMs: 4000 },
    { ...clip, id: "right", startMs: 4000 },
    { ...clip, id: "replay" },
  ];
  const prior = StudioTimeline.parse({
    ...two,
    clips,
    effects: [
      { ...mask, parts: [{ clipId: "left", fromMs: 0, toMs: 2000 }] },
      { ...mask, id: "right-mask", parts: [{ clipId: "right", fromMs: 4000, toMs: 6000 }] },
      { ...mask, id: "replay-mask", parts: [{ clipId: "replay", fromMs: 2000, toMs: 4000 }] },
    ],
  });
  expect(studioProtectionReduced(prior, prior)).toBe(false);
  const restored = studioTimelineV2(timeline);
  const protect = (fromMs: number, toMs: number, id: string) => ({
    ...mask,
    id,
    parts: [{ clipId: clip.id, fromMs, toMs }],
  });
  const left = protect(0, 2000, "first");
  const right = protect(4000, 6000, "last");
  expect(studioProtectionReduced(prior, restored)).toBe(true);
  expect(studioProtectionReduced(prior, { ...restored, effects: [left] })).toBe(true);
  expect(studioProtectionReduced(prior, { ...restored, effects: [right] })).toBe(true);
  expect(studioProtectionReduced(prior, { ...restored, effects: [left, right] })).toBe(false);
});

it("tests coverage across time and spatial unions instead of comparing effect identifiers", () => {
  const left = { ...mask, width: 0.125 };
  const right = { ...mask, id: "m2", x: 0.625, width: 0.125 };
  expect(studioProtectionReduced(two, { ...two, effects: [left, right] })).toBe(false);
  expect(
    studioProtectionReduced(two, {
      ...two,
      effects: [left, { ...right, parts: studioEffectRange(timeline, 2001, 4000) }],
    }),
  ).toBe(true);
  expect(studioProtectionReduced(two, { ...two, effects: [{ ...mask, enabled: false }] })).toBe(true);
  expect(studioProtectionReduced(two, { ...two, effects: [] })).toBe(true);
});
it("A11 protects the complete held picture across cuts in both directions without covering a replay", () => {
  const source = { ...two, effects: [{ ...mask, parts: studioEffectRange(two, 304, 308) }] };
  const split = studioTimelineEdit(source, [
    { ...clip, endMs: 200 },
    { ...clip, id: "mid", startMs: 200, endMs: 400 },
    { ...clip, id: "end", startMs: 400 },
  ]);
  const t = { ...split, clips: [...split.clips, { ...clip, id: "replay" }] };
  expect(studioCoverPoints(t, clip.take)).toEqual([304, 308]);
  const frames = studioPictureTimeline(t, clip.take, [
    { ms: 304, before: 100, after: 800 },
    { ms: 308, before: 100, after: 800 },
  ]);
  const protectedAt = (ms: number) => !!studioFrameAt(frames, ms)?.clip.masks?.length;
  expect([0, 100, 199, 200, 350, 420, 799, 800, 6305].map(protectedAt)).toEqual([
    false,
    true,
    true,
    true,
    true,
    true,
    true,
    false,
    false,
  ]);
  expect(studioFrameAt(studioPictureTimeline(t, clip.take, []), 100)?.clip.masks).toHaveLength(1);
  expect(studioCoverPoints(t, clip.take)).toEqual([304, 308]);
});

it.each([300, 1250])("keeps a held picture covered after a transcript cut with the cover at %i", (ms) => {
  const source = { ...two, effects: [{ ...mask, parts: studioEffectRange(two, ms, ms + 20) }] };
  const cut = studioTimelineEdit(source, [
    { ...clip, endMs: 1000 },
    { ...clip, id: "right", startMs: 1200 },
  ]);
  // Add a separate occurrence without copying the authored cover with it.
  cut.clips.push({ ...clip, id: "replay" });
  const windows = [ms, ms + 20].map((at) => ({ ms: at, before: 100, after: 1400 }));
  const frames = StudioTimeline.parse(studioPictureTimeline(cut, clip.take, windows));
  const covered = (t: number) => !!studioFrameAt(frames, t)?.clip.masks?.length;
  expect([0, 100, 999, 1000, 1199, 1200, 6200].map(covered)).toEqual([false, true, true, true, true, false, false]);
  expect(studioCoverPoints(cut, clip.take)).toEqual([ms, ms + 20]);
});

it("A09 keeps a copied left half independent even when it is adjacent to the original right half", () => {
  const a = { ...clip, endMs: 2500 };
  const b = { ...clip, id: "b", startMs: 2500 };
  const split = studioTimelineEdit({ ...two, effects: [mask] }, [a, b]);
  const copy = { ...a, id: "copy" };
  const edited = StudioTimeline.parse(studioTimelineEdit(split, [a, copy, b], new Map([[copy.id, a.id]])));
  expect(edited.effects?.map((e) => e.parts.map((p) => p.clipId))).toEqual([["a"], ["copy"], ["b"]]);
  const effect = edited.effects![1]!;
  expect(effect.id).not.toBe(mask.id);
  if (effect.kind !== "cover") throw Error("missing cover");
  effect.x = 0;
  expect(studioFrameAt(edited, 4900)?.clip.masks?.[0]?.x).toBe(0);
  expect(studioFrameAt(edited, 5200)?.clip.masks?.[0]?.x).toBe(mask.x);
});

it("does not associate a duplicate with another occurrence or interpolate across a deleted sentence", () => {
  const dup = StudioTimeline.parse(studioTimelineEdit(two, [clip, { ...clip, id: "b" }]));
  expect(dup.effects).toHaveLength(6);
  expect(new Set(dup.effects?.map((e) => e.id)).size).toBe(6);
  const cut = StudioTimeline.parse(
    studioTimelineEdit(two, [
      { ...clip, endMs: 2500 },
      { ...clip, startMs: 3500, id: "b" },
    ]),
  );
  expect(cut.effects?.filter((e) => e.kind === "cover")).toHaveLength(2);
  expect(studioProtectionReduced(two, cut)).toBe(false);
  expect(studioProtectionReduced(two, { ...cut, effects: cut.effects?.filter((e) => e.id === mask.id) })).toBe(true);
});

it("proposes all distinct click clusters while preserving locks, covers, rejections and manual lenses", async () => {
  const { studioZoomSuggestions } = await import("./studio-suggestions.ts");
  const clicks = [
    { ms: 500, x: 0.2, y: 0.1 },
    { ms: 2400, x: 0.75, y: 0.65 },
    { ms: 2650, x: 0.76, y: 0.65 },
    { ms: 4800, x: 0.3, y: 0.8 },
  ].map((c) => ({ ...c, kind: "down" as const }));
  const { suggestions } = studioZoomSuggestions(timeline, clip.take, clicks);
  expect(suggestions.map((s) => [s.startMs, s.endMs])).toEqual([
    [50, 1800],
    [1950, 3950],
    [4350, 6000],
  ]);
  expect(studioZoomSuggestions(timeline, clip.take, clicks).suggestions).toEqual(suggestions);
  const masked: StudioTimeline = {
    ...two,
    effects: [
      { ...mask, width: 0.3 },
      { ...zoom, parts: studioEffectRange(two, 4300, 5600) },
    ],
  };
  const remaining = studioZoomSuggestions(masked, clip.take, clicks);
  expect(remaining.suggestions).toEqual(suggestions.slice(0, 1));
  expect(remaining.skipped.protected).toBe(2);
  expect(
    studioZoomSuggestions(
      { ...masked, dismissedZooms: remaining.suggestions.map((s) => s.effect.id) },
      clip.take,
      clicks,
    ).suggestions,
  ).toHaveLength(0);
  expect(
    studioZoomSuggestions({ ...timeline, clips: [{ ...clip, locked: true }] }, clip.take, clicks).suggestions,
  ).toHaveLength(0);
  expect(studioZoomSuggestions(timeline, clip.take, []).suggestions).toHaveLength(0);
});
