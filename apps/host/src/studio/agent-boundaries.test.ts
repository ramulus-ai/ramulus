import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostClient } from "@ramulus/client/host-client";
import { type StudioProject, StudioRequest, StudioResult, studioTimelineV2 } from "@ramulus/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ComputerActor } from "../computer/coordinator.ts";
import type { HostInstance } from "../host.ts";
import { studioChanges } from "./agent-edits.ts";
import * as analysis from "./analysis.ts";
import { studioRuntime } from "./runtime.ts";
import { StudioService, studioResponse } from "./service.ts";
import { StudioStore } from "./store.ts";

const send = vi.hoisted(() => vi.fn());
vi.mock("../application/commands.ts", () => ({ executeCommand: send }));
vi.mock("./output.ts", () => ({
  studioOutputCapabilities: async () => ({
    formats: ["mp4"],
    resolutions: ["1080p"],
    qualities: ["balanced"],
    gifSizes: [],
    maxPixelsPerSecond: 248832000,
  }),
}));
// Keep the job open until explicitly cancelled. No device or external model is used.
vi.mock("./render.ts", () => ({
  renderStudio: ({ signal }: { signal: AbortSignal }) =>
    new Promise((_, reject) => {
      signal.throwIfAborted();
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }),
}));
const human: ComputerActor = { kind: "local-operator", actorId: "operator" };
function agent(agentId: string, readOnly = false): ComputerActor {
  return {
    kind: "agent",
    actorId: `agent:${agentId}`,
    agentPrincipal: { agentId, workspaceId: "w", readOnly },
  } as ComputerActor;
}
const eligible = { id: "editor", workspaceId: "w", executor: "codex", permissionMode: "ask" };
const lookup = vi.fn(() => eligible);
const latestTurn = vi.fn();
const runRecordForTurn = vi.fn();
const receipt = vi.fn();
const item = vi.fn();
let host: HostInstance;
let root: string, service: StudioService, store: StudioStore, project: StudioProject;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "studio-agent-"));
  const dataDir = join(root, "host");
  store = new StudioStore(dataDir, "w", root);
  send.mockReset().mockResolvedValue({ status: "accepted" });
  lookup.mockReset().mockReturnValue(eligible);
  latestTurn.mockReset();
  runRecordForTurn.mockReset();
  receipt.mockReset();
  item.mockReset();
  host = {
    config: { dataDir },
    computerIpc: { helloInfo: () => null },
    repo: { agent: lookup, latestTurn, receipt, item },
    scheduler: { runRecordForTurn },
  } as unknown as HostInstance;
  service = new StudioService(host);
  await writeFile(join(root, "demo.mp4"), "test");
  project = await store.save(
    {
      id: `vs-${randomUUID()}`,
      workspaceId: "w",
      title: "Demo",
      version: 0,
      status: "ready",
      updatedAt: 0,
      markers: [],
      warnings: [],
      speech: [],
      takes: [
        { id: "take", width: 40, height: 40, durationMs: 1000, markers: [], hasAudio: false, screen: "demo.mp4" },
      ],
      timeline: { fps: 30, aspect: "source", clips: [{ id: "one", take: "take", startMs: 0, endMs: 1000, rate: 1 }] },
    },
    true,
  );
});
afterEach(async () => {
  await service.shutdown();
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});
function request(input: StudioRequest, actor = human) {
  return service.request("w", root, input, actor);
}
// Wait for the version check and dispatch to finish. Polling only the
// saved revision can race the write or cancel the job before it sends.
async function waitForAnalysis() {
  await Promise.all(Array.from(studioRuntime(host).jobs.values(), (job) => job.done));
}
it.each(["recording", "processing"] as const)(
  "keeps agent list and get free of recovery side effects for %s",
  async (status) => {
    const saved = await store.save({ ...project, status });
    for (const a of [agent("viewer", true), agent("editor")]) {
      for (const action of [{ action: "get", id: project.id }, { action: "list" }] as const) {
        const result = await request(action, a);
        expect(result.projects).toEqual([saved]);
        expect(result.capabilities.recording).toBe(false);
        expect(await store.get(project.id)).toEqual(saved);
      }
    }
    expect(send).not.toHaveBeenCalled();
  },
);
it("ties cancellation to the job owner instead of a historical collaborator", async () => {
  const { id, timeline } = project;
  await store.save({ ...project, agentId: "prior" });
  const cancel = { action: "cancel", id } as const;
  for (const initiator of [agent("runner"), human]) {
    const { version } = await store.get(id);
    await request({ action: "render", id, version, timeline }, initiator);
    await expect(request(cancel, agent("prior"))).rejects.toMatchObject({ status: 403 });
    if (initiator === human) await expect(request(cancel, agent("runner"))).rejects.toMatchObject({ status: 403 });
    expect((await request(cancel, initiator)).projects[0]?.status).toBe("cancelled");
  }
  expect(send).not.toHaveBeenCalled();
});
it.each([
  { nativeSubagent: { ownerAgentId: "owner" } },
  { permissionMode: "read-only" },
  { scopeFence: { kind: "spec" } },
  { builtinSkills: { enabled: false, disabled: [] } },
  { builtinSkills: { enabled: true, disabled: ["ramulus-video-studio"] } },
])("does not hand off to an ineligible conversation %#", async (patch) => {
  lookup.mockReturnValue({ ...eligible, ...patch });
  await expect(request({ action: "analyze", id: project.id, agentId: "editor" })).rejects.toMatchObject({
    code: "studio_agent_unavailable",
  });
  expect(send).not.toHaveBeenCalled();
  expect(await store.get(project.id)).toEqual(project);
});
it("pins handoff to the analyzed version, with no delegation from another agent", async () => {
  const input = { action: "analyze", id: project.id, agentId: "editor" } as const;
  await expect(request(input, agent("caller"))).rejects.toMatchObject({ status: 403 });
  expect(send).not.toHaveBeenCalled();
  await request(input);
  await waitForAnalysis();
  expect((await store.get(project.id)).status).toBe("review");
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0]?.[1].text).toContain(`'{"action":"get","id":"${project.id}"}' --full --json`);
  expect(send.mock.calls[0]?.[1]).toMatchObject({
    type: "agent.send",
    agentId: "editor",
    mode: "queue",
    commandId: `studio-${project.id}-2`,
    text: expect.stringContaining(`project ID ${project.id} and version 2`),
  });
  expect(send.mock.calls[0]?.[1].text).toContain("stop and report the stale request");
  for (const term of ["capabilities.timelineV2", "operationId", "data.edit.changes", "reviewId", "Do not list"])
    expect(send.mock.calls[0]?.[1].text).toContain(term);
});
it("does not restore stale dispatch state over a newer revision", async () => {
  send.mockImplementationOnce(async () => {
    const now = await store.get(project.id);
    await store.save({ ...now, status: "ready", title: "Newer edit", progress: undefined }, true);
    return { status: "accepted" };
  });
  await request({ action: "analyze", id: project.id, agentId: "editor" });
  await waitForAnalysis();
  expect(await store.get(project.id)).toMatchObject({ version: 3, title: "Newer edit", status: "ready" });
});
it("does not dispatch if the analyzed revision was superseded before enqueueing the turn", async () => {
  const save = StudioStore.prototype.save;
  vi.spyOn(StudioStore.prototype, "save").mockImplementation(async function (this: StudioStore, p, bump) {
    const result = await save.call(this, p, bump);
    if (result.progress === "codex" && result.status === "processing") {
      await save.call(this, { ...result, title: "Newer edit", status: "ready", progress: undefined }, true);
    }
    return result;
  });
  await request({ action: "analyze", id: project.id, agentId: "editor" });
  await waitForAnalysis();
  expect(send).not.toHaveBeenCalled();
  expect(await store.get(project.id)).toMatchObject({ version: 3, title: "Newer edit", status: "ready" });
});
it("keeps jobs distinct for matching inbox ids across workspaces", async () => {
  const other = new StudioStore(join(root, "host"), "other", root);
  const { id, version, timeline } = await other.save({ ...project, workspaceId: "other" });
  const render = { action: "render", id, version, timeline } as const;
  await request(render);
  await service.request("other", root, render, human);
  await request({ action: "cancel", id });
  expect((await other.get(id)).status).toBe("processing");
  await service.request("other", root, { action: "cancel", id }, human);
  expect((await other.get(id)).status).toBe("cancelled");
});

