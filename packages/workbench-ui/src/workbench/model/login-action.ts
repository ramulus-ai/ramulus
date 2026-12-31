import {
  type AccountActionResult,
  cacheScopeKey,
  type HostClient,
  HostRequestError,
  type LoginActionOptions,
  type LoginActionReference,
  LoginNotAppliedError,
  loginLocationDigest,
  newAccountCommandId,
} from "@ramulus/client";
import type { T } from "../../i18n.tsx";
import type { ShellApi } from "../../shell/api.ts";
import { accountOwner, reviewStorage } from "./account-owner.ts";

type Action = "switch" | "logout" | "disconnect";
export interface PendingLoginAction extends LoginActionReference {
  action: Action;
  /** Missing in legacy entries. Keep those conservative until explicitly resolved. */
  location?: string;
}

const subscribers = new Set<() => void>();
const active = new Set<string>();

export function subscribeLoginActions(refresh: () => void) {
  subscribers.add(refresh);
  window.addEventListener("focus", refresh);
  return () => {
    subscribers.delete(refresh);
    window.removeEventListener("focus", refresh);
  };
}

class PendingLogin extends Error {
  readonly id: string;
  constructor(id: string) {
    super("Login action needs review");
    this.id = id;
  }
}

export function loginActionError(error: unknown, t: T) {
  if (error instanceof HostRequestError && error.code === "unsupported") return t("accountChoice.upgrade");
  if (error instanceof PendingLogin) return t("accounts.profileAction.checkOriginal", { id: error.id });
  if (error instanceof HostRequestError && error.code === "account_review_storage")
    return t("accountAction.storageUnavailable");
  return null;
}

function changed(): never {
  throw new HostRequestError(409, "account_changed", "Login authority changed");
}

function unavailable(): never {
  throw new HostRequestError(503, "account_review_storage", "Login recovery storage unavailable");
}

function settled(action: Action, result: AccountActionResult) {
  return (
    result.readback === "mismatch" ||
    (result.ok && result.readback === "observed" && Boolean(result.localOnly) === (action === "disconnect"))
  );
}

// A live tab holds the lock for the write, including the registration transaction.
// A closed tab releases it automatically. Checking a receipt never acquires a write lock.
async function exclusive<R>(id: string, work: () => Promise<R>) {
  if (active.has(id)) throw new PendingLogin(id);
  active.add(id);
  try {
    if (typeof navigator !== "undefined" && navigator.locks)
      return await navigator.locks.request(`ramulus-login:${id}`, { ifAvailable: true }, (lock) => {
        if (!lock) throw new PendingLogin(id);
        return work();
      });
    return await work();
  } finally {
    active.delete(id);
    for (const refresh of subscribers) refresh();
  }
}

