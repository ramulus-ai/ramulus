import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { link, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { binaryFilePreview } from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { StudioAssetIndex } from "./asset-index.ts";
import { StudioStore } from "./store.ts";
import { readStudioUpload, STUDIO_UPLOAD_LIMIT } from "./upload.ts";

const reads = vi.hoisted(() => ({ revisions: 0, assets: 0, media: 0, writers: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    createWriteStream: (...args: Parameters<typeof fs.createWriteStream>) => {
      const writer = fs.createWriteStream(...args);
      reads.writers++;
      writer.once("close", () => {
        reads.writers--;
      });
      return writer;
    },
  };
});
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...fs,
    link: vi.fn(fs.link),
    rename: vi.fn(fs.rename),
    open: (...args: Parameters<typeof fs.open>) => {
      if (String(args[0]).endsWith("movie.mp4")) reads.media++;
      return fs.open(...args);
    },
    readFile: (path: string, encoding: "utf8") => {
      if (path.endsWith("asset.json")) reads.assets++;
      if (/(?:current|v\d+)\.json$/.test(path)) reads.revisions++;
      return fs.readFile(path, encoding);
    },
  };
});

const dirs: string[] = [];
afterEach(async () => {
  vi.mocked(link).mockReset();
  vi.mocked(rename).mockReset();
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "studio-assets-"));
  dirs.push(root);
  const index = new StudioAssetIndex();
  const store = new StudioStore(root, "workspace", root, index);
  return { root, index, store };
}

const input = {
  name: "movie.mp4",
  mime: "video/mp4",
  kind: "video" as const,
  bytes: Buffer.from("synthetic video"),
};
const videoDetails = { width: 160, height: 90, durationMs: 500, hasAudio: false };

function upload(raw: Buffer, step: number, signal?: AbortSignal) {
  let offset = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= raw.length) controller.close();
      else {
        controller.enqueue(raw.subarray(offset, offset + step));
        offset += step;
      }
    },
  });
  return new Request("http://example.invalid/studio/assets", {
    method: "POST",
    headers: { "content-type": 'multipart/form-data; boundary="studio"' },
    signal: signal ?? null,
    body,
    duplex: "half",
  } as RequestInit);
}

const prefix = Buffer.from(
  '--studio\r\nContent-Disposition: form-data; name="extra"\r\n\r\nignore\r\n--studio\r\nContent-Disposition: form-data; name="file"; filename="片段.mp4"\r\nContent-Type: video/mp4\r\n\r\n',
);
const suffix = Buffer.from("\r\n--studio--\r\n");

it.each([1, 7, 65536])("streams multipart with split boundaries and binary content in %i byte chunks", async (step) => {
  const { store } = await fixture();
  const payload = Buffer.concat([Buffer.from([0, 255]), Buffer.from("\r\n--studioX\r\n--studio--Y\r\n"), input.bytes]);
  const source = await readStudioUpload(upload(Buffer.concat([prefix, payload, suffix]), step));
  expect(source.name).toBe("片段.mp4");
  expect(source.mime).toBe("video/mp4");
  const inspect = vi.fn(async (file: string) => {
    expect((await readFile(file)).equals(payload)).toBe(true);
    return videoDetails;
  });
  const asset = await store.createAsset({ ...input, ...source, inspect });
  expect(asset.sha256).toBe(createHash("sha256").update(payload).digest("hex"));
  expect((await readFile(await store.asset(asset.path))).equals(payload)).toBe(true);
  const repeated = await store.createAsset({ ...input, bytes: payload, inspect });
  expect(repeated.id).toBe(asset.id);
  expect(inspect).toHaveBeenCalledOnce();
  expect(await readdir(store.libraryRoot)).toEqual([asset.id]);
});

