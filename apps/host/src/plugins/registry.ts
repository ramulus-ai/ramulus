import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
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
  pluginRegistryLimit,
  pluginRepository,
  pluginSourceEntry,
  verifyPluginBundle,
} from "@ramulus/core";
import { digestOf } from "../application/plugins/build.ts";
import type { SourceRegistry } from "../application/plugins/registry-port.ts";
import { Limited, readBytes } from "./github-source.ts";
import { verifyPluginSource } from "./source-policy.ts";

const url = `https://raw.githubusercontent.com/${pluginRepository}/dist/`;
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
type Config = { directory: string; digest: string; cache: string; request?: typeof fetch; now?: () => number };
const ttl = 6 * 3600000;
const etag = (tag: unknown) => (typeof tag === "string" && /^(?:W\/)?"[!-~]{1,200}"$/.test(tag) ? tag : "");
const allowed = (a: PluginRegistry, b: PluginRegistry) => a.repositoryId === b.repositoryId && a.ownerId === b.ownerId;
function check(previous: Snapshot, raw: string) {
  const registry = decodeRegistry(raw);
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
  readonly #config: Config;
  readonly #request: typeof fetch;
  readonly #now: () => number;
  #current?: Snapshot;
  #seed?: Snapshot;
  #opening: Promise<void> | undefined;
  #refresh: Promise<PluginRegistryPage> | undefined;
  #limited = 0;
  #bytes = 0;
  #epoch = 0;
  readonly #packages = new Map<string, { raw: string; at: number; size: number }>();
  constructor(config: Config) {
    this.#config = config;
    this.#request = config.request ?? fetch;
    this.#now = config.now ?? Date.now;
  }
  #location(registry: PluginRegistry) {
    return join(this.#config.cache, `public-v1-${registry.ownerId}-${registry.repositoryId}.json`);
  }
  async #open() {
    const raw = await file(join(this.#config.directory, "registry.json"), pluginRegistryLimit);
    if (digestOf(raw) !== this.#config.digest) throw Error("digest_mismatch");
    const seed = { raw, registry: decodeRegistry(raw), checkedAt: 0, etag: "" };
    let current: Snapshot = seed;
    if (seed.registry.revision > 0) {
      try {
        const cached = JSON.parse(await file(this.#location(seed.registry), pluginRegistryLimit * 3)) as Snapshot & {
          digest: string;
        };
        if (digestOf(cached.raw) !== cached.digest || !Number.isSafeInteger(cached.checkedAt))
          throw Error("digest_mismatch");
        const registry = decodeRegistry(cached.raw);
        if (registry.revision >= seed.registry.revision) {
          current = {
            registry: check(seed, cached.raw),
            raw: cached.raw,
            checkedAt: cached.checkedAt,
            etag: etag(cached.etag),
          };
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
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
  #get(path: string, signal: AbortSignal, tag = "") {
    return this.#request(url + path, {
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
      ...(this.#limited > this.#now() ? { retryAt: this.#limited } : {}),
    };
  }
  async list(mode: PluginRegistryMode) {
    const { current, seed } = await this.#ready();
    if (mode === "bundled" || !seed.registry.revision) {
      const entries = seed.registry.entries.filter((e) => current.registry.entries.some((c) => c.id === e.id));
      return this.#page({ ...seed, registry: { ...seed.registry, entries } }, "bundled");
    }
    if (mode === "local") return this.#page(current, current === seed ? "bundled" : "cached");
    if (this.#limited > this.#now()) return this.#page(current, "limited");
    const age = this.#now() - current.checkedAt;
    if (mode === "automatic" && current.checkedAt > 0 && age >= 0 && age < ttl) return this.#page(current, "cached");
    this.#refresh ??= this.#update(current).finally(() => {
      this.#refresh = undefined;
    });
    return this.#refresh;
  }
  async #update(previous: Snapshot) {
    try {
      const response = await this.#get("registry.json", AbortSignal.timeout(15000), previous.etag);
      const same = response.status === 304 && !!previous.etag;
      const raw = same ? previous.raw : decode(await readBytes(response, pluginRegistryLimit));
      const registry = check(previous, raw);
      const checkedAt = this.#now();
      const tag = etag(response.headers.get("etag")) || (same ? previous.etag : "");
      await mkdir(this.#config.cache, { recursive: true, mode: 0o700 });
      const filename = this.#location(registry);
      const staging = `${filename}.${randomUUID()}`;
      try {
        await writeFile(staging, JSON.stringify({ raw, digest: digestOf(raw), checkedAt, etag: tag }), {
          flag: "wx",
          mode: 0o600,
        });
        await rename(staging, filename);
      } finally {
        await rm(staging, { force: true }).catch(() => {});
      }
      this.#current = { raw, registry, checkedAt, etag: tag };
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
  async load(selection: PluginRegistrySelection, scope: string, signal: AbortSignal) {
    const epoch = this.#epoch;
    signal.throwIfAborted();
    const { current, seed } = await this.#ready();
    const bundled = selection.revision === seed.registry.revision;
    const { registry } = bundled ? seed : current;
    const entry = registry.entries.find((e) => e.id === selection.id && e.bundleDigest === selection.bundleDigest);
    const listed = () =>
      this.#current?.registry.entries.some(
        (e) => e.id === selection.id && (bundled || e.bundleDigest === selection.bundleDigest),
      );
    if (!entry || registry.revision !== selection.revision || !listed()) throw Error("registry_conflict");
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
      if (seed.registry.entries.some((e) => e.bundleDigest === entry.bundleDigest))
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
    signal.throwIfAborted();
    if (epoch !== this.#epoch || !listed()) throw Error("scope_changed");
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
      : { bundle };
  }
}

// This pin is a local source snapshot. Only a verified release snapshot
// with stable repository IDs can turn on the fixed GitHub read path.
export const bundledRegistryDigest = "6a4afd5b1863a44eaaeec7b19ef8f55714341b102798b5125a616c39d6ebc341";
export function bundledRegistry(dataDir: string) {
  if (!import.meta.url?.startsWith("file:")) return;
  const directory = join(
    fileURLToPath(new URL("../../../../dist/plugin-registry/", import.meta.url)),
    bundledRegistryDigest,
  );
  if (!existsSync(join(directory, "registry.json"))) return;
  return new StaticRegistry({ directory, digest: bundledRegistryDigest, cache: join(dataDir, "plugin-registry") });
}
