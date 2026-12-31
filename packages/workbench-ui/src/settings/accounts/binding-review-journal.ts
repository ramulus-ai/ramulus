import type { AccountReviewReference, CacheScope, ClientCacheStorage } from "@ramulus/client";
import { AccountChange, ExecutorBindingScope } from "@ramulus/core";

export type BindingEdit = Extract<AccountChange, { action: "bind" | "unbind" }>;
export interface ReceiptRequest {
  commandId: string;
  executor: string;
  scope: ExecutorBindingScope;
  request: BindingEdit;
}

type StoredReference = AccountReviewReference & { commandId: string; request?: never };
export type PoolReference = Extract<StoredReference, { poolId: string }>;
export type BindingRecord = ReceiptRequest | Extract<StoredReference, { action: "bind" }>;
export type JournalRecord = BindingRecord | PoolReference;

function recordKey(record: JournalRecord) {
  return "poolId" in record ? JSON.stringify(["pool", record.poolId]) : keyFor(record.executor, record.scope);
}

export const keyFor = (executor: string, scope: ExecutorBindingScope) =>
  JSON.stringify([executor, ExecutorBindingScope.parse(scope)]);

// Persist only opaque references for the original receipt. Never cache launch values or native account identities.
function canCache({ request }: ReceiptRequest) {
  return (
    request.action === "unbind" ||
    (request.input.target.kind !== "native_account" &&
      request.input.customBinary === undefined &&
      request.input.envOverrides === undefined)
  );
}

function cachedRequest(row: unknown, partition: CacheScope): JournalRecord | undefined {
  const value = row as JournalRecord;
  if (
    !value ||
    typeof value.commandId !== "string" ||
    !/^[\w-]{1,128}$/.test(value.commandId) ||
    typeof value.executor !== "string" ||
    !value.executor
  )
    return;
  if ("digest" in value) {
    if (
      typeof value.digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(value.digest) ||
      typeof value.version !== "string" ||
      value.version.length !== 64 ||
      !partition.dataEpoch ||
      value.hostId !== partition.hostId ||
      value.dataEpoch !== partition.dataEpoch
    )
      return;
    const { commandId, hostId, dataEpoch, executor, digest, version, action } = value;
    const base = { commandId, hostId, dataEpoch, executor, digest, version };
    if (action === "bind") {
      const parsed = ExecutorBindingScope.safeParse(value.scope);
      if (parsed.success) return { ...base, action, scope: parsed.data };
    } else if (
      (action === "updatePool" || action === "removePool") &&
      typeof value.poolId === "string" &&
      value.poolId
    ) {
      return { ...base, action, poolId: value.poolId };
    }
    return;
  }
  const scope = ExecutorBindingScope.safeParse(value.scope);
  const change = AccountChange.safeParse(value.request);
  if (!scope.success || !change.success) return;
  const edit = change.data;
  if ((edit.action !== "bind" && edit.action !== "unbind") || !edit.version || !canCache(value)) return;
  if (edit.action === "bind") {
    if (
      edit.input.executor !== value.executor ||
      keyFor(value.executor, edit.input.scope) !== keyFor(value.executor, scope.data) ||
      value.request.action !== "bind" ||
      Object.keys(value.request.input.scope).length !== Object.keys(edit.input.scope).length ||
      Object.keys(value.request.input.target).length !== Object.keys(edit.input.target).length
    )
      return;
  }
  // Parsing reorders input fields. The SDK verifies the digest of the original serialized request.
  return { commandId: value.commandId, executor: value.executor, scope: scope.data, request: value.request };
}

type Update = (records: JournalRecord[]) => JournalRecord[] | undefined;
const writes = new WeakMap<ClientCacheStorage, Promise<void>>();

export function bindingJournal(cache: ClientCacheStorage, scope: CacheScope, authority: string) {
  const key = `binding-reviews:v1:${authority}`;
  function decode(rows: readonly unknown[]) {
    return rows.flatMap((row) => cachedRequest(row, scope) ?? []);
  }

  async function transact(update?: Update) {
    if (cache.updateBindingReviews) {
      const rows = await cache.updateBindingReviews(scope, authority, update && ((data) => update(decode(data))));
      return decode(rows);
    }
    // Memory-only and older adapters can serialize changes within this cache instance only.
    const task = (writes.get(cache) ?? Promise.resolve()).then(async () => {
      const rows = await cache.getKnowledge?.<unknown[]>(scope, key);
      if (rows != null && !Array.isArray(rows)) throw new Error("Invalid binding review storage");
      const current = decode(rows ?? []);
      const next = update?.(current);
      if (next) {
        if (!cache.putKnowledge || !cache.getKnowledge) throw new Error("Binding review storage unavailable");
        await cache.putKnowledge(scope, key, next);
      }
      return next ?? current;
    });
    writes.set(
      cache,
      task.then(
        () => {},
        () => {},
      ),
    );
    return task;
  }

  return {
    scope,
    load: () => transact(),
    async reserve(record: JournalRecord, assertCurrent: () => void) {
      const safe = cachedRequest(record, scope);
      if (!safe) throw new Error("Invalid binding review request");
      const key = recordKey(safe);
      let conflict: JournalRecord | undefined;
      await transact((records) => {
        assertCurrent();
        conflict = records.find((item) => recordKey(item) === key);
        if (conflict) return;
        if (records.some((item) => item.commandId === safe.commandId)) throw new Error("Duplicate binding review");
        return [...records, safe];
      });
      return conflict;
    },
    async remove(record: JournalRecord) {
      await transact((records) => {
        const next = records.filter(
          (item) =>
            item.commandId !== record.commandId ||
            recordKey(item) !== recordKey(record) ||
            ("digest" in item
              ? !("digest" in record) || record.digest !== item.digest
              : JSON.stringify(item.request) !== JSON.stringify(record.request)),
        );
        return next.length === records.length ? undefined : next;
      });
    },
  };
}
