import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type StudioCapture,
  type StudioCursorTarget,
  type StudioRequest,
  studioMarkerNeedsConfirmation,
  studioOutputPlan,
} from "@ramulus/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { studioInputs } from "../computer/studio-input.ts";
import type { HostInstance } from "../host.ts";
import { compose, type Plan, type Segment } from "./compose.ts";
import { studioInputManifest } from "./input.ts";
import * as layers from "./layers.ts";
import * as media from "./media.ts";
import * as output from "./output.ts";
import * as recovery from "./screen-recovery.ts";
import { StudioService, studioResponse } from "./service.ts";
import { StudioStore } from "./store.ts";

vi.mock("../application/commands.ts", () => ({ executeCommand: vi.fn() }));
vi.mock("./render.ts", () => ({
  inspectStudio: async () => ({ width: 800, height: 600, durationMs: 1800, hasAudio: false }),
}));

const human = { kind: "local-operator" as const, actorId: "operator" };
const agent = { kind: "agent", actorId: "agent:x", agentPrincipal: { workspaceId: "w", agentId: "x" } } as Parameters<
  StudioService["request"]
>[3];
const base = { targetId: "display:4", fps: 60 as const, microphone: false, camera: false, systemAudio: false };
const displaySource = {
  kind: "display" as const,
  windowId: null,
  pid: null,
  displayId: 4,
  geometryEpoch: 1,
  pixelScale: 2,
  x: -1600,
  y: 10,
  width: 1600,
  height: 1200,
};
const area = { x: 0.25, y: 0.25, width: 0.5, height: 0.5 };
const caps = {
  targetedRecording: true,
  studioRecording: true,
  studioApplicationAudio: true,
  studioDisplayGeometry: true,
  studioCursorEvents: true,
  studioShortcutHints: true,
  separateCursorTargets: ["window", "display", "region"] as StudioCursorTarget[],
  pointerShape: false,
  backgroundInput: true,
};
let dir: string, root: string, service: StudioService, source: "window" | "display", protectedArea: boolean;
let allowed: StudioCursorTarget[];
let granted: boolean;
let systemAllowed: boolean;
let recordingPath: string | undefined;
const record = vi.fn(
  async (
    _session: string,
    input: { action: string; outputPath?: string; studioMonitor?: { interruption?: string } },
  ) => {
    if (input.action === "start") {
      dir = input.outputPath!;
      recordingPath = dir;
      await writeFile(join(dir, "recording.mp4"), "synthetic");
      return { path: dir };
    }
    recordingPath = undefined;
    return { path: join(dir, "recording.mp4") };
  },
);
const openSession = vi.fn(async () => ({
  id: "c",
  target: {
    kind: source,
    displayId: 4,
    geometryEpoch: 1,
    pixelScale: 2,
    bounds: { x: -1600, y: 10, width: 1600, height: 1200 },
  },
}));
const closeSession = vi.fn();
const permissionsStatus = vi.fn(async () => ({ accessibility: granted, screen_recording: true }));
beforeEach(async () => {
  vi.clearAllMocks();
  root = await mkdtemp(join(tmpdir(), "studio-input-"));
  source = "display";
  protectedArea = false;
  systemAllowed = false;
  granted = true;
  recordingPath = undefined;
  allowed = [...caps.separateCursorTargets];
  service = createService();
});
function createService() {
  return new StudioService({
    config: { dataDir: join(root, "host") },
    computerIpc: {
      helloInfo: () => ({ capabilities: caps }),
      permissionsStatus,
      hello: async () => ({
        capabilities: { ...caps, separateCursorTargets: allowed, studioShortcutHints: allowed.includes("window") },
      }),
    },
    computer: {
      canRecordStudioInputs: () => !protectedArea,
      canRecordStudioSystemAudio: () => systemAllowed,
      canRecordStudioAppAudio: () => true,
      openSession,
      closeSession,
      record,
    },
    repo: { computerSession: () => ({ recordingPath }) },
  } as unknown as HostInstance);
}
afterEach(async () => {
  vi.restoreAllMocks();
  await service.shutdown();
  await rm(root, { recursive: true, force: true });
});
const request = (input: StudioRequest) => service.request("w", root, input, human);
const start = (capture: StudioCapture) => request({ action: "start", capture });

it("keeps recovered microphone takes private until the marker scan has run", async () => {
  const {
    projects: [p],
  } = await start({ ...base, microphone: true, spokenMarkers: true });
  const store = new StudioStore(join(root, "host"), "w", root);
  const onDisk = await store.get(p!.id);
  expect(onDisk.spokenMarkers).toBe(true);
  expect(onDisk.warnings).toContain("studio_marker_review");
  const get = { action: "get", id: p!.id } as const;
  await expect(service.request("w", root, get, agent)).rejects.toMatchObject({ code: "studio_marker_review" });
  recordingPath = undefined;
  vi.spyOn(recovery, "recoverScreen").mockResolvedValue({
    copyDir: undefined,
    take: {
      id: "take-1",
      screen: onDisk.pendingRecording!,
      mic: "mic.wav",
      markers: [],
      width: 800,
      height: 600,
      durationMs: 1800,
      hasAudio: false,
    },
  });
  const recovered = (await request(get)).projects[0]!;
  expect(recovered.status).toBe("failed");
  expect(recovered.takes[0]?.mic).toBe("mic.wav");
  expect((await service.request("w", root, { action: "list" }, agent)).projects).toEqual([]);
  for (const action of [
    get,
    { action: "suggest", id: p!.id, version: recovered.version },
    { action: "render", id: p!.id, version: recovered.version, timeline: recovered.timeline },
  ] satisfies StudioRequest[]) {
    await expect(service.request("w", root, action, agent)).rejects.toMatchObject({ code: "studio_marker_review" });
  }
  await expect(
    request({ action: "render", id: p!.id, version: recovered.version, timeline: recovered.timeline }),
  ).rejects.toMatchObject({ code: "studio_marker_review" });
});

