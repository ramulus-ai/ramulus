import {
  accountReviewDigest,
  type CacheScope,
  type ClientCacheStorage,
  CommandOutcomeUnknownError,
  cacheScopeKey,
  type ExecutorBindingsClient,
  HostRequestError,
  newAccountCommandId,
  readBindingConflict,
} from "@ramulus/client";
import type {
  AccountChange,
  AccountImpact,
  ExecutorBinding,
  ExecutorBindingScope,
  ExecutorBindingTarget,
} from "@ramulus/core";
import {
  type BindingEdit,
  type BindingRecord,
  bindingJournal,
  type JournalRecord,
  keyFor,
  type PoolReference,
  type ReceiptRequest,
} from "./binding-review-journal.ts";

export type ReviewedBinding = {
  /** Only the binding acknowledged by this operation can authorize a follow-up sign-in. */
  bindingRevision?: number;
  undo: (() => Promise<ReviewedBinding | undefined>) | null;
};

export class PendingBindingReview extends CommandOutcomeUnknownError {
  private checking: Promise<ReviewedBinding> | undefined;
  private readonly lookup: () => Promise<ReviewedBinding>;
  readonly record: BindingRecord;

  constructor(record: BindingRecord, lookup: () => Promise<ReviewedBinding>) {
    super(record.commandId, undefined);
    this.record = record;
    this.lookup = lookup;
  }

  /** A retry only reads the same receipt. A failed lookup leaves the original request intact. */
  recover() {
    this.checking ??= this.lookup().catch(() => {
      this.checking = undefined;
      throw this;
    });
    return this.checking;
  }
}

export class PendingPoolReview extends CommandOutcomeUnknownError {
  private checking: Promise<void> | undefined;
  readonly poolId: string;
  readonly poolName: string;
  readonly action: PoolReference["action"];
  private readonly lookup: () => Promise<void>;

  constructor(
    commandId: string,
    poolId: string,
    poolName: string,
    action: PoolReference["action"],
    lookup: () => Promise<void>,
  ) {
    super(commandId, undefined);
    this.poolId = poolId;
    this.poolName = poolName;
    this.action = action;
    this.lookup = lookup;
  }

  recover() {
    this.checking ??= this.lookup().catch(() => {
      this.checking = undefined;
      throw this;
    });
    return this.checking;
  }
}

const reviews = new WeakMap<ExecutorBindingsClient, Map<string, ReturnType<typeof createReviews>>>();

function confirmed(
  { request, executor }: ReceiptRequest,
  receipt: AccountImpact | undefined,
): receipt is AccountImpact {
  return (
    receipt?.reviewProtocol === 1 &&
    receipt.version === request.version &&
    receipt.action === request.action &&
    receipt.executor === executor &&
    (receipt.status === "applied" || receipt.status === "unchanged")
  );
}

// Only a rejection of the apply itself is conclusive. A receipt lookup can fail even after a successful write.
export function reviewRejected(error: unknown) {
  return (
    error instanceof HostRequestError &&
    error.code !== "outcome_unknown" &&
    [400, 401, 403, 404, 409, 413, 422, 429].includes(error.status)
  );
}

export async function withStorage<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof PendingBindingReview || error instanceof HostRequestError) throw error;
    throw new HostRequestError(503, "account_review_storage", "Binding review storage unavailable");
  }
}

