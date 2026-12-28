import { CachedFetcher } from "../util/cached-fetcher.ts";

// One initialization per session, including initial navigation and rollback.
// CachedFetcher detaches each caller independently and aborts on the last
// departure. A retry must also wait for that attempt's ID-based cleanup.
export class SessionOpenings<T> {
  private readonly requests = new CachedFetcher<string, T>({ ttlMs: 0 });
  private readonly pending = new Map<string, { controller: AbortController; done: Promise<T> }>();

  has(id: string) {
    return this.pending.has(id);
  }

  run(id: string, signal: AbortSignal | undefined, open: (stop: AbortSignal, afterRollback: boolean) => Promise<T>) {
    return this.requests.get(
      id,
      async (shared) => {
        const previous = this.pending.get(id);
        const controller = new AbortController();
        const stop = AbortSignal.any([shared, controller.signal]);
        const start = () => {
          stop.throwIfAborted();
          return open(stop, !!previous);
        };
        const done = previous ? previous.done.then(start, start) : start();
        this.pending.set(id, { controller, done });
        try {
          return await done;
        } finally {
          if (this.pending.get(id)?.done === done) this.pending.delete(id);
        }
      },
      signal,
    );
  }

  cancel(id: string) {
    this.requests.invalidate(id);
    const current = this.pending.get(id);
    current?.controller.abort();
    return current?.done.catch(() => {});
  }

  cancelAll() {
    return Promise.all([...this.pending.keys()].map((id) => this.cancel(id)));
  }
}
