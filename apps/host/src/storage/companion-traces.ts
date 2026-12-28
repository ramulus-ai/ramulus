import { createHash, type Hash } from "node:crypto";
import type { BigIntStats, WriteStream } from "node:fs";
import { type FileHandle, open, stat } from "node:fs/promises";
import { setImmediate } from "node:timers/promises";

const CHUNK = 64 * 1024;
const PREFIX_CHUNK = 512 * 1024;
const MAX_ATTEMPTS = 4;
const UNSTABLE_TRACE = "Companion trace changed while reading";
const MAX_INDEXES = 24;
const MAX_POINTS = 8192;
const RECORD_STRIDE = 128;
const BYTE_STRIDE = 256 * 1024;

export interface TraceReadCounts {
  bytesRead: number;
  readAheadBytes: number;
  parsed: number;
}

type Point = { offset: number; byte: number };
type TraceIndex = {
  generation: string;
  version: BigIntStats;
  // A verified append during construction can leave the file longer than
  // the indexed snapshot. Only the page read can use this later version.
  verified: BigIntStats;
  points: Point[];
  stride: number;
  total: number;
  // An unterminated line can already be valid JSON. Count it for this page
  // but always reconsider it, from its first byte, after an append.
  complete: Point;
  digest: Hash;
};
type Page = { entries: unknown[]; total: number; hasMore: boolean; generation?: string };
type Build = { version: BigIntStats; task: Promise<TraceIndex>; controller: AbortController; readers: number };
type Options = {
  offset?: number;
  limit?: number;
  signal?: AbortSignal;
  matches?: (value: unknown) => boolean;
  counts?: TraceReadCounts;
};

class TraceChanged extends Error {}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

function sameVersion(a: BigIntStats, b: BigIntStats): boolean {
  return sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

// Never expose filesystem identifiers. A validated append can keep the
// generation of its immutable prefix. Filtered scans without an index use
// the exact snapshot, so a changed file conservatively restarts pagination.
function generationOf(v: BigIntStats): string {
  return createHash("sha256")
    .update([v.dev, v.ino, v.birthtimeNs, v.size, v.mtimeNs, v.ctimeNs].join(":"))
    .digest("base64url");
}

async function readChunk(
  file: FileHandle,
  byte: number,
  end: number,
  signal: AbortSignal,
  counts?: TraceReadCounts,
  scratch?: Buffer,
) {
  signal.throwIfAborted();
  const buffer = scratch ?? Buffer.allocUnsafe(Math.min(end - byte, CHUNK));
  const { bytesRead } = await file.read(buffer, 0, Math.min(end - byte, buffer.length), byte);
  signal.throwIfAborted();
  if (!bytesRead) throw new TraceChanged();
  if (counts) counts.bytesRead += bytesRead;
  return bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead);
}

type TracePrefix = Pick<TraceIndex, "complete" | "digest">;
type TraceWriter = Pick<WriteStream, "bytesWritten" | "once">;

// A writer's byte counter accounts for growth, but an in-place edit can
// change any earlier record without changing that counter or the file size.
async function matchesPrefix(file: FileHandle, prefix: TracePrefix, signal: AbortSignal, counts?: TraceReadCounts) {
  signal.throwIfAborted();
  // Hash.update consumes each block synchronously. Only this pass can reuse
  // its buffer, since the JSONL scanner retains fragments across reads.
  const scratch = Buffer.allocUnsafe(Math.min(prefix.complete.byte, PREFIX_CHUNK));
  const hash = createHash("sha256");
  for (let pos = 0; pos < prefix.complete.byte; ) {
    const chunk = await readChunk(file, pos, prefix.complete.byte, signal, counts, scratch);
    hash.update(chunk);
    pos += chunk.length;
  }
  return hash.digest().equals(prefix.digest.copy().digest());
}

