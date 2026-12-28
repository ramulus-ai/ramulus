// @vitest-environment node
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StudioSpeech, StudioTimeline } from "@ramulus/core";
import { expect, it } from "vitest";
import { parseSherpaAsrOutput } from "../voice/recognizer.ts";
import { roughCut, transcribeTake } from "./analysis.ts";
import { captionTrack, srt } from "./layers.ts";
import { renderStudio } from "./render.ts";
import { parseStudioSubtitles, studioTokenTiming } from "./subtitles.ts";

const cue: StudioSpeech = {
  take: "a",
  startMs: 200,
  endMs: 2000,
  text: "Open 保存",
  words: [
    { text: "Open", startMs: 200, endMs: 950 },
    { text: "保存", startMs: 1100, endMs: 2000 },
  ],
};
const take = { id: "a", screen: "local.mp4", width: 640, height: 360, hasAudio: false, durationMs: 2000, markers: [] };
const clip = { id: "a1", take: take.id, startMs: 200, endMs: 2000, rate: 1.5, caption: cue.text };
const timeline: StudioTimeline = {
  schemaVersion: 2,
  effects: [],
  aspect: "source",
  fps: 30,
  clips: [clip],
  padding: 0,
  radius: 0,
  captionStyle: { position: "top", theme: "dark", emphasis: true, size: "large" },
};

it("retains validated local recognizer offsets only for a complete match after transcription", () => {
  const onTokens = (tokens: unknown, times: unknown, lengths: unknown) => {
    expect(studioTokenTiming(cue, tokens, times, lengths)).toEqual(cue.words);
  };
  const output = JSON.stringify({
    text: cue.text,
    tokens: ["▁Open", "保存"],
    timestamps: [0, 0.9],
    durations: [0.75, 0.9],
  });
  expect(parseSherpaAsrOutput("", output, onTokens)).toEqual({ text: cue.text, language: null });
  expect(studioTokenTiming(cue, ["▁Op", "en", "保存"], [0, 0.3, 0.9], [0.3, 0.45, 0.9])).toEqual(cue.words);
  expect(studioTokenTiming(cue, ["Open", "保存"], [0, 0.9], [])).toMatchObject([{ endMs: 1100 }, { endMs: 2000 }]);
  expect(studioTokenTiming({ ...cue, text: "Corrected 保存" }, ["Open", "保存"], [0, 0.9], [])).toBeUndefined();
  for (const bad of [[0], [0, 0], [0, 2], [0, "0.9"], [0, Number.NaN], [-1, 0.1]]) {
    expect(studioTokenTiming(cue, ["Open", "保存"], bad, undefined)).toBeUndefined();
  }
});

it("imports only explicit WebVTT word boundaries, keeps sentence-only SRT/VTT intact and rejects markup", () => {
  const vtt = (body: string) => parseStudioSubtitles(`WEBVTT\n\n00:00.200 --> 00:02.000\n${body}`, "a", 2000);
  const speech = vtt("Open <00:01.100>保存");
  expect(speech).toMatchObject([
    {
      text: cue.text,
      words: [
        { text: "Open", startMs: 200, endMs: 1100 },
        { text: "保存", startMs: 1100, endMs: 2000 },
      ],
    },
  ]);
  expect(roughCut([take], speech).at(-1)?.caption).toBe(cue.text);
  expect(vtt("Open 保存")[0]?.words).toBeUndefined();
  expect(vtt("Click now <00:01.100>保存")[0]).toEqual({ take: "a", text: "Click now 保存", startMs: 200, endMs: 2000 });
  expect(parseStudioSubtitles("00:00:00,200 --> 00:00:02,000\nOpen 保存", "a", 2000)[0]?.words).toBeUndefined();
  for (const body of [
    "<00:00.100>Hi",
    "A<00:01.800>B<00:00.500>C",
    "A<00:02.000>B",
    "A<00:01.200><i>ok",
    "A<00:01.300>",
  ]) {
    expect(() => vtt(body)).toThrow("invalid_studio_subtitles");
  }
});