it("warns about shrinking storage on screen-only recordings without writing transient status to history", async () => {
  const MiB = 1024 * 1024;
  const free = vi.spyOn(StudioStore.prototype, "freeBytes").mockResolvedValue(255 * MiB);
  await expect(start(base)).rejects.toMatchObject({ code: "studio_disk_space" });
  expect(record).not.toHaveBeenCalled();
  free.mockResolvedValue(512 * MiB);
  const {
    projects: [p],
  } = await start(base);
  expect(p!.warnings).toEqual([]);
  const get = { action: "get", id: p!.id } as const;
  free.mockResolvedValue(511 * MiB);
  const low = (await request(get)).projects[0]!;
  expect(low.warnings).toContain("studio_storage_low");
  expect(low.updatedAt).toBe(p!.updatedAt);
  expect((await new StudioStore(join(root, "host"), "w", root).get(p!.id)).warnings).toEqual([]);
  free.mockResolvedValue(600 * MiB);
  expect((await request(get)).projects[0]?.warnings).toEqual([]);
  free.mockRejectedValue(new Error("offline"));
  expect((await request(get)).projects[0]?.status).toBe("recording");
  expect((await request({ action: "stop", id: p!.id, autoEdit: false })).projects[0]?.status).toBe("ready");
});

it("never promotes old cursor flags and applies privacy independently from application audio", () => {
  const { separateCursorTargets: _targets, studioShortcutHints: _shortcuts, ...legacy } = caps;
  expect(studioInputs(legacy, false).separateCursorTargets).toEqual(["window"]);
  expect(studioInputs({ ...caps, studioDisplayGeometry: false }, false).separateCursorTargets).toEqual(["window"]);
  expect(studioInputs({ ...caps, studioRecording: false }, false).separateCursorTargets).toEqual([]);
  expect(studioInputs({ ...caps, separateCursorTargets: [] }, false).separateCursorTargets).toEqual([]);
  expect(studioInputs(caps, true)).toMatchObject({
    separateCursorTargets: [],
    shortcutHints: false,
    cursorUnavailable: "protected",
  });
});
it("forwards the final crop and exclusions, attaches only a verified cursor and rechecks on resume", async () => {
  const capture = {
    ...base,
    inputSource: displaySource,
    separateCursor: true,
    region: area,
    controlsWindowId: 9,
    notesWindowId: 10,
  };
  const {
    projects: [p],
  } = await start(capture);
  expect(record).toHaveBeenCalledWith(
    "c",
    expect.objectContaining({
      studio: expect.objectContaining({
        region: { x: 400, y: 300, width: 800, height: 600 },
        excluded_window_ids: [10, 9],
        hide_cursor: true,
        cursor_events: true,
        system_audio: false,
      }),
    }),
    human,
  );
  await writeFile(join(dir, "studio.json"), JSON.stringify({ version: 1, cursorEmbedded: false }));
  await writeFile(join(dir, "cursor.jsonl"), '{"ms":0,"x":0.25,"y":0.5,"kind":"move"}\n{"ms":32,"kind":"leave"}\n');
  const {
    projects: [paused],
  } = await request({ action: "pause", id: p!.id });
  expect(paused!.takes[0]).toMatchObject({ cursorEmbedded: false, events: expect.stringMatching(/cursor\.jsonl$/) });
  expect(paused!.timeline.cursorHideIdle).toBe(false);
  allowed = ["display"];
  await expect(request({ action: "resume", id: p!.id, capture })).rejects.toMatchObject({
    code: "studio_input_unavailable",
  });
  expect(record).toHaveBeenCalledTimes(2);
  expect((await request({ action: "get", id: p!.id })).projects[0]?.status).toBe("paused");
});
it("declines unverified devices, protected sources, extra audio and delegated opt-in before recording", async () => {
  const capture = { ...base, inputSource: displaySource, separateCursor: true };
  await expect(service.request("w", root, { action: "start", capture }, agent)).rejects.toMatchObject({ status: 403 });
  await expect(start({ ...capture, shortcutHints: true })).rejects.toMatchObject({ code: "studio_input_unavailable" });
  await expect(start({ ...capture, systemAudio: true })).rejects.toMatchObject({
    code: "studio_system_audio_protected",
  });
  protectedArea = true;
  expect((await request({ action: "list" })).capabilities.separateCursorTargets).toEqual([]);
  await expect(start(capture)).rejects.toMatchObject({ code: "studio_input_unavailable" });
  protectedArea = false;
  allowed = [];
  await expect(start(capture)).rejects.toMatchObject({ code: "studio_input_unavailable" });
  expect(record).not.toHaveBeenCalled();
});
it.each(["marker", "heartbeat"])(
  "drains a display interrupted by %s once without partial input sidecars",
  async (origin) => {
    const {
      projects: [p],
    } = await start({ ...base, inputSource: displaySource, separateCursor: true });
    await writeFile(join(dir, "cursor.jsonl"), "partial");
    if (origin === "marker") await writeFile(join(dir, "studio.interrupted"), "");
    else record.mock.calls[0]![1].studioMonitor!.interruption = "input";
    const get = { action: "get" as const, id: p!.id };
    expect((await request(get)).projects[0]).toMatchObject({ status: "failed", error: "studio_input_interrupted" });
    expect((await request(get)).projects[0]?.takes[0]?.events).toBeUndefined();
    expect(record).toHaveBeenCalledTimes(2);
    expect(closeSession).toHaveBeenCalledOnce();
  },
);
it("never stops a replacement recording on the same session after an old heartbeat", async () => {
  const p = (await start(base)).projects[0]!;
  record.mock.calls[0]![1].studioMonitor!.interruption = "screen";
  const replacement = join(root, "another-take");
  recordingPath = replacement;
  const summary = (await request({ action: "list" })).projects[0]!;
  expect(summary.id).toBe(p.id);
  expect(summary.status).toBe("failed");
  expect(record).toHaveBeenCalledOnce();
  expect(closeSession).not.toHaveBeenCalled();
  expect(recordingPath).toBe(replacement);
});
it("preserves the microphone warning when the writer cannot create a marker or save its first recovery", async () => {
  const p = (await start({ ...base, microphone: true })).projects[0]!;
  record.mock.calls[0]![1].studioMonitor!.interruption = "microphone";
  vi.spyOn(StudioStore.prototype, "save").mockRejectedValueOnce(Object.assign(new Error("full"), { code: "ENOSPC" }));
  const pending = (await request({ action: "list" })).projects[0]!;
  expect(pending).toMatchObject({ id: p.id, status: "failed", error: "studio_disk_space", version: p.version });
  const get = { action: "get" as const, id: p.id };
  const saved = (await request(get)).projects[0]!;
  expect(saved.status).toBe("failed");
  expect(saved.warnings).toContain("studio_mic_interrupted");
  expect((await request(get)).projects[0]).toEqual(saved);
  expect(record).toHaveBeenCalledTimes(2);
  expect(closeSession).toHaveBeenCalledOnce();
});

