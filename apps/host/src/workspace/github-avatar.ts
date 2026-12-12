// SSRF-safe, disk-cached GitHub avatar fetcher for Projects and Workspaces/Worktrees.
// Follows redirects strictly within github.com / *.githubusercontent.com, verifies image magic bytes,
// serves fresh disk hits (15m TTL), conditionally revalidates stale entries via upstream If-None-Match (304),
// retains stale disk bytes as offline fallback, and bounds failed probes (10m TTL) with single-flight deduplication.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isValidGitHubOwner } from "@ramulus/core";

const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 6_000;
const MAX_AVATAR_BYTES = 512 * 1024;
const FRESH_TTL_MS = 15 * 60_000;
const NEGATIVE_TTL_MS = 10 * 60_000;

export interface CachedAvatarResult {
  bytes: Uint8Array;
  mime: string;
  etag: string;
  fetchedAt: number;
}

interface DiskAvatarMeta {
  mime: string;
  etag: string;
  fetchedAt: number;
  upstreamUrl?: string;
  upstreamEtag?: string;
}

interface DiskAvatarEntry extends CachedAvatarResult {
  upstreamUrl?: string;
  upstreamEtag?: string;
}

export interface GitHubAvatarServiceOptions {
  dataDir: string;
  fetch?: typeof fetch;
  now?: () => number;
}

function isAllowedAvatarUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    const host = url.hostname.toLowerCase();
    if (host === "github.com" || host === "avatars.githubusercontent.com" || host.endsWith(".githubusercontent.com")) {
      return url;
    }
    return null;
  } catch {
    return null;
  }
}

