import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StudioOutputCapabilities, StudioTimeline } from "@ramulus/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as media from "./media.ts";
import { decodedFrames, inspectGif, outputCapabilities } from "./output.ts";
import { inspectStudio, renderStudio } from "./render.ts";

const ready =
  spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8", timeout: 5000 }).stdout?.includes("libx264") &&
  spawnSync("ffprobe", ["-version"], { timeout: 5000 }).status === 0;
const caps: StudioOutputCapabilities = {
  formats: ["mp4", "gif"],
  resolutions: ["720p", "1080p", "4k"],
  qualities: ["compact", "balanced", "high"],
  gifSizes: [480, 800],
  maxPixelsPerSecond: 3840 * 2160 * 120,
};

it("requires every intermediate encoder and the verification filters", () => {
  const encoders = " V... libx264\n A... pcm_s16le\n A... aac\n V... png\n V... gif";
  const filters = " .. scale\n .. fps\n .. overlay\n .. blackdetect\n .. loudnorm";
  const muxers = " E mov\n E mp4\n E gif";
  expect(outputCapabilities(encoders, filters, muxers)).toEqual(caps);
  expect(outputCapabilities(encoders.replace("libx264", "libx264rgb"), filters, muxers).formats).toEqual([]);
  expect(outputCapabilities(encoders, filters.replace("loudnorm", ""), muxers).formats).toEqual([]);
  expect(outputCapabilities(encoders, filters, " E mov\n E mp4").formats).toEqual(["mp4"]);
  expect(() => decodedFrames("frame=10\nprogress=continue")).toThrow("studio_invalid_master");
  expect(decodedFrames("frame=10\nprogress=continue\nframe=12\nprogress=end\n")).toBe(12);
});

