import { describe, expect, it } from "vitest";
import {
  StudioCapture,
  StudioMix,
  StudioTimeline,
  studioAudioPlan,
  studioCanReplaceVoiceover,
  studioFadeGain,
  studioMixLevels,
  studioReplaceVoiceover,
  studioTrimAudio,
} from "./studio.ts";

const clip = { id: "a", take: "t", startMs: 1000, endMs: 7000, rate: 2 };
const take = { mic: "mic.wav", system: "app.wav", screen: "video.mp4", hasAudio: true };
const path = ".ramulus-studio/library/sa-00000000-0000-0000-0000-000000000000/background.wav";
const region = { path, startMs: 1500, inMs: 500, outMs: 3500 };
const timeline = { clips: [clip], fps: 30, aspect: "source" };

describe("shared Studio routing and absolute mix", () => {
  it("preserves old timeline bytes and never doubles an input", () => {
    expect(StudioTimeline.parse(timeline)).toEqual(timeline);
    expect(studioAudioPlan({}, take, clip, 0)).toMatchObject({
      sources: { primary: "mic.wav", system: "app.wav", embedded: false },
      primaryGain: 1,
      systemGain: 0.24,
    });
    expect(studioAudioPlan({}, { ...take, mic: undefined }, clip, 0)).toMatchObject({
      sources: { primary: take.screen, embedded: true },
      primaryGain: 1,
      systemGain: 0.24,
    });
    expect(studioAudioPlan({}, { ...take, system: take.mic }, clip, 0).systemGain).toBe(0);
    expect(studioAudioPlan({}, { ...take, mic: undefined, hasAudio: false }, clip, 0).systemGain).toBe(1);
    expect(studioAudioPlan({}, { ...take, mic: undefined, hasAudio: false, system: undefined }, clip, 0)).toMatchObject(
      { primaryGain: 0, systemGain: 0 },
    );
  });
  it("keeps the sidechain active when the bed starts on a different take", () => {
    const mix = StudioMix.parse({
      mode: "equal",
      denoise: true,
      ducking: true,
      background: { ...region, startMs: 3000 },
    });
    const before = studioAudioPlan({ mix }, take, clip, 0);
    const after = studioAudioPlan({ mix }, { ...take, mic: undefined, hasAudio: false }, clip, 3000);
    expect(before.background).toBeUndefined();
    expect(before.primaryGain).toBe(1);
    expect(after.background).toBeDefined();
    expect(after.primaryGain).toBe(0);
    for (const plan of [before, after]) expect(plan).toMatchObject({ denoise: true, ducking: true });
    expect(studioAudioPlan({ mix: { ...mix, backgroundMuted: true } }, take, clip, 0).ducking).toBe(false);
    expect(studioAudioPlan({ mix: { ...mix, primaryMuted: true } }, take, clip, 3000)).toMatchObject({
      ducking: false,
      denoise: false,
    });
  });
  it("keeps legacy precision on custom entry, with mutes independent of source selection", () => {
    const legacy = { mode: "legacy", primaryMuted: true } as const;
    const custom = { ...legacy, ...studioMixLevels(legacy, true), mode: "custom" } as const;
    expect(custom.systemDb).not.toBe(-12.4);
    expect(studioAudioPlan({ mix: custom }, take, clip, 0).systemGain).toBeCloseTo(0.24, 14);
    expect(studioAudioPlan({ mix: legacy }, take, clip, 0)).toMatchObject({ primaryGain: 0, systemGain: 0.24 });
    expect(studioAudioPlan({ mix: { mode: "equal" } }, take, clip, 0).systemGain).toBe(1);
    const plan = studioAudioPlan({ mix: { mode: "custom", primaryDb: 12, systemDb: -6 } }, take, clip, 0);
    expect(plan.primaryGain).toBeCloseTo(3.981, 3);
    expect(plan.systemGain).toBeCloseTo(0.501, 3);
  });
  it("uses half-open accepted clicks on the output clock and mutes the complete clip", () => {
    const clicks = [999, 1000, 2500, 7000].map((ms) => ({ ms }));
    const edit = { clickSound: true, mix: { mode: "legacy", background: region, voiceovers: [region] } } as const;
    const mix = StudioMix.parse(edit.mix);
    expect(studioAudioPlan({ clickSound: true }, take, clip, 0, clicks).taps).toEqual([0, 750]);
    expect(studioAudioPlan({ clickSound: true }, take, { ...clip, cursorHidden: true }, 0, clicks).taps).toEqual([]);
    expect(studioAudioPlan({ mix, clickSound: true }, take, { ...clip, muted: true }, 0, clicks)).toMatchObject({
      primaryGain: 0,
      systemGain: 0,
      background: undefined,
      taps: [],
    });
  });
  it("replaces only an accepted interval, retaining the previous source offsets outside it", () => {
    const original = StudioMix.parse({ mode: "legacy", voiceovers: [region] });
    const accepted = studioReplaceVoiceover(original, { ...region, startMs: 2200, inMs: 0, outMs: 800 });
    expect(original.voiceovers).toEqual([region]);
    expect(accepted.voiceovers).toMatchObject([
      { startMs: 1500, inMs: 500, outMs: 1200 },
      { startMs: 2200, inMs: 0, outMs: 800 },
      { startMs: 3000, inMs: 2000, outMs: 3500 },
    ]);
    const background = { ...region, fadeInMs: 2000, fadeOutMs: 1000 };
    const second = studioAudioPlan({ mix: { ...accepted, background } }, take, clip, 3000);
    expect(second.background).toMatchObject({ offsetMs: 1500, sourceMs: 2000, fromMs: 0, toMs: 1500 });
    expect(second.voiceovers).toHaveLength(1);
    expect(studioFadeGain(background, 1500)).toBe(0.75);
    expect(studioFadeGain(background, 2500)).toBe(0.5);
  });
  it("retains both fades and source offsets after repeated punch-ins inside a ramp", () => {
    const original = { ...region, gainDb: -7, fadeInMs: 2000, fadeOutMs: 1000 };
    const mix = StudioMix.parse({ mode: "equal", voiceovers: [original] });
    const punch = (m: StudioMix, startMs: number, outMs: number) =>
      studioReplaceVoiceover(m, { path, startMs, inMs: 0, outMs });
    const edited = punch(punch(punch(mix, 2000, 500), 3000, 250), 3750, 250);
    const saved = StudioMix.parse(JSON.parse(JSON.stringify(edited)));
    for (const ms of [1750, 2500, 2750, 2999, 3250, 3499, 3500, 3749, 4000, 4250, 4499]) {
      const r = saved.voiceovers?.find((v) => ms >= v.startMs && ms < v.startMs + v.outMs - v.inMs);
      if (!r) throw Error("missing voiceover");
      expect(r.inMs + ms - r.startMs).toBe(original.inMs + ms - original.startMs);
      expect(r.gainDb).toBe(original.gainDb);
      expect(studioFadeGain(r, ms - r.startMs)).toBeCloseTo(studioFadeGain(original, ms - original.startMs), 12);
    }
    expect(mix.voiceovers).toEqual([original]);
  });
  it("keeps shortened, extended and cleared punched fades valid after a trim", () => {
    const original = { ...region, fadeInMs: 2000, fadeOutMs: 1000 };
    const mix = studioReplaceVoiceover(
      { mode: "legacy", voiceovers: [original] },
      { ...region, startMs: 2000, inMs: 0, outMs: 500 },
    );
    const left = mix.voiceovers?.[0];
    if (!left?.fadeInRamp) throw Error("missing ramp");
    const shortened = studioTrimAudio(left, { outMs: 750 });
    const extended = studioTrimAudio(left, { outMs: 1500 });
    const cleared = studioTrimAudio(left, { fadeInMs: 0 });
    expect(shortened.fadeInRamp).toEqual(left.fadeInRamp);
    expect(extended.fadeInRamp).toBeUndefined();
    expect(cleared.fadeInRamp).toBeUndefined();
    for (const background of [shortened, extended, cleared])
      expect(StudioMix.safeParse({ mode: "legacy", background }).success).toBe(true);
  });
  it("counts both remaining sides before upload and permits an exact replacement at capacity", () => {
    const voiceovers = Array.from({ length: 32 }, (_, i) => ({ ...region, startMs: i * 3000 }));
    const mix = StudioMix.parse({ mode: "legacy", voiceovers });
    expect(studioCanReplaceVoiceover(mix, { startMs: 200, inMs: 0, outMs: 200 })).toBe(false);
    expect(studioCanReplaceVoiceover(mix, { startMs: 0, inMs: 0, outMs: 3000 })).toBe(true);
  });
  it("rejects session state, unsafe references, invalid ranges and ambiguous changes", () => {
    for (const mix of [
      { mode: "legacy", solo: "system" },
      { mode: "equal", systemDb: 0 },
      { mode: "custom", primaryDb: 1 },
      { mode: "custom", primaryDb: 12.1, systemDb: -6 },
      { mode: "custom", primaryDb: 0, systemDb: -61 },
      { mode: "legacy", background: { ...region, path: "../secret.wav" } },
      { mode: "legacy", background: { ...region, inMs: 3500 } },
      { mode: "legacy", background: { ...region, fadeInMs: 3000, fadeOutMs: 1 } },
      { mode: "legacy", voiceovers: [{ ...region, fadeInMs: 500, fadeInRamp: { offsetMs: 600, durationMs: 1000 } }] },
      { mode: "legacy", voiceovers: [{ ...region, fadeOutMs: 250, fadeOutRamp: { offsetMs: 500, durationMs: 1000 } }] },
      { mode: "legacy", voiceovers: [region, region] },
    ])
      expect(StudioTimeline.safeParse({ ...timeline, mix }).success).toBe(false);
  });
  it("requires mic opt-in and accepts only a bounded input selection", () => {
    const capture = {
      targetId: "display:1",
      microphone: true,
      systemAudio: false,
      camera: false,
      fps: 30,
      microphoneName: "USB Mic",
    };
    expect(StudioCapture.parse(capture)).toEqual(capture);
    expect(StudioCapture.safeParse({ ...capture, microphone: false }).success).toBe(false);
    expect(StudioCapture.safeParse({ ...capture, microphoneName: "bad\0device" }).success).toBe(false);
  });
});
