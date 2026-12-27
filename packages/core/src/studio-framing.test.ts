import { expect, it } from "vitest";
import { type StudioClip, StudioTimeline, studioDuration } from "./studio.ts";
import { studioFrameAt, studioProtectionReduced, studioTimelineEdit, studioTimelineV2 } from "./studio-effects.ts";
import {
  studioCameraAt,
  studioCameraChannels,
  studioCameraCoverage,
  studioCameraRange,
  studioCameraSections,
  studioCameraSquare,
  studioCropPixels,
} from "./studio-framing.ts";
import { StudioStyle, studioApplyStyle, studioStyleFrom } from "./studio-style.ts";

it("centers the cutout within the selected source pixels, including odd and minimum-size edge crops", () => {
  expect(studioCameraSquare(241, 120)).toEqual({ x: 60, y: 0, size: 120 });
  expect(studioCameraSquare(120, 241)).toEqual({ x: 0, y: 60, size: 120 });
  expect(studioCameraSquare(240, 120, { x: 0, y: 0.5, width: 0.3, height: 0.5 })).toEqual({ x: 6, y: 60, size: 60 });
  expect(studioCameraSquare(120, 241, { x: 0.75, y: 0.75, width: 0.25, height: 0.25 })).toEqual({
    x: 90,
    y: 195,
    size: 30,
  });
  expect(studioCameraSquare(18, 12, { x: 0.95, y: 0.95, width: 0.05, height: 0.05 })).toEqual({
    x: 16,
    y: 10,
    size: 2,
  });
});

const camera = { layout: "overlay" as const, x: 0.92, y: 0.81, size: 0.21 };
const area = { x: 0.4, y: 0.4, width: 0.15, height: 0.2 };
const cover = { kind: "cover" as const, ...area };
const clip: StudioClip = {
  id: "one",
  take: "a",
  startMs: 1000,
  endMs: 7000,
  rate: 2,
  camera,
  masks: [cover],
  zoom: { x: 0.5, y: 0.5, scale: 2, startMs: 500, endMs: 1500 },
};
const legacy: StudioTimeline = { aspect: "source", fps: 30, clips: [clip] };
const upgraded = studioTimelineV2(legacy);
const framed = StudioTimeline.parse({
  ...upgraded,
  clips: [
    {
      ...upgraded.clips[0],
      crop: { x: 0.25, y: 0, width: 0.5, height: 1 },
      cameraCues: [
        {
          id: "cue",
          fromMs: 3000,
          toMs: 4200,
          camera: { ...camera, layout: "split", brightness: 0.2, warmth: 0.4, mirror: true, crop: area },
        },
      ],
    },
  ],
});
it("clips the camera lane and split layout to the confirmed range on the source clock", () => {
  const c = framed.clips[0]!;
  const take = {
    camera: "face.mp4",
    cameraOffsetMs: 1200,
    cameraReceipt: { uploadId: "upload", state: "prefix" as const, version: 2, count: 2, durationMs: 2400 },
  };
  expect(studioCameraRange(c, take)).toEqual({ startMs: 1200, endMs: 3600 });
  expect(studioCameraRange(c, { ...take, cameraOffsetMs: -100 })).toEqual({ startMs: 1000, endMs: 2300 });
  expect(studioCameraRange({ ...c, startMs: 3600 }, take)).toBeUndefined();
  expect(studioCameraRange(c, { camera: "legacy.mp4" })).toEqual({ startMs: 1000, endMs: 7000 });
  expect(studioCameraSections(c, 30, 0, take).map((s) => [s.startMs, s.endMs, s.camera?.layout])).toEqual([
    [1000, 1200, undefined],
    [1200, 3000, "overlay"],
    [3000, 3600, "split"],
    [3600, 7000, undefined],
  ]);
  const single = { camera: "face.webm", cameraOffsetMs: 1200, cameraDurationMs: 2400 };
  expect(studioCameraCoverage({ ...single, durationMs: 4000 })).toEqual({
    state: "file",
    screenMs: 4000,
    range: { startMs: 1200, endMs: 3600 },
    gaps: [
      { startMs: 0, endMs: 1200 },
      { startMs: 3600, endMs: 4000 },
    ],
  });
  expect(studioCameraCoverage({ ...take, durationMs: 500 })).toMatchObject({
    range: null,
    gaps: [{ startMs: 0, endMs: 500 }],
  });
  expect(studioCameraCoverage({ camera: "legacy.mp4", durationMs: 4000 })).toBeUndefined();
  expect(studioCameraSections(c, 30, 0, single)).toEqual(studioCameraSections(c, 30, 0, take));
  expect(studioCameraRange(c, { ...single, cameraOffsetMs: -100 })).toEqual({ startMs: 1000, endMs: 2300 });
  expect(studioCameraRange(c, { ...take, cameraDurationMs: 500 })).toEqual({ startMs: 1200, endMs: 1700 });
  expect(studioCameraSections(c, 30, 0, { camera: "legacy.webm", cameraOffsetMs: 1200 })).toEqual(
    studioCameraSections(c, 30, 0),
  );
  const after = studioCameraSections({ ...c, startMs: 4300, cameraCues: undefined }, 30, 0, take);
  expect(after).toHaveLength(1);
  expect(after[0]?.camera).toBeUndefined();
  expect(framed.clips[0]?.cameraCues?.[0]?.toMs).toBe(4200);
});

