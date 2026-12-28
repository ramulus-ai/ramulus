import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ComputerTarget, StudioRequest, studioCaptureLookup, studioInputSource } from "@ramulus/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostInstance } from "../host.ts";
import { StudioService } from "./service.ts";

vi.mock("../application/commands.ts", () => ({ executeCommand: vi.fn() }));
vi.mock("./output.ts", () => ({ studioOutputCapabilities: async () => undefined }));
vi.mock("./render.ts", () => ({
  inspectStudio: async () => ({ width: 800, height: 600, durationMs: 1800, hasAudio: false }),
}));

const operator = { kind: "local-operator" as const, actorId: "operator" };
const target = {
  id: "display:4",
  kind: "display",
  displayId: 4,
  geometryEpoch: 3,
  pixelScale: 2,
  bounds: { x: -1600, y: 20, width: 1600, height: 1200 },
} as ComputerTarget;
const capture = {
  targetId: target.id,
  fps: 30 as const,
  microphone: false,
  camera: false,
  systemAudio: false,
  region: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
};
const bound = { ...capture, inputSource: studioInputSource(target) };
const start = () => ({ action: "start" as const, title: "Demo", capture: bound, operationId: randomUUID() });
let root: string, service: StudioService, display: ComputerTarget;
let studioRecording: boolean;
const paths = new Map<string, string>();
const closeSession = vi.fn();
const record = vi.fn(async (session: string, input: { action: string; outputPath?: string }) => {
  if (input.action === "start") {
    const path = join(input.outputPath!, "recording.mp4");
    await writeFile(path, "synthetic");
    paths.set(session, input.outputPath!);
    return { path: input.outputPath };
  }
  const dir = paths.get(session);
  const path = dir && join(dir, "recording.mp4");
  paths.delete(session);
  return { path };
});
const request = (input: StudioRequest) => service.request("w", root, input, operator);
beforeEach(async () => {
  vi.clearAllMocks();
  paths.clear();
  root = await mkdtemp(join(tmpdir(), "studio-capture-"));
  display = target;
  studioRecording = true;
  service = new StudioService({
    config: { dataDir: root },
    computerIpc: {
      helloInfo: () => ({
        capabilities: { targetedRecording: true, studioRecording, studioDisplayGeometry: true },
      }),
    },
    computer: {
      canRecordStudioSystemAudio: () => false,
      openSession: async () => ({ id: `cs-${randomUUID()}`, target: display }),
      closeSession,
      record,
    },
    repo: { computerSession: (session: string) => ({ recordingPath: paths.get(session) }) },
  } as unknown as HostInstance);
});
afterEach(async () => {
  vi.useRealTimers();
  await service.shutdown();
  await rm(root, { recursive: true, force: true });
});

it("identifies a screen-only Studio take without sending newer tracks to a targeted-only driver", async () => {
  studioRecording = false;
  const { region: _region, ...fullDisplay } = capture;
  await request({ ...start(), capture: fullDisplay });
  expect(record.mock.calls[0]?.[1]).toMatchObject({ action: "start", studioTarget: target });
  expect(record.mock.calls[0]?.[1]).not.toHaveProperty("studio");
});

it("requires an operation and the full guarded lookup to confirm control", () => {
  const input = start();
  const lookup = studioCaptureLookup(input)!;
  expect(StudioRequest.safeParse({ ...input, guardControls: true, operationId: undefined }).success).toBe(false);
  expect(StudioRequest.safeParse({ ...lookup, confirmSessionId: "cs-1" }).success).toBe(false);
  expect(StudioRequest.safeParse({ action: "get", id: lookup.id, confirmSessionId: "cs-1" }).success).toBe(false);
});

it.each(["start", "resume"])(
  "closes an unclaimed %s even after duplicate requests and recovery reads",
  async (action) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const initial = { ...start(), guardControls: true as const };
    const p = (await request(initial)).projects[0]!;
    let input: Extract<StudioRequest, { action: "start" | "resume" }> = initial;
    if (action === "resume") {
      const paused = (await request({ action: "pause", id: p.id, sessionId: p.sessionId })).projects[0]!;
      input = {
        action: "resume",
        id: p.id,
        operationId: randomUUID(),
        version: paused.version,
        capture: bound,
        guardControls: true,
      };
      await request(input);
      closeSession.mockClear();
    }
    const lookup = studioCaptureLookup(input)!;
    await vi.advanceTimersByTimeAsync(12000);
    await request(input);
    const session = (await request(lookup)).projects[0]!.sessionId!;
    await expect(request({ ...lookup, confirmSessionId: "cs-other" })).rejects.toMatchObject({ status: 409 });
    await expect(
      service.request("w", root, { ...lookup, confirmSessionId: session }, { ...operator, actorId: "other" }),
    ).rejects.toMatchObject({ status: 409 });
    expect(closeSession).not.toHaveBeenCalled();
    closeSession.mockRejectedValueOnce(new Error("disconnected"));
    await vi.advanceTimersByTimeAsync(3000);
    expect(closeSession).toHaveBeenCalledExactlyOnceWith(session, operator);
    await expect(request({ ...lookup, confirmSessionId: session })).rejects.toMatchObject({ status: 409 });
    await vi.advanceTimersByTimeAsync(12000);
    expect(closeSession).toHaveBeenCalledTimes(2);
    expect(closeSession).toHaveBeenLastCalledWith(session, operator);
  },
);

