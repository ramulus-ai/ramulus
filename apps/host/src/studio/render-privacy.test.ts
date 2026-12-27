import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type StudioCamera,
  type StudioClip,
  type StudioEffect,
  type StudioTake,
  type StudioTimeline,
  studioTimelineV2,
} from "@ramulus/core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as cutout from "./cutout.ts";
import * as layers from "./layers.ts";
import * as media from "./media.ts";
import { inspectStudio, renderStudio } from "./render.ts";

const available =
  spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8", timeout: 5000 }).stdout?.includes("libx264") &&
  spawnSync("ffprobe", ["-version"], { timeout: 5000 }).status === 0;
const clip: StudioClip = { id: "one", take: "screen", startMs: 0, endMs: 6000, rate: 1 };
const base: StudioTimeline = {
  aspect: "source",
  fps: 30,
  padding: 0,
  radius: 0,
  normalize: false,
  backdrop: "solid",
  background: "#dddddd",
  schemaVersion: 2,
  clips: [clip],
  effects: [],
};
const camera: StudioCamera = {
  layout: "overlay",
  x: 0.9,
  y: 0.91,
  size: 0.2,
  brightness: 0.1,
  warmth: 1,
  mirror: true,
  crop: { x: 0.25, y: 0, width: 0.5, height: 1 },
};

function cover(id: string, fromMs: number, toMs: number, clipId = clip.id) {
  return {
    kind: "cover",
    origin: "manual",
    extent: "range",
    id,
    parts: [{ clipId, fromMs, toMs }],
    x: 96.25 / 160,
    y: 32.25 / 90,
    width: 23.5 / 160,
    height: 23.5 / 90,
  } satisfies StudioEffect;
}

function ffmpeg(args: string[], maxBuffer = 1024 * 1024) {
  return execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-filter_threads", "1", "-threads", "1", ...args], {
    timeout: 30000,
    maxBuffer,
  });
}

// Decode the complete image, including the edges and any copy under a lens.
// The neutral screen and camera contain neither saturated green nor magenta.
// Positive controls in the same encode guard against a broken color detector.
function scan(path: string | undefined, w: number, h: number, count: number) {
  if (!path) throw new Error("missing Studio output");
  const frameBytes = w * h * 3;
  const raw = ffmpeg(
    [
      ...(path.endsWith(".gif") ? ["-ignore_loop", "1"] : []),
      "-i",
      path,
      "-an",
      "-fps_mode",
      "passthrough",
      "-pix_fmt",
      "rgb24",
      "-threads",
      "1",
      "-f",
      "rawvideo",
      "pipe:1",
    ],
    frameBytes * (count + 1),
  );
  expect(raw.length).toBe(frameBytes * count);
  return Array.from({ length: count }, (_, i) => {
    const image = raw.subarray(frameBytes * i, frameBytes * (i + 1));
    let hits = 0;
    for (let p = 0; p < image.length; p += 3) {
      const r = image.readUInt8(p),
        g = image.readUInt8(p + 1),
        b = image.readUInt8(p + 2);
      if (Math.min(r, b) - g > 110 || g - Math.max(r, b) > 110) hits++;
    }
    function pixel(x: number, y: number) {
      const p = 3 * (y * w + x);
      return Array.from(image.subarray(p, p + 3));
    }
    return { hits, pixel };
  });
}

