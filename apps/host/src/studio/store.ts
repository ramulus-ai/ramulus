import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, open, readdir, readFile, realpath, rename, rm, stat, statfs, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import {
  StudioAsset,
  type StudioMix,
  StudioProject,
  type StudioTake,
  studioMixRegions,
  studioNeedsUpgrade,
} from "@ramulus/core";
import { ZodError } from "zod";
import { FileAccessError, resolveInside, resolveMutationTarget } from "../workspace/files.ts";

import type { SelectedTracks } from "./input.ts";

export const STUDIO_MEDIA_PREFIX = ".ramulus-studio";
const STUDIO_LIBRARY_SEGMENT = "library";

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
  constructor(data: string, workspace: string, root: string) {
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
    const values: StudioProject[] = [];
    for (const id of ids) {
      try {
        values.push(await this.get(id));
      } catch (e) {
        // A corrupt or newer record stays on disk and still fails a direct read.
        if (e instanceof SyntaxError || e instanceof ZodError) continue;
        if (!(e instanceof FileAccessError && e.status === 404)) throw e;
      }
    }
    return values.sort((a, b) => b.updatedAt - a.updatedAt);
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
      async rollback() {
        if (previous !== undefined) await writeStudioFile(dir, current, previous);
        else {
          await rm(current, { force: true });
          await rm(join(dir, "v0.json"), { force: true });
          await syncDirectory(dir);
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
    return p;
  }
  async asset(path: string) {
    const libraryPrefix = `${STUDIO_MEDIA_PREFIX}/${STUDIO_LIBRARY_SEGMENT}`;
    if (path === libraryPrefix || path.startsWith(`${libraryPrefix}/`)) {
      const rel = path.slice(libraryPrefix.length).replace(/^\/+/, "");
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
      if (!libraryRel) issue("studio_invalid_path", 400);
      return { root: this.libraryRoot, rel: libraryRel };
    }
    return {
      root: existsSync(join(this.mediaRoot, rel)) ? this.mediaRoot : this.legacyMediaRoot,
      rel,
    };
  }

  async listAssets() {
    const dirs = await readdir(this.libraryRoot, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    const refs = await this.assetReferences();
    const assets: StudioAsset[] = [];
    for (const entry of dirs) {
      if (!entry.isDirectory() || !/^sa-[a-f0-9-]{36}$/.test(entry.name)) continue;
      try {
        const raw = await readFile(join(this.libraryRoot, entry.name, "asset.json"), "utf8");
        const asset = StudioAsset.parse(JSON.parse(raw));
        assets.push({ ...asset, referencedBy: refs.get(asset.id)?.size ?? 0 });
      } catch {
        /* Ignore incomplete imports and leave their directory for a later cleanup. */
      }
    }
    return assets.sort((a, b) => b.importedAt - a.importedAt);
  }

  async createAsset(input: {
    name: string;
    mime: string;
    size: number;
    kind: StudioAsset["kind"];
    width?: number;
    height?: number;
    durationMs?: number;
    hasAudio?: boolean;
    bytes: Uint8Array;
  }) {
    if (!input.name || input.bytes.byteLength !== input.size) issue("studio_invalid_media", 400);
    const sha256 = createHash("sha256").update(input.bytes).digest("hex");
    const duplicate = (await this.listAssets()).find((asset) => asset.sha256 === sha256);
    // A lost library file can be relinked by importing the original bytes.
    if (duplicate && (await this.asset(duplicate.path).catch(() => null))) return duplicate;
    const id = `sa-${randomUUID()}`;
    const dir = join(this.libraryRoot, id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const safeName =
      Array.from(basename(input.name))
        .filter((char) => char >= " " && !["<", ">", ":", '"', "/", "\\", "|", "?", "*"].includes(char))
        .join("")
        .replace(/[. ]+$/, "")
        .slice(0, 180) || "asset";
    const file = join(dir, safeName);
    const path = `${STUDIO_MEDIA_PREFIX}/${STUDIO_LIBRARY_SEGMENT}/${id}/${safeName}`;
    const asset = StudioAsset.parse({
      id,
      name: safeName,
      mime: input.mime,
      size: input.size,
      sha256,
      importedAt: Date.now(),
      kind: input.kind,
      path,
      ...(input.width ? { width: input.width } : {}),
      ...(input.height ? { height: input.height } : {}),
      ...(input.durationMs ? { durationMs: input.durationMs } : {}),
      ...(input.hasAudio !== undefined ? { hasAudio: input.hasAudio } : {}),
      referencedBy: 0,
    });
    try {
      await writeFile(file, input.bytes, { flag: "wx", mode: 0o600 });
      await writeFile(join(dir, "asset.json"), JSON.stringify(asset), { flag: "wx", mode: 0o600 });
      return asset;
    } catch (error) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
  }

  async removeAsset(id: string) {
    if (!/^sa-[a-f0-9-]{36}$/.test(id)) issue("studio_asset_not_found", 404);
    const asset = (await this.listAssets()).find((item) => item.id === id);
    if (!asset) issue("studio_asset_not_found", 404);
    if (asset.referencedBy > 0) issue("studio_asset_in_use", 409);
    await rm(join(this.libraryRoot, id), { recursive: true, force: true });
  }

  private async assetReferences() {
    const refs = new Map<string, Set<string>>();
    const studioRoot = join(this.data, "studio");
    const scopes = await readdir(studioRoot, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    for (const scope of scopes) {
      if (!scope.isDirectory()) continue;
      const projects = await readdir(join(studioRoot, scope.name), { withFileTypes: true }).catch(() => []);
      for (const project of projects) {
        if (!project.isDirectory()) continue;
        const files = await readdir(join(studioRoot, scope.name, project.name), { withFileTypes: true }).catch(
          () => [],
        );
        for (const file of files) {
          if (!file.isFile() || !/^(?:current|v\d+)\.json$/.test(file.name)) continue;
          const raw = await readFile(join(studioRoot, scope.name, project.name, file.name), "utf8").catch(() => "");
          for (const id of raw.match(/\.ramulus-studio\/library\/(sa-[a-f0-9-]{36})\//g) ?? []) {
            const assetId = id.slice(".ramulus-studio/library/".length, -1);
            const projectsForAsset = refs.get(assetId) ?? new Set<string>();
            projectsForAsset.add(`${scope.name}/${project.name}`);
            refs.set(assetId, projectsForAsset);
          }
        }
      }
    }
    return refs;
  }
}
