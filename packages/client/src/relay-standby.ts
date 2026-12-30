import type { HostRoute } from "@ramulus/core";

type RelayRoute = Extract<HostRoute, { kind: "relay" }>;
type Active = { route: HostRoute; instanceId: string };
type Candidate = { route: RelayRoute; instanceId: string; until: number; lifetime: AbortSignal };
type Session = { lifetime?: () => AbortSignal | undefined; suspend: (milliseconds: number) => boolean };
type StandbyOptions = {
  current: () => Active | null;
  allowed: () => boolean;
  expires: () => number;
  select: (current: Active) => RelayRoute | undefined;
  session: (route: HostRoute) => Session | undefined;
  verify: (route: RelayRoute, signal: AbortSignal) => Promise<string | undefined>;
  openingProof?: (route: RelayRoute) => { instanceId: string; lifetime: AbortSignal; at: number } | undefined;
  promote: (route: RelayRoute, instance: string) => void;
  rejected: (error: unknown) => void;
};

const IDLE = 60_000;
const FRESH = 30_000;
const REFRESH = 24_000;
const VERIFY = 4_000;

/** One verified WSS in addition to a foreground WSS. The currently selected
 * route and its authorization are owned by the parent connection. */
export class RelayStandby {
  private readonly config: StandbyOptions;
  private enabled = false;
  private activity = -Infinity;
  private candidate: Candidate | undefined;
  private checking: { route: RelayRoute; controller: AbortController } | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private listening: AbortSignal | undefined;
  private eligibleSince: number | undefined;
  private hotSince: number | undefined;
  private eligible = 0;
  private hot = 0;
  private switches = 0;
  private retryAt = 0;
  private failures = 0;
  constructor(config: StandbyOptions) {
    this.config = config;
  }

