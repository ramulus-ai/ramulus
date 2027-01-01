import { pluginReviewMaxBytes } from "@ramulus/core";
import { CommandError } from "../command-error.ts";

// One consumer per approved request. Never enqueue individual deltas or
// block the provider reader on a tool. Reserve the last call for the total.
export function reviewProgress(
  now: () => number,
  signal: AbortSignal,
  deliver: (counts: { receivedBytes: number; updates: number }, cancel: AbortSignal) => Promise<unknown>,
) {
  const lifetime = new AbortController();
  const cancel = AbortSignal.any([signal, lifetime.signal]);
  let receivedBytes = 0;
  let updates = 0;
  let calls = 0;
  let last = 0;
  let nextAt = 0;
  let pending: Promise<void> | undefined;
  let failure: "skipped" | "unknown" | undefined;
  let closed = false;
  async function flush() {
    if (failure || cancel.aborted || receivedBytes === last) return;
    last = receivedBytes;
    calls++;
    nextAt = now() + 250;
    try {
      const ok = await deliver({ receivedBytes, updates }, cancel);
      if (ok !== true) failure = "skipped";
    } catch (error) {
      failure = error instanceof CommandError && error.code === "outcome_unknown" ? "unknown" : "skipped";
    }
  }
  return {
    push(bytes: number) {
      if (
        closed ||
        failure ||
        cancel.aborted ||
        !Number.isSafeInteger(bytes) ||
        bytes <= receivedBytes ||
        bytes > pluginReviewMaxBytes
      )
        return;
      receivedBytes = bytes;
      updates++;
      if (!pending && calls < 7 && now() >= nextAt)
        pending = flush().finally(() => {
          pending = undefined;
        });
    },
    async finish() {
      closed = true;
      await pending;
      cancel.throwIfAborted();
      await flush();
      cancel.throwIfAborted();
      return failure ?? (calls ? ("delivered" as const) : ("unavailable" as const));
    },
    close() {
      closed = true;
      lifetime.abort();
    },
  };
}