it("offers scoped application audio while protected display audio fails before opening a session", async () => {
  const openSession = vi.fn();
  const humanStudio = new StudioService({
    config: { dataDir: join(root, "host") },
    computerIpc: {
      helloInfo: () => ({
        capabilities: { studioRecording: true, studioApplicationAudio: true, targetedRecording: true },
      }),
    },
    computer: { canRecordStudioSystemAudio: () => false, canRecordStudioAppAudio: () => true, openSession },
  } as unknown as HostInstance);
  const result = await humanStudio.request("w", root, { action: "list" }, human);
  expect(result.capabilities).toMatchObject({
    systemAudio: false,
    applicationAudio: true,
    microphone: true,
    camera: true,
  });
  await expect(
    humanStudio.request(
      "w",
      root,
      {
        action: "start",
        capture: { targetId: "display:12", fps: 30, systemAudio: true, microphone: false, camera: false },
      },
      human,
    ),
  ).rejects.toMatchObject({ code: "studio_system_audio_protected" });
  expect(openSession).not.toHaveBeenCalled();
});
it("forwards camera, notes and control exclusions on display capture and only application audio on window capture", async () => {
  const record = vi.fn(async () => {
    throw Error("test driver stopped");
  });
  const humanStudio = new StudioService({
    config: { dataDir: join(root, "host") },
    computerIpc: {
      helloInfo: () => ({
        capabilities: { studioRecording: true, studioApplicationAudio: true, targetedRecording: true },
      }),
    },
    computer: {
      canRecordStudioSystemAudio: () => false,
      canRecordStudioAppAudio: () => true,
      record,
      closeSession: vi.fn(),
      openSession: vi
        .fn()
        .mockResolvedValueOnce({ id: "cs-duplicate", target: { kind: "display" } })
        .mockResolvedValueOnce({ id: "cs-fake", target: { kind: "display" } })
        .mockResolvedValueOnce({ id: "cs-fake2", target: { kind: "window" } }),
    },
  } as unknown as HostInstance);
  const common = { fps: 30 as const, systemAudio: false, microphone: true };
  await expect(
    humanStudio.request(
      "w",
      root,
      {
        action: "start",
        capture: { ...common, targetId: "display:12", camera: true, cameraWindowId: 42, controlsWindowId: 42 },
      },
      human,
    ),
  ).rejects.toMatchObject({ code: "studio_invalid_target" });
  expect(record).not.toHaveBeenCalled();
  await expect(
    humanStudio.request(
      "w",
      root,
      {
        action: "start",
        capture: {
          ...common,
          targetId: "display:12",
          camera: true,
          cameraWindowId: 42,
          notesWindowId: 43,
          controlsWindowId: 44,
        },
      },
      human,
    ),
  ).rejects.toThrow("test driver stopped");
  expect(record).toHaveBeenCalledWith(
    "cs-fake",
    expect.objectContaining({
      studio: expect.objectContaining({ excluded_window_ids: [42, 43, 44], system_audio: false, microphone: true }),
    }),
    human,
  );
  await expect(
    humanStudio.request(
      "w",
      root,
      { action: "start", capture: { ...common, targetId: "window:12", camera: false, applicationAudio: true } },
      human,
    ),
  ).rejects.toThrow("test driver stopped");
  expect(record).toHaveBeenCalledWith(
    "cs-fake2",
    expect.objectContaining({ studio: expect.objectContaining({ system_audio: false, application_audio: true }) }),
    human,
  );
});

