// Kept dependency-free so a decode worker can import it without loading the protocol schemas.
export type ViewerRefreshRate = 60 | 90 | 120;

/** Schedule against an absolute cadence. A slightly late frame must not push every subsequent
 * deadline back, and waking after a stall must not build credit for a burst of stale frames. */
export class ViewerFramePacer {
  private deadline = -Infinity;
  private interval = 0;

  reset(): void {
    this.deadline = -Infinity;
  }

  remainingMs(now: number, interval: number): number {
    if (interval !== this.interval || now + interval / 4 >= this.deadline) return 0;
    return this.deadline - now;
  }

  /** Pass decoder-ready time even if drawing had to wait for the next refresh. */
  advance(now: number, interval: number): void {
    const onTime = interval === this.interval && Math.abs(now - this.deadline) <= interval / 2;
    this.deadline = (onTime ? this.deadline : now) + interval;
    this.interval = interval;
  }
}

/** Keep just the newest full frame while pacing JPEGs or waiting for a blocked socket.
 * A timer delivers the trailing update even if the compositor goes idle immediately afterwards. */
export class BrowserFramePump<T extends object> {
  private readonly pacer = new ViewerFramePacer();
  private readonly write: (frame: T) => boolean;
  private readonly capturedAt: ((frame: T) => number) | undefined;
  private sentAt = -Infinity;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private pending: T | null = null;
  private blocked = false;
  private closed = false;
  private interval = 1000 / 120;

  constructor(write: (frame: T) => boolean, capturedAt?: (frame: T) => number) {
    this.write = write;
    this.capturedAt = capturedAt;
  }

  /** Use null when an upstream compositor already paces this viewer. */
  setRate(hz: ViewerRefreshRate | null): void {
    this.interval = hz === null ? 0 : 1000 / hz;
    this.flush();
  }

  push(frame: T, limit?: ViewerRefreshRate | null): boolean {
    if (this.closed) return false;
    this.pending = frame;
    if (limit === undefined) this.flush();
    else this.setRate(limit);
    return !this.blocked;
  }

  drain(): void {
    this.blocked = false;
    this.flush();
  }

  discardPending(): void {
    this.pending = null;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.sentAt = -Infinity;
    this.pacer.reset();
  }

  close(): void {
    this.closed = true;
    this.discardPending();
  }

  private flush(): void {
    if (this.blocked || !this.pending) return;
    const now = performance.now();
    const interval = this.interval;
    // CDP JPEGs can finish several milliseconds apart even at a steady 60 Hz.
    // Count refreshes on the capture clock. Use local time for the trailing
    // timer and coalesce bursts that arrive within a quarter refresh.
    const capture = this.capturedAt?.(this.pending);
    const remaining = this.pacer.remainingMs(capture ?? now, interval);
    const wait = capture === undefined ? remaining : this.sentAt + (remaining ? interval : interval / 4) - now;
    if (wait > 0) {
      this.timer ??= setTimeout(() => {
        this.timer = undefined;
        this.flush();
      }, Math.ceil(wait));
      return;
    }
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    const frame = this.pending;
    this.pending = null;
    // An early capture released by the trailing timer consumes that deadline.
    // Advancing from its original timestamp would grant a second slot.
    this.pacer.advance(capture === undefined ? now : capture + Math.min(remaining, interval), interval);
    this.sentAt = now;
    this.blocked = !this.write(frame);
  }
}
