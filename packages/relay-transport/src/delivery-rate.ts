// A bulk transfer can queue its sibling's credit frames. Sample incoming
// bytes before the credits take that return trip. Both counters and clocks
// are session local. Only an integer rate in bytes/ms leaves the receiver.
const MAX_RATE = 65536;
const SAMPLE_GAP_MS = 1000;
const MAX_TRACKING_GAIN = 1.16;
const QUEUE_TARGET_MS = 18;
export const SMALL_CREDIT_BYTES = 32 * 1024;

// Round the soft group target once. A scheduled download needs a whole
// source read before taking a permit. Splitting a spare read between two
// streams strands both halves. Below two reads per stream retain the
// smaller grant unit so rounding down cannot undercut the credit floor.
// The caller rotates the remainder and applies each hard receive cap.
export function alignedShare(budget: number, streams: number, index: number, readBytes = SMALL_CREDIT_BYTES) {
  const unit = budget >= 2 * readBytes * streams ? readBytes : SMALL_CREDIT_BYTES;
  const units = Math.ceil(budget / unit);
  const base = Math.floor(units / streams);
  return (base + Number(index < units % streams)) * unit;
}

// A late local timer can make both directions appear silent at once.
// Use only existing file timers, without a periodic event-loop probe.
export class PacingWake {
  private delayedAt = -Infinity;
  fired(due: number) {
    const now = performance.now();
    if (now - due >= 12) this.delayedAt = now;
  }
  recent(horizon: number) {
    const age = performance.now() - this.delayedAt;
    return age >= 0 && age < Math.min(120, horizon);
  }
}

export class DeliveryRate {
  private first: number | undefined;
  private bytes = 0;
  private readonly samples: number[] = [];
  private last = 0;
  private estimate = 0;
  private fast = 0;
  private shortStart = 0;
  private lateRecord = false;
  private shortBytes = 0;
  private responsive: boolean;
  readonly wakes: PacingWake | undefined;
  constructor(responsive = false, wakes?: PacingWake) {
    this.wakes = responsive ? (wakes ?? new PacingWake()) : undefined;
    this.responsive = responsive;
  }
  withdraw() {
    this.responsive = false;
    this.fast = this.shortBytes = 0;
  }
  // A sustained delivery gap on the reverse path is available locally
  // before the corresponding delayed credits traverse the other queue.
  get recent() {
    if (!this.responsive || !this.estimate || performance.now() - this.last > 1000) return 0;
    const silence = performance.now() - this.last;
    if (silence > Math.max(24, (2 * 48 * 1024) / this.estimate))
      return Math.max(160, Math.min(this.fast || this.estimate, (48 * 1024) / silence));
    return this.fast;
  }
  // A full record can end a gap before the short sample closes.
  // Only a credit within one record interval can corroborate that gap.
  get delayedArrival() {
    return this.responsive && this.lateRecord && this.silence <= Math.max(8, SMALL_CREDIT_BYTES / this.estimate);
  }
  get silence() {
    return performance.now() - this.last;
  }
  record(bytes: number) {
    const now = performance.now();
    if (this.first === undefined || now - this.last > SAMPLE_GAP_MS) {
      this.first = this.last = now;
      this.bytes = this.estimate = this.fast = this.shortBytes = 0;
      this.shortStart = now;
      this.lateRecord = false;
      this.samples.length = 0;
      return;
    }
    if (this.responsive) {
      this.lateRecord =
        this.estimate > 0 &&
        bytes >= SMALL_CREDIT_BYTES &&
        now - this.last > Math.max(24, (2.5 * bytes) / this.estimate);
    }
    this.last = now;
    this.bytes += bytes;
    if (this.responsive) {
      this.shortBytes += bytes;
      const duration = now - this.shortStart;
      if (duration >= 55 && this.shortBytes >= 32 * 1024) {
        this.fast = this.shortBytes / duration;
        this.shortBytes = 0;
        this.shortStart = now;
      }
    }
    const elapsed = now - this.first;
    // Sample several records. Bound the byte interval on fast links so a
    // short cold flight can demonstrate that it needs a larger window.
    if (this.bytes < 96 * 1024 || (elapsed < 160 && this.bytes < 192 * 1024)) return;
    const sample = this.bytes / Math.max(1, elapsed);
    // One idle interval can split a flight. Two consecutive low samples
    // mean the old high rate should no longer hold the window open.
    const previous = this.samples.at(-1);
    const drop = this.estimate * 0.55;
    if (previous !== undefined && previous < drop && sample < drop) {
      this.samples.length = 0;
      this.samples.push(previous);
    }
    this.samples.push(sample);
    if (this.samples.length > 6) this.samples.shift();
    // Keep a recent high rate across brief stalls, rejecting the largest
    // burst once there is a second sample to compare it with.
    const sorted = [...this.samples].sort((a, b) => b - a);
    this.estimate = sorted[1] ?? sorted[0] ?? 0;
    this.first = now;
    this.bytes = 0;
  }
  get rate() {
    if (performance.now() - this.last > SAMPLE_GAP_MS) return 0;
    // The fast signal includes local application silence. Keep the
    // negotiated hint tied to complete multi-record windows.
    return Math.round(Math.min(MAX_RATE, this.estimate));
  }
}