it("keeps crop, camera and masks on their source clocks across splits and resets", () => {
  expect(studioCropPixels(1280, 720, framed.clips[0]?.crop)).toEqual({ x: 320, y: 0, w: 640, h: 720 });
  const c = framed.clips[0]!;
  expect(studioFrameAt(framed, 1000)?.clip.camera?.layout).toBe("split");
  expect(studioFrameAt(framed, 1600)?.clip.camera?.layout).toBe("overlay");
  expect(studioCameraChannels(studioCameraAt(c, 3000)!)).toMatchObject({ red: 1.32, green: 1.2, blue: 1.08 });
  const sections = studioCameraSections(c, 30, 0);
  expect(sections.map((s) => [s.startMs, s.endMs, s.camera?.layout])).toEqual([
    [1000, 3000, "overlay"],
    [3000, 4200, "split"],
    [4200, 7000, "overlay"],
  ]);
  expect(framed.clips).toHaveLength(1);
  const split = StudioTimeline.parse(
    studioTimelineEdit(framed, [
      { ...c, endMs: 3500 },
      { ...c, startMs: 3500, id: "right" },
    ]),
  );
  for (let i = 0; i < 90; i++) {
    const ms = (i * 1000) / 30,
      a = studioFrameAt(framed, ms),
      b = studioFrameAt(split, ms);
    expect(b?.clip.camera).toEqual(a?.clip.camera);
    expect(b?.zoom).toEqual(a?.zoom);
    expect(b?.clip.masks).toEqual([cover]);
  }
  expect(studioProtectionReduced(split, upgraded)).toBe(false);
  expect(StudioTimeline.safeParse({ ...framed, clips: [{ ...c, crop: { ...area, x: 0.98 } }] }).success).toBe(false);
  expect(
    StudioTimeline.safeParse({ ...framed, clips: [{ ...c, cameraCues: [...c.cameraCues!, ...c.cameraCues!] }] })
      .success,
  ).toBe(false);
});