it("accepts the SDK's multipart encoding with or without the final CRLF", async () => {
  const form = new FormData();
  form.append("file", new Blob([input.bytes], { type: input.mime }), input.name);
  const request = new Request("http://example.invalid/studio/assets", { method: "POST", body: form });
  for (const body of [request, upload(Buffer.concat([prefix, input.bytes, suffix.subarray(0, -2)]), 1)]) {
    const { bytes } = await readStudioUpload(body);
    const chunks = [];
    for await (const chunk of bytes) chunks.push(chunk);
    expect(Buffer.concat(chunks)).toEqual(input.bytes);
    expect(body.body?.locked).toBe(false);
  }
});

it("rejects truncated, oversized, cancelled and failed uploads without leaving staging files", async () => {
  const { store } = await fixture();
  const partial = await readStudioUpload(upload(Buffer.concat([prefix, input.bytes]), 5));
  await expect(store.createAsset({ ...input, ...partial })).rejects.toMatchObject({ status: 400 });
  const large = upload(prefix, 16);
  large.headers.set("content-length", String(STUDIO_UPLOAD_LIMIT + 1));
  await expect(readStudioUpload(large)).rejects.toMatchObject({ status: 413 });
  const controller = new AbortController();
  async function* interrupted() {
    yield Buffer.alloc(256 * 1024);
    controller.abort();
    yield input.bytes;
  }
  await expect(store.createAsset({ ...input, bytes: interrupted(), signal: controller.signal })).rejects.toThrow();
  expect(reads.writers).toBe(0);
  const full = Object.assign(new Error("disk full"), { code: "ENOSPC" });
  await expect(
    store.createAsset({
      ...input,
      inspect: async () => {
        throw full;
      },
    }),
  ).rejects.toBe(full);
  expect(await readdir(store.libraryRoot)).toEqual([]);
});

it("publishes only one directory across simultaneous imports and recovers committed metadata on restart", async () => {
  const { root, store } = await fixture();
  const inspect = vi.fn(async () => videoDetails);
  const assets = await Promise.all([
    store.createAsset({ ...input, inspect }),
    store.createAsset({ ...input, inspect }),
  ]);
  expect(assets[0].id).toBe(assets[1].id);
  expect(inspect).toHaveBeenCalledOnce();
  const stale = join(store.libraryRoot, ".import-2147483647-11111111-1111-4111-8111-111111111111");
  await mkdir(stale);
  await writeFile(join(stale, "partial"), "partial");
  const reopened = new StudioStore(root, "other", root);
  expect((await reopened.listAssets())[0]).toMatchObject(assets[0]);
  expect(existsSync(stale)).toBe(false);
  expect(await readdir(store.libraryRoot)).toEqual([assets[0].id]);
});

const genericInput = { ...input, kind: "other" as const, mime: "application/octet-stream", inspect: async () => ({}) };

it.each([
  ["original.mp4", "original.mp4"],
  ["upload.bin", input.name],
])("promotes a generic %s to video once and keeps saved paths", async (name, expectedName) => {
  const { root, store } = await fixture();
  const original = await store.createAsset({ ...genericInput, name });
  const path = await store.asset(original.path);
  const before = await stat(path, { bigint: true });
  const project = join(store.directory, "first");
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "v1.json"), JSON.stringify({ screen: original.path }));
  const details = { width: 640, height: 360, durationMs: 1789, hasAudio: false };
  const inspect = vi.fn(async () => details);
  const video = { ...input, inspect };
  reads.media = 0;
  const [promoted, repeated] = await Promise.all([store.createAsset(video), store.createAsset(video)]);
  expect(promoted).toEqual({
    ...original,
    ...details,
    kind: "video",
    mime: input.mime,
    name: expectedName,
    path: original.path.replace(name, expectedName),
    referencedBy: 1,
  });
  expect(repeated).toEqual(promoted);
  expect(binaryFilePreview(promoted.path)?.kind).toBe("video");
  expect(await store.createAsset(genericInput)).toEqual(promoted);
  expect(await store.listAssets()).toEqual([promoted]);
  expect(reads.media).toBe(0);
  const reopened = new StudioStore(root, "other", root);
  expect(await reopened.listAssets()).toEqual([promoted]);
  expect(await reopened.createAsset(video)).toEqual(promoted);
  expect(inspect).toHaveBeenCalledOnce();
  expect(await readdir(store.libraryRoot)).toEqual([original.id]);
  for (const ref of [original.path, promoted.path]) {
    const file = await reopened.asset(ref);
    const after = await stat(file, { bigint: true });
    expect([after.dev, after.ino, after.mtimeNs]).toEqual([before.dev, before.ino, before.mtimeNs]);
    expect(await readFile(file)).toEqual(input.bytes);
  }
  await expect(reopened.removeAsset(original.id)).rejects.toMatchObject({ code: "studio_asset_in_use" });
});

