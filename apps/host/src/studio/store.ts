import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  statfs,
  writeFile,
} from "node:fs/promises";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  binaryFilePreview,
  StudioAsset,
  type StudioMix,
  StudioProject,
  type StudioTake,
  studioMixRegions,
  studioNeedsUpgrade,
} from "@ramulus/core";
import { ZodError } from "zod";
import { FileAccessError, resolveInside, resolveMutationTarget } from "../workspace/files.ts";
import { assetVersion, StudioAssetIndex, verifiedVersion } from "./asset-index.ts";
import type { SelectedTracks } from "./input.ts";

export const STUDIO_MEDIA_PREFIX = ".ramulus-studio";
const STUDIO_LIBRARY_SEGMENT = "library";

type AssetInspection = Pick<StudioAsset, "width" | "height" | "durationMs" | "hasAudio"> & {
  previewMime?: string | null;
};

// The index has already verified the bytes. A previous video probe can
// override the uploader's MIME only when its preview and stream data agree.
function hasVideoMetadata(asset: StudioAsset) {
  const preview = binaryFilePreview(asset.path);
  const { width = 0, height = 0, durationMs = 0 } = asset;
  return (
    preview?.kind === "video" &&
    preview.mime === asset.mime &&
    asset.path === `${STUDIO_MEDIA_PREFIX}/${STUDIO_LIBRARY_SEGMENT}/${asset.id}/${asset.name}` &&
    width >= 2 &&
    height >= 2 &&
    width * height <= 80_000_000 &&
    Number.isSafeInteger(durationMs) &&
    durationMs > 0 &&
    asset.hasAudio !== undefined
  );
}

// Ticket MIME comes from the path. Keep either existing spelling (including
// .m4v) when it matches the inspected video, otherwise add an allowed suffix.
function videoFile(original: string, upload: string, mime: string, previewMime: string | null = mime) {
  const extension = ["mp4", "mov", "webm", "mkv", "ogv"].find(
    (ext) => binaryFilePreview(`file.${ext}`)?.mime === previewMime,
  );
  if (!extension || !previewMime) return { name: original, mime };
  const match = [original, upload].find((name) => binaryFilePreview(name)?.mime === previewMime);
  const suffix = `.${extension}`;
  const name = match ?? (Buffer.byteLength(original + suffix) <= 255 ? original : "video") + suffix;
  return { name, mime: previewMime };
}

export function issue(code: string, status: 400 | 403 | 404 | 409 | 413 | 503 = 409): never {
  throw new FileAccessError(status, code, { code });
}
// Storage exhaustion must stay distinguishable from corrupt media and transport errors.
export function checkStudioStorageError(error: unknown) {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOSPC" || code === "EDQUOT" || code === "studio_disk_space") issue("studio_disk_space");
}