it.each([30, 60, 120] as const)("persists the selected %i fps through recording and resume", async (fps) => {
  const record = vi.fn();
  const studio = new StudioService({
    config: { dataDir: join(root, "host") },
    computerIpc: { helloInfo: () => ({ capabilities: { targetedRecording: true } }) },
    computer: {
      openSession: async () => ({ id: "cs-demo", target: { kind: "window" } }),
      record,
      closeSession: vi.fn(),
    },
  } as unknown as HostInstance);
  const capture = { fps, targetId: "window:12", camera: false, systemAudio: false, microphone: false };
  const result = await studio.request("w", root, { action: "start", capture }, human);
  expect(record).toHaveBeenCalledWith("cs-demo", expect.objectContaining({ fps }), human);
  expect(result.projects[0]?.timeline.fps).toBe(fps);
  await store.save({ ...project, status: "paused", timeline: { ...project.timeline, fps: 60 } });
  const resumed = await studio.request("w", root, { action: "resume", id: project.id, capture }, human);
  expect(resumed.projects[0]?.timeline.fps).toBe(Math.max(60, fps));
  await store.save({ ...project, status: "paused", timeline: { ...project.timeline, fps: 120 } });
  const kept = await studio.request("w", root, { action: "resume", id: project.id, capture }, human);
  expect(kept.projects[0]?.timeline.fps).toBe(120);
  await studio.shutdown();
});

