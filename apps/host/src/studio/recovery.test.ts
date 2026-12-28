import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StudioProject } from "@ramulus/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostInstance } from "../host.ts";
import * as analysis from "./analysis.ts";
import * as media from "./media.ts";
import * as handSource from "./pointing-hand.ts";
import { StudioService, studioResponse } from "./service.ts";
import { StudioStore } from "./store.ts";

const human = { kind: "local-operator" as const, actorId: "test" };
let store: StudioStore;
let root: string;
let service: StudioService;
const p: StudioProject = {
  id: `vs-${randomUUID()}`,
  workspaceId: "w",
  title: "Test",
  status: "ready",
  version: 0,
  updatedAt: 1,
  markers: [],
  takes: [],
  timeline: { clips: [], fps: 30, aspect: "source" },
  speech: [],
  warnings: [],
};
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "studio-recover-"));
  const dataDir = join(root, "host");
  store = new StudioStore(dataDir, "w", root);
  service = new StudioService({
    config: { dataDir },
    computerIpc: { helloInfo: () => null },
  } as unknown as HostInstance);
});
afterEach(async () => {
  await service.shutdown();
  vi.restoreAllMocks();
  await rm(root, { force: true, recursive: true });
});

// Use a separate runtime for capture so the reader has only the durable
// checkpoint. Stub native recording and codecs at the file boundary.
function recorder() {
  let path: string;
  vi.spyOn(media, "decodeScreen").mockResolvedValue(undefined);
  vi.spyOn(media, "probe").mockImplementation(async (_, file) => ({
    durationMs: 2000,
    width: 160,
    height: 90,
    video: file.endsWith(".mp4") ? { codec_type: "video", codec_name: "h264" } : undefined,
    audio: file.endsWith(".wav") ? { codec_type: "audio", codec_name: "pcm_s16le" } : undefined,
    streamCount: 1,
    format: {},
  }));
  return new StudioService({
    config: { dataDir: store.data },
    computerIpc: { helloInfo: () => ({ capabilities: { targetedRecording: true, studioRecording: true } }) },
    repo: { computerSession: () => undefined },
    computer: {
      canRecordStudioSystemAudio: () => false,
      openSession: async () => ({ id: randomUUID(), target: { kind: "window" } }),
      record: async (_session: string, input: { action: string; outputPath: string }) => {
        if (input.action === "start") {
          path = join(input.outputPath, "recording.mp4");
          await writeFile(path, "screen");
        }
        return { path };
      },
      closeSession: async () => {},
    },
  } as unknown as HostInstance);
}

const capture = { targetId: "window:5", fps: 30 as const, microphone: false, systemAudio: false, camera: false };

it("keeps an unverified microphone clock gated across recovery and a draft save", async () => {
  const writer = recorder();
  const start = { action: "start" as const, capture: { ...capture, microphone: true, spokenMarkers: true } };
  const { id, pendingRecording } = (await writer.request("w", root, start, human)).projects[0]!;
  await writer.shutdown();
  await writeFile((await store.asset(pendingRecording!)).replace(/recording\.mp4$/, "mic.wav"), "microphone");
  const request = service.request.bind(service, "w", root);
  const recovered = (await request({ action: "get", id }, human)).projects[0]!;
  expect(recovered.takes[0]).toMatchObject({ mic: expect.stringMatching(/mic\.wav$/), screenStartedAtMs: 0 });
  const { version, timeline } = recovered;
  const saved = (await request({ action: "save", id, version, timeline }, human)).projects[0]!;
  expect(saved.warnings).toContain("audio_duration_mismatch");
  const scan = vi.spyOn(analysis, "transcribeTake").mockResolvedValue([]);
  const review = { action: "reviewMarkers" as const, id, version: saved.version };
  await expect(request(review, human)).rejects.toMatchObject({ code: "studio_track_missing" });
  // Earlier saves could strip the warning while retaining the zero clock.
  await store.save({ ...saved, warnings: ["studio_marker_review"] });
  await expect(request(review, human)).rejects.toMatchObject({ code: "studio_track_missing" });
  await expect(request({ action: "analyze", id, version: saved.version }, human)).rejects.toMatchObject({
    code: "studio_track_missing",
  });
  expect(scan).not.toHaveBeenCalled();
  await request({ ...review, acknowledgeMissingAudio: true }, human);
  await vi.waitFor(async () => expect((await store.get(id)).status).toBe("review"));
  expect(scan).toHaveBeenCalledOnce();
});

