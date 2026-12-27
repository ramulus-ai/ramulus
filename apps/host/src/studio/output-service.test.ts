import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type StudioRequest, StudioResult } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import type { HostInstance } from "../host.ts";
import * as output from "./output.ts";
import { StudioService } from "./service.ts";
import { StudioStore } from "./store.ts";

vi.mock("../application/commands.ts", () => ({ executeCommand: vi.fn() }));
const ready =
  spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8", timeout: 5000 }).stdout?.includes("libx264") &&
  spawnSync("ffprobe", ["-version"], { timeout: 5000 }).status === 0;
it.skipIf(!ready)(
  "pins each verified result to one private job and retains earlier results on an unavailable encoder, failed retry and reopen",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "studio-delivery-"));
    const dataDir = join(root, "data");
    const store = new StudioStore(dataDir, "w", root);
    const host = { config: { dataDir }, computerIpc: { helloInfo: () => null } } as unknown as HostInstance;
    const service = new StudioService(host);
    const request = async (input: StudioRequest) =>
      StudioResult.parse(await service.request("w", root, input, { kind: "local-operator", actorId: "test" }));
    async function settle(id: string) {
      for (let i = 0; i < 200; i++) {
        const project = (await request({ action: "get", id })).projects[0]!;
        if (project.status !== "processing") return project;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("Render did not finish");
    }
    try {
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
          "color=c=green:s=160x90:d=1:r=30",
          "-threads",
          "2",
          "-c:v",
          "libx264",
          screen,
        ],
        { timeout: 30000 },
      );
      const imported = await request({ action: "import", screen: "screen.mp4" });
      const caps = imported.capabilities.output!;
      const original = imported.projects[0]!;
      const { id } = original;
      const readWindows = {
        action: "pictureWindows",
        id,
        version: original.version,
        takeId: original.takes[0]!.id,
        points: [305],
      } as const;
      const windows = await request({ ...readWindows, points: [...readWindows.points] });
      expect(windows.projects).toEqual([]);
      expect(windows.pictureWindows?.[0]).toMatchObject({ ms: 305, before: 300 });
      expect(windows.pictureWindows?.[0]?.after).toBeCloseTo(1000 / 3);
      await expect(request({ ...readWindows, points: [305], version: original.version + 1 })).rejects.toMatchObject({
        code: "studio_version_conflict",
      });
      const timeline = {
        ...original.timeline,
        aspect: "source" as const,
        format: "gif" as const,
        output: { gifSize: 480 as const },
      };
      const operation = { action: "render" as const, operationId: "render-gif", version: original.version };
      const input = { ...operation, id, timeline };
      const unavailable = vi
        .spyOn(output, "studioOutputCapabilities")
        .mockResolvedValueOnce({ ...caps, formats: ["mp4"] });
      await expect(request(input)).rejects.toMatchObject({ code: "studio_format_unsupported" });
      expect(await store.get(id)).toEqual(original);
      unavailable.mockRestore();

      const queued = (await request(input)).projects[0]!;
      expect(queued).toMatchObject({ status: "processing", progress: "queued" });
      const first = await settle(id);
      expect(first.error).toBeUndefined();
      const recovered = await request({ action: "get", id, operation });
      expect(recovered.edit).toMatchObject({ ...operation, version: queued.version, baseVersion: operation.version });
      expect(recovered.projects[0]).toEqual(first);
      expect(first.outputs?.delivery).toMatchObject({
        version: first.version,
        width: 480,
        height: 270,
        frames: 12,
        audio: false,
        loop: true,
      });
      expect(first.outputs?.master).toMatch(/^\.ramulus-studio\/.+\/export-.+\/master\.gif$/);
      const review = JSON.parse(await readFile(await store.asset(first.outputs!.report!), "utf8"));
      expect(review.projectVersion).toBe(queued.version);
      expect(review.deliveryVersion).toBe(first.version);
      expect(review.actual.bytes).toBe(first.outputs!.delivery!.bytes);
      const master = await store.asset(first.outputs!.master);
      const snapshot = await readFile(master);
      const secondInput = {
        ...input,
        operationId: "second",
        version: first.version,
        timeline: { ...timeline, format: "mp4" as const },
      };
      await rename(screen, join(root, "original.mp4"));
      await expect(request(secondInput)).rejects.toBeTruthy();
      expect((await store.get(id)).outputs).toEqual(first.outputs);
      await writeFile(screen, "invalid media");
      await request(secondInput);
      const failed = await settle(id);
      expect(failed.status).toBe("failed");
      expect(failed.error).toMatch(/^studio_/);
      expect(failed.outputs).toBeUndefined();
      expect(failed.timeline).toEqual(secondInput.timeline);
      expect(failed.warnings).not.toContain("gif_no_audio");
      await rename(join(root, "original.mp4"), screen);
      await request({ ...secondInput, operationId: "retry", version: failed.version });
      const last = await settle(id);
      expect(last.outputs?.delivery).toMatchObject({ version: last.version, format: "mp4", audio: true, loop: false });
      expect(last.warnings).not.toContain("gif_no_audio");
      expect(last.outputs!.master).not.toBe(first.outputs!.master);
      const reopened = await new StudioStore(dataDir, "w", root).get(id, first.version);
      expect(reopened.outputs).toEqual(first.outputs);
      expect(await readFile(master)).toEqual(snapshot);
    } finally {
      vi.restoreAllMocks();
      await service.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  },
  30000,
);
