import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MediaStreamTicket,
  StudioAsset,
  StudioAssetList,
  type StudioRequest,
  StudioResult,
  studioRoute,
} from "@ramulus/core";
import { expect, it } from "vitest";
import { executeCommand } from "../application/commands.ts";
import { createHost } from "../host.ts";
import { createApp } from "../server.ts";
import { createControlledAdapter } from "../testing/controlled-adapter.ts";
import { speechRanges } from "./analysis.ts";
import { StudioService } from "./service.ts";
import { StudioStore } from "./store.ts";

it("treats silent PCM as weak evidence rather than an instruction to remove the screen", () => {
  expect(speechRanges(Buffer.alloc(32000))).toEqual([]);
});
function studioTestHost(dir: string) {
  const personalDir = join(dir, "personal");
  return createHost(
    {
      home: dir,
      dataDir: join(dir, "host"),
      personalDir,
      host: "127.0.0.1",
      port: 0,
      webDist: null,
      hostName: "Studio test",
    },
    {
      adapters: [createControlledAdapter("codex")],
      probeOnStart: false,
      nativeUsage: { enabled: false },
      env: { ...process.env, RAMULUS_VAULT_FILE_ONLY: "1" },
    },
  );
}

it("A16 applies version, lock, protection and schema checks at the Agent HTTP boundary", async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-agent-test-"));
  const host = studioTestHost(dir);
  try {
    const ws = host.repo.workspaces()[0]!;
    await host.executors.refresh();
    const created = await executeCommand(host, {
      type: "agent.create",
      commandId: "studio-guard-agent",
      workspaceId: ws.id,
      executor: "codex",
      model: null,
      effort: null,
      permissionMode: "auto",
      parentId: null,
      text: "Review the synthetic Studio project",
      mentions: [],
    });
    expect(created.status).toBe("accepted");
    const token = host.agentAccess.issueSessionToken(created.result!.agentId!);
    const app = createApp(host, { agentSocket: true });
    const store = new StudioStore(host.config.dataDir, ws.id, ws.path);
    const locked = { id: "anchor", take: "screen", startMs: 0, endMs: 800, rate: 1, locked: true };
    const next = { id: "active", take: "screen", startMs: 800, endMs: 6000, rate: 1 };
    const cover = {
      id: "mask",
      kind: "cover",
      origin: "manual",
      extent: "range",
      x: 0.4,
      y: 0.4,
      width: 0.4,
      height: 0.15,
      parts: [{ clipId: "active", fromMs: 2000, toMs: 4000 }],
    } as const;
    const initial = await store.save(
      {
        id: "vs-11111111-1111-4111-8111-111111111111",
        workspaceId: ws.id,
        title: "Studio validation",
        version: 0,
        status: "ready",
        updatedAt: 0,
        markers: [],
        warnings: [],
        speech: [],
        takes: [
          {
            id: "screen",
            screen: "synthetic.mp4",
            width: 1280,
            height: 720,
            durationMs: 6000,
            hasAudio: false,
            markers: [],
          },
        ],
        timeline: {
          schemaVersion: 2,
          clips: [locked, next],
          aspect: "16:9",
          fps: 30,
          effects: [{ ...cover, parts: [...cover.parts] }],
        },
      },
      true,
    );
    const { id, timeline, version } = await store.save({ ...initial, title: "Current" }, true);
    const send = (input: unknown) =>
      app.request(`http://localhost${studioRoute(ws.id)}?timelineV2=1&cursorEffects=1&fps120=1`, {
        method: "POST",
        headers: { authorization: `Ramulus-Agent ${token}`, "content-type": "application/json" },
        body: JSON.stringify(input),
      });
    const before = await store.get(id);
    expect((await send({ action: "get", id })).status).toBe(200);
    const write = { action: "save", id, version, timeline, operationId: "guard" };
    for (const [patch, status, code] of [
      [{ version: initial.version }, 409, "studio_version_conflict"],
      [{ timeline: { ...timeline, clips: [{ ...locked, caption: "Changed" }, next] } }, 409, "studio_locked"],
      [{ timeline: { ...timeline, effects: [] } }, 403, "studio_locked"],
      [
        { timeline: { ...timeline, effects: [{ ...cover, parts: [{ clipId: "active", fromMs: 4000, toMs: 4000 }] }] } },
        400,
        "studio_invalid_request",
      ],
      [{ timeline: { ...timeline, effects: [{ ...cover, kind: "unknown" }] } }, 400, "studio_invalid_request"],
    ] as const) {
      const response = await send({ ...write, ...patch });
      const body = await response.json();
      expect(body).toMatchObject({ error: { code } });
      expect(response.status).toBe(status);
      expect(await store.get(id)).toEqual(before);
    }
  } finally {
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

function assetRequests(app: ReturnType<typeof createApp>, url: string, token: string) {
  async function upload(name: string, file: Blob) {
    const body = new FormData();
    body.append("file", file, name);
    const response = await app.request(`http://localhost${url}/assets`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      body,
    });
    expect(response.status).toBe(201);
    return StudioAsset.parse(await response.json());
  }
  function preview(path: string) {
    return app.request(`http://localhost${url.replace("/studio", "")}/file-preview/ticket`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ path }),
    });
  }
  return { upload, preview };
}

