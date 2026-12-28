// Out-of-band live command output hub and wire-boundary output capper (inspired by t3code CommandOutputHub
// + Paseo timeline-sync 64 KiB boundary). Keeps live command stdout/stderr deltas off the durable event log
// and delivers throttled rolling tails only to subscribers who explicitly expand a running command card.
import { createHash, type Hash } from "node:crypto";

export const WIRE_TOOL_OUTPUT_CAP_BYTES = 64 * 1024;
const DEFAULT_MAX_TAIL_BYTES = 64 * 1024;
const DEFAULT_THROTTLE_MS = 50;
const DEFAULT_COMPLETED_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_COMMANDS = 128;
const MAX_PENDING_SUBSCRIBER_KEYS = 256;

export interface CommandOutputSnapshot {
  readonly key: string;
  readonly agentId: string;
  readonly toolUseId: string;
  readonly text: string;
  readonly totalBytes: number;
  readonly truncated: boolean;
  readonly completed: boolean;
  readonly exitCode: number | null;
  readonly seq: number;
  readonly updatedAt: number;
}

export interface CommandOutputEvent {
  readonly type: "delta" | "complete";
  readonly delta: string;
  readonly totalBytes: number;
  readonly truncated: boolean;
  readonly completed: boolean;
  readonly exitCode: number | null;
  readonly seq: number;
}

export type CommandOutputListener = (event: CommandOutputEvent) => void;

export interface CappedWireToolOutput {
  readonly text: string;
  readonly truncated: boolean;
  readonly fullBytes: number;
}

function sliceUtf8Head(buf: Buffer, maxBytes: number): string {
  let end = Math.min(buf.length, Math.max(0, maxBytes));
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8");
}

/**
 * Caps tool/command output at the wire boundary (default 64 KiB UTF-8) strictly within `maxBytes`
 * on UTF-8 / code-point boundaries so reopening history or streaming tool calls never ships oversized payloads.
 */
export function capWireToolOutput(raw: string, maxBytes = WIRE_TOOL_OUTPUT_CAP_BYTES): CappedWireToolOutput {
  const fullBytes = Buffer.byteLength(raw, "utf8");
  const limit = Math.max(16, Math.floor(maxBytes));
  if (fullBytes <= limit) {
    return { text: raw, truncated: false, fullBytes };
  }
  const buf = Buffer.from(raw, "utf8");
  const maxMarkerBytes = Buffer.byteLength(`\n… [${fullBytes} bytes omitted at wire boundary] …\n`, "utf8");
  if (limit <= maxMarkerBytes + 32) {
    // Tight custom budget: return clean UTF-8 prefix strictly <= limit bytes.
    return {
      text: sliceUtf8Head(buf, limit),
      truncated: true,
      fullBytes,
    };
  }
  const available = limit - maxMarkerBytes;
  const headBudget = Math.floor(available * 0.35);
  const tailBudget = Math.max(1, available - headBudget);

  let headEnd = Math.min(buf.length, headBudget);
  while (headEnd > 0 && ((buf[headEnd] ?? 0) & 0xc0) === 0x80) headEnd -= 1;

  let tailStart = Math.max(headEnd, buf.length - tailBudget);
  while (tailStart < buf.length && ((buf[tailStart] ?? 0) & 0xc0) === 0x80) tailStart += 1;

  const omitted = Math.max(1, tailStart - headEnd);
  const headText = buf.subarray(0, headEnd).toString("utf8");
  const tailText = buf.subarray(tailStart).toString("utf8");
  return {
    text: `${headText}\n… [${omitted} bytes omitted at wire boundary] …\n${tailText}`,
    truncated: true,
    fullBytes,
  };
}

// The byte window grows up to the configured limit, then overwrites the
// oldest bytes in place. Decode only when a reader asks for a suffix.
class CommandTail {
  private bytes = Buffer.alloc(0);
  private head = 0;
  private digest: Hash | undefined;
  units = 0;
  length = 0;

