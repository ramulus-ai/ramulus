// Delivery is measured at the sender over a common interval. A socket write
// is evidence of local progress only. No link configuration enters this loop.
const KiB = 1024;
const MAX_RATE = 65536;
export type RatePhase = "startup" | "steady" | "drain" | "probe";

export class EgressRate {
  phase: RatePhase = "startup";
  private since: number | undefined;
  private readonly durations: Record<RatePhase, number> = { startup: 0, steady: 0, drain: 0, probe: 0 };
  // Charge only intervals with an active schedule. A snapshot never
  // advances the clock or holds on to a device or request.
  phaseMs(now: number) {
    const result = { ...this.durations };
    if (this.since !== undefined) result[this.phase] += Math.max(0, now - this.since);
    return result;
  }
  private enter(phase: RatePhase, now: number) {
    if (this.phase === phase && this.since !== undefined) return;
    if (this.since !== undefined) this.durations[this.phase] += Math.max(0, now - this.since);
    this.since = now;
    this.phase = phase;
  }
  rate = 0;
  next = 0;
  last = -Infinity;
  private first = -Infinity;
  private opened = -Infinity;
  private carried = false;
  private initial = 0;
  private returned = 0;
  private startupCeiling = 0;
  private sampled = 0;
  private windows: number[] = [];
  // A pause in credit is a soft pacing signal, never a change to the
  // receive window. Only high-rate, competing small grants use this cap.
  private gapBytes = 0;
  private gapLimit = Infinity;
  private fastSince: number | undefined;
  private recoveryRate = 0;
  private recoveryUntil = -Infinity;
  private minLag = Infinity;
  private pressure = new Set<object>();
  private lastCut = -Infinity;
  private clearWindows = 0;
  private startBytes = 0;
  private refill = 0;
  private drainAt = -Infinity;
  private reference = Infinity;
  private edge = Infinity;

  edgeRtt(ms: number) {
    if (ms > 0 && ms <= 1000) this.edge = Math.min(this.edge, ms);
  }
  get rtt() {
    const baseline = Number.isFinite(this.reference) ? this.reference : 80;
    return this.edge < 5 ? baseline : Math.min(this.edge, baseline);
  }

  referenceRtt(ms: unknown) {
    if (typeof ms === "number" && Number.isInteger(ms) && ms > 0 && ms <= 1000)
      this.reference = Math.min(this.reference, ms);
  }

  private refillDelay() {
    return Math.max(110, Math.min(260, this.rtt + 35));
  }
  private startupRate(now: number, bytes: number) {
    const span = Math.max(now - this.opened - this.rtt * 0.92 + 4, bytes / MAX_RATE, 4);
    return Math.min(MAX_RATE, (bytes / span) * 0.97);
  }

