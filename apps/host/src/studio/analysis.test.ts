// @vitest-environment node
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type StudioProject,
  type StudioRequest,
  type StudioSpeech,
  StudioTimeline,
  studioEffectRange,
  studioProtectionReduced,
} from "@ramulus/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ComputerActor } from "../computer/coordinator.ts";
import type { HostInstance } from "../host.ts";
import { roughCut, transcribeTake } from "./analysis.ts";
import { readPointer } from "./pointer.ts";
import { studioRuntime } from "./runtime.ts";
import { StudioService } from "./service.ts";
import { StudioStore } from "./store.ts";

const { send, render } = vi.hoisted(() => ({ send: vi.fn(), render: vi.fn() }));
vi.mock("../application/commands.ts", () => ({ executeCommand: send }));
// The transcript fixture uses a text stub as its screen file. Model its
// 30 fps picture limits explicitly. Real VFR coverage lives in render-privacy.
vi.mock("./media.ts", async (load) => ({
  ...(await load<typeof import("./media.ts")>()),
  coverPictures: async (_job: unknown, _screen: string, points: number[]) =>
    points.map((ms) => ({
      ms,
      before: (Math.floor((ms * 30) / 1000) * 1000) / 30,
      after: (Math.ceil((ms * 30) / 1000) * 1000) / 30,
    })),
}));
vi.mock("./render.ts", () => ({ renderStudio: render }));
vi.mock("./output.ts", () => ({ studioOutputCapabilities: () => undefined }));
vi.mock("./analysis.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./analysis.ts")>()),
  transcribeTake: vi.fn(),
}));
vi.mock("./pointer.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./pointer.ts")>();
  return { ...actual, readPointer: vi.fn(actual.readPointer) };
});

const human: ComputerActor = { kind: "local-operator", actorId: "operator" };
const agent = {
  kind: "agent",
  actorId: "editor",
  agentPrincipal: { workspaceId: "w", agentId: "editor", readOnly: true },
} as ComputerActor;
const take = {
  id: "take",
  screen: "demo.mp4",
  mic: "mic.wav",
  screenStartedAtMs: 1,
  events: "pointer.jsonl",
  cursorEmbedded: false,
  hasAudio: true,
  durationMs: 6000,
  width: 1280,
  height: 720,
  markers: [],
};
const down = (ms: number, x = 0.2, y = 0.1) => ({ kind: "down" as const, ms, x, y });
const taps = [down(500), down(2400, 0.75, 0.65), down(2650, 0.76, 0.65), down(4800, 0.3, 0.8)];
const speech = (...lines: string[]): StudioSpeech[] =>
  lines.map((text, i) => ({ take: take.id, text, startMs: i * 2000, endMs: i * 2000 + 1500 }));
const block = "剪辑标记，刚才是隐私";
const zoom = "剪辑标记，放大这里";
let root: string, host: HostInstance, service: StudioService, store: StudioStore, p: StudioProject;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "studio-analysis-"));
  const dataDir = join(root, "host");
  store = new StudioStore(dataDir, "w", root);
  host = {
    config: { dataDir },
    computerIpc: { helloInfo: () => null },
    repo: { agent: () => ({ id: "editor", workspaceId: "w", executor: "codex", permissionMode: "ask" }) },
  } as unknown as HostInstance;
  service = new StudioService(host);
  await writeFile(join(root, take.screen), "screen");
  await writeFile(join(root, take.mic), "microphone");
  await writeFile(join(root, take.events), taps.map((e) => JSON.stringify(e)).join("\n"));
  p = await store.save(
    {
      id: `vs-${randomUUID()}`,
      workspaceId: "w",
      title: "Demo",
      version: 0,
      status: "ready",
      updatedAt: 0,
      takes: [take],
      spokenMarkers: true,
      markers: [],
      warnings: [],
      speech: [],
      timeline: { aspect: "source", fps: 30, clips: roughCut([take], []) },
    },
    true,
  );
  vi.mocked(transcribeTake).mockResolvedValue([]);
  send.mockResolvedValue({ status: "accepted" });
});
afterEach(async () => {
  await service.shutdown();
  vi.resetAllMocks();
  await rm(root, { recursive: true, force: true });
});
const request = (input: StudioRequest, actor = human, v2 = true) =>
  service.request("w", root, input, actor, true, true, v2);