// Split on LF bytes, decoding only complete lines so a split UTF-8 character
// or a large tool input survives. Each I/O completion yields to other requests.
async function scan(
  file: FileHandle,
  start: number,
  end: number,
  signal: AbortSignal,
  counts: TraceReadCounts | undefined,
  visit: (value: unknown, byte: number, terminated: boolean) => boolean,
  digest?: Hash,
): Promise<number> {
  let lineStart = start;
  let fragments: Buffer[] = [];
  function consume(last: Buffer, terminated: boolean): boolean {
    const raw = fragments.length ? Buffer.concat([...fragments, last]) : last;
    fragments = [];
    const text = raw.toString("utf8").trim();
    if (!text) return true;
    if (counts) counts.parsed++;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return true;
    }
    // CompanionTurnTracePage accepts records only. Ignore other JSON values
    // before counting so filters, checkpoints and the SDK agree on offsets.
    if (value === null || typeof value !== "object" || Array.isArray(value)) return true;
    return visit(value, lineStart, terminated);
  }
  for (let pos = start; pos < end; ) {
    const chunk = await readChunk(file, pos, end, signal, counts);
    const lastLF = chunk.lastIndexOf(10);
    if (digest && lastLF >= 0) {
      for (const fragment of fragments) digest.update(fragment);
      digest.update(chunk.subarray(0, lastLF + 1));
    }
    let from = 0;
    let lines = 0;
    for (let lf = chunk.indexOf(10); lf !== -1; lf = chunk.indexOf(10, from)) {
      if (++lines % 512 === 0) {
        // A chunk of tiny or malformed lines can contain many thousands of parses.
        signal.throwIfAborted();
        await setImmediate();
        signal.throwIfAborted();
      }
      if (!consume(chunk.subarray(from, lf), true)) {
        if (counts) counts.readAheadBytes += chunk.length - lf - 1;
        return pos + lf + 1;
      }
      from = lf + 1;
      lineStart = pos + from;
    }
    if (from < chunk.length) fragments.push(chunk.subarray(from));
    pos += chunk.length;
  }
  if (fragments.length) consume(Buffer.alloc(0), false);
  return lineStart;
}

// The dispatcher owns one reader. Only byte positions and counts survive a
// request, never trace bodies or access decisions. LRU and per-file caps bound
// retained memory. Untrusted growth must prove the old prefix before reuse.
export class CompanionTraceReader {
  private readonly indexes = new Map<string, TraceIndex>();
  private readonly builds = new Map<string, Build>();
  private readonly writers = new Map<string, TraceWriter>();
  private readonly shutdown = new AbortController();

  trackWriter(path: string, stream: TraceWriter): void {
    this.writers.set(path, stream);
    stream.once("close", () => {
      if (this.writers.get(path) === stream) this.writers.delete(path);
    });
  }

  close(): void {
    this.shutdown.abort();
    this.indexes.clear();
    this.writers.clear();
  }

