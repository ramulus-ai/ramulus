import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { StudioCapture } from "@ramulus/core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ComputerActor } from "../computer/coordinator.ts";
import type { HostInstance } from "../host.ts";
import { StudioService } from "./service.ts";
import { StudioStore } from "./store.ts";

vi.mock("../application/commands.ts", () => ({ executeCommand: vi.fn() }));
let root: string, store: StudioStore;
const operator: ComputerActor = { kind: "local-operator", actorId: "operator" };
const agent = {
  kind: "agent",
  actorId: "agent:a",
  agentPrincipal: { agentId: "a", workspaceId: "w", readOnly: false },
} as ComputerActor;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "studio-audio-access-"));
  store = new StudioStore(join(root, "host"), "w", root);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("scopes library paths, preserves old audio through history and can relink the same missing bytes", async () => {
  const studio = new StudioService({
    config: { dataDir: store.data },
    computerIpc: { helloInfo: () => null },
  } as unknown as HostInstance);
  const original = await store.save(
    {
      id: `vs-${randomUUID()}`,
      title: "Test",
      workspaceId: "w",
      version: 0,
      updatedAt: 1,
      status: "ready",
      markers: [],
      warnings: [],
      speech: [],
      timeline: { aspect: "source", fps: 30, clips: [{ id: "c", take: "t", startMs: 0, endMs: 1000, rate: 1 }] },
      takes: [{ id: "t", screen: "video.mp4", hasAudio: false, durationMs: 1000, width: 10, height: 10, markers: [] }],
    },
    true,
  );
  const input = {
    name: "test.wav",
    mime: "audio/wav",
    size: 3,
    kind: "audio" as const,
    bytes: new Uint8Array([1, 2, 3]),
    durationMs: 1000,
    hasAudio: true,
  };
  const asset = await store.createAsset(input);
  const background = { path: asset.path, inMs: 0, outMs: 1000, startMs: 0 };
  const mix = { mode: "equal" as const, background };
  const save = {
    action: "save" as const,
    id: original.id,
    version: original.version,
    timeline: { ...original.timeline, mix },
  };
  await expect(studio.request("w", root, save, agent)).rejects.toMatchObject({ code: "studio_forbidden" });
  await expect(store.audioFiles({ ...mix, background: { ...background, outMs: 1200 } })).rejects.toMatchObject({
    code: "studio_invalid_media",
  });
  await expect(
    store.audioFiles({ ...mix, background: { ...background, path: asset.path.replace("test.wav", "other.wav") } }),
  ).rejects.toMatchObject({ code: "studio_invalid_media" });
  const result = await studio.request("w", root, save, operator);
  const version = result.projects[0]?.version;
  expect((await store.get(original.id, version)).timeline.mix).toEqual(mix);
  expect((await store.get(original.id, original.version)).timeline.mix).toBeUndefined();
  await expect(store.removeAsset(asset.id)).rejects.toMatchObject({ code: "studio_asset_in_use" });
  const file = await store.asset(asset.path);
  await rm(file);
  await expect(store.audioFiles(mix)).rejects.toMatchObject({ code: "studio_audio_unavailable" });
  const again = await store.createAsset(input);
  expect(again.path).not.toBe(asset.path);
  const files = await store.audioFiles({ ...mix, background: { ...background, path: again.path } });
  expect(files.get(again.path)).toBe(await store.asset(again.path));
  await studio.shutdown();
});

it("gates explicit microphone choice separately from default capture, pointer and protected system audio", async () => {
  const capabilities = { studioRecording: true, targetedRecording: true, studioMicrophoneSelection: false };
  const record = vi.fn(async () => {
    throw Error("mock stop");
  });
  const studio = new StudioService({
    config: { dataDir: store.data },
    computerIpc: { helloInfo: () => ({ capabilities }) },
    computer: {
      openSession: async () => ({ id: "session", target: { kind: "display" } }),
      record,
      closeSession: vi.fn(),
      canRecordStudioSystemAudio: () => false,
      canRecordStudioAppAudio: () => false,
    },
  } as unknown as HostInstance);
  const capture: StudioCapture = {
    fps: 30,
    targetId: "display:1",
    camera: false,
    systemAudio: false,
    microphone: true,
    microphoneName: "USB Mic",
  };
  const start = { action: "start" as const, capture };
  await expect(studio.request("w", root, start, operator)).rejects.toMatchObject({ code: "studio_mic_unavailable" });
  expect(record).not.toHaveBeenCalled();
  capabilities.studioMicrophoneSelection = true;
  expect((await studio.request("w", root, { action: "list" }, operator)).capabilities.microphoneSelection).toBe(true);
  expect((await studio.request("w", root, { action: "list" }, agent)).capabilities.microphoneSelection).toBeUndefined();
  await expect(studio.request("w", root, start, agent)).rejects.toMatchObject({ code: "studio_forbidden" });
  await expect(studio.request("w", root, start, operator)).rejects.toThrow("mock stop");
  expect(record).toHaveBeenCalledWith(
    "session",
    expect.objectContaining({
      studio: {
        microphone: true,
        microphone_name: "USB Mic",
        system_audio: false,
        hide_cursor: false,
        cursor_events: false,
      },
    }),
    operator,
  );
  await studio.shutdown();
});