const webm = { ...input, name: "clip.bin", mime: "video/webm" };

it.each(["video/webm", "video/quicktime", "video/x-matroska", "video/ogg", "video/mp4"])(
  "gives a generic upload a previewable path for %s without a filename hint",
  async (mime) => {
    const { store } = await fixture();
    const original = await store.createAsset({ ...genericInput, name: webm.name });
    const inspect = vi.fn(async () => videoDetails);
    const promoted = await store.createAsset({ ...webm, mime, inspect });
    expect(promoted).toMatchObject({ id: original.id, importedAt: original.importedAt, kind: "video", mime });
    expect(binaryFilePreview(promoted.path)).toMatchObject({ kind: "video", mime });
    expect(await readFile(await store.asset(original.path))).toEqual(input.bytes);
    expect(await readFile(await store.asset(promoted.path))).toEqual(input.bytes);
    expect(await store.createAsset({ ...webm, mime, inspect })).toEqual(promoted);
    expect(inspect).toHaveBeenCalledOnce();
  },
);

it("repairs a legacy WebM path after reopening and preserves the shared original without hard links", async () => {
  const { root, store } = await fixture();
  const original = await store.createAsset({ ...genericInput, name: webm.name });
  const dir = join(store.libraryRoot, original.id);
  const legacy = { ...original, ...videoDetails, kind: "video", mime: webm.mime };
  await writeFile(join(dir, "asset.json"), JSON.stringify(legacy));
  const project = join(store.directory, "other-project");
  await mkdir(project, { recursive: true });
  await writeFile(join(project, "v1.json"), JSON.stringify({ screen: original.path }));
  const reopened = new StudioStore(root, "other", root);
  const inspect = vi.fn(async () => videoDetails);
  const upload = { ...webm, name: "fixed.webm", inspect };
  vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("no hard links"), { code: "ENOTSUP" }));
  const [fixed, retry] = await Promise.all([reopened.createAsset(upload), reopened.createAsset(upload)]);
  expect(fixed).toMatchObject({ id: original.id, name: upload.name, referencedBy: 1, mime: webm.mime });
  expect(retry).toEqual(fixed);
  expect(inspect).toHaveBeenCalledOnce();
  expect(binaryFilePreview(fixed.path)?.mime).toBe(webm.mime);
  for (const path of [original.path, fixed.path]) expect(await readFile(await store.asset(path))).toEqual(input.bytes);
  expect(await readdir(store.libraryRoot)).toEqual([original.id]);
  expect(await new StudioStore(root, "third", root).listAssets()).toEqual([fixed]);
  await expect(reopened.removeAsset(original.id)).rejects.toMatchObject({ code: "studio_asset_in_use" });
});

it("keeps an occupied preview name intact when retrying on a volume without hard links", async () => {
  const { root, store } = await fixture();
  const original = await store.createAsset({ ...genericInput, name: webm.name });
  const occupied = join(store.libraryRoot, original.id, "saved.webm");
  await writeFile(occupied, "unrelated saved content");
  vi.mocked(link).mockRejectedValueOnce(Object.assign(new Error("no hard links"), { code: "ENOTSUP" }));
  const reopened = new StudioStore(root, "other", root);
  const repaired = await reopened.createAsset({ ...webm, name: "saved.webm", inspect: async () => videoDetails });
  expect(repaired.id).toBe(original.id);
  expect(binaryFilePreview(repaired.path)?.mime).toBe(webm.mime);
  expect(await readFile(occupied, "utf8")).toBe("unrelated saved content");
  expect(await readFile(await store.asset(repaired.path))).toEqual(input.bytes);
  expect(await store.listAssets()).toEqual([repaired]);
});

