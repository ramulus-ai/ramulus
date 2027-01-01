import {
  CommandOutcomeUnknownError,
  cacheScopeKey,
  type HostClient,
  HostRequestError,
  newAccountCommandId,
  type PoolCreateReference,
} from "@ramulus/client";
import { type AccountPoolCreateInput, type ExecutorInfo, unscopeIdentifier } from "@ramulus/core";
import type { ShellApi } from "../../shell/api.ts";
import { accountOwner, reviewStorage } from "../../workbench/model/account-owner.ts";
import { reviewRejected, withStorage } from "./binding-review.ts";

const listeners = new Set<() => void>();
function publish() {
  for (const refresh of listeners) refresh();
}

export class PendingPoolCreation extends CommandOutcomeUnknownError {
  readonly executor: string;
  readonly recover: () => Promise<void>;

  readonly retry: ((active: () => boolean) => Promise<void>) | undefined;

  constructor(
    ref: PoolCreateReference,
    recover: () => Promise<void>,
    retry?: (active: () => boolean) => Promise<void>,
  ) {
    super(ref.commandId, null);
    this.executor = ref.executor;
    this.recover = recover;
    this.retry = retry;
  }
}

// A lookup failure alone does not establish that a write was never delivered.
// Only offer a user-initiated, same-ID request after an explicit missing receipt.
export function missingCreationReceipt(error: unknown, id: string) {
  return (
    error instanceof CommandOutcomeUnknownError &&
    error.commandId === id &&
    error.cause instanceof HostRequestError &&
    error.cause.status === 404 &&
    error.cause.code === "receipt_not_found"
  );
}

export function supportsCreationReceipt(info?: ExecutorInfo) {
  const capabilities = info?.accountLifecycle;
  return capabilities && "poolCreateReceipt" in capabilities && capabilities.poolCreateReceipt === true;
}

function changed(): never {
  throw new HostRequestError(409, "account_authority_changed", "Pool creation authorization changed");
}

function unavailable(): never {
  throw new HostRequestError(503, "account_review_storage", "Pool creation review storage unavailable");
}