it("keeps one SRT cue across word changes and internal camera sections, ending at the last frame boundary", () => {
  const cards = captionTrack(".", timeline, [cue]);
  const left = cards({ ...clip, endMs: 1200 }, 0, 20);
  const right = cards({ ...clip, startMs: 1200 }, 20, 36);
  expect([...left, ...right].map((c) => [c.frames, c.mark?.offset])).toEqual([
    [15, 0],
    [3, undefined],
    [2, 5],
    [16, 5],
  ]);
  expect(srt([...left, ...right])).toBe("1\n00:00:00,000 --> 00:00:01,200\nOpen 保存\n");
  expect(captionTrack(".", { ...timeline, subtitles: false }, [cue])(clip, 0, 36)).toEqual([]);
  expect(captionTrack(".", timeline)(clip, 0, 36)).toMatchObject([{ frames: 36, lines: [cue.text] }]);
});

const nativePainter =
  process.platform === "darwin" &&
  spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8", timeout: 5000 }).stdout?.includes("libx264") &&
  spawnSync("ffprobe", ["-version"], { timeout: 5000 }).status === 0;
it.runIf(nativePainter)(
  "uses the VAD window as the offset for a local transcription and falls back on corrected text",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "caption-voice-"));
    try {
      const mic = join(dir, "mic.wav");
      execFileSync(
        "ffmpeg",
        [
          "-v",
          "error",
          "-nostdin",
          "-f",
          "lavfi",
          "-i",
          "sine=frequency=420:sample_rate=16000:duration=1.5",
          "-af",
          "adelay=500",
          mic,
        ],
        { timeout: 10000 },
      );
      const transcribe = (text: string) =>
        transcribeTake(
          { ...take, mic },
          {
            async transcribeAudio(request) {
              request.onTokenTiming?.(["Open", "保存"], [0.12, 0.64], [0.4, 0.45]);
              return { text, language: null, durationMs: 10, engine: "sherpa_onnx", modelId: "sensevoice-small-int8" };
            },
          },
          new AbortController().signal,
        );
      const result = (await transcribe(cue.text))[0];
      if (!result) throw Error("missing speech");
      expect(result.startMs).toBeGreaterThan(0);
      expect(result.words).toEqual([
        { text: "Open", startMs: result.startMs + 120, endMs: result.startMs + 520 },
        { text: "保存", startMs: result.startMs + 640, endMs: result.startMs + 1090 },
      ]);
      expect((await transcribe("Open corrected"))[0]?.words).toBeUndefined();
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  },
  30000,
);

it.runIf(nativePainter)(
  "burns a timed highlight, its neutral gap and the final word into the expected top frames",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "caption-export-"));
    try {
      const screen = join(dir, "screen.mp4");
      execFileSync(
        "ffmpeg",
        [
          "-v",
          "error",
          "-nostdin",
          "-f",
          "lavfi",
          "-i",
          "color=black:size=640x360:rate=30",
          "-t",
          "2",
          "-threads",
          "2",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          screen,
        ],
        { timeout: 15000 },
      );
      const { outputs, warnings } = await renderStudio({
        timeline,
        takes: [{ ...take, screen }],
        speech: [cue],
        outputDir: join(dir, "out"),
      });
      expect(warnings).not.toContain("captions_external");
      expect(await readFile(outputs.subtitles ?? "", "utf8")).toBe("1\n00:00:00,000 --> 00:00:01,200\nOpen 保存\n");
      const pixels = execFileSync(
        "ffmpeg",
        [
          "-nostdin",
          "-v",
          "error",
          "-i",
          outputs.master,
          "-vf",
          "crop=640:96:0:0,format=rgb24",
          "-threads",
          "1",
          "-f",
          "rawvideo",
          "pipe:1",
        ],
        { timeout: 15000, maxBuffer: 8 * 1024 * 1024 },
      );
      const bytes = 640 * 96 * 3;
      expect(pixels.length).toBe(36 * bytes);
      function highlight(frame: number) {
        let count = 0,
          sum = 0;
        for (let i = 0; i < bytes; i += 3) {
          const at = frame * bytes + i;
          const r = pixels[at] ?? 0,
            g = pixels[at + 1] ?? 0,
            b = pixels[at + 2] ?? 0;
          if (r > 145 && g > 115 && r - b > 55) {
            count++;
            sum += (i / 3) % 640;
          }
        }
        return count ? sum / count : 0;
      }
      expect(highlight(0)).toBeGreaterThan(0);
      expect(highlight(14)).toBeLessThan(320);
      expect(highlight(15)).toBe(0);
      expect(highlight(17)).toBe(0);
      expect(highlight(18)).toBeGreaterThan(320);
      expect(highlight(35)).toBeGreaterThan(320);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  },
  45000,
);
