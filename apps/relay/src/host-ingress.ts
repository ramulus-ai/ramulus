/** An optional per-registration writer for opaque, sid-prefixed records.
 * Rotate complete frames only. The Relay cannot classify the application
 * traffic inside an authenticated session. Registration controls bypass it.
 */
import { RELAY_HOST_FRAME_BYTES } from "@ramulus/relay-transport";

type Limits = {
  high: number;
  low: number;
  hard: number;
  timeout: number;
  bytesPerMs?: number;
  buffered(): number;
  write(frame: Uint8Array, failed: () => void): void;
};
type Source = {
  pause(): void;
  resume(): void;
  fail(): void;
};
type Frame = { wire: Uint8Array; at: number };
type Queue = { source: Source; frames: Frame[]; bytes: number; balance: number; paused: boolean };
const QUANTUM = 32 * 1024;
const MAX_FRAMES = 4096;
const POLL = 15;
const now = () => performance.now();

export class HostIngress {
  private readonly queues = new Map<Source, Queue>();
  private readonly limits: Limits;
  private readonly sourceHigh: number;
  private readonly sourceLow: number;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private next: ReturnType<typeof setImmediate> | undefined;
  private busy = false;
  private stopped = false;
  private draining: (() => void) | undefined;
  private paused = false;
  private lastBuffered = 0;
  private since = 0;
  private due = 0;
  private bytes = 0;
  private frames = 0;
  private peak = 0;
  private failures = 0;
  private sent = 0;
  private longest = 0;

  constructor(limits: Limits) {
    this.limits = limits;
    // Leave room for other sources, data already accepted in the same
    // socket read and one maximum-size frame crossing the soft limit.
    this.sourceHigh = Math.min(limits.high, Math.max(1, Math.floor(limits.hard / 8)));
    this.sourceLow = Math.min(limits.low, Math.floor(this.sourceHigh / 2));
  }
  get stats() {
    return {
      queuedBytes: this.bytes,
      queuedFrames: this.frames,
      peakBytes: this.peak,
      activeSources: this.queues.size,
      maxWaitMs: this.longest,
      failures: this.failures,
      sent: this.sent,
      scheduled: !!this.timer || !!this.next,
      withdrawing: !!this.draining,
    };
  }
  enqueue(source: Source, wire: Uint8Array) {
    if (this.stopped) return;
    const limits = this.limits;
    let q = this.queues.get(source);
    if (!q) {
      q = { source, frames: [], bytes: 0, balance: 0, paused: false };
      this.queues.set(source, q);
    }
    if (
      this.frames >= MAX_FRAMES ||
      q.frames.length >= 1024 ||
      this.bytes + wire.length + limits.buffered() > limits.hard ||
      q.bytes + wire.length > Math.min(limits.hard, 2 * this.sourceHigh + RELAY_HOST_FRAME_BYTES)
    ) {
      this.fail(source);
      return;
    }
    // A stale pause from the last write must not charge idle time
    // to the first frame after an empty interval.
    if (!this.frames && this.paused) this.since = now();
    this.frames++;
    this.bytes += wire.length;
    this.peak = Math.max(this.peak, this.bytes);
    q.bytes += wire.length;
    q.frames.push({ wire, at: now() });
    if (!q.paused && (q.bytes >= this.sourceHigh || q.frames.length >= 256)) {
      q.paused = true;
      source.pause();
    }
    this.wake();
  }
  remove(source: Source) {
    const q = this.queues.get(source);
    if (!q) return;
    this.queues.delete(source);
    this.bytes -= q.bytes;
    this.frames -= q.frames.length;
    if (!this.frames) {
      this.cancel();
      this.finishWithdrawal();
    }
  }
  // Keep one FIFO writer for already admitted data. Remove the rate
  // limit now, but retain socket watermarks and the original timeout.
  withdraw(drained: () => void) {
    if (this.stopped || this.draining) return;
    this.draining = drained;
    this.due = 0;
    this.cancel();
    this.finishWithdrawal();
    this.wake();
  }
  private finishWithdrawal() {
    if (this.busy || this.frames || !this.draining) return;
    const done = this.draining;
    this.draining = undefined;
    done();
  }
  private fail(source: Source) {
    this.remove(source);
    this.failures++;
    source.fail();
  }
  private cancel() {
    if (this.timer) clearTimeout(this.timer);
    if (this.next) clearImmediate(this.next);
    this.timer = undefined;
    this.next = undefined;
  }
  close() {
    this.stopped = true;
    this.draining = undefined;
    this.cancel();
    this.queues.clear();
    this.frames = this.bytes = 0;
  }
  private wake() {
    if (this.stopped || this.busy || this.next || this.timer || !this.frames) return;
    this.next = setImmediate(() => {
      this.next = undefined;
      this.pump();
    }).unref();
  }
  private wait(ms: number) {
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.pump();
      },
      Math.max(1, Math.ceil(ms)),
    ).unref();
  }
  private pump() {
    if (this.busy || this.stopped) return;
    this.busy = true;
    const l = this.limits;
    try {
      let sent = 0,
        count = 0;
      while (this.frames && !this.stopped && sent < 512 * 1024 && count < 128) {
        const t = now();
        const buffered = l.buffered();
        const q = this.queues.values().next().value;
        const item = q?.frames[0];
        if (!q || !item) break;
        if (t - item.at >= l.timeout * 2) {
          this.fail(q.source);
          continue;
        }
        if (buffered >= l.high || (this.paused && buffered > l.low)) {
          if (!this.paused || buffered < this.lastBuffered) this.since = t;
          this.paused = true;
          this.lastBuffered = buffered;
          if (t - this.since >= l.timeout) {
            this.fail(q.source);
            continue;
          }
          this.wait(POLL);
          return;
        }
        this.paused = false;
        if (l.bytesPerMs && this.due > t + 1) {
          this.wait(Math.min(this.due - t, l.timeout));
          return;
        }
        if (q.balance < item.wire.length) {
          q.balance += QUANTUM;
          if (q.balance < item.wire.length) {
            this.queues.delete(q.source);
            this.queues.set(q.source, q);
            continue;
          }
        }
        this.frames--;
        this.bytes -= item.wire.length;
        q.bytes -= item.wire.length;
        q.balance -= item.wire.length;
        q.frames.shift();
        const head = q.frames[0];
        if (!head || head.wire.length > q.balance) {
          this.queues.delete(q.source);
          if (head) this.queues.set(q.source, q);
        }
        this.longest = Math.max(this.longest, t - item.at);
        if (l.bytesPerMs && !this.draining) this.due = Math.max(t - 2, this.due) + item.wire.length / l.bytesPerMs;
        count++;
        this.sent++;
        sent += item.wire.length;
        let failed = false;
        const fail = () => {
          if (!failed && !this.stopped) {
            failed = true;
            this.fail(q.source);
          }
        };
        try {
          l.write(item.wire, fail);
        } catch {
          fail();
        }
        // A synchronous failure can remove the source. Never resume
        // the producer before the current frame is submitted.
        if (!failed && !this.stopped && q.paused && q.bytes <= this.sourceLow && q.frames.length < 128) {
          q.paused = false;
          q.source.resume();
        }
        if (!this.stopped && !this.paused && l.buffered() >= l.high) {
          this.paused = true;
          this.since = now();
          this.lastBuffered = l.buffered();
        }
      }
    } finally {
      this.busy = false;
      this.finishWithdrawal();
      this.wake();
    }
  }
}