it("lets older clients read 120 fps projects without letting a 60 fps projection overwrite them", async () => {
  const saved = await store.save({ ...project, timeline: { ...project.timeline, fps: 120 } }, true);
  const current = await request({ action: "get", id: saved.id });
  const aware = await studioResponse(current, true, true, true);
  expect(aware.capabilities.fps120).toBe(true);
  expect(aware.projects[0]?.timeline.fps).toBe(120);
  const legacy = await studioResponse(current, true, true, false);
  expect(legacy.capabilities.fps120).toBeUndefined();
  const reduced = legacy.projects[0]!.timeline;
  expect(reduced.fps).toBe(60);
  const edit = { action: "save" as const, id: saved.id, version: saved.version, timeline: reduced };
  await expect(service.request("w", root, edit, human, true, false)).rejects.toMatchObject({
    code: "studio_version_conflict",
  });
  expect((await store.get(saved.id)).timeline.fps).toBe(120);
  expect((await request(edit)).projects[0]?.timeline.fps).toBe(60);
});

it("applies person cutout to opted-in camera takes only", () => {
  const take = { ...project.takes[0]!, camera: "camera.webm" };
  const clips = analysis.roughCut(
    [take, { ...take, id: "second", cameraCutout: true }, { ...project.takes[0]!, id: "third", cameraCutout: true }],
    [],
  );
  expect(clips.map((clip) => clip.camera?.layout)).toEqual(["overlay", "cutout", undefined]);
});

it("negotiates timed tracks without allowing legacy reads, blind writes or unreviewed removal", async () => {
  const { id, version } = project;
  const upgraded = {
    ...project.timeline,
    schemaVersion: 2 as const,
    effects: [
      {
        kind: "cover" as const,
        extent: "range" as const,
        origin: "manual" as const,
        id: "private",
        x: 0.2,
        y: 0.3,
        width: 0.2,
        height: 0.3,
        parts: [{ clipId: "one", fromMs: 100, toMs: 900 }],
      },
    ],
  };
  const initial = { action: "save", id, version, timeline: upgraded, operationId: "first-edit" } as const;
  const saved = await request(initial);
  const next = version + 1;
  expect(saved.projects[0]?.version).toBe(next);
  expect((await request(initial)).projects[0]?.version).toBe(next);
  expect((await request({ action: "get", id, version })).projects[0]?.timeline).toEqual(project.timeline);
  const replacement = { ...upgraded, effects: [] };
  await expect(request({ ...initial, timeline: replacement })).rejects.toMatchObject({
    code: "studio_version_conflict",
  });
  const old = (cmd: StudioRequest) => service.request("w", root, cmd, human, true, true, false);
  expect((await old({ action: "list" })).projects).toHaveLength(0);
  await expect(old({ action: "get", id })).rejects.toMatchObject({ code: "studio_upgrade_required" });
  await expect(old({ action: "save", id, version: next, timeline: project.timeline })).rejects.toMatchObject({
    code: "studio_upgrade_required",
  });
  const write = { action: "save", id, version: next, timeline: replacement } as const;
  await expect(request(write)).rejects.toMatchObject({ code: "studio_protection_review" });
  await expect(request(write, agent("editor"))).rejects.toMatchObject({ code: "studio_locked" });
  const { reviewId } = await request({ ...write, action: "reviewEdit" });
  expect(reviewId).toBeTruthy();
  await expect(request({ ...write, reviewId, timeline: { ...replacement, subtitles: true } })).rejects.toMatchObject({
    code: "studio_protection_review",
  });
  await expect(request({ ...write, reviewId }, agent("editor"))).rejects.toMatchObject({ status: 403 });
  expect((await request({ ...write, reviewId })).projects[0]?.version).toBe(next + 1);
  expect((await store.get(id, next)).timeline).toEqual(upgraded);
});

it("previews suggestions without committing them or allowing stale analysis", async () => {
  const { id, version } = project;
  await writeFile(join(root, "events.ndjson"), `${JSON.stringify({ kind: "down", ms: 350, x: 0.3, y: 0.45 })}\n`);
  await store.save({ ...project, takes: project.takes.map((t) => ({ ...t, events: "events.ndjson" })) });
  const preview = await request({ action: "suggest", id, version });
  expect(preview.suggestions?.effects).toMatchObject([{ kind: "zoom", origin: "analysis", x: 0.3, y: 0.45 }]);
  expect((await store.get(id)).version).toBe(version);
  await expect(request({ action: "suggest", id, version: 0 })).rejects.toMatchObject({
    code: "studio_version_conflict",
  });
});

it("rejects indirect changes to a locked lens from any editor", async () => {
  const timeline = {
    ...project.timeline,
    schemaVersion: 2 as const,
    effects: [
      {
        id: "hold",
        origin: "manual" as const,
        locked: true,
        kind: "zoom" as const,
        scale: 2,
        x: 0.5,
        y: 0.5,
        parts: [{ clipId: "one", fromMs: 0, toMs: 500 }],
      },
    ],
  };
  const p = await store.save({ ...project, timeline }, true);
  for (const actor of [human, agent("editor")]) {
    await expect(
      request(
        {
          action: "save",
          id: p.id,
          version: p.version,
          timeline: { ...timeline, clips: timeline.clips.map((c) => ({ ...c, rate: 2 })) },
        },
        actor,
      ),
    ).rejects.toMatchObject({ code: "studio_locked" });
  }
});