  append(chunk: string, byteLength: number, limit: number): void {
    // Until the first overflow the entire prefix is contiguous. Afterward
    // track it incrementally so a final result can be checked without a log read.
    if (this.length + byteLength > limit && !this.digest) {
      this.digest = createHash("sha256").update(this.bytes.subarray(0, this.length));
    }
    this.digest?.update(chunk);
    this.units += chunk.length;
    const required = Math.min(limit, this.length + byteLength);
    if (required > this.bytes.length) {
      // The ring cannot wrap until it reaches the limit.
      const grown = Buffer.allocUnsafe(Math.min(limit, Math.max(256, required, this.bytes.length * 2)));
      this.bytes.copy(grown, 0, 0, this.length);
      this.bytes = grown;
    }
    if (byteLength >= limit) {
      // Only encode enough UTF-16 units for the last window of a large update.
      const suffix = Buffer.from(chunk.slice(-limit));
      suffix.copy(this.bytes, 0, suffix.length - limit);
      this.head = 0;
    } else {
      const offset = (this.head + this.length) % limit;
      if (offset + byteLength <= limit) {
        this.bytes.write(chunk, offset, byteLength);
      } else {
        const data = Buffer.from(chunk);
        data.copy(this.bytes, offset, 0, limit - offset);
        data.copy(this.bytes, 0, limit - offset);
      }
      this.head = (this.head + this.length + byteLength - required) % limit;
    }
    this.length = required;
    while (this.length && ((this.bytes[this.head] ?? 0) & 0xc0) === 0x80) {
      this.head = (this.head + 1) % limit;
      this.length--;
    }
  }

  matchesTruncatedPrefix(text: string): boolean {
    return (
      !!this.digest &&
      text.length >= this.units &&
      this.digest
        .copy()
        .digest()
        .equals(createHash("sha256").update(text.slice(0, this.units)).digest())
    );
  }

  text(length = this.length): string {
    if (length === 0) return "";
    const start = (this.head + this.length - length) % this.bytes.length;
    const end = start + length;
    if (end <= this.bytes.length) return this.bytes.toString("utf8", start, end);
    // A code point can span the physical end of the ring.
    return Buffer.concat(
      [this.bytes.subarray(start), this.bytes.subarray(0, end - this.bytes.length)],
      length,
    ).toString("utf8");
  }
}

interface SubscriberState {
  listener: CommandOutputListener;
  onSnapshot: ((snapshot: CommandOutputSnapshot) => void) | undefined;
  correction: CommandOutputSnapshot | null;
  /** Absolute UTF-8 offset at subscription or the most recent delivery. */
  since: number;
}

interface CommandEntry {
  readonly key: string;
  readonly agentId: string;
  readonly toolUseId: string;
  /** Pending readers have no byte window until a cache slot is available. */
  tail: CommandTail | null;
  /** A trailing UTF-16 high surrogate has no UTF-8 byte offset yet. */
  pendingHigh: string;
  missedPrefix: boolean;
  snapshot: CommandOutputSnapshot | null;
  timer: ReturnType<typeof setTimeout> | null;
  totalBytes: number;
  truncated: boolean;
  completed: boolean;
  exitCode: number | null;
  seq: number;
  updatedAt: number;
  completedAt: number | null;
  subscribers: Set<SubscriberState>;
}

function makeKey(agentId: string, toolUseId: string): string {
  return `${agentId}\0${toolUseId}`;
}

export class CommandOutputHub {
  private readonly maxTailBytes: number;
  private readonly throttleMs: number;
  private readonly completedTtlMs: number;
  private readonly maxCommands: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CommandEntry>();
  // A rejected stream can still send thousands of chunks. Retry admission
  // only when a reader detaches, a command finishes or the hub is cleared.
  private allPinned = false;
  // Pending subscriptions consume no tail budget. Under pressure keep their
  // cursors and byte counts until admission or the real completion.
  private readonly pendingSubscribers = new Map<string, CommandEntry>();