// A creation has no pool ID yet. Keep its digest in a separate partition of the
// same durable review store so an edit or deletion cannot consume this receipt.
export function poolCreateReviews(api: ShellApi, client: HostClient) {
  const { host } = api;
  const pools = client.pools;
  const owner = accountOwner(host, client);
  const storage = owner && reviewStorage(host, owner);
  const key = `pool-creations:v1:${owner?.authority}`;
  const grantId = client.observedIdentity?.().grantId ?? null;
  const partition = storage && cacheScopeKey(storage.scope);

  function current() {
    if (!owner || api.host !== host || client.pools !== pools || !storage) return false;
    const next = accountOwner(host, client);
    const local = next && reviewStorage(host, next);
    const identity = client.observedIdentity?.();
    return Boolean(
      next?.authority === owner.authority &&
        local &&
        local.cache === storage.cache &&
        cacheScopeKey(local.scope) === partition &&
        (!identity?.hostId || identity.hostId === storage.scope.hostId) &&
        (!identity?.dataEpoch || identity.dataEpoch === storage.scope.dataEpoch) &&
        (identity?.grantId ?? null) === grantId &&
        (!grantId || grantId === storage.scope.grantId),
    );
  }

  function validate(row: unknown): PoolCreateReference {
    const ref = row as PoolCreateReference;
    if (
      !storage ||
      !ref ||
      ref.hostId !== storage.scope.hostId ||
      ref.dataEpoch !== storage.scope.dataEpoch ||
      (ref.grantId ?? null) !== grantId ||
      typeof ref.executor !== "string" ||
      !ref.executor ||
      typeof ref.commandId !== "string" ||
      !/^account-c-(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(ref.commandId) ||
      typeof ref.digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(ref.digest)
    )
      unavailable();
    const { hostId, dataEpoch, commandId, executor, digest } = ref;
    return { hostId, dataEpoch, grantId, commandId, executor, digest };
  }

  async function records(edit?: (rows: PoolCreateReference[]) => PoolCreateReference[] | undefined) {
    const rows = await withStorage(() => {
      if (!storage?.cache.updateBindingReviews) unavailable();
      if (!current()) changed();
      return storage.cache.updateBindingReviews(
        storage.scope,
        key,
        edit &&
          ((data) => {
            if (!current()) changed();
            return edit(data.map(validate));
          }),
      );
    });
    if (!current()) changed();
    return rows.map(validate);
  }

  const matches = (ref: PoolCreateReference) => (row: PoolCreateReference) =>
    ref.commandId === row.commandId && ref.executor === row.executor && ref.digest === row.digest;
  const remove = (ref: PoolCreateReference) =>
    records((rows) => {
      const index = rows.findIndex(matches(ref));
      if (index < 0) changed();
      return rows.toSpliced(index, 1);
    });

  function pending(ref: PoolCreateReference, input?: AccountPoolCreateInput) {
    let checkedMissing = false;
    const verify = async () => {
      if (!pools?.confirmCreate || !(await records()).some(matches(ref)) || !current()) changed();
      return pools;
    };
    const finish = async () => {
      await remove(ref);
      publish();
    };
    const recover = async () => {
      checkedMissing = false;
      const client = await verify();
      try {
        const result = await client.confirmCreate?.(ref);
        if (!current() || !result?.poolId || !result.revision) changed();
        await finish();
      } catch (error) {
        if (!current()) changed();
        checkedMissing = missingCreationReceipt(error, ref.commandId);
        throw error;
      }
    };
    // Only the wizard can supply a payload. A restored notice has just the
    // reference and can never turn a read into a write or resume a binding.
    const retry =
      input &&
      (async (active: () => boolean) => {
        if (!checkedMissing || !active()) changed();
        checkedMissing = false;
        const client = await verify();
        let validated = false;
        const pool = await client.create(input, ref.commandId, {
          isCurrent: () => current() && active(),
          register: async (candidate) => {
            if (!matches(ref)(validate(candidate)) || !active()) changed();
            await verify();
            if (!active()) changed();
            validated = true;
          },
        });
        if (!validated || !current() || pool.executor !== ref.executor || !pool.configRevision) changed();
        await finish();
      });
    return new PendingPoolCreation(ref, recover, retry);
  }

  async function create(input: AccountPoolCreateInput, info: ExecutorInfo | undefined, active: () => boolean) {
    if (!pools || !active() || api.host !== host || client.pools !== pools) changed();
    const live = accountOwner(host, client);
    if (live?.authority !== owner?.authority) changed();
    const latest = live?.state.executors.find((item) => unscopeIdentifier(item.id) === input.executor);
    if (!supportsCreationReceipt(info) || !supportsCreationReceipt(latest) || !pools.confirmCreate)
      throw new HostRequestError(409, "account_review_unsupported", "Pool creation verification unavailable");
    if (!storage?.cache.updateBindingReviews) unavailable();
    if (!current()) changed();
    const commandId = newAccountCommandId();
    let purged = false;
    const unsubscribe = storage.cache.onScopePurged?.((scope) => {
      if (scope === "*" || scope === partition) purged = true;
    });
    let registered: PoolCreateReference | undefined;
    try {
      const pool = await pools.create(input, commandId, {
        isCurrent: () => !purged && active() && current(),
        register: async (reference) => {
          const ref = validate(reference);
          if (purged || ref.commandId !== commandId || ref.executor !== input.executor || !active()) changed();
          // Reserve the exact request across tabs. A second wizard must check the first ID.
          let conflict: PoolCreateReference | undefined;
          await records((rows) => {
            if (purged || !active()) changed();
            conflict = rows.find((row) => row.digest === ref.digest || row.commandId === commandId);
            if (!conflict) return [...rows, ref];
          });
          if (conflict) throw pending(conflict, input);
          registered = ref;
        },
      });
      if (purged || !registered || !current() || pool.executor !== input.executor) changed();
      await remove(registered);
      return pool;
    } catch (error) {
      if (registered) {
        if (purged || !current()) changed();
        if (!(error instanceof HostRequestError) || !reviewRejected(error) || error.code === "command_conflict")
          throw pending(registered, input);
        await remove(registered);
      }
      throw error;
    } finally {
      unsubscribe?.();
      publish();
    }
  }

  return {
    current,
    create,
    async list() {
      if (!storage?.cache.updateBindingReviews || !current()) return [];
      return (await records()).map((ref) => pending(ref));
    },
    subscribe(refresh: () => void) {
      listeners.add(refresh);
      window.addEventListener("focus", refresh);
      const unsubscribe = storage?.cache.onScopePurged?.((scope) => {
        if (scope === "*" || scope === partition) refresh();
      });
      return () => {
        listeners.delete(refresh);
        window.removeEventListener("focus", refresh);
        unsubscribe?.();
      };
    },
  };
}