it.each([false, true])("keeps an unreadable resumed screen retryable with camera=%s", async (camera) => {
  const writer = recorder();
  const { id } = (await writer.request("w", root, { action: "start", capture }, human)).projects[0]!;
  await writer.request("w", root, { action: "pause", id }, human);
  const resume = { action: "resume" as const, id, capture: { ...capture, camera } };
  const resumed = (await writer.request("w", root, resume, human)).projects[0]!;
  await writer.shutdown();
  const screen = await store.asset(resumed.pendingRecording!);
  await rm(screen);
  const request = service.request.bind(service, "w", root);
  const get = async () => (await request({ action: "get", id }, human)).projects[0]!;
  const failed = await get();
  expect(failed.error).toBe("studio_recording_interrupted");
  expect(failed.takes).toHaveLength(1);
  const { version, timeline } = failed;
  await expect(request({ action: "save", id, version, timeline }, human)).rejects.toMatchObject({
    code: "studio_not_ready",
  });
  expect(await store.get(id)).toEqual(failed);
  await writeFile(screen, "screen");
  const recovered = await get();
  expect(recovered.takes.map((t) => t.screen)).toEqual([failed.takes[0]!.screen, resumed.pendingRecording]);
  expect(recovered.pendingRecording).toBeUndefined();
  expect(await get()).toEqual(recovered);
  if (camera) {
    const discard = { action: "discard" as const, id, version: recovered.version, takeId: "take-2" };
    await service.cameraChunks("w", root, discard, human);
    expect((await get()).status).toBe("ready");
  }
});

