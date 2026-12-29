import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type StudioClip,
  type StudioPointerSample,
  type StudioSpeech,
  type StudioTake,
  type StudioTimeline,
  studioOutputPlan,
  studioPictureTimeline,
} from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { compose, type Plan } from "./compose.ts";
import { srt } from "./layers.ts";
import * as media from "./media.ts";
import { planSegments } from "./render.ts";

const take: StudioTake = {
  id: "take",
  screen: "source.mp4",
  camera: "camera.mp4",
  width: 320,
  height: 180,
  durationMs: 2000,
  hasAudio: false,
  cursorEmbedded: false,
  markers: [],
};
const clip: StudioClip = {
  id: "clip",
  take: take.id,
  startMs: 0,
  endMs: 2000,
  rate: 1,
  cameraCues: [{ id: "switch", fromMs: 1000, toMs: 1100, camera: { layout: "split", size: 0.2, x: 1, y: 1 } }],
};
const timeline: StudioTimeline = {
  clips: [clip],
  schemaVersion: 2,
  effects: [],
  aspect: "source",
  fps: 30,
  padding: 0,
  radius: 0,
  clickSound: true,
  clickEffect: "ripple",
};

it.each([false, true])("clips SRT by authored edits only, with word emphasis %s", (emphasis) => {
  const cue: StudioSpeech = {
    take: take.id,
    startMs: 0,
    endMs: 2000,
    text: "Alpha Beta",
    words: [
      { text: "Alpha", startMs: 0, endMs: 1000 },
      { text: "Beta", startMs: 1000, endMs: 2000 },
    ],
  };
  const subtitles = (clips: StudioClip[], speech = [cue]) => {
    const edit: StudioTimeline = { ...timeline, clips, captionStyle: { emphasis } };
    return srt(planSegments(".", edit, [take], speech).flatMap((segment) => segment.cards));
  };
  // Older saves can have the entire unedited sentence on both sides of a cut.
  const full = { ...clip, caption: cue.text };
  const left = { ...full, cameraCues: undefined, endMs: 1000 };
  const right = { ...full, id: "right", startMs: 1000 };
  expect(subtitles([full])).toBe("1\n00:00:00,000 --> 00:00:02,000\nAlpha Beta\n");
  expect(subtitles([right])).toBe("1\n00:00:00,000 --> 00:00:01,000\nBeta\n");
  expect(subtitles([left, right])).toBe(
    "1\n00:00:00,000 --> 00:00:01,000\nAlpha\n\n2\n00:00:01,000 --> 00:00:02,000\nBeta\n",
  );
  expect(subtitles([{ ...right, caption: "Correction" }])).toContain("\nCorrection\n");
  expect(subtitles([right], [{ ...cue, words: undefined }])).toContain("\nAlpha Beta\n");
});

// Build the actual section, image and audio commands without invoking a codec.
async function graphs(authored: StudioTimeline, playback = authored) {
  const cwd = await mkdtemp(join(tmpdir(), "studio-sections-"));
  const encode = vi.spyOn(media, "encode").mockResolvedValue({ stdout: "", stderr: "" });
  try {
    const plan: Plan = {
      cwd,
      signal: undefined,
      timeline: playback,
      output: studioOutputPlan(playback, take),
      canvas: { x: 0, y: 0, w: take.width, h: take.height },
      segments: planSegments(cwd, authored, [take]),
      layers: new Set(),
      warnings: new Set(),
      tracks: new Map<string, StudioPointerSample[]>([
        [
          take.id,
          [
            { ms: 900, x: 0.4, y: 0.25, kind: "move" },
            { ms: 990, x: 0.5, y: 0.25, kind: "down" },
            { ms: 1010, x: 0.52, y: 0.25, kind: "up" },
            { ms: 1150, x: 0.8, y: 0.25, kind: "move" },
          ],
        ],
      ]),
    };
    expect(plan.segments.map((s) => [s.frameOffset, s.frames])).toEqual([
      [0, 30],
      [30, 3],
      [33, 27],
    ]);
    const results = [];
    for (const [i, segment] of plan.segments.entries()) {
      await compose(plan, i, segment);
      const args = encode.mock.calls[i]![1];
      const graph = args[args.indexOf("-filter_complex") + 1]!;
      const positions = graph.includes("sendcmd=f=cursor.cmd") ? await readFile(join(cwd, "cursor.cmd"), "utf8") : "";
      results.push({ graph, positions });
    }
    return results;
  } finally {
    encode.mockRestore();
    await rm(cwd, { recursive: true, force: true });
  }
}

it("keeps the down position, press and advancing ripple across two switches, with one sample-accurate tap", async () => {
  const parts = await graphs(timeline);
  const first = parts[0]!,
    split = parts[1]!,
    tail = parts[2]!;
  expect(first.graph).toContain("adelay=47520S:all=1");
  expect(first.graph).not.toContain("fade=t=out");
  expect(parts.flatMap(({ graph }) => graph.match(/aevalsrc=/g) ?? [])).toHaveLength(1);
  expect(split.positions.split("\n")).toEqual([
    "0.000000 overlay@cursor x 160,overlay@cursor y 45;",
    "0.033333 overlay@cursor x 166,overlay@cursor y 45;",
  ]);
  expect(tail.positions).toMatch(/^0\.000000 overlay@cursor x 166,/);
  for (const [part, offset, end] of [
    [split, 30, 2],
    [tail, 33, 8],
  ] as const) {
    expect(part.graph).toContain(`overlay=x=W*0.5-w/2:y=H*0.25-h/2:enable='between(n,0,${end})'`);
    expect(part.graph).toContain(`(t+${offset}/30-0.99)/0.2`);
    const age = part.graph.match(/setpts=\(N\/30\+([\d.]+)\)\/TB/)?.[1];
    expect(Number(age)).toBeCloseTo(offset / 30 - 0.99);
  }
});

it("uses the expanded picture cover for the whole press across a camera switch", async () => {
  const edit: StudioTimeline = {
    ...timeline,
    effects: [
      {
        id: "cover",
        kind: "cover",
        extent: "range",
        origin: "manual",
        x: 0.45,
        y: 0.2,
        width: 0.1,
        height: 0.1,
        parts: [{ clipId: clip.id, fromMs: 1001, toMs: 1005 }],
      },
    ],
  };
  const playback = studioPictureTimeline(
    edit,
    take.id,
    [1001, 1005].map((ms) => ({ ms, before: 970, after: 1040 })),
  );
  const parts = await graphs(edit, playback);
  for (const { graph } of parts) {
    expect(graph).not.toMatch(/aevalsrc=|fade=t=out|pow\(sin/);
  }
  expect(parts[1]!.graph).toContain("color=black:t=fill:enable='between(n,0,1)'");
  expect(parts[1]!.positions).toBe("");
  expect(parts[2]!.positions).toMatch(/^0\.066666 overlay@cursor x 255,/);
  // A press outside the cover is audible, but its tail must be painted
  // underneath the cover even when the camera switch brings it on screen.
  const visible = await graphs(edit);
  expect(visible[0]!.graph).toContain("adelay=47520S:all=1");
  const graph = visible[1]!.graph;
  expect(graph).toContain("fade=t=out");
  expect(graph.lastIndexOf("color=black:t=fill")).toBeGreaterThan(graph.indexOf("overlay@cursor"));
});