it.each([false, true])(
  "reuses a moved WebM after a Host crash before metadata commit (occupied name: %s)",
  async (occupied) => {
    const { root, store } = await fixture();
    const original = await store.createAsset({ ...genericInput, name: webm.name });
    const dir = join(store.libraryRoot, original.id);
    const name = "take.webm";
    const unrelated = Buffer.alloc(webm.bytes.length, 7);
    if (occupied) await writeFile(join(dir, name), unrelated);
    // Stop inside the actual publication path, without unwinding its cleanup.
    const child = spawnSync(process.execPath, ["--input-type=module", "-"], {
      input: `
      import fs from "node:fs/promises";
      import { writeSync } from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { basename, dirname } from "node:path";
      import { StudioStore } from ${JSON.stringify(new URL("./store.ts", import.meta.url).href)};
      const { root, dir, name, details, data } = ${JSON.stringify({
        root,
        dir,
        name,
        details: videoDetails,
        data: webm.bytes.toString("base64"),
      })};
      fs.link = async () => { throw Object.assign(new Error("no hard links"), { code: "ENOTSUP" }); };
      const rename = fs.rename;
      fs.rename = async (from, to) => {
        await rename(from, to);
        if (dirname(to) === dir && basename(to) !== "asset.json") {
          writeSync(1, basename(to));
          process.kill(process.pid, "SIGKILL");
        }
      };
      syncBuiltinESMExports();
      await new StudioStore(root, "workspace", root).createAsset({
        name, kind: "video", mime: "video/webm", bytes: Buffer.from(data, "base64"), inspect: async () => details,
      });
    `,
      encoding: "utf8",
      timeout: 10000,
      killSignal: "SIGKILL",
      env: { HOME: root, USERPROFILE: root, TMPDIR: root, TEMP: root, TMP: root, SystemRoot: process.env.SystemRoot },
    });
    expect(child.error).toBeUndefined();
    expect(child.stdout, child.stderr).toMatch(/\.webm$/);
    if (process.platform !== "win32") expect(child.signal).toBe("SIGKILL");
    else expect(child.status).not.toBe(0);
    const moved = child.stdout;
    if (occupied) expect(moved).toBe(`preview-${original.sha256}.webm`);
    const file = join(dir, moved);
    const before = await stat(file, { bigint: true });
    expect(await readFile(file)).toEqual(webm.bytes);
    const reopened = new StudioStore(root, "other", root);
    expect(await reopened.listAssets()).toEqual([original]);
    expect(await readdir(store.libraryRoot)).toEqual([original.id]);
    vi.mocked(link).mockRejectedValue(Object.assign(new Error("no hard links"), { code: "EPERM" }));
    const retry = { ...webm, name: "renamed.webm", inspect: async () => videoDetails };
    const promoted = await reopened.createAsset(retry);
    expect(promoted).toMatchObject({ id: original.id, kind: "video", name: moved, mime: webm.mime });
    expect(vi.mocked(link)).not.toHaveBeenCalled();
    const after = await stat(await reopened.asset(promoted.path), { bigint: true });
    expect([after.ino, after.mtimeNs]).toEqual([before.ino, before.mtimeNs]);
    expect(await readFile(await reopened.asset(original.path))).toEqual(webm.bytes);
    if (occupied) expect(await readFile(join(dir, name))).toEqual(unrelated);
    expect((await readdir(dir)).sort()).toEqual(
      ["asset.json", original.name, moved, ...(occupied ? [name] : [])].sort(),
    );
    expect(await new StudioStore(root, "third", root).createAsset(retry)).toEqual(promoted);
  },
  20000,
);