describe.skipIf(!available)("Studio source protection through real encoders", () => {
  let root: string;
  let take: StudioTake;
  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "studio-protection-"));
    const screen = join(root, "marker.mp4"),
      face = join(root, "camera.mp4");
    const encode = (input: string, path: string) =>
      ffmpeg(["-f", "lavfi", "-i", input, "-c:v", "libx264", "-threads", "1", "-pix_fmt", "yuv420p", path]);
    encode(
      "color=c=0xdcdcdc:s=160x90:r=30:d=6,drawbox=x=96:y=32:w=24:h=24:color=magenta:t=fill,drawbox=x=96:y=32:w=24:h=24:color=lime:t=fill:enable='mod(n,2)'",
      screen,
    );
    encode(
      "color=c=0x202020:s=240x120:r=30:d=6,drawbox=x=60:y=0:w=60:h=120:t=fill:c=0x707070,drawbox=x=120:y=0:w=60:h=120:t=fill:c=0x999999,drawbox=x=180:y=0:w=60:h=120:t=fill:c=0xd8d8d8",
      face,
    );
    take = { id: clip.take, screen, camera: face, markers: [], ...(await inspectStudio(screen)) };
  }, 60000);
  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  const render = (name: string, timeline: StudioTimeline, input = take) =>
    renderStudio({
      takes: [input],
      timeline,
      outputDir: join(root, name),
      capabilities: {
        formats: ["mp4", "gif"],
        resolutions: ["720p"],
        qualities: ["balanced"],
        gifSizes: [480, 800],
        maxPixelsPerSecond: 1920 * 1080 * 60,
      },
    });

  const decoded = (file: string) =>
    ffmpeg(["-i", file, "-an", "-f", "framemd5", "-"])
      .toString()
      .split("\n")
      .filter((line) => line.startsWith("0,"));

  it("A15 preserves a legacy zoom and loupe on fractional 120 fps frames after upgrade", async () => {
    const zoom = { x: 0.72, y: 0.65, scale: 2 };
    const timeline: StudioTimeline = {
      aspect: "source",
      fps: 120,
      clips: [
        { ...clip, startMs: 300, endMs: 700, rate: 0.25 },
        { ...clip, id: "middle", startMs: 2000, endMs: 3200, rate: 1.5, zoom },
        {
          ...clip,
          id: "last",
          startMs: 2000,
          endMs: 5200,
          rate: 16,
          zoom: { ...zoom, style: "loupe", startMs: 5, endMs: 195 },
        },
      ],
    };
    const upgraded = studioTimelineV2(timeline);
    const before = await render("legacy-120", timeline);
    const after = await render("upgraded-120", upgraded);
    const frames = decoded(before.outputs.master);
    expect(frames).toHaveLength(312);
    expect(decoded(after.outputs.master)).toEqual(frames);
  }, 60000);

  it("F4 fractional frame edges keep the first and last instant zoom pictures after upgrade", async () => {
    const { camera: _camera, ...screen } = take;
    const zoom = { style: "instant" as const, x: 0.15, y: 0.5, scale: 2, startMs: 1000 / 30, endMs: 5000 / 30 };
    const timeline: StudioTimeline = {
      ...base,
      schemaVersion: undefined,
      effects: undefined,
      clips: [
        { ...clip, startMs: 2345, endMs: 2395, rate: 0.25, zoom },
        { ...clip, id: "fast", startMs: 2345, endMs: 5545, rate: 16, zoom },
      ],
    };
    const visible = (file: string) => scan(file, 160, 90, 12).map((frame) => frame.hits > 0);
    const expected = [true, false, false, false, false, true];
    // All three cuts allocate six frames. The second clip's lens still
    // starts on its own second picture and ends before the sixth.
    for (const endMs of [2395, 2396, 2394]) {
      const original = { ...timeline, clips: [{ ...timeline.clips[0]!, endMs }, timeline.clips[1]!] };
      const before = await render(`fractional-v1-${endMs}`, original, screen);
      const after = await render(`fractional-v2-${endMs}`, studioTimelineV2(original), screen);
      expect(visible(before.outputs.master)).toEqual([...expected, ...expected]);
      expect(visible(after.outputs.master)).toEqual([...expected, ...expected]);
    }
  }, 60000);

  it("A08 preserves every decoded picture and the authored cut list for a continuous split", async () => {
    const { camera: _camera, ...screen } = take;
    const mask = cover("secret", 1000, 4000);
    const lens: StudioEffect = {
      kind: "zoom",
      id: "first",
      origin: "manual",
      parts: mask.parts,
      scale: 2,
      x: 0.5,
      y: 0.5,
    };
    const effects = [mask, lens];
    const timeline = { ...base, effects };
    const before = await render("continuous", timeline, screen);
    const after = await render(
      "split-continuous",
      {
        ...timeline,
        clips: [
          { ...clip, endMs: 2500 },
          { ...clip, id: "right", startMs: 2500 },
        ],
        effects: effects.map((e) => ({
          ...e,
          parts: [
            { clipId: clip.id, fromMs: 1000, toMs: 2500 },
            { clipId: "right", fromMs: 2500, toMs: 4000 },
          ],
        })),
      },
      screen,
    );
    const original = decoded(before.outputs.master);
    expect(original).toHaveLength(180);
    expect(decoded(after.outputs.master)).toEqual(original);
    const report = JSON.parse(await readFile(after.outputs.report!, "utf8"));
    expect(report.clips).toMatchObject([
      { id: clip.id, frames: 75 },
      { id: "right", frames: 105 },
    ]);
    const frames = scan(after.outputs.master, 160, 90, 180);
    expect(frames.slice(30, 120).every((frame) => !frame.hits)).toBe(true);
    expect(frames[29]?.hits).toBeGreaterThan(0);
    expect(frames[120]?.hits).toBeGreaterThan(0);
  }, 60000);

  it("A10 keeps the union opaque over highlights on frames 60–119 only and suppresses covered clicks", async () => {
    const events = join(root, "events.ndjson");
    await writeFile(events, `${JSON.stringify({ ms: 2400, kind: "down", x: 0.7, y: 0.5 })}\n`);
    const { outputs } = await render(
      "overlap",
      {
        ...base,
        clickSound: true,
        clickEffect: "ripple",
        effects: [
          cover("main", 2000, 4000),
          { ...cover("second", 2310, 3611), x: 110 / 160 },
          { ...cover("outline", 1700, 4300), kind: "highlight", x: 109 / 160 },
        ],
      },
      { ...take, events, cursorEmbedded: false },
    );
    for (const path of [outputs.master, outputs.preview]) {
      const frames = scan(path, 160, 90, 180);
      for (const [i, { hits, pixel }] of frames.entries()) {
        if (i >= 60 && i < 120) {
          expect(hits, `marker in frame ${i}`).toBe(0);
          expect(Math.max(...pixel(95, 44), ...pixel(108, 31))).toBeLessThan(38);
          expect(Math.max(...pixel(110, 44))).toBeLessThan(28);
        } else expect(hits, `missing control in frame ${i}`).toBeGreaterThan(150);
      }
      expect(Math.max(...(frames[90]?.pixel(129, 44) ?? []))).toBeLessThan(28);
    }
    const report = JSON.parse(await readFile(outputs.report ?? "", "utf8"));
    expect(report.clips).toHaveLength(1);
    expect(report.truePeakDbtp).toBeNull();
  }, 60000);

  it("A11 masks the input picture before 30 to 60 fps duplication, including the cover and proxy", async () => {
    const { outputs } = await render("duplicate", {
      ...base,
      fps: 60,
      clips: [{ ...clip, startMs: 2000, endMs: 2300 }],
      effects: [cover("first", 2000, 2001), cover("middle", 2100, 2101), cover("late", 2201.25, 2204.5)],
    });
    for (const path of [outputs.master, outputs.preview]) {
      const frames = scan(path, 160, 90, 18);
      expect(frames.flatMap((f, i) => (f.hits ? [] : [i]))).toEqual([0, 1, 6, 7, 12, 13]);
    }
    expect(scan(outputs.cover, 160, 90, 1)[0]?.hits).toBe(0);
  }, 60000);

  it.each(["mp4", "gif"] as const)(
    "A11/A25 protects a cropped portrait %s through the loupe, camera and first/last exposures",
    async (format) => {
      const { outputs, actual } = await render(format, {
        ...base,
        aspect: "9:16",
        format,
        output: { resolution: "720p", gifSize: 480 },
        padding: 0.06,
        clips: [
          { ...clip, endMs: 400, camera, crop: { x: 66.1 / 160, y: 2.25 / 90, width: 83.65 / 160, height: 83.5 / 90 } },
        ],
        effects: [
          {
            kind: "zoom",
            id: "lens",
            origin: "manual",
            x: 108 / 160,
            y: 44 / 90,
            scale: 2.4,
            style: "loupe",
            enterMs: 0,
            exitMs: 0,
            parts: [{ clipId: clip.id, fromMs: 0, toMs: 400 }],
          },
          cover("start", 1.25, 104.75),
          cover("end", 286.25, 399.75),
        ],
      });
      const gif = format === "gif";
      expect(actual).toMatchObject(
        gif ? { width: 270, height: 480, frames: 5 } : { width: 720, height: 1280, frames: 12 },
      );
      const check = (file: string | undefined, w: number, h: number) => {
        const frames = scan(file, w, h, actual.frames);
        expect(frames.flatMap((f, i) => (f.hits ? [i] : []))).toEqual(gif ? [2] : [4, 5, 6, 7]);
        // Outside the original marker but inside its magnified image.
        const visible = frames[gif ? 2 : 5]?.pixel(Math.round(0.65 * w), h / 2) ?? [];
        expect(Math.max(...visible) - Math.min(...visible)).toBeGreaterThan(135);
      };
      check(outputs.master, actual.width, actual.height);
      if (!gif) check(outputs.preview, 540, 960);
      expect(scan(outputs.cover, actual.width, actual.height, 1)[0]?.hits).toBe(0);
    },
    90000,
  );

  it("A11 uses the centisecond display window on both sides of a cut even for two-frame segments", async () => {
    const { outputs } = await render("seams", {
      ...base,
      format: "gif",
      output: { gifSize: 480 },
      clips: [
        { ...clip, endMs: 67 },
        { ...clip, id: "two", startMs: 67, endMs: 234 },
        { ...clip, id: "three", startMs: 234, endMs: 1000 },
      ],
      effects: [cover("first", 68, 73, "two"), cover("later", 235, 243, "three")],
    });
    const frames = scan(outputs.master, 480, 270, 12);
    expect(frames.flatMap((f, i) => (f.hits ? [] : [i]))).toEqual([0, 2]);
    expect(scan(outputs.cover, 480, 270, 1)[0]?.hits).toBe(0);
  }, 60000);

  it("A28 aligns cutout pixels at both edges, mirrors once and preserves framing on fallback", async () => {
    // Black targets lie outside the original center square. Use their luma
    // instead of Vision, keeping the production input filters and real merge.
    const face = join(root, "off-center.mp4");
    ffmpeg([
      "-f",
      "lavfi",
      "-i",
      "color=c=0x686868:s=240x120:r=30:d=1.5,drawbox=x=10:y=76:w=16:h=24:c=black:t=fill,drawbox=x=188:y=46:w=16:h=24:c=black:t=fill",
      "-c:v",
      "libx264",
      "-threads",
      "1",
      face,
    ]);
    const matte = vi.spyOn(cutout, "personMatte").mockImplementation(async (job, path, start, filter, _fps, frames) => {
      const args = cutout.personMatteInput(path, start, filter, frames);
      args[args.indexOf("-vf") + 1] += ",format=gray,lut=y='if(lt(val,32),255,0)'";
      const alpha = join(job.cwd, "alpha.mkv");
      ffmpeg(["-y", ...args, "-c:v", "ffv1", "-threads", "1", alpha]);
      return alpha;
    });
    const left: StudioCamera = {
      layout: "cutout",
      size: 0.375,
      x: 0,
      y: 0,
      crop: { x: 0, y: 0.5, width: 0.3, height: 0.5 },
    };
    const right = { ...left, x: 1, y: 1, mirror: true, crop: { x: 0.75, y: 0, width: 0.25, height: 1 } };
    const timeline = {
      ...base,
      clips: [
        {
          ...clip,
          startMs: 2000,
          endMs: 2800,
          rate: 2,
          camera: left,
          cameraCues: [{ id: "right", fromMs: 2400, toMs: 2800, camera: right }],
        },
      ],
    };
    const input = { ...take, camera: face, cameraOffsetMs: 2060 };
    try {
      const { outputs, warnings } = await render("cutout", timeline, input);
      expect(warnings).not.toContain("camera_cutout_fallback");
      expect(matte.mock.calls.map(([, , start, , fps, frames]) => [start, fps, frames])).toEqual([
        [0, 30, 5],
        [340, 30, 6],
      ]);
      const frames = scan(outputs.master, 160, 90, 12);
      // One delayed frame, then a 60px square at (2,2), then (98,28).
      for (const [i, { pixel }] of frames.entries()) {
        const atLeft = Math.max(...pixel(14, 34));
        const atRight = Math.max(...pixel(142, 60));
        if (i > 0 && i < 6) expect(atLeft).toBeLessThan(25);
        else expect(atLeft).toBeGreaterThan(190);
        if (i >= 6) expect(atRight).toBeLessThan(25);
        else expect(atRight).toBeGreaterThan(190);
        expect(Math.min(...pixel(48, 34), ...pixel(114, 60))).toBeGreaterThan(190);
      }
      matte.mockResolvedValue(undefined);
      const fallback = await render("cutout-fallback", timeline, input);
      expect(fallback.warnings).toContain("camera_cutout_fallback");
      const last = scan(fallback.outputs.master, 160, 90, 12)[11]!;
      expect(Math.max(...last.pixel(142, 60))).toBeLessThan(25);
      expect(last.pixel(114, 60)[0]).toBeGreaterThan(80);
      expect(last.pixel(114, 60)[0]).toBeLessThan(130);
    } finally {
      matte.mockRestore();
    }
  }, 60000);

  it("A28 preserves a verified hint across camera switches without re-enabling a masked press", async () => {
    const painter = vi.spyOn(layers, "paintCaptions").mockImplementation(async (_job, cards) => {
      for (const card of cards) {
        expect(card.lines).toEqual(["⌘S"]);
        ffmpeg(["-y", "-f", "lavfi", "-i", "color=black:s=2000x308", "-frames:v", "1", card.file]);
      }
      return true;
    });
    try {
      const input: StudioTake = {
        ...take,
        shortcuts: [
          { ms: 901, endMs: 1701, action: "save" },
          { ms: 1900, endMs: 2433, action: "undo" },
        ],
      };
      const { outputs } = await render(
        "shortcut-camera",
        {
          ...base,
          effects: [cover("redacted", 2080, 2300)],
          clips: [
            {
              ...clip,
              endMs: 3000,
              showShortcuts: true,
              camera: { ...camera, layout: "hidden" },
              cameraCues: [{ id: "switch", fromMs: 1000, toMs: 2000, camera }],
            },
          ],
        },
        input,
      );
      const frames = scan(outputs.master, 160, 90, 90);
      const visible = frames.flatMap(({ pixel }, i) => (pixel(21, 29)[0]! < 80 ? [i] : []));
      expect(visible).toEqual(Array.from({ length: 23 }, (_, n) => n + 28));
    } finally {
      painter.mockRestore();
    }
  }, 60000);

  it("keeps the authored zoom clock across a measured camera and rejects a shortened replacement", async () => {
    const timeline: StudioTimeline = {
      aspect: "source",
      fps: 30,
      clips: [
        {
          ...clip,
          startMs: 2000,
          endMs: 3000,
          camera: { x: 0.9, y: 0.9, size: 0.2, layout: "split" },
          zoom: { style: "instant", x: 0.15, y: 0.5, scale: 2, startMs: 300, endMs: 800 },
        },
      ],
    };
    const single = { ...take, cameraOffsetMs: 2200, cameraDurationMs: 300 };
    const before = await render("legacy-camera-clock", timeline, single);
    const after = await render("upgraded-camera-clock", studioTimelineV2(timeline), single);
    const frames = decoded(before.outputs.master);
    expect(frames).toHaveLength(30);
    expect(decoded(after.outputs.master)).toEqual(frames);
    await expect(render("shorter-face", timeline, { ...single, cameraDurationMs: 9000 })).rejects.toThrow(
      "studio_invalid_media",
    );
  }, 60000);

  it("A20 restores the full screen at the end of a confirmed split-camera prefix", async () => {
    const { outputs } = await render(
      "camera-prefix",
      {
        ...base,
        clips: [{ ...clip, startMs: 2000, endMs: 2500, camera: { ...camera, layout: "split" } }],
      },
      {
        ...take,
        cameraOffsetMs: 2070,
        cameraReceipt: {
          uploadId: "36618355-2be8-44a5-bb85-bb5a1be24e4d",
          version: 2,
          state: "prefix",
          durationMs: 220,
          count: 2,
        },
      },
    );
    if (!outputs.report) throw new Error("missing recovery report");
    const report = JSON.parse(await readFile(outputs.report, "utf8"));
    expect(report.cameraCoverage).toEqual([
      {
        take: 1,
        state: "prefix",
        screenMs: 6000,
        range: { startMs: 2070, endMs: 2290 },
        gaps: [
          { startMs: 0, endMs: 2070 },
          { startMs: 2290, endMs: 6000 },
        ],
      },
    ]);
    const frames = scan(outputs.master, 160, 90, 15);
    for (const [i, { hits, pixel }] of frames.entries()) {
      if (i >= 3 && i < 9) {
        expect(hits).toBeLessThan(340);
        expect(pixel(149, 45)[2]).toBeLessThan(180);
      } else {
        expect(hits).toBeGreaterThan(400);
        expect(pixel(149, 45)[2]).toBeGreaterThan(205);
      }
    }
  }, 60000);

  it("A28 changes camera crop, mirror, brightness and warmth on the first eligible frame", async () => {
    const warm = { ...camera, layout: "fullscreen" as const };
    const { outputs } = await render(
      "camera",
      {
        ...base,
        clips: [
          {
            ...clip,
            startMs: 2000,
            endMs: 2500,
            camera: { ...camera, layout: "hidden" },
            cameraCues: [
              { id: "warm", fromMs: 2108, toMs: 2241, camera: warm },
              { id: "cool", fromMs: 2241, toMs: 2421, camera: { ...warm, warmth: -1, mirror: false } },
            ],
          },
        ],
      },
      { ...take, cameraOffsetMs: 2143 },
    );
    const frames = scan(outputs.master, 160, 90, 15);
    for (const [i, { hits, pixel }] of frames.entries()) {
      if (i < 5 || i >= 13) {
        expect(hits).toBeGreaterThan(400);
        continue;
      }
      expect(hits).toBe(0);
      const expected = i < 8 ? [210, 168, 126, 154, 123, 92] : [92, 123, 154, 126, 168, 210];
      // Both probes would hit the discarded dark/light stripes without the crop.
      const rgb = [...pixel(16, 45), ...pixel(144, 45)];
      for (const [k, value] of expected.entries()) expect(Math.abs((rgb[k] ?? -1) - value)).toBeLessThan(12);
    }
  }, 60000);

  it.each([false, true])(
    "A11 protects a held VFR picture before and after the range, split=%s",
    async (split) => {
      const screen = join(root, `held-${split}.mp4`);
      ffmpeg([
        "-i",
        take.screen,
        "-vf",
        "select='eq(n,0)+eq(n,3)+gte(n,24)'",
        "-fps_mode",
        "vfr",
        "-c:v",
        "libx264",
        "-threads",
        "1",
        screen,
      ]);
      const { outputs } = await render(
        `held-${split}`,
        {
          ...base,
          clips: split
            ? [
                { ...clip, endMs: 200 },
                { ...clip, id: "middle", startMs: 200, endMs: 400 },
                { ...clip, id: "right", startMs: 400, endMs: 1000 },
              ]
            : [{ ...clip, endMs: 1000 }],
          effects: [cover("held", 304, 308, split ? "middle" : clip.id)],
        },
        { ...take, screen, camera: undefined },
      );
      const frames = scan(outputs.master, 160, 90, 30);
      for (const [i, frame] of frames.entries()) {
        if (i >= 3 && i < 24) expect(frame.hits, `held picture ${i}`).toBe(0);
        else expect(frame.hits, `positive control ${i}`).toBeGreaterThan(200);
      }
    },
    60000,
  );

  it("A11 fails closed when FFmpeg cannot paint a cover and leaves no deliverable", async () => {
    const encode = media.encode;
    const spy = vi.spyOn(media, "encode").mockImplementation((job, args, verbose) =>
      encode(
        job,
        args.map((s) => s.replace("drawbox=", "drawbox=invalid_mask_parameter=1:")),
        verbose,
      ),
    );
    try {
      await expect(
        render("broken", { ...base, clips: [{ ...clip, endMs: 300 }], effects: [cover("field", 0, 300)] }),
      ).rejects.toThrow("studio_ffmpeg_failed");
      expect(spy.mock.calls.some(([, args]) => args.some((a) => a.includes("drawbox=")))).toBe(true);
      expect(await readdir(join(root, "broken"))).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  }, 60000);
});
