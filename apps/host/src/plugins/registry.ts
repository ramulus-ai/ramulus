import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodePluginBundle,
  decodeRegistry,
  type PluginRegistry,
  type PluginRegistryEntry,
  type PluginRegistryMode,
  type PluginRegistryPage,
  type PluginRegistrySelection,
  pluginBundleBytes,
  pluginCatalogMatches,
  pluginRegistryLimit,
  pluginRepository,
  pluginSourceEntry,
  verifyPluginBundle,
} from "@ramulus/core";
import { digestOf } from "../application/plugins/build.ts";
import type { SourceRegistry } from "../application/plugins/registry-port.ts";
import { Limited, readBytes } from "./github-source.ts";
import { compilePlugin } from "./portable-builder.ts";
import { bundledRegistryDigest, bundledRegistryIndex } from "./registry-release.ts";
import { verifyPluginSource } from "./source-policy.ts";

const url = `https://raw.githubusercontent.com/${pluginRepository}/`;
const decode = (bytes: Uint8Array) => new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(bytes);
async function file(path: string, limit: number) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.size > limit) throw Error("invalid_source");
  return decode(await readFile(path));
}
export async function verifyRegistryBundle(raw: string, entry: PluginRegistryEntry) {
  if (digestOf(raw) !== entry.bundleDigest) throw Error("digest_mismatch");
  const bundle = decodePluginBundle(raw);
  await verifyPluginBundle(bundle, async (text) => digestOf(text));
  if (
    bundle.title !== entry.title ||
    bundle.sourceDigest !== entry.sourceDigest ||
    bundle.files.length !== entry.files ||
    bundle.files.reduce((n, f) => n + Buffer.byteLength(f.source), 0) !== entry.bytes ||
    (entry.id === entry.path
      ? !pluginSourceEntry(
          bundle.files.map((f) => f.path),
          true,
        )
      : bundle.files[0]?.path !== entry.path)
  )
    throw Error("digest_mismatch");
  verifyPluginSource(bundle);
  return bundle;
}
type Snapshot = { registry: PluginRegistry; raw: string; checkedAt: number; etag: string };
type SavedIndex = { revision: number; digest: string; path: string };
type Config = { directory?: string; digest: string; cache: string; request?: typeof fetch; now?: () => number };
const ttl = 6 * 3600000;
const etag = (tag: unknown) => (typeof tag === "string" && /^(?:W\/)?"[!-~]{1,200}"$/.test(tag) ? tag : "");
const allowed = (a: PluginRegistry, b: PluginRegistry) => a.repositoryId === b.repositoryId && a.ownerId === b.ownerId;
function readIndex(raw: string) {
  const registry = decodeRegistry(raw);
  if (registry.entries.some((entry) => entry.features.includes("host") !== entry.risks.includes("host.full")))
    throw Error("digest_mismatch");
  return registry;
}
function check(previous: Snapshot, raw: string) {
  const registry = readIndex(raw);
  if (
    !allowed(previous.registry, registry) ||
    registry.revision < previous.registry.revision ||
    (registry.revision === previous.registry.revision && raw !== previous.raw)
  )
    throw Error("registry_conflict");
  return registry;
}

/** Read only the pinned source and its fixed public dist branch. A local
 * snapshot has no GitHub identity, so it can never enable network refresh. */