  reset(now = performance.now()) {
    this.enter("startup", now);
    this.since = undefined;
    this.gapBytes = this.recoveryRate = 0;
    this.gapLimit = Infinity;
    this.fastSince = undefined;
    this.recoveryUntil = -Infinity;
    this.rate = this.sampled = this.startBytes = this.refill = this.next = this.clearWindows = 0;
    this.initial = this.returned = this.startupCeiling = 0;
    this.carried = false;
    this.opened = this.first = this.last = this.drainAt = this.lastCut = -Infinity;
    this.reference = this.minLag = Infinity;
    this.windows.length = 0;
    this.pressure.clear();
  }
  due(now: number, threshold: number, competing = false) {
    if (this.rate && now - this.last > 1200) this.reset(now);
    if (this.rate) {
      // Reuse the registration timer. An ACK can advance this deadline.
      // A silent receiver cannot defer all other streams indefinitely.
      if (this.gapBytes >= this.gapLimit) return Math.max(this.next, this.last + Math.max(2 * this.rtt, 175));
      return this.next;
    }
    // One ordinary grant suffices to measure a contested registration.
    // Keep the original pair of grants for a lone producer. In either
    // case the next refill opens even if no consumer returns credit.
    const budget = Math.max(128 * KiB, competing ? threshold : 2 * threshold);
    return this.startBytes < budget ? 0 : this.refill;
  }
  sent(now: number, bytes: number, continuing = false) {
    if (this.since === undefined) this.enter(this.phase, now);
    if (this.rate) {
      this.gapBytes += bytes;
      const burst = this.phase === "drain" ? 0 : Math.min(25, (128 * KiB) / this.rate);
      this.next = Math.max(now - burst, this.next) + bytes / this.rate;
    } else {
      // After expiry the first new write may continue an old flight
      // with uncredited bytes. Keep its provisional start for a lone
      // producer. Until feedback arrives, anchor once at the first new
      // flight, without restoring the spent burst or moving its refill.
      if (!Number.isFinite(this.opened) || (this.carried && !continuing && !Number.isFinite(this.last))) {
        this.opened = now;
        this.carried = continuing;
        this.initial = 0;
      }
      if (now < this.refill || this.initial === 0) this.initial += bytes;
      if (now >= this.refill) {
        this.startBytes = 0;
        this.refill = now + this.refillDelay();
      }
      this.startBytes += bytes;
    }
  }
  extra(now: number, bytes: number) {
    if (this.rate && bytes > 0) this.next = Math.min(now + 250, Math.max(this.next, now - 25) + bytes / this.rate);
  }
  drain(now: number, ms: number) {
    if (ms >= 36) this.drainAt = now;
  }
  credit(
    device: object,
    devices: number,
    now: number,
    bytes: number,
    age: number,
    lastBytes: number,
    hint: number | undefined,
    busy: boolean,
    flightAt?: number,
    threshold = 128 * KiB,
  ) {
    if (!Number.isFinite(age) || age < 0 || bytes <= 0) return;
    if (now - this.last > 1200 && this.rate) this.reset(now);
    // Accounting already released this credit. It can only measure the
    // current flight if its send mark belongs to that flight. In particular,
    // a late ACK must not seed a new rate before the first fresh write.
    if (!Number.isFinite(this.opened) || age > now - this.opened) return;
    // A registration may have sent data for seconds without ever
    // obtaining a usable estimate. If a new flight starts after that
    // silence, time its first grant from its own first uncredited byte.
    // Keep a slow continuous transfer's full serialization interval and
    // leave the shared burst budget, RTT and actual credit accounting intact.
    if (!this.rate && flightAt !== undefined && flightAt <= now && flightAt - Math.max(this.opened, this.last) > 1200) {
      this.opened = flightAt;
      this.initial = 128 * KiB;
      this.returned = 0;
      this.first = -Infinity;
    }
    this.last = now;
    const rtt = this.rtt;
    if (!this.rate) {
      this.returned += bytes;
      if (!Number.isFinite(this.first)) this.first = now;
      // Two 64 KiB reads can each return 48 KiB and retain 16 KiB
      // below the negotiated credit threshold. Waiting for those tails
      // measures our own refill delay. Permit a gap of one batch after
      // at least two batch sizes have actually been returned. Ordinary
      // 128 KiB credits still need the full sample. Always measure from
      // the first send and use only the bytes acknowledged so far.
      const target = Math.min(128 * KiB, this.initial);
      const enough = this.returned >= 2 * threshold && target - this.returned <= threshold;
      if (this.returned < target && !enough && now - this.first < Math.max(80, rtt)) return;
      this.rate = this.startupRate(now, this.returned);
      // A slow second read can split the first ordinary batch across
      // devices. If its last slice needed a later refill,
      // other devices may also have a grant on the way.
      if (
        busy &&
        devices > 1 &&
        threshold === 128 * KiB &&
        bytes === threshold &&
        this.returned === threshold &&
        now - age - this.opened >= this.refillDelay() &&
        this.drainAt < this.opened
      )
        this.startupCeiling = this.rate * 2;
      this.first = now;
      this.next = now;
      return;
    }
    const elapsed = now - this.first;
    this.sampled += bytes;
    const lag = age - rtt - lastBytes / this.rate;
    this.minLag = Math.min(this.minLag, lag);
    // Limit the next unconfirmed burst when one RTT's worth of data
    // could fill an ordinary grant. Delayed feedback only retires the
    // amount it accounts for. Timely feedback opens the next burst.
    const guarded = devices > 1 && threshold <= 32 * KiB && this.rate * rtt >= 128 * KiB;
    this.gapLimit = guarded ? Math.max(64 * KiB, this.rate * 25) : Infinity;
    this.gapBytes = guarded && lag > 36 ? Math.max(0, this.gapBytes - bytes) : 0;
    if (lag > Math.max(36, lastBytes / this.rate)) this.pressure.add(device);
    const hintedDrop = hint !== undefined && hint > 0 && hint < this.rate * 0.68;
    const sharedPressure = this.pressure.size >= 2;
    const pressure =
      sharedPressure ||
      (devices <= 1 && this.pressure.size > 0 && (now - this.drainAt <= 250 || hintedDrop || lag > 140));
    // A long dip can outlast the saved probe target. Check whether
    // actual slices again cross the path in the time implied by that
    // target. Require consecutive timely credits spanning a whole RTT.
    // An isolated credit or a compressed batch cannot qualify.
    if (
      busy &&
      !pressure &&
      this.recoveryRate > this.rate &&
      lastBytes > 0 &&
      age <= rtt + lastBytes / this.recoveryRate + 20
    )
      this.fastSince ??= now;
    else this.fastSince = undefined;
    const returning = this.fastSince !== undefined && now - this.fastSince >= rtt;
    const interval = returning ? Math.max(100, rtt) : Math.max(200, 2 * rtt);
    if (this.startupCeiling) {
      // Count only full grants sent before the first return. Use the
      // original send time, never the gap between compressed credits.
      // Do not move an existing deadline or open another burst.
      if (
        elapsed >= interval ||
        elapsed > 1200 ||
        !busy ||
        pressure ||
        devices < 2 ||
        threshold !== 128 * KiB ||
        bytes !== threshold ||
        now - age >= this.first ||
        this.drainAt >= this.opened
      ) {
        this.startupCeiling = 0;
      } else if (elapsed >= Math.max(10, rtt / 4)) {
        const measured = this.startupRate(now, this.returned + this.sampled);
        this.rate = Math.max(this.rate, Math.min(this.startupCeiling, measured));
      }
    }
    if (elapsed < interval || this.sampled < 64 * KiB) return;
    const sample = Math.min(MAX_RATE, this.sampled / elapsed);
    this.sampled = 0;
    this.first = now;
    const queue = this.minLag;
    this.minLag = Infinity;
    this.pressure.clear();
    if (!busy || !Number.isFinite(sample) || sample <= 0) return;
    this.windows.push(sample);
    if (this.windows.length > 3) this.windows.shift();
    const typical = this.windows.toSorted((a, b) => a - b)[Math.floor(this.windows.length / 2)] ?? sample;
    const previous = this.rate;
    if (
      (pressure || queue > 70) &&
      queue > 45 &&
      now - this.lastCut >= interval &&
      (this.phase !== "drain" || sample < previous * 0.8)
    ) {
      this.enter("drain", now);
      this.fastSince = undefined;
      this.lastCut = now;
      this.clearWindows = 0;
      const severe = this.windows.length === 3 && sharedPressure && queue > 100;
      const drop = sample < previous * 0.65 && (typical < previous * 0.75 || severe) && this.windows.length > 1;
      // The short median soon consists entirely of low-rate windows.
      // Keep a bounded probe target from actual deliveries across the cut.
      // A second cut cannot renew the same target indefinitely.
      if (drop && this.windows.length === 3 && now >= this.recoveryUntil) {
        this.recoveryRate = Math.min(previous, Math.max(...this.windows));
        this.recoveryUntil = now + 8000;
      }
      this.rate = Math.max(
        16,
        Math.min(
          previous * (drop ? 0.7 : 0.91),
          Math.max(sample * 0.96, previous * (drop ? (severe ? 0.15 : 0.35) : 0.85)),
          hintedDrop && devices <= 1 ? hint : Infinity,
        ),
      );
      this.next = now;
    } else {
      if (queue < 20) this.clearWindows++;
      else this.clearWindows = 0;
      if (this.phase === "drain" && this.clearWindows < 2 && now - this.lastCut < 2 * interval) return;
      const probe = this.clearWindows >= 2 && queue < 12;
      // Require two quiet windows to start. One follow-up gain is
      // allowed if another full window confirms the increase.
      const recovery =
        this.recoveryRate > previous &&
        (now < this.recoveryUntil || returning) &&
        queue < 12 &&
        (probe || this.phase === "probe") &&
        !pressure &&
        sample >= previous * 0.7;
      this.enter(probe ? "probe" : "steady", now);
      const ramp = this.lastCut < 0 && now - this.opened < 1050 && previous * rtt > 3 * 128 * KiB && queue < 10;
      const gain = ramp
        ? 1.21
        : recovery
          ? Math.min(2, this.recoveryRate / previous)
          : probe
            ? 1.1
            : Math.min(1.025, Math.max(0.92, 1 + (12 - queue) / 500));
      const target = queue > 25 ? Math.min(previous, Math.max(previous * 0.95, typical)) : previous;
      this.rate = Math.min(MAX_RATE, Math.max(16, target * gain));
      if (probe) this.clearWindows = 0;
    }
  }
}