describe.skipIf(!ready)("final Studio file verification", () => {
  let root: string;
  const timeline: StudioTimeline = {
    aspect: "source",
    fps: 60,
    clips: [{ id: "clip", take: "garden", startMs: 0, endMs: 6000, rate: 1 }],
  };
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "studio-output-"));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });
  async function fixture(patch: Partial<StudioTimeline> = {}) {
    const screen = join(root, "screen.mp4");
    execFileSync(
      "ffmpeg",
      [
        "-v",
        "error",
        "-nostdin",
        "-f",
        "lavfi",
        "-i",
        "color=blue:s=160x90:d=6:r=30",
        "-threads",
        "2",
        "-c:v",
        "libx264",
        screen,
      ],
      { timeout: 30000 },
    );
    return {
      outputDir: join(root, "delivery"),
      projectVersion: 17,
      takes: [{ id: "garden", screen, markers: [], ...(await inspectStudio(screen)) }],
      timeline: { ...timeline, ...patch },
    };
  }

  it("checks all 72 GIF delays, loop and logical canvas and publishes no audible intermediate", async () => {
    const request = await fixture({ format: "gif", output: { quality: "high", resolution: "4k" } });
    const progress: string[] = [];
    const { outputs, warnings, actual } = await renderStudio({
      ...request,
      onProgress: async (phase) => {
        progress.push(phase);
      },
    });
    expect(progress).toEqual(["render", "checking"]);
    expect(await readdir(request.outputDir)).toEqual(["cover.png", "master.gif", "review.json"]);
    expect(warnings).toContain("gif_no_audio");
    expect(warnings).not.toContain("silent_audio");
    const report = JSON.parse(await readFile(outputs.report!, "utf8"));
    expect(report).toMatchObject({
      projectVersion: 17,
      requested: { format: "gif", fps: 60, output: { quality: "high", resolution: "4k" } },
      effective: {
        format: "gif",
        width: 800,
        height: 450,
        fps: 12,
        durationMs: 6000,
        frames: 72,
        audio: false,
        loop: true,
      },
      actual: {
        format: "gif",
        width: 800,
        height: 450,
        fps: 12,
        durationMs: 6000,
        frames: 72,
        audio: false,
        loop: true,
        delaysCentiseconds: { 8: 48, 9: 24 },
      },
      files: { master: "master.gif", cover: "cover.png", report: "review.json" },
    });
    expect(report.actual).toMatchObject(actual);
    expect(report.actual.bytes).toBe((await stat(outputs.master)).size);
    expect(report).not.toHaveProperty("integratedLufs");
    expect(JSON.stringify(report)).not.toContain(root);
    const original = await readFile(outputs.master);
    const controls = original.indexOf(Buffer.from([0x21, 0xf9, 4]));
    const loop = original.indexOf("NETSCAPE2.0");
    expect(controls).toBeGreaterThan(0);
    expect(loop).toBeGreaterThan(0);
    for (const index of [controls + 4, loop + 13, original.length - 1]) {
      const corrupt = Buffer.from(original);
      corrupt.writeUInt8(1, index);
      await writeFile(outputs.master, corrupt);
      await expect(inspectGif(outputs.master)).rejects.toThrow("studio_invalid_master");
    }
  }, 30000);

  it("measures a real MP4 with the selected dimensions, frames, CRF and silent AAC track", async () => {
    const request = await fixture({
      aspect: "1:1",
      fps: 30,
      output: { resolution: "720p", quality: "compact" },
      clips: [{ ...timeline.clips[0]!, endMs: 1000 }],
    });
    const spy = vi.spyOn(media, "encode");
    const { outputs, actual, warnings } = await renderStudio(request);
    expect(actual).toMatchObject({
      format: "mp4",
      width: 720,
      height: 720,
      frames: 30,
      durationMs: 1000,
      fps: 30,
      audio: true,
    });
    expect(warnings).toContain("silent_audio");
    expect(spy.mock.calls.some(([, args]) => args.includes("-crf") && args[args.indexOf("-crf") + 1] === "23")).toBe(
      true,
    );
    const report = JSON.parse(await readFile(outputs.report!, "utf8"));
    expect(report).toMatchObject({
      actual: { ...actual, videoCodec: "h264", audioCodec: "aac" },
      effective: { crf: 23, quality: "compact" },
    });
    expect(actual.bytes).toBe((await stat(outputs.master)).size);
    expect(report.files.master).toBe("master.mp4");
  }, 30000);

  it.each(["mp4", "gif"] as const)(
    "fails closed when the final %s is truncated after conversion",
    async (format) => {
      const request = await fixture({ format });
      const encode = media.encode;
      vi.spyOn(media, "encode").mockImplementation(async (job, args, verbose) => {
        const result = await encode(job, args, verbose);
        if (args.at(-1)?.endsWith(`master.${format}`)) await truncate(join(job.cwd, `master.${format}`), 100);
        return result;
      });
      await expect(renderStudio(request)).rejects.toThrow("studio_invalid_master");
      expect(await readdir(request.outputDir)).toEqual([]);
    },
    30000,
  );

  it.each(["dimensions", "frames", "cancelled"] as const)(
    "rejects %s during final verification before any publishing",
    async (failure) => {
      const request = await fixture();
      const controller = new AbortController();
      const probe = media.probe;
      const encode = media.encode;
      vi.spyOn(media, "probe").mockImplementation(async (job, path) => {
        const value = await probe(job, path);
        return failure === "dimensions" && path.endsWith("master.mp4") ? { ...value, width: 42 } : value;
      });
      vi.spyOn(media, "encode").mockImplementation(async (job, args, verbose) => {
        const result = await encode(job, args, verbose);
        return failure === "frames" && args.includes("-progress")
          ? { ...result, stdout: "frame=359\nprogress=end\n" }
          : result;
      });
      await expect(
        renderStudio({
          ...request,
          signal: controller.signal,
          onProgress: async (phase) => {
            if (phase === "checking" && failure === "cancelled") controller.abort(new Error("cancelled"));
          },
        }),
      ).rejects.toThrow(failure === "cancelled" ? "cancelled" : "studio_invalid_master");
      expect(await readdir(request.outputDir)).toEqual([]);
    },
    30000,
  );

  it("retains a verified MP4 when a damaged proxy was written successfully", async () => {
    const request = await fixture();
    const encode = media.encode;
    vi.spyOn(media, "encode").mockImplementation(async (job, args, verbose) => {
      const result = await encode(job, args, verbose);
      if (args.at(-1)?.endsWith("preview.mp4")) await truncate(join(job.cwd, "preview.mp4"), 8);
      return result;
    });
    const { outputs, actual, warnings } = await renderStudio(request);
    expect(actual.frames).toBe(360);
    expect(warnings).toContain("preview_failed");
    expect(outputs.preview).toBeUndefined();
    expect(JSON.parse(await readFile(outputs.report!, "utf8")).files).not.toHaveProperty("preview");
  }, 30000);

  it("refuses unsupported output before invoking the encoder", async () => {
    const request = await fixture({ output: { resolution: "4k" } });
    const spy = vi.spyOn(media, "encode");
    await expect(renderStudio({ ...request, capabilities: { ...caps, resolutions: ["720p"] } })).rejects.toThrow(
      "studio_output_unsupported",
    );
    expect(spy).not.toHaveBeenCalled();
    expect(await readdir(request.outputDir)).toEqual([]);
  }, 30000);
});