/** A credit always starts with the consumed byte count. The optional
 * second word is advisory only and never increases the granted bytes. */
export function encodeCredit(bytes: number, rate?: number) {
  const payload = new Uint8Array(rate === undefined ? 4 : 8);
  const view = new DataView(payload.buffer);
  view.setUint32(0, bytes);
  if (rate !== undefined) view.setUint32(4, rate);
  return payload;
}
export function decodeCredit(payload: Uint8Array, negotiated: boolean) {
  if (payload.byteLength !== 4 && !(negotiated && payload.byteLength === 8)) return;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const rate = payload.byteLength === 8 ? view.getUint32(4) : undefined;
  if (rate !== undefined && rate > MAX_RATE) return;
  return { bytes: view.getUint32(0), rate };
}

/** Shared only by file producers sending in the same direction. Never
 * sleep in the writer, a terminal stream or the credit return path. */
export class RecordPacer {
  private next = 0;
  reset() {
    this.next = 0;
  }
  get earliest() {
    return this.next;
  }
  commit(bytes: number, rate: number, catchUpMs = 8) {
    if (rate > 0) this.next = Math.max(performance.now() - Math.min(catchUpMs, bytes / rate), this.next) + bytes / rate;
  }
  wait(bytes: number, rate: number, maxWait: number, signal: AbortSignal) {
    if (!rate) return;
    signal.throwIfAborted();
    const now = performance.now();
    const due = Math.min(now + maxWait, Math.max(this.next, now));
    this.next = due + bytes / rate;
    if (due - now < 2) return;
    return new Promise<void>((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", abort);
        resolve();
      }, due - now);
      signal.addEventListener("abort", abort, { once: true });
    });
  }
}