it("rejects equal-size collisions and keeps a verified preview on metadata failure", async () => {
  const { root, store } = await fixture();
  const original = await store.createAsset({ ...genericInput, name: webm.name });
  const dir = join(store.libraryRoot, original.id);
  const key = `preview-${original.sha256}`;
  const wrong = Buffer.alloc(webm.bytes.length, 0x65);
  const upload = { ...webm, name: "taken.webm", inspect: async () => videoDetails };
  const occupied = [upload.name, `${key}.webm`];
  for (const name of occupied) await writeFile(join(dir, name), wrong);
  vi.mocked(link).mockRejectedValue(Object.assign(new Error("no hard links"), { code: "ENOTSUP" }));
  const promoted = await store.createAsset(upload);
  expect(promoted.name).toBe(`${key}-1.webm`);
  const path = await store.asset(promoted.path);
  expect(await readFile(path)).toEqual(webm.bytes);
  for (const name of occupied) expect(await readFile(join(dir, name))).toEqual(wrong);

  // Reopen with the last committed metadata. Losing the next metadata
  // write must never roll back a file that was already there.
  await writeFile(join(dir, "asset.json"), JSON.stringify(original));
  const reopened = new StudioStore(root, "other", root);
  const failure = Object.assign(new Error("metadata failure"), { code: "EIO" });
  vi.mocked(rename).mockRejectedValueOnce(failure);
  await expect(reopened.createAsset(upload)).rejects.toBe(failure);
  expect(await reopened.listAssets()).toEqual([original]);
  expect(await readFile(path)).toEqual(webm.bytes);
  expect(await reopened.createAsset(upload)).toEqual(promoted);
  expect(vi.mocked(link)).toHaveBeenCalledOnce();
});

it("reuses the probed container when the same upload repeats a wrong video MIME and suffix", async () => {
  const { root, store } = await fixture();
  const inspect = vi.fn(async () => ({ ...videoDetails, previewMime: webm.mime }));
  const fresh = await store.createAsset({ ...input, inspect });
  expect(fresh.mime).toBe(webm.mime);
  expect(binaryFilePreview(fresh.path)?.mime).toBe(webm.mime);
  expect(await readFile(await store.asset(fresh.path))).toEqual(input.bytes);
  expect(await store.createAsset({ ...input, inspect })).toEqual(fresh);
  expect(await new StudioStore(root, "other", root).createAsset({ ...input, inspect })).toEqual(fresh);
  expect(await store.createAsset({ ...webm, inspect })).toEqual(fresh);
  expect(inspect).toHaveBeenCalledOnce();
});

it.each([{ durationMs: 0 }, { mime: input.mime }])(
  "rechecks and repairs stale video metadata %j without changing the preview path",
  async (stale) => {
    const { root, store } = await fixture();
    const original = await store.createAsset({ ...webm, name: "clip.webm", ...videoDetails });
    const meta = join(store.libraryRoot, original.id, "asset.json");
    await writeFile(meta, JSON.stringify({ ...original, ...stale }));
    const reopened = new StudioStore(root, "other", root);
    const inspect = vi.fn(async () => ({ ...videoDetails, previewMime: webm.mime }));
    expect(await reopened.createAsset({ ...input, inspect })).toEqual(original);
    expect(await reopened.createAsset({ ...input, inspect })).toEqual(original);
    expect(inspect).toHaveBeenCalledOnce();
    expect(JSON.parse(await readFile(meta, "utf8"))).toEqual(original);
  },
);