  constructor(
    options: {
      maxTailBytes?: number;
      throttleMs?: number;
      completedTtlMs?: number;
      maxCommands?: number;
      now?: () => number;
    } = {},
  ) {
    this.maxTailBytes = Math.max(1024, Math.floor(options.maxTailBytes ?? DEFAULT_MAX_TAIL_BYTES));
    this.throttleMs = Math.max(5, options.throttleMs ?? DEFAULT_THROTTLE_MS);
    this.completedTtlMs = Math.max(1_000, options.completedTtlMs ?? DEFAULT_COMPLETED_TTL_MS);
    this.maxCommands = Math.max(8, options.maxCommands ?? DEFAULT_MAX_COMMANDS);
    this.now = options.now ?? Date.now;
  }

  append(agentId: string, toolUseId: string, input: string): void {
    if (!input) return;
    const entry = this.ensureEntry(agentId, toolUseId);
    if (!entry || entry.completed) return;
    const chunk = entry.pendingHigh ? entry.pendingHigh + input : input;
    const last = chunk.charCodeAt(chunk.length - 1);
    entry.pendingHigh = last >= 0xd800 && last <= 0xdbff ? chunk.charAt(chunk.length - 1) : "";
    this.writeChunk(entry, entry.pendingHigh ? chunk.slice(0, -1) : chunk);
    entry.seq++;
    entry.updatedAt = this.now();

    if (entry.tail && entry.subscribers.size && !entry.timer) {
      entry.timer = setTimeout(() => {
        entry.timer = null;
        this.flushSubscribers(entry);
      }, this.throttleMs);
      entry.timer.unref?.();
    }
  }

  private writeChunk(entry: CommandEntry, chunk: string): void {
    entry.snapshot = null;
    if (!chunk) return;
    const bytes = Buffer.byteLength(chunk);
    entry.tail?.append(chunk, bytes, this.maxTailBytes);
    entry.totalBytes += bytes;
    entry.truncated = entry.totalBytes > (entry.tail?.length ?? 0);
  }

  private finishEncoding(entry: CommandEntry): void {
    if (!entry.pendingHigh) return;
    // An unpaired final unit follows the same replacement rule as Buffer.from.
    this.writeChunk(entry, entry.pendingHigh);
    entry.pendingHigh = "";
  }

  /** A non-null tool result supersedes progress. Only a verified suffix is
   * appendable on the delta channel. Rewritten text belongs to the snapshot
   * and the authoritative item upsert, never after an already delivered prefix. */
  reconcile(agentId: string, toolUseId: string, output: string): void {
    const existing = this.ensureEntry(agentId, toolUseId, false);
    if (!existing?.seq) {
      this.append(agentId, toolUseId, output);
      return;
    }
    if (existing.completed) return;
    // The result replaces the undelivered fragment as well as visible text.
    existing.pendingHigh = "";
    if (
      existing.tail &&
      !existing.missedPrefix &&
      (existing.truncated
        ? existing.tail.matchesTruncatedPrefix(output)
        : output.startsWith(this.toSnapshot(existing).text))
    ) {
      this.append(agentId, toolUseId, output.slice(existing.tail.units));
      return;
    }
    const totalBytes = Buffer.byteLength(output);
    const tail = existing.tail ? new CommandTail() : null;
    if (totalBytes) tail?.append(output, totalBytes, this.maxTailBytes);
    existing.totalBytes = totalBytes;
    existing.tail = tail;
    existing.missedPrefix = false;
    existing.truncated = totalBytes > (tail?.length ?? 0);
    existing.snapshot = null;
    existing.seq++;
    existing.updatedAt = this.now();
    // Only replace prefixes already seen. Advance every affected cursor before
    // calling out, since the first listener can synchronously complete the command.
    for (const sub of existing.subscribers) {
      if (!sub.since && !sub.correction) continue;
      sub.since = totalBytes;
      if (sub.onSnapshot) sub.correction = this.toSnapshot(existing);
    }
    for (const sub of [...existing.subscribers]) {
      if (existing.subscribers.has(sub)) this.flushCorrection(sub);
    }
  }