/** Validates raw raster magic bytes so HTML/SVG/text error pages can never slip through as images. */
export function detectSafeImageMime(bytes: Uint8Array): string | null {
  if (bytes.byteLength < 12) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  // GIF: GIF87a / GIF89a
  if (
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38 &&
    (bytes[4] === 0x37 || bytes[4] === 0x39) &&
    bytes[5] === 0x61
  ) {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }
  return null;
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    return buf.byteLength > maxBytes ? null : buf;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

export class GitHubAvatarService {
  private readonly cacheDir: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly inflight = new Map<string, Promise<CachedAvatarResult | null>>();
  private readonly negativeCache = new Map<string, number>();

  constructor(options: GitHubAvatarServiceOptions) {
    this.cacheDir = join(options.dataDir, "avatars", "github");
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
  }

  private diskPaths(key: string): { binPath: string; metaPath: string } {
    return {
      binPath: join(this.cacheDir, `${key}.bin`),
      metaPath: join(this.cacheDir, `${key}.meta.json`),
    };
  }

  private readDisk(key: string): DiskAvatarEntry | null {
    const { binPath, metaPath } = this.diskPaths(key);
    if (!existsSync(binPath) || !existsSync(metaPath)) return null;
    try {
      const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Partial<DiskAvatarMeta>;
      if (typeof meta.mime !== "string" || typeof meta.etag !== "string" || typeof meta.fetchedAt !== "number") {
        return null;
      }
      const bytes = new Uint8Array(readFileSync(binPath));
      if (!detectSafeImageMime(bytes)) return null;
      return {
        bytes,
        mime: meta.mime,
        etag: meta.etag,
        fetchedAt: meta.fetchedAt,
        ...(typeof meta.upstreamUrl === "string" && meta.upstreamUrl ? { upstreamUrl: meta.upstreamUrl } : {}),
        ...(typeof meta.upstreamEtag === "string" && meta.upstreamEtag ? { upstreamEtag: meta.upstreamEtag } : {}),
      };
    } catch {
      return null;
    }
  }

  private buildDiskMeta(entry: DiskAvatarEntry): DiskAvatarMeta {
    return {
      mime: entry.mime,
      etag: entry.etag,
      fetchedAt: entry.fetchedAt,
      ...(entry.upstreamUrl ? { upstreamUrl: entry.upstreamUrl } : {}),
      ...(entry.upstreamEtag ? { upstreamEtag: entry.upstreamEtag } : {}),
    };
  }

  private writeMeta(key: string, entry: DiskAvatarEntry): void {
    try {
      mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
      const { metaPath } = this.diskPaths(key);
      const tmpMeta = `${metaPath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      writeFileSync(tmpMeta, JSON.stringify(this.buildDiskMeta(entry)), { mode: 0o600 });
      renameSync(tmpMeta, metaPath);
    } catch {
      // Best-effort metadata update; existing disk cache stays valid.
    }
  }

  private writeDisk(key: string, entry: DiskAvatarEntry): void {
    try {
      mkdirSync(this.cacheDir, { recursive: true, mode: 0o700 });
      const { binPath, metaPath } = this.diskPaths(key);
      const tmpBin = `${binPath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      const tmpMeta = `${metaPath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
      writeFileSync(tmpBin, entry.bytes, { mode: 0o600 });
      writeFileSync(tmpMeta, JSON.stringify(this.buildDiskMeta(entry)), { mode: 0o600 });
      renameSync(tmpBin, binPath);
      renameSync(tmpMeta, metaPath);
    } catch {
      // Best-effort disk cache write; still serve the live fetched image.
    }
  }

  private async fetchFromGitHub(
    owner: string,
    options?: { signal?: AbortSignal | undefined; conditional?: { url: string; etag: string } | undefined },
  ): Promise<
    { kind: "fresh"; entry: DiskAvatarEntry } | { kind: "not_modified"; upstreamEtag?: string } | { kind: "error" }
  > {
    let currentUrl = `https://github.com/${encodeURIComponent(owner)}.png?size=160`;
    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), FETCH_TIMEOUT_MS);
    const combinedSignal = options?.signal
      ? AbortSignal.any([options.signal, timeoutController.signal])
      : timeoutController.signal;

    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const checked = isAllowedAvatarUrl(currentUrl);
        if (!checked) return { kind: "error" };
        const hopUrl = checked.toString();
        const conditionalMatch = options?.conditional?.url === hopUrl ? options.conditional.etag : null;
        const headers: Record<string, string> = {
          accept: "image/png,image/webp,image/jpeg,image/gif;q=0.9,*/*;q=0.1",
          "user-agent": "Ramulus-Host/1.0",
          ...(conditionalMatch ? { "if-none-match": conditionalMatch } : {}),
        };
        const response = await this.fetchImpl(hopUrl, {
          method: "GET",
          redirect: "manual",
          headers,
          signal: combinedSignal,
        });

        if (response.status === 304) {
          await response.body?.cancel().catch(() => {});
          if (!conditionalMatch) return { kind: "error" };
          const nextEtag = response.headers.get("etag")?.trim();
          return { kind: "not_modified", ...(nextEtag ? { upstreamEtag: nextEtag } : {}) };
        }

        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location");
          await response.body?.cancel().catch(() => {});
          if (!location || hop === MAX_REDIRECTS) return { kind: "error" };
          try {
            currentUrl = new URL(location, checked).toString();
          } catch {
            return { kind: "error" };
          }
          continue;
        }

        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          return { kind: "error" };
        }

        const bytes = await readBoundedBytes(response, MAX_AVATAR_BYTES);
        if (!bytes) return { kind: "error" };
        const mime = detectSafeImageMime(bytes);
        if (!mime) return { kind: "error" };

        const digest = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
        const upstreamEtag = response.headers.get("etag")?.trim();
        return {
          kind: "fresh",
          entry: {
            bytes,
            mime,
            etag: `"gh-${owner.toLowerCase()}-${digest}"`,
            fetchedAt: this.now(),
            upstreamUrl: hopUrl,
            ...(upstreamEtag ? { upstreamEtag } : {}),
          },
        };
      }
      return { kind: "error" };
    } catch {
      return { kind: "error" };
    } finally {
      clearTimeout(timer);
    }
  }

  private recordNegativeBackoff(key: string): void {
    const exp = this.now() + NEGATIVE_TTL_MS;
    if (this.negativeCache.size >= 256) {
      const nowTs = this.now();
      for (const [k, until] of this.negativeCache) {
        if (until <= nowTs) this.negativeCache.delete(k);
      }
      if (this.negativeCache.size >= 256) {
        const oldest = this.negativeCache.keys().next().value;
        if (oldest !== undefined) this.negativeCache.delete(oldest);
      }
    }
    this.negativeCache.set(key, exp);
  }

  async get(owner: string, options?: { refresh?: boolean; signal?: AbortSignal }): Promise<CachedAvatarResult | null> {
    const trimmed = owner.trim();
    if (!isValidGitHubOwner(trimmed)) return null;
    const key = trimmed.toLowerCase();
    const now = this.now();
    const disk = this.readDisk(key);

    if (!options?.refresh) {
      if (disk && now - disk.fetchedAt < FRESH_TTL_MS) {
        return disk;
      }
      const negUntil = this.negativeCache.get(key);
      if (negUntil !== undefined && now < negUntil) {
        return disk;
      }
    }

    const inflightKey = options?.refresh ? `${key}:refresh` : key;
    const existing = this.inflight.get(inflightKey);
    if (existing) return existing;

    const conditional =
      !options?.refresh && disk?.upstreamUrl && disk?.upstreamEtag
        ? { url: disk.upstreamUrl, etag: disk.upstreamEtag }
        : undefined;

    const promise = (async () => {
      const outcome = await this.fetchFromGitHub(trimmed, {
        ...(options?.signal ? { signal: options.signal } : {}),
        ...(conditional ? { conditional } : {}),
      });
      if (outcome.kind === "fresh") {
        this.negativeCache.delete(key);
        this.writeDisk(key, outcome.entry);
        return outcome.entry;
      }
      if (outcome.kind === "not_modified" && disk) {
        const updated: DiskAvatarEntry = {
          ...disk,
          fetchedAt: this.now(),
          ...(outcome.upstreamEtag ? { upstreamEtag: outcome.upstreamEtag } : {}),
        };
        this.negativeCache.delete(key);
        this.writeMeta(key, updated);
        return updated;
      }
      // Do not poison negative cache when a single caller aborted the request.
      if (options?.signal?.aborted) {
        return !options?.refresh && disk ? disk : null;
      }
      // Record brief backoff so offline/unreachable upstreams are not hammered; keep stale disk avatar for normal reads.
      this.recordNegativeBackoff(key);
      if (!options?.refresh && disk) return disk;
      return null;
    })().finally(() => {
      this.inflight.delete(inflightKey);
    });

    this.inflight.set(inflightKey, promise);
    return promise;
  }
}