function timedTimeline(): StudioProject["timeline"] {
  const clip = project.timeline.clips[0]!;
  return {
    ...project.timeline,
    schemaVersion: 2,
    clips: [
      { ...clip, endMs: 400, locked: true },
      { ...clip, id: "two", startMs: 400, rate: 2 },
    ],
    mix: { mode: "custom", primaryDb: -3, systemDb: -6 },
    effects: [
      {
        id: "redaction",
        origin: "manual",
        kind: "cover",
        extent: "range",
        x: 0.1,
        y: 0.1,
        width: 0.2,
        height: 0.4,
        parts: [{ clipId: "two", fromMs: 500, toMs: 800 }],
      },
    ],
  };
}

async function delegate(queued: boolean, action: "save" | "render" = "save") {
  const p = await store.save({ ...project, timeline: timedTimeline() }, true);
  await request({
    action: "analyze",
    agentId: "editor",
    id: p.id,
    version: p.version,
    editScope: { action, areas: ["zoom", "captions"], clipIds: ["two"] },
    instructions: "Keep the demo local.",
  });
  await waitForAnalysis();
  expect((await store.get(p.id)).status).toBe("review");
  expect(send).toHaveBeenCalledTimes(1);
  const { commandId, text } = send.mock.calls[0]![1];
  latestTurn.mockImplementation((id: string) => (id === "editor" ? { id: "turn" } : null));
  runRecordForTurn.mockReturnValue({
    run: { agentId: "editor", commandId: queued ? "automatic" : commandId },
    work: {
      command: queued ? { type: "agent.followUp.continue", itemId: "queued" } : { type: "agent.send", commandId },
    },
  });
  receipt.mockReturnValue({
    status: "accepted",
    result: queued ? { followUpId: "queued" } : { agentId: "editor", turnId: "turn" },
  });
  item.mockReturnValue({ id: "queued", kind: "follow_up", agentId: "editor", admittedTurnId: "turn", text });
  const current = await store.get(p.id);
  expect(current.timeline).toEqual(p.timeline);
  expect(current.agentEdit).toMatchObject({
    version: p.version + 1,
    action,
    areas: ["zoom", "captions"],
    clipIds: ["two"],
  });
  return current;
}