it.each(["screen", "target", "microphone", "legacy-mic"])(
  "drains %s loss once with both input options off",
  async (reason) => {
    const legacy = reason === "legacy-mic";
    const microphone = reason === "microphone" || legacy;
    const p = (await start({ ...base, microphone })).projects[0]!;
    const get = { action: "get" as const, id: p.id };
    expect((await request(get)).projects[0]?.status).toBe("recording");
    const first = p.captureStartedAt! + 250;
    if (!legacy)
      await writeFile(
        join(dir, "studio.clock.json"),
        JSON.stringify({ version: 1, screenStartedAtMs: first, cursorEmbedded: false }),
      );
    await writeFile(join(dir, "cursor.jsonl"), "partial");
    await writeFile(join(dir, "studio.interrupted"), legacy ? "" : JSON.stringify({ version: 1, reason }));
    if (microphone) {
      await writeFile(join(dir, "mic.wav"), "confirmed");
      vi.spyOn(media, "probe").mockResolvedValue({
        audio: { codec_type: "audio", codec_name: "pcm_s16le" },
        video: undefined,
        durationMs: 1100,
        width: 0,
        height: 0,
        streamCount: 1,
        format: {},
      });
    }
    vi.spyOn(media, "decodeScreen").mockResolvedValue(undefined);
    record.mockImplementationOnce(async () => {
      recordingPath = undefined;
      throw new Error("driver stopped with a partial recording");
    });
    const saved = (await request(get)).projects[0]!;
    expect(saved).toMatchObject({
      status: "failed",
      error: "studio_recording_interrupted",
      takes: [{ screenStartedAtMs: legacy ? 0 : first, cursorEmbedded: true }],
      warnings: microphone ? ["studio_mic_interrupted", "audio_duration_mismatch"] : [],
    });
    expect(saved.takes[0]?.cameraOffsetMs).toBe(legacy ? undefined : -250);
    expect(saved.takes[0]?.events).toBeUndefined();
    if (microphone) expect(saved.takes[0]?.mic).toMatch(/mic\.wav$/);
    expect((await request(get)).projects[0]).toEqual(saved);
    expect(record).toHaveBeenCalledTimes(2);
    expect(closeSession).toHaveBeenCalledOnce();
  },
);