  get collecting() {
    return this.enabled;
  }
  setEnabled(value: boolean) {
    this.enabled = value;
    if (!value) this.reset();
    else this.update();
  }
  business() {
    const now = Date.now();
    const resumed = now < this.activity || now - this.activity >= IDLE;
    this.activity = now;
    if (!this.enabled) return;
    // A foreground request may beat an overdue idle timer after sleep.
    // Close the previous interval at its original deadline before renewal.
    if (resumed && this.eligibleSince !== undefined) this.reset(this.config.current()?.route);
    if (this.eligibleSince !== undefined && this.allowed()) {
      const t = performance.now();
      this.eligibleLimit = t + Math.min(IDLE, this.config.expires() - now);
      // Activity can outlive the previous idle deadline. The original
      // proof still expires on schedule, even if its refresh is delayed.
      if (this.hotSince !== undefined && this.candidate)
        this.hotLimit = Math.min(this.eligibleLimit, t + (this.candidate.until - now));
    }
    if (!this.timer && !this.checking) this.update();
  }
  holds(route: HostRoute) {
    return this.checking?.route === route || this.candidate?.route === route;
  }
  private allowed() {
    const now = Date.now();
    return (
      this.enabled &&
      this.config.allowed() &&
      this.config.expires() > now &&
      now >= this.activity &&
      now - this.activity < IDLE
    );
  }
  private valid() {
    const c = this.candidate;
    const current = this.config.current();
    const now = Date.now();
    return c &&
      this.allowed() &&
      current &&
      current.instanceId === c.instanceId &&
      current.route !== c.route &&
      c.until > now &&
      c.until - now <= FRESH &&
      !c.lifetime.aborted &&
      this.config.session(c.route)?.lifetime?.() === c.lifetime
      ? c
      : undefined;
  }
  private eligibleLimit = Infinity;
  private hotLimit = Infinity;
  private account(eligible: boolean, hot: boolean) {
    const t = performance.now();
    if (this.eligibleSince !== undefined)
      this.eligible += Math.max(0, Math.min(t, this.eligibleLimit) - this.eligibleSince);
    if (this.hotSince !== undefined) this.hot += Math.max(0, Math.min(t, this.hotLimit) - this.hotSince);
    // Timers may be delayed by suspension. Never credit time after a
    // proof, grant or business-idle deadline expired as hot coverage.
    const now = Date.now();
    this.eligibleLimit = eligible ? t + Math.min(this.activity + IDLE, this.config.expires()) - now : t;
    this.hotLimit = hot ? Math.min(this.eligibleLimit, t + (this.candidate?.until ?? now) - now) : t;
    this.eligibleSince = eligible ? t : undefined;
    this.hotSince = hot ? t : undefined;
  }
  ready() {
    return !!this.valid();
  }
  readRoute() {
    return this.valid()?.route;
  }
  verifiedRead(route: RelayRoute) {
    const current = this.valid();
    if (!current || current.route !== route || this.checking) return;
    current.until = Date.now() + FRESH;
    this.account(true, true);
    this.schedule(REFRESH);
  }
  retire(route: RelayRoute) {
    if (this.candidate?.route !== route) return;
    // Retiring the alternate does not replace the foreground socket.
    // Preserve its listener and the retry deadline across updates.
    this.lost();
  }
  status() {
    const hot = !!this.valid();
    this.account(this.allowed() && !!this.config.current(), hot);
    return {
      enabled: this.enabled,
      hot,
      checking: !!this.checking,
      eligibleMs: this.eligible,
      hotMs: this.hot,
      switches: this.switches,
    };
  }
  private readonly failed = () => {
    if (!this.takeover()) this.reset();
  };
  takeover() {
    const c = this.valid();
    if (!c) return false;
    this.switches++;
    this.reset(c.route);
    this.config.promote(c.route, c.instanceId);
    return true;
  }
  private readonly lost = () => {
    // Invalidate a refresh on the lost session. A late result must not
    // attach its old proof to a replacement that uses the same URL.
    const pending = this.checking;
    this.checking = undefined;
    pending?.controller.abort();
    this.drop();
    this.retry();
  };
  private drop(keep?: HostRoute) {
    const old = this.candidate;
    this.candidate = undefined;
    if (!old) return;
    old.lifetime.removeEventListener("abort", this.lost);
    if (old.route !== keep && old.route !== this.config.current()?.route) this.config.session(old.route)?.suspend(1);
    this.account(this.allowed(), false);
  }
  reset(keep?: HostRoute) {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.retryAt = 0;
    this.failures = 0;
    this.listening?.removeEventListener("abort", this.failed);
    this.listening = undefined;
    const checking = this.checking;
    this.checking = undefined;
    checking?.controller.abort();
    if (
      checking &&
      checking.route !== this.candidate?.route &&
      checking.route !== keep &&
      checking.route !== this.config.current()?.route
    )
      this.config.session(checking.route)?.suspend(1);
    this.drop(keep);
    this.account(false, false);
  }
  private schedule(ms: number) {
    clearTimeout(this.timer);
    const now = Date.now();
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.update();
      },
      Math.max(1, Math.min(ms, this.activity + IDLE - now, this.config.expires() - now)),
    );
  }
  private retry() {
    if (!this.allowed()) return this.reset();
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(5, this.failures++)) * (0.8 + Math.random() * 0.4);
    this.retryAt = Date.now() + delay;
    this.schedule(delay);
  }
  update() {
    const current = this.config.current();
    if (!this.allowed() || !current) return this.reset(current?.route);
    const lifetime = this.config.session(current.route)?.lifetime?.();
    if (!lifetime || lifetime.aborted) return this.reset(current.route);
    if (this.listening !== lifetime) {
      this.reset(current.route);
      this.listening = lifetime;
      lifetime.addEventListener("abort", this.failed, { once: true });
    }
    const valid = this.valid();
    if (!valid) this.drop(current.route);
    this.account(true, !!valid);
    if (this.checking) return;
    const now = Date.now();
    const next = valid ? valid.until - FRESH + REFRESH : this.retryAt;
    if (next > now) return this.schedule(next - now);
    const route = valid?.route ?? this.config.select(current);
    if (!route) return this.retry();
    if (!valid) {
      // A losing route can have completed its own authenticated proof
      // during selection. Reuse only that live socket and the original
      // verification deadline. No proof survives the opening attempt.
      const proof = this.config.openingProof?.(route);
      if (
        proof &&
        proof.instanceId === current.instanceId &&
        now >= proof.at &&
        now - proof.at < REFRESH &&
        !proof.lifetime.aborted &&
        this.config.session(route)?.lifetime?.() === proof.lifetime
      ) {
        this.candidate = { route, instanceId: proof.instanceId, lifetime: proof.lifetime, until: proof.at + FRESH };
        proof.lifetime.addEventListener("abort", this.lost, { once: true });
        this.failures = 0;
        this.account(true, true);
        this.schedule(REFRESH - (now - proof.at));
        return;
      }
    }
    const controller = new AbortController();
    const refreshing = valid?.lifetime;
    this.checking = { controller, route };
    const signal = controller.signal;
    const currentCheck = this.checking;
    const fail = (error: unknown) => {
      if (currentCheck !== this.checking) return;
      this.checking = undefined;
      this.drop(route);
      if (route !== this.config.current()?.route) this.config.session(route)?.suspend(1);
      this.config.rejected(error);
      this.retry();
    };
    const allowance = Math.min(VERIFY, this.config.expires() - now, this.activity + IDLE - now);
    const timeout = () => {
      // A fetch adapter can settle well after abort, or ignore it.
      // Retire this attempt without depending on the promise settling.
      const error = new DOMException("Relay standby verification timed out", "TimeoutError");
      controller.abort(error);
      fail(error);
    };
    const deadline = setTimeout(timeout, Math.max(1, allowance));
    const clearDeadline = () => clearTimeout(deadline);
    signal.addEventListener("abort", clearDeadline, { once: true });
    const verify = async () => this.config.verify(route, signal);
    void verify()
      .then((instance) => {
        if (currentCheck !== this.checking) return;
        signal.throwIfAborted();
        const completed = Date.now();
        if (completed < now || completed - now >= allowance) return timeout();
        const life = this.config.session(route)?.lifetime?.();
        if (
          !this.allowed() ||
          this.config.current() !== current ||
          !instance ||
          instance !== current.instanceId ||
          !life ||
          (refreshing && refreshing !== life) ||
          life.aborted
        )
          throw new Error("Relay standby unavailable");
        this.checking = undefined;
        this.drop(route);
        this.candidate = { route, instanceId: instance, until: Date.now() + FRESH, lifetime: life };
        life.addEventListener("abort", this.lost, { once: true });
        this.failures = 0;
        this.account(true, true);
        this.schedule(REFRESH);
      })
      .catch(fail)
      .finally(() => {
        clearDeadline();
        signal.removeEventListener("abort", clearDeadline);
      });
  }
}