it("recovers orphaned jobs once without restarting external actions", async () => {
  await store.save({ ...p, status: "processing", progress: "render" });
  const result = await service.request("w", root, { action: "get", id: p.id }, human);
  expect(result.projects[0]).toMatchObject({ status: "failed", error: "studio_interrupted" });
  expect((await store.get(p.id)).status).toBe("failed");
});
it("does not let an agent start sensitive devices or see quarantined projects", async () => {
  const actor = { kind: "agent", actorId: "x", agentPrincipal: { workspaceId: "w", agentId: "x" } } as Parameters<
    StudioService["request"]
  >[3];
  await store.save({ ...p, warnings: ["studio_marker_private"] });
  const req = service.request.bind(service, "w", root);
  expect((await req({ action: "list" }, actor)).projects).toEqual([]);
  await expect(req({ action: "get", id: p.id }, actor)).rejects.toMatchObject({ status: 403 });
  await expect(
    req(
      {
        action: "start",
        capture: { targetId: "window:456", fps: 30, camera: true, systemAudio: false, microphone: true },
      },
      actor,
    ),
  ).rejects.toMatchObject({ status: 403 });
  await expect(req({ action: "render", id: p.id, version: 0, timeline: p.timeline }, human)).rejects.toMatchObject({
    status: 403,
  });
});
it("retains a locked clip, groups related taps and anchors on the first click", () => {
  const clip = { id: "a", take: "t", startMs: 0, endMs: 6000, rate: 1 };
  const clips = [
    { ...clip, locked: true },
    { ...clip, id: "b" },
  ];
  analysis.focusClicks(clips, "t", [
    { ms: 1100, x: 0.25, y: 0.38 },
    { ms: 2010, x: 0.3, y: 0.4 },
  ]);
  expect(clips[0]).not.toHaveProperty("zoom");
  expect(clips[1]).toMatchObject({ zoom: { x: 0.25, y: 0.38, startMs: 650, endMs: 3310 } });
});
it.runIf(process.env.RAMULUS_STUDIO_MEDIA === "1")(
  "recovers a finalized screen after interruption and remuxes a separate synthetic camera exactly once",
  async () => {
    const dir = await store.createDir(p.id, "take");
    const path = join(dir, "recording.mp4");
    execFileSync("ffmpeg", [
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=120x100:duration=2",
      "-c:v",
      "libx264",
      path,
    ]);
    await writeFile(join(dir, "mic.wav"), Buffer.alloc(1024));
    execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "sine=duration=2", join(dir, "system.wav")]);
    await store.save({ ...p, status: "recording", pendingRecording: await store.path(path) });
    const {
      projects: [recovered],
    } = await service.request("w", root, { action: "get", id: p.id }, human);
    expect(recovered?.takes[0]?.width).toBe(120);
    expect(recovered?.takes[0]?.mic).toBeUndefined();
    expect(recovered?.takes[0]?.system).toBe(await store.path(join(dir, "system.wav")));
    expect(recovered?.warnings).toContain("studio_audio_missing");
    expect(await readFile(join(dir, "mic.wav"))).toEqual(Buffer.alloc(1024));
    expect(recovered?.status).toBe("failed");
    const reopened = await service.request("w", root, { action: "get", id: p.id }, human);
    expect(reopened.projects[0]).toEqual(recovered);
    const invalid = await store.path(join(dir, "mic.wav"));
    for (const source of [{ screen: invalid }, { screen: await store.path(path), mic: invalid }]) {
      await expect(service.request("w", root, { action: "import", ...source }, human)).rejects.toMatchObject({
        status: 400,
        code: "studio_invalid_media",
      });
    }
    const webm = join(dir, "test.webm");
    execFileSync("ffmpeg", [
      "-loglevel",
      "error",
      "-i",
      path,
      "-c:v",
      "libvpx",
      "-deadline",
      "realtime",
      "-f",
      "webm",
      "-live",
      "1",
      webm,
    ]);
    const bytes = new Uint8Array(await readFile(webm)).buffer;
    await store.save({ ...recovered!, status: "ready", warnings: ["studio_camera_pending"] });
    const upload = () => service.camera("w", root, p.id, "take-1", bytes, 500);
    const {
      projects: [attached],
    } = await upload();
    expect(attached?.takes[0]?.cameraOffsetMs).toBe(500);
    expect(attached?.takes[0]?.cameraDurationMs).toBeGreaterThan(1900);
    expect(attached?.takes[0]?.cameraReceipt).toBeUndefined();
    expect(attached?.timeline.clips[0]?.camera?.layout).toBe("overlay");
    expect(attached?.takes[0]?.camera).toMatch(/seekable\.webm$/);
    await expect(upload()).rejects.toMatchObject({ code: "studio_camera_invalid" });
    await store.save({ ...recovered!, status: "ready", warnings: ["studio_camera_pending"] });
    const mp4 = new Uint8Array(await readFile(path)).buffer;
    await expect(service.camera("w", root, p.id, "take-1", mp4, 2000)).rejects.toMatchObject({
      code: "studio_camera_invalid",
    });
    expect((await store.get(p.id)).warnings).toContain("studio_camera_pending");
    const result = await service.camera("w", root, p.id, "take-1", mp4, 125);
    expect(result.projects[0]?.takes[0]).toMatchObject({
      camera: expect.stringMatching(/seekable\.mp4$/),
      cameraOffsetMs: 125,
      cameraDurationMs: 2000,
    });
    await store.save({ ...recovered!, status: "ready", warnings: ["studio_camera_pending"] });
    const short = await service.camera("w", root, p.id, "take-1", mp4, -500);
    expect(short.projects[0]?.warnings).toContain("studio_camera_partial");
    const sub = join(root, "test.srt");
    await writeFile(sub, "1\n00:00:00,000 --> 00:00:01,000\n测试\n");
    const data = await service.request(
      "w",
      root,
      { action: "import", screen: await store.path(path), camera: await store.path(path), subtitles: "test.srt" },
      human,
    );
    expect(data.projects[0]?.speech[0]?.text).toBe("测试");
    expect(data.projects[0]?.takes[0]?.cameraDurationMs).toBe(2000);
  },
  20000,
);