it.each(["pause", "stop"] as const)("stops the screen before refreshing %s capabilities", async (action) => {
  const p = (await start({ ...base, camera: true })).projects[0]!;
  const discovery = vi.spyOn(output, "studioOutputCapabilities");
  permissionsStatus.mockClear();
  record.mockClear();
  granted = false;
  const session = { id: p.id, sessionId: p.sessionId };
  const result = await request(action === "pause" ? { action, ...session } : { action, ...session, autoEdit: false });
  expect(record).toHaveBeenCalledOnce();
  expect(record.mock.invocationCallOrder[0]).toBeLessThan(discovery.mock.invocationCallOrder[0]!);
  expect(result.capabilities.output).toBeDefined();
  if (action === "pause") {
    expect(record.mock.invocationCallOrder[0]).toBeLessThan(permissionsStatus.mock.invocationCallOrder[0]!);
    expect(result.capabilities.shortcutHints).toBe(false);
  } else expect(permissionsStatus).not.toHaveBeenCalled();
});

it.each(["missing", "malformed", "stale", "valid"])(
  "uses the verified first frame at pause with a %s final manifest",
  async (kind) => {
    const p = (await start({ ...base, camera: true })).projects[0]!;
    const startMs = p.captureStartedAt!;
    await writeFile(join(dir, "studio.clock.json"), JSON.stringify({ version: 1, screenStartedAtMs: startMs + 320 }));
    if (kind !== "missing") {
      const screenStartedAtMs = kind === "valid" ? startMs + 300 : startMs - 1;
      await writeFile(
        join(dir, "studio.json"),
        kind === "malformed" ? "{" : JSON.stringify({ version: 1, screenStartedAtMs }),
      );
    }
    const saved = (await request({ action: "pause", id: p.id, sessionId: p.sessionId })).projects[0]!;
    const delay = kind === "valid" ? 300 : 320;
    expect(saved.takes[0]).toMatchObject({ screenStartedAtMs: startMs + delay, cameraOffsetMs: -delay });
    expect(saved.takes[0]?.events).toBeUndefined();
  },
);

const pcm = { sampleRate: 48000, frames: 86400, paddedFrames: 28800, firstSampleOffsetMs: 100 };
it.each([
  ["500 ms", { ...pcm, gapFrames: 24000 }, false],
  ["501 ms", { ...pcm, paddedFrames: 28848, gapFrames: 24048 }, true],
  ["preroll", { ...pcm, firstSampleOffsetMs: 600, gapFrames: 0 }, false],
  ["legacy clock corrections", pcm, false],
  ["legacy gap", { ...pcm, paddedFrames: 31000 }, true],
  ["500 ms short", { ...pcm, frames: 62400 }, false],
  ["501 ms short", { ...pcm, frames: 62352 }, true],
  ["invalid padding", { ...pcm, paddedFrames: 93000 }, false],
  ["inconsistent gap", { ...pcm, gapFrames: 29000 }, false],
  ["invalid rate", { ...pcm, sampleRate: 0 }, false],
  ["fractional frames", { ...pcm, frames: 0.4 }, false],
] as const)(
  "checks application audio on pause for %s without requesting a microphone review",
  async (_, system, gap) => {
    source = "window";
    const p = (await start({ ...base, targetId: "window:7", applicationAudio: true })).projects[0]!;
    await writeFile(join(dir, "system.wav"), "readable");
    await writeFile(join(dir, "studio.json"), JSON.stringify({ version: 1, system }));
    const saved = (await request({ action: "pause", id: p.id, sessionId: p.sessionId })).projects[0]!;
    expect(saved.takes[0]?.system).toMatch(/system\.wav$/);
    expect(saved.warnings).toEqual(gap ? ["studio_system_audio_gap"] : []);
    const reviewed = { ...saved, takes: [{ ...saved.takes[0]!, mic: "mic.wav", screenStartedAtMs: 1000 }] };
    expect(studioMarkerNeedsConfirmation(reviewed)).toBe(false);
  },
);

it.each(["disabled", "checkpoint", "manifest"] as const)(
  "keeps only selected system audio and reports a short WAV once after restart (%s)",
  async (mode) => {
    systemAllowed = true;
    const enabled = mode !== "disabled";
    const p = (await start({ ...base, systemAudio: enabled })).projects[0]!;
    await writeFile(join(dir, "system.wav"), "checkpoint");
    if (mode !== "checkpoint")
      await writeFile(join(dir, "studio.json"), JSON.stringify({ version: 1, system: { ...pcm, frames: 48000 } }));
    vi.spyOn(media, "probe").mockResolvedValue({
      audio: { codec_type: "audio", codec_name: "pcm_s16le" },
      video: undefined,
      durationMs: 1000,
      width: 0,
      height: 0,
      streamCount: 1,
      format: {},
    });
    vi.spyOn(media, "decodeScreen").mockResolvedValue(undefined);
    recordingPath = undefined;
    await service.shutdown();
    service = createService();
    const saved = (await request({ action: "get", id: p.id })).projects[0]!;
    expect(!!saved.takes[0]?.system).toBe(enabled);
    expect(saved.warnings.filter((w) => w === "studio_system_audio_gap")).toHaveLength(enabled ? 1 : 0);
  },
);

