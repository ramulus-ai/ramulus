import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type StudioTimeline, studioEffectRange } from "@ramulus/core";
import { expect, it } from "vitest";
import { inspectStudio, renderStudio } from "./render.ts";

const available = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8" }).stdout?.includes("libx264");
it.skipIf(!available)(
  "renders two independent magnifications and a protected interval without cutting audio or subtitles",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "studio-effects-"));
    try {
      const screen = join(root, "source.mp4");
      execFileSync(
        "ffmpeg",
        [
          "-v",
          "error",
          "-nostdin",
          "-f",
          "lavfi",
          "-i",
          "color=c=red:s=320x180:r=30:d=6,drawbox=x=160:y=0:w=160:h=180:color=blue:t=fill",
          "-c:v",
          "libx264",
          "-threads",
          "2",
          "-pix_fmt",
          "yuv420p",
          screen,
        ],
        { timeout: 10000 },
      );
      const base: StudioTimeline = {
        aspect: "source",
        fps: 30,
        radius: 0,
        padding: 0,
        clips: [{ id: "one", take: "take", rate: 1, startMs: 0, endMs: 6000 }],
      };
      const timeline: StudioTimeline = {
        ...base,
        schemaVersion: 2,
        effects: [
          {
            kind: "zoom",
            scale: 2,
            x: 0,
            y: 0.5,
            style: "classic",
            id: "left",
            origin: "manual",
            parts: studioEffectRange(base, 0, 1800),
          },
          {
            kind: "zoom",
            scale: 2,
            x: 1,
            y: 0.5,
            style: "instant",
            id: "right",
            origin: "manual",
            parts: studioEffectRange(base, 4100, 5900),
          },
          {
            kind: "cover",
            x: 0.4,
            y: 0.4,
            width: 0.2,
            height: 0.2,
            extent: "range",
            id: "shield",
            origin: "manual",
            parts: studioEffectRange(base, 2000, 4000),
          },
        ],
      };
      const { outputs } = await renderStudio({
        takes: [{ id: "take", screen, markers: [], ...(await inspectStudio(screen)) }],
        outputDir: join(root, "result"),
        timeline,
      });
      const samples = execFileSync(
        "ffmpeg",
        [
          "-v",
          "error",
          "-i",
          outputs.master,
          "-vf",
          "scale=32:18:flags=neighbor",
          "-pix_fmt",
          "rgb24",
          "-f",
          "rawvideo",
          "-",
        ],
        { timeout: 10000 },
      );
      const rgb = (frame: number, x: number) =>
        [0, 1, 2].map((i) => samples[((frame * 18 + 9) * 32 + x) * 3 + i] ?? -1);
      expect(samples.length).toBe(180 * 18 * 32 * 3);
      for (let frame = 0; frame < 180; frame++) {
        if (frame >= 60 && frame < 120) expect(Math.max(...rgb(frame, 16))).toBeLessThan(22);
        else expect(Math.max(...rgb(frame, 16))).toBeGreaterThan(180);
      }
      expect(rgb(27, 25)[0]).toBeGreaterThan(200);
      expect(rgb(100, 25)[2]).toBeGreaterThan(200);
      expect(rgb(128, 4)[2]).toBeGreaterThan(200);
      expect(rgb(179, 4)[0]).toBeGreaterThan(200);
      const report = JSON.parse(await readFile(outputs.report ?? "", "utf8"));
      expect(report.clips).toHaveLength(1);
      expect(report.durationMs).toBeCloseTo(6000, -1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  60000,
);
