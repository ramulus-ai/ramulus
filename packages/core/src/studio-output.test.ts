import { expect, it } from "vitest";
import {
  type StudioOutputCapabilities,
  type StudioTake,
  StudioTimeline,
  studioGifTicks,
  studioOutputIssue,
  studioOutputPlan,
} from "./studio.ts";

const take: StudioTake = {
  id: "garden",
  width: 1280,
  height: 720,
  screen: "F1.mp4",
  durationMs: 6000,
  markers: [],
  hasAudio: false,
};
const timeline: StudioTimeline = {
  aspect: "source",
  fps: 60,
  clips: [{ id: "c", take: take.id, startMs: 0, endMs: 6000, rate: 1 }],
};
const caps: StudioOutputCapabilities = {
  formats: ["mp4", "gif"],
  resolutions: ["720p", "1080p", "4k"],
  qualities: ["compact", "balanced", "high"],
  gifSizes: [480, 800],
  maxPixelsPerSecond: 3840 * 2160 * 120,
};
const plan = (patch: Partial<StudioTimeline>) => studioOutputPlan({ ...timeline, ...patch }, take);

it("keeps legacy timelines byte-compatible and validates optional settings strictly", () => {
  expect(StudioTimeline.parse(timeline)).toEqual(timeline);
  for (const output of [{ format: "av1" }, { quality: 20 }, { gifSize: 801 }, { resolution: "8k" }, null]) {
    expect(StudioTimeline.safeParse({ ...timeline, output }).success).toBe(false);
  }
  expect(StudioTimeline.safeParse({ ...timeline, fps: 12, format: "gif" }).success).toBe(false);
  expect(studioOutputIssue(plan({}), undefined, false)).toBeUndefined();
  expect(studioOutputIssue(plan({ output: { quality: "high" } }), undefined, true)).toBe("studio_output_unsupported");
});

it.each([
  ["16:9", 1920, 1080, 800, 450],
  ["9:16", 1080, 1920, 450, 800],
  ["1:1", 1080, 1080, 800, 800],
  ["source", 1280, 720, 800, 450],
] as const)(
  "separates %s MP4 and GIF dimensions without changing the edit clock",
  (aspect, width, height, gifW, gifH) => {
    const mp4 = plan({ aspect, fps: 30 });
    expect(mp4.effective).toMatchObject({
      format: "mp4",
      width,
      height,
      frames: 180,
      durationMs: 6000,
      fps: 30,
      crf: 17,
      audio: true,
    });
    const gif = plan({ aspect, format: "gif", output: { resolution: "4k", quality: "high" } });
    expect(gif.requested).toMatchObject({ fps: 60, output: { resolution: "4k", quality: "high" } });
    expect(gif.effective).toEqual({
      format: "gif",
      width: gifW,
      height: gifH,
      frames: 72,
      durationMs: 6000,
      fps: 12,
      loop: true,
      audio: false,
      gifSize: 800,
    });
    expect(gif.editFrames).toBe(360);
    expect(timeline.fps).toBe(60);
  },
);

it("fits unusual source ratios inside the selected tier and retains legacy bounds", () => {
  const large = { ...take, width: 7681, height: 4321 };
  expect(studioOutputPlan(timeline, large).canvas).toEqual({ w: 3838, h: 2160 });
  expect(
    studioOutputPlan({ ...timeline, output: { resolution: "720p" } }, { ...take, width: 900, height: 1200 }).canvas,
  ).toEqual({ w: 720, h: 960 });
  expect(plan({ aspect: "9:16", output: { resolution: "4k" } }).canvas).toEqual({ w: 2160, h: 3840 });
  expect(plan({ aspect: "1:1", output: { resolution: "720p" } }).canvas).toEqual({ w: 720, h: 720 });
  expect(plan({ format: "gif", output: { gifSize: 480 } }).effective).toMatchObject({ width: 480, height: 270 });
});

it("checks capability downgrades, combinations and explicit 120 fps agreement without substitution", () => {
  const full = plan({ fps: 120, output: { resolution: "4k", quality: "high" } });
  expect(studioOutputIssue(full, caps, true)).toBeUndefined();
  expect(studioOutputIssue(full, caps, false)).toBe("studio_fps_unsupported");
  expect(studioOutputIssue(full, { ...caps, resolutions: ["720p"] }, true)).toBe("studio_output_unsupported");
  expect(studioOutputIssue(full, { ...caps, qualities: ["balanced"] }, true)).toBe("studio_output_unsupported");
  expect(studioOutputIssue(full, { ...caps, maxPixelsPerSecond: 1920 * 1080 * 30 }, true)).toBe("studio_output_rate");
  expect(studioOutputIssue(plan({ format: "gif" }), { ...caps, formats: ["mp4"] }, true)).toBe(
    "studio_format_unsupported",
  );
  expect(studioOutputIssue(plan({ format: "gif" }), { ...caps, gifSizes: [480] }, true)).toBe(
    "studio_output_unsupported",
  );
  expect(full.effective).toMatchObject({ width: 3840, height: 2160, fps: 120, quality: "high" });
});

it("changes CRF, size ranges and upscaling with output settings", () => {
  const share = plan({ output: { resolution: "720p", quality: "compact" } });
  const present = plan({ output: { resolution: "1080p", quality: "high" } });
  expect(share.upscaled).toBe(false);
  expect(present.upscaled).toBe(true);
  expect(share.videoCrf).toBeGreaterThan(present.videoCrf);
  expect(present.estimatedBytes.min).toBeLessThan(present.estimatedBytes.max);
  expect(share.estimatedBytes.max).toBeLessThan(present.estimatedBytes.max);
  expect(plan({ output: { quality: "compact" } }).estimatedBytes.max).toBeLessThan(plan({}).estimatedBytes.max);
});

it("uses cumulative timing for cuts and GIF delays across a full day", () => {
  for (const frame of [1, 2, 3, 72, 1000, 12 * 3600 * 24]) {
    expect(Math.abs(studioGifTicks(frame) * 10 - (frame * 1000) / 12)).toBeLessThanOrEqual(5);
  }
  const cuts = Array.from({ length: 100 }, (_, i) => ({
    id: String(i),
    take: "garden",
    startMs: 0,
    endMs: 67,
    rate: 1.5,
  }));
  const output = plan({ clips: cuts, format: "gif" });
  expect(output.editFrames).toBe(268);
  expect(output.effective.durationMs).toBe(4500);
  expect(studioOutputIssue(plan({ clips: [{ ...cuts[0]!, endMs: 1 }] }), caps, true)).toBe("studio_clip_too_short");
  expect(studioOutputIssue(plan({ clips: [{ ...cuts[0]!, endMs: 25 }], format: "gif" }), caps, true)).toBe(
    "studio_clip_too_short",
  );
});
