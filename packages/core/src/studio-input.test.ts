import { expect, it } from "vitest";
import {
  StudioCapture,
  type StudioClip,
  StudioRequest,
  StudioShortcuts,
  studioAgentAction,
  studioCursorAllowed,
  studioShortcutFrames,
  studioTimelineValid,
} from "./studio.ts";

it("only expands legacy windows for explicit target capabilities", () => {
  expect(studioCursorAllowed({ cursorEvents: true }, "window")).toBe(true);
  expect(studioCursorAllowed({ cursorEvents: true }, "display")).toBe(false);
  expect(studioCursorAllowed({ cursorEvents: true, separateCursorTargets: [] }, "window")).toBe(false);
  expect(studioCursorAllowed({ separateCursorTargets: ["display"] }, "region")).toBe(false);
  expect(studioCursorAllowed({ separateCursorTargets: ["region"] }, "region")).toBe(true);
});

const base = { targetId: "window:1", camera: false, microphone: false, systemAudio: false, fps: 30 };
const hint = { ms: 1100, endMs: 1600, action: "save" as const };
const clip: StudioClip = { id: "clip", take: "take", startMs: 1000, endMs: 2000, rate: 2, showShortcuts: true };
it("accepts only finite authorized actions, never arbitrary input or overlapping intervals", () => {
  expect(StudioCapture.parse(base)).toEqual(base);
  expect(StudioCapture.parse({ ...base, shortcutHints: true })).toMatchObject({ shortcutHints: true });
  expect(StudioCapture.safeParse({ ...base, keys: true }).success).toBe(false);
  for (const invalid of [
    { ...hint, action: "paste" },
    { ...hint, text: "private" },
    { ...hint, keyCode: 1 },
    { ...hint, ms: -1 },
    { ...hint, endMs: hint.ms },
    { ...hint, endMs: 3000 },
    { ...hint, ms: NaN },
  ]) {
    expect(StudioShortcuts.safeParse([invalid]).success).toBe(false);
  }
  expect(StudioShortcuts.safeParse([hint, hint]).success).toBe(false);
  expect(StudioShortcuts.parse([hint])).toEqual([hint]);
});
it("projects hints on verified frames only and requires explicit display", () => {
  const take = { shortcuts: [hint] };
  expect(studioShortcutFrames(take, clip, 60)).toEqual([{ from: 3, to: 18, label: "⌘S" }]);
  expect(studioShortcutFrames(take, { ...clip, endMs: 1551 }, 60)).toEqual([{ from: 3, to: 16, label: "⌘S" }]);
  expect(studioShortcutFrames(take, { ...clip, showShortcuts: undefined }, 60)).toEqual([]);
  expect(studioShortcutFrames(take, { ...clip, startMs: 1101 }, 60)).toEqual([]);
  expect(
    studioShortcutFrames(take, { ...clip, masks: [{ x: 0, y: 0, width: 0.2, height: 0.3, kind: "cover" }] }, 60),
  ).toEqual([]);
  const timeline = { clips: [clip], aspect: "source" as const, fps: 60 as const };
  const media = {
    id: "take",
    durationMs: 2000,
    width: 50,
    height: 50,
    screen: "test.mp4",
    hasAudio: false,
    markers: [],
  };
  expect(studioTimelineValid(timeline, [media])).toBe(false);
  expect(studioTimelineValid(timeline, [{ ...media, ...take }])).toBe(true);
});

it("limits marker-only review to a versioned operator request without agent or timeline input", () => {
  const request = { action: "reviewMarkers", id: "p", version: 3 } as const;
  expect(StudioRequest.parse(request)).toEqual(request);
  expect(StudioRequest.parse({ ...request, acknowledgeMissingAudio: true })).toMatchObject(request);
  expect(studioAgentAction(request)).toBe(false);
  for (const patch of [{ agentId: "a" }, { version: undefined }, { timeline: {} }, { acknowledgeMissingAudio: false }])
    expect(StudioRequest.safeParse({ ...request, ...patch }).success).toBe(false);
});
