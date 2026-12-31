import { HostRequestError } from "@ramulus/client";
import type { BrowserInputLease, BrowserRawInputAction } from "@ramulus/core";

/** Poll responses can keep arriving while the decoder is stuck. Only a paint renews input. */
export function remoteFrameDeadline(suspend: () => void) {
  let until: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function reset(next?: number) {
    if (until === next) return;
    clearTimeout(timer);
    until = next;
    timer = next === undefined ? undefined : setTimeout(suspend, Math.max(0, next - Date.now()));
  }
  return {
    polling: () => until !== undefined,
    received(next: number) {
      // Bound the first decode, including the first one after recovery.
      if (until === undefined) reset(next);
    },
    painted: reset,
    clear: () => reset(),
    expired() {
      // A throttled timer may run after the next user event or lease grant.
      if (until === undefined || Date.now() < until) return false;
      suspend();
      return true;
    },
  };
}

const INPUT_DEADLINE_MS = 2_500;
const INITIAL_WHEEL_WRITES = 3;
const MAX_WHEEL_WRITES = 9;
// Four full HTTP writes and room to collect the next partial batch.
const BATCHED_WHEEL_SAMPLES = 4 * 3 + 2;
const FRAME_MS = 1000 / 60;
type ControlLease = Pick<BrowserInputLease, "id" | "expiresAt">;

/** Each stream owns its queue. A late grant can only be released, never transferred. */
export function remoteInputQueue(options: {
  take(): Promise<ControlLease>;
  renew?(id: string, signal: AbortSignal): Promise<ControlLease>;
  release(id: string): Promise<unknown>;
  prepareInput?(): void;
  canPipelineWheel?(): boolean;
  canBatchWheel?(): boolean;
  send(action: BrowserRawInputAction, signal: AbortSignal): Promise<void>;
  waiting(value: boolean): void;
  error(reason: unknown): void;
}) {
  let lease: ControlLease | undefined;
  let renewalAttempt: ControlLease | undefined;
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let inFlight = 0;
  let wheelLimit = INITIAL_WHEEL_WRITES;
  let wheelCeiling = MAX_WHEEL_WRITES;
  let fastest = Infinity;
  let scrolling: "serial" | "pipelined" | undefined;
  const deadlines = new Set<ReturnType<typeof setTimeout>>();
  // A new contact can target a different scroll container. Keep the previous
  // position and coordinates until its last queued delta has been delivered.
  const pending: (BrowserRawInputAction | null)[] = [];
  const release = () => {
    if (lease) void options.release(lease.id).catch(() => {});
    lease = undefined;
  };
  const dispose = () => {
    for (const timer of deadlines) clearTimeout(timer);
    deadlines.clear();
    lifetime.abort();
    pending.length = 0;
    release();
  };
  const fail = (error: unknown) => {
    if (signal.aborted) return;
    dispose();
    options.waiting(false);
    options.error(error);
  };
  // Only active input can extend control. Keep using the confirmed lease
  // while renewing, without waiting for a network round trip at expiry.
  const renew = async (current: ControlLease) => {
    if (!options.renew || renewalAttempt === current) return;
    renewalAttempt = current;
    const request = AbortSignal.any([signal, AbortSignal.timeout(INPUT_DEADLINE_MS)]);
    try {
      const next = await options.renew(current.id, request);
      if (!request.aborted && lease === current && next.id === current.id && next.expiresAt > current.expiresAt)
        lease = next;
    } catch (error) {
      // A lost reply cannot extend the local deadline. A revoked grant,
      // however, must stop the current burst immediately.
      if (lease === current && error instanceof HostRequestError && [401, 403, 404, 409].includes(error.status))
        fail(error);
    }
  };
  const watch = () => {
    const timer = setTimeout(() => {
      fail(lease ? { code: "outcome_unknown" } : new DOMException("Control timed out", "TimeoutError"));
    }, INPUT_DEADLINE_MS);
    deadlines.add(timer);
    return () => {
      clearTimeout(timer);
      deadlines.delete(timer);
    };
  };
  async function drain() {
    if (pending[0] === null) {
      if (inFlight) return;
      pending.shift();
      options.prepareInput?.();
    }
    const next = pending[0];
    if (!next || signal.aborted) return;
    const now = Date.now();
    const needsGrant = !lease || lease.expiresAt <= now;
    // Only a negotiated absolute position can pass another outstanding
    // position. Presses, text, lease changes and legacy deltas are barriers.
    const pipeline = next.kind === "wheel" && options.canPipelineWheel?.() === true;
    const batched = pipeline && options.canBatchWheel?.() === true;
    const limit = batched ? BATCHED_WHEEL_SAMPLES : wheelLimit;
    if (inFlight && (needsGrant || scrolling !== "pipelined" || !pipeline || inFlight >= limit)) return;
    const depth = ++inFlight;
    // A serial write can itself be waiting for the previous touch's
    // receipt. Another contact must still start a separate gesture.
    scrolling = pipeline ? "pipelined" : next.kind === "wheel" ? "serial" : undefined;
    let stop = watch();
    try {
      if (needsGrant) {
        lease = undefined;
        options.waiting(true);
        // Keep listening for the grant ID so we can release a late grant.
        lease = await options.take();
        if (signal.aborted) return release();
        options.waiting(false);
        stop();
        stop = watch();
      } else if (lease && lease.expiresAt - now <= INPUT_DEADLINE_MS) {
        void renew(lease);
      }
      const action = pending.shift();
      const started = pipeline && !batched ? performance.now() : 0;
      if (action) await options.send(action, signal);
      if (pipeline && !batched) {
        // A saturated window needs one slot per refresh spent waiting for
        // a receipt. Once extra writes start queuing at the browser's
        // connection limit, keep the last useful depth for this burst.
        const elapsed = performance.now() - started;
        fastest = Math.min(fastest, elapsed);
        if (elapsed > 250) wheelLimit = INITIAL_WHEEL_WRITES;
        else if (depth > INITIAL_WHEEL_WRITES && elapsed > fastest + Math.max(2 * FRAME_MS, fastest / 3)) {
          wheelCeiling = Math.min(wheelCeiling, depth - 1);
          wheelLimit = Math.min(wheelLimit, wheelCeiling);
        } else if (inFlight === wheelLimit && pending[0]?.kind === "wheel" && elapsed > FRAME_MS * wheelLimit)
          wheelLimit = Math.min(wheelCeiling, wheelLimit + 1);
      }
    } catch (error) {
      fail(error);
    } finally {
      stop();
      inFlight--;
      if (!inFlight) {
        wheelLimit = INITIAL_WHEEL_WRITES;
        wheelCeiling = MAX_WHEEL_WRITES;
        fastest = Infinity;
      }
      if (pending.length) void drain();
    }
  }
  return {
    get busy() {
      return inFlight > 0 && !signal.aborted;
    },
    prepareInput() {
      if (signal.aborted || pending.at(-1) === null) return;
      if ((inFlight && scrolling) || pending.some((action) => action?.kind === "wheel")) pending.push(null);
      else options.prepareInput?.();
    },
    send(action: BrowserRawInputAction) {
      if (signal.aborted) return;
      const last = pending.at(-1);
      if (last?.kind === "pointer_move" && action.kind === "pointer_move") pending.pop();
      if (last?.kind === "wheel" && action.kind === "wheel") {
        pending.pop();
        action = { ...action, deltaX: last.deltaX + action.deltaX, deltaY: last.deltaY + action.deltaY };
      }
      pending.push(action);
      void drain();
    },
    dispose,
  };
}