it("copies only portable style data and preserves protected clips, times, effects and mix", () => {
  const source = {
    ...framed,
    aspect: "9:16" as const,
    wallpaper: "local/image.jpg",
    shadow: 0.38,
    cursorScale: 2,
    motion: "smooth" as const,
  };
  const style = studioStyleFrom(source, "Morning", source.clips[0]);
  expect(JSON.stringify(style)).not.toMatch(/\.jpg|take|id"|cover|startMs|endMs|cue|device|authorization/);
  expect(style.needsWallpaper).toBe(true);
  for (const invalid of [
    { ...style, version: 3 },
    { ...style, name: "/a/path" },
    { ...style, values: { ...style.values, wallpaper: "photo.jpg" } },
    { ...style, media: {} },
  ])
    expect(StudioStyle.safeParse(invalid).success).toBe(false);
  const target = {
    ...framed,
    wallpaper: "old.jpg",
    mix: { mode: "equal" as const },
    clips: framed.clips.map((c) => ({ ...c, locked: true })),
  };
  const applied = studioApplyStyle(target, style, "replacement.jpg");
  expect(applied).toMatchObject({
    wallpaper: "replacement.jpg",
    shadow: 0.38,
    cursorScale: 2,
    aspect: "source",
    mix: target.mix,
  });
  expect(applied.effects).toBe(target.effects);
  expect(applied.clips).toEqual(target.clips);
  expect(studioApplyStyle(target, style).wallpaper).toBeUndefined();
  expect(target.wallpaper).toBe("old.jpg");
});

it("F4 migrates clips with multiple takes, a nonzero in point, short lenses and extreme rates without rewriting the original", () => {
  const f4 = StudioTimeline.parse({
    ...legacy,
    fps: 120,
    clips: [0.25, 1.5, 16].map((rate, i) => ({
      ...clip,
      id: `f${i}`,
      take: i ? "b" : "a",
      rate,
      locked: i === 1,
      zoom: { x: 0.25, y: 0.86, scale: 2, style: i === 1 ? "loupe" : "classic", startMs: 5, endMs: 42 },
    })),
  });
  const raw = JSON.stringify(f4);
  const next = StudioTimeline.parse(studioTimelineV2(f4));
  expect(JSON.stringify(f4)).toBe(raw);
  expect(next.effects).toHaveLength(6);
  expect(next.clips[1]?.locked).toBe(true);
  expect(next.effects?.filter((e) => e.kind === "zoom").map((e) => e.parts[0]?.fromMs)).toEqual([
    1001.25, 1007.5, 1080,
  ]);
  expect(studioProtectionReduced(f4, next)).toBe(false);
  expect(studioDuration(next)).toBe(studioDuration(f4));
  for (const bad of [
    { ...f4, clips: [clip, clip] },
    { ...f4, clips: [null] },
    { ...next, schemaVersion: 99 },
    { ...next, effects: null },
  ])
    expect(StudioTimeline.safeParse(bad).success).toBe(false);
});

it("preserves source coverage across a deterministic sequence of random edits", () => {
  let state = upgraded as StudioTimeline,
    seed = 53;
  const random = () => {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  };
  for (let i = 0; i < 160; i++) {
    const list = state.clips.slice(),
      index = Math.floor(random() * list.length),
      current = list[index]!;
    const id = `part${i}`;
    const origins = new Map<string, string>();
    switch (i % 5) {
      case 0: {
        const mid = Math.round(current.startMs + (current.endMs - current.startMs) * (0.3 + 0.4 * random()));
        if (mid - current.startMs < 100 || current.endMs - mid < 100) break;
        list.splice(index, 1, { ...current, endMs: mid }, { ...current, id, startMs: mid });
        origins.set(id, current.id);
        break;
      }
      case 1:
        list[index] = { ...current, rate: [0.25, 1.5, 2, 16][i % 4]! };
        break;
      case 2:
        list.unshift({ ...current, id });
        origins.set(id, current.id);
        break;
      case 3:
        list.reverse();
        break;
      case 4:
        if (list.length > 1) list.splice(index, 1);
    }
    const result = StudioTimeline.parse(studioTimelineEdit(state, list, origins));
    expect(studioProtectionReduced(state, result)).toBe(false);
    const at = random() * studioDuration(result);
    const point = studioFrameAt(result, at);
    expect(point?.clip.masks).toEqual([cover]);
    expect(point?.ms).toBeGreaterThanOrEqual(point!.clip.startMs);
    expect(point?.ms).toBeLessThan(point!.clip.endMs);
    state = result;
  }
});
