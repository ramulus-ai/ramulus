// External spill storage for large tool_call outputs (> 40 KiB) with append-only async writes,
// bounded 50 MiB per-item cap, 16 KiB head + 24 KiB rolling tail previews, paginated UTF-8 reads,
// and retention cleanup.
import { chmodSync, copyFileSync, existsSync, mkdirSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import { type FileHandle, mkdir, open, opendir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";
import type { ToolOutputChunk } from "@ramulus/core";

export const INLINE_TOOL_OUTPUT_MAX_BYTES = 40 * 1024;
const TOOL_OUTPUT_HEAD_BYTES = 16 * 1024;
const TOOL_OUTPUT_TAIL_BYTES = 24 * 1024;
const MAX_TOOL_OUTPUT_SPILL_BYTES = 50 * 1024 * 1024;
const DEFAULT_PAGE_LIMIT = 64 * 1024;
const MAX_PAGE_LIMIT = 128 * 1024;
const DEFAULT_PRUNE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const DEFAULT_PRUNE_MAX_TOTAL_BYTES = 512 * 1024 * 1024;
const RECONCILE_OUTPUTS_MS = 60 * 60_000;
type RetentionOptions = { maxAgeMs?: number; maxTotalBytes?: number; now?: number };

function safeSegment(id: string): string {
  return id.replace(/[^A-Za-z0-9_.-]/g, "_");
}

function utf8Width(lead: number): number {
  return lead < 0x80 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : 4;
}

function trimUtf8End(buf: Buffer): Buffer {
  let end = buf.length;
  let cont = 0;
  while (end > 0 && cont < 4 && ((buf[end - 1] ?? 0) & 0xc0) === 0x80) {
    end--;
    cont++;
  }
  if (end > 0) {
    const lead = buf[end - 1] ?? 0;
    const expected = utf8Width(lead);
    if (buf.length - (end - 1) < expected) {
      return buf.subarray(0, end - 1);
    }
  }
  return buf;
}

function trimUtf8Start(buf: Buffer): Buffer {
  let start = 0;
  while (start < buf.length && start < 4 && ((buf[start] ?? 0) & 0xc0) === 0x80) {
    start++;
  }
  return buf.subarray(start);
}

function pageRange(offsetRaw: number, limitRaw: number) {
  const offset = Math.max(0, Math.trunc(Number.isFinite(offsetRaw) ? offsetRaw : 0));
  const limit = Math.min(
    MAX_PAGE_LIMIT,
    Math.max(1, Math.trunc(Number.isFinite(limitRaw) ? limitRaw : DEFAULT_PAGE_LIMIT)),
  );
  // An unaligned seek can skip up to three bytes before a four-byte character.
  return { offset, limit, readLength: Math.max(7, limit) };
}

// Readers advance by the UTF-8 length of text. Drop any incomplete final
// code point and let even a one-byte request consume one whole character.
function outputPage(itemId: string, offset: number, limit: number, totalBytes: number, buf: Buffer): ToolOutputChunk {
  const aligned = trimUtf8Start(buf);
  const start = offset + (buf.length - aligned.length);
  const complete = trimUtf8End(aligned);
  const page =
    complete.length <= limit
      ? complete
      : trimUtf8End(complete.subarray(0, Math.max(limit, utf8Width(complete[0] ?? 0))));
  return {
    itemId,
    offset: start,
    totalBytes,
    text: page.toString("utf8"),
    hasMore: page.length > 0 && (page.length < complete.length || offset + buf.length < totalBytes),
  };
}

export function inlineToolOutputPage(
  itemId: string,
  text: string,
  offsetRaw: number,
  limitRaw: number,
): ToolOutputChunk {
  const { offset, limit, readLength } = pageRange(offsetRaw, limitRaw);
  const buf = Buffer.from(text);
  return outputPage(itemId, offset, limit, buf.length, buf.subarray(offset, offset + readLength));
}

function formatToolOutputPreview(head: Buffer, tail: Buffer, totalBytes: number): string {
  const headStr = trimUtf8End(head).toString("utf8");
  const tailStr = trimUtf8Start(tail).toString("utf8");
  const omitted = Math.max(0, totalBytes - head.length - tail.length);
  return `${headStr}\n\n… [${omitted} bytes omitted — load full output to inspect] …\n\n${tailStr}`;
}

/**
 * Truncate a large tool output to a 16 KiB head + 24 KiB tail preview while preserving
 * UTF-8 boundaries cleanly.
 */
export function truncateToolOutput(full: string): {
  preview: string;
  truncated: boolean;
  totalBytes: number;
} {
  const totalBytes = Buffer.byteLength(full);
  if (totalBytes <= INLINE_TOOL_OUTPUT_MAX_BYTES) {
    return { preview: full, truncated: false, totalBytes };
  }
  const head = Buffer.from(full.slice(0, TOOL_OUTPUT_HEAD_BYTES)).subarray(0, TOOL_OUTPUT_HEAD_BYTES);
  const tail = Buffer.from(full.slice(-TOOL_OUTPUT_TAIL_BYTES)).subarray(-TOOL_OUTPUT_TAIL_BYTES);
  return {
    preview: formatToolOutputPreview(head, tail, totalBytes),
    truncated: true,
    totalBytes,
  };
}

// Each producer awaits its disk write before pulling the next native event. Up to eight
// writers encode at most 64 Ki UTF-16 units (192 KiB UTF-8) each at a time across the Host.
const SPILL_WRITE_UNITS = 64 * 1024;
const SPILL_WRITE_COALESCE_BYTES = 32 * 1024;
const UTF8_REPLACEMENT = Buffer.from("\uFFFD");
let availableWriters = 8;
const waitingWriters: (() => void)[] = [];

async function withSpillWriter<T>(operation: () => Promise<T>): Promise<T> {
  if (availableWriters > 0) availableWriters--;
  else await new Promise<void>((resolve) => waitingWriters.push(resolve));
  try {
    return await operation();
  } finally {
    const next = waitingWriters.shift();
    if (next) next();
    else availableWriters++;
  }
}

type SpillTarget = { dir: string; filePath: string; onSettled?: () => void };

export class ToolOutputSpill {
  private head = Buffer.alloc(0);
  private readonly tailRing = Buffer.allocUnsafe(TOOL_OUTPUT_TAIL_BYTES);
  private tailLen = 0;
  private tailPos = 0;
  private pendingHighSurrogate = 0;
  private total = 0;
  private spilled = 0;
  private pendingWriteChunks: Buffer[] = [];
  private pendingWriteBytes = 0;
  private file: FileHandle | undefined;
  private writing: Promise<void> | undefined;
  private finishing: Promise<void> | undefined;
  private readonly target: SpillTarget | null;

  constructor(target: SpillTarget | null) {
    this.target = target;
  }

  get totalBytes(): number {
    // The runtime snapshots the final preview and count before calling finish().
    return this.total + (this.pendingHighSurrogate ? UTF8_REPLACEMENT.length : 0);
  }
  get spilledBytes(): number {
    return this.spilled + this.pendingWriteBytes;
  }
  get tail(): Buffer {
    if (this.tailLen === 0) return Buffer.alloc(0);
    if (this.tailLen < TOOL_OUTPUT_TAIL_BYTES) {
      return Buffer.from(this.tailRing.subarray(0, this.tailLen));
    }
    if (this.tailPos === 0) {
      return Buffer.from(this.tailRing);
    }
    const out = Buffer.allocUnsafe(TOOL_OUTPUT_TAIL_BYTES);
    const first = TOOL_OUTPUT_TAIL_BYTES - this.tailPos;
    this.tailRing.copy(out, 0, this.tailPos, TOOL_OUTPUT_TAIL_BYTES);
    this.tailRing.copy(out, first, 0, this.tailPos);
    return out;
  }
  preview(): string {
    const tail = this.tail;
    if (!this.pendingHighSurrogate) return formatToolOutputPreview(this.head, tail, this.total);
    // Project an unmatched unit as UTF-8 would, without committing it to the ring or log.
    const head =
      this.head.length < TOOL_OUTPUT_HEAD_BYTES
        ? Buffer.concat([this.head, UTF8_REPLACEMENT]).subarray(0, TOOL_OUTPUT_HEAD_BYTES)
        : this.head;
    return formatToolOutputPreview(
      head,
      Buffer.concat([tail, UTF8_REPLACEMENT]).subarray(-TOOL_OUTPUT_TAIL_BYTES),
      this.totalBytes,
    );
  }

  private pushTail(chunk: Buffer): void {
    const cap = TOOL_OUTPUT_TAIL_BYTES;
    if (chunk.length >= cap) {
      chunk.copy(this.tailRing, 0, chunk.length - cap, chunk.length);
      this.tailLen = cap;
      this.tailPos = 0;
      return;
    }
    if (this.tailLen < cap) {
      const space = cap - this.tailLen;
      if (chunk.length <= space) {
        chunk.copy(this.tailRing, this.tailLen);
        this.tailLen += chunk.length;
        if (this.tailLen === cap) this.tailPos = 0;
        return;
      }
      chunk.copy(this.tailRing, this.tailLen, 0, space);
      const rem = chunk.length - space;
      chunk.copy(this.tailRing, 0, space, chunk.length);
      this.tailLen = cap;
      this.tailPos = rem;
      return;
    }
    const first = Math.min(chunk.length, cap - this.tailPos);
    chunk.copy(this.tailRing, this.tailPos, 0, first);
    const rem = chunk.length - first;
    if (rem > 0) {
      chunk.copy(this.tailRing, 0, first, chunk.length);
      this.tailPos = rem;
    } else {
      this.tailPos = (this.tailPos + first) % cap;
    }
  }

  private async drainPendingWrites(): Promise<void> {
    if (this.pendingWriteBytes === 0 || !this.target) return;
    const chunks = this.pendingWriteChunks;
    const totalLen = this.pendingWriteBytes;
    this.pendingWriteChunks = [];
    this.pendingWriteBytes = 0;
    if (!this.file) {
      await mkdir(this.target.dir, { recursive: true, mode: 0o700 });
      this.file = await open(this.target.filePath, "w", 0o600);
    }
    const payload = chunks.length === 1 && chunks[0] ? chunks[0] : Buffer.concat(chunks, totalLen);
    await this.file.writeFile(payload);
    this.spilled += payload.length;
  }

  private pushChunk(chunk: Buffer): void {
    this.total += chunk.length;
    if (this.head.length < TOOL_OUTPUT_HEAD_BYTES)
      this.head = Buffer.concat([this.head, chunk.subarray(0, TOOL_OUTPUT_HEAD_BYTES - this.head.length)]);
    this.pushTail(chunk);
    const budget = MAX_TOOL_OUTPUT_SPILL_BYTES - this.spilled - this.pendingWriteBytes;
    if (!this.target || budget <= 0) return;
    const slice = chunk.length > budget ? chunk.subarray(0, budget) : chunk;
    this.pendingWriteChunks.push(slice);
    this.pendingWriteBytes += slice.length;
  }

  async append(data: string | Buffer): Promise<number> {
    if (this.writing || this.finishing) throw new Error("Tool output writes must be awaited in order");
    const task = withSpillWriter(async () => {
      for (let pos = 0; pos < data.length; ) {
        if (this.pendingHighSurrogate) {
          // Only a string can complete a pair. A byte buffer starts a new encoding boundary.
          const next = typeof data === "string" ? data.charCodeAt(pos) : 0;
          if (next >= 0xdc00 && next <= 0xdfff) {
            this.pushChunk(Buffer.from(String.fromCharCode(this.pendingHighSurrogate, next)));
            pos++;
          } else {
            this.pushChunk(UTF8_REPLACEMENT);
          }
          this.pendingHighSurrogate = 0;
        } else {
          let end = Math.min(data.length, pos + SPILL_WRITE_UNITS);
          if (typeof data === "string") {
            const unit = data.charCodeAt(end - 1);
            if (unit >= 0xd800 && unit <= 0xdbff) {
              end--;
              if (end === pos) {
                this.pendingHighSurrogate = unit;
                break;
              }
            }
          }
          this.pushChunk(typeof data === "string" ? Buffer.from(data.slice(pos, end)) : data.subarray(pos, end));
          pos = end;
        }
        if (this.pendingWriteBytes && (!this.file || this.pendingWriteBytes >= SPILL_WRITE_COALESCE_BYTES)) {
          await this.drainPendingWrites();
        }
      }
    });
    this.writing = task;
    try {
      await task;
      return this.totalBytes;
    } finally {
      this.writing = undefined;
    }
  }

  async flush(): Promise<void> {
    await this.writing;
    if (this.pendingWriteBytes > 0) {
      const task = withSpillWriter(() => this.drainPendingWrites());
      this.writing = task;
      try {
        await task;
      } finally {
        this.writing = undefined;
      }
    }
  }

  finish(): Promise<void> {
    this.finishing ??= (async () => {
      try {
        await this.writing;
        if (this.pendingHighSurrogate) {
          this.pendingHighSurrogate = 0;
          this.pushChunk(UTF8_REPLACEMENT);
        }
        if (this.pendingWriteBytes > 0) {
          await withSpillWriter(() => this.drainPendingWrites());
        }
      } finally {
        try {
          await this.file?.close();
        } finally {
          this.target?.onSettled?.();
        }
      }
    })();
    return this.finishing;
  }
}

export class ToolOutputStore {
  private readonly root: string;
  private pruning: Promise<number> | null = null;
  private pruningOptions: RetentionOptions | undefined;
  private writeGeneration = 0;
  private scannedAt = 0;
  private nextScanAt = 0;
  private readonly activeSpills = new Map<string, ToolOutputSpill>();
  private readonly pendingWrites = new Map<string, Promise<void>>();

  constructor(dataDir: string) {
    this.root = join(dataDir, "outputs");
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
  }

  private keyOf(agentId: string, itemId: string): string {
    return `${safeSegment(agentId)}/${safeSegment(itemId)}`;
  }

  private logPath(agentId: string, itemId: string): string {
    return join(this.root, safeSegment(agentId), `${safeSegment(itemId)}.log`);
  }

  async openSpill(agentId: string, itemId: string, initial: string | Buffer): Promise<ToolOutputSpill> {
    this.invalidateScan();
    const key = this.keyOf(agentId, itemId);
    const spill = new ToolOutputSpill({
      dir: join(this.root, safeSegment(agentId)),
      filePath: this.logPath(agentId, itemId),
      onSettled: () => {
        if (this.activeSpills.get(key) === spill) this.activeSpills.delete(key);
      },
    });
    this.activeSpills.set(key, spill);
    try {
      await spill.append(initial);
      return spill;
    } catch (error) {
      await spill.finish();
      throw error;
    }
  }

  /** Duplicates an existing spilled output file onto a forked Agent's copied tool_call item. */
  copySpill(srcAgentId: string, srcItemId: string, dstAgentId: string, dstItemId: string): boolean {
    const src = this.logPath(srcAgentId, srcItemId);
    if (!existsSync(src)) return false;
    const dstDir = join(this.root, safeSegment(dstAgentId));
    mkdirSync(dstDir, { recursive: true, mode: 0o700 });
    const dst = this.logPath(dstAgentId, dstItemId);
    copyFileSync(src, dst);
    this.invalidateScan();
    try {
      chmodSync(dst, 0o600);
    } catch {
      // Best-effort permission tightening
    }
    return true;
  }

  /** Writes a full tool output asynchronously outside SQLite transactions, serialized per item. */
  writeFullAsync(agentId: string, itemId: string, text: string): Promise<number> {
    this.invalidateScan();
    const key = this.keyOf(agentId, itemId);
    const dir = join(this.root, safeSegment(agentId));
    const filePath = this.logPath(agentId, itemId);

    const priorSpill = this.activeSpills.get(key);
    const priorWrite = this.pendingWrites.get(key);

    const task = (async () => {
      await priorSpill?.finish();
      await priorWrite;
      // An empty authoritative result must not leave an earlier spill readable.
      if (!text) {
        await unlink(filePath).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
        });
        return;
      }
      const replacement = new ToolOutputSpill({ dir, filePath });
      try {
        await replacement.append(text);
      } finally {
        await replacement.finish();
      }
    })()
      .catch((err) => {
        console.error("[tool-outputs] async writeFull failed:", err);
      })
      .finally(() => {
        if (this.pendingWrites.get(key) === task) {
          this.pendingWrites.delete(key);
        }
      });

    this.pendingWrites.set(key, task);
    return task.then(() => Buffer.byteLength(text));
  }

  async flushItem(agentId: string, itemId: string): Promise<void> {
    const key = this.keyOf(agentId, itemId);
    const spill = this.activeSpills.get(key);
    if (spill) await spill.flush();
    const pending = this.pendingWrites.get(key);
    if (pending) await pending;
  }

  async flushAll(): Promise<void> {
    const spills = [...this.activeSpills.values()].map((s) => s.finish());
    const writes = [...this.pendingWrites.values()];
    await Promise.allSettled([...spills, ...writes, this.pruning]);
  }

  async readPageAsync(
    agentId: string,
    itemId: string,
    offsetRaw: number,
    limitRaw: number,
    fallbackText?: string,
  ): Promise<ToolOutputChunk> {
    await this.flushItem(agentId, itemId);
    let fh: FileHandle | undefined;
    try {
      fh = await open(this.logPath(agentId, itemId), "r");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (fh) {
      try {
        const { offset, limit, readLength } = pageRange(offsetRaw, limitRaw);
        const { size: totalBytes } = await fh.stat();
        const length = Math.min(readLength, Math.max(0, totalBytes - offset));
        if (!length) return { itemId, offset, totalBytes, text: "", hasMore: false };
        const buf = Buffer.allocUnsafe(length);
        let read = 0;
        while (read < length) {
          const { bytesRead } = await fh.read(buf, read, length - read, offset + read);
          if (!bytesRead) break;
          read += bytesRead;
        }
        return outputPage(itemId, offset, limit, totalBytes, buf.subarray(0, read));
      } finally {
        await fh.close();
      }
    }
    return inlineToolOutputPage(itemId, fallbackText ?? "", offsetRaw, limitRaw);
  }

  private invalidateScan(): void {
    this.writeGeneration++;
    this.nextScanAt = 0;
  }

  /** Idle stores sleep until the oldest log expires, with hourly reconciliation of external changes. */
  pruneScheduledOutputs(): Promise<number> {
    const now = Date.now();
    if (now >= this.scannedAt && now < this.nextScanAt) return Promise.resolve(0);
    return this.pruneOldOutputs();
  }

  /** Explicit maintenance always inspects the directory. */
  pruneOldOutputs(opts?: RetentionOptions): Promise<number> {
    if (this.pruning) {
      const active = this.pruningOptions;
      if (
        opts?.maxAgeMs === active?.maxAgeMs &&
        opts?.maxTotalBytes === active?.maxTotalBytes &&
        opts?.now === active?.now
      )
        return this.pruning;
      const next = () => this.pruneOldOutputs(opts);
      return this.pruning.then(next, next);
    }
    this.pruningOptions = opts;
    this.pruning = this.scanOutputs(opts).finally(() => {
      this.pruning = null;
    });
    return this.pruning;
  }

  private async scanOutputs(opts?: RetentionOptions): Promise<number> {
    const now = opts?.now ?? Date.now();
    const cutoff = now - (opts?.maxAgeMs ?? DEFAULT_PRUNE_MAX_AGE_MS);
    const generation = this.writeGeneration;
    let nextScanAt = now + RECONCILE_OUTPUTS_MS;
    let complete = !this.pendingWrites.size && !this.activeSpills.size;
    this.nextScanAt = 0;
    const budget = opts?.maxTotalBytes ?? DEFAULT_PRUNE_MAX_TOTAL_BYTES;
    type Entry = { path: string; key: string; dir: string; mtime: number; size: number };
    const recent: Entry[] = [];
    const touched = new Set<string>();
    let total = 0;
    let removed = 0;
    const busy = (key: string) => this.activeSpills.has(key) || this.pendingWrites.has(key);
    const remove = (entry: Entry) => {
      if (busy(entry.key)) return false;
      try {
        // Recheck once in the same event-loop turn as unlink; a write may have completed since enumeration.
        const current = statSync(entry.path);
        if (current.mtimeMs !== entry.mtime || current.size !== entry.size) return false;
        unlinkSync(entry.path);
        touched.add(entry.dir);
        removed++;
        return true;
      } catch {
        return false;
      }
    };
    const root = await opendir(this.root).catch(() => null);
    if (!root) return 0;
    for await (const agent of root) {
      if (!agent.isDirectory()) continue;
      const dir = join(this.root, agent.name);
      const files = await opendir(dir).catch(() => null);
      if (!files) {
        complete = false;
        continue;
      }
      let batch: string[] = [];
      const inspect = async (names: string[]) => {
        const rows = await Promise.all(
          names.map(async (name) => {
            const key = `${agent.name}/${name.slice(0, -4)}`;
            if (busy(key)) return null;
            const path = join(dir, name);
            const meta = await stat(path).catch(() => null);
            return meta?.isFile() ? { path, key, dir, mtime: meta.mtimeMs, size: meta.size } : null;
          }),
        );
        for (const row of rows) {
          if (!row) {
            complete = false;
            continue;
          }
          if (row.mtime < cutoff) {
            if (!remove(row)) complete = false;
          } else {
            nextScanAt = Math.min(nextScanAt, Math.ceil(row.mtime + DEFAULT_PRUNE_MAX_AGE_MS + 1));
            total += row.size;
            recent.push(row);
          }
        }
      };
      for await (const file of files) {
        if (!file.isFile() || !file.name.endsWith(".log")) continue;
        batch.push(file.name);
        if (batch.length === 32) {
          await inspect(batch);
          batch = [];
        }
      }
      if (batch.length) await inspect(batch);
    }
    if (total > budget) {
      recent.sort((a, b) => a.mtime - b.mtime);
      for (const [i, row] of recent.entries()) {
        if (total <= budget) break;
        if (remove(row)) total -= row.size;
        else complete = false;
        if ((i + 1) % 32 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
      }
    }
    const busyDirectories = new Set<string>();
    for (const keys of [this.activeSpills.keys(), this.pendingWrites.keys()]) {
      for (const key of keys) busyDirectories.add(join(this.root, key.slice(0, key.indexOf("/"))));
    }
    for (const dir of touched) {
      if (busyDirectories.has(dir)) continue;
      try {
        rmdirSync(dir);
      } catch {
        /* A live or retained log still owns this directory. */
      }
    }
    if (opts === undefined && complete && generation === this.writeGeneration) {
      this.scannedAt = now;
      this.nextScanAt = nextScanAt;
    }
    return removed;
  }
}
