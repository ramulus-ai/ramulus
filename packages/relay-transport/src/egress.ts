import { PacingWake } from "./delivery-rate.ts";
import { EgressRate } from "./egress-rate.ts";

export type EgressMode = "off" | "observe" | "fair" | "pace" | "adaptive";
export function egressMode(value: unknown): EgressMode {
  return value === "observe" || value === "fair" || value === "pace" || value === "adaptive" ? value : "off";
}
const QUANTUM = 32 * 1024;
const SPARSE_BYTES = 4096;
const SPARSE_FRAMES = 8;
const READERS = 8;
const READ_BYTES = 64 * 1024;
const ORDINARY_CREDIT = 128 * 1024;
const FIRST_GRANT_GRACE_MS = 4;
const DUPLEX_IDLE_MS = 1200;
const MAX_TAIL_DELAY_MS = 8;
const clock = () => performance.now();
// Index just the submitted slices. A live stream can spend most of
// its lifetime waiting for credit or for its source to produce data.
type Device = ReaderGroup & { balance: number; sessions: number; streams: number; pending: Set<Pending> };
type Pending = {
  flow: EgressFlow;
  bytes: number;
  at: number;
  signal: AbortSignal;
  earliest: () => number;
  resolve: (ticket: Reservation) => void;
  reject: (error: unknown) => void;
  cancel: () => void;
};
type Reservation = { commit: () => boolean; release: () => void };
type Reader = { start: () => void; cancel: () => void };
type ReaderGroup = { reading: number; waiting: Set<Reader> };
type Permit = { account: (bytes: number) => void; release: () => void };
export function withdrawnMode(mode: EgressMode, stage: "pacing" | "all"): EgressMode {
  if (stage === "all" || mode === "pace") return "off";
  return mode === "adaptive" ? "fair" : mode;
}
const closed = () => new Error("Relay egress closed");

export class EgressFlow {
  readonly device: Device;
  readonly owner: RelayEgress;
  threshold = ORDINARY_CREDIT;
  inFlight = 0;
  // Start of the outstanding run, including the first sub-threshold slice.
  flightAt = -Infinity;
  lastAt = 0;
  lastBytes = 0;
  retired = false;
  pending?: Pending | undefined;
  reader?: Reader | undefined;
  permit?: Permit | undefined;
  constructor(owner: RelayEgress, device: Device) {
    this.owner = owner;
    this.device = device;
    device.streams++;
  }
  get competing() {
    return this.owner.competing;
  }
  get enabled() {
    return this.owner.enabled;
  }
  canRead(windowBytes: number) {
    return !this.enabled || this.inFlight < this.threshold || this.inFlight + READ_BYTES <= windowBytes;
  }
  acquire(signal: AbortSignal) {
    return this.owner.acquire(this, signal);
  }
  request(bytes: number, signal: AbortSignal, earliest: () => number = () => 0, trailing = false) {
    return this.owner.request(this, bytes, signal, earliest, trailing);
  }
  sent(bytes: number, inline = false) {
    if (this.retired) return;
    this.lastAt = clock();
    this.lastBytes = bytes;
    if (!inline) {
      if (!this.inFlight) this.flightAt = this.lastAt;
      this.inFlight += bytes;
    }
    this.owner.sent(bytes, inline);
  }
  credit(bytes: number, rate?: number, at = this.lastAt, size = this.lastBytes) {
    if (this.retired || bytes <= 0 || bytes > this.inFlight) return;
    this.inFlight -= bytes;
    this.owner.credit(this, bytes, clock() - at, size, rate);
  }
  close() {
    if (this.retired) return;
    this.retired = true;
    this.pending?.cancel();
    this.reader?.cancel();
    this.permit?.release();
    if (!--this.device.streams) this.device.balance = 0;
    this.owner.done(this);
  }
}