  complete(agentId: string, toolUseId: string, exitCode: number | null = null): CommandOutputSnapshot | null {
    const entry = this.ensureEntry(agentId, toolUseId, false);
    if (!entry) return null;
    if (entry.completed) return this.toSnapshot(entry);

    this.finishEncoding(entry);
    entry.completed = true;
    if (entry.tail) this.allPinned = false;
    entry.exitCode = exitCode;
    entry.completedAt = this.now();
    entry.updatedAt = entry.completedAt;
    entry.seq += 1;
    entry.snapshot = null;
    this.flushSubscribers(entry);
    this.prune();
    return this.toSnapshot(entry);
  }

  snapshot(agentId: string, toolUseId: string): CommandOutputSnapshot | null {
    const key = makeKey(agentId, toolUseId);
    const entry = this.entries.get(key) ?? this.pendingSubscribers.get(key);
    return entry?.seq ? this.toSnapshot(entry) : null;
  }

  /**
   * Subscribes an expanded command view to throttled live output deltas without creating phantom
   * command entries for unknown `toolUseId`s; returns an unsubscribe callback.
   */
  subscribe(agentId: string, toolUseId: string, listener: CommandOutputListener): () => void {
    const leave = this.trySubscribe(agentId, toolUseId, listener);
    if (!leave) throw new Error("Too many pending command output streams");
    return leave;
  }

  /** Reserve a reader before starting an SSE response. Never evict a waiting reader. */
  trySubscribe(
    agentId: string,
    toolUseId: string,
    listener: CommandOutputListener,
    onSnapshot?: (snapshot: CommandOutputSnapshot) => void,
  ): (() => void) | null {
    const key = makeKey(agentId, toolUseId);
    let entry = this.entries.get(key) ?? this.pendingSubscribers.get(key);
    if (!entry) {
      if (this.pendingSubscribers.size >= MAX_PENDING_SUBSCRIBER_KEYS) {
        const finished = [...this.pendingSubscribers.values()].find((item) => item.completed);
        if (!finished) return null;
        this.pendingSubscribers.delete(finished.key);
      }
      entry = this.createEntry(agentId, toolUseId);
      this.pendingSubscribers.set(key, entry);
    }
    const sub: SubscriberState = { listener, onSnapshot, since: entry.totalBytes, correction: null };
    const subscribers = entry.subscribers;
    subscribers.add(sub);

    return () => {
      // An exit callback can evict this entry and reuse its key mid-delivery.
      // Detach from the original set without retaining the command's byte ring.
      sub.correction = null;
      if (!subscribers.delete(sub) || subscribers.size) return;
      const current = this.entries.get(key) ?? this.pendingSubscribers.get(key);
      if (current?.subscribers !== subscribers) return;
      if (current.tail) this.allPinned = false;
      if (current.timer) {
        clearTimeout(current.timer);
        current.timer = null;
      }
      if (!current.completed) this.pendingSubscribers.delete(key);
    };
  }

  subscriberCount(agentId: string, toolUseId: string): number {
    const key = makeKey(agentId, toolUseId);
    return (this.entries.get(key) ?? this.pendingSubscribers.get(key))?.subscribers.size ?? 0;
  }

  activeCount(): number {
    return this.entries.size;
  }

  /** Notifies all active subscribers of completion/shutdown and releases all buffers cleanly. */
  clear(): void {
    for (const entry of this.entries.values()) this.closeEntry(entry);
    this.entries.clear();
    for (const entry of this.pendingSubscribers.values()) this.closeEntry(entry);
    this.pendingSubscribers.clear();
    this.allPinned = false;
  }