function createReviews(client: ExecutorBindingsClient, authority: string) {
  const listeners = new Set<() => void>();
  let busy = new Set<string>();
  let generation = 0;
  let pending: readonly PendingBindingReview[] = [];
  let pools: readonly PendingPoolReview[] = [];
  let loading: Promise<void> | undefined;
  let partition: string | undefined;
  let journal: ReturnType<typeof bindingJournal> | undefined;
  let unavailable = false;
  let unsubscribe: (() => void) | undefined;
  const cleanup = new Map<string, JournalRecord>();
  const publish = () => {
    for (const listener of listeners) listener();
  };
  const find = (key: string) => pending.find(({ record }) => keyFor(record.executor, record.scope) === key);

  function reset() {
    unsubscribe?.();
    unsubscribe = undefined;
    generation++;
    pending = [];
    pools = [];
    busy = new Set();
    loading = undefined;
    partition = undefined;
    journal = undefined;
    unavailable = false;
    cleanup.clear();
    publish();
  }

  async function finish(record: JournalRecord) {
    if (!journal) return;
    const session = generation;
    try {
      await journal.remove(record);
      if (generation === session) cleanup.delete(record.commandId);
    } catch {
      // Preserve the known outcome. Retry local cleanup before the next edit, never the Host command.
      if (generation === session) cleanup.set(record.commandId, record);
    }
  }

  async function checkReference(record: Exclude<JournalRecord, ReceiptRequest>) {
    if (!client.confirmReview) throw new CommandOutcomeUnknownError(record.commandId, null);
    await client.confirmReview(record.commandId, record);
  }

  function rememberPool(
    record: Pick<PoolReference, "commandId" | "poolId" | "action">,
    name: string,
    assertCurrent: () => void,
    lookup: () => Promise<void>,
    stored: PoolReference,
  ) {
    const previous = pools.find((item) => item.commandId === record.commandId);
    if (previous) return previous;
    const session = generation;
    const entry: PendingPoolReview = new PendingPoolReview(
      record.commandId,
      record.poolId,
      name,
      record.action,
      async () => {
        if (generation !== session) throw entry;
        assertCurrent();
        await lookup();
        assertCurrent();
        if (generation !== session) throw entry;
        await finish(stored);
        if (generation !== session) throw entry;
        pools = pools.filter((item) => item !== entry);
        publish();
        assertCurrent();
      },
    );
    pools = [...pools, entry];
    publish();
    return entry;
  }

  function remember(
    record: BindingRecord,
    assertCurrent: () => void,
    result: (receipt: AccountImpact) => ReviewedBinding,
  ): PendingBindingReview {
    const session = generation;
    const entry: PendingBindingReview = new PendingBindingReview(record, async () => {
      if (session !== generation) throw entry;
      assertCurrent();
      let receipt: AccountImpact | undefined;
      if (record.request) {
        const checked = await client.recoverReview?.(record.commandId, record.request);
        if (!confirmed(record, checked)) throw entry;
        receipt = checked;
      } else {
        await checkReference(record);
      }
      assertCurrent();
      if (session !== generation) throw entry;
      await finish(record);
      if (session !== generation) throw entry;
      pending = pending.filter((item) => item !== entry);
      publish();
      assertCurrent();
      return receipt ? result(receipt) : { undo: null };
    });
    pending = [...pending, entry];
    return entry;
  }

  return {
    get busy() {
      return busy;
    },
    find,
    get generation() {
      return generation;
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot: () => pending,
    poolSnapshot: () => pools,
    rememberPool,
    async reservePool(
      edit: Extract<AccountChange, { action: "updatePool" | "removePool" }>,
      executor: string,
      assertCurrent: () => void,
    ) {
      const storage = journal;
      if (!storage) throw new Error("Pool review storage unavailable");
      if (!client.confirmReview || !edit.version)
        throw new HostRequestError(409, "account_review_unsupported", "Pool receipt verification unavailable");
      const record: PoolReference = {
        commandId: newAccountCommandId(),
        executor,
        poolId: edit.id,
        action: edit.action,
        version: edit.version,
        hostId: storage.scope.hostId,
        dataEpoch: storage.scope.dataEpoch,
        digest: await accountReviewDigest(edit),
      };
      assertCurrent();
      const conflict = await storage.reserve(record, assertCurrent);
      if (conflict) {
        assertCurrent();
        if ("poolId" in conflict)
          rememberPool(conflict, conflict.poolId, assertCurrent, () => checkReference(conflict), conflict);
        throw new HostRequestError(409, "command_conflict", "Check the original account pool change");
      }
      return record;
    },
    restore(cache: ClientCacheStorage, scope: CacheScope, assertCurrent: () => void) {
      const next = cacheScopeKey(scope);
      if (partition !== undefined && partition !== next) {
        // The caller captured the previous generation. Require a fresh owner for the next partition.
        reset();
        unavailable = true;
        return Promise.resolve();
      }
      if (loading) return loading;
      partition = next;
      const session = generation;
      unsubscribe ??= cache.onScopePurged((purged) => {
        if (purged === "*" || purged === next) reset();
      });
      journal = bindingJournal(cache, { ...scope }, authority);
      loading = journal.load().then(
        (stored) => {
          if (session !== generation) return;
          unavailable = false;
          for (const record of stored) {
            if ("poolId" in record) {
              rememberPool(record, record.poolId, assertCurrent, () => checkReference(record), record);
              continue;
            }
            if (find(keyFor(record.executor, record.scope))) continue;
            // Reopening never applies a cached request or reconstructs undo from storage.
            remember(record, assertCurrent, () => ({ undo: null }));
          }
          if (pending.length) publish();
        },
        () => {
          // The account center restores in the background. A later explicit restore can try again.
          if (session !== generation) return;
          unavailable = true;
          loading = undefined;
        },
      );
      return loading;
    },
    async ready() {
      const session = generation;
      await loading;
      if (session !== generation) return;
      if (unavailable || !journal) throw new Error("Binding review storage unavailable");
      for (const record of cleanup.values()) {
        await journal.remove(record);
        if (session !== generation) return;
        cleanup.delete(record.commandId);
      }
    },
    async reserve(edit: Omit<ReceiptRequest, "commandId">, assertCurrent: () => void) {
      const storage = journal;
      if (!storage) throw new Error("Binding review storage unavailable");
      const record = { commandId: newAccountCommandId(), ...edit };
      let stored: BindingRecord = record;
      if (edit.request.action === "bind" && edit.request.input.target.kind === "native_account") {
        if (!client.confirmReview || !edit.request.version)
          throw new HostRequestError(409, "account_review_unsupported", "Native receipt verification unavailable");
        stored = {
          commandId: record.commandId,
          executor: edit.executor,
          scope: edit.scope,
          action: "bind",
          version: edit.request.version,
          hostId: storage.scope.hostId,
          dataEpoch: storage.scope.dataEpoch,
          digest: await accountReviewDigest(edit.request),
        };
      } else if (!client.recoverReview) {
        throw new HostRequestError(409, "account_review_unsupported", "Binding receipt verification unavailable");
      }
      assertCurrent();
      const conflict = await storage.reserve(stored, assertCurrent);
      if (conflict) {
        assertCurrent();
        if ("poolId" in conflict) throw new Error("Unexpected account pool receipt");
        const entry = remember(conflict, assertCurrent, () => ({ undo: null }));
        publish();
        throw entry;
      }
      return stored;
    },
    finish,
    uncertain(record: BindingRecord, assertCurrent: () => void, result: (receipt: AccountImpact) => ReviewedBinding) {
      const entry = remember(record, assertCurrent, result);
      publish();
      return entry;
    },
  };
}

export function bindingReviews(client: ExecutorBindingsClient, authority: string) {
  const byAuthority = reviews.get(client) ?? new Map<string, ReturnType<typeof createReviews>>();
  reviews.set(client, byAuthority);
  const current = byAuthority.get(authority) ?? createReviews(client, authority);
  byAuthority.set(authority, current);
  return current;
}

/** Only edit authentication. Leave launch settings on the Host, including during undo. */
export async function reviewBindingChange(
  client: ExecutorBindingsClient,
  executor: string,
  scope: ExecutorBindingScope,
  before: ExecutorBinding | undefined,
  target: ExecutorBindingTarget | null,
  confirm: (preview: AccountImpact) => Promise<boolean>,
  assertAuthority: () => void = () => {},
  authority = "",
): Promise<ReviewedBinding | undefined> {
  const selected = structuredClone(scope);
  const key = keyFor(executor, selected);
  const active = bindingReviews(client, authority);
  const session = active.generation;
  const assertSession = () => {
    if (session !== active.generation)
      throw new HostRequestError(409, "account_authority_changed", "Host authorization changed");
  };
  const assertCurrent = () => {
    assertSession();
    assertAuthority();
  };
  const bind = (target: ExecutorBindingTarget, expectedRevision: number | null): BindingEdit => ({
    action: "bind",
    input: {
      executor,
      scope: selected,
      target,
      expectedRevision,
      ...(target.kind === "native_default" ? { inheritAuth: false } : {}),
    },
  });
  const change: BindingEdit | null = target
    ? bind(target, before?.updatedAt ?? null)
    : before
      ? { action: "unbind", id: before.id, expectedRevision: before.updatedAt }
      : null;
  if (!change) return;

  function result(committed: AccountImpact, undo: boolean): ReviewedBinding {
    const after = committed.binding;
    if (undo || committed.status !== "applied" || (after && after.updatedAt === undefined)) return { undo: null };
    const inverse: BindingEdit | null =
      before && !before.inheritAuth
        ? bind(before.target, after?.updatedAt ?? null)
        : after && { action: "unbind", id: after.id, expectedRevision: after.updatedAt };
    let reverting: Promise<ReviewedBinding | undefined> | undefined;
    return {
      ...(after?.updatedAt !== undefined && { bindingRevision: after.updatedAt }),
      undo: inverse ? () => (reverting ??= apply(inverse, true)) : null,
    };
  }

  async function apply(edit: BindingEdit, undo: boolean): Promise<ReviewedBinding | undefined> {
    assertCurrent();
    await withStorage(active.ready);
    assertCurrent();
    const pending = active.find(key);
    if (pending) throw pending;
    const busy = active.busy;
    if (busy.has(key)) return;
    busy.add(key);
    try {
      const proposal = structuredClone(edit);
      const preview = await client.review?.(proposal);
      if (!client.review || preview?.reviewProtocol !== 1 || !preview.version)
        throw new HostRequestError(409, "account_review_unsupported", "Upgrade the Host to change account settings");
      assertCurrent();
      if (preview.status === "unchanged") return { undo: null };
      if (!undo && !(await confirm(preview))) return;
      assertCurrent();
      const request = { ...proposal, version: preview.version };
      const operation = { request, executor, scope: selected };
      const record = await withStorage(() => active.reserve(operation, assertCurrent));
      let dispatched = false;
      let committed: AccountImpact;
      try {
        assertCurrent();
        dispatched = true;
        committed = await client.review(request, undefined, record.commandId);
        if (!confirmed({ ...operation, commandId: record.commandId }, committed))
          throw new CommandOutcomeUnknownError(record.commandId, null);
      } catch (error) {
        assertSession();
        if (!dispatched || reviewRejected(error)) {
          await active.finish(record);
          throw error;
        }
        throw active.uncertain(record, assertCurrent, (receipt) => result(receipt, undo));
      }
      assertSession();
      await active.finish(record);
      assertCurrent();
      return result(committed, undo);
    } catch (error) {
      // Recheck after asynchronous preview or journal cleanup, including inline wizard errors.
      if (readBindingConflict(error)) assertCurrent();
      throw error;
    } finally {
      busy.delete(key);
    }
  }
  return apply(change, false);
}
