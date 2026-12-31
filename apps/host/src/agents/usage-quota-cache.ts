import type { RateLimitWindowView, UsageExecutorQuota } from "@ramulus/core";

type ReadError = NonNullable<UsageExecutorQuota["readError"]>;
type Snapshot<T> = { value: T | null; readError?: ReadError; expiresAt: number };
type Entry<T> = {
  snapshot?: Snapshot<T>;
  pending?: { refresh: boolean; task: Promise<void> };
};

/** One service per Host. A key includes the login generation or the gateway credential revision. */
export class UsageQuotaCache<T> {
  readonly #entries = new Map<string, Entry<T>>();

  retain(keys: Set<string>) {
    for (const key of this.#entries.keys()) if (!keys.has(key)) this.#entries.delete(key);
  }

  discard(key: string) {
    this.#entries.delete(key);
  }

  invalidate(onlyKey?: string) {
    for (const [key, entry] of this.#entries) {
      if (onlyKey && onlyKey !== key) continue;
      delete entry.pending;
      if (entry.snapshot) entry.snapshot = { ...entry.snapshot, expiresAt: 0 };
    }
  }

  get(key: string) {
    return this.#entries.get(key)?.snapshot;
  }

  read(
    key: string,
    refresh: boolean,
    now: () => number,
    load: () => Promise<{ value: T; expiresAt: number } | { readError: ReadError }>,
    options?: {
      accept?: (() => Promise<boolean>) | undefined;
      /** Runs synchronously only for the winning load, including failures. Cache hits never publish. */
      commit?: (snapshot: Snapshot<T>) => boolean;
    },
  ): Promise<void> {
    const entry: Entry<T> = this.#entries.get(key) ?? {};
    if (entry.pending && (!refresh || entry.pending.refresh)) return entry.pending.task;
    if (!refresh && entry.snapshot && entry.snapshot.expiresAt > now()) return Promise.resolve();
    this.#entries.set(key, entry);
    const task = load()
      .catch(() => ({ readError: "unavailable" as const }))
      .then(async (result) => {
        // A newer explicit read or an invalidation wins even when the old request finishes last.
        const accepted = !options?.accept || (await options.accept().catch(() => false));
        if (entry.pending?.task !== task || this.#entries.get(key) !== entry) return;
        delete entry.pending;
        if (!accepted) return;
        const snapshot: Snapshot<T> =
          "readError" in result
            ? {
                readError: result.readError,
                value:
                  result.readError === "identity_changed" || result.readError === "access_denied"
                    ? null
                    : (entry.snapshot?.value ?? null),
                expiresAt: now() + 30_000,
              }
            : result;
        if (!options?.commit || options.commit(snapshot)) entry.snapshot = snapshot;
      });
    entry.pending = { refresh, task };
    return task;
  }
}

export function quotaExpiry(now: number, windows: readonly { resetsAt: number | null }[]) {
  return windows.reduce(
    (until, { resetsAt }) => (resetsAt != null && resetsAt > now ? Math.min(until, resetsAt) : until),
    now + 60_000,
  );
}

/** A stale lane cannot invalidate a different model's current window. */
export function allQuotaWindowsExpired(now: number, windows: readonly RateLimitWindowView[]) {
  const measured = windows.filter((w) => !w.textOnly && !w.aside && !w.credits && !w.unlimited);
  return (
    measured.length > 0 && measured.every((w) => w.notReadSince != null || (w.resetsAt != null && w.resetsAt <= now))
  );
}
