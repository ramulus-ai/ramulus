import { ViewerBacklog } from "./viewer-backlog.ts";

// One paint per active display tick. Keep a second compatible surface only
// for adjacent decodes straddling a tick. Never queue another tick when idle.
export class ViewerFrameQueue<T extends { readyAt: number; mediaTimeMs?: number }> {
  private readonly backlog = new ViewerBacklog();
  private readonly release: (item: T) => void;
  private readonly compatible: (a: T, b: T) => boolean;
  private first: T | null = null;
  private second: T | null = null;
  private raf: number | null = null;
  private interval = 0;
  private lastPaint = -Infinity;
  private coalesced = 0;
  private present: ((item: T, coalesced: number) => void) | undefined;

  constructor(release: (item: T) => void, compatible: (a: T, b: T) => boolean) {
    this.release = release;
    this.compatible = compatible;
  }

  get latest() {
    return this.second ?? this.first;
  }

  get size() {
    return this.second ? 2 : this.first ? 1 : 0;
  }

  push(item: T, interval: number, present: (item: T, coalesced: number) => void, allowImmediate = true) {
    this.interval = interval;
    this.present = present;
    if (this.second) this.discardFirst();
    if (this.first && this.adjacent(this.first, item) && this.compatible(this.first, item)) {
      this.second = item;
      return;
    }
    if (this.first) this.discardFirst();
    this.first = item;
    if (this.raf !== null) return;
    // A sparse video update can go straight to the canvas. Once motion
    // starts, a burst must not overwrite another draw in the same refresh.
    if (
      typeof requestAnimationFrame !== "function" ||
      (allowImmediate && item.readyAt - this.lastPaint >= interval * 1.5)
    ) {
      this.paint();
    } else {
      this.raf = requestAnimationFrame(this.paint);
    }
  }

  private adjacent(first: T, next: T) {
    const gap = next.readyAt - first.readyAt;
    if (gap < 0 || gap >= this.interval * 1.5) return false;
    if (gap >= this.interval / 4) return true;
    // A decoder can release two successive pictures in one task. Only
    // preserve the pair if their media clock confirms one refresh apart.
    if (first.mediaTimeMs === undefined || next.mediaTimeMs === undefined) return false;
    const spacing = next.mediaTimeMs - first.mediaTimeMs;
    return spacing >= this.interval / 2 && spacing < this.interval * 1.5;
  }

  private discardFirst() {
    const old = this.first;
    this.first = this.second;
    this.second = null;
    this.coalesced++;
    if (old) this.release(old);
  }

  private readonly paint = () => {
    this.raf = null;
    if (!this.first) return;
    this.lastPaint = performance.now();
    if (this.backlog.catchUp(this.lastPaint, this.first.readyAt, this.second?.readyAt, this.interval)) {
      this.discardFirst();
    }
    const item = this.first;
    this.first = this.second;
    this.second = null;
    if (this.first) this.raf = requestAnimationFrame(this.paint);
    const count = this.coalesced;
    this.coalesced = 0;
    if (item) this.present?.(item, count);
  };

  // A lossless region patch needs its newest decoded base before composition.
  paintLatest() {
    if (this.raf !== null) cancelAnimationFrame(this.raf);
    if (this.second) this.discardFirst();
    this.paint();
  }

  clear() {
    if (this.raf !== null) cancelAnimationFrame(this.raf);
    this.raf = null;
    this.lastPaint = -Infinity;
    this.backlog.reset();
    this.present = undefined;
    const { first, second } = this;
    this.first = this.second = null;
    if (first) this.release(first);
    if (second) this.release(second);
    this.coalesced = 0;
  }
}