it.each([500, 501, 700])(
  "checks a %i ms microphone tail on restart even without an interruption marker",
  async (late) => {
    const p = (await start({ ...base, microphone: true, spokenMarkers: true })).projects[0]!;
    await writeFile(
      join(dir, "studio.clock.json"),
      JSON.stringify({ version: 1, screenStartedAtMs: p.captureStartedAt }),
    );
    await writeFile(join(dir, "mic.wav"), "readable prefix");
    vi.spyOn(media, "probe").mockResolvedValue({
      audio: { codec_type: "audio", codec_name: "pcm_s16le" },
      video: undefined,
      durationMs: 1800 - late,
      width: 0,
      height: 0,
      streamCount: 1,
      format: {},
    });
    vi.spyOn(media, "decodeScreen").mockResolvedValue(undefined);
    recordingPath = undefined;
    await service.shutdown();
    service = createService();
    const saved = (await request({ action: "get", id: p.id })).projects[0]!;
    expect(saved.takes[0]?.mic).toMatch(/mic\.wav$/);
    expect(saved.warnings.includes("studio_mic_interrupted")).toBe(late > 500);
    expect(saved.warnings.includes("audio_duration_mismatch")).toBe(late > 500);
    if (late > 500) {
      await expect(request({ action: "reviewMarkers", id: p.id, version: saved.version })).rejects.toMatchObject({
        code: "studio_track_missing",
      });
    }
  },
);

it("retains the microphone interruption reason even without a recoverable screen", async () => {
  const p = (await start({ ...base, microphone: true })).projects[0]!;
  vi.spyOn(recovery, "recoverScreen").mockRejectedValue(new Error("unreadable fragment"));
  await writeFile(join(dir, "studio.interrupted"), JSON.stringify({ version: 1, reason: "microphone" }));
  const saved = (await request({ action: "get", id: p.id })).projects[0]!;
  expect(saved.warnings).toEqual(["studio_mic_interrupted"]);
  expect(saved.takes).toEqual([]);
});

it("reopens a recovered silent take for local review without dropping the microphone failure", async () => {
  const p = (await start({ ...base, microphone: true, spokenMarkers: true })).projects[0]!;
  vi.spyOn(media, "decodeScreen").mockResolvedValue(undefined);
  await writeFile(join(dir, "studio.interrupted"), JSON.stringify({ version: 1, reason: "microphone" }));
  const recovered = (await request({ action: "get", id: p.id })).projects[0]!;
  expect(recovered.warnings).toEqual(
    expect.arrayContaining(["studio_mic_interrupted", "studio_audio_missing", "studio_marker_review"]),
  );
  const saved = (await request({ action: "save", id: p.id, version: recovered.version, timeline: recovered.timeline }))
    .projects[0]!;
  await service.shutdown();
  service = createService();
  const reopened = (await request({ action: "get", id: p.id })).projects[0]!;
  expect(reopened.version).toBe(saved.version);
  await expect(
    request({ action: "render", id: p.id, version: saved.version, timeline: saved.timeline }),
  ).rejects.toMatchObject({ code: "studio_marker_review" });
  await request({ action: "reviewMarkers", id: p.id, version: saved.version, acknowledgeMissingAudio: true });
  await vi.waitFor(async () => {
    const reviewed = (await request({ action: "get", id: p.id })).projects[0]!;
    expect(reviewed.status).toBe("review");
    expect(reviewed.warnings).toEqual(["studio_mic_interrupted", "studio_audio_missing"]);
    expect(reviewed.timeline).toEqual(saved.timeline);
  });
});

it("keeps a default microphone failure visible even when no audio file survived", async () => {
  const p = (await start({ ...base, microphone: true })).projects[0]!;
  vi.spyOn(media, "decodeScreen").mockResolvedValue(undefined);
  await writeFile(join(dir, "studio.interrupted"), JSON.stringify({ version: 1, reason: "microphone" }));
  expect((await request({ action: "list" })).projects[0]).toMatchObject({
    id: p.id,
    status: "failed",
    warnings: ["studio_mic_interrupted", "studio_audio_missing"],
    takes: [{ durationMs: 1800 }],
  });
});