export class DuplexPacer {
  private readonly schedule = new RecordPacer();
  private rate = 0;
  private gain = 1;
  private peak = 0;
  private reversePeak = 0;
  private readonly reverse: DeliveryRate | undefined;
  private reverseStart = 0;
  private slowingUntil = -Infinity;
  private clearIntervals = 0;
  private windowStart = 0;
  private returned = 0;
  private observed = 0;
  // The next delayed credit may still describe a full-speed interval.
  // Cap one pause per feedback cycle, even if the reports arrive in a train.
  private largeFlight = false;
  private coastUntil = -Infinity;
  private horizon = 0;
  private readyUntil = -Infinity;
  private nextCoast = -Infinity;
  private readonly readBytes: number | undefined;
  constructor(reverse?: DeliveryRate, readBytes?: number) {
    this.reverse = reverse;
    this.readBytes = readBytes;
  }
  private draining = false;
  finishOverlap() {
    // Ordinary grants can outlive the last reverse file. The lack of
    // reverse traffic now conveys no information about congestion.
    if (!this.reverse || this.draining) return;
    this.draining = true;
    this.largeFlight = false;
    this.coastUntil = this.readyUntil = this.slowingUntil = -Infinity;
    this.gain = 1;
    if (this.wake !== undefined) {
      clearTimeout(this.wake);
      this.wake = undefined;
      this.dispatch();
    }
  }
  private get localDelay() {
    return this.reverse?.wakes?.recent(this.horizon) === true;
  }
  private get effective() {
    const rate = this.rate * this.gain;
    if (this.draining || !this.reverse || !this.observed || this.localDelay) return rate;
    const now = performance.now();
    // A short interruption can be observed locally before the first
    // slower peer report returns. Do not permanently couple two links.
    const silence = now - this.last;
    const sample = this.reverse.recent;
    // Credits can arrive in a train just after a stall. During the
    // next RTT retain the local warning until delivery actually resumes.
    if (now < this.slowingUntil && sample && sample < this.reversePeak * 0.65)
      return Math.max(160, Math.min(rate, Math.max(rate / 3, sample)));
    if (!this.active || silence < Math.max(24, (80 * 1024) / rate)) {
      this.reverseStart = 0;
      return rate;
    }
    if (!sample || sample > this.reversePeak * 0.7) return rate;
    this.reverseStart ||= now;
    // If reverse records are still arriving slowly, the stalled credits
    // can be trapped behind those records. A fixed timeout must not
    // reopen the old peak into that queue. A silent reverse file or an
    // ordinary grant ends the guard. The original feedback TTL still wins.
    if (now - this.reverseStart > 240 && this.reverse.silence > 240) return rate;
    return Math.max(160, Math.min(rate, 32768 / silence, sample));
  }
  private since = 0;
  private best = Infinity;
  private last = -Infinity;
  get active() {
    return performance.now() - this.last < 1200;
  }
  feedback(rate: number, mark: { at: number; bytes: number } | undefined, rtt: number, reverse = 0, credit = 0) {
    const now = performance.now();
    this.draining = false;
    if (!this.active) {
      this.schedule.reset();
      this.readyUntil = -Infinity;
      this.largeFlight = false;
      this.coastUntil = this.nextCoast = this.slowingUntil = -Infinity;
      this.clearIntervals = 0;
      this.windowStart = now;
      this.returned = this.observed = this.reverseStart = 0;
      this.rate = 0;
      this.peak = 0;
      this.reversePeak = 0;
      this.since = now;
      this.best = Infinity;
      this.gain = 1;
    }
    if (this.reverse && this.wake !== undefined && now > this.wakeAt) this.reverse.wakes?.fired(this.wakeAt);
    if (this.reverse && this.largeFlight && now >= this.nextCoast && !this.localDelay) {
      const spacing = this.spacing;
      const recent = this.reverse.recent;
      if (
        now - this.last > Math.max(20, spacing * 2) &&
        mark &&
        now - mark.at > rtt + Math.max(18, spacing * 2) &&
        ((recent > 0 && recent < this.reversePeak * 0.6) || this.reverse.delayedArrival)
      ) {
        this.coastUntil = now + this.horizon;
        // The next queued grant can still carry the old rate. Keep a
        // local slow sample effective for at most one RTT after release.
        this.slowingUntil = Math.max(this.slowingUntil, this.coastUntil + this.horizon);
        this.nextCoast = this.coastUntil + Math.min(600, rtt * 3);
      }
    }
    // A local stall can batch a late grant with another whose record
    // made the round trip on time. The latter disproves the joint stall.
    // Require a full returned grant and a local timestamp. A rate report
    // alone cannot release the hold or advance the file clock.
    if (
      this.reverse &&
      now < this.slowingUntil &&
      credit >= SMALL_CREDIT_BYTES &&
      mark &&
      mark.bytes >= SMALL_CREDIT_BYTES &&
      Number.isFinite(rtt) &&
      now - mark.at <= rtt + QUEUE_TARGET_MS
    ) {
      this.coastUntil = -Infinity;
      this.slowingUntil = now;
      this.reverseStart = 0;
    }
    this.last = now;
    if (this.reverse && credit > 0) {
      this.returned += credit;
      const interval = now - this.windowStart;
      const base = Number.isFinite(rtt) ? Math.min(260, rtt) : 120;
      if (interval >= Math.max(160, base)) {
        this.observed = this.returned / interval;
        this.returned = 0;
        this.windowStart = now;
      }
      // A compressed report cannot open an arbitrary flight. Leave
      // room for a bounded probe beyond the last full interval.
      rate = Math.min(rate, this.observed ? Math.max(this.peak, this.observed * 2) : (768 * 1024) / Math.max(20, base));
    }
    // A deliberate drain lowers the observed throughput. Feeding that
    // reduction back into the next drain can starve a busy group. Accept
    // changes larger than twice the normal 6% reduction plus rounding.
    if (rate && (this.gain >= 1 || rate > this.rate || rate < this.rate * 0.87)) this.rate = rate;
    // A recovery probe targets the previous peak. New rate samples can
    // arrive before the next gain update, so trim the multiplier now.
    if (this.gain > MAX_TRACKING_GAIN && this.rate) {
      this.gain = Math.min(this.gain, Math.max(1, this.peak / this.rate));
    }
    this.peak = Math.max(this.peak, rate);
    if (mark && this.rate) {
      const baseline = Number.isFinite(rtt) ? rtt : 100;
      this.best = Math.min(this.best, now - mark.at - baseline - mark.bytes / this.rate);
      if (now - this.since >= Math.max(250, baseline * 2)) {
        // A delayed return path can inflate the observed wait. Limit the
        // reduction so both senders do not keep slowing each other down.
        this.gain = Math.max(0.94, Math.min(MAX_TRACKING_GAIN, 1 + (QUEUE_TARGET_MS - this.best) / 500));
        // With little queueing, growth needs a whole credit opportunity.
        // Otherwise sender and receiver keep measuring the last paced
        // rate and an unused fraction of a record in each stream stalls
        // recovery. Wait for two full clear intervals to probe.
        if (this.reverse) {
          this.clearIntervals = this.best < QUEUE_TARGET_MS && this.observed > 0 ? this.clearIntervals + 1 : 0;
          if (this.clearIntervals >= 2) this.gain = Math.max(this.gain, 1.08);
        }
        // When the queue drains following a large drop, a modest gain
        // alone would keep measuring our own slow schedule. Let the next
        // interval test a fraction of the earlier capacity using file data.
        if (
          this.peak > 1.6 * this.rate &&
          this.best < (this.reverse ? 20 : 12) &&
          (!this.reverse || now - mark.at < baseline + 60)
        )
          this.gain = Math.min(this.reverse && now - mark.at < baseline + 12 ? 3 : 2.25, this.peak / this.rate);
        this.best = Infinity;
        this.since = now;
      }
    }
    // If the return path is slower it can hold several credits behind
    // a file record. Use the peak from this overlap so that a sudden dip
    // in both directions cannot immediately increase the window.
    this.reversePeak = Math.max(this.reversePeak, reverse);
    // A two-grant gap is routine on a short flight. Act early only
    // when it consumes at most a third of a measured round trip on
    // both paths. Compressed peer hints alone cannot arm the guard.
    this.horizon = Math.min(120, rtt);
    if (
      this.reverse &&
      Number.isFinite(rtt) &&
      Math.min(this.rate, this.observed, this.reversePeak) * Math.min(260, rtt) >= 6 * SMALL_CREDIT_BYTES
    )
      this.readyUntil = now + Math.min(600, 3 * rtt);
    this.largeFlight = now < this.readyUntil && Math.min(this.rate, this.reversePeak) * rtt >= 6 * SMALL_CREDIT_BYTES;
    if (!this.rate) return 512 * 1024;
    const returnMs =
      this.reversePeak > 0 && this.rate > 1.5 * this.reversePeak ? Math.min(180, (192 * 1024) / this.reversePeak) : 0;
    // Reserve a short scheduling allowance and three small grants in
    // addition to the bytes in transit. Allow probing only when both
    // the producer and the window can use the higher rate.
    const flightMs = Number.isFinite(rtt) ? Math.min(260, rtt + (this.reverse ? 0 : 28) + returnMs) : 260;
    const recent = this.reverse?.recent;
    // Require at least two unimpeded round trips between reductions so
    // a persistently slower return path cannot keep this side throttled.
    if (
      recent &&
      !this.localDelay &&
      this.observed > 0 &&
      mark &&
      now >= this.slowingUntil + 2 * flightMs &&
      this.rate > this.peak * 0.65 &&
      now - mark.at > flightMs + 24 &&
      recent < this.reversePeak * 0.65
    )
      this.slowingUntil = now + flightMs;
    const flight = this.rate * Math.max(1, this.gain) * flightMs;
    let target = Math.max(288 * 1024, flight + (this.reverse ? 80 : 96) * 1024);
    if (this.reverse && this.observed > 0 && this.gain <= MAX_TRACKING_GAIN && this.peak < this.rate * 1.6) {
      // A burst of delayed credits may exceed the link rate for an
      // interval. Bound extra flight by the available evidence and
      // keep the previous peak available for a later probe.
      const steadyRate = Math.max(this.rate, Math.min(this.observed, this.rate * 1.05));
      // Short flights retain half a grant. After two clear windows
      // either direction can probe with another half grant.
      const probing = this.clearIntervals >= 2 && now >= this.slowingUntil;
      let allowance = (Number(probing) + Number(!this.largeFlight)) * (SMALL_CREDIT_BYTES / 2);
      // A scheduled source needs a full read before it can take a
      // permit. A lone grant can leave it half a read short. Require
      // current evidence even between gain updates, and never borrow
      // more than one grant or one queue target of delivered bytes.
      if (
        probing &&
        this.largeFlight &&
        this.readBytes === 2 * SMALL_CREDIT_BYTES &&
        mark &&
        mark.bytes >= SMALL_CREDIT_BYTES &&
        credit >= SMALL_CREDIT_BYTES &&
        now - mark.at <= flightMs + QUEUE_TARGET_MS + mark.bytes / this.rate
      ) {
        allowance += Math.min(SMALL_CREDIT_BYTES, QUEUE_TARGET_MS * steadyRate);
      }
      target = Math.min(target, Math.max(288 * 1024, flightMs * steadyRate + allowance));
    }
    // The peer's slower rate report may still be stuck in the queue.
    // An old local timestamp can cancel the extra allowance immediately.
    // Per-stream credit floors remain in force while the queue drains.
    if (this.reverse && mark && now - mark.at - rtt > Math.max(72, returnMs + 45)) {
      this.clearIntervals = 0;
      target = Math.min(target, 192 * 1024);
    } else if (mark && now - mark.at - rtt > Math.max(180, returnMs + 90)) {
      target = Math.min(target, Math.max(128 * 1024, this.rate * rtt));
    }
    // Returning credits can end a speculative pause before its timer.
    // Keep an ordinary paced wake intact unless the due time advanced.
    if (this.wake !== undefined && this.earliest + 2 < this.wakeAt) {
      clearTimeout(this.wake);
      this.wake = undefined;
      this.dispatch();
    }
    return Math.round(Math.min(4 * 1024 * 1024, target));
  }
  private get spacing() {
    // A recovery probe may already be sending several records during
    // one interval at the old rate. Watch the actual planned cadence.
    return SMALL_CREDIT_BYTES / Math.min(this.rate * Math.max(1, this.gain), this.reversePeak);
  }
  get earliest() {
    if (!this.rate || (!this.reverse && this.rate > 8000)) return 0;
    if (this.reverse && this.largeFlight && !this.localDelay) {
      const now = performance.now();
      // A missing pair of grants and simultaneous reverse silence can
      // warn of a rate drop before the first delayed credit arrives.
      // Bound the pause against the previous credit, never a rolling now.
      const gap = Math.max(15, 1.75 * this.spacing);
      if (
        now >= this.nextCoast &&
        now - this.last > gap &&
        this.reverse.silence > gap &&
        this.reverse.silence < this.horizon * 2
      ) {
        return Math.max(this.schedule.earliest, this.last + this.horizon);
      }
    }
    return Math.max(this.schedule.earliest, this.coastUntil);
  }
  commit(bytes: number) {
    // A long credit wait cannot bank another bulk record for the next slot.
    if (this.rate && (this.reverse || this.rate <= 8000))
      this.schedule.commit(bytes, Math.max(160, this.effective), this.largeFlight ? 1 : 8);
  }
  // Only the upload path waits here. When several upload producers
  // overlap, charging them all at enqueue time commits a full round
  // at the old rate after a stall. Use one clock and charge each
  // producer at dispatch, with the latest evidence from both directions.
  private waiting = new Set<() => void>();
  private wake: ReturnType<typeof setTimeout> | undefined;
  private wakeAt = Infinity;
  withdraw() {
    clearTimeout(this.wake);
    this.wake = undefined;
    this.last = this.coastUntil = this.nextCoast = -Infinity;
    this.largeFlight = false;
    this.rate = 0;
    for (const release of this.waiting) release();
    this.schedule.reset();
  }
  private dispatch() {
    if (this.wake !== undefined) return;
    for (const send of this.waiting) {
      this.wakeAt = this.earliest;
      const delay = this.wakeAt - performance.now();
      if (this.active && delay >= 2) {
        this.wake = setTimeout(() => {
          this.reverse?.wakes?.fired(this.wakeAt);
          this.wake = undefined;
          this.dispatch();
        }, delay);
        return;
      }
      send();
    }
  }
  wait(bytes: number, signal: AbortSignal) {
    if (!this.rate || (!this.reverse && this.rate > 8000)) return;
    if (!this.reverse) return this.schedule.wait(bytes, Math.max(160, this.effective), 250, signal);
    signal.throwIfAborted();
    if (!this.waiting.size && this.earliest - performance.now() < 2) {
      this.commit(bytes);
      return;
    }
    return new Promise<void>((resolve, reject) => {
      const send = () => {
        this.waiting.delete(send);
        signal.removeEventListener("abort", abort);
        if (this.active) this.commit(bytes);
        resolve();
      };
      const abort = () => {
        this.waiting.delete(send);
        if (!this.waiting.size) {
          clearTimeout(this.wake);
          this.wake = undefined;
        }
        reject(signal.reason);
      };
      signal.addEventListener("abort", abort, { once: true });
      this.waiting.add(send);
      this.dispatch();
    });
  }
}