export class EgressSession {
  private readonly flows = new Set<EgressFlow>();
  get collecting() {
    return !this.retired && this.owner.collecting;
  }
  readonly wakes: PacingWake;
  get readBytes() {
    return this.owner.enabled ? READ_BYTES : undefined;
  }
  get onlyRemoteCompetition() {
    return this.owner.competing && this.flows.size === 1;
  }
  private charged = 0;
  private uploadAt = -Infinity;
  upload() {
    if (this.retired) return;
    const now = clock();
    const first = now - this.uploadAt >= DUPLEX_IDLE_MS;
    this.uploadAt = now;
    if (first && this.flows.size) this.owner.setDuplex(this, true);
  }
  get duplex() {
    return this.flows.size > 0 && clock() - this.uploadAt < DUPLEX_IDLE_MS;
  }
  private readonly owner: RelayEgress;
  private readonly device: Device;
  private readonly leave: () => void;
  private retired = false;
  constructor(owner: RelayEgress, device: Device, leave: () => void) {
    this.owner = owner;
    this.device = device;
    this.leave = leave;
    // Only a registration doing admission has a common file timer.
    // An observer must keep the per-Mux delay history of the off path.
    this.wakes = owner.enabled ? owner.wakes : new PacingWake();
  }
  wait(kind: "creditWaitMs" | "handlerMs" | "drainWaitMs", ms: number) {
    this.owner.wait(kind, ms);
  }
  resetStream() {
    this.owner.resetStream();
  }
  charge(bytes: number) {
    this.charged += bytes;
  }
  wire(bytes: number) {
    const payload = Math.min(this.charged, bytes);
    this.charged -= payload;
    this.owner.wire(bytes, bytes - payload);
  }
  open(rtt: unknown) {
    if (this.retired) throw closed();
    const flow = this.owner.open(this.device, rtt);
    this.flows.add(flow);
    if (this.flows.size === 1 && this.duplex) this.owner.setDuplex(this, true);
    return flow;
  }
  finish(flow: EgressFlow) {
    if (!this.flows.delete(flow)) return;
    if (!this.flows.size) this.owner.setDuplex(this, false);
    flow.close();
  }
  close() {
    if (this.retired) return;
    this.retired = true;
    for (const flow of this.flows) this.finish(flow);
    this.leave();
  }
}

/** Registration-scoped admission. No payloads, URL strings or device keys
 * enter the queue or its diagnostic snapshot. One uncommitted grant at a time. */