it.each([
  null,
  { version: 2, screenStartedAtMs: 1 },
  { version: 1, screenStartedAtMs: "123" },
  { version: 1, screenStartedAtMs: 1 },
])("avoids inventing a camera correction for an unverified clock %j", async (clock) => {
  const p = (await start({ ...base, camera: true })).projects[0]!;
  vi.spyOn(media, "decodeScreen").mockResolvedValue(undefined);
  if (clock) await writeFile(join(dir, "studio.clock.json"), JSON.stringify(clock));
  await writeFile(join(dir, "studio.interrupted"), "");
  const saved = (await request({ action: "get", id: p.id })).projects[0]!;
  expect(saved.takes).toHaveLength(1);
  expect(saved.takes[0]?.screenStartedAtMs).toBeUndefined();
  expect(saved.takes[0]?.cameraOffsetMs).toBeUndefined();
  expect(saved.warnings).toEqual(["studio_camera_pending", "audio_duration_mismatch"]);
});
it("only retains whitelisted shortcut actions for opted-in windows and protects legacy edits", async () => {
  source = "window";
  const capture = { ...base, targetId: "window:7", shortcutHints: true };
  await expect(
    service.request("w", root, { action: "start", capture }, human, true, true, true, false),
  ).rejects.toMatchObject({ code: "studio_input_unavailable" });
  const {
    projects: [p],
  } = await start(capture);
  expect(record).toHaveBeenCalledWith(
    "c",
    expect.objectContaining({
      studio: expect.objectContaining({
        cursor_events: false,
        hide_cursor: false,
        shortcut_hints: true,
      }),
    }),
    human,
  );
  const shortcuts = [{ ms: 200, endMs: 900, action: "undo" }];
  const manifest = join(dir, "studio.json");
  await writeFile(manifest, JSON.stringify({ version: 1, shortcuts: [{ ...shortcuts[0], text: "untrusted" }] }));
  expect((await studioInputManifest(dir))?.shortcuts).toBeUndefined();
  await writeFile(manifest, JSON.stringify({ version: 1, shortcuts }));
  const result = await request({ action: "stop", id: p!.id, autoEdit: false });
  const current = result.projects[0]!;
  const delegated = await service.request("w", root, { action: "get", id: current.id }, agent);
  expect(delegated.projects[0]?.takes[0]?.shortcuts).toBeUndefined();
  expect(current.takes[0]?.shortcuts).toEqual(shortcuts);
  const timeline = {
    ...current.timeline,
    clips: current.timeline.clips.map((c) => ({ ...c, showShortcuts: true as const })),
  };
  const edit = { action: "save" as const, id: current.id, version: current.version, timeline };
  await expect(service.request("w", root, edit, agent)).rejects.toMatchObject({ code: "studio_version_conflict" });
  const data = { ...result, projects: [{ ...current, timeline }] };
  for (const [operator, negotiated] of [
    [true, false],
    [false, true],
  ] as const) {
    const view = await studioResponse(data, true, operator, true, true, negotiated);
    expect(view.projects[0]?.takes[0]?.shortcuts).toBeUndefined();
    expect(view.projects[0]?.timeline.clips[0]?.showShortcuts).toBeUndefined();
  }
  expect((await studioResponse(data, true, true, true, true, true)).projects[0]?.takes[0]?.shortcuts).toEqual(
    shortcuts,
  );
});

it("does not dispatch after permission revocation or a changed source on resume", async () => {
  granted = false;
  expect((await request({ action: "list" })).capabilities).toMatchObject({
    cursorUnavailable: "permission",
    shortcutHints: false,
  });
  await expect(start({ ...base, separateCursor: true })).rejects.toMatchObject({ code: "studio_input_unavailable" });
  granted = true;
  const {
    projects: [p],
  } = await start({ ...base, inputSource: displaySource, separateCursor: true });
  await request({ action: "pause", id: p!.id });
  const inputSource = {
    kind: "display" as const,
    displayId: 4,
    windowId: null,
    pid: null,
    geometryEpoch: 1,
    pixelScale: 2,
    x: 0,
    y: 0,
    width: 1600,
    height: 1200,
  };
  await expect(
    request({ action: "resume", id: p!.id, capture: { ...base, separateCursor: true, inputSource } }),
  ).rejects.toMatchObject({ code: "studio_input_unavailable" });
  expect(record).toHaveBeenCalledTimes(2);
});

it.each([true, false])("does not repeat an unconfirmed stop with separate cursor %s", async (separateCursor) => {
  const {
    projects: [p],
  } = await start({ ...base, inputSource: displaySource, separateCursor });
  await writeFile(join(dir, "studio.interrupted"), "");
  record.mockRejectedValueOnce(new Error("IPC disconnected"));
  for (let i = 0; i < 2; i++) {
    await expect(request({ action: "get", id: p!.id })).rejects.toMatchObject({
      code: separateCursor ? "studio_input_stop_unknown" : "outcome_unknown",
    });
  }
  expect(record).toHaveBeenCalledTimes(2);
  expect(closeSession).not.toHaveBeenCalled();
});