it("rolls back a cancelled preview publication without hard links before a queued import succeeds", async () => {
  const { root, store, index } = await fixture();
  const original = await store.createAsset({ ...genericInput, name: webm.name });
  const other = new StudioStore(root, "other", root, index);
  const controller = new AbortController();
  const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(link).mockRejectedValue(Object.assign(new Error("no hard links"), { code: "EPERM" }));
  let queued!: Promise<Awaited<ReturnType<StudioStore["createAsset"]>>>;
  const upload = { ...webm, inspect: async () => videoDetails };
  vi.mocked(rename).mockImplementationOnce(async (from, to) => {
    await fs.rename(from, to);
    queued = other.createAsset({ ...upload, name: "winner.webm" });
    controller.abort();
  });
  await expect(store.createAsset({ ...upload, signal: controller.signal })).rejects.toMatchObject({
    name: "AbortError",
  });
  const winner = await queued;
  expect(winner).toMatchObject({ id: original.id, name: "winner.webm" });
  expect(await store.listAssets()).toEqual([winner]);
  expect((await readdir(join(store.libraryRoot, original.id))).sort()).toEqual(["asset.json", webm.name, winner.name]);
  expect(await readdir(store.libraryRoot)).toEqual([original.id]);
  for (const path of [original.path, winner.path]) expect(await readFile(await store.asset(path))).toEqual(input.bytes);
});

it("leaves generic metadata intact when the original changes during video inspection", async () => {
  const { store } = await fixture();
  const original = await store.createAsset(genericInput);
  const path = await store.asset(original.path);
  const changed = Buffer.alloc(input.bytes.length, 7);
  await expect(
    store.createAsset({
      ...input,
      async inspect() {
        await writeFile(`${path}.new`, changed);
        await rename(`${path}.new`, path);
        return { width: 640, height: 360, durationMs: 1789, hasAudio: true };
      },
    }),
  ).rejects.toMatchObject({ code: "studio_busy" });
  expect(await store.listAssets()).toEqual([original]);
  expect(await readFile(path)).toEqual(changed);
  expect(await readdir(store.libraryRoot)).toEqual([original.id]);
});

it.each(["warm", "reopened"])("rejects equal-length media replacements with a %s catalog", async (state) => {
  const { root, store } = await fixture();
  const inspect = vi.fn(async () => ({ durationMs: 1234 }));
  const first = await store.createAsset({ ...input, inspect });
  const path = await store.asset(first.path);
  const { mtime } = await stat(path);
  const changed = Buffer.alloc(input.bytes.length, 7);
  await writeFile(`${path}.new`, changed);
  await utimes(`${path}.new`, mtime, mtime);
  await rename(`${path}.new`, path);
  const current = state === "warm" ? store : new StudioStore(root, "other", root);
  const fresh = await current.createAsset({ ...input, inspect });
  expect(fresh.id).not.toBe(first.id);
  expect(inspect).toHaveBeenCalledTimes(2);
  expect(await readFile(await current.asset(fresh.path))).toEqual(input.bytes);
  expect(await readFile(path)).toEqual(changed);
  expect((await current.listAssets()).map((a) => a.id).sort()).toEqual([first.id, fresh.id].sort());
});

it("verifies the actual file once per version and retains the result across library refreshes", async () => {
  const { root, store } = await fixture();
  const first = await store.createAsset(input);
  const path = await store.asset(first.path);
  const reopened = new StudioStore(root, "other", root);
  reads.media = 0;
  for (const expected of [1, 2]) {
    if (expected === 2) {
      await writeFile(`${path}.new`, input.bytes);
      await rename(`${path}.new`, path);
    }
    expect((await reopened.createAsset(input)).id).toBe(first.id);
    await reopened.listAssets();
    expect((await reopened.createAsset(input)).id).toBe(first.id);
    expect(reads.media).toBe(expected);
  }
});

it("cleans cancelled publications while a different import is still probing", async () => {
  const { store } = await fixture();
  await store.listAssets();
  let unblock!: () => void;
  const gate = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const inspect = vi.fn(async () => {
    await gate;
    return {};
  });
  const first = store.createAsset({ ...input, inspect });
  try {
    await vi.waitFor(() => expect(inspect).toHaveBeenCalledOnce());
    const controller = new AbortController();
    const second = store.createAsset({ ...input, signal: controller.signal });
    await vi.waitFor(async () => expect(await readdir(store.libraryRoot)).toHaveLength(2));
    controller.abort();
    await expect(second).rejects.toMatchObject({ name: "AbortError" });
    expect(await readdir(store.libraryRoot)).toHaveLength(1);
  } finally {
    unblock();
    await first;
  }
});