/** Capture the reviewed authority before showing the confirmation. */
export function loginActions(api: ShellApi, client: HostClient) {
  const host = api.host;
  const auth = client.agentAuth;
  const owner = auth?.confirmLogin && accountOwner(host, client);
  const storage = owner && reviewStorage(host, owner);
  const key = `login-actions:v1:${owner?.authority}`;
  const grant = client.observedIdentity?.().grantId ?? null;
  function current() {
    if (api.host !== host || client.agentAuth !== auth) return false;
    const next = accountOwner(host, client);
    const local = next && reviewStorage(host, next);
    return Boolean(
      next &&
        next.authority === owner?.authority &&
        storage &&
        local &&
        local.cache === storage.cache &&
        cacheScopeKey(local.scope) === cacheScopeKey(storage.scope) &&
        (client.observedIdentity?.().grantId ?? null) === grant,
    );
  }
  function validate(record: unknown): PendingLoginAction {
    const item = record as PendingLoginAction;
    if (
      !item ||
      item.hostId !== storage?.scope.hostId ||
      item.dataEpoch !== storage?.scope.dataEpoch ||
      (item.grantId ?? null) !== grant ||
      typeof item.executor !== "string" ||
      !item.executor ||
      (item.location !== undefined && (typeof item.location !== "string" || !/^[a-f0-9]{64}$/.test(item.location))) ||
      !["switch", "logout", "disconnect"].includes(item.action) ||
      !/^account-c-[a-f0-9-]{32,36}$/i.test(item.commandId) ||
      !/^[a-f0-9]{64}$/.test(item.digest)
    )
      unavailable();
    return item;
  }
  async function records(edit?: (items: PendingLoginAction[]) => PendingLoginAction[]) {
    if (!owner) changed();
    if (!storage?.cache.updateBindingReviews) unavailable();
    if (!current()) changed();
    try {
      const rows = await storage.cache.updateBindingReviews(
        storage.scope,
        key,
        edit &&
          ((data) => {
            if (!current()) changed();
            return edit(data.map(validate));
          }),
      );
      if (!current()) changed();
      return rows.map(validate);
    } catch (error) {
      if (error instanceof PendingLogin || error instanceof HostRequestError) throw error;
      unavailable();
    }
  }
  const remove = (id: string) => records((items) => items.filter((item) => item.commandId !== id));
  async function perform(
    executor: string,
    action: Action,
    write: (...options: [LoginActionOptions?]) => Promise<AccountActionResult>,
    profileId: string | null = null,
  ) {
    // Older in-process adapters have no receipt transport. The network SDK
    // always advertises confirmLogin and negotiates support with the Host.
    if (!auth?.confirmLogin) return write();
    if (!owner) changed();
    if (!storage?.cache.updateBindingReviews) unavailable();
    if (!current()) changed();
    const location = await loginLocationDigest(storage.scope, executor, profileId);
    if (!current()) changed();
    const commandId = newAccountCommandId();
    return exclusive(commandId, async () => {
      let saved = false;
      let result: AccountActionResult;
      try {
        result = await write({
          commandId,
          isCurrent: current,
          register: async (ref) => {
            if (ref.commandId !== commandId || ref.executor !== executor || !current()) changed();
            const item = validate({
              commandId,
              executor,
              action,
              location,
              digest: ref.digest,
              hostId: ref.hostId,
              dataEpoch: ref.dataEpoch,
              grantId: ref.grantId ?? null,
            });
            await records((items) => {
              const pending = items.find(
                (row) => row.executor === executor && (!row.location || row.location === location),
              );
              if (pending) throw new PendingLogin(pending.commandId);
              return [...items, item];
            });
            saved = true;
          },
        });
      } catch (error) {
        if (
          saved &&
          current() &&
          error instanceof HostRequestError &&
          // A grant can be withdrawn after the native effect. A 401/403 alone
          // does not establish that nothing happened.
          [400, 404, 409, 422].includes(error.status) &&
          ["bad_request", "account_changed", "unsupported", "profile_changed", "not_found"].includes(error.code)
        )
          await remove(commandId);
        throw error;
      }
      if (!saved || !current()) changed();
      if (settled(action, result)) await remove(commandId);
      return result;
    });
  }
  async function check(id: string) {
    const item = (await records()).find((row) => row.commandId === id);
    if (!item || !auth?.confirmLogin || !current()) changed();
    let result: AccountActionResult;
    try {
      result = await auth.confirmLogin(item);
    } catch (error) {
      if (error instanceof LoginNotAppliedError && error.commandId === id && current()) {
        await remove(id);
        for (const refresh of subscribers) refresh();
      }
      throw error;
    }
    if (!current()) changed();
    if (!settled(item.action, result)) throw new PendingLogin(id);
    await remove(id);
    for (const refresh of subscribers) refresh();
    return result;
  }
  return {
    key,
    current,
    perform,
    check,
    list: async () =>
      owner && storage?.cache.updateBindingReviews
        ? (await records()).filter((item) => !active.has(item.commandId))
        : [],
    stopTracking: (id: string) => exclusive(id, () => remove(id)),
  };
}