it.runIf(process.env.RAMULUS_STUDIO_MEDIA === "1")(
  "streams a WebM ticket after a .bin promotion and legacy video repair",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-webm-"));
    const host = studioTestHost(dir);
    try {
      const app = createApp(host);
      const ws = host.repo.workspaces()[0]!;
      const url = studioRoute(ws.id);
      const { upload, preview } = assetRequests(app, url, host.token);
      const store = new StudioStore(host.config.dataDir, ws.id, ws.path);
      const file = join(dir, "source.webm");
      execFileSync(
        "ffmpeg",
        [
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "testsrc2=duration=0.5:size=160x90:rate=10",
          "-c:v",
          "libvpx",
          "-threads",
          "1",
          "-deadline",
          "realtime",
          file,
        ],
        { timeout: 10000 },
      );
      const source = new Uint8Array(readFileSync(file));
      const generic = await upload("source.bin", new Blob([source], { type: "application/octet-stream" }));
      expect(generic.kind).toBe("other");
      expect((await preview(generic.path)).status).toBe(400);
      const webm = new Blob([source], { type: "video/webm" });
      const promoted = await upload("source.bin", webm);
      expect(promoted).toMatchObject({ id: generic.id, kind: "video", mime: webm.type, width: 160, height: 90 });
      expect(await upload("again.webm", webm)).toEqual(promoted);
      async function checkPreview(path: string) {
        const response = await preview(path);
        expect(response.status).toBe(200);
        const ticket = MediaStreamTicket.parse(await response.json());
        expect(ticket).toMatchObject({ mime: webm.type, size: source.length });
        const stream = await app.request(`http://localhost${ticket.path}`, { headers: { range: "bytes=0-31" } });
        expect(stream.status).toBe(206);
        expect(stream.headers.get("content-type")).toBe(webm.type);
        expect(new Uint8Array(await stream.arrayBuffer())).toEqual(source.slice(0, 32));
      }
      await checkPreview(promoted.path);

      // Reproduce the old Host's video metadata pointing at the original .bin.
      const legacy = { ...promoted, name: generic.name, path: generic.path };
      writeFileSync(join(store.libraryRoot, generic.id, "asset.json"), JSON.stringify(legacy));
      const listed = await app.request(`http://localhost${url}/assets`, {
        headers: { authorization: `Bearer ${host.token}` },
      });
      expect(StudioAssetList.parse(await listed.json()).assets).toEqual([legacy]);
      const repaired = await upload("restored.webm", webm);
      expect(repaired.id).toBe(generic.id);
      await checkPreview(repaired.path);
      expect(await store.listAssets()).toEqual([repaired]);
      for (const path of [generic.path, promoted.path]) {
        expect(new Uint8Array(readFileSync(await store.asset(path)))).toEqual(source);
      }
    } finally {
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30000,
);

it.runIf(process.env.RAMULUS_STUDIO_MEDIA === "1")(
  "routes a real workspace import through the Host, enforces revision and source scope, renders a playable version",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-test-"));
    const host = studioTestHost(dir);
    try {
      const app = createApp(host);
      const ws = host.repo.workspaces()[0]!;
      const url = studioRoute(ws.id);
      function post(input: StudioRequest) {
        return app.request(`http://localhost${url}`, {
          method: "POST",
          headers: { authorization: `Bearer ${host.token}`, "content-type": "application/json" },
          body: JSON.stringify(input),
        });
      }
      async function request(input: StudioRequest) {
        const res = await post(input);
        const body = await res.json();
        expect(res.status, JSON.stringify(body).slice(0, 350)).toBe(200);
        return StudioResult.parse(body).projects[0]!;
      }
      const { upload, preview } = assetRequests(app, url, host.token);
      const assetBytes = new Uint8Array([
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 82, 0, 0, 0, 1, 0, 0, 0, 0, 1,
      ]);
      const asset = await upload("library.png", new Blob([assetBytes], { type: "image/png" }));
      expect(
        StudioAssetList.parse(
          await (
            await app.request(`http://localhost${url}/assets`, {
              headers: { authorization: `Bearer ${host.token}` },
            })
          ).json(),
        ).assets,
      ).toEqual([expect.objectContaining({ id: asset.id })]);
      expect((await preview(asset.path)).status).toBe(200);
      expect(
        (
          await app.request(`http://localhost${url}/assets/${asset.id}`, {
            method: "DELETE",
            headers: { authorization: `Bearer ${host.token}` },
          })
        ).status,
      ).toBe(204);
      const outside = join(dir, "private.mov");
      writeFileSync(outside, "private");
      symlinkSync(outside, join(ws.path, "escape.mov"));
      expect((await post({ action: "import", screen: "escape.mov" })).status).toBe(403);
      expect((await post({ action: "import", screen: "../private.mov" })).status).toBe(400);
      execFileSync("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=duration=2:size=320x180:rate=30",
        "-f",
        "lavfi",
        "-i",
        "sine=duration=2",
        "-c:v",
        "libx264",
        "-c:a",
        "aac",
        join(ws.path, "source.mp4"),
      ]);
      const source = new Uint8Array(readFileSync(join(ws.path, "source.mp4")));
      const generic = await upload("source.bin", new Blob([source], { type: "application/octet-stream" }));
      expect(generic.kind).toBe("other");
      const mp4 = new Blob([source], { type: "video/mp4" });
      const video = await upload("source.mp4", mp4);
      expect(video).toMatchObject({
        id: generic.id,
        kind: "video",
        mime: "video/mp4",
        width: 320,
        height: 180,
        hasAudio: true,
      });
      expect(video.durationMs).toBeGreaterThanOrEqual(1990);
      expect(await upload("again.mp4", mp4)).toEqual(video);
      expect(await (await preview(video.path)).json()).toMatchObject({ mime: "video/mp4", size: source.length });
      const p = await request({ action: "import", screen: "source.mp4" });
      expect(p.takes[0]?.durationMs).toBeGreaterThanOrEqual(1990);
      const { id } = p;
      const timeline = { ...p.timeline, aspect: "source" as const };
      const v = await request({ action: "save", id, version: p.version, timeline });
      expect((await post({ action: "save", id, version: p.version, timeline })).status).toBe(409);
      expect((await request({ action: "get", id, version: p.version })).timeline.aspect).toBe("16:9");
      const render = { action: "render" as const, id, version: v.version, timeline };
      const running = await request(render);
      expect(running.status).toBe("processing");
      expect((await post(render)).status).toBe(409);
      let result = running;
      for (let i = 0; i < 120 && result.status === "processing"; i++) {
        await new Promise((r) => setTimeout(r, 250));
        result = await request({ action: "get", id });
      }
      expect(result.error).toBeUndefined();
      expect(result.outputs?.master).toBeTruthy();
      const outputPath = join(host.config.dataDir, "studio-media");
      expect(existsSync(outputPath)).toBe(true);
      expect(result.outputs!.master.startsWith(".ramulus-studio/")).toBe(true);
      expect(existsSync(join(ws.path, "Video Studio", id))).toBe(false);
      const ticketResponse = await app.request(`http://localhost/api/workspaces/${ws.id}/file-preview/ticket`, {
        method: "POST",
        headers: { authorization: `Bearer ${host.token}`, "content-type": "application/json" },
        body: JSON.stringify({ path: result.outputs!.master }),
      });
      expect(ticketResponse.status).toBe(200);
      const ticket = (await ticketResponse.json()) as { path: string; size: number };
      expect(ticket.size).toBeGreaterThan(0);
      const streamResponse = await app.request(`http://localhost${ticket.path}`, {
        headers: { range: "bytes=0-31" },
      });
      expect(streamResponse.status).toBe(206);
      expect((await streamResponse.arrayBuffer()).byteLength).toBe(32);
      expect(
        execFileSync(
          "ffprobe",
          [
            "-v",
            "error",
            "-show_entries",
            "stream=codec_type",
            await new StudioStore(host.config.dataDir, ws.id, ws.path).asset(result.outputs!.master),
          ],
          { encoding: "utf8" },
        ),
      ).toContain("codec_type=audio");
    } finally {
      await host.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  60000,
);

it("validates the declared media type even when the library already contains identical bytes", async () => {
  const root = mkdtempSync(join(tmpdir(), "studio-types-"));
  const service = new StudioService({ config: { dataDir: root } } as never);
  try {
    const invalid = new Uint8Array([1, 2, 3, 4]).buffer;
    const generic = await service.importAsset("w", root, "data.bin", "application/octet-stream", invalid);
    await expect(service.importAsset("w", root, "fake.png", "image/png", invalid)).rejects.toMatchObject({
      status: 400,
      code: "studio_invalid_media",
    });
    const png = new Uint8Array(
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      ),
    );
    const image = await service.importAsset("w", root, "image.png", "image/png", png.buffer);
    await expect(service.importAsset("w", root, "wrong.jpg", "image/jpeg", png.buffer)).rejects.toMatchObject({
      code: "studio_invalid_media",
    });
    expect(await service.importAsset("w", root, "alias.bin", "application/octet-stream", png.buffer)).toEqual(image);
    expect((await service.listAssets("w", root)).map((asset) => asset.id).sort()).toEqual(
      [generic.id, image.id].sort(),
    );
  } finally {
    await service.shutdown();
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps imported materials in the Host-level Studio library and protects referenced assets", async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-asset-test-"));
  const root = join(dir, "workspace");
  const dataDir = join(dir, "host");
  const store = new StudioStore(dataDir, "w", root);
  const siblingWorktreeStore = new StudioStore(dataDir, "w", join(dir, "other-worktree"));
  expect(siblingWorktreeStore.directory).toBe(store.directory);
  expect(siblingWorktreeStore.mediaRoot).toBe(store.mediaRoot);
  const service = new StudioService({ config: { dataDir } } as never);
  const project: import("@ramulus/core").StudioProject = {
    id: "vs-11111111-1111-4111-8111-111111111111",
    workspaceId: "w",
    title: "Asset test",
    status: "ready",
    version: 0,
    updatedAt: 1,
    markers: [],
    takes: [],
    timeline: { clips: [], fps: 30, aspect: "source" },
    speech: [],
    warnings: [],
  };
  try {
    await store.save(project);
    const image = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 82, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const asset = await service.importAsset("w", root, "screen.png", "image/png", image.buffer);
    expect((await service.importAsset("w", root, "renamed.png", "image/png", image.buffer)).id).toBe(asset.id);
    expect(asset.path).toMatch(/^\.ramulus-studio\/library\/sa-[a-f0-9-]{36}\/screen\.png$/);
    expect(await store.asset(asset.path)).toContain(join("host", "studio-assets", asset.id, "screen.png"));
    expect((await service.listAssets("w", root))[0]).toMatchObject({ id: asset.id, referencedBy: 0, kind: "image" });

    await store.save({ ...project, outputs: { master: asset.path } });
    expect((await service.listAssets("w", root))[0]?.referencedBy).toBe(1);
    await expect(service.deleteAsset("w", root, asset.id)).rejects.toMatchObject({ code: "studio_asset_in_use" });

    await store.save(project);
    // After a timeline upgrade the rollback copy can be the last reference.
    const backup = join(store.directory, project.id, "legacy-v0.json");
    writeFileSync(backup, JSON.stringify({ ...project, outputs: { master: asset.path } }));
    expect((await service.listAssets("w", root))[0]?.referencedBy).toBe(1);
    await expect(service.deleteAsset("w", root, asset.id)).rejects.toMatchObject({ code: "studio_asset_in_use" });
    writeFileSync(backup, "{");
    await expect(service.deleteAsset("w", root, asset.id)).rejects.toThrow();
    expect(await store.asset(asset.path)).toContain(asset.id);
    rmSync(backup);
    await service.deleteAsset("w", root, asset.id);
    expect(await service.listAssets("w", root)).toEqual([]);
  } finally {
    await service.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