export class RelayEgress {
  readonly rate = new EgressRate();
  readonly wakes = new PacingWake();
  get collecting() {
    return !this.retired && this.mode !== "off";
  }
  get enabled() {
    return this.mode !== "observe" && this.mode !== "off";
  }
  private active = 0;
  private producers = 0;
  private mode: EgressMode;
  private readonly devices = new Map<string, Device>();
  private readonly sessions = new Set<EgressSession>();
  private readonly duplexSessions = new Set<EgressSession>();
  private readonly queue = new Set<Pending>();
  private readonly readOrder = new Set<ReaderGroup>();
  private readonly fifoReads: ReaderGroup = { reading: 0, waiting: new Set() };
  private waitingReaders = 0;
  private readScheduled = false;
  private readonly sparse = new Set<Pending>();
  private sparseBurst = 0;
  private readonly owed = new Set<Device>();
  private readonly rotation = new Set<Device>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private wakeAt = Infinity;
  private scheduled = false;
  private current: Pending | undefined;
  private turn: Device | undefined;
  private retired = false;
  private outstanding = 0;
  private duplexUntil = -Infinity;
  private held = 0;
  private reading = 0;
  private queued = 0;
  private preferred: EgressFlow | undefined;
  private stats = {
    wireBytes: 0,
    payloadBytes: 0,
    deliveredBytes: 0,
    peakHeldBytes: 0,
    peakQueuedBytes: 0,
    peakReaders: 0,
    creditWaitMs: 0,
    paceWaitMs: 0,
    readyWaitMs: 0,
    drainWaitMs: 0,
    handlerMs: 0,
    cancelled: 0,
    grants: 0,
    timerFires: 0,
    resets: 0,
    oversizeReads: 0,
    sparseGrants: 0,
    peakReadyAgeMs: 0,
  };
  constructor(mode: EgressMode) {
    this.mode = mode;
  }
  withdraw(stage: "pacing" | "all") {
    if (this.retired) return;
    const next = withdrawnMode(this.mode, stage);
    if (this.mode === next) return;
    this.mode = next;
    this.duplexSessions.clear();
    this.rate.reset();
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    // Keep admitted slices and the original Mux. In-progress grants
    // settle once. Pending requests recheck their own flow control.
    if (next === "off") {
      this.owed.clear();
      this.sparse.clear();
      this.admitReaders();
    }
    this.wake();
  }
  get competing() {
    return this.enabled && this.active > 1;
  }
  setDuplex(session: EgressSession, active: boolean) {
    if (!active) {
      this.duplexSessions.delete(session);
      return;
    }
    if (this.mode !== "adaptive" && this.mode !== "pace") return;
    this.duplexSessions.add(session);
    // Reverse traffic can arrive after a sibling already parked on
    // the shared clock. Keep its own delivery deadline in force.
    if (this.timer && this.producers === 1) this.wake();
  }
  private get pacing() {
    // A negotiated duplex session already has both directional clocks.
    // Keep that feedback loop until another authenticated producer joins.
    if (this.mode !== "adaptive" && this.mode !== "pace") return false;
    if (this.producers > 1) return true;
    if (this.duplexUntil > clock()) return false;
    // A normal download never scans the registration's idle sessions.
    // Retire expired overlap lazily, without an expiry timer.
    for (const session of this.duplexSessions) {
      if (session.duplex) return false;
      this.duplexSessions.delete(session);
    }
    return true;
  }
  open(device: Device, rtt: unknown) {
    this.rate.referenceRtt(rtt);
    if (!device.streams) this.producers++;
    this.active++;
    return new EgressFlow(this, device);
  }
  snapshot() {
    const oldest = this.queue.values().next().value;
    return {
      ...this.stats,
      oldestWaitMs: oldest ? Math.max(0, clock() - oldest.at) : 0,
      mode: this.mode,
      activeDevices: this.devices.size,
      producingDevices: this.producers,
      queuedDevices: this.rotation.size,
      activeSessions: this.sessions.size,
      activeStreams: this.active,
      inFlight: this.outstanding,
      queuedBytes: this.queued,
      readers: this.reading,
      heldBytes: this.held,
      pending: this.queue.size,
      waitingReaders: this.waitingReaders,
      timer: !!this.timer,
      phase: this.rate.phase,
      phaseMs: this.rate.phaseMs(clock()),
      rate: this.rate.rate,
      rtt: this.rate.rtt,
      sampleAgeMs: Number.isFinite(this.rate.last) ? clock() - this.rate.last : null,
    };
  }
  join(key: string) {
    if (this.retired) throw closed();
    const device = this.devices.get(key) ?? {
      balance: 0,
      streams: 0,
      pending: new Set<Pending>(),
      sessions: 0,
      reading: 0,
      waiting: new Set<Reader>(),
    };
    this.devices.set(key, device);
    device.sessions++;
    const session = new EgressSession(this, device, () => {
      this.sessions.delete(session);
      if (!--device.sessions) {
        this.devices.delete(key);
        this.rotation.delete(device);
      }
    });
    this.sessions.add(session);
    return session;
  }
  acquire(flow: EgressFlow, signal: AbortSignal): Promise<Permit> {
    signal.throwIfAborted();
    if (flow.retired || flow.permit || flow.reader || this.retired) throw closed();
    const group = this.mode === "pace" ? this.fifoReads : flow.device;
    if (!this.waitingReaders && this.canRead()) return Promise.resolve(this.reserveRead(flow, signal, group));
    return new Promise((resolve, reject) => {
      const remove = () => {
        if (!group.waiting.delete(reader)) return false;
        if (!group.waiting.size) this.readOrder.delete(group);
        this.waitingReaders--;
        signal.removeEventListener("abort", reader.cancel);
        flow.reader = undefined;
        return true;
      };
      const reader: Reader = {
        cancel: () => {
          if (remove()) reject(signal.reason ?? closed());
        },
        start: () => {
          // A sibling can release in the same synchronous AbortSignal
          // dispatch, before our own listener runs.
          if (signal.aborted || flow.retired) return reader.cancel();
          if (remove()) resolve(this.reserveRead(flow, signal, group));
        },
      };
      flow.reader = reader;
      group.waiting.add(reader);
      this.waitingReaders++;
      this.readOrder.add(group);
      signal.addEventListener("abort", reader.cancel, { once: true });
      if (!this.readScheduled) this.admitReaders();
    });
  }
  private reserveRead(flow: EgressFlow, signal: AbortSignal, group: ReaderGroup): Permit {
    if (!this.enabled) return { account() {}, release() {} };
    group.reading++;
    this.reading++;
    let bytes = READ_BYTES;
    this.held += bytes;
    this.stats.peakReaders = Math.max(this.stats.peakReaders, this.reading);
    this.stats.peakHeldBytes = Math.max(this.stats.peakHeldBytes, this.held);
    const permit: Permit = {
      account: (size) => {
        if (flow.permit !== permit || size <= bytes) return;
        this.stats.oversizeReads++;
        this.held += size - bytes;
        bytes = size;
        this.stats.peakHeldBytes = Math.max(this.stats.peakHeldBytes, this.held);
      },
      release: () => {
        if (flow.permit !== permit) return;
        flow.permit = undefined;
        signal.removeEventListener("abort", permit.release);
        group.reading--;
        this.reading--;
        this.held -= bytes;
        if (!this.waitingReaders || this.retired || this.readScheduled) return;
        // streamRemainingBody releases and immediately asks for the next
        // read. Include that renewal before lending the key's last slot
        // to another key that already has several buffers in flight.
        if (!group.reading && !flow.retired && !signal.aborted && this.producers > 1 && this.mode !== "pace") {
          this.readScheduled = true;
          queueMicrotask(() => {
            this.readScheduled = false;
            this.admitReaders();
          });
        } else this.admitReaders();
      },
    };
    flow.permit = permit;
    signal.addEventListener("abort", permit.release, { once: true });
    return permit;
  }
  private canRead() {
    return !this.enabled || (this.reading < READERS && this.held + READ_BYTES <= READ_BYTES * READERS);
  }
  private admitReaders() {
    if (this.retired) return;
    while (this.readOrder.size && this.canRead()) {
      // Prefer the least represented key, rotating ties. Inspect only
      // one counter per waiting key, never every stream on the socket.
      let next: ReaderGroup | undefined;
      for (const group of this.readOrder) {
        if (!next || group.reading < next.reading) next = group;
        if (!group.reading) break;
      }
      if (!next) return;
      this.readOrder.delete(next);
      next.waiting.values().next().value?.start();
      if (next.waiting.size) this.readOrder.add(next);
    }
  }
  // A 64 KiB read can leave a 6 KiB record after the 58 KiB wire
  // payload. Finish that record at its own virtual end so the next
  // read can start immediately, without a second short timer. Only
  // defer an already paced tail and never borrow another flow's turn.
  private tailDeadline(at: number, bytes: number, earliest: () => number) {
    const due = this.rate.next;
    if (due <= at || bytes <= SPARSE_BYTES || bytes > 8 * 1024 || this.competing || !this.pacing) return earliest;
    const delay = bytes / this.rate.rate;
    if (delay < 1 || delay > MAX_TAIL_DELAY_MS || this.rate.phase === "drain") return earliest;
    return () => {
      const local = earliest();
      if (local > due || this.rate.next !== due || this.competing || !this.pacing || this.rate.phase === "drain")
        return local;
      return due + delay;
    };
  }
  request(
    flow: EgressFlow,
    bytes: number,
    signal: AbortSignal,
    earliest: () => number,
    trailing: boolean,
  ): Promise<Reservation> {
    signal.throwIfAborted();
    if (this.retired || flow.retired || flow.pending) throw closed();
    if (!Number.isInteger(bytes) || bytes < 1 || bytes > 64 * 1024) throw new RangeError("Invalid egress slice");
    return new Promise((resolve, reject) => {
      const at = clock();
      const pending: Pending = {
        flow,
        bytes,
        at,
        signal,
        earliest: trailing ? this.tailDeadline(at, bytes, earliest) : earliest,
        resolve,
        reject,
        cancel: () => {
          if (!this.remove(pending)) return;
          this.stats.cancelled++;
          reject(signal.reason ?? closed());
          this.wake();
        },
      };
      flow.pending = pending;
      this.queue.add(pending);
      if (bytes <= SPARSE_BYTES && this.mode !== "pace") this.sparse.add(pending);
      flow.device.pending.add(pending);
      this.rotation.add(flow.device);
      this.queued += bytes;
      this.stats.peakQueuedBytes = Math.max(this.stats.peakQueuedBytes, this.queued);
      signal.addEventListener("abort", pending.cancel, { once: true });
      if (!this.timer || !this.pacing || !this.waitingOnSharedClock(pending.at)) this.wake();
    });
  }
  private remove(p: Pending, committing = false) {
    if (!this.queue.delete(p)) return false;
    const { device } = p.flow;
    device.pending.delete(p);
    if (!device.pending.size) {
      this.rotation.delete(device);
      this.owed.delete(device);
      // A cancelled last request cannot bank an unfinished round.
      // Keep any debt from sparse priority already consumed.
      if (!committing) device.balance = Math.min(0, device.balance);
    }
    this.sparse.delete(p);
    p.signal.removeEventListener("abort", p.cancel);
    p.flow.pending = undefined;
    this.queued -= p.bytes;
    if (this.current === p) this.current = undefined;
    return true;
  }
  // If the timer is already at the registration's lower bound,
  // no per-flow deadline can make a newly eligible slice run sooner.
  private waitingOnSharedClock(now: number) {
    return this.wakeAt > now && this.rate.rate > 0 && this.rate.due(now, 0) === this.wakeAt;
  }
  private wake() {
    if (this.retired || this.current || this.scheduled || (!this.queue.size && !this.timer)) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      this.pump();
    });
  }
  private remaining(device: Device, ready: (p: Pending) => boolean) {
    for (const p of device.pending) if (ready(p)) return device.balance >= p.bytes ? p : undefined;
    return;
  }
  private schedule(now: number, at: number) {
    if (this.timer && this.wakeAt === at) return;
    if (this.timer) clearTimeout(this.timer);
    this.wakeAt = at;
    this.timer = Number.isFinite(at)
      ? setTimeout(
          () => {
            this.timer = undefined;
            this.wakes.fired(this.wakeAt);
            this.stats.timerFires++;
            this.wake();
          },
          Math.max(1, Math.ceil(at - now)),
        )
      : undefined;
  }
  private pump() {
    if (this.retired || this.current) return;
    const now = clock();
    if (!this.queue.size) return this.schedule(now, Infinity);
    const pacingEnabled = this.pacing;
    // Once a rate is known, no flow can precede the registration
    // deadline. Avoid walking all the deficit rounds on every grant.
    // Keep one timer for the first flow eligible on both clocks.
    if (pacingEnabled && this.rate.rate) {
      const shared = this.rate.due(now, 0);
      if (shared > now) {
        let earliest = Infinity;
        for (const p of this.queue) {
          earliest = Math.min(earliest, p.earliest());
          if (earliest <= shared) break;
        }
        return this.schedule(now, Math.max(shared, earliest));
      }
    }
    this.schedule(now, Infinity);
    if (!this.enabled) {
      for (const p of this.queue) {
        this.remove(p);
        p.resolve({ commit: () => false, release() {} });
      }
      return;
    }
    // A 128 KiB grant spans two ordinary disk reads. A brief handoff
    // between reads can otherwise divide the entire first flight among
    // consumers who cannot yet return credit. Bound the preference from
    // the first outstanding byte, never renew it with a later fragment.
    const competing = this.competing;
    const first = pacingEnabled && competing && !this.rate.rate ? this.preferred : undefined;
    const grace =
      first &&
      first.threshold === ORDINARY_CREDIT &&
      first.inFlight > 0 &&
      first.inFlight < first.threshold &&
      first.lastBytes > SPARSE_BYTES
        ? first.flightAt + FIRST_GRANT_GRACE_MS
        : 0;
    const due = (p: Pending) => {
      const shared = pacingEnabled ? this.rate.due(now, p.flow.threshold, competing) : 0;
      if (grace > now && p.flow !== first && p.flow.threshold === ORDINARY_CREDIT && p.bytes > SPARSE_BYTES)
        return Math.max(p.earliest(), shared, grace);
      return Math.max(p.earliest(), shared);
    };
    let next = Infinity;
    const ready = (p: Pending) => {
      const at = due(p);
      if (at <= now) return true;
      next = Math.min(next, at);
      return false;
    };
    let choice: Pending | undefined;
    let balanceOnCommit: number | undefined;
    // Give short fragments a bounded opportunity across sessions. A
    // sequence of tiny files cannot renew this burst before the devices
    // already waiting for their ordinary turns have each made progress.
    for (const d of this.owed) {
      let waiting = false;
      for (const entry of d.pending)
        if (entry.bytes > SPARSE_BYTES && due(entry) <= now) {
          waiting = true;
          break;
        }
      if (!waiting) this.owed.delete(d);
    }
    if (!this.owed.size) this.sparseBurst = 0;
    if (this.sparse.size && this.sparseBurst < SPARSE_FRAMES) {
      for (const p of this.sparse) {
        if (ready(p) && p.flow.device.balance >= 0) {
          choice = p;
          break;
        }
      }
    }
    const priority = !!choice;
    // Complete one feedback batch before spreading a cold flight across
    // unrelated streams. Only an eligible slice can take this turn.
    if (
      !choice &&
      pacingEnabled &&
      !this.rate.rate &&
      this.preferred?.pending &&
      this.preferred.pending.bytes > SPARSE_BYTES &&
      this.preferred.inFlight < this.preferred.threshold &&
      ready(this.preferred.pending)
    ) {
      choice = this.preferred.pending;
    } else if (!choice && this.turn && this.turn.balance > 0 && this.mode !== "pace") {
      choice = this.remaining(this.turn, ready);
    }
    if (!choice && this.mode === "pace") {
      for (const p of this.queue)
        if (ready(p)) {
          choice = p;
          break;
        }
    } else if (!choice) {
      // Allow one extra visit to repay a short fragment's priority debt.
      // An entire round with no eligible device cannot accrue deficits.
      let skipped = 0;
      for (let i = 0, n = this.rotation.size * 3; i < n; i++) {
        const d = this.rotation.values().next().value;
        if (!d) break;
        this.rotation.delete(d);
        let candidate: Pending | undefined;
        for (const entry of d.pending)
          if (ready(entry)) {
            candidate = entry;
            break;
          }
        this.rotation.add(d);
        if (!candidate) {
          if (++skipped === this.rotation.size) break;
          continue;
        }
        skipped = 0;
        const balance = Math.min(4 * QUANTUM, d.balance + QUANTUM);
        if (balance >= candidate.bytes) {
          // The Mux can still reject the slice after its share shrinks.
          // Publish this visit's quantum only with the successful send.
          balanceOnCommit = balance;
          choice = candidate;
          break;
        }
        d.balance = balance;
      }
    }
    if (!choice) return this.schedule(now, next);
    const p = choice;
    this.current = p;
    const pacing = Math.min(now - p.at, Math.max(0, due(p) - p.at));
    const settle = (commit: boolean) => {
      if (!this.remove(p, commit)) return false;
      if (commit) {
        const { device } = p.flow;
        const readyMs = clock() - p.at - pacing;
        this.stats.paceWaitMs += pacing;
        this.stats.readyWaitMs += readyMs;
        this.stats.peakReadyAgeMs = Math.max(this.stats.peakReadyAgeMs, readyMs);
        this.stats.grants++;
        if (priority) {
          if (!this.sparseBurst) {
            for (const entry of this.queue)
              if (entry.bytes > SPARSE_BYTES && ready(entry)) this.owed.add(entry.flow.device);
          }
          this.sparseBurst++;
          this.stats.sparseGrants++;
          device.balance -= p.bytes;
        } else {
          if (p.bytes > SPARSE_BYTES) this.owed.delete(device);
          device.balance = Math.max(0, (balanceOnCommit ?? device.balance) - p.bytes);
          this.turn = device;
        }
        if (this.pacing) this.rate.sent(clock(), p.bytes, p.flow.inFlight > 0);
        this.preferred = p.flow;
      }
      this.wake();
      return commit;
    };
    p.resolve({
      commit: () => settle(this.enabled && !p.signal.aborted && !p.flow.retired && !this.retired),
      release: () => {
        settle(false);
      },
    });
  }
  credit(flow: EgressFlow, bytes: number, age: number, size: number, hint: number | undefined) {
    const now = clock();
    const firstHint = hint !== undefined && this.duplexUntil <= now;
    if (hint !== undefined) this.duplexUntil = now + DUPLEX_IDLE_MS;
    this.outstanding -= bytes;
    if (!this.collecting) return;
    this.stats.deliveredBytes += bytes;
    if (this.mode !== "adaptive" && this.mode !== "pace") return;
    this.rate.credit(
      flow.device,
      this.producers,
      now,
      bytes,
      age,
      size,
      hint,
      !!this.queue.size || this.outstanding > 0,
      flow.flightAt,
      flow.threshold,
    );
    // A duplex grant may have ended a per-flow pause independently
    // of this registration's pacing clock.
    if (this.pacing) {
      if (!this.timer || !this.waitingOnSharedClock(now)) this.wake();
    } else if (firstHint || (hint !== undefined && flow.pending && flow.pending.earliest() + 2 < this.wakeAt)) {
      this.wake();
    }
  }
  sent(bytes: number, inline: boolean) {
    if (this.collecting) this.stats.payloadBytes += bytes;
    if (!inline) this.outstanding += bytes;
  }
  wire(bytes: number, extra = bytes) {
    if (!this.collecting) return;
    this.stats.wireBytes += bytes;
    if (this.pacing) this.rate.extra(clock(), extra);
  }
  wait(kind: "creditWaitMs" | "handlerMs" | "drainWaitMs", ms: number) {
    if (!this.collecting) return;
    this.stats[kind] += ms;
    if (kind === "drainWaitMs") this.rate.drain(clock(), ms);
  }
  resetStream() {
    if (this.collecting) this.stats.resets++;
  }
  done(flow: EgressFlow) {
    this.outstanding -= flow.inFlight;
    this.active--;
    if (!flow.device.streams) {
      this.producers--;
      this.owed.delete(flow.device);
      this.rotation.delete(flow.device);
      if (this.turn === flow.device) this.turn = undefined;
    }
    if (this.preferred === flow) this.preferred = undefined;
    if (!this.active) {
      this.duplexUntil = -Infinity;
      this.rate.reset();
    }
    this.wake();
  }
  close() {
    if (this.retired) return;
    this.retired = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const session of this.sessions) session.close();
    this.rotation.clear();
    this.owed.clear();
    this.turn = this.preferred = undefined;
  }
}