export class StaticRegistry implements SourceRegistry {
  readonly contributions: boolean;
  readonly #config: Config;
  readonly #request: typeof fetch;
  readonly #now: () => number;
  #current?: Snapshot;
  #seed?: Snapshot;
  #saved?: SavedIndex;
  #opening: Promise<void> | undefined;
  #refresh: Promise<PluginRegistryPage> | undefined;
  #limited = 0;
  #bytes = 0;
  #epoch = 0;
  readonly #packages = new Map<string, { raw: string; at: number; size: number }>();
  constructor(config: Config) {
    this.#config = config;
    this.contributions = config.digest === bundledRegistryDigest;
    this.#request = config.request ?? fetch;
    this.#now = config.now ?? Date.now;
  }
  #prefix(registry: PluginRegistry) {
    return `public-v1-${registry.ownerId}-${registry.repositoryId}-`;
  }
  // The atomic rename commits both the contents and the revision floor.
  // A torn or corrupted body cannot make an earlier listing current again.
  async #latest(registry: PluginRegistry) {
    const prefix = this.#prefix(registry);
    const names = await readdir(this.#config.cache).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return [];
    });
    let latest: SavedIndex | undefined;
    for (const name of names) {
      if (!name.startsWith(prefix)) continue;
      const match = /^(\d+)-([a-f0-9]{64})\.json$/.exec(name.slice(prefix.length));
      if (!match?.[2]) continue;
      const revision = Number(match[1]);
      if (!Number.isSafeInteger(revision) || revision < registry.revision) continue;
      if (latest?.revision === revision && latest.digest !== match[2]) throw Error("registry_conflict");
      if (!latest || revision > latest.revision)
        latest = { revision, digest: match[2], path: join(this.#config.cache, name) };
    }
    return latest;
  }
  async #open() {
    const raw = this.#config.directory
      ? await file(join(this.#config.directory, "registry.json"), pluginRegistryLimit)
      : bundledRegistryIndex;
    if (digestOf(raw) !== this.#config.digest) throw Error("digest_mismatch");
    const seed = { raw, registry: readIndex(raw), checkedAt: 0, etag: "" };
    let current: Snapshot = seed;
    if (seed.registry.revision > 0) {
      const saved = await this.#latest(seed.registry);
      if (saved) {
        this.#saved = saved;
        try {
          const cached = JSON.parse(await file(saved.path, pluginRegistryLimit * 3)) as Snapshot;
          if (digestOf(cached.raw) !== saved.digest || !Number.isSafeInteger(cached.checkedAt) || cached.checkedAt < 0)
            throw Error("digest_mismatch");
          const registry = check(seed, cached.raw);
          if (registry.revision !== saved.revision) throw Error("digest_mismatch");
          current = {
            registry,
            raw: cached.raw,
            checkedAt: cached.checkedAt,
            etag: etag(cached.etag),
          };
        } catch {
          // Only the exact pinned release is safe to reconstruct offline.
          // Suppress all older entries until an unconditional refresh succeeds.
          if (saved.revision !== seed.registry.revision || saved.digest !== this.#config.digest)
            current = { ...seed, registry: { ...seed.registry, entries: [] } };
        }
      }
    }
    this.#seed = seed;
    this.#current = current;
  }
  async #ready() {
    if (!this.#current) {
      this.#opening ??= this.#open().finally(() => {
        this.#opening = undefined;
      });
      await this.#opening;
    }
    if (!this.#current || !this.#seed) throw Error("invalid_source");
    return { current: this.#current, seed: this.#seed };
  }
  #get(path: string, signal: AbortSignal, tag = "", ref = "dist") {
    return this.#request(`${url}${ref}/${path}`, {
      signal,
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      headers: {
        accept: "application/json",
        "user-agent": "Ramulus-Plugin-Registry",
        ...(tag ? { "if-none-match": tag } : {}),
      },
    });
  }
  #page(snapshot: Snapshot, status: PluginRegistryPage["status"]): PluginRegistryPage {
    return {
      registry: snapshot.registry,
      checkedAt: snapshot.checkedAt,
      status,
      online: snapshot.registry.revision > 0,
      ...(!this.#config.directory ? { indexOnly: true as const } : {}),
      ...(this.#limited > this.#now() ? { retryAt: this.#limited } : {}),
    };
  }
  async list(mode: PluginRegistryMode, signal?: AbortSignal): Promise<PluginRegistryPage> {
    if (mode === "contribution") return this.#contribution(signal);
    const { current, seed } = await this.#ready();
    if (mode === "bundled" || !seed.registry.revision) {
      const entries = this.#config.directory
        ? seed.registry.entries.filter((e) => current.registry.entries.some((c) => c.id === e.id))
        : [];
      return this.#page({ ...seed, registry: { ...seed.registry, entries } }, "bundled");
    }
    if (mode === "local")
      return this.#page(current, current === seed ? "bundled" : current.checkedAt ? "cached" : "offline");
    if (this.#limited > this.#now()) return this.#page(current, "limited");
    const age = this.#now() - current.checkedAt;
    if (mode === "automatic" && current.checkedAt > 0 && age >= 0 && age < ttl) return this.#page(current, "cached");
    this.#refresh ??= this.#update(current).finally(() => {
      this.#refresh = undefined;
    });
    return this.#refresh;
  }
  async #contribution(signal?: AbortSignal): Promise<PluginRegistryPage> {
    if (!this.contributions) throw Error("unsupported_channel");
    const epoch = this.#epoch;
    signal?.throwIfAborted();
    const page = await this.list("refresh");
    signal?.throwIfAborted();
    const { registry, status } = page;
    if (status !== "current" || !registry.commit) return page;
    if (epoch !== this.#epoch) throw Error("scope_changed");
    const deadline = AbortSignal.timeout(15000);
    const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
    let catalog: string;
    try {
      const response = await this.#get("catalog.json", active, "", registry.commit);
      catalog = decode(await readBytes(response, pluginRegistryLimit));
    } catch (error) {
      active.throwIfAborted();
      if (error instanceof Limited) {
        this.#limited = error.retryAt;
        return { ...page, status: "limited", retryAt: error.retryAt };
      }
      return { ...page, status: "offline" };
    }
    active.throwIfAborted();
    if (epoch !== this.#epoch || registry !== this.#current?.registry || !pluginCatalogMatches(registry, catalog))
      throw Error("registry_conflict");
    return { ...page, catalog };
  }
  async #update(previous: Snapshot) {
    try {
      const response = await this.#get("registry.json", AbortSignal.timeout(15000), previous.etag);
      const same = response.status === 304 && !!previous.etag;
      const raw = same ? previous.raw : decode(await readBytes(response, pluginRegistryLimit));
      const registry = check(previous, raw);
      const saved = this.#saved;
      const digest = digestOf(raw);
      if (
        saved &&
        (registry.revision < saved.revision || (registry.revision === saved.revision && digest !== saved.digest))
      )
        throw Error("registry_conflict");
      const checkedAt = this.#now();
      const tag = etag(response.headers.get("etag")) || (same ? previous.etag : "");
      await mkdir(this.#config.cache, { recursive: true, mode: 0o700 });
      const filename = join(this.#config.cache, `${this.#prefix(registry)}${registry.revision}-${digest}.json`);
      const staging = `${filename}.${randomUUID()}`;
      try {
        await writeFile(staging, JSON.stringify({ raw, checkedAt, etag: tag }), {
          flag: "wx",
          mode: 0o600,
        });
        await rename(staging, filename);
      } finally {
        await rm(staging, { force: true }).catch(() => {});
      }
      this.#current = { raw, registry, checkedAt, etag: tag };
      this.#saved = { revision: registry.revision, digest, path: filename };
      if (saved && saved.path !== filename) await rm(saved.path, { force: true }).catch(() => {});
      return this.#page(this.#current, "current");
    } catch (error) {
      if (error instanceof Limited) this.#limited = error.retryAt;
      return this.#page(previous, error instanceof Limited ? "limited" : "offline");
    }
  }
  clear() {
    this.#epoch++;
    this.#packages.clear();
    this.#bytes = 0;
  }
  listed(selection: PluginRegistrySelection) {
    const bundled = !!this.#config.directory && selection.revision === this.#seed?.registry.revision;
    return !!this.#current?.registry.entries.some(
      (e) => e.id === selection.id && (bundled || e.bundleDigest === selection.bundleDigest),
    );
  }
  async load(selection: PluginRegistrySelection, scope: string, signal: AbortSignal) {
    const epoch = this.#epoch;
    signal.throwIfAborted();
    const { current, seed } = await this.#ready();
    const bundled = !!this.#config.directory && selection.revision === seed.registry.revision;
    const { registry } = bundled ? seed : current;
    const entry = registry.entries.find((e) => e.id === selection.id && e.bundleDigest === selection.bundleDigest);
    if (!entry || registry.revision !== selection.revision || !this.listed(selection)) throw Error("registry_conflict");
    const path = `sources/${entry.bundleDigest}.json`;
    const key = digestOf(JSON.stringify([scope, entry.bundleDigest]));
    const now = this.#now();
    for (const [id, pkg] of this.#packages)
      if (now < pkg.at || now - pkg.at >= 7 * 86400000) {
        this.#packages.delete(id);
        this.#bytes -= pkg.size;
      }
    const cached = this.#packages.get(key);
    let raw = cached?.raw;
    if (!raw) {
      if (this.#config.directory && seed.registry.entries.some((e) => e.bundleDigest === entry.bundleDigest))
        raw = await file(join(this.#config.directory, path), pluginBundleBytes);
      else {
        if (bundled || this.#limited > now) throw Error("unavailable");
        try {
          raw = decode(
            await readBytes(
              await this.#get(path, AbortSignal.any([signal, AbortSignal.timeout(30000)])),
              pluginBundleBytes,
            ),
          );
        } catch (err) {
          if (err instanceof Limited) this.#limited = err.retryAt;
          throw err;
        }
      }
    }
    const bundle = await verifyRegistryBundle(raw, entry);
    // The bundle hash does not cover the listing's system-access badge.
    // Only the entry can declare host tools. Escaped names and aliases must
    // go through the same isolated compiler as the community build.
    const files = new Map(bundle.files.map((f) => [f.path, f.source]));
    const main = files.get(pluginSourceEntry([...files.keys()]) ?? "");
    const system = entry.risks.includes("host.full");
    if (!main) throw Error("invalid_source");
    if (system || /defineHost|\\/.test(main)) {
      const result = await compilePlugin(files, AbortSignal.any([signal, AbortSignal.timeout(15000)]));
      if (!result.ok || !!result.script.host !== system) throw Error("digest_mismatch");
    }
    signal.throwIfAborted();
    if (epoch !== this.#epoch || !this.listed(selection)) throw Error("scope_changed");
    if (!bundled) {
      const size = Buffer.byteLength(raw);
      const existing = this.#packages.get(key);
      if (existing) this.#bytes -= existing.size;
      this.#packages.delete(key);
      this.#packages.set(key, { raw, at: existing?.at ?? now, size });
      this.#bytes += size;
      for (const [id, pkg] of this.#packages) {
        if (this.#bytes <= 32 * 1024 * 1024) break;
        this.#bytes -= pkg.size;
        this.#packages.delete(id);
      }
    }
    const { repositoryId, ownerId, commit } = registry;
    return repositoryId && ownerId && commit
      ? {
          bundle,
          entry,
          origin: {
            kind: "registry" as const,
            repository: pluginRepository,
            repositoryId,
            ownerId,
            commit,
            path: entry.id,
            sourceDigest: bundle.sourceDigest,
          },
        }
      : { bundle, entry };
  }
}

// Source checkouts can browse the reviewed index before downloading any
// sources. A packaged copy takes precedence and must pass the same pin.
export function bundledRegistry(dataDir: string, root?: string) {
  if (!import.meta.url?.startsWith("file:")) return;
  const directory = join(
    root ??
      fileURLToPath(
        new URL(
          import.meta.url.endsWith(".mjs") ? "./plugin-registry/" : "../../../../dist/plugin-registry/",
          import.meta.url,
        ),
      ),
    bundledRegistryDigest,
  );
  return new StaticRegistry({
    ...(existsSync(directory) ? { directory } : {}),
    digest: bundledRegistryDigest,
    cache: join(dataDir, "plugin-registry"),
  });
}
