import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type StudioCameraCommand, type StudioProject, studioCameraLimits } from "@ramulus/core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HostInstance } from "../host.ts";
import * as media from "./media.ts";
import { StudioService } from "./service.ts";
import { StudioStore } from "./store.ts";

const human = { kind: "local-operator" as const, actorId: "owner" };
const capture = {
  targetId: "window:5",
  camera: true,
  cameraChunks: true,
  systemAudio: false,
  microphone: false,
  fps: 30 as const,
};
let root: string;
let store: StudioStore;
let service: StudioService;
let recording: string;
let source: Buffer;
let parts: Buffer[];
let project: StudioProject;

function restart() {
  service = new StudioService({
    config: { dataDir: store.data },
    computerIpc: { helloInfo: () => ({ capabilities: { targetedRecording: true } }) },
    repo: { computerSession: () => ({ recordingPath: recording && dirname(recording) }) },
    computer: {
      openSession: async () => ({ id: `cs-${randomUUID()}`, target: { kind: "window" } }),
      record: async (_session: string, input: { action: string; outputPath: string }) => {
        if (input.action === "start") {
          recording = join(input.outputPath, "recording.mp4");
          await writeFile(recording, source);
        }
        return { path: recording };
      },
      closeSession: async () => {},
    },
  } as unknown as HostInstance);
}

function scope() {
  return { id: project.id, uploadId: project.cameraUpload!.uploadId };
}
function request(input: StudioCameraCommand, data?: Buffer) {
  return service.cameraChunks("w", root, input, human, data ? Uint8Array.from(data).buffer : undefined);
}
function init(offsetMs = 0) {
  return request({ action: "init", ...scope(), offsetMs, sessionId: project.sessionId!, format: "avc-fmp4" });
}
function append(seq: number, data = parts[seq]!, startMs = Math.max(0, seq - 1) * 2000) {
  return request(
    {
      ...scope(),
      action: "append",
      part: {
        seq,
        startMs,
        endMs: seq * 2000,
        bytes: data.byteLength,
        sha256: createHash("sha256").update(data).digest("hex"),
      },
    },
    data,
  );
}
function action(choice: "complete" | "prefix" | "cancel", count = 4): StudioCameraCommand {
  const target = { ...scope(), version: project.version, takeId: project.takes.at(-1)!.id };
  return choice === "cancel"
    ? { ...target, action: "cancel" }
    : { ...target, action: "finalize", mode: choice, count, durationMs: (count - 1) * 2000 };
}
async function pause() {
  project = (await service.request("w", root, { action: "pause", id: project.id }, human)).projects[0]!;
  expect(project.warnings).toContain("studio_camera_pending");
}