it.each([false, true])("A22 restricts a real Studio edit to the admitted brief (queued=%s)", async (queued) => {
  const { id, version, timeline } = await delegate(queued);
  const actor = agent("editor");
  const outside = await store.save({ ...project, id: `vs-${randomUUID()}` }, true);
  const write = { action: "save", id, version, operationId: "cut-22", timeline } as const;
  for (const input of [
    { action: "get", id: outside.id },
    { action: "get", id, version: version - 1 },
    { action: "list" },
    { action: "scan" },
    { action: "analyze", id, version },
    { action: "import", screen: "demo.mp4" },
    { ...write, action: "render" },
    { ...write, action: "reviewEdit" },
    { ...write, reviewId: "forged" },
    { ...write, operationId: undefined },
    { ...write, timeline: { ...timeline, mix: { mode: "equal" } } },
    { ...write, timeline: { ...timeline, clips: timeline.clips.map((c) => ({ ...c, rate: 1 })) } },
    {
      ...write,
      timeline: { ...timeline, clips: timeline.clips.map((c) => (c.id === "one" ? { ...c, caption: "no" } : c)) },
    },
    { ...write, timeline: { ...timeline, effects: [] } },
  ] satisfies StudioRequest[]) {
    await expect(request(input, actor)).rejects.toMatchObject({ status: 403 });
  }
  await expect(request({ action: "get", id }, agent("other"))).rejects.toMatchObject({ status: 403 });
  await expect(request({ ...write, version: version - 1 }, actor)).rejects.toMatchObject({
    code: "studio_version_conflict",
  });
  await expect(service.request("w", root, write, actor, true, true, false)).rejects.toMatchObject({
    code: "studio_upgrade_required",
  });
  expect(await store.get(outside.id)).toEqual(outside);
  expect((await store.get(id)).version).toBe(version);
  const calls: StudioRequest[] = [];
  const client = createHostClient({
    baseUrl: "http://studio.test",
    agentToken: "editor-fixture",
    fetch: async (path, init) => {
      const url = new URL(String(path));
      expect(url.pathname).toBe("/api/workspaces/w/studio");
      expect(url.searchParams.get("timelineV2")).toBe("1");
      expect(new Headers(init?.headers).get("authorization")).toBe("Ramulus-Agent editor-fixture");
      const input = StudioRequest.parse(JSON.parse(String(init?.body)));
      calls.push(input);
      const result = await request(input, actor);
      if (input.action === "save") throw new TypeError("response lost after commit");
      return Response.json(await studioResponse(result, true, false, true, true));
    },
  });
  const initial = await client.studio("w", { action: "get", id });
  expect(initial.capabilities).toMatchObject({ editOperations: true, timelineV2: true, recording: false });
  const replacement = structuredClone(initial.projects[0]!.timeline);
  replacement.clips[1]!.caption = "Private caption text";
  replacement.effects!.push({
    id: "lens",
    origin: "manual",
    kind: "zoom",
    scale: 2,
    x: 0.4,
    y: 0.6,
    parts: [{ clipId: "two", fromMs: 600, toMs: 900 }],
  });
  const changed = { ...write, timeline: replacement };
  const recovered = await client.studio("w", changed);
  const operation = { action: "save" as const, version, operationId: "cut-22" };
  expect(calls.map((c) => c.action)).toEqual(["get", "save", "get"]);
  expect(calls[2]).toEqual({ action: "get", id, operation });
  expect(recovered.edit).toMatchObject({
    id,
    baseVersion: version,
    version: version + 1,
    operationId: "cut-22",
    changes: [
      {
        target: "clip",
        id: "two",
        fields: ["caption"],
        before: { startMs: 400, endMs: 700 },
        after: { startMs: 400, endMs: 700 },
      },
      { target: "zoom", id: "lens", after: { startMs: 500, endMs: 650 } },
    ],
  });
  expect(JSON.stringify(recovered.edit)).not.toContain("Private caption");
  expect(recovered.projects[0]?.timeline).toEqual(replacement);
  expect((await client.studio("w", { action: "get", id })).projects[0]?.timeline).toEqual(replacement);
  expect((await request(changed, actor)).edit).toEqual(recovered.edit);
  await expect(request({ ...write, timeline }, actor)).rejects.toMatchObject({ code: "studio_version_conflict" });
  await expect(request({ ...changed, version: version + 1 }, actor)).rejects.toMatchObject({
    code: "studio_version_conflict",
  });
  await expect(request({ action: "get", id, operation }, agent("other"))).rejects.toMatchObject({
    code: "studio_version_conflict",
  });
  expect((await store.get(id)).version).toBe(version + 1);
  expect((await store.get(id, version)).timeline).toEqual(timeline);
});

it("A16 prevents importing a private Studio source through a new workspace project", async () => {
  await expect(
    request({ action: "import", screen: "demo.mp4", mic: ".ramulus-studio/private/audio.wav" }, agent("editor")),
  ).rejects.toMatchObject({ code: "studio_forbidden" });
  expect(await store.list()).toHaveLength(1);
});

it("A22 refuses stale assignments, changed queue identities and revoked editors", async () => {
  const p = await delegate(true);
  const get = { action: "get", id: p.id } as const;
  receipt.mockReturnValueOnce({ status: "accepted", result: { followUpId: "wrong" } });
  await expect(request(get, agent("editor"))).rejects.toMatchObject({ status: 403 });
  lookup.mockReturnValueOnce({ ...eligible, permissionMode: "read-only" });
  await expect(request(get, agent("editor"))).rejects.toMatchObject({ code: "studio_agent_unavailable" });
  await request({ action: "save", id: p.id, version: p.version, timeline: p.timeline }, human);
  await expect(request(get, agent("editor"))).rejects.toMatchObject({ code: "studio_version_conflict" });
  expect((await store.get(p.id)).version).toBe(p.version + 1);
});

it("A22 checks upgrade consent when a legacy timeline adds new settings without a schema tag", () => {
  const legacy = project.timeline;
  for (const action of ["save", "render"] as const) {
    for (const setting of [{ mix: { mode: "equal" as const } }, { output: { gifSize: 480 as const } }]) {
      const next = { ...legacy, ...setting };
      expect(() => studioChanges(legacy, next, { action, areas: ["audio", "output"] })).toThrow();
      expect(studioChanges(legacy, next, { action, areas: ["audio", "output", "upgrade"] })).toHaveLength(1);
      expect(studioChanges(next, { ...next, normalize: false }, { action, areas: ["audio"] })).toHaveLength(1);
    }
  }
});