it.runIf(process.env.RAMULUS_STUDIO_MEDIA === "1")(
  "spreads camera bursts without trimming, re-encoding, or changing decode order",
  async () => {
    const packets = (path: string) =>
      execFileSync(
        "ffprobe",
        [
          "-v",
          "error",
          "-select_streams",
          "v:0",
          "-show_entries",
          "packet=pts_time,dts_time,data_hash",
          "-show_data_hash",
          "sha256",
          "-of",
          "csv=p=0",
          path,
        ],
        { encoding: "utf8" },
      )
        .trim()
        .split("\n")
        .map((row) => {
          const [pts, dts, hash] = row.split(",");
          return { pts: Number(pts), dts: Number(dts), hash };
        });
    for (const reordered of [false, true]) {
      const input = join(root, `camera-${reordered}.mp4`);
      const final = join(root, `seekable-${reordered}.mp4`);
      // Delay one picture in every three until just before the next one.
      execFileSync("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=120x100:duration=1:rate=30",
        "-c:v",
        "libx264",
        ...(reordered
          ? ["-bf", "2"]
          : [
              "-bf",
              "0",
              "-vf",
              "settb=1/1000,setpts='PTS+if(eq(mod(N,3),1),30,0)'",
              "-enc_time_base",
              "1:1000",
              "-fps_mode",
              "passthrough",
            ]),
        input,
      ]);
      await media.remuxCamera({ cwd: root, signal: undefined }, input, final, 30);
      const before = packets(input);
      const after = packets(final);
      if (reordered) {
        expect(before.some((p) => p.dts !== p.pts)).toBe(true);
        expect(after).toEqual(before);
        continue;
      }
      expect(before).toHaveLength(30);
      expect(after.map((p) => p.hash)).toEqual(before.map((p) => p.hash));
      expect(after[0]).toEqual(before[0]);
      expect(after.at(-1)).toEqual(before.at(-1));
      const slots = (frames: typeof before) => new Set(frames.map((p) => Math.round(p.pts * 30))).size;
      expect(slots(after)).toBeGreaterThan(slots(before));
      for (const [i, packet] of after.entries()) {
        expect(Math.abs(packet.pts - before[i]!.pts)).toBeLessThanOrEqual(1 / 30 + 0.0001);
        if (i) expect(packet.pts).toBeGreaterThan(after[i - 1]!.pts);
      }
    }
  },
  20000,
);

it("stores user-selected raster backgrounds in private Studio storage and rejects unsupported files", async () => {
  await store.save(p);
  await expect(service.wallpaper("w", root, p.id, new ArrayBuffer(0))).rejects.toMatchObject({
    code: "studio_invalid_wallpaper",
  });
  await expect(service.wallpaper("w", root, p.id, new TextEncoder().encode("<svg />").buffer)).rejects.toMatchObject({
    code: "studio_invalid_wallpaper",
  });
  const image = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 1, 0, 0, 0, 1, 0]);
  const { path } = await service.wallpaper("w", root, p.id, image.buffer);
  expect(path.startsWith(".ramulus-studio/library/sa-")).toBe(true);
  expect(path.startsWith("Video Studio/")).toBe(false);
  expect(path.endsWith(`/wallpaper-${p.id}.png`)).toBe(true);
  expect(new Uint8Array(await readFile(await store.asset(path)))).toEqual(image);
  await expect(service.wallpaper("w", root, "no-such-project", image.buffer)).rejects.toMatchObject({ status: 404 });
});