// The file contents and the directory entry both have to survive a restart.
export async function syncDirectory(dir: string) {
  if (process.platform === "win32") return;
  const handle = await open(dir, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function writeStudioJson(dir: string, path: string, value: unknown) {
  return writeStudioFile(dir, path, JSON.stringify(value));
}
async function writeStudioFile(dir: string, path: string, raw: string) {
  const tmp = join(dir, `${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, raw, { mode: 0o600, flag: "wx", flush: true });
    await rename(tmp, path);
    await syncDirectory(dir);
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

// Keep project order while bounding concurrent revision reads and media
// recovery. Clients still receive the complete, sorted project list.
export async function mapStudioProjects<T, R>(items: readonly T[], read: (item: T) => Promise<R>) {
  const batchSize = 4;
  const results: R[] = [];
  for (let start = 0; start < items.length; start += batchSize) {
    results.push(...(await Promise.all(items.slice(start, start + batchSize).map(read))));
  }
  return results;
}

// Authority, project metadata, generated media and imported source media live
// outside the workspace. Workspace-relative paths remain supported for files
// the user chooses to keep in a project.
export class StudioStore {
  readonly directory: string;
  readonly mediaRoot: string;
  readonly legacyDirectory: string;
  readonly legacyMediaRoot: string;
  readonly libraryRoot: string;
  readonly data: string;
  readonly root: string;
  readonly workspace: string;
  private readonly index: StudioAssetIndex;
  constructor(data: string, workspace: string, root: string, index = new StudioAssetIndex()) {
    this.index = index;
    this.data = data;
    this.root = root;
    this.workspace = workspace;
    const scope = createHash("sha256")
      .update(JSON.stringify([workspace]))
      .digest("hex");
    const legacyScope = createHash("sha256")
      .update(JSON.stringify([workspace, root]))
      .digest("hex");
    this.directory = join(data, "studio", scope);
    this.mediaRoot = join(data, "studio-media", scope);
    this.legacyDirectory = join(data, "studio", legacyScope);
    this.legacyMediaRoot = join(data, "studio-media", legacyScope);
    // The asset library belongs to this Host. Projects remain the only
    // boundary in the Studio UI and ordinary workspace files stay private to
    // their workspace.
    this.libraryRoot = join(data, "studio-assets");
  }
  async freeBytes() {
    const space = await statfs(this.data);
    return space.bavail * space.bsize;
  }
  private file(id: string, version?: number) {
    if (!/^vs-[a-f0-9-]{36}$/.test(id)) issue("studio_not_found", 404);
    return join(this.directory, id, version === undefined ? "current.json" : `v${version}.json`);
  }
  private legacyFile(id: string, version?: number) {
    if (!/^vs-[a-f0-9-]{36}$/.test(id)) issue("studio_not_found", 404);
    return join(this.legacyDirectory, id, version === undefined ? "current.json" : `v${version}.json`);
  }
  async has(id: string) {
    try {
      await stat(this.file(id));
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        return stat(this.legacyFile(id))
          .then(() => true)
          .catch((legacyError: NodeJS.ErrnoException) => {
            if (legacyError.code === "ENOENT") return false;
            throw legacyError;
          });
      }
      throw e;
    }
  }
  async get(id: string, version?: number): Promise<StudioProject> {
    // A crash between the version and current writes must not expose an unpublished revision.
    if (version !== undefined && version > (await this.get(id)).version) issue("studio_not_found", 404);
    const data = await this.readRevision(id, version);
    const p = StudioProject.parse(JSON.parse(data));
    if (p.id !== id || p.workspaceId !== this.workspace || (version !== undefined && p.version !== version))
      issue("studio_not_found", 404);
    return p;
  }
  readCurrent(id: string) {
    return this.readRevision(id);
  }
  private async readRevision(id: string, version?: number) {
    return readFile(this.file(id, version), "utf8").catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return readFile(this.legacyFile(id, version), "utf8").catch((legacyError: NodeJS.ErrnoException) => {
        if (legacyError.code === "ENOENT") issue("studio_not_found", 404);
        throw legacyError;
      });
    });
  }
  async list() {
    const ids = new Set<string>();
    for (const directory of [this.directory, this.legacyDirectory]) {
      for (const id of await readdir(directory).catch((e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return [];
        throw e;
      }))
        ids.add(id);
    }
    const values = await mapStudioProjects([...ids], async (id) => {
      try {
        return await this.get(id);
      } catch (e) {
        // A corrupt or newer record stays on disk and still fails a direct read.
        if (e instanceof SyntaxError || e instanceof ZodError || (e instanceof FileAccessError && e.status === 404))
          return undefined;
        throw e;
      }
    });
    return values.filter((p) => p !== undefined).sort((a, b) => b.updatedAt - a.updatedAt);
  }
  async createDir(id: string, name: string) {
    this.file(id);
    await mkdir(this.mediaRoot, { recursive: true, mode: 0o700 });
    const base = await realpath(this.mediaRoot);
    let dir = base;
    for (const part of [id, name]) {
      dir = join(dir, part);
      await mkdir(dir, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== "EEXIST" || part === name) throw e;
      });
      const info = await lstat(dir);
      if (!info.isDirectory() || info.isSymbolicLink() || (await realpath(dir)) !== dir)
        issue("studio_invalid_directory", 403);
    }
    return dir;
  }
  holdAssets(input: unknown) {
    return this.index.hold(input) ?? issue("studio_busy");
  }

  private async assetCounts(verify = false) {
    const root = join(this.data, "studio");
    // A concurrent project save can change the version set while reading.
    // Retry once with a fresh view, then return a retryable conflict.
    return (await this.index.counts(root, verify)) ?? (await this.index.counts(root, verify)) ?? issue("studio_busy");
  }

  // Only for new directories allocated by createDir during this transaction.
  // A directory sync can fail after the current revision has been published.
  // An unreadable or advanced revision leaves ownership uncertain, so keep it.
  async discardUnpublishedMedia(project: StudioProject, dir: string, uploadId?: string) {
    const current = await this.get(project.id).catch(() => null);
    if (current?.version === project.version && (!uploadId || current.cameraUpload?.uploadId === uploadId))
      await rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  // Publish the recovery binding before dispatching the native request. A
  // full disk after the first frame must not make that take undiscoverable.
  async prepareRecording(project: StudioProject, tracks: SelectedTracks) {
    const current = this.file(project.id);
    const dir = dirname(current);
    const previous = (await this.has(project.id)) ? await this.readCurrent(project.id) : undefined;
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeStudioJson(dir, join(dir, "capture.json"), { version: 1, screen: project.pendingRecording, tracks });
    const saved = await this.save(project);
    return {
      saved,
      rollback: async () => {
        try {
          if (previous !== undefined) await writeStudioFile(dir, current, previous);
          else {
            await rm(current, { force: true });
            await rm(join(dir, "v0.json"), { force: true });
            await syncDirectory(dir);
          }
        } finally {
          this.index.invalidateProject(dir);
        }
      },
    };
  }
  async captureTracks(id: string, screen: string): Promise<SelectedTracks | undefined> {
    // Legacy takes have no Host selection. Missing or malformed metadata
    // for newer takes must never widen the permitted set of tracks.
    if (!/^take-\d+-v2-/.test(basename(dirname(screen)))) return;
    const empty = { mic: false, system: false, cursor: false, shortcuts: false };
    const path = join(dirname(this.file(id)), "capture.json");
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.size > 4096) return empty;
      const data = JSON.parse(await readFile(path, "utf8"));
      if (data?.version !== 1 || data.screen !== screen) return empty;
      const tracks = data.tracks;
      return {
        mic: tracks?.mic === true,
        system: tracks?.system === true,
        cursor: tracks?.cursor === true,
        shortcuts: tracks?.shortcuts === true,
      };
    } catch {
      return empty;
    }
  }
  async save(project: StudioProject, bump = false, beforeAnalysis?: string) {
    const p = StudioProject.parse({ ...project, version: project.version + (bump ? 1 : 0), updatedAt: Date.now() });
    const dir = join(this.directory, p.id);
    const release = this.holdAssets(p);
    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const serialized = JSON.stringify(p);
      const write = (file: string, raw = serialized) => writeStudioFile(dir, file, raw);
      // Preserve the exact original bytes even when the old Host stored only
      // current.json, or its latest status and vN.json differ. Legacy paths
      // remain readable. The backup has no public file-serving route.
      if (bump && (await this.has(p.id))) {
        const history = this.file(p.id, project.version);
        const local = existsSync(history);
        const missing = !local && !existsSync(this.legacyFile(p.id, project.version));
        const upgrading =
          studioNeedsUpgrade(p.timeline) &&
          (!local || !StudioProject.parse(JSON.parse(await readFile(history, "utf8"))).timeline.schemaVersion);
        if (missing || upgrading) {
          const raw = beforeAnalysis ?? (await this.readRevision(p.id));
          const prior = StudioProject.parse(JSON.parse(raw));
          if (prior.id !== p.id || prior.workspaceId !== p.workspaceId || prior.version !== project.version)
            issue("studio_version_conflict");
          if (upgrading && !studioNeedsUpgrade(prior.timeline))
            await write(join(dir, `legacy-v${prior.version}.json`), raw);
          // Operation recovery also needs the base revision for compatible edits.
          if (missing) await write(history, raw);
        }
      }
      if (bump || p.version === 0) await write(this.file(p.id, p.version));
      await write(this.file(p.id));
    } finally {
      this.index.invalidateProject(dir);
      release();
    }
    return p;
  }
  async asset(path: string) {
    const libraryPrefix = `${STUDIO_MEDIA_PREFIX}/${STUDIO_LIBRARY_SEGMENT}`;
    if (path === libraryPrefix || path.startsWith(`${libraryPrefix}/`)) {
      const rel = path.slice(libraryPrefix.length).replace(/^\/+/, "");
      if (!/^sa-[a-f0-9-]{36}\/[^/\\]+$/.test(rel) || rel.endsWith("/..")) issue("studio_invalid_media", 400);
      const file = await resolveInside(this.libraryRoot, rel);
      if (!(await stat(file.abs)).isFile()) issue("studio_invalid_media", 400);
      return file.abs;
    }
    if (path === STUDIO_MEDIA_PREFIX || path.startsWith(`${STUDIO_MEDIA_PREFIX}/`)) {
      const rel = path.slice(STUDIO_MEDIA_PREFIX.length).replace(/^\/+/, "");
      for (const mediaRoot of [this.mediaRoot, this.legacyMediaRoot]) {
        const file = await resolveInside(mediaRoot, rel).catch(() => null);
        if (file && (await stat(file.abs).catch(() => null))?.isFile()) return file.abs;
      }
      issue("studio_invalid_media", 400);
    }
    const file = await resolveInside(this.root, path);
    if (
      file.rel.split("/").includes(".git") ||
      relative(file.root, file.abs).split(sep).includes(".git") ||
      !(await stat(file.abs)).isFile()
    )
      issue("studio_invalid_media", 400);
    return file.abs;
  }
  // Resolve library audio from its metadata, never from the request as a
  // filesystem path. Recheck on export so a missing track fails explicitly.
  async audioFiles(mix?: StudioMix) {
    const files = new Map<string, string>();
    const lengths = new Map<string, number>();
    for (const r of studioMixRegions(mix)) {
      if (!files.has(r.path)) {
        const id = r.path.split("/")[2];
        if (!id || !/^sa-[a-f0-9-]{36}$/.test(id)) issue("studio_invalid_media", 400);
        const meta = await resolveInside(this.libraryRoot, `${id}/asset.json`).catch(() =>
          issue("studio_audio_unavailable", 400),
        );
        const asset = StudioAsset.safeParse(
          await readFile(meta.abs, "utf8")
            .then((raw) => JSON.parse(raw))
            .catch(() => issue("studio_audio_unavailable", 400)),
        );
        if (
          !asset.success ||
          asset.data.id !== id ||
          asset.data.path !== r.path ||
          asset.data.kind !== "audio" ||
          !asset.data.hasAudio ||
          !asset.data.durationMs
        )
          issue("studio_invalid_media", 400);
        const path = await this.asset(r.path).catch(() => issue("studio_audio_unavailable", 400));
        files.set(r.path, path);
        lengths.set(r.path, asset.data.durationMs);
      }
      const duration = lengths.get(r.path);
      if (!duration || r.outMs > duration || (r.durationMs !== undefined && r.durationMs !== duration))
        issue("studio_invalid_media", 400);
    }
    return files;
  }
  async absolute(take: StudioTake) {
    const result = { ...take };
    for (const key of ["screen", "mic", "camera", "system", "events"] as const) {
      const path = take[key];
      if (path) result[key] = await this.asset(path);
    }
    return result;
  }
  async path(abs: string) {
    const libraryRoot = await realpath(this.libraryRoot).catch(() => null);
    if (libraryRoot) {
      const libraryRel = relative(libraryRoot, abs);
      if (libraryRel && libraryRel !== ".." && !libraryRel.startsWith(`..${sep}`) && !libraryRel.includes(sep + sep)) {
        return `${STUDIO_MEDIA_PREFIX}/${STUDIO_LIBRARY_SEGMENT}/${libraryRel.split(sep).join("/")}`;
      }
    }
    const mediaRoot = await realpath(this.mediaRoot).catch(() => null);
    if (mediaRoot) {
      const mediaRel = relative(mediaRoot, abs);
      if (mediaRel && mediaRel !== ".." && !mediaRel.startsWith(`..${sep}`) && !mediaRel.includes(sep + sep)) {
        return `${STUDIO_MEDIA_PREFIX}/${mediaRel.split(sep).join("/")}`;
      }
    }
    const rel = relative(await realpath(this.root), abs)
      .split(sep)
      .join("/");
    const target = await resolveMutationTarget(this.root, rel);
    if (target.abs !== abs) issue("studio_invalid_path", 400);
    return rel;
  }

  /**
   * Translate an internal Studio path to the root/relative pair used by the
   * ordinary file preview and media ticket transport.
   */
  virtualFile(path: string) {
    if (path !== STUDIO_MEDIA_PREFIX && !path.startsWith(`${STUDIO_MEDIA_PREFIX}/`)) return null;
    const rel = path.slice(STUDIO_MEDIA_PREFIX.length).replace(/\\/g, "/").replace(/^\/+/, "");
    if (!rel || rel.split("/").some((part) => part === "." || part === ".." || part === "")) {
      issue("studio_invalid_path", 400);
    }
    if (rel === STUDIO_LIBRARY_SEGMENT || rel.startsWith(`${STUDIO_LIBRARY_SEGMENT}/`)) {
      const libraryRel = rel.slice(STUDIO_LIBRARY_SEGMENT.length).replace(/^\/+/, "");
      if (!/^sa-[a-f0-9-]{36}\//.test(libraryRel)) issue("studio_invalid_path", 400);
      return { root: this.libraryRoot, rel: libraryRel };
    }
    return {
      root: existsSync(join(this.mediaRoot, rel)) ? this.mediaRoot : this.legacyMediaRoot,
      rel,
    };
  }

  private async prepareLibrary() {
    if (this.index.recovered) return;
    await this.index.exclusive(async () => {
      if (this.index.recovered) return;
      await mkdir(this.libraryRoot, { recursive: true, mode: 0o700 });
      // New assets publish by directory rename. An interrupted promotion
      // leaves its media inside the existing asset for verification on retry.
      // Remove only our own staging format, never another running Host's files.
      for (const name of await readdir(this.libraryRoot)) {
        const match = /^\.import-(\d+)-[a-f0-9-]{36}$/.exec(name);
        if (!match) continue;
        try {
          process.kill(Number(match[1]), 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH")
            await rm(join(this.libraryRoot, name), { recursive: true, force: true });
        }
      }
      this.index.recovered = true;
    });
  }

  async listAssets() {
    await this.prepareLibrary();
    return this.index.exclusive(async () => {
      const assets = await this.index.assets(this.libraryRoot, true);
      const refs = await this.assetCounts();
      return [...assets.values()]
        .map((asset) => ({ ...asset, referencedBy: refs.get(asset.id) ?? 0 }))
        .sort((a, b) => b.importedAt - a.importedAt);
    });
  }

  private async promoteVideo(
    file: string,
    previous: StudioAsset,
    verified: Awaited<ReturnType<typeof assetVersion>>,
    candidate: StudioAsset,
    signal?: AbortSignal,
  ) {
    const dir = join(this.libraryRoot, previous.id);
    const source = join(dir, previous.name);
    let video = candidate;
    let reused: Awaited<ReturnType<typeof verifiedVersion>>;
    if (candidate.name !== previous.name) {
      // The upload may have been moved just before a crash. Search only this
      // asset's directory, including older aliases and retries under a different name.
      const names = new Set(await readdir(dir));
      const suffix = candidate.mime === "video/mp4" ? ".mp4" : extname(candidate.name).toLowerCase();
      const preferred = `preview-${candidate.sha256}${suffix}`;
      const alias = (name: string) => ({
        ...candidate,
        name,
        path: `${STUDIO_MEDIA_PREFIX}/${STUDIO_LIBRARY_SEGMENT}/${previous.id}/${name}`,
      });
      for (const name of new Set([preferred, candidate.name, ...names])) {
        if (
          !names.has(name) ||
          name === previous.name ||
          name.includes("\\") ||
          binaryFilePreview(name)?.mime !== candidate.mime
        )
          continue;
        signal?.throwIfAborted();
        const existing = await lstat(join(dir, name), { bigint: true });
        if (!existing.isFile() || existing.size !== BigInt(candidate.size)) continue;
        // A matching name or length is not proof of ownership. Rehash through
        // the same bounded, no-follow reader used on a cold catalog.
        reused = await verifiedVersion(dir, alias(name), { metadata: verified.metadata }, signal);
        if (reused) {
          video = alias(name);
          break;
        }
      }
      if (!reused && names.has(candidate.name)) {
        let name = preferred;
        for (let i = 1; names.has(name); i++) name = `preview-${candidate.sha256}-${i}${suffix}`;
        video = alias(name);
      }
    }
    const meta = join(dirname(file), "asset.json");
    await writeFile(meta, JSON.stringify(video), { flag: "wx", mode: 0o600, flush: true });
    // The original file or its metadata may have changed during the probe.
    const current = await assetVersion(dir, previous);
    if (
      verified.metadata !== current.metadata ||
      verified.media !== current.media ||
      (reused && reused.media !== (await assetVersion(dir, video)).media)
    ) {
      this.index.invalidateCatalog();
      issue("studio_busy");
    }
    signal?.throwIfAborted();
    const target = join(dir, video.name);
    let pendingTarget = false;
    try {
      if (!reused && video.name !== previous.name) {
        try {
          await link(source, target);
          pendingTarget = true;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (!code || !["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EMLINK", "EINVAL"].includes(code))
            throw error;
          // The verified upload is already on the library volume. Reserve
          // a new name exclusively before moving it, leaving all saved paths intact.
          signal?.throwIfAborted();
          const reservation = await open(target, "wx", 0o600);
          pendingTarget = true;
          await reservation.close();
          signal?.throwIfAborted();
          await rename(file, target);
        }
      }
      signal?.throwIfAborted();
      await rename(meta, join(dir, "asset.json"));
      pendingTarget = false;
      await syncDirectory(dir);
      this.index.published(video, await assetVersion(dir, video));
      return video;
    } catch (error) {
      this.index.invalidateCatalog();
      if (pendingTarget) await rm(target, { force: true });
      throw error;
    }
  }

  async createAsset(input: {
    name: string;
    mime: string;
    size?: number;
    kind: StudioAsset["kind"];
    width?: number;
    height?: number;
    durationMs?: number;
    hasAudio?: boolean;
    bytes: Uint8Array | AsyncIterable<Uint8Array>;
    signal?: AbortSignal | undefined;
    inspect?: (file: string) => Promise<AssetInspection>;
  }) {
    const { signal, bytes } = input;
    signal?.throwIfAborted();
    await this.prepareLibrary();
    const safeName =
      Array.from(basename(input.name))
        .filter((char) => char >= " " && !["<", ">", ":", '"', "/", "\\", "|", "?", "*"].includes(char))
        .join("")
        .replace(/[. ]+$/, "")
        .slice(0, 180) || "asset";
    if (!input.name || safeName.toLowerCase() === "asset.json") issue("studio_invalid_media", 400);
    const stage = join(this.libraryRoot, `.import-${process.pid}-${randomUUID()}`);
    const file = join(stage, safeName);
    const digest = createHash("sha256");
    let size = 0;
    async function* content() {
      for await (const chunk of bytes instanceof Uint8Array ? [bytes] : bytes) {
        signal?.throwIfAborted();
        size += chunk.byteLength;
        if (size > 512 * 1024 * 1024) issue("studio_asset_too_large", 413);
        digest.update(chunk);
        yield chunk;
      }
    }
    const release = this.index.beginImport();
    if (!release) issue("studio_busy", 503);
    let staged = false;
    try {
      await mkdir(stage, { mode: 0o700 });
      staged = true;
      const output = createWriteStream(file, { flags: "wx", mode: 0o600 });
      const closed = new Promise<void>((resolve) => output.once("close", resolve));
      try {
        await pipeline(content(), output, { signal });
      } finally {
        // On abort, pipeline can reject before the final write settles.
        // A rename or recursive removal must not race the open file.
        output.destroy();
        await closed;
      }
      if (!size) issue("studio_asset_too_large", 413);
      if (input.size !== undefined && size !== input.size) issue("studio_invalid_media", 400);
      const sha256 = digest.digest("hex");
      return await this.index.exclusive(async () => {
        signal?.throwIfAborted();
        const hit = await this.index.duplicate(this.libraryRoot, sha256, size, signal);
        signal?.throwIfAborted();
        // A generic upload or legacy audio record without a usable stream
        // cannot back a mix region. Probe and publish a separate audio asset.
        if (
          hit &&
          (input.kind !== "audio" || (hit.asset.kind === "audio" && hit.asset.hasAudio && hit.asset.durationMs))
        ) {
          const { asset: duplicate, version } = hit;
          // Identical bytes may have been accepted under a less restrictive
          // type. Validate the new declaration before reusing the original ID.
          const sameVideo = input.kind === "video" && duplicate.kind === "video";
          const needsInspection = sameVideo
            ? !hasVideoMetadata(duplicate)
            : duplicate.kind !== input.kind || duplicate.mime !== input.mime;
          const details = needsInspection ? await input.inspect?.(file) : undefined;
          const counts = await this.assetCounts();
          signal?.throwIfAborted();
          let asset = duplicate;
          if (input.kind === "video" && (duplicate.kind === "other" || sameVideo) && details) {
            const { previewMime, ...media } = details;
            const { name, mime } = videoFile(duplicate.name, safeName, input.mime, previewMime);
            const path = `${STUDIO_MEDIA_PREFIX}/${STUDIO_LIBRARY_SEGMENT}/${duplicate.id}/${name}`;
            if (!sameVideo || (previewMime !== null && binaryFilePreview(path)?.mime === mime)) {
              const video = StudioAsset.parse({ ...duplicate, name, path, kind: input.kind, mime, ...media });
              asset = await this.promoteVideo(file, duplicate, version, video, signal);
            }
          }
          return { ...asset, referencedBy: counts.get(asset.id) ?? 0 };
        }
        const { previewMime, ...details }: AssetInspection = input.inspect
          ? await input.inspect(file)
          : {
              width: input.width,
              height: input.height,
              durationMs: input.durationMs,
              hasAudio: input.hasAudio,
            };
        const id = `sa-${randomUUID()}`;
        const { name, mime } =
          input.kind === "video" && input.inspect
            ? videoFile(safeName, safeName, input.mime, previewMime)
            : { name: safeName, mime: input.mime };
        if (name !== safeName) await rename(file, join(stage, name));
        const asset = StudioAsset.parse({
          id,
          name,
          mime,
          size,
          sha256,
          importedAt: Date.now(),
          kind: input.kind,
          path: `${STUDIO_MEDIA_PREFIX}/${STUDIO_LIBRARY_SEGMENT}/${id}/${name}`,
          ...details,
          referencedBy: 0,
        });
        await writeFile(join(stage, "asset.json"), JSON.stringify(asset), { flag: "wx", mode: 0o600 });
        const version = await assetVersion(stage, asset);
        signal?.throwIfAborted();
        await rename(stage, join(this.libraryRoot, id));
        staged = false;
        this.index.published(asset, version);
        return { ...asset };
      }, signal);
    } finally {
      try {
        if (staged) await rm(stage, { recursive: true, force: true });
      } finally {
        release();
      }
    }
  }

  async removeAsset(id: string) {
    if (!/^sa-[a-f0-9-]{36}$/.test(id)) issue("studio_asset_not_found", 404);
    await this.prepareLibrary();
    return this.index.exclusive(async () => {
      const assets = await this.index.assets(this.libraryRoot, true);
      if (!assets.has(id)) issue("studio_asset_not_found", 404);
      const refs = await this.assetCounts(true).catch(() => issue("studio_asset_in_use"));
      if (refs.has(id) || this.index.held(id)) issue("studio_asset_in_use", 409);
      await this.index.retire(id, () => rm(join(this.libraryRoot, id), { recursive: true, force: true }));
    });
  }
}
