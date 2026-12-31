import { type HostClient, HostRequestError, type HostState } from "@ramulus/client";
import type { AuthSessionView, HostCredential } from "@ramulus/core";
import { useLayoutEffect, useRef, useState } from "react";
import type { ShellApi } from "../../shell/api.ts";
import { bindingActions, bindingError } from "./binding-actions.ts";
import { PendingBindingReview, type ReviewedBinding } from "./binding-review.ts";

interface Options {
  api: ShellApi;
  client: HostClient;
  hostState: HostState | undefined;
  executor: string;
  methodId: string;
  startingRef: { current: boolean };
  mountedRef: { current: boolean };
  setBusy: (busy: boolean) => void;
  setError: (error: string | null) => void;
  handleSessionUpdate: (next: AuthSessionView) => void;
}

export function useExistingCredentialBinding({
  api,
  client,
  hostState,
  executor,
  methodId,
  startingRef,
  mountedRef,
  setBusy,
  setError,
  handleSessionUpdate,
}: Options) {
  const { t } = api;
  const actions = bindingActions({
    api,
    targetClient: client,
    executors: hostState?.executors ?? [],
    bindings: hostState?.executorBindings ?? [],
    profiles: hostState?.agentProfiles ?? [],
    credentials: hostState?.vaultCredentials ?? [],
    pools: hostState?.accountPools ?? [],
    projects: hostState?.projects ?? [],
    workspaces: hostState?.workspaces ?? [],
  });
  const owner = actions.receipts;
  const generation = owner?.generation;
  const supported = actions.supported(executor);
  const serial = useRef(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Changing the selection or grant retires callbacks from the previous wizard step.
  useLayoutEffect(() => {
    return () => {
      serial.current++;
    };
  }, [executor, methodId, owner, generation]);
  const [waiting, setWaiting] = useState<{
    receipt: PendingBindingReview;
    intent: { credential: HostCredential; models: number | null } | null;
    owner: typeof owner;
    generation: typeof generation;
    methodId: string;
  } | null>(null);
  const pending =
    waiting &&
    waiting.owner === owner &&
    waiting.generation === generation &&
    waiting.methodId === methodId &&
    waiting.receipt.record.executor === executor
      ? waiting
      : null;

  function finish(cred: HostCredential, verifiedModels: number | null, result: ReviewedBinding) {
    actions.saved(result, t("auth.gatewayQuickBound", { label: cred.label }));
    const now = Date.now();
    handleSessionUpdate({
      id: `bind-${cred.id}`,
      executor,
      profileId: null,
      methodId,
      channel: "api_key",
      state: "succeeded",
      ...(result.bindingRevision !== undefined && {
        loginUpdate: { bindingRevision: result.bindingRevision, profileRevision: null },
      }),
      browserUrl: null,
      deviceCode: null,
      detectedAssist: null,
      account: {
        id: cred.id,
        provider: cred.provider,
        source: "host_vault",
        authKind: cred.kind === "custom_gateway" ? "custom_gateway" : "api_key",
        status: "active",
        email: null,
        displayName: cred.label,
        orgOrWorkspace: null,
        plan: null,
        endpoint: cred.baseUrl,
        expiresAt: null,
        rateLimits: null,
        isActive: true,
      },
      modelCount: verifiedModels,
      warning: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    });
  }

  async function run(credential?: HostCredential) {
    if (startingRef.current || !mountedRef.current || (credential && pending)) return;
    const attempt = serial.current;
    const active = () => mountedRef.current && serial.current === attempt && owner?.generation === generation;
    startingRef.current = true;
    setBusy(true);
    setError(null);
    let models: number | null = null;
    let approved = false;
    try {
      if (!credential) {
        if (!pending) return;
        const result = await pending.receipt.recover();
        if (!active()) return;
        actions.assertReviewCurrent(executor);
        setWaiting(null);
        if (pending.intent) finish(pending.intent.credential, pending.intent.models, result);
        else actions.saved(result, t("accountAction.confirmed"));
        return;
      }
      if (!supported) {
        setError(t("accountChoice.upgrade"));
        return;
      }
      const assertSelected = () => {
        const state = actions.assertReviewCurrent(executor);
        const latest = state.vaultCredentials?.find((item) => item.id === credential.id);
        if (!latest || latest.configRevision !== credential.configRevision || latest.verifyStatus === "invalid")
          throw new HostRequestError(409, "command_conflict", "Review the selected account again");
      };
      const verify = async () => {
        if (!active()) return false;
        assertSelected();
        if (methodId === "magpie_gateway" && client.vault?.verify) {
          const verified = await client.vault.verify(credential.id);
          if (!active()) return false;
          if (!verified.ok || !verified.models.length) {
            setError(t("auth.magpieUnavailable"));
            return false;
          }
          models = verified.models.length;
          assertSelected();
        }
        approved = true;
        return true;
      };
      assertSelected();
      const result = await actions.review(
        executor,
        { kind: "executor_default" },
        { kind: "host_credential", credentialId: credential.id },
        active,
        verify,
      );
      if (!result || !active()) return;
      // An unchanged binding skips confirmation. Keep the gateway readiness check in that case too.
      if (!approved && !(await verify())) return;
      if (active()) finish(credential, models, result);
    } catch (error) {
      if (!active()) return;
      if (credential && error instanceof PendingBindingReview) {
        const { request } = error.record;
        const own =
          approved &&
          request?.action === "bind" &&
          request.input.executor === executor &&
          request.input.scope.kind === "executor_default" &&
          request.input.target.kind === "host_credential" &&
          request.input.target.credentialId === credential.id;
        // An older receipt on the same scope only unblocks a new selection.
        setWaiting({ receipt: error, intent: own ? { credential, models } : null, owner, generation, methodId });
      }
      setError(bindingError(error, t));
    } finally {
      startingRef.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }

  return {
    supported,
    pending: pending?.receipt.commandId,
    bindExistingCredential: (credential: HostCredential) => run(credential),
    checkReceipt: () => run(),
  };
}
