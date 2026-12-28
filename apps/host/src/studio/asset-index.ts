import { createHash } from "node:crypto";
import { type BigIntStats, constants } from "node:fs";
import { lstat, open, readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { StudioAsset } from "@ramulus/core";

const MAX_ASSETS = 4096;
const MAX_PROJECTS = 1024;
const MAX_VERSIONS = 16384;
const MAX_LINKS = 65536;
const ASSET_ID = /^sa-[a-f0-9-]{36}$/;

type AssetVersion = { metadata: string; media?: string };

function stamp(s: BigIntStats) {
  return [s.dev, s.ino, s.ctimeNs, s.mtimeNs, s.size].join(":");
}

async function version(path: string) {
  return stamp(await lstat(path, { bigint: true }));
}

export async function assetVersion(dir: string, asset: StudioAsset) {
  const [metadata, file] = await Promise.all([
    version(join(dir, "asset.json")),
    lstat(join(dir, asset.name), { bigint: true }),
  ]);
  if (!file.isFile() || file.size !== BigInt(asset.size)) throw new Error("studio_invalid_media");
  return { metadata, media: stamp(file) };
}

// After a restart or external replacement, the metadata alone cannot vouch
// for the current bytes. Verify just this candidate, with a bounded read.
export async function verifiedVersion(dir: string, asset: StudioAsset, known: AssetVersion, signal?: AbortSignal) {
  const current = await assetVersion(dir, asset);
  if (current.metadata !== known.metadata) return;
  if (current.media === known.media) return current;
  signal?.throwIfAborted();
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const file = await open(join(dir, asset.name), flags);
  try {
    if (stamp(await file.stat({ bigint: true })) !== current.media) return;
    const hash = createHash("sha256");
    for await (const chunk of file.createReadStream({ autoClose: false, end: asset.size - 1 })) {
      signal?.throwIfAborted();
      hash.update(chunk);
    }
    if (hash.digest("hex") !== asset.sha256) return;
  } finally {
    await file.close();
  }
  const after = await assetVersion(dir, asset);
  if (after.metadata === current.metadata && after.media === current.media) return after;
}

async function entries(path: string) {
  return readdir(path, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
}

function references(raw: string) {
  const ids = new Set<string>();
  // asset() accepts redundant library separators. virtualFile() also
  // accepts Windows separators, which JSON escapes before this scan.
  for (const match of raw.matchAll(/\.ramulus-studio\/[\\/]*library[\\/]+(sa-[a-f0-9-]{36})[\\/]/g)) {
    if (match[1]) ids.add(match[1]);
  }
  return ids;
}

type Revision = { stamp: string; ids: Set<string>; invalid?: boolean };
type Project = { stamp: string; files: Map<string, Revision>; ids: Set<string>; links: number };

// One private, rebuildable index per Host runtime across workspace stores.
// The library owns atomic directory publications. Versions are written by
// rename, so a stable project directory avoids even opening historical files.
// A delete always rechecks individual files, including legacy workspace scopes.
export class StudioAssetIndex {
  private catalog: Map<string, StudioAsset> | undefined;
  private readonly digests = new Map<string, StudioAsset>();
  private readonly versions = new WeakMap<StudioAsset, AssetVersion>();
  private generation = 0;
  private projects = new Map<string, Project>();
  private readonly active = new Map<string, number>();
  private tail = Promise.resolve();
  private imports = 0;
  private removing: string | undefined;
  recovered = false;

  async retire(id: string, remove: () => Promise<void>) {
    this.removing = id;
    try {
      await remove();
      this.invalidateCatalog();
    } finally {
      this.removing = undefined;
    }
  }

  // The Workbench sends a batch sequentially. Bound the number of
  // simultaneous partial files even when multiple clients upload together.
  beginImport() {
    if (this.imports >= 4) return;
    this.imports++;
    return () => {
      this.imports--;
    };
  }

  async exclusive<T>(fn: () => Promise<T>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const previous = this.tail;
    let unlock!: () => void;
    const gate = new Promise<void>((resolve) => {
      unlock = resolve;
    });
    this.tail = previous.then(() => gate);
    try {
      if (signal) {
        await new Promise<void>((resolve, reject) => {
          const abort = () => reject(signal.reason);
          signal.addEventListener("abort", abort, { once: true });
          void previous.then(() => {
            signal.removeEventListener("abort", abort);
            resolve();
          });
        });
        signal.throwIfAborted();
      } else await previous;
      return await fn();
    } finally {
      unlock();
    }
  }

  hold(value: unknown) {
    const ids = references(JSON.stringify(value));
    if (this.removing && ids.has(this.removing)) return;
    for (const id of ids) this.active.set(id, (this.active.get(id) ?? 0) + 1);
    return () => {
      for (const id of ids) {
        const count = this.active.get(id) ?? 0;
        if (count > 1) this.active.set(id, count - 1);
        else this.active.delete(id);
      }
    };
  }

  held(id: string) {
    return this.active.has(id);
  }

  invalidateProject(path: string) {
    this.generation++;
    const project = this.projects.get(path);
    if (project) project.stamp = "";
  }

  invalidateCatalog() {
    this.catalog = undefined;
    this.digests.clear();
  }

  published(asset: StudioAsset, version: AssetVersion) {
    if (!this.catalog || this.catalog.size >= MAX_ASSETS) return this.invalidateCatalog();
    this.versions.set(asset, version);
    this.catalog.set(asset.id, asset);
    if (asset.sha256) this.digests.set(asset.sha256, asset);
  }

  async assets(root: string, refresh = false) {
    if (!refresh && this.catalog) return this.catalog;
    const result = new Map<string, StudioAsset>();
    for (const dir of await entries(root)) {
      if (!dir.isDirectory() || !ASSET_ID.test(dir.name)) continue;
      try {
        const file = join(root, dir.name, "asset.json");
        const stamp = await version(file);
        const cached = this.catalog?.get(dir.name);
        const asset =
          cached && this.versions.get(cached)?.metadata === stamp
            ? cached
            : StudioAsset.parse(JSON.parse(await readFile(file, "utf8")));
        if (asset.id === dir.name && basename(asset.name) === asset.name) {
          result.set(asset.id, asset);
          if (asset !== cached) this.versions.set(asset, { metadata: stamp });
        }
      } catch {
        // Incomplete legacy imports are never a source of duplicate metadata.
      }
    }
    this.invalidateCatalog();
    if (result.size <= MAX_ASSETS) {
      this.catalog = result;
      for (const asset of result.values()) {
        if (!asset.sha256) continue;
        const old = this.digests.get(asset.sha256);
        if (!old || old.importedAt < asset.importedAt) this.digests.set(asset.sha256, asset);
      }
    }
    return result;
  }

  async duplicate(root: string, sha: string, size: number, signal?: AbortSignal) {
    const assets = await this.assets(root);
    const hit = this.catalog
      ? this.digests.get(sha)
      : [...assets.values()].filter((a) => a.sha256 === sha).sort((a, b) => b.importedAt - a.importedAt)[0];
    if (!hit || hit.size !== size) return;
    const known = this.versions.get(hit);
    if (!known) return;
    // An unreadable candidate is a miss. Never overwrite a referenced file.
    const verified = await verifiedVersion(join(root, hit.id), hit, known, signal).catch(() => undefined);
    signal?.throwIfAborted();
    if (verified) {
      this.versions.set(hit, verified);
      return { asset: hit, version: verified };
    }
    this.invalidateCatalog();
  }

  async counts(root: string, verify = false) {
    const generation = this.generation;
    const next = new Map<string, Project>();
    const counts = new Map<string, number>();
    let versions = 0;
    let links = 0;
    for (const scope of await entries(root)) {
      if (!scope.isDirectory()) continue;
      const dir = join(root, scope.name);
      for (const entry of await entries(dir)) {
        if (!entry.isDirectory()) continue;
        const path = join(dir, entry.name);
        const stamp = await version(path);
        const cached = this.projects.get(path);
        let project = cached;
        if (verify || !cached || cached.stamp !== stamp) {
          const files = new Map<string, Revision>();
          let projectLinks = 0;
          const ids = new Set<string>();
          for (const file of await readdir(path, { withFileTypes: true })) {
            // A timeline upgrade may leave the only copy of an asset path in
            // the byte-for-byte rollback file, independent of vN.json.
            if (!/^(?:current|(?:legacy-)?v\d+)\.json$/.test(file.name)) continue;
            if (!file.isFile()) throw new Error("studio_invalid_directory");
            const full = join(path, file.name);
            const identity = await version(full);
            let rev = cached?.files.get(file.name);
            if (!rev || rev.stamp !== identity) {
              const raw = await readFile(full, "utf8");
              // Decode JSON escaping before matching paths. Unknown/corrupt
              // revisions must prevent destructive cleanup.
              try {
                const record = JSON.parse(raw);
                if (!record || typeof record !== "object" || Array.isArray(record))
                  throw new Error("studio_invalid_media");
                rev = { stamp: identity, ids: references(JSON.stringify(record)) };
              } catch {
                // A damaged old revision should not hide the library. Its
                // raw paths still count, and deletion fails closed below.
                rev = { stamp: identity, ids: references(raw), invalid: true };
              }
            }
            if (verify && rev.invalid) throw new Error("studio_invalid_media");
            files.set(file.name, rev);
            projectLinks += rev.ids.size;
            for (const id of rev.ids) ids.add(id);
          }
          if (stamp !== (await version(path))) return;
          project = { stamp, files, ids, links: projectLinks };
        }
        if (!project) continue;
        for (const id of project.ids) counts.set(id, (counts.get(id) ?? 0) + 1);
        versions += project.files.size;
        links += project.links;
        if (next.size < MAX_PROJECTS && versions <= MAX_VERSIONS && links <= MAX_LINKS) next.set(path, project);
      }
    }
    if (this.generation !== generation) return;
    this.projects = next;
    return counts;
  }
}