async function analyze(v2 = true) {
  await request({ action: "analyze", id: p.id, agentId: "editor" }, human, v2);
  await Promise.all(Array.from(studioRuntime(host).jobs.values(), (job) => job.done));
  return store.get(p.id);
}

it.each([true, false])("only applies F2 once on an opted-in stop (autoEdit %s)", async (autoEdit) => {
  await store.save({ ...p, status: "paused", spokenMarkers: false });
  await request({ action: "stop", id: p.id, autoEdit, agentId: "editor" });
  await Promise.all(Array.from(studioRuntime(host).jobs.values(), (job) => job.done));
  const result = await store.get(p.id);
  expect(result.timeline.clips).toEqual(p.timeline.clips);
  expect(send).toHaveBeenCalledTimes(autoEdit ? 1 : 0);
  expect(result.version).toBe(p.version + (autoEdit ? 2 : 1));
  const preview = await request({ action: "suggest", id: p.id, version: result.version });
  if (autoEdit) {
    expect(result.timeline.effects).toHaveLength(3);
    expect(preview.suggestions?.effects).toHaveLength(0);
    expect((await store.get(p.id, p.version + 1)).timeline).toEqual(p.timeline);
  } else {
    expect(result.timeline).toEqual(p.timeline);
    expect(preview.suggestions?.effects).toHaveLength(3);
    expect(transcribeTake).not.toHaveBeenCalled();
  }
});

it("keeps opted-in microphone input pending after a manual stop until a local scan succeeds", async () => {
  await store.save({ ...p, status: "paused" });
  await request({ action: "stop", id: p.id, autoEdit: false });
  const stopped = await store.get(p.id);
  expect(stopped.timeline).toEqual(p.timeline);
  expect(transcribeTake).not.toHaveBeenCalled();
  await expect(request({ action: "suggest", id: p.id, version: stopped.version })).rejects.toMatchObject({
    code: "studio_marker_review",
  });
  expect(readPointer).not.toHaveBeenCalled();
  expect((await analyze()).warnings).toEqual([]);
});

const missing = ["studio_mic_interrupted", "studio_audio_missing", "studio_marker_review"];
const markerReview = (version: number): StudioRequest => ({
  action: "reviewMarkers",
  id: p.id,
  version,
  acknowledgeMissingAudio: true,
});