  async read(path: string, options: Options = {}): Promise<Page> {
    const signal = options.signal ? AbortSignal.any([options.signal, this.shutdown.signal]) : this.shutdown.signal;
    const offset = Math.max(0, Math.trunc(options.offset ?? 0));
    const limit = Math.min(500, Math.max(1, Math.trunc(options.limit ?? 100)));
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      signal.throwIfAborted();
      try {
        const version = await stat(path, { bigint: true });
        const index = options.matches ? null : await this.index(path, version, signal, options.counts);
        const entries: unknown[] = [];
        if (index && offset >= index.total) {
          if (!sameVersion(version, await stat(path, { bigint: true }))) continue;
          signal.throwIfAborted();
          return { entries, total: index.total, hasMore: false, generation: index.generation };
        }
        let point: Point = { byte: 0, offset: 0 };
        if (index) {
          let lo = 0;
          let hi = index.points.length;
          while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if ((index.points[mid]?.offset ?? Infinity) <= offset) lo = mid + 1;
            else hi = mid;
          }
          point = index.points[lo - 1] ?? point;
        }
        let seen = point.offset;
        // The index digest only covers the build. Require a stable version
        // around the entire page so a transient rewrite cannot leak through.
        await this.withFile(
          path,
          index?.verified ?? version,
          signal,
          async (file) => {
            const digest = !index && this.writers.has(path) ? createHash("sha256") : undefined;
            const byte = await scan(
              file,
              point.byte,
              Number(version.size),
              signal,
              options.counts,
              (value) => {
                if (options.matches && !options.matches(value)) return true;
                if (seen++ >= offset && entries.length < limit) entries.push(value);
                return !index || entries.length < limit;
              },
              digest,
            );
            return digest ? { complete: { byte, offset: seen }, digest } : null;
          },
          options.counts,
        );
        const total = index?.total ?? seen;
        return {
          entries,
          total,
          hasMore: offset + entries.length < total,
          generation: index?.generation ?? generationOf(version),
        };
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof TraceChanged) continue;
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        this.indexes.delete(path);
        return { entries: [], total: 0, hasMore: false };
      }
    }
    throw new Error(UNSTABLE_TRACE);
  }

  private async withFile<T extends TracePrefix | null>(
    path: string,
    version: BigIntStats,
    signal: AbortSignal,
    read: (file: FileHandle) => Promise<T>,
    counts?: TraceReadCounts,
  ): Promise<{ result: T; verified: BigIntStats }> {
    signal.throwIfAborted();
    const owner = this.writers.get(path);
    const written = owner?.bytesWritten;
    // Only accept a live append after checking the captured prefix below.
    const grew = (current: BigIntStats) =>
      owner &&
      written !== undefined &&
      this.writers.get(path) === owner &&
      sameFile(current, version) &&
      current.size > version.size &&
      owner.bytesWritten - written === Number(current.size - version.size);
    const file = await open(path, "r");
    try {
      const opened = await file.stat({ bigint: true });
      const openedAtVersion = sameVersion(version, opened);
      if (!openedAtVersion && !grew(opened)) throw new TraceChanged();
      const result = await read(file);
      let current = await stat(path, { bigint: true });
      if (!openedAtVersion || !sameVersion(version, current)) {
        // A partial final line is outside the digest. Retry it at a new
        // boundary, just as we do for a rotation or a concurrent rewrite.
        if (!result || result.complete.byte !== Number(version.size)) throw new TraceChanged();
        // If the writer advances during verification, keep the captured
        // page and recheck every byte against a fresh, stable version.
        // Bound continuous growth without repeating the entire JSON scan.
        for (let check = 0; ; check++) {
          if (!grew(current)) throw new TraceChanged();
          if (check === MAX_ATTEMPTS) throw new Error(UNSTABLE_TRACE);
          if (!(await matchesPrefix(file, result, signal, counts))) throw new TraceChanged();
          const after = await stat(path, { bigint: true });
          if (sameVersion(current, after)) break;
          if (after.size <= current.size) throw new TraceChanged();
          current = after;
        }
      }
      signal.throwIfAborted();
      return { result, verified: current };
    } finally {
      await file.close();
    }
  }

  private async index(path: string, version: BigIntStats, signal: AbortSignal, counts?: TraceReadCounts) {
    signal.throwIfAborted();
    const old = this.indexes.get(path);
    if (old && sameVersion(old.version, version)) {
      this.indexes.delete(path);
      this.indexes.set(path, old);
      return old;
    }
    let build = this.builds.get(path);
    if (!build || build.controller.signal.aborted || !sameVersion(build.version, version)) {
      const controller = new AbortController();
      const task: Promise<TraceIndex> = this.build(path, version, old, controller.signal, counts)
        .then((result) => {
          if (this.builds.get(path)?.task === task && !controller.signal.aborted) {
            this.indexes.delete(path);
            this.indexes.set(path, result);
            if (this.indexes.size > MAX_INDEXES) {
              const oldest = this.indexes.keys().next().value;
              if (oldest !== undefined) this.indexes.delete(oldest);
            }
          }
          return result;
        })
        .finally(() => {
          if (this.builds.get(path)?.task === task) this.builds.delete(path);
        });
      build = { version, controller, task, readers: 0 };
      this.builds.set(path, build);
    }
    build.readers++;
    const current = build;
    let cleanup: () => void;
    return new Promise<TraceIndex>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      current.task.then(resolve, reject);
      cleanup = () => signal.removeEventListener("abort", abort);
    }).finally(() => {
      cleanup();
      if (!--current.readers) current.controller.abort();
    });
  }

  private async build(
    path: string,
    version: BigIntStats,
    old: TraceIndex | undefined,
    signal: AbortSignal,
    counts?: TraceReadCounts,
  ) {
    const buildIndex = async (file: FileHandle): Promise<Omit<TraceIndex, "verified">> => {
      let prior: TraceIndex | undefined;
      if (
        old &&
        sameFile(old.version, version) &&
        old.version.size < version.size &&
        // An append during the last build already forced a full digest
        // check against this version. Reuse it only for the identical
        // file and timestamps. Later growth or a rewrite needs a new pass.
        (sameVersion(old.verified, version) || (await matchesPrefix(file, old, signal, counts)))
      ) {
        prior = old;
      }
      const digest = prior?.digest.copy() ?? createHash("sha256");
      let points = prior?.points.slice() ?? [];
      let total = prior?.complete.offset ?? 0;
      let completeCount = total;
      let stride = prior?.stride ?? 1;
      const byte = await scan(
        file,
        prior?.complete.byte ?? 0,
        Number(version.size),
        signal,
        counts,
        (_, start, terminated) => {
          if (terminated) {
            const last = points.at(-1);
            if (!last || total - last.offset >= RECORD_STRIDE * stride || start - last.byte >= BYTE_STRIDE * stride) {
              if (points.length >= MAX_POINTS) {
                points = points.filter((_, i) => i % 2 === 0);
                stride *= 2;
              }
              points.push({ offset: total, byte: start });
            }
            completeCount++;
          }
          total++;
          return true;
        },
        digest,
      );
      // A previously counted unterminated entry can be replaced or
      // invalidated even by an append. Do not carry its generation across.
      const generation = prior && prior.total === prior.complete.offset ? prior.generation : generationOf(version);
      return { version, generation, points, stride, total, complete: { offset: completeCount, byte }, digest };
    };
    const { result, verified } = await this.withFile(path, version, signal, buildIndex, counts);
    return { ...result, verified };
  }
}