describe.runIf(process.env.RAMULUS_STUDIO_MEDIA === "1")("durable Studio camera segments", () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "studio-camera-"));
    store = new StudioStore(join(root, "host"), "w", root);
    await mkdir(store.data);
    source = execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=96x64:rate=30:duration=6",
      "-c:v",
      "libx264",
      "-threads",
      "1",
      "-g",
      "60",
      "-bf",
      "0",
      "-sc_threshold",
      "0",
      "-movflags",
      "frag_keyframe+empty_moov+default_base_moof",
      "-f",
      "mp4",
      "-",
    ]);
    parts = [];
    for (let at = 0, first = 0; at < source.length; ) {
      const type = source.toString("latin1", at + 4, at + 8);
      at += source.readUInt32BE(at);
      if (type === "moov" || type === "mdat") {
        parts.push(source.subarray(first, at));
        first = at;
      }
    }
    expect(parts.length).toBe(4);
    restart();
    const result = await service.request("w", root, { action: "start", capture }, human);
    project = result.projects[0]!;
    expect(result.capabilities.cameraChunks).toBe(true);
    expect(project.cameraUpload).toMatchObject({ segment: 1, sessionId: project.sessionId, maxBytes: 8388608 });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await service.shutdown();
    await rm(root, { recursive: true, force: true });
  });

  it("routes binary media through the SDK and operator-only HTTP endpoint with minimal receipts", async () => {
    const { createHostClient } = await import("@ramulus/client");
    const { createHost } = await import("../host.ts");
    const { createApp } = await import("../server.ts");
    const { createControlledAdapter } = await import("../testing/controlled-adapter.ts");
    const { reserveCamera } = await import("./camera-chunks.ts");
    const home = join(root, "isolated");
    const host = createHost(
      {
        home,
        dataDir: join(home, "host"),
        personalDir: join(home, "personal"),
        host: "127.0.0.1",
        port: 0,
        webDist: null,
        hostName: "Camera test",
      },
      {
        adapters: [createControlledAdapter("codex")],
        probeOnStart: false,
        nativeUsage: { enabled: false },
        env: { RAMULUS_VAULT_FILE_ONLY: "1" },
      },
    );
    try {
      const app = createApp(host);
      const ws = host.repo.workspaces()[0]!;
      const baseUrl = "http://localhost";
      const origin = "http://127.0.0.1:51919";
      let preflights = 0;
      const fetch: typeof globalThis.fetch = async (url, options) => {
        const headers = new Headers(options?.headers);
        if (!headers.has("x-studio-camera")) return app.request(String(url), options);
        const requested = [...headers.keys()].filter((key) => key !== "accept");
        const preflight = await app.request(String(url), {
          method: "OPTIONS",
          headers: {
            origin,
            "access-control-request-method": "POST",
            "access-control-request-headers": requested.join(", "),
          },
        });
        expect(preflight.status).toBe(204);
        expect(["*", origin]).toContain(preflight.headers.get("access-control-allow-origin"));
        expect(preflight.headers.get("access-control-allow-methods")?.split(/,\s*/)).toContain("POST");
        expect(preflight.headers.get("access-control-allow-headers")?.split(/,\s*/)).toEqual(
          expect.arrayContaining(requested),
        );
        preflights++;
        headers.set("origin", origin);
        const result = await app.request(String(url), { ...options, headers });
        expect(["*", origin]).toContain(result.headers.get("access-control-allow-origin"));
        return result;
      };
      const client = createHostClient({ baseUrl, token: host.token, fetch });
      const local = new StudioStore(host.config.dataDir, ws.id, ws.path);
      const dir = await local.createDir(project.id, "test");
      const screen = join(dir, "recording.mp4");
      await writeFile(screen, source);
      const relative = await local.path(screen);
      const upload = await reserveCamera(
        local,
        project,
        { kind: "local-operator", actorId: "local-operator" },
        "cs-test",
        relative,
        false,
      );
      await local.save({
        ...project,
        workspaceId: ws.id,
        version: 1,
        status: "paused",
        cameraUpload: upload,
        sessionId: undefined,
        pendingRecording: undefined,
        takes: [
          { id: "take-1", screen: relative, width: 96, height: 64, markers: [], hasAudio: false, durationMs: 6000 },
        ],
      });
      const keys = { id: project.id, uploadId: upload.uploadId };
      const status = { ...keys, action: "status" as const };
      const unpaired = createHostClient({ baseUrl, fetch });
      await expect(unpaired.studioCameraChunks!(ws.id, status)).rejects.toMatchObject({ status: 401 });
      await expect(client.studioCameraChunks!("unknown", status)).rejects.toMatchObject({ status: 404 });
      expect(
        (
          await client.studioCameraChunks!(ws.id, {
            ...keys,
            action: "init",
            offsetMs: 0,
            format: "avc-fmp4",
            sessionId: "cs-test",
          })
        ).state,
      ).toBe("receiving");
      for (const [seq, part] of parts.entries()) {
        const result = await client.studioCameraChunks!(
          ws.id,
          {
            ...keys,
            action: "append",
            part: {
              seq,
              bytes: part.byteLength,
              startMs: Math.max(0, seq - 1) * 2000,
              endMs: seq * 2000,
              sha256: createHash("sha256").update(part).digest("hex"),
            },
          },
          new Blob([Uint8Array.from(part)]),
        );
        expect(result.received).toContain(seq);
      }
      expect(preflights).toBe(parts.length);
      const ready = await client.studioCameraChunks!(ws.id, {
        ...keys,
        action: "finalize",
        mode: "complete",
        count: parts.length,
        durationMs: 6000,
        version: 1,
        takeId: "take-1",
      });
      expect(ready).toMatchObject({ state: "complete", version: 2 });
      expect(ready).not.toHaveProperty("projects");
      const item = await client.studio(ws.id, { action: "get", id: project.id });
      expect(item.projects[0]?.takes[0]?.cameraReceipt?.state).toBe("complete");
    } finally {
      await host.close();
    }
  }, 30000);

  it("binds the operator, session and workspace, rejects malformed media before confirming it", async () => {
    const query = { action: "status" as const, ...scope() };
    for (const actor of [
      { ...human, actorId: "another" },
      { ...human, kind: "agent" as const },
      { ...human, kind: "device" as const },
    ])
      await expect(service.cameraChunks("w", root, query, actor)).rejects.toMatchObject({ status: 403 });
    await expect(service.cameraChunks("other", root, query, human)).rejects.toMatchObject({ status: 404 });
    await expect(request({ ...query, uploadId: "../../escape" })).rejects.toMatchObject({ status: 400 });
    await expect(
      request({ ...scope(), action: "init", format: "avc-fmp4", offsetMs: 0, sessionId: "foreign" }),
    ).rejects.toMatchObject({ code: "studio_camera_conflict" });
    await expect(append(0)).rejects.toMatchObject({ status: 400 });
    await init();
    await init();
    await expect(init(1)).rejects.toMatchObject({ code: "studio_camera_conflict" });
    await expect(append(0, Buffer.from("invalid"))).rejects.toMatchObject({ status: 400 });
    await expect(append(0, Buffer.alloc(studioCameraLimits.maxBytes + 1))).rejects.toMatchObject({ status: 400 });
    await expect(
      request(
        {
          ...scope(),
          action: "append",
          part: {
            seq: 0,
            startMs: 0,
            endMs: 0,
            bytes: parts[0]!.length,
            sha256: "0".repeat(64),
          },
        },
        parts[0],
      ),
    ).rejects.toMatchObject({ status: 400 });
    await append(0);
    await expect(append(1, parts[2])).rejects.toMatchObject({ status: 400 });
    expect((await request(query)).received).toEqual([0]);
    await pause();
    await expect(
      service.camera("w", root, project.id, "take-1", Uint8Array.from(source).buffer, 0),
    ).rejects.toMatchObject({ code: "studio_camera_invalid" });
    await expect(
      service.request(
        "w",
        root,
        { action: "render", id: project.id, version: project.version, timeline: project.timeline },
        human,
      ),
    ).rejects.toMatchObject({ code: "studio_track_missing" });
  });

  it("confirms only a contiguous decodable prefix, survives reordering and retries a failed finalization once", async () => {
    await init();
    await append(0);
    await Promise.all([append(3), append(1)]);
    const query = { ...scope(), action: "status" as const, count: 4 };
    expect(await request(query)).toMatchObject({
      received: [0, 1, 3],
      recoverableMs: 2000,
      missing: [2],
      contiguous: 2,
      gaps: [{ startMs: 2000, endMs: 4000 }],
    });
    expect(await append(1)).toMatchObject({ received: [0, 1, 3] });
    await expect(append(1, parts[3])).rejects.toMatchObject({ code: "studio_camera_conflict" });
    await expect(append(2, parts[2], 2100)).rejects.toMatchObject({ code: "studio_camera_conflict" });
    await pause();
    await expect(request(action("complete"))).rejects.toMatchObject({ code: "studio_track_missing" });
    await service.shutdown();
    restart();
    expect((await request(query)).missing).toEqual([2]);
    expect((await append(2)).recoverableMs).toBe(6000);
    const command = action("complete");
    vi.spyOn(media, "remuxCamera").mockRejectedValueOnce(new Error("studio_ffmpeg_failed"));
    await expect(request(command)).rejects.toThrow("studio_ffmpeg_failed");
    expect((await store.get(project.id)).warnings).toContain("studio_camera_pending");
    const save = vi
      .spyOn(StudioStore.prototype, "save")
      .mockRejectedValueOnce(Object.assign(new Error(), { code: "ENOSPC" }));
    await expect(request(command)).rejects.toMatchObject({ code: "studio_disk_space" });
    save.mockRestore();
    expect((await request(query)).received).toEqual([0, 1, 2, 3]);
    const mediaDir = join(store.mediaRoot, project.id);
    expect((await readdir(mediaDir)).filter((v) => v.startsWith("camera-"))).toEqual([]);
    const ack = await request(command);
    expect(ack).toMatchObject({ state: "complete", screenMs: 6000, version: 2, recoverableMs: 6000 });
    expect(ack).not.toHaveProperty("projects");
    await service.shutdown();
    restart();
    expect(await request(command)).toEqual(ack);
    const saved = await store.get(project.id);
    expect(saved.timeline.clips[0]?.camera?.layout).toBe("overlay");
    expect(saved.warnings).not.toContain("studio_camera_pending");
    const file = await store.asset(saved.takes[0]!.camera!);
    expect((await media.probe({ cwd: root, signal: undefined }, file)).durationMs).toBe(6000);
    await expect(request(action("cancel"))).rejects.toMatchObject({ code: "studio_camera_conflict" });
    expect((await store.get(project.id)).version).toBe(2);
  });

  it("keeps explicit partial footage and scopes cancellation to the next segment without rewriting history", async () => {
    await init();
    await append(0);
    await append(1);
    await append(3);
    await pause();
    const previous = scope();
    expect(await request(action("prefix", 2))).toMatchObject({
      state: "prefix",
      received: [0, 1],
      contiguous: 2,
      missing: [],
      gaps: [{ startMs: 2000, endMs: 6000 }],
    });
    const saved = await store.get(project.id);
    expect(saved.status).toBe("paused");
    expect(saved.warnings).toContain("studio_camera_partial");
    const file = await store.asset(saved.takes[0]!.camera!);
    expect((await media.probe({ cwd: root, signal: undefined }, file)).durationMs).toBe(2000);
    const resume = () => service.request("w", root, { action: "resume", id: project.id, capture }, human);
    project = (await resume()).projects[0]!;
    expect(project.cameraUpload?.segment).toBe(2);
    expect(project.cameraUpload?.uploadId).not.toBe(previous.uploadId);
    await init();
    await append(0);
    await pause();
    await expect(resume()).rejects.toMatchObject({ code: "studio_track_missing" });
    const cancel = action("cancel");
    const receipt = await request(cancel);
    expect(receipt).toMatchObject({ state: "cancelled", received: [], contiguous: 0, bytes: 0 });
    expect(await request(cancel)).toEqual(receipt);
    expect((await store.get(project.id, saved.version)).takes[0]).toEqual(saved.takes[0]);
    expect((await store.get(project.id)).takes[0]).toEqual(saved.takes[0]);
    expect((await resume()).projects[0]?.cameraUpload?.segment).toBe(3);
    expect(await readFile(file)).not.toHaveLength(0);
  });

  it("never confirms failed writes or publishes a revision until the current pointer advances", async () => {
    await init();
    await append(0);
    const dir = join(store.directory, project.id, `camera-${scope().uploadId}`);
    const path = join(dir, "1.part");
    await mkdir(path);
    await expect(append(1)).rejects.toThrow();
    const status = { action: "status" as const, ...scope(), count: 2 };
    expect(await request(status)).toMatchObject({ received: [0], missing: [1], recoverableMs: 0 });
    await rm(path, { recursive: true });
    expect((await append(1)).recoverableMs).toBe(2000);
    await pause();
    await writeFile(join(store.directory, project.id, "v2.json"), JSON.stringify({ ...project, version: 2 }));
    await expect(store.get(project.id, 2)).rejects.toMatchObject({ status: 404 });
    expect((await request(action("prefix", 2))).version).toBe(2);
    expect((await store.get(project.id, 2)).takes[0]?.cameraReceipt?.state).toBe("prefix");
  });

  it("retries unreadable screen recovery without targeting an earlier segment or duplicating revisions", async () => {
    await pause();
    await request(action("cancel"));
    project = (await service.request("w", root, { action: "resume", id: project.id, capture }, human)).projects[0]!;
    await init();
    await append(0);
    await append(1);
    await writeFile(recording, source.subarray(0, 17));
    await service.shutdown();
    restart();
    const get = async () => (await service.request("w", root, { action: "get", id: project.id }, human)).projects[0]!;
    project = await get();
    expect(project.takes).toHaveLength(1);
    expect(await get()).toEqual(project);
    expect(await request({ ...scope(), action: "status" })).toMatchObject({ screenMs: 0, recoverableMs: 2000 });
    await expect(request(action("cancel"))).rejects.toMatchObject({ code: "studio_version_conflict" });
    const stale = {
      action: "abandon" as const,
      ...scope(),
      sessionId: project.cameraUpload!.sessionId,
      version: project.version,
      confirmedBytes: (await request({ ...scope(), action: "status" })).bytes,
    };
    await writeFile(recording, source);
    project = await get();
    expect(project.takes).toHaveLength(2);
    await expect(request({ ...stale, version: project.version })).rejects.toMatchObject({
      code: "studio_version_conflict",
    });
    expect((await request(action("prefix", 2))).takeId).toBe("take-2");
    expect((await get()).takes.map((t) => t.cameraReceipt?.state)).toEqual(["cancelled", "prefix"]);
  });

  it.each([false, true])("requires explicit abandonment of an unreadable take, earlier take %s", async (earlier) => {
    const get = async () => (await service.request("w", root, { action: "get", id: project.id }, human)).projects[0]!;
    const resume = async () =>
      (await service.request("w", root, { action: "resume", id: project.id, capture }, human)).projects[0]!;
    if (earlier) {
      await pause();
      await request(action("cancel"));
      project = await resume();
    }
    const previous = structuredClone(project.takes);
    await init();
    await append(0);
    const ack = await append(1);
    const active = {
      ...scope(),
      action: "abandon" as const,
      version: project.version,
      sessionId: project.sessionId!,
      confirmedBytes: ack.bytes,
    };
    await expect(request(active)).rejects.toMatchObject({ code: "studio_version_conflict" });
    const unreadable = source.subarray(0, 17);
    await writeFile(recording, unreadable);
    await service.shutdown();
    restart();
    project = await get();
    const first = { ...active, version: project.version };
    await expect(request(active)).rejects.toMatchObject({ code: "studio_version_conflict" });
    await expect(request({ ...first, sessionId: "other" })).rejects.toMatchObject({ code: "studio_version_conflict" });
    const next = await append(2);
    await expect(request(first)).rejects.toMatchObject({ code: "studio_version_conflict" });
    expect(await get()).toEqual(project);
    const command = { ...first, confirmedBytes: next.bytes };
    const result = await request(command);
    expect(result).toMatchObject({ version: project.version + 1, state: "cancelled", screenMs: 0, received: [] });
    const saved = await get();
    expect(saved.status).toBe(earlier ? "paused" : "cancelled");
    expect(saved.takes).toEqual(previous);
    expect(saved.pendingRecording).toBeUndefined();
    expect(saved.cameraUpload).toBeUndefined();
    expect(saved.warnings).not.toContain("studio_camera_pending");
    expect(await readFile(recording)).toEqual(unreadable);
    expect((await store.get(project.id, project.version)).cameraUpload).toEqual(project.cameraUpload);
    expect(await request(command)).toEqual(result);
    expect(await get()).toEqual(saved);
    if (earlier) {
      const retry = await resume();
      expect(retry.cameraUpload?.segment).toBe(2);
      expect(retry.cameraUpload?.uploadId).not.toBe(command.uploadId);
      expect(await request({ action: "status", ...scope() })).toEqual(result);
      expect((await get()).cameraUpload).toEqual(retry.cameraUpload);
    }
  });

  it("preserves later trims, masks, captions and locks across single-file retries and an ambiguous commit", async () => {
    await pause();
    await request(action("cancel"));
    const id = project.id;
    const legacy = { ...capture, cameraChunks: false };
    await service.request("w", root, { action: "resume", id, capture: legacy }, human);
    const stopped = (await service.request("w", root, { action: "stop", id, autoEdit: false }, human)).projects[0]!;
    const [earlier, last] = stopped.timeline.clips;
    const clips = [
      { ...earlier!, locked: true, caption: "Earlier", endMs: 3700 },
      {
        ...last!,
        id: "protected",
        startMs: 100,
        endMs: 1800,
        locked: true,
        masks: [{ kind: "cover" as const, x: 0, y: 0, width: 0.2, height: 0.2 }],
      },
      { ...last!, startMs: 2400, endMs: 4100, caption: "Later" },
    ];
    const edit = (
      await service.request(
        "w",
        root,
        {
          action: "save",
          id,
          version: stopped.version,
          timeline: { ...stopped.timeline, clips },
          operationId: "manual-cuts",
        },
        human,
      )
    ).projects[0]!;
    const upload = () => service.camera("w", root, id, "take-2", Uint8Array.from(source).buffer, 0);
    const dirs = async () => (await readdir(join(store.mediaRoot, id))).filter((d) => d.startsWith("camera-"));
    const save = StudioStore.prototype.save;
    const quota = Object.assign(new Error("quota"), { code: "EDQUOT" });
    vi.spyOn(StudioStore.prototype, "save")
      .mockRejectedValueOnce(quota)
      .mockImplementationOnce(async function (this: StudioStore, ...args) {
        await save.apply(this, args);
        throw quota;
      });
    await expect(upload()).rejects.toMatchObject({ code: "studio_disk_space" });
    expect(await dirs()).toHaveLength(0);
    expect(await store.get(id)).toEqual(edit);
    await expect(upload()).rejects.toMatchObject({ code: "studio_disk_space" });
    const committed = await store.get(id);
    expect(committed.version).toBe(edit.version + 1);
    expect(committed.timeline.clips.slice(0, 2)).toEqual(clips.slice(0, 2));
    expect(committed.timeline.clips[2]).toMatchObject({ ...clips[2], camera: { layout: "overlay" } });
    expect((await store.get(id, edit.version)).timeline.clips).toEqual(clips);
    expect(await dirs()).toHaveLength(1);
    expect(await readFile(await store.asset(committed.takes[1]!.camera!))).not.toHaveLength(0);
    await expect(upload()).rejects.toMatchObject({ code: "studio_camera_invalid" });
  });

  it("recovers a sealed screen after a failed publication without creating another recording", async () => {
    await init();
    await append(0);
    await append(1);
    const failure = Object.assign(new Error("full"), { code: "ENOSPC" });
    const save = vi.spyOn(StudioStore.prototype, "save").mockRejectedValueOnce(failure);
    const id = project.id;
    await expect(service.request("w", root, { action: "stop", id, autoEdit: false }, human)).rejects.toMatchObject({
      code: "studio_disk_space",
    });
    expect((await store.get(id)).status).toBe("recording");
    save.mockRestore();
    await service.shutdown();
    restart();
    const get = () => service.request("w", root, { action: "get", id }, human).then((r) => r.projects[0]!);
    const recovered = await get();
    expect(recovered.takes).toHaveLength(1);
    expect(recovered.takes[0]).toMatchObject({ id: "take-1", durationMs: 6000 });
    expect((await request({ ...scope(), action: "status" })).received).toEqual([0, 1]);
    expect(await get()).toEqual(recovered);
  });

  it("keeps a legacy single-file take pending on restart and requires a versioned screen-only decision", async () => {
    await pause();
    await request(action("cancel"));
    project = (
      await service.request(
        "w",
        root,
        { action: "resume", id: project.id, capture: { ...capture, cameraChunks: false } },
        human,
      )
    ).projects[0]!;
    expect(project.cameraUpload).toBeUndefined();
    await service.shutdown();
    restart();
    const recovered = (await service.request("w", root, { action: "get", id: project.id }, human)).projects[0]!;
    const discard = { action: "discard" as const, id: project.id, version: recovered.version, takeId: "take-2" };
    await expect(request({ ...discard, takeId: "take-1" })).rejects.toMatchObject({ code: "studio_camera_invalid" });
    await expect(request({ ...discard, version: 0 })).rejects.toMatchObject({ code: "studio_camera_invalid" });
    expect((await request(discard)).state).toBe("cancelled");
    const saved = await store.get(project.id);
    expect(saved.status).toBe("ready");
    expect(saved.error).toBeUndefined();
    expect(saved.warnings).toContain("studio_recording_interrupted");
    expect(saved.warnings).not.toContain("studio_camera_pending");
  });

  it.each([80, 81])("uses the first-frame checkpoint to verify a %i ms camera tail on normal pause", async (tail) => {
    const first = project.captureStartedAt! + 320;
    await writeFile(
      join(dirname(recording), "studio.clock.json"),
      JSON.stringify({ version: 1, screenStartedAtMs: first }),
    );
    await init(320 + tail);
    for (let seq = 0; seq < parts.length; seq++) await append(seq);
    await pause();
    expect(project.takes[0]).toMatchObject({ screenStartedAtMs: first, cameraOffsetMs: -320 });
    const command = action("complete");
    if (tail > 80) {
      await expect(request(command)).rejects.toMatchObject({ code: "studio_track_missing" });
      expect((await store.get(project.id)).cameraUpload?.uploadId).toBe(project.cameraUpload!.uploadId);
    } else {
      expect(await request(command)).toMatchObject({ state: "complete", offsetMs: tail });
    }
  });

  it("keeps a single partial-camera warning after two explicit prefix decisions", async () => {
    for (let i = 0; i < 2; i++) {
      if (i)
        project = (await service.request("w", root, { action: "resume", id: project.id, capture }, human)).projects[0]!;
      await init();
      await append(0);
      await append(1);
      await pause();
      await request(action("prefix", 2));
    }
    const saved = await store.get(project.id);
    expect(saved.takes.map((t) => t.cameraReceipt?.state)).toEqual(["prefix", "prefix"]);
    expect(saved.warnings.filter((w) => w === "studio_camera_partial")).toHaveLength(1);
  });

  it.each([true, false])("recovers complete camera timing after a crash with clock %s", async (clock) => {
    const first = project.captureStartedAt! + 320;
    if (clock)
      await writeFile(
        join(dirname(recording), "studio.clock.json"),
        JSON.stringify({ version: 1, screenStartedAtMs: first }),
      );
    await init(clock ? 340 : 0);
    for (let n = 0; n < parts.length; n++) await append(n);
    await service.shutdown();
    restart();
    project = (await service.request("w", root, { action: "get", id: project.id }, human)).projects[0]!;
    const complete = action("complete");
    if (!clock) {
      expect(project.warnings).toContain("audio_duration_mismatch");
      await expect(service.cameraChunks("w", root, complete, { ...human, actorId: "other" })).rejects.toMatchObject({
        code: "studio_forbidden",
      });
      await expect(request(complete)).rejects.toMatchObject({ code: "studio_track_missing" });
      expect((await request({ ...scope(), action: "status" })).recoverableMs).toBe(6000);
      expect((await request(action("prefix"))).state).toBe("prefix");
      return;
    }
    expect(project.takes[0]).toMatchObject({ screenStartedAtMs: first, cameraOffsetMs: -320 });
    const ack = await request(complete);
    expect(ack).toMatchObject({ state: "complete", offsetMs: 20 });
    expect(await request(complete)).toEqual(ack);
    expect((await store.get(project.id)).takes[0]?.cameraOffsetMs).toBe(20);
  });

  it("isolates a full recovery volume and retries the same screen and camera after space is freed", async () => {
    const other = await store.save({
      ...project,
      id: `vs-${randomUUID()}`,
      status: "ready",
      cameraUpload: undefined,
      pendingRecording: undefined,
      sessionId: undefined,
    });
    await init();
    await append(0);
    await append(1);
    const partial = Buffer.concat(parts).subarray(0, -200);
    await writeFile(recording, partial);
    await service.shutdown();
    restart();
    const list = async () => (await service.request("w", root, { action: "list" }, human)).projects;
    const get = async (id: string) => (await service.request("w", root, { action: "get", id }, human)).projects[0]!;
    const before = await store.get(project.id);
    const parent = dirname(dirname(recording));
    const files = await readdir(parent);
    const create = StudioStore.prototype.createDir;
    const full = vi.spyOn(StudioStore.prototype, "createDir").mockImplementation(async function (
      this: StudioStore,
      id,
      name,
    ) {
      if (name.startsWith("recovered-")) throw Object.assign(new Error("no space"), { code: "ENOSPC" });
      return create.call(this, id, name);
    });
    const entries = await list();
    expect(entries.find((p) => p.id === other.id)).toEqual(other);
    expect(await get(other.id)).toEqual(other);
    const pending = entries.find((p) => p.id === project.id);
    expect(pending).toEqual({ ...before, status: "failed", error: "studio_disk_space", sessionId: undefined });
    await expect(get(project.id)).rejects.toMatchObject({ code: "studio_disk_space" });
    full.mockRestore();
    // The prefix now fits but there still isn't room for a revision.
    vi.spyOn(StudioStore.prototype, "save").mockRejectedValueOnce(
      Object.assign(new Error("quota"), { code: "EDQUOT" }),
    );
    expect((await list()).find((p) => p.id === project.id)).toEqual(pending);
    expect(await store.get(project.id)).toEqual(before);
    expect(await readFile(recording)).toEqual(partial);
    expect(await readdir(parent)).toEqual(files);
    project = await get(project.id);
    expect(project).toMatchObject({
      version: before.version + 1,
      status: "failed",
      error: "studio_recording_interrupted",
      takes: [{ durationMs: 4000 }],
    });
    expect(await get(project.id)).toEqual(project);
    expect((await list()).find((p) => p.id === project.id)).toEqual(project);
    expect((await readdir(parent)).filter((name) => name.startsWith("recovered-"))).toHaveLength(1);
    expect((await request({ ...scope(), action: "status" })).recoverableMs).toBe(2000);
    expect((await request(action("prefix", 2))).state).toBe("prefix");
    expect((await store.get(project.id)).status).toBe("ready");
  });

  it("recovers separate microphone and system prefixes when the camera stops and the volume fills", async () => {
    await init(320);
    await append(0);
    await append(1);
    await service.shutdown();
    const pending = await store.get(project.id);
    // Simulate a capture started with both PCM inputs selected. The camera
    // disconnects at 2s, microphone at 2.5s, system at 3s and screen at 4s.
    await store.prepareRecording(pending, { mic: true, system: true, cursor: false, shortcuts: false });
    const folder = dirname(recording);
    const first = pending.captureStartedAt! + 300;
    await writeFile(join(folder, "studio.clock.json"), JSON.stringify({ version: 1, screenStartedAtMs: first }));
    const checkpoint = async (name: string, duration: number, frequency: number) => {
      const file = join(folder, name);
      execFileSync(
        "ffmpeg",
        [
          "-v",
          "error",
          "-nostdin",
          "-f",
          "lavfi",
          "-i",
          `sine=frequency=${frequency}:sample_rate=48000:duration=${duration}`,
          file,
        ],
        { timeout: 15000 },
      );
      return readFile(file);
    };
    const mic = await checkpoint("mic.wav", 2.5, 997);
    const system = await checkpoint("system.wav", 3, 1501);
    const fragment = Buffer.concat(parts).subarray(0, -200);
    await writeFile(recording, fragment);
    restart();
    const get = async () => (await service.request("w", root, { action: "get", id: project.id }, human)).projects[0]!;
    vi.spyOn(StudioStore.prototype, "save").mockRejectedValueOnce(Object.assign(new Error("full"), { code: "ENOSPC" }));
    await expect(get()).rejects.toMatchObject({ code: "studio_disk_space" });
    expect((await store.get(project.id)).version).toBe(pending.version);
    expect(await readFile(recording)).toEqual(fragment);
    await service.shutdown();
    restart();
    project = await get();
    expect(project.version).toBe(pending.version + 1);
    expect(project.takes).toHaveLength(1);
    const take = project.takes[0]!;
    expect(take).toMatchObject({ durationMs: 4000, screenStartedAtMs: first });
    expect(project.warnings).toEqual(expect.arrayContaining(["studio_mic_interrupted", "studio_system_audio_gap"]));
    expect(await readFile(await store.asset(take.mic!))).toEqual(mic);
    expect(await readFile(await store.asset(take.system!))).toEqual(system);
    expect(await request({ ...scope(), action: "status" })).toMatchObject({
      screenMs: 4000,
      recoverableMs: 2000,
      gaps: [{ startMs: 2000, endMs: 3980 }],
    });
    const accept = action("prefix", 2);
    const receipt = await request(accept);
    expect(receipt.state).toBe("prefix");
    expect(await request(accept)).toEqual(receipt);
    const saved = await get();
    expect(saved.takes).toHaveLength(1);
    expect(saved.takes[0]).toMatchObject({ mic: take.mic, system: take.system, cameraOffsetMs: 20 });
    expect(saved.warnings).toEqual(
      expect.arrayContaining(["studio_mic_interrupted", "studio_system_audio_gap", "studio_camera_partial"]),
    );
    expect(await get()).toEqual(saved);
  }, 60_000);

  it("reopens the last complete screen fragment separately from the camera after a Host crash", async () => {
    await writeFile(
      join(dirname(recording), "studio.clock.json"),
      JSON.stringify({ version: 1, screenStartedAtMs: project.captureStartedAt! + 300 }),
    );
    await init(320);
    await append(0);
    await append(1);
    const partial = Buffer.concat(parts).subarray(0, -200);
    await writeFile(recording, partial);
    await service.shutdown();
    restart();
    const get = async () => (await service.request("w", root, { action: "get", id: project.id }, human)).projects[0]!;
    project = await get();
    expect(project).toMatchObject({
      status: "failed",
      error: "studio_recording_interrupted",
      takes: [{ durationMs: 4000 }],
    });
    expect(await get()).toEqual(project);
    expect(await readFile(recording)).toEqual(partial);
    expect(await request({ ...scope(), action: "status" })).toMatchObject({
      screenMs: 4000,
      recoverableMs: 2000,
      gaps: [{ startMs: 2000, endMs: 3980 }],
    });
    expect((await request(action("prefix", 2))).state).toBe("prefix");
    const saved = await store.get(project.id);
    expect(saved.takes[0]?.cameraOffsetMs).toBe(20);
    expect(saved.status).toBe("ready");
    expect(saved.error).toBeUndefined();
    expect(saved.warnings).toEqual(expect.arrayContaining(["studio_camera_partial", "studio_recording_interrupted"]));
    expect((await store.get(project.id)).version).toBe(saved.version);
  });
});
