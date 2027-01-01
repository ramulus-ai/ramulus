import { type AgentProfile, type HostEvent, quotaHeadroom, type UsageExecutorQuota } from "@ramulus/core";
import { z } from "zod";

// A read-only hint for the last account page. Never reconstruct login, routing or eligibility from it.
// Only short, human-readable profile aliases qualify. Native names, emails and gateway labels stay out.
const Alias = z
  .string()
  .min(1)
  .max(48)
  .regex(/^[\p{L}\p{M}][\p{L}\p{M}\p{N} -]*$/u);
export const AccountReadings = z.object({
  audience: z
    .string()
    .max(256)
    .regex(/^[a-z0-9_:,.-]+$/),
  rows: z
    .array(
      z.object({
        executor: z
          .string()
          .min(1)
          .max(128)
          .regex(/^[A-Za-z0-9._-]+$/),
        alias: Alias.nullable(),
        remaining: z.number().min(0).max(100).nullable(),
        observedAt: z.number().int().positive().max(8640000000000000),
      }),
    )
    .max(256),
});
export type AccountReadings = z.infer<typeof AccountReadings>;

export function summarizeAccountReadings(
  audience: string,
  quotas: readonly UsageExecutorQuota[],
  profiles: readonly AgentProfile[],
): AccountReadings | undefined {
  const known = new Map(profiles.map((profile) => [profile.id, profile]));
  const rows: AccountReadings["rows"] = [];
  for (const quota of quotas) {
    if (rows.length >= 256) break;
    if (
      !quota.updatedAt ||
      quota.source === "native_log" ||
      quota.readError === "access_denied" ||
      quota.readError === "identity_changed"
    )
      continue;
    const profile = quota.profileId ? known.get(quota.profileId) : undefined;
    if (
      quota.profileId &&
      (!profile ||
        profile.loginUnconfirmed ||
        (quota.configRevision && quota.configRevision !== profile.configRevision) ||
        (quota.profileAccountId && quota.profileAccountId !== profile.lastAccountSummary?.id))
    )
      continue;
    const alias = Alias.safeParse(profile?.name);
    const reading = AccountReadings.shape.rows.element.safeParse({
      executor: quota.executor,
      alias: alias.success ? alias.data : null,
      observedAt: quota.updatedAt,
      remaining: quotaHeadroom(quota, quota.updatedAt).remaining,
    });
    if (reading.success) rows.push(reading.data);
  }
  if (rows.length && AccountReadings.shape.audience.safeParse(audience).success) return { audience, rows };
  return undefined;
}

// The same client can serve several stores, including followers of a shared SSE stream.
// Only the first delivery of a scope change retires reads. Later stores can join the new ones.
const quotaScopes = new WeakMap<object, { seq: number; detach: () => void }>();

export function registerQuotaScope(client: object, detach: () => void) {
  quotaScopes.set(client, { seq: -1, detach });
}

export function invalidateQuotaScope(client: object, seq: number) {
  const scope = quotaScopes.get(client);
  if (!scope || seq <= scope.seq) return;
  scope.seq = seq;
  scope.detach();
}

export function applyQuotaEvent(client: object, event: HostEvent) {
  switch (event.type) {
    case "executors.updated":
    case "profiles.updated":
      // The read itself can produce this event. The resource cache checks its response cursor.
      if (event.quotaObservation) return { hard: true, observedSeq: event.seq };
      break;
    case "pools.updated":
    case "bindings.updated":
    case "vault.updated":
      break;
    default:
      return;
  }
  invalidateQuotaScope(client, event.seq);
  return { hard: true };
}

// A shared transport here has no TTL. The store owns freshness and resource invalidation.
// Different lifetimes (settings, a conversation, a preload) can still observe the same response.
export function createUsageReads<T>() {
  type Read = {
    authority: string | null | undefined;
    controller: AbortController;
    result: Promise<T>;
    observers: Map<AbortSignal | undefined, Promise<T>>;
  };
  const pending = new Map<string, Read>();

  function release(path: string, read: Read) {
    if (pending.get(path) === read) pending.delete(path);
  }

  function observe(path: string, read: Read, signal?: AbortSignal) {
    const prior = read.observers.get(signal);
    if (prior) return prior;
    if (!signal) {
      read.observers.set(undefined, read.result);
      return read.result;
    }
    const observation = new Promise<T>((resolve, reject) => {
      const cancel = () => {
        read.observers.delete(signal);
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        if (!read.observers.size) {
          release(path, read);
          read.controller.abort();
        }
      };
      signal.addEventListener("abort", cancel, { once: true });
      read.result.then(
        (value) => {
          signal.removeEventListener("abort", cancel);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener("abort", cancel);
          reject(error);
        },
      );
    });
    read.observers.set(signal, observation);
    return observation;
  }

  return {
    // Older callers still receive their own result. New callers must start a fresh read.
    clear() {
      pending.clear();
    },
    get(
      path: string,
      authority: Read["authority"],
      signal: AbortSignal | undefined,
      load: (shared: AbortSignal) => Promise<T>,
    ) {
      if (signal?.aborted) return Promise.reject<T>(signal.reason ?? new DOMException("Aborted", "AbortError"));
      const current = pending.get(path);
      if (current && current.authority === authority) return observe(path, current, signal);
      const controller = new AbortController();
      // Start request construction synchronously so a later route or grant change cannot retarget it.
      let start!: () => void;
      const result = new Promise<T>((resolve, reject) => {
        start = () => {
          try {
            resolve(load(controller.signal));
          } catch (error) {
            reject(error);
          }
        };
      });
      const read: Read = { authority, controller, observers: new Map(), result };
      pending.set(path, read);
      const settled = () => release(path, read);
      void read.result.then(settled, settled);
      const observation = observe(path, read, signal);
      start();
      return observation;
    },
  };
}