it("keeps a recovered dub and its timeline intact while reviewing the remaining microphones locally", async () => {
  const lost = { ...take, id: "lost", mic: undefined, hasAudio: false };
  const timeline: StudioTimeline = {
    ...p.timeline,
    clips: roughCut([lost], []),
    mix: {
      mode: "legacy",
      voiceovers: [
        {
          path: ".ramulus-studio/library/sa-00000000-0000-0000-0000-000000000000/dub.wav",
          startMs: 0,
          inMs: 0,
          outMs: 500,
        },
      ],
    },
  };
  const stored = await store.save({ ...p, takes: [lost, take], timeline, warnings: missing });
  const input = markerReview(stored.version);
  await expect(request({ action: "render", id: p.id, version: stored.version, timeline })).rejects.toMatchObject({
    code: "studio_marker_review",
  });
  await expect(request({ action: "analyze", id: p.id, version: stored.version })).rejects.toMatchObject({
    code: "studio_track_missing",
  });
  await expect(request({ action: "reviewMarkers", id: p.id, version: stored.version })).rejects.toMatchObject({
    code: "studio_track_missing",
  });
  await expect(
    request(input, { ...agent, agentPrincipal: { ...agent.agentPrincipal!, readOnly: false } }),
  ).rejects.toMatchObject({ code: "studio_forbidden" });
  await expect(request(markerReview(stored.version + 1))).rejects.toMatchObject({ code: "studio_version_conflict" });
  expect(transcribeTake).not.toHaveBeenCalled();
  vi.mocked(transcribeTake).mockResolvedValue(speech(zoom));
  const running = await request(input);
  expect(running.capabilities.markerReview).toBe(true);
  expect(running.projects[0]?.status).toBe("processing");
  await Promise.all([...studioRuntime(host).jobs.values()].map((job) => job.done));
  const result = await store.get(p.id);
  expect(result).toMatchObject({
    status: "review",
    warnings: missing.slice(0, 2),
    speech: [],
    version: stored.version + 1,
  });
  expect(result.timeline).toEqual(timeline);
  expect(transcribeTake).toHaveBeenCalledTimes(1);
  expect(vi.mocked(transcribeTake).mock.calls[0]?.[0].id).toBe(take.id);
  expect(readPointer).not.toHaveBeenCalled();
  expect(render).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  await expect(request(input)).rejects.toMatchObject({ code: "studio_version_conflict" });
  expect((await request({ action: "get", id: p.id }, agent)).projects[0]?.timeline).toEqual(timeline);
});

