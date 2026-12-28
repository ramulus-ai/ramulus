import { parseConversationBatches, parseConversationResilient } from "@ramulus/core";

// Ordinary reads and incremental tails stay synchronous. On a large fallback
// page, return control after the response body and between expensive slices.
export const LARGE_PAGE_ITEMS = 4096;
export const PAGE_BATCH_SIZE = 1024;
const SLICE_MS = 4;

export async function runPageBatches<T>(work: Generator<void, T>, signal?: AbortSignal): Promise<T> {
  for (;;) {
    signal?.throwIfAborted();
    // A boosted yield continuation can run ahead of the next paint for
    // the entire response. Post a normal task so input and rendering run.
    if (globalThis.scheduler?.postTask) await globalThis.scheduler.postTask(() => undefined);
    else await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const deadline = performance.now() + SLICE_MS;
    do {
      signal?.throwIfAborted();
      const step = work.next();
      if (step.done) return step.value;
    } while (performance.now() < deadline);
  }
}

export function decodeConversationPage(raw: unknown, signal?: AbortSignal) {
  if (
    !raw ||
    typeof raw !== "object" ||
    !("items" in raw) ||
    !Array.isArray(raw.items) ||
    raw.items.length < LARGE_PAGE_ITEMS
  )
    return parseConversationResilient(raw);
  return runPageBatches(parseConversationBatches(raw, PAGE_BATCH_SIZE), signal);
}