it("protects readable path aliases across active holds, old revisions and a rebuilt catalog", async () => {
  const { root, store, index } = await fixture();
  const other = new StudioStore(root, "other", root, index);
  const asset = await store.createAsset(input);
  const alias = asset.path.replace("/library/", "/library///");
  expect(await store.asset(alias)).toBe(await store.asset(asset.path));
  const release = store.holdAssets({ wallpaper: alias });
  await expect(other.removeAsset(asset.id)).rejects.toMatchObject({ code: "studio_asset_in_use" });
  release();
  const dir = join(store.directory, "first");
  await mkdir(dir, { recursive: true });
  const revision = join(dir, "v1.json");
  await writeFile(join(dir, "current.json"), "{}");
  await writeFile(revision, JSON.stringify({ wallpaper: alias }));
  const rebuilt = new StudioStore(root, "other", root);
  expect((await rebuilt.listAssets())[0]?.referencedBy).toBe(1);
  await expect(rebuilt.removeAsset(asset.id)).rejects.toMatchObject({ code: "studio_asset_in_use" });
  const windows = asset.path.replace("/library/", "/library\\").replace(`${asset.id}/`, `${asset.id}\\`);
  expect(store.virtualFile(windows)).toEqual(store.virtualFile(asset.path));
  await writeFile(revision, JSON.stringify({ wallpaper: windows }));
  await expect(other.removeAsset(asset.id)).rejects.toMatchObject({ code: "studio_asset_in_use" });
  expect(await readFile(await store.asset(asset.path))).toEqual(input.bytes);
  await writeFile(revision, "{}");
  await other.removeAsset(asset.id);
  expect(await store.listAssets()).toEqual([]);
});

it("reuses a rebuildable digest and reference index over two projects with 100 prior versions each", async () => {
  const { root, store, index } = await fixture();
  const asset = await store.createAsset(input);
  const files: string[] = [];
  for (const id of ["first", "second"]) {
    const path = join(store.directory, id);
    await mkdir(path, { recursive: true });
    for (let i = 0; i < 100; i++) {
      const file = join(path, `v${i}.json`);
      await writeFile(file, JSON.stringify({ version: i, wallpaper: i === 7 ? asset.path : undefined }));
      if (i === 7) files.push(file);
    }
    await writeFile(join(path, "current.json"), "{}");
  }
  const other = new StudioStore(root, "other", root, index);
  reads.media = reads.assets = reads.revisions = 0;
  for (let i = 0; i < 20; i++) {
    const hit = await other.createAsset(input);
    expect(hit).toMatchObject({ id: asset.id, referencedBy: 2 });
  }
  expect(reads.revisions).toBe(202);
  expect(reads.media).toBe(0);
  expect(reads.assets).toBeLessThanOrEqual(1);
  await expect(other.removeAsset(asset.id)).rejects.toMatchObject({ code: "studio_asset_in_use" });
  const rebuilt = new StudioStore(root, "other", root);
  expect((await rebuilt.listAssets())[0]?.referencedBy).toBe(2);
  for (const file of files) await writeFile(file, "{}");
  const release = store.holdAssets({ wallpaper: asset.path });
  await expect(other.removeAsset(asset.id)).rejects.toMatchObject({ code: "studio_asset_in_use" });
  release();
  await writeFile(files[0]!, "{");
  expect(await other.listAssets()).toHaveLength(1);
  await expect(other.removeAsset(asset.id)).rejects.toMatchObject({ code: "studio_asset_in_use" });
  await writeFile(files[0]!, "{}");
  await other.removeAsset(asset.id);
  expect(await store.listAssets()).toEqual([]);
});