it("protects saved pointer edits from older clients that cannot round-trip them", async () => {
  const clip = { id: "a", take: "t", startMs: 0, endMs: 3000, rate: 1, cursorRaw: true };
  const timeline = { ...p.timeline, clips: [clip], cursorEffects: { rotate: true, blur: 0.5 } };
  const saved = await store.save(
    {
      ...p,
      takes: [
        {
          id: "t",
          durationMs: 3000,
          width: 160,
          height: 90,
          screen: "demo.mp4",
          events: "events",
          cursorEmbedded: false,
          markers: [],
          hasAudio: false,
        },
      ],
      timeline,
    },
    true,
  );
  const current = await service.request("w", root, { action: "get", id: p.id }, human);
  expect(current.capabilities.cursorEffects).toBe(true);
  const old = await studioResponse(current, false);
  expect(old.capabilities.cursorEffects).toBeUndefined();
  const reduced = old.projects[0]!.timeline;
  expect(reduced.cursorEffects).toBeUndefined();
  expect(reduced.clips[0]).not.toHaveProperty("cursorRaw");
  const input = { action: "save" as const, id: p.id, version: saved.version, timeline: reduced };
  await expect(service.request("w", root, input, human, false)).rejects.toMatchObject({ status: 409 });
  expect((await store.get(p.id)).timeline).toEqual(timeline);
  expect((await service.request("w", root, input, human, true)).projects[0]?.timeline).toEqual(reduced);
});
it("uses the busiest visible click group in this clip and maps timing to output seconds", () => {
  const clips: StudioProject["timeline"]["clips"] = [
    {
      id: "a",
      take: "t",
      startMs: 1000,
      endMs: 11000,
      rate: 2,
      masks: [{ kind: "cover", x: 0.45, y: 0.45, width: 0.1, height: 0.1 }],
    },
  ];
  analysis.focusClicks(clips, "t", [
    { ms: 980, x: 0.15, y: 0.5 },
    { ms: 1500, x: 0.2, y: 0.5 },
    ...[2000, 2300, 2500].map((ms) => ({ ms, x: 0.5, y: 0.5 })),
    { ms: 5200, x: 0.8, y: 0.5 },
    { ms: 5500, x: 0.81, y: 0.48 },
  ]);
  expect(clips[0]?.zoom).toEqual({ x: 0.8, y: 0.5, scale: 1.45, startMs: 1650, endMs: 3550 });
});

it("only supplies the standard hand to a local operator with an independent pointer track", async () => {
  const hand = { png: "iVBORw0KGgo=", width: 32, height: 32, x: 0.375, y: 0.25 };
  const read = vi.spyOn(handSource, "pointingHand").mockResolvedValue(hand);
  try {
    const base = await service.request("w", root, { action: "list" }, human);
    const take = {
      id: "t",
      durationMs: 3000,
      width: 160,
      height: 90,
      screen: "demo.mp4",
      events: "events",
      cursorEmbedded: false,
      markers: [],
      hasAudio: false,
    };
    const result = { ...base, projects: [{ ...p, takes: [take] }] };
    expect((await studioResponse(base, true, true)).capabilities.pointingHand).toBeUndefined();
    expect((await studioResponse(result, true, false)).capabilities.pointingHand).toBeUndefined();
    expect((await studioResponse(result, false, true)).capabilities.pointingHand).toBeUndefined();
    expect(
      (await studioResponse({ ...base, projects: [{ ...p, takes: [{ ...take, cursorEmbedded: true }] }] }, true, true))
        .capabilities.pointingHand,
    ).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    const response = await studioResponse(result, true, true);
    expect(response.capabilities.pointingHand).toEqual(hand);
    expect(response.projects).toBe(result.projects);
    expect(result.capabilities.pointingHand).toBeUndefined();
  } finally {
    read.mockRestore();
  }
});
