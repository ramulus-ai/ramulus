import { expect, it } from "vitest";
import { type StudioClip, type StudioPointerSample, StudioTimeline } from "./studio.ts";
import { studioEffectRange, studioTimelineEdit } from "./studio-effects.ts";
import { studioZoomSuggestions } from "./studio-suggestions.ts";

const clip: StudioClip = { id: "first", take: "demo", startMs: 0, endMs: 6000, rate: 1 };
const base: StudioTimeline = { schemaVersion: 2, fps: 30, aspect: "source", clips: [clip], effects: [] };
const down = (ms: number, x = 0.2, y = 0.1) => ({ kind: "down" as const, ms, x, y });
const taps = [down(500), down(2400, 0.75, 0.65), down(2650, 0.76, 0.65), down(4800, 0.3, 0.8)];
function suggest(timeline: StudioTimeline, events: StudioPointerSample[] = taps) {
  const result = studioZoomSuggestions(timeline, clip.take, events);
  StudioTimeline.parse({
    ...timeline,
    effects: [...(timeline.effects ?? []), ...result.suggestions.map((s) => s.effect)],
  });
  return result;
}

it("keeps all F2 groups stable, with no cuts or repeats after accepting or dismissing", () => {
  const { suggestions } = suggest(base);
  expect(suggestions.map((s) => [s.startMs, s.endMs, s.count, s.effect.scale, s.effect.x, s.effect.y])).toEqual([
    [50, 1800, 1, 1.45, 0.2, 0.1],
    [1950, 3950, 2, 1.45, 0.75, 0.65],
    [4350, 6000, 1, 1.45, 0.3, 0.8],
  ]);
  expect(suggest(structuredClone(base)).suggestions).toEqual(suggestions);
  const [first, middle, last] = suggestions;
  if (!first || !middle || !last) throw new Error();
  const edited = {
    ...base,
    dismissedZooms: [middle.effect.id],
    effects: [
      { ...first.effect, enabled: false, locked: true },
      { ...last.effect, scale: 2 },
    ],
  };
  expect(suggest(edited)).toMatchObject({ suggestions: [], skipped: { dismissed: 1, occupied: 2 } });
  expect(suggest({ ...edited, dismissedZooms: [] }).suggestions).toEqual([middle]);
  // A decision belongs to the entire group, not just its first point and size.
  expect(suggest(edited, [down(2400, 0.75, 0.65), down(2650, 0.78, 0.65)]).suggestions).toHaveLength(1);
  expect(base.clips).toEqual([clip]);
});

it("preserves group bounds through pure splits, including splits without a press", () => {
  const split = studioTimelineEdit(base, [
    { ...clip, endMs: 400 },
    { ...clip, id: "b", startMs: 400, endMs: 2600 },
    { ...clip, id: "c", startMs: 2600, endMs: 4900 },
    { ...clip, id: "d", startMs: 4900 },
  ]);
  const result = suggest(split);
  expect(result.suggestions.map((s) => [s.startMs, s.endMs, s.count])).toEqual([
    [50, 1800, 1],
    [1950, 3950, 2],
    [4350, 6000, 1],
  ]);
  expect(result.suggestions.map((s) => s.effect.parts.map((p) => p.clipId))).toEqual([
    ["first", "b"],
    ["b", "c"],
    ["c", "d"],
  ]);
  const locked = suggest({ ...split, clips: split.clips.map((c) => (c.id === "c" ? { ...c, locked: true } : c)) });
  expect(locked.skipped.locked).toBe(1);
  expect(locked.suggestions.at(-1)?.endMs).toBe(2600);
  expect(locked.suggestions.flatMap((s) => s.effect.parts).every((p) => p.clipId !== "c")).toBe(true);
});

it("never lets discarded or repeated material, hidden cursors, crop or a locked lens bias another group", () => {
  const view: StudioTimeline = {
    ...base,
    clips: [
      { ...clip, startMs: 1000, endMs: 3000, rate: 2, crop: { x: 0.1, y: 0, width: 0.4, height: 1 } },
      { ...clip, id: "cut", startMs: 3500 },
      { ...clip, id: "hidden", cursorHidden: true },
    ],
  };
  const lens = {
    kind: "zoom" as const,
    origin: "manual" as const,
    locked: true,
    id: "mine",
    scale: 2,
    x: 0.3,
    y: 0.6,
    parts: studioEffectRange(view, 300, 500),
  };
  const result = suggest({ ...view, effects: [lens] }, [
    down(999),
    down(1100, 0.09),
    down(1200),
    down(1650),
    down(2100),
    down(3000),
    down(3510),
    down(6000),
  ]);
  expect(result.suggestions.map((g) => [g.startMs, g.endMs, g.count])).toEqual([
    [0, 300, 1],
    [500, 1000, 1],
    [1000, 2310, 1],
  ]);
  expect(result.skipped.occupied).toBe(1);
  const reused = { ...base, clips: [clip, { ...clip, id: "copy" }] };
  const [first, second] = suggest(reused, [down(500)]).suggestions;
  expect(first?.effect.id).not.toBe(second?.effect.id);
});

it("breaks groups on leave and timed protection, including a partial output frame", () => {
  const cover = {
    kind: "cover" as const,
    extent: "range" as const,
    id: "mask",
    origin: "manual" as const,
    x: 0.1,
    y: 0.05,
    width: 0.2,
    height: 0.2,
    parts: studioEffectRange(base, 1005, 1305),
  };
  const events: StudioPointerSample[] = [
    down(600),
    down(1001),
    down(1100),
    down(1305),
    down(1600),
    { kind: "leave", ms: 1650 },
    down(2200),
  ];
  const protectedResult = suggest({ ...base, effects: [cover] }, events);
  expect(protectedResult.skipped.protected).toBe(3);
  expect(protectedResult.suggestions.map((g) => g.count)).toEqual([1, 1, 1]);
  expect(suggest({ ...base, effects: [{ ...cover, enabled: false }] }, events).suggestions.map((g) => g.count)).toEqual(
    [5, 1],
  );
  expect(
    suggest(base, [
      { ...down(500), kind: "move" },
      { ...down(510), kind: "up" },
    ]).suggestions,
  ).toEqual([]);
});

it("uses output time for midpoint arbitration, keeping the denser group or the earlier tie", () => {
  const pick = (times: StudioPointerSample[]) =>
    suggest(base, times).suggestions.map((s) => [s.startMs, s.endMs, s.count, s.effect.x]);
  expect(pick([down(20), down(200, 0.8)])).toEqual([[0, 1320, 1, 0.2]]);
  expect(pick([down(20), down(200, 0.8), down(400, 0.81)])).toEqual([[0, 1700, 2, 0.8]]);
  expect(pick([down(1000), down(1100, 0.8), down(1200), down(1250)])).toEqual([
    [550, 1100, 1, 0.2],
    [1100, 2550, 2, 0.2],
  ]);
  expect(pick([down(1000), down(2250)])).toEqual([
    [550, 1625, 1, 0.2],
    [1625, 3550, 1, 0.2],
  ]);
});