const ffmpeg = spawnSync("ffmpeg", ["-hide_banner", "-encoders"], { encoding: "utf8", timeout: 5000 });
it.skipIf(!ffmpeg.stdout?.includes("libx264"))(
  "exports a synthetic shortcut on the exact verified output frames without captions",
  async () => {
    const cmd = (args: string[]) =>
      execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-threads", "1", "-filter_threads", "1", ...args], {
        cwd: root,
        timeout: 5000,
      });
    cmd(["-f", "lavfi", "-i", "color=black:s=320x180:r=30:d=2", "-c:v", "libx264", "-threads", "1", "source.mp4"]);
    // A synthetic 2x badge takes the place of the AppKit painter. Every
    // other step including composition, encoding and frame decoding is real.
    const paint = vi.spyOn(layers, "paintCaptions").mockImplementation(async (_job, cards) => {
      expect(cards.map((c) => c.lines)).toEqual([["⌘Z"]]);
      cmd(["-f", "lavfi", "-i", "color=white:s=2000x308", "-frames:v", "1", cards[0]!.file]);
      return true;
    });
    const clip: Segment["clip"] = { id: "clip", take: "take", startMs: 200, endMs: 1800, rate: 2, showShortcuts: true };
    const segment: Segment = {
      take: {
        id: "take",
        screen: "source.mp4",
        width: 320,
        height: 180,
        durationMs: 2000,
        markers: [],
        hasAudio: false,
        shortcuts: [
          { ms: 50, endMs: 180, action: "redo" },
          { ms: 400, endMs: 800, action: "undo" },
        ],
      },
      clip,
      authored: clip,
      clipIndex: 0,
      frameOffset: 0,
      cards: [],
      frames: 24,
      startMs: 0,
      file: "render.mov",
    };
    const plan: Plan = {
      output: studioOutputPlan({ clips: [segment.clip], aspect: "source", fps: 30 }, segment.take),
      canvas: { w: 320, h: 180, x: 0, y: 0 },
      cwd: root,
      signal: undefined,
      timeline: { clips: [segment.clip], aspect: "source", fps: 30, radius: 0, padding: 0, subtitles: false },
      segments: [segment],
      layers: new Set(),
      warnings: new Set(),
      tracks: new Map(),
    };
    await compose(plan, 0, segment);
    const pixels = cmd([
      "-i",
      segment.file,
      "-vf",
      "crop=2:2:40:56,scale=1:1",
      "-pix_fmt",
      "gray",
      "-f",
      "rawvideo",
      "-",
    ]);
    expect(pixels.length).toBe(24);
    expect([...pixels].flatMap((v, n) => (v > 180 ? [n] : []))).toEqual([3, 4, 5, 6, 7, 8]);
    expect(paint).toHaveBeenCalledOnce();
    expect(segment.cards).toEqual([]);
    paint.mockResolvedValueOnce(false);
    await expect(compose(plan, 0, segment)).rejects.toThrow("studio_shortcut_render");
  },
);

it("requires the picker identity for separate display input even without a crop", async () => {
  await expect(start({ ...base, separateCursor: true })).rejects.toMatchObject({ code: "studio_input_unavailable" });
  expect(record).not.toHaveBeenCalled();
});

it.each(["pause", "restart"] as const)("ignores unrequested tracks on %s", async (mode) => {
  const p = (await start(base)).projects[0]!;
  await writeFile(
    join(dir, "studio.json"),
    JSON.stringify({
      version: 1,
      cursorEmbedded: false,
      shortcuts: [{ ms: 200, endMs: 300, action: "undo" }],
    }),
  );
  await writeFile(join(dir, "cursor.jsonl"), '{"ms":0,"kind":"move","x":0.5,"y":0.3}\n');
  await writeFile(join(dir, "mic.wav"), "unexpected");
  await writeFile(join(dir, "system.wav"), "unexpected");
  vi.spyOn(media, "decodeScreen").mockResolvedValue(undefined);
  const probe = vi.spyOn(media, "probe").mockRejectedValue(new Error("must not read disabled audio"));
  const waveform = vi.spyOn(media, "waveform").mockResolvedValue([]);
  const saved = mode === "pause" ? (await request({ action: "pause", id: p.id })).projects[0]! : await reopen(p.id);
  const take = saved.takes[0]!;
  expect(take.cursorEmbedded).toBe(true);
  expect([take.mic, take.system, take.events, take.shortcuts]).toEqual([undefined, undefined, undefined, undefined]);
  expect(probe).not.toHaveBeenCalled();
  expect(waveform).not.toHaveBeenCalled();
  expect(saved.warnings).toEqual([]);
});

async function reopen(id: string) {
  await service.shutdown();
  recordingPath = undefined;
  service = createService();
  return (await request({ action: "get", id })).projects[0]!;
}

it.each(["pause", "restart"] as const)("requires a usable cursor sample on %s", async (mode) => {
  vi.spyOn(media, "decodeScreen").mockResolvedValue(undefined);
  for (const data of ["", '{"kind":"leave","ms":2}\n', "truncated", '{"kind":"down","ms":33,"x":0.1,"y":0.3}\n']) {
    const p = (await start({ ...base, inputSource: displaySource, separateCursor: true })).projects[0]!;
    await writeFile(join(dir, "studio.json"), JSON.stringify({ version: 1, cursorEmbedded: false }));
    await writeFile(join(dir, "cursor.jsonl"), data);
    const saved = mode === "pause" ? (await request({ action: "pause", id: p.id })).projects[0]! : await reopen(p.id);
    const available = data.includes("down");
    expect(!!saved.takes[0]!.events).toBe(available);
    expect(saved.warnings.includes("cursor_unavailable")).toBe(!available);
    expect(saved.timeline.cursorHideIdle).toBe(available ? false : undefined);
  }
});

it("preserves requested track warnings when all live recording state is lost", async () => {
  source = "window";
  const p = (await start({ ...base, targetId: "window:7", shortcutHints: true, microphone: true })).projects[0]!;
  vi.spyOn(media, "decodeScreen").mockResolvedValue(undefined);
  const saved = await reopen(p.id);
  expect(saved.warnings).toEqual(expect.arrayContaining(["studio_audio_missing", "studio_shortcuts_empty"]));
});

