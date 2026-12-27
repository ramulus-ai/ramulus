import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type StudioMix, type StudioTake, type StudioTimeline, studioReplaceVoiceover } from "@ramulus/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderStudio } from "./render.ts";

const ready =
  spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8", timeout: 5000 }).stdout?.includes("libx264") &&
  spawnSync("ffprobe", ["-version"], { timeout: 5000 }).status === 0;
const ff = (...args: string[]) =>
  execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-threads", "1", ...args], {
    timeout: 15000,
    maxBuffer: 4 * 1024 * 1024,
  });

// Measure the decoded AAC, including resampling, cuts and whole-film loudness.
function amplitude(pcm: Buffer, hz: number, start = 1, end = 4) {
  const first = Math.round(start * 48000);
  const length = Math.round(end * 48000) - first;
  let sin = 0,
    cos = 0;
  for (let i = 0; i < length; i++) {
    const phase = (i * 2 * Math.PI * hz) / 48000;
    const value = pcm.readFloatLE((first + i) * 4);
    sin += value * Math.sin(phase);
    cos += value * Math.cos(phase);
  }
  return (2 * Math.hypot(sin, cos)) / length;
}

describe.skipIf(!ready)("Studio audio on the output clock", { timeout: 60_000 }, () => {
  let dir: string;
  const file = (name: string) => join(dir, name);
  const path = ".ramulus-studio/library/sa-00000000-0000-0000-0000-000000000001/test.wav";
  const voice = path.replace("1/", "2/");
  const timeline: StudioTimeline = {
    aspect: "source",
    padding: 0,
    radius: 0,
    fps: 30,
    clips: [
      { id: "left", take: "t", startMs: 0, endMs: 2500, rate: 1 },
      { id: "right", take: "t", startMs: 2500, endMs: 6000, rate: 1 },
    ],
  };
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "studio-audio-"));
    ff(
      "-f",
      "lavfi",
      "-i",
      "color=blue:s=96x64:r=30:d=6",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=800:sample_rate=48000:duration=6",
      "-c:v",
      "libx264",
      "-threads",
      "1",
      "-c:a",
      "aac",
      file("screen.mp4"),
    );
    for (const hz of [500, 1200, 1700, 2100])
      ff("-f", "lavfi", "-i", `sine=frequency=${hz}:sample_rate=48000:duration=6`, file(`${hz}.wav`));
    await writeFile(file("events.jsonl"), '{"kind":"down","x":0.5,"y":0.5,"ms":1250}\n');
  }, 30_000);
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  async function render(
    mix?: StudioMix,
    normalize = false,
    patch: Partial<StudioTake> = {},
    edit: Partial<StudioTimeline> = {},
  ) {
    const take: StudioTake = {
      id: "t",
      screen: file("screen.mp4"),
      mic: file("500.wav"),
      system: file("1200.wav"),
      hasAudio: true,
      width: 96,
      height: 64,
      durationMs: 6000,
      markers: [],
      ...patch,
    };
    const result = await renderStudio({
      takes: [take],
      timeline: { ...timeline, mix, normalize, ...edit },
      outputDir: dir,
      audioFiles: new Map([
        [path, file("1700.wav")],
        [voice, file("2100.wav")],
      ]),
    });
    const pcm = ff("-i", result.outputs.master, "-map", "0:a:0", "-af", "pan=mono|c0=c0", "-f", "f32le", "-");
    return { pcm, warnings: result.warnings };
  }
  it.each<[StudioMix | undefined, boolean, number]>([
    [undefined, false, -12.4],
    [{ mode: "legacy" }, true, -12.4],
    [{ mode: "equal" }, false, 0],
    [{ mode: "custom", primaryDb: 0, systemDb: -6 }, false, -6],
  ])("applies the absolute mix once across the cut (%j, normalize %s)", async (mix, normalize, expected) => {
    const { pcm } = await render(mix, normalize);
    const ratio = 20 * Math.log10(amplitude(pcm, 1200) / amplitude(pcm, 500));
    expect(Math.abs(ratio - expected)).toBeLessThan(0.5);
    expect(amplitude(pcm, 800)).toBeLessThan(0.0002);
  });
  it("keeps the mix at double speed after source trims and across a split", async () => {
    const { pcm } = await render(
      undefined,
      false,
      {},
      {
        clips: [
          { id: "left", take: "t", startMs: 1000, endMs: 3400, rate: 2 },
          { id: "right", take: "t", startMs: 3400, endMs: 6000, rate: 2 },
        ],
      },
    );
    for (const start of [0.25, 1.5]) {
      const level = (hz: number) => amplitude(pcm, hz, start, start + 0.75);
      expect(level(500)).toBeGreaterThan(0.1);
      expect(Math.abs(20 * Math.log10(level(1200) / level(500)) + 12.4)).toBeLessThan(0.5);
    }
  });
  it("uses the embedded fallback once, keeps single-source level and never boosts on mute", async () => {
    const { pcm } = await render(undefined, false, { mic: undefined });
    expect(amplitude(pcm, 800)).toBeGreaterThan(0.11);
    expect(amplitude(pcm, 1200)).toBeCloseTo(0.03, 2);
    const solo = await render(undefined, false, { mic: undefined, hasAudio: false });
    expect(amplitude(solo.pcm, 1200)).toBeCloseTo(0.125, 2);
    const muted = await render({ mode: "legacy", primaryMuted: true });
    expect(amplitude(muted.pcm, 1200)).toBeCloseTo(0.03, 2);
    expect(amplitude(muted.pcm, 500)).toBeLessThan(0.0002);
  });
  it("keeps the dry track on either side, ducks the supplied bed and carries its fade through a cut", async () => {
    const { pcm } = await render({
      mode: "equal",
      denoise: true,
      ducking: true,
      voiceovers: [{ path: voice, startMs: 2000, inMs: 100, outMs: 1100 }],
      background: { path, startMs: 0, inMs: 0, outMs: 6000, fadeInMs: 3000, fadeOutMs: 1000 },
    });
    expect(amplitude(pcm, 500, 1, 1.5)).toBeGreaterThan(0.1);
    expect(amplitude(pcm, 500, 2.25, 2.75)).toBeLessThan(0.001);
    expect(amplitude(pcm, 2100, 2.25, 2.75)).toBeGreaterThan(0.1);
    expect(amplitude(pcm, 500, 3.5, 4)).toBeGreaterThan(0.1);
    const bed = amplitude(pcm, 1700, 3.5, 4);
    expect(bed).toBeGreaterThan(0.025);
    expect(bed).toBeLessThan(0.065);
    expect(amplitude(pcm, 1700, 1, 1.5) / bed).toBeCloseTo(1.25 / 3, 1);
    expect(amplitude(pcm, 1700, 5.5, 6) / bed).toBeCloseTo(0.25, 1);
  });
  it.each([1016, 984])("keeps the confirmed voiceover on the sample clock across a %i ms cut", async (cut) => {
    const { pcm } = await render(
      { mode: "equal", voiceovers: [{ path: voice, startMs: 500, inMs: 0, outMs: 1000 }] },
      false,
      { system: undefined },
      {
        clips: [
          { id: "left", take: "t", startMs: 0, endMs: cut, rate: 1 },
          { id: "right", take: "t", startMs: 2000, endMs: 5000 - cut, rate: 1 },
        ],
      },
    );
    // Both cuts round to frame 30. A 16 ms skip or repeat breaks phase at
    // 2100 Hz, even if measuring each side in isolation gives the right gain.
    expect.soft(amplitude(pcm, 2100, 0.5, 1.5)).toBeCloseTo(0.125, 2);
    expect.soft(amplitude(pcm, 500, 1.486, 1.496)).toBeLessThan(0.005);
    expect.soft(amplitude(pcm, 500, 1.504, 1.514)).toBeGreaterThan(0.11);
  });
  it("matches every decoded narration sample across rate changes and fractional sample cuts", async () => {
    const mix: StudioMix = { mode: "equal", voiceovers: [{ path: voice, startMs: 500, inMs: 40, outMs: 1040 }] };
    const take = { mic: undefined, hasAudio: false, system: undefined };
    const uncut = await render(mix, true, take, {
      clips: [{ id: "main", take: "t", startMs: 0, endMs: 3000, rate: 1 }],
    });
    // The first two durations round down individually, but their sum rounds
    // up. The voiceover stays on the output clock at its original speed.
    const edited = await render(mix, true, take, {
      clips: [
        { id: "first", take: "t", startMs: 0, endMs: 1107, rate: 1.1 },
        { id: "second", take: "t", startMs: 2000, endMs: 2200, rate: 1.1 },
        { id: "last", take: "t", startMs: 3000, endMs: 4812, rate: 1 },
      ],
    });
    expect(amplitude(uncut.pcm, 2100, 0.5, 1.5)).toBeGreaterThan(0.05);
    expect(edited.pcm.equals(uncut.pcm)).toBe(true);
  });
  const camera = { layout: "overlay" as const, x: 1, y: 1, size: 0.25 };
  const clip = { id: "main", take: "t", startMs: 0, endMs: 6000, rate: 1, camera };
  const cue = { id: "switch", fromMs: 2000, toMs: 4000, camera: { ...camera, layout: "hidden" as const } };
  const switched = { schemaVersion: 2 as const, effects: [], clips: [{ ...clip, cameraCues: [cue] }] };
  it("preserves the gate and ducking release across a cut in the narration", async () => {
    // Small repeatable noise floor under a voiced harmonic pair. The second
    // burst ends exactly at the edit so that a reset is audible on both buses.
    const mic = file("bursts.wav");
    ff(
      "-f",
      "lavfi",
      "-i",
      "aevalsrc='0.0015*sin(2*PI*311*t)+(between(t,1,1.99999)+between(t,3,3.99999))*(0.105*sin(2*PI*230*t)+0.025*sin(2*PI*460*t))':s=48000:d=6",
      mic,
    );
    const background = { path, startMs: 2500, inMs: 0, outMs: 3500 };
    const plan: StudioMix = { mode: "equal", denoise: true, ducking: true, background };
    const source = { mic, system: undefined };
    const first = { ...timeline.clips[0]!, endMs: 4000 };
    const continuous = { clips: [{ ...first, endMs: 6000 }] };
    const split = { clips: [first, { ...timeline.clips[1]!, startMs: 4000 }] };
    const dry = (await render({ mode: "equal", background }, false, source, continuous)).pcm;
    const whole = (await render(plan, false, source, continuous)).pcm;
    const cut = (await render(plan, false, source, split)).pcm;
    const delta = (a: Buffer, b: Buffer, hz: number, start: number, end: number) =>
      20 * Math.log10(amplitude(a, hz, start, end) / amplitude(b, hz, start, end));
    expect(delta(cut, dry, 311, 0.25, 0.75)).toBeLessThan(-10);
    expect(Math.abs(delta(cut, dry, 230, 1.25, 1.75))).toBeLessThan(0.5);
    expect(delta(cut, dry, 1700, 3.25, 3.75)).toBeLessThan(-6);
    expect(Math.abs(delta(cut, dry, 1700, 4.8, 5.3))).toBeLessThan(0.5);
    expect(Math.abs(delta(cut, whole, 1700, 4.065, 4.085))).toBeLessThan(0.5);
    const gate = { mode: "equal", denoise: true } as const;
    // The short measurement window also picks up the much louder bed.
    const dryVoice = (await render({ mode: "equal" }, false, source, continuous)).pcm;
    const oneGate = (await render(gate, false, source, continuous)).pcm;
    const splitGate = (await render(gate, false, source, split)).pcm;
    // The low-level tone remains audible while the gate releases after speech.
    expect(Math.abs(delta(splitGate, oneGate, 311, 4.02, 4.06))).toBeLessThan(0.5);
    expect(delta(splitGate, dryVoice, 311, 4.02, 4.06)).toBeGreaterThan(-3);
  });
  it("ducks a background-only take as it enters after speech", async () => {
    const bare = { screen: file("screen.mp4"), width: 96, height: 64, hasAudio: false, durationMs: 6000, markers: [] };
    const { outputs } = await renderStudio({
      outputDir: dir,
      takes: [
        { ...bare, id: "one", mic: file("500.wav") },
        { ...bare, id: "two" },
      ],
      timeline: {
        ...timeline,
        normalize: false,
        mix: { mode: "equal", ducking: true, background: { path, startMs: 2500, inMs: 0, outMs: 3500 } },
        clips: [
          { ...timeline.clips[0]!, take: "one" },
          { ...timeline.clips[1]!, take: "two" },
        ],
      },
      audioFiles: new Map([[path, file("1700.wav")]]),
    });
    const pcm = ff("-i", outputs.master, "-map", "0:a:0", "-af", "pan=mono|c0=c0", "-f", "f32le", "-");
    expect(amplitude(pcm, 1700, 2.2, 2.4)).toBeLessThan(0.001);
    expect(amplitude(pcm, 1700, 2.52, 2.56)).toBeLessThan(0.09);
    expect(amplitude(pcm, 1700, 3, 4)).toBeGreaterThan(0.11);
    expect(amplitude(pcm, 500, 2.55, 3)).toBeLessThan(0.001);
  });
  it("preserves the selected level through both normalization passes and emits silence for a muted part", async () => {
    const first = timeline.clips[0]!;
    const second = timeline.clips[1]!;
    const { pcm } = await render(
      {
        mode: "custom",
        primaryDb: -6,
        systemDb: -12,
        denoise: true,
        ducking: true,
        background: { path, startMs: 0, inMs: 0, outMs: 6000 },
      },
      true,
      {},
      { clips: [{ ...first, muted: true }, second] },
    );
    for (const hz of [500, 1200, 1700]) expect(amplitude(pcm, hz, 0.5, 2)).toBeLessThan(0.0002);
    const level = (hz: number) => amplitude(pcm, hz, 3, 5);
    expect(level(500)).toBeGreaterThan(0.015);
    expect(Math.abs(20 * Math.log10(level(1200) / level(500)) + 6)).toBeLessThan(0.5);
    expect(level(1700)).toBeGreaterThan(0.015);
  });
  it("keeps the ducking release continuous across a camera-only switch", async () => {
    const mic = file("speech.wav");
    ff("-f", "lavfi", "-i", "aevalsrc='lt(t,2)*(lt(mod(n,96),48)-0.5)':s=48000:d=6", mic);
    const mix: StudioMix = {
      mode: "equal",
      ducking: true,
      background: { path, startMs: 0, inMs: 0, outMs: 6000 },
    };
    const take = { mic, system: undefined, camera: file("screen.mp4") };
    const before = await render(mix, false, take, { ...switched, clips: [clip] });
    const after = await render(mix, false, take, switched);
    const release = (pcm: Buffer) => amplitude(pcm, 1700, 2.065, 2.085);
    expect(release(before.pcm)).toBeLessThan(0.04);
    expect(Math.abs(20 * Math.log10(release(after.pcm) / release(before.pcm)))).toBeLessThan(0.5);
  });
  it("sounds only uncovered clicks from later camera sections", async () => {
    const events = file("switch.jsonl");
    await writeFile(events, [2500, 4500].map((ms) => JSON.stringify({ kind: "down", x: 0.5, y: 0.5, ms })).join("\n"));
    const { pcm } = await render(
      undefined,
      false,
      { mic: undefined, system: undefined, hasAudio: false, camera: file("screen.mp4"), events },
      {
        ...switched,
        clickSound: true,
        effects: [
          {
            id: "private",
            kind: "cover",
            origin: "manual",
            extent: "range",
            parts: [{ clipId: clip.id, fromMs: 2400, toMs: 2600 }],
            x: 0.25,
            y: 0.25,
            width: 0.5,
            height: 0.5,
          },
        ],
      },
    );
    expect(amplitude(pcm, 1150, 2.5, 2.625)).toBeLessThan(0.00001);
    expect(amplitude(pcm, 1150, 4.5, 4.625)).toBeGreaterThan(0.001);
  });
  it("preserves the previous voice envelope on both sides of punches across a clip boundary", async () => {
    const original = { path: voice, startMs: 0, inMs: 0, outMs: 6000, fadeInMs: 4000, fadeOutMs: 2000 };
    const head = studioReplaceVoiceover(
      { mode: "equal", voiceovers: [original] },
      { path, startMs: 1000, inMs: 0, outMs: 1000 },
    );
    const { pcm } = await render(studioReplaceVoiceover(head, { path, startMs: 4500, inMs: 0, outMs: 500 }));
    for (const [time, gain] of [
      [0.5, 0.125],
      [2.25, 0.5625],
      [3, 0.75],
      [4.25, 0.875],
      [5.5, 0.25],
    ] as const) {
      expect(amplitude(pcm, 2100, time - 0.125, time + 0.125) / 0.125).toBeCloseTo(gain, 1);
    }
  });
  it("removes clicks and added audio on muted clips and reports missing input separately", async () => {
    const { pcm, warnings } = await render(
      { mode: "legacy", background: { path, startMs: 0, inMs: 0, outMs: 6000 } },
      true,
      { events: file("events.jsonl") },
      { clickSound: true, clips: timeline.clips.map((c) => ({ ...c, muted: true })) },
    );
    expect(warnings).toEqual(expect.arrayContaining(["silent_audio", "muted_audio"]));
    expect(pcm.every((b) => b === 0)).toBe(true);
    const silent = { mic: undefined, system: undefined, hasAudio: false };
    const empty = await render(undefined, false, silent);
    expect(empty.warnings).toContain("no_audio_source");
    const tap = await render(undefined, false, { ...silent, events: file("events.jsonl") }, { clickSound: true });
    expect(amplitude(tap.pcm, 1150, 1.25, 1.375)).toBeGreaterThan(0.001);
  });
});
