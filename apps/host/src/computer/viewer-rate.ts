import type { ComputerControlEnvelope } from "@ramulus/core";
import type { ComputerStreamRate } from "./coordinator.ts";

type Telemetry = Extract<ComputerControlEnvelope, { type: "stream.telemetry" }>;

const PROBE_WINDOW_MS = 30_000;
const FEEDBACK_GAP_MS = 3_000;
const MIN_REPORT_INTERVAL_MS = 250;
const ABR_FLOOR_FPS = 5;
const ABR_FLOOR_BITRATE_BPS = 300_000;

interface AdaptationOptions {
  stepDownCooldownMs: number;
  stepUpWindowMs: number;
  minBitrateBps: number;
}

/** One controller per direct subscriber. Only the sole viewer can limit the shared encoder. */
export class DirectViewerRate {
  private readonly options: AdaptationOptions;
  private displayLimit: number | undefined;
  private fpsLimit: number | undefined;
  private bitrateLimit: number | undefined;
  private lastReport = -Infinity;
  private lastDown = -Infinity;
  private healthySince: number | undefined;
  private pressureSamples = 0;
  private lastProbe = -1;
  private readonly probes: { at: number; ms: number }[] = [];
  private videoSinceReport = false;

  constructor(options: AdaptationOptions) {
    this.options = options;
  }

  reset(): void {
    this.fpsLimit = undefined;
    this.bitrateLimit = undefined;
    this.lastReport = -Infinity;
    this.lastDown = -Infinity;
    this.healthySince = undefined;
    this.pressureSamples = 0;
    this.probes.length = 0;
    this.videoSinceReport = false;
  }

  noteVideo(): void {
    this.videoSinceReport = true;
  }

  setDisplayLimit(fps: number | undefined): void {
    this.displayLimit = fps;
  }

  limit(): Partial<ComputerStreamRate> | null {
    const maxFps =
      this.fpsLimit === undefined ? this.displayLimit : Math.min(this.fpsLimit, this.displayLimit ?? Infinity);
    if (maxFps === undefined && this.bitrateLimit === undefined) return null;
    return {
      ...(maxFps !== undefined ? { maxFps } : {}),
      ...(this.bitrateLimit !== undefined ? { maxBitrateBps: this.bitrateLimit } : {}),
    };
  }

  private isNewQueueDelay(sample: Telemetry, now: number): boolean {
    // The Viewer repeats one RTT across several render reports. Only a fresh
    // probe can corroborate transport pressure, never distance by itself.
    const { probeSeq, rttMs } = sample;
    if (rttMs === undefined || probeSeq === undefined || probeSeq <= this.lastProbe) return false;
    this.lastProbe = probeSeq;
    while (this.probes[0] && this.probes[0].at < now - PROBE_WINDOW_MS) this.probes.shift();
    const baseline = this.probes.reduce((min, p) => Math.min(min, p.ms), rttMs);
    this.probes.push({ at: now, ms: rttMs });
    return rttMs - baseline >= Math.max(30, baseline * 0.25);
  }

  private targetFps(base: Readonly<ComputerStreamRate>): number {
    return Math.min(base.maxFps, this.displayLimit ?? Infinity);
  }

  pressure(base: Readonly<ComputerStreamRate>, now: number, network: boolean): void {
    this.healthySince = undefined;
    if (now - this.lastDown < this.options.stepDownCooldownMs) return;
    this.lastDown = now;
    const ceiling = this.targetFps(base);
    const current = Math.min(ceiling, this.fpsLimit ?? ceiling);
    const next = Math.max(ABR_FLOOR_FPS, current - 10);
    this.fpsLimit = next < ceiling ? next : undefined;
    if (network) {
      const bitrate = Math.min(base.maxBitrateBps, this.bitrateLimit ?? Infinity);
      const floor = Math.max(ABR_FLOOR_BITRATE_BPS, this.options.minBitrateBps);
      const nextBitrate = Math.max(floor, Math.round(bitrate * 0.72));
      this.bitrateLimit = nextBitrate < base.maxBitrateBps ? nextBitrate : undefined;
    }
  }

  observe(sample: Telemetry, base: Readonly<ComputerStreamRate>, now: number): void {
    if (sample.playbackFpsLimit !== undefined) this.displayLimit = sample.playbackFpsLimit;
    // Idle cursor and pipeline reports can repeat the last decode cost forever.
    if (!this.videoSinceReport || now - this.lastReport < MIN_REPORT_INTERVAL_MS) return;
    this.videoSinceReport = false;
    if (now - this.lastReport > FEEDBACK_GAP_MS) {
      this.pressureSamples = 0;
      this.healthySince = undefined;
    }
    this.lastReport = now;
    const delayed = this.isNewQueueDelay(sample, now);
    const ceiling = this.targetFps(base);
    const fps = Math.min(ceiling, this.fpsLimit ?? ceiling);
    const slowDecode = (sample.decodeMs ?? 0) > Math.max(28, 1000 / fps);
    const backedUp = (sample.bufferFrames ?? 0) >= 6;
    const dropping = (sample.droppedFrames ?? 0) >= 3;
    if (slowDecode || backedUp || dropping) {
      this.healthySince = undefined;
      this.pressureSamples++;
      if (backedUp || this.pressureSamples >= 2) {
        this.pressure(base, now, delayed && (backedUp || dropping));
        this.pressureSamples = 0;
      }
      return;
    }
    this.pressureSamples = 0;
    if (this.fpsLimit === undefined && this.bitrateLimit === undefined) return;
    this.healthySince ??= now;
    if (now - this.healthySince < this.options.stepUpWindowMs) return;
    this.healthySince = now;
    if (this.fpsLimit !== undefined) {
      const next = this.fpsLimit + 10;
      this.fpsLimit = next < ceiling ? next : undefined;
    }
    if (this.bitrateLimit !== undefined) {
      const next = Math.round(this.bitrateLimit * 1.25);
      this.bitrateLimit = next < base.maxBitrateBps ? next : undefined;
    }
  }
}