it("requires operator review of a lost tail and keeps an aborted scan private", async () => {
  const stored = await store.save({
    ...p,
    warnings: ["studio_mic_interrupted", "audio_duration_mismatch", "studio_marker_review"],
  });
  const requestReview = markerReview(stored.version);
  await expect(
    request({ action: "analyze", id: p.id, version: stored.version, agentId: "editor" }),
  ).rejects.toMatchObject({ code: "studio_track_missing" });
  await expect(request({ action: "reviewMarkers", id: p.id, version: stored.version })).rejects.toMatchObject({
    code: "studio_track_missing",
  });
  await expect(request(requestReview, human, false)).rejects.toMatchObject({ code: "studio_upgrade_required" });
  vi.mocked(transcribeTake).mockImplementationOnce(async (_t, _v, signal) => {
    signal.throwIfAborted();
    return new Promise((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    );
  });
  await request(requestReview);
  await vi.waitFor(() => expect(transcribeTake).toHaveBeenCalledOnce());
  await expect(request({ action: "get", id: p.id }, agent)).rejects.toMatchObject({ code: "studio_busy" });
  const cancelled = (await request({ action: "cancel", id: p.id, version: stored.version })).projects[0]!;
  expect(cancelled.status).toBe("cancelled");
  expect(cancelled.warnings).toEqual(stored.warnings);
  await expect(
    request({ action: "render", id: p.id, version: cancelled.version, timeline: stored.timeline }),
  ).rejects.toMatchObject({ code: "studio_marker_review" });
  expect(readPointer).not.toHaveBeenCalled();
  expect(render).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("scans retained microphone files even without a verified screen clock", async () => {
  const stored = await store.save({ ...p, warnings: missing, takes: [{ ...take, screenStartedAtMs: undefined }] });
  vi.mocked(transcribeTake).mockResolvedValueOnce(speech(block));
  await request(markerReview(stored.version));
  await Promise.all([...studioRuntime(host).jobs.values()].map((job) => job.done));
  expect((await store.get(p.id)).warnings).toContain("studio_marker_private");
  expect(transcribeTake).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});

it("never treats an unreadable retained track as an absent microphone", async () => {
  const stored = await store.save({ ...p, warnings: missing });
  await rm(join(root, take.mic));
  await request(markerReview(stored.version));
  await Promise.all([...studioRuntime(host).jobs.values()].map((job) => job.done));
  const result = await store.get(p.id);
  expect(result.warnings).toContain("studio_transcription_unavailable");
  await expect(request({ action: "get", id: p.id }, agent)).rejects.toMatchObject({
    code: "studio_transcription_unavailable",
  });
  expect(transcribeTake).not.toHaveBeenCalled();
  expect(render).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it("blocks marker review on transcription failure and quarantines private cues even outside the edit", async () => {
  const stored = await store.save({
    ...p,
    warnings: missing,
    takes: [{ ...take, id: "other", mic: undefined }, take],
    timeline: { ...p.timeline, clips: p.timeline.clips.map((c) => ({ ...c, take: "other" })) },
  });
  vi.mocked(transcribeTake).mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce(speech(block));
  for (const warning of ["studio_transcription_unavailable", "studio_marker_private"]) {
    const prior = await store.get(p.id);
    await request(markerReview(prior.version));
    await Promise.all([...studioRuntime(host).jobs.values()].map((job) => job.done));
    const result = await store.get(p.id);
    expect(result.warnings).toContain(warning);
    expect(result.speech).toEqual([]);
    expect(result.timeline).toEqual(stored.timeline);
    await expect(
      request({ action: "render", id: p.id, version: result.version, timeline: result.timeline }),
    ).rejects.toMatchObject({ code: warning });
    expect((await request({ action: "list" }, agent)).projects).toEqual([]);
  }
  await expect(request(markerReview((await store.get(p.id)).version))).rejects.toMatchObject({
    code: "studio_marker_private",
  });
  expect(readPointer).not.toHaveBeenCalled();
  expect(render).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
});

it.each([true, false])(
  "quarantines native private speech before any cut, click access or dispatch (V2 %s)",
  async (v2) => {
    vi.mocked(transcribeTake).mockResolvedValue(speech("private example", zoom, block));
    const result = await analyze(v2);
    expect(result).toMatchObject({
      status: "review",
      warnings: ["studio_marker_private"],
      speech: [],
      version: p.version + 1,
    });
    expect(result.timeline).toEqual(p.timeline);
    expect((await store.get(p.id, p.version)).timeline).toEqual(p.timeline);
    expect(readPointer).not.toHaveBeenCalled();
    expect(render).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
    expect((await request({ action: "list" }, agent)).projects).toEqual([]);
    await expect(request({ action: "get", id: p.id, version: p.version }, agent)).rejects.toMatchObject({
      code: "studio_marker_private",
    });
    await expect(request({ action: "analyze", id: p.id })).rejects.toMatchObject({ code: "studio_marker_private" });
    for (const action of ["suggest", "render"] as const)
      await expect(request({ action, id: p.id, version: result.version, timeline: p.timeline })).rejects.toMatchObject({
        code: "studio_marker_private",
      });
  },
);

it("fails closed on incomplete transcription, then retries from the original edit", async () => {
  vi.mocked(transcribeTake).mockRejectedValueOnce(new Error("unavailable"));
  const result = await analyze();
  expect(result).toMatchObject({ status: "review", warnings: ["studio_transcription_unavailable"], speech: [] });
  expect(result.timeline).toEqual(p.timeline);
  expect(readPointer).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  await expect(request({ action: "suggest", id: p.id, version: result.version })).rejects.toMatchObject({
    code: "studio_transcription_unavailable",
  });
  const retried = await analyze();
  expect(retried.warnings).toEqual([]);
  expect(retried.timeline.effects).toHaveLength(3);
  expect(send).toHaveBeenCalledTimes(1);
});

it("projects a verified spoken zoom onto the V2 marker, locks it and keeps it stable on reanalysis", async () => {
  vi.mocked(transcribeTake).mockResolvedValue(speech("first", zoom, "third"));
  vi.mocked(readPointer)
    .mockResolvedValueOnce([down(2400)])
    .mockResolvedValueOnce([down(2400)]);
  const result = await analyze();
  const marker = result.timeline.clips.find((c) => c.startMs === 2000);
  expect(result.warnings).toEqual([]);
  expect(marker).toMatchObject({ locked: true, muted: true, reason: "studio_spoken_marker" });
  expect(marker).not.toHaveProperty("zoom");
  expect((await store.get(result.id)).autoZoom).toMatchObject({ applied: 0, skipped: { locked: 1 } });
  expect(result.timeline.effects).toEqual([
    expect.objectContaining({
      origin: "analysis",
      kind: "zoom",
      scale: 1.45,
      x: 0.2,
      y: 0.1,
      parts: [{ clipId: marker?.id, fromMs: 2000, toMs: 3500 }],
    }),
  ]);
  expect(StudioTimeline.parse(result.timeline)).toEqual(result.timeline);
  expect((await analyze()).timeline).toEqual(result.timeline);
});

it("retains an edited V2 cover through sentence cuts, then applies keep locks before evaluating clicks", async () => {
  const timeline: StudioTimeline = {
    ...p.timeline,
    schemaVersion: 2,
    effects: [
      {
        id: "privacy",
        origin: "manual",
        kind: "cover",
        extent: "range",
        x: 0.6,
        y: 0.5,
        width: 0.3,
        height: 0.4,
        parts: studioEffectRange(p.timeline, 1700, 3800),
      },
    ],
  };
  await store.save({ ...p, timeline });
  vi.mocked(transcribeTake).mockResolvedValue(speech("first", "剪辑标记，保留这一段", "third"));
  const result = await analyze();
  expect(result.warnings).toEqual([]);
  expect(result.timeline.clips[0]).toMatchObject({ caption: "first", locked: true });
  expect(result.timeline.clips.find((c) => c.startMs === 2000)).toMatchObject({ muted: true, locked: true });
  expect(studioProtectionReduced(timeline, result.timeline)).toBe(false);
  expect(result.timeline.effects?.filter((e) => e.kind === "zoom")).toMatchObject([{ x: 0.3, y: 0.8 }]);
  expect(result.timeline.effects?.find((e) => e.id === "privacy")?.parts).toHaveLength(3);
});

it("does not copy protected, ambiguous or missing focus onto the spoken marker", async () => {
  const lines = speech("first", zoom, "third");
  const clips = roughCut([take], lines);
  const timeline: StudioTimeline = {
    ...p.timeline,
    clips,
    schemaVersion: 2,
    effects: [
      {
        id: "privacy",
        origin: "manual",
        kind: "cover",
        extent: "range",
        x: 0.6,
        y: 0.5,
        width: 0.3,
        height: 0.4,
        parts: studioEffectRange({ ...p.timeline, clips }, 2000, 3500),
      },
    ],
  };
  await store.save({ ...p, timeline, speech: lines });
  vi.mocked(readPointer).mockResolvedValueOnce(taps.slice(1, 3));
  const result = await analyze();
  expect(result.timeline).toEqual(timeline);
  expect(result.warnings).toEqual(["studio_marker_review"]);
  const rerun = await analyze();
  expect(rerun.timeline.clips).toEqual(clips);
  expect(rerun.warnings).toEqual(["studio_marker_review"]);
});

it("discards a late analysis even on the privacy branch", async () => {
  vi.mocked(transcribeTake).mockImplementation(async () => {
    await store.save({ ...p, title: "newer", timeline: { ...p.timeline, padding: 0.15 } }, true);
    return speech(block);
  });
  const result = await analyze();
  expect(result).toMatchObject({
    title: "newer",
    version: p.version + 1,
    status: "ready",
    timeline: { padding: 0.15 },
    warnings: [],
  });
  expect(send).not.toHaveBeenCalled();
});

it("does not expose preview coordinates, dispatch or save after edits during pointer reads", async () => {
  const edit = async () => {
    const current = await store.get(p.id);
    await store.save(
      { ...current, title: "newer", status: "ready", progress: undefined, timeline: { ...p.timeline, padding: 0.15 } },
      true,
    );
    return taps;
  };
  await store.save({ ...p, spokenMarkers: false });
  vi.mocked(readPointer).mockImplementationOnce(edit);
  await expect(request({ action: "suggest", id: p.id, version: p.version })).rejects.toMatchObject({
    code: "studio_version_conflict",
  });
  vi.mocked(readPointer).mockImplementationOnce(edit);
  const result = await analyze();
  expect(result).toMatchObject({
    title: "newer",
    version: p.version + 2,
    status: "ready",
    timeline: { padding: 0.15 },
  });
  expect(result.timeline.effects).toBeUndefined();
  expect(send).not.toHaveBeenCalled();
});

it("does not publish a partially prepared edit when cancelled during a pointer read", async () => {
  vi.mocked(transcribeTake).mockResolvedValue(speech("first", zoom));
  vi.mocked(readPointer).mockImplementationOnce(async () => {
    for (const job of studioRuntime(host).jobs.values()) job.controller.abort();
    return taps;
  });
  const cancelled = await analyze();
  expect(cancelled).toMatchObject({ status: "cancelled", version: p.version, speech: [] });
  expect(cancelled.timeline).toEqual(p.timeline);
  expect(send).not.toHaveBeenCalled();
});

it("keeps the exact pre-analysis legacy project when the first automatic zoom needs V2", async () => {
  const dir = join(store.directory, p.id);
  const original = {
    ...p,
    spokenMarkers: false,
    lastOperation: { id: "original-save", request: "f".repeat(64) },
  };
  const bytes = `${JSON.stringify(original, null, 2)}\n`;
  await writeFile(join(dir, "current.json"), bytes);
  const result = await analyze();
  expect(result.timeline.schemaVersion).toBe(2);
  expect(result.timeline.effects).toHaveLength(3);
  expect(await readFile(join(dir, "legacy-v1.json"), "utf8")).toBe(bytes);
});

it.each(["processing", "codex"])(
  "does not replace a concurrent protected revision during %s recovery",
  async (state) => {
    const before = await store.save({
      ...p,
      spokenMarkers: false,
      agentId: "editor",
      status: state === "processing" ? "processing" : "review",
      progress: state === "processing" ? "render" : "codex",
    });
    if (state === "codex") {
      await writeFile(join(store.directory, p.id, "current.json"), JSON.stringify({ ...before, updatedAt: 1 }));
      vi.spyOn(host.repo, "agent").mockReturnValue(null);
    }
    const read = StudioStore.prototype.get;
    let acquired!: () => void;
    let release!: () => void;
    const paused = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    const proceed = new Promise<void>((resolve) => {
      release = resolve;
    });
    const snapshot = vi.spyOn(StudioStore.prototype, "get").mockImplementationOnce(async function (
      this: StudioStore,
      id,
      version,
    ) {
      const stale = await read.call(this, id, version);
      acquired();
      await proceed;
      return stale;
    });
    const reader = request({ action: "get", id: p.id });
    await paused;
    const timeline = {
      ...p.timeline,
      clips: p.timeline.clips.map((c) => ({
        ...c,
        masks: [{ kind: "cover" as const, x: 0, y: 0, width: 0.3, height: 0.2 }],
      })),
    };
    try {
      await request({ action: "save", id: p.id, timeline, version: p.version, operationId: "protect-clip" });
    } finally {
      release();
      snapshot.mockRestore();
    }
    const latest = (await reader).projects[0]!;
    expect(latest.version).toBe(p.version + 1);
    expect(latest.timeline).toEqual(timeline);
    expect(await store.get(p.id)).toEqual(latest);
    expect(await store.get(p.id, latest.version)).toEqual(latest);
  },
);

it("leaves the last committed revision recoverable when a stale job needs recovery", async () => {
  const stalled = await store.save({ ...p, status: "processing", progress: "render" });
  const recovered = (await request({ action: "get", id: p.id })).projects[0]!;
  expect(recovered).toMatchObject({ version: stalled.version, status: "failed", error: "studio_interrupted" });
  expect(await store.get(p.id, p.version)).toEqual(p);
});
