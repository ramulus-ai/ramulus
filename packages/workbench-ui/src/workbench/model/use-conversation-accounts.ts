import { type ConnectionStatus, HostRequestError, type HostState, type HostStore } from "@ramulus/client";
import type { AccountSummary } from "@ramulus/core";
import { useCallback, useEffect, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useVisibleHostTree } from "../../host.tsx";
import { accountDraftAuthority } from "./account-choice.ts";
import {
  EMPTY_ACCOUNT_POOLS,
  EMPTY_AGENT_PROFILES,
  EMPTY_EXECUTOR_BINDINGS,
  EMPTY_VAULT_CREDENTIALS,
  nativeAccountSubject,
} from "./agent-auth.ts";

type ReadStatus = "loading" | "failed" | "forbidden" | "ready";

function accountState(store: HostStore, hostKey: string, root: HostState): HostState | undefined {
  if (store.directory) return store.directory.hostState?.(hostKey);
  return hostKey === "local" ? root : undefined;
}
function needsRead(state: HostState | undefined) {
  return !state || (state.accountsHydrated ?? state.deferredSlicesHydrated) === false;
}

/** View entry must join the SDK read even when Save Data suppressed idle hydration. */
export function useConversationAccounts(
  store: HostStore,
  workspaceId: string,
  hostKey: string,
  enabled: boolean,
  connection: ConnectionStatus,
  allowed: boolean,
) {
  const denied = !allowed || connection === "unauthorized";
  const data = useVisibleHostTree(
    useShallow((root: HostState) => {
      const state = denied ? undefined : accountState(store, hostKey, root);
      return {
        scope: JSON.stringify([
          hostKey,
          workspaceId && accountDraftAuthority(store, workspaceId),
          state?.host?.id,
          state?.host?.dataEpoch,
        ]),
        deferred: needsRead(state),
        profiles: state?.agentProfiles ?? EMPTY_AGENT_PROFILES,
        bindings: state?.executorBindings ?? EMPTY_EXECUTOR_BINDINGS,
        credentials: state?.vaultCredentials ?? EMPTY_VAULT_CREDENTIALS,
        pools: state?.accountPools ?? EMPTY_ACCOUNT_POOLS,
      };
    }),
  );
  const { scope, deferred } = data;
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const [read, setRead] = useState<{ scope: string; attempt: number; status: ReadStatus }>();
  useEffect(() => {
    if (!enabled || denied || !deferred || connection !== "live" || !workspaceId) return;
    let current = true;
    setRead({ scope, attempt, status: "loading" });
    const load = async () => {
      try {
        // Directory-wide reads tolerate failed siblings and cannot confirm this Host's result.
        if (store.directory?.ensureHostAccounts) await store.directory.ensureHostAccounts(hostKey);
        else if (!store.directory && hostKey === "local" && store.ensureDeferredSnapshot)
          await store.ensureDeferredSnapshot(undefined, ["accounts"]);
        else throw new Error("Account projection unavailable");
        if (!current) return;
        const after = accountState(store, hostKey, store.getState());
        if (!after || after.accountsHydrated === false || (store.directory && needsRead(after)))
          throw new Error("Host did not confirm the account projection");
        // Older standalone stores only expose the aggregate flag. Current stores publish group readiness.
        if (after.accountsHydrated === undefined) setRead({ scope, attempt, status: "ready" });
      } catch (error) {
        if (current)
          setRead({
            scope,
            attempt,
            status:
              error instanceof HostRequestError && (error.status === 401 || error.status === 403)
                ? "forbidden"
                : "failed",
          });
      }
    };
    void load();
    return () => {
      current = false;
    };
  }, [store, hostKey, scope, workspaceId, connection, enabled, denied, deferred, attempt]);
  const status = denied
    ? "forbidden"
    : connection !== "live"
      ? "offline"
      : !deferred
        ? "ready"
        : read?.scope === scope && read.attempt === attempt
          ? read.status
          : "loading";
  if (status === "forbidden")
    return {
      ...data,
      status,
      retry,
      profiles: EMPTY_AGENT_PROFILES,
      credentials: EMPTY_VAULT_CREDENTIALS,
      bindings: EMPTY_EXECUTOR_BINDINGS,
      pools: EMPTY_ACCOUNT_POOLS,
    };
  return { ...data, status, retry };
}

/** A late digest must never unlock a different Host, executor, or login. */
export function useNativeSubject(scope: string, executor: string, account: AccountSummary | null, pinned: boolean) {
  const [proof, setProof] = useState<{
    scope: string;
    executor: string;
    account: AccountSummary;
    pinned: boolean;
    subject: string | null;
  }>();
  useEffect(() => {
    if (!account) return;
    let current = true;
    void nativeAccountSubject(executor, account, pinned)
      .catch(() => null)
      .then((subject) => {
        if (current) setProof({ scope, executor, account, pinned, subject });
      });
    return () => {
      current = false;
    };
  }, [scope, executor, account, pinned]);
  return proof?.scope === scope && proof.executor === executor && proof.account === account && proof.pinned === pinned
    ? proof.subject
    : undefined;
}