it("A22 resolves one queued render and cancels only its own matching operation", async () => {
  const { id, version, timeline } = await delegate(false, "render");
  const actor = agent("editor");
  const operation = { action: "render", version, operationId: "render-once" } as const;
  const input = { ...operation, id, timeline };
  const dir = vi.spyOn(StudioStore.prototype, "createDir");
  const queued = await request(input, actor);
  await vi.waitFor(() => expect(dir).toHaveBeenCalledTimes(1));
  const result = await request({ action: "get", id, operation }, actor);
  expect(result.edit).toEqual(queued.edit);
  expect(result.projects[0]?.status).toBe("processing");
  expect((await request(input, actor)).edit).toEqual(queued.edit);
  expect(dir).toHaveBeenCalledTimes(1);
  const cancel = { action: "cancel", id, version: version + 1, operationId: operation.operationId } as const;
  await expect(request({ ...cancel, operationId: "different" }, actor)).rejects.toMatchObject({
    code: "studio_version_conflict",
  });
  expect((await request(cancel, actor)).projects[0]?.status).toBe("cancelled");
});

it("A16 accepts one current edit and rejects stale suggestions, hidden changes and invalid effects before rendering", async () => {
  const { id, version, timeline } = await store.save({ ...project, timeline: timedTimeline() }, true);
  const edit = { action: "save", id, version, timeline, operationId: "first" } as const;
  const proposal = await request({ action: "suggest", id, version }, agent("viewer", true));
  const initial = await request(edit);
  expect(initial.projects[0]?.version).toBe(version + 1);
  const before = await store.get(id);
  const dirs = vi.spyOn(StudioStore.prototype, "createDir");
  for (const actor of [human, agent("editor")]) {
    await expect(request({ ...edit, operationId: "stale" }, actor)).rejects.toMatchObject({
      code: "studio_version_conflict",
    });
    await expect(
      request({ action: "suggest", id, version: proposal.suggestions!.version }, actor),
    ).rejects.toMatchObject({ code: "studio_version_conflict" });
    const write = { ...edit, action: "render", version: before.version, operationId: "bad" } as const;
    const locked = {
      ...timeline,
      clips: timeline.clips.map((c) => (c.locked ? { ...c, locked: false, caption: "replaced" } : c)),
    };
    await expect(request({ ...write, timeline: locked }, actor)).rejects.toMatchObject({ code: "studio_locked" });
    await expect(request({ ...write, timeline: { ...timeline, effects: [] } }, actor)).rejects.toMatchObject({
      code: actor === human ? "studio_protection_review" : "studio_locked",
    });
    for (const patch of [
      { kind: "unknown" },
      { parts: [{ clipId: "two", fromMs: 600, toMs: 600 }] },
      { parts: [{ clipId: "missing", fromMs: 400, toMs: 500 }] },
    ]) {
      const invalid = { ...write, timeline: { ...timeline, effects: [{ ...timeline.effects![0], ...patch }] } };
      expect(StudioRequest.safeParse(invalid).success).toBe(false);
      await expect(request(invalid as StudioRequest, actor)).rejects.toMatchObject({ code: "studio_invalid_timeline" });
    }
  }
  expect(dirs).not.toHaveBeenCalled();
  expect(await store.get(id)).toEqual(before);
  expect(StudioResult.parse(initial).edit?.changes).toEqual([]);
});

it("rejects an unreviewed restore that rejoins a covered right half for both save and render", async () => {
  const { id, timeline } = project;
  const c = timeline.clips[0]!;
  const protectedRevision = await store.save(
    {
      ...project,
      timeline: {
        ...studioTimelineV2(timeline),
        clips: [
          { ...c, endMs: 500 },
          { ...c, id: "right", startMs: 500 },
        ],
        effects: [
          {
            id: "cover",
            kind: "cover",
            origin: "manual",
            extent: "range",
            x: 0,
            y: 0,
            width: 0.2,
            height: 0.3,
            parts: [{ clipId: "right", fromMs: 500, toMs: 1000 }],
          },
        ],
      },
    },
    true,
  );
  const draft = { id, version: protectedRevision.version, timeline: studioTimelineV2(timeline) };
  for (const action of ["save", "render"] as const) {
    await expect(request({ ...draft, action })).rejects.toMatchObject({ code: "studio_protection_review" });
    await expect(request({ ...draft, action, operationId: action }, agent("editor"))).rejects.toMatchObject({
      code: "studio_locked",
    });
  }
  expect(await store.get(id)).toEqual(protectedRevision);
});

