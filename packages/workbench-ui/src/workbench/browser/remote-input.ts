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

/** Each stream owns its queue. A late grant can only be released, never transferred. */
export function remoteInputQueue(options: {
  take(): Promise<Pick<BrowserInputLease, "id" | "expiresAt">>;
  release(id: string): Promise<unknown>;
  send(action: BrowserRawInputAction): Promise<void>;
  waiting(value: boolean): void;
  error(reason: unknown): void;
}) {
  let lease: Awaited<ReturnType<typeof options.take>> | undefined;
  let disposed = false;
  let busy = false;
  const pending: BrowserRawInputAction[] = [];
  const release = () => {
    if (lease) void options.release(lease.id).catch(() => {});
    lease = undefined;
  };
  async function drain() {
    busy = true;
    try {
      while (pending.length && !disposed) {
        if (!lease || lease.expiresAt <= Date.now()) {
          options.waiting(true);
          lease = await options.take();
          if (disposed) return release();
          options.waiting(false);
        }
        // HTTP fallback may be slower than a frame. Keep down, move and up in order.
        const action = pending.shift();
        if (action) await options.send(action);
      }
    } catch (error) {
      pending.length = 0;
      release();
      if (!disposed) {
        options.waiting(false);
        options.error(error);
      }
    } finally {
      busy = false;
    }
  }
  return {
    send(action: BrowserRawInputAction) {
      if (disposed) return;
      const last = pending.at(-1);
      if (last?.kind === "pointer_move" && action.kind === "pointer_move") pending.pop();
      if (last?.kind === "wheel" && action.kind === "wheel") {
        pending.pop();
        action = { ...action, deltaX: last.deltaX + action.deltaX, deltaY: last.deltaY + action.deltaY };
      }
      pending.push(action);
      if (!busy) void drain();
    },
    dispose() {
      disposed = true;
      pending.length = 0;
      release();
    },
  };
}