it("restores a rejected start or resume without dropping the last paused revision", async () => {
  record.mockRejectedValueOnce(new Error("driver unavailable"));
  await expect(start(base)).rejects.toThrow("driver unavailable");
  const store = new StudioStore(join(root, "host"), "w", root);
  expect(await store.list()).toEqual([]);
  const p = (await start(base)).projects[0]!;
  await request({ action: "pause", id: p.id });
  const before = await store.readCurrent(p.id);
  record.mockRejectedValueOnce(new Error("driver unavailable"));
  await expect(request({ action: "resume", id: p.id, capture: base })).rejects.toThrow("driver unavailable");
  expect(await store.readCurrent(p.id)).toBe(before);
  expect((await request({ action: "resume", id: p.id, capture: base })).projects[0]?.status).toBe("recording");
});

it("keeps the recoverable screen when storage disappears during native startup", async () => {
  const MiB = 1024 * 1024;
  const free = vi.spyOn(StudioStore.prototype, "freeBytes").mockResolvedValue(1024 * MiB);
  const store = new StudioStore(join(root, "host"), "w", root);
  const begin = record.getMockImplementation()!;
  record.mockImplementationOnce(async (session, input) => {
    const result = await begin(session, input);
    free.mockResolvedValue(0);
    return result;
  });
  await expect(start(base)).rejects.toMatchObject({ code: "studio_disk_space" });
  expect(closeSession).toHaveBeenCalledExactlyOnceWith("c", human);
  free.mockResolvedValue(1024 * MiB);
  vi.spyOn(media, "decodeScreen").mockResolvedValue(undefined);
  const [saved] = await store.list();
  const p = await reopen(saved!.id);
  expect(p).toMatchObject({ status: "failed", error: "studio_recording_interrupted", takes: [{ durationMs: 1800 }] });
  expect(record).toHaveBeenCalledTimes(1);
});

it("does not acknowledge a prepared recording while the native start is outstanding", async () => {
  const store = new StudioStore(join(root, "host"), "w", root);
  const begin = record.getMockImplementation()!;
  record.mockImplementationOnce(async (session, input) => {
    const [pending] = await store.list();
    expect(pending?.pendingRecording).toBeTruthy();
    expect((await request({ action: "list" })).projects).toEqual([]);
    await expect(request({ action: "get", id: pending!.id })).rejects.toMatchObject({ code: "studio_busy" });
    return begin(session, input);
  });
  const result = await start(base);
  expect((await request({ action: "list" })).projects).toEqual(result.projects);
});

it.each(["missing", "wrong", "malformed", "recorded"])(
  "checks the private %s track selection after a restart",
  async (mode) => {
    source = "window";
    const p = (await start({ ...base, targetId: "window:7", shortcutHints: true })).projects[0]!;
    const store = new StudioStore(join(root, "host"), "w", root);
    const file = join(store.directory, p.id, "capture.json");
    if (mode === "missing") await rm(file);
    if (mode === "wrong")
      await writeFile(file, JSON.stringify({ version: 1, screen: "other", tracks: { shortcuts: true } }));
    if (mode === "malformed") await writeFile(file, "{");
    const shortcuts = [{ ms: 60, endMs: 500, action: "undo" }];
    await writeFile(join(dir, "studio.json"), JSON.stringify({ version: 1, shortcuts }));
    vi.spyOn(media, "decodeScreen").mockResolvedValue(undefined);
    const saved = await reopen(p.id);
    expect(saved.takes[0]?.shortcuts).toEqual(mode === "recorded" ? shortcuts : undefined);
    expect(saved.takes).toHaveLength(1);
  },
);

it.each(["start", "resume"] as const)(
  "recovers a lost %s with the original command before any explicit read",
  async (action) => {
    const camera = { ...base, camera: true };
    const operationId = crypto.randomUUID();
    const paused =
      action === "resume"
        ? (await request({ action: "pause", id: (await start(base)).projects[0]!.id })).projects[0]
        : undefined;
    const input: StudioRequest = paused
      ? { action: "resume", operationId, id: paused.id, version: paused.version, capture: camera }
      : { action: "start", operationId, capture: camera };
    const free = vi.spyOn(StudioStore.prototype, "freeBytes").mockResolvedValue(900 * 1024 * 1024);
    const begin = record.getMockImplementation()!;
    record.mockImplementationOnce(async (session, command) => {
      const result = await begin(session, command);
      free.mockResolvedValue(0);
      return result;
    });
    await expect(request(input)).rejects.toMatchObject({ code: "studio_disk_space" });
    recordingPath = undefined;
    free.mockResolvedValue(900 * 1024 * 1024);
    vi.spyOn(media, "decodeScreen").mockResolvedValue(undefined);
    const saved = (await request(input)).projects[0]!;
    expect(saved.status).toBe("failed");
    expect(saved.error).toBe("studio_recording_interrupted");
    expect(saved.takes).toHaveLength(paused ? 2 : 1);
    expect(saved.sessionId).toBeUndefined();
    expect((await request(input)).projects[0]).toEqual(saved);
    expect(record).toHaveBeenCalledTimes(paused ? 3 : 1);
  },
);