it("confirms only the guarded live session and leaves earlier clients unchanged", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const input = { ...start(), guardControls: true as const };
  const result = await request(input);
  expect(result.capabilities.captureControlGuard).toBe(true);
  const session = result.projects[0]!.sessionId!;
  const confirm = { ...studioCaptureLookup(input)!, confirmSessionId: session };
  expect(StudioRequest.parse(confirm)).toEqual(confirm);
  await request(confirm);
  await request(confirm);
  await request(start());
  await vi.advanceTimersByTimeAsync(60000);
  expect(closeSession).not.toHaveBeenCalled();
});

it("recovers only the original start and resume and stops the exact live session once", async () => {
  const input = start();
  await request(input);
  const lookup = studioCaptureLookup(input)!;
  const p = (await request(lookup)).projects[0]!;
  expect(p).toMatchObject({ status: "recording", id: lookup.id, lastOperation: { id: input.operationId } });
  expect((await request(input)).projects[0]?.sessionId).toBe(p.sessionId);
  await expect(request({ ...input, title: "Other" })).rejects.toMatchObject({ code: "studio_version_conflict" });
  await expect(
    request({ ...lookup, captureOperation: { ...input, capture: { ...bound, fps: 60 } } }),
  ).rejects.toMatchObject({ code: "studio_version_conflict" });
  await expect(service.request("w", root, lookup, { ...operator, actorId: "other" })).rejects.toMatchObject({
    status: 409,
  });
  await expect(service.request("w", root, lookup, { ...operator, kind: "browser" })).rejects.toMatchObject({
    status: 409,
  });
  await expect(service.request("elsewhere", root, lookup, operator)).rejects.toMatchObject({ status: 404 });
  expect(record).toHaveBeenCalledOnce();
  const paused = (await request({ action: "pause", id: p.id, sessionId: p.sessionId })).projects[0]!;
  const resume = {
    action: "resume" as const,
    id: p.id,
    operationId: randomUUID(),
    version: paused.version,
    capture: bound,
  };
  await request(resume);
  const resumed = (await request(studioCaptureLookup(resume)!)).projects[0]!;
  expect(resumed.sessionId).not.toBe(p.sessionId);
  expect((await request(resume)).projects[0]?.sessionId).toBe(resumed.sessionId);
  await expect(request(lookup)).rejects.toMatchObject({ code: "studio_version_conflict" });
  const stop = { action: "stop" as const, id: p.id, autoEdit: false };
  await expect(request({ ...stop, sessionId: p.sessionId })).rejects.toMatchObject({ code: "studio_version_conflict" });
  const saved = await request({ ...stop, sessionId: resumed.sessionId });
  expect(saved.projects[0]?.takes).toHaveLength(2);
  expect(record.mock.calls.map(([id, input]) => [id, input.action])).toEqual([
    [p.sessionId, "start"],
    [p.sessionId, "stop"],
    [resumed.sessionId, "start"],
    [resumed.sessionId, "stop"],
  ]);
});

it.each(["epoch", "origin", "size", "scale", "display"] as const)(
  "rejects a changed %s for ordinary cropped takes",
  async (change) => {
    const p = (await request(start())).projects[0]!;
    expect(record).toHaveBeenCalledWith(
      p.sessionId,
      expect.objectContaining({
        studio: expect.objectContaining({ region: { x: 400, y: 300, width: 800, height: 600 }, cursor_events: false }),
      }),
      operator,
    );
    const paused = (await request({ action: "pause", id: p.id })).projects[0]!;
    display = {
      ...target,
      ...{
        epoch: { geometryEpoch: 4 },
        origin: { bounds: { ...target.bounds, x: 0 } },
        size: { bounds: { ...target.bounds, width: 1920 } },
        scale: { pixelScale: 1 },
        display: { displayId: 5 },
      }[change],
    };
    await expect(request(start())).rejects.toMatchObject({ code: "studio_region_changed" });
    await expect(
      request({ action: "resume", id: p.id, version: paused.version, operationId: randomUUID(), capture: bound }),
    ).rejects.toMatchObject({ code: "studio_region_changed" });
    await expect(request({ action: "resume", id: p.id, capture })).rejects.toMatchObject({
      code: "studio_region_changed",
    });
    expect(record).toHaveBeenCalledTimes(2);
    expect(closeSession).toHaveBeenCalledTimes(4);
  },
);

it("binds a legacy crop on the first take without weakening negotiated validation", async () => {
  await expect(request({ ...start(), capture })).rejects.toMatchObject({ code: "studio_region_changed" });
  const p = (await request({ action: "start", capture })).projects[0]!;
  await request({ action: "pause", id: p.id });
  const { region: _area, ...fullScreen } = capture;
  await expect(request({ action: "resume", id: p.id, capture: fullScreen })).rejects.toMatchObject({
    code: "studio_region_changed",
  });
  await request({ action: "resume", id: p.id, capture });
  expect(record).toHaveBeenCalledTimes(3);
  expect(record.mock.calls[2]?.[1]).toMatchObject({ studio: { region: { x: 400, y: 300, width: 800, height: 600 } } });
});

it("rejects a whole-display rectangle in a paused crop and changed unbound resumes", async () => {
  const p = (await request(start())).projects[0]!;
  await request({ action: "pause", id: p.id });
  const region = { x: 0, y: 0, width: 1, height: 1 };
  for (const next of [
    { ...bound, region },
    { ...capture, region },
    { ...capture, region: { ...capture.region, x: 0 } },
  ]) {
    await expect(request({ action: "resume", id: p.id, capture: next })).rejects.toMatchObject({
      code: "studio_region_changed",
    });
  }
  expect(record).toHaveBeenCalledTimes(2);
});