it("recovers a compatible save from current-only history after a lost reply and restart", async () => {
  const { id, version, timeline } = project;
  const folder = join(store.directory, id);
  const original = `${JSON.stringify(project, null, 2)}\n`;
  await writeFile(join(folder, "current.json"), original);
  await rm(join(folder, "v1.json"));
  const calls: StudioRequest[] = [];
  const client = createHostClient({
    baseUrl: "http://studio.test",
    fetch: async (_path, init) => {
      const input = StudioRequest.parse(JSON.parse(String(init?.body)));
      calls.push(input);
      const result = await request(input);
      if (input.action === "save") {
        await service.shutdown();
        service = new StudioService({
          config: { dataDir: store.data },
          computerIpc: { helloInfo: () => null },
        } as unknown as HostInstance);
        throw new TypeError("response lost after commit");
      }
      return Response.json(await studioResponse(result, true, false, true, true));
    },
  });
  const next = { ...timeline, aspect: "16:9" as const };
  const result = await client.studio("w", { action: "save", id, version, timeline: next, operationId: "compatible" });
  expect(calls.map((c) => c.action)).toEqual(["save", "get"]);
  expect(result.edit).toMatchObject({ baseVersion: 1, version: 2, operationId: "compatible" });
  expect(await readFile(join(folder, "v1.json"), "utf8")).toBe(original);
  expect(await store.get(id, 1)).toEqual(project);
  expect(await store.get(id)).toMatchObject({ version: 2, timeline: next });
});

it("recovers a lost SDK save receipt during analysis and after cancellation at the same revision", async () => {
  const { id, version } = project;
  const operation = { action: "save", version, operationId: "before-analysis" } as const;
  const timeline = { ...project.timeline, subtitles: true };
  const calls: StudioRequest[] = [];
  const scan = vi.spyOn(analysis, "transcribeTake").mockImplementationOnce(async (_, _v, signal) => {
    signal.throwIfAborted();
    return new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
  });
  const client = createHostClient({
    baseUrl: "http://studio.test",
    fetch: async (_path, init) => {
      const input = StudioRequest.parse(JSON.parse(String(init?.body)));
      calls.push(input);
      const result = await request(input);
      if (input.action === "save") {
        await request({ action: "analyze", id, version: version + 1 });
        throw new TypeError("response lost after commit");
      }
      return Response.json(await studioResponse(result, true, true, true, true, true));
    },
  });
  const write = { ...operation, id, timeline };
  const read = { action: "get", id, operation } as const;
  const recovered = await client.studio("w", write);
  expect(calls).toEqual([write, read]);
  expect(recovered.edit).toMatchObject({ ...operation, baseVersion: version, version: version + 1 });
  expect(recovered.projects[0]).toEqual(await store.get(id, version + 1));
  expect((await store.get(id)).status).toBe("processing");
  await vi.waitFor(() => expect(scan).toHaveBeenCalledOnce());
  const cancelled = (await request({ action: "cancel", id, version: version + 1 })).projects[0]!;
  expect(cancelled.status).toBe("cancelled");
  expect(cancelled.lastOperation).toBeUndefined();
  expect((await client.studio("w", read)).edit).toEqual(recovered.edit);
  await expect(request(read, { ...human, actorId: "other" })).rejects.toMatchObject({
    code: "studio_version_conflict",
  });
  await expect(request({ ...read, operation: { ...operation, action: "render" } })).rejects.toMatchObject({
    code: "studio_version_conflict",
  });
  expect(await store.get(id)).toEqual(cancelled);
  await rm(join(store.directory, id, `v${cancelled.version}.json`));
  await expect(request(read)).rejects.toMatchObject({ status: 409, code: "studio_version_conflict" });
});

it("A22 recovers the original revision read-only after reopening and a later edit", async () => {
  const { id, version, timeline } = project;
  const operation = { action: "save", version, operationId: "persisted" } as const;
  const original = await request({ ...operation, id, timeline: timedTimeline() }, agent("owner"));
  await request({ action: "save", id, version: version + 1, timeline: { ...timedTimeline(), subtitles: true } }, human);
  const latest = await store.get(id);
  await service.shutdown();
  service = new StudioService({
    config: { dataDir: store.data },
    computerIpc: { helloInfo: () => null },
  } as unknown as HostInstance);
  const result = await request({ action: "get", id, operation }, agent("owner"));
  expect(result.edit).toEqual(original.edit);
  expect(result.projects[0]?.timeline).toEqual(timedTimeline());
  expect((await store.get(id, version)).timeline).toEqual(timeline);
  expect(await store.get(id)).toEqual(latest);
});