  private ensureEntry(agentId: string, toolUseId: string, create = true): CommandEntry | undefined {
    const key = makeKey(agentId, toolUseId);
    const existing = this.entries.get(key);
    if (existing) return existing;
    const pending = this.pendingSubscribers.get(key);
    if (!pending && !create) return;
    if (pending?.completed || this.allPinned) return pending;
    this.prune();
    if (this.entries.size >= this.maxCommands) {
      let victim: CommandEntry | undefined;
      for (const item of this.entries.values()) {
        if (item.subscribers.size && !item.completed) continue;
        if (!victim || item.updatedAt < victim.updatedAt) victim = item;
      }
      // Losing a cache slot is never evidence that a process exited. If all
      // slots are pinned, leave new readers waiting and skip unobserved writes.
      if (!victim) {
        this.allPinned = true;
        return pending;
      }
      this.entries.delete(victim.key);
      if (victim.timer) clearTimeout(victim.timer);
    }
    const entry = pending ?? this.createEntry(agentId, toolUseId);
    this.pendingSubscribers.delete(key);
    entry.missedPrefix = entry.totalBytes > 0;
    entry.tail = new CommandTail();
    this.entries.set(key, entry);
    return entry;
  }

  private createEntry(agentId: string, toolUseId: string): CommandEntry {
    return {
      key: makeKey(agentId, toolUseId),
      agentId,
      toolUseId,
      tail: null,
      pendingHigh: "",
      missedPrefix: false,
      snapshot: null,
      timer: null,
      totalBytes: 0,
      truncated: false,
      completed: false,
      exitCode: null,
      seq: 0,
      updatedAt: this.now(),
      completedAt: null,
      subscribers: new Set(),
    };
  }

  private closeEntry(entry: CommandEntry): void {
    if (!entry.completed) {
      this.finishEncoding(entry);
      entry.completed = true;
      entry.seq++;
      entry.snapshot = null;
      this.flushSubscribers(entry);
    }
    entry.subscribers.clear();
  }

  private flushCorrection(sub: SubscriberState): void {
    if (!sub.correction) return;
    const snapshot = sub.correction;
    sub.correction = null;
    try {
      sub.onSnapshot?.(snapshot);
    } catch {
      // A disconnected reader must not prevent delivery to the others.
    }
  }

  private flushSubscribers(entry: CommandEntry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    // Subscribers joining mid-burst can have distinct cursors. Reuse the
    // common delta while keeping only one suffix in addition to the snapshot.
    let previousLength = -1;
    let delta = "";
    for (const sub of [...entry.subscribers]) {
      if (!entry.subscribers.has(sub)) continue;
      if (sub.correction) {
        this.flushCorrection(sub);
        if (!entry.subscribers.has(sub)) continue;
      }
      const length = Math.min(entry.totalBytes - sub.since, entry.tail?.length ?? 0);
      if (!length && !entry.completed) continue;
      if (length !== previousLength) {
        delta = !entry.tail || length === entry.tail.length ? this.toSnapshot(entry).text : entry.tail.text(length);
        previousLength = length;
      }
      sub.since = entry.totalBytes;
      const seq = entry.seq;
      try {
        sub.listener({
          type: entry.completed ? "complete" : "delta",
          delta,
          totalBytes: entry.totalBytes,
          truncated: entry.truncated,
          completed: entry.completed,
          exitCode: entry.exitCode,
          seq,
        });
      } catch {
        // Isolate subscriber listener errors.
      }
      // A nested completion already flushed the other readers. A nested
      // append or rewrite can change the suffix without changing its length.
      if (entry.seq !== seq) {
        if (entry.completed) return;
        previousLength = -1;
      }
    }
  }

  private prune(): void {
    const cutoff = this.now() - this.completedTtlMs;
    for (const collection of [this.entries, this.pendingSubscribers]) {
      for (const [key, entry] of collection) {
        if (entry.completed && entry.subscribers.size === 0 && (entry.completedAt ?? 0) < cutoff) {
          collection.delete(key);
        }
      }
    }
  }

  private toSnapshot(entry: CommandEntry): CommandOutputSnapshot {
    if (entry.snapshot) return entry.snapshot;
    entry.snapshot = Object.freeze({
      key: entry.key,
      agentId: entry.agentId,
      toolUseId: entry.toolUseId,
      text: entry.tail?.text() ?? "",
      totalBytes: entry.totalBytes,
      truncated: entry.truncated,
      completed: entry.completed,
      exitCode: entry.exitCode,
      seq: entry.seq,
      updatedAt: entry.updatedAt,
    });
    return entry.snapshot;
  }
}
