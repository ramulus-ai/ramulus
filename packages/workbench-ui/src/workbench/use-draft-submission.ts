import { cacheScopeKey, type HostStore, newCommandId } from "@ramulus/client";
import type { Receipt } from "@ramulus/core";
import { useEffect, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { runCommand, useHostStore, useHostTree } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { draftBlobStore } from "../state/draft-store.ts";
import { type DraftCommand, type DraftSubmission, type UiState, useUi, useUiStore } from "../state/ui-store.ts";
import { type AccountSendReview, requestAccountSendConsent } from "./model/account-resend.ts";

export interface SubmitMeta {
  reviewAccountSend?: AccountSendReview | undefined;
  reviewCarriedCreate?: ((receipt: Receipt) => Promise<boolean>) | undefined;
  rawDraft?: string;
  materialIds?: string[];
  /** Let the optimistic surface finish before mounting the acknowledged conversation. */
  beforeAccept?: ((receipt: Receipt) => Promise<void>) | undefined;
}

function resourceId(command: DraftCommand) {
  return command.type === "agent.create" ? command.workspaceId : command.agentId;
}

function scopeKeyFor(host: HostStore, command: DraftCommand) {
  const scope = host.scopeForResource?.(resourceId(command));
  return scope ? cacheScopeKey(scope) : undefined;
}

function stillAuthorized(
  host: HostStore,
  { command, source, scopeKey }: Pick<DraftSubmission, "command" | "source" | "scopeKey">,
) {
  const resource = resourceId(command);
  if ((host.connectionForWorkspace?.(resource) ?? host.getState().connection) === "unauthorized") return false;
  if (source) {
    const selected = host.directory?.sourceForWorkspace(resource);
    if (selected?.key !== source.key || selected.reference !== source.reference) return false;
    // A persisted directory reference already includes Host, epoch and grant.
    if (scopeKey === undefined) return true;
  }
  return scopeKeyFor(host, command) === scopeKey;
}

/** Never show the optimistic prompt or its attachments under a different grant. */
export function useAuthorizedSubmission(target: string) {
  const host = useHostStore();
  const pending = useUi((s) => s.submissions[target]);
  return useHostTree(() => (pending && stillAuthorized(host, pending) ? pending : undefined));
}

export function useDraftSubmission(
  target: string,
  onAccepted: ((receipt: Receipt) => string | undefined) | undefined,
  workspaceId: string,
) {
  const ui = useUiStore();
  const host = useHostStore();
  const t = useT();
  const live = useHostTree((s) => (host.connectionForWorkspace?.(workspaceId) ?? s.connection) === "live");
  const pending = useUi((s) => s.submissions[target]);
  const authorityChanged = useHostTree(() => Boolean(pending && !stillAuthorized(host, pending)));
  const [error, setError] = useState<{ message: string; unknown: boolean } | null>(null);

  // Reset transient submission banners when switching composer targets without unmount.
  const [prevTarget, setPrevTarget] = useState(target);
  if (prevTarget !== target) {
    setPrevTarget(target);
    if (error !== null) setError(null);
  }

  async function submit(prepare?: (commandId: string) => DraftCommand, meta?: SubmitMeta): Promise<void> {
    if ((host.connectionForWorkspace?.(workspaceId) ?? host.getState().connection) !== "live") return;
    const existing = ui.getState().submissions[target];
    if (existing && (prepare || existing.sending || existing.checkingReceipt || !stillAuthorized(host, existing)))
      return;
    const command = existing?.command ?? prepare?.(newCommandId());
    if (!command) return;

    const selected = host.directory?.sourceForWorkspace(
      command.type === "agent.create" ? command.workspaceId : workspaceId,
    );
    const source =
      existing?.source ?? (selected?.reference ? { key: selected.key, reference: selected.reference } : undefined);
    if (existing && !host.recoverReceipt && !existing.source) return;
    const scopeKey = existing ? existing.scopeKey : scopeKeyFor(host, command);
    const sentAt = existing?.sentAt ?? Date.now();
    const rawDraft = existing?.rawDraft ?? meta?.rawDraft;
    const materialIds = existing?.materialIds ?? meta?.materialIds;
    const isFreshSubmit = !existing && Boolean(prepare);
    const sendReview =
      isFreshSubmit && command.type === "agent.send" && !command.accountTransferConsent
        ? meta?.reviewAccountSend
        : undefined;
    if (sendReview && !sendReview.isCurrent()) {
      setError({ message: t("accountAction.sendChanged"), unknown: false });
      return;
    }

    // Snapshot & optimistically clear the composer immediately on a fresh submit so high-RTT sends feel instant,
    // holding the original draft & materials in closure to restore seamlessly if the Host rejects the command.
    const preState = ui.getState();
    const savedDraft = isFreshSubmit ? (preState.drafts[target] ?? "") : (existing?.rawDraft ?? "");
    const savedTokens = isFreshSubmit ? (preState.draftTokens[target] ?? []) : (existing?.tokens ?? []);
    const curPreMats = preState.draftMaterials[target] ?? [];
    const submittedIdSet = materialIds ? new Set(materialIds) : null;
    const optimisticRemovedMats = isFreshSubmit
      ? submittedIdSet
        ? curPreMats.filter((m) => submittedIdSet.has(m.id))
        : curPreMats
      : (existing?.materials ?? []);
    const submission = {
      command,
      ...(existing?.outcomeUnknown ? { outcomeUnknown: true } : {}),
      ...(source ? { source } : {}),
      ...(scopeKey ? { scopeKey } : {}),
      sentAt,
      rawDraft: rawDraft ?? savedDraft,
      ...(materialIds ? { materialIds } : {}),
      ...(savedTokens.length ? { tokens: savedTokens } : {}),
      ...(optimisticRemovedMats.length ? { materials: optimisticRemovedMats } : {}),
    };

    const originalSend = sendReview && JSON.stringify(command);
    const unchangedDraft = (s: UiState) =>
      s.comp[target] === preState.comp[target] &&
      (s.drafts[target] ?? "") === savedDraft &&
      s.draftTokens[target] === preState.draftTokens[target] &&
      s.draftMaterials[target] === preState.draftMaterials[target] &&
      originalSend === JSON.stringify(command);
    const detachDraft = (s: UiState) => {
      const drafts = { ...s.drafts };
      delete drafts[target];
      const draftTokens = { ...s.draftTokens };
      delete draftTokens[target];
      const draftMaterials = { ...s.draftMaterials };
      const curMats = draftMaterials[target] ?? [];
      const keptMats = submittedIdSet ? curMats.filter((m) => !submittedIdSet.has(m.id)) : [];
      if (keptMats.length === 0) delete draftMaterials[target];
      else draftMaterials[target] = keptMats;
      return { drafts, draftTokens, draftMaterials };
    };
    ui.getState().set((s) => {
      const submissions = {
        ...s.submissions,
        [target]: { ...submission, sending: !existing, checkingReceipt: Boolean(existing) },
      };
      // A pending handoff first asks the Host for the scope of consent. Keep
      // the actual editor contents and uploads in place throughout that review.
      return isFreshSubmit && !sendReview ? { submissions, ...detachDraft(s) } : { submissions };
    });
    setError(null);
    const { type, commandId, ...input } = command;
    const result = existing
      ? await (existing.source && host.directory
          ? host.directory.recoverOn(existing.source.key, existing.source.reference, commandId, command)
          : existing.source
            ? Promise.resolve(null)
            : (host.recoverReceipt?.(
                command,
                undefined,
                existing.scopeKey ? (host.scopeForResource?.(resourceId(command)) ?? undefined) : undefined,
              ) ?? Promise.resolve(null))
        ).then(
          (receipt) => {
            return {
              receipt,
              error: receipt?.error ? formatUserError(receipt.error, t) : null,
              transportUnknown: !receipt,
            };
          },
          (err: unknown) => ({
            receipt: null,
            error: formatUserError(err, t),
            transportUnknown: true,
          }),
        )
      : await runCommand(host, type, input, commandId);
    const { receipt, error: message, transportUnknown } = result;
    if (receipt?.status === "accepted" && meta?.beforeAccept) {
      // Presentation must never prevent reconciliation. Recheck authority after the wait.
      await meta.beforeAccept(receipt).catch(() => {});
    }
    if (ui.getState().submissions[target]?.command.commandId !== commandId) return;
    // A reply crossing a grant or timeline change cannot clear a draft or navigate the new view.
    // A missing receipt may be hidden by the current authorization. Do not
    // release the pending ID for a second send without a definitive outcome.
    const outcomeUnknown =
      transportUnknown || receipt?.error?.code === "outcome_unknown" || Boolean(existing && !receipt);
    if (!stillAuthorized(host, submission) || outcomeUnknown) {
      ui.getState().set((s) => ({
        submissions: {
          ...s.submissions,
          [target]: { ...submission, sending: false, outcomeUnknown },
        },
      }));
      if (message) setError({ message, unknown: true });
      return;
    }

    if (sendReview && command.type === "agent.send" && receipt?.error?.code === "handoff_confirmation_required") {
      const unchanged = () => {
        const current = ui.getState();
        return (
          current.submissions[target]?.command === command &&
          unchangedDraft(current) &&
          stillAuthorized(host, submission) &&
          (host.connectionForWorkspace?.(workspaceId) ?? host.getState().connection) === "live" &&
          host.getState().agents.find((item) => item.id === command.agentId && item.workspaceId === workspaceId)
            ?.accountTransfer?.commandId === sendReview.transferCommandId
        );
      };
      const decision = await requestAccountSendConsent(receipt, commandId, command, sendReview, unchanged);
      if (ui.getState().submissions[target]?.command !== command) return;
      ui.getState().set((s) => {
        const submissions = { ...s.submissions };
        delete submissions[target];
        return { submissions };
      });
      if (decision === "cancelled") return;
      if (decision === "changed") {
        setError({ message: t("accountAction.sendChanged"), unknown: false });
        return;
      }
      await submit(() => ({ ...command, ...decision }), meta);
      return;
    }

    const missingAttachment = receipt?.error?.code === "attachment_not_found";
    const review =
      isFreshSubmit &&
      command.type === "agent.create" &&
      command.carriedContext &&
      !command.carriedContextConsent &&
      receipt?.status === "rejected" &&
      (receipt.error?.code === "handoff_confirmation_required" || receipt.error?.code === "handoff_blocked")
        ? meta?.reviewCarriedCreate
        : undefined;
    const nextTarget = receipt?.status === "accepted" ? onAccepted?.(receipt) : undefined;
    ui.getState().set((s) => {
      const submissions = { ...s.submissions };
      delete submissions[target];
      if (receipt?.status !== "accepted") {
        if (sendReview) return { submissions };
        // Definite rejection on a fresh submit: restore the submitted draft & materials if user hasn't typed a new draft.

        const drafts = { ...s.drafts };
        const draftTokens = { ...s.draftTokens };
        const draftMaterials = { ...s.draftMaterials };
        const curDraft = drafts[target] ?? "";
        if (curDraft || draftMaterials[target]?.length || draftTokens[target]?.length) return { submissions };
        const restore = savedDraft || rawDraft;
        if (restore) {
          drafts[target] = restore;
          if (savedTokens.length > 0) draftTokens[target] = savedTokens;
        }
        if (optimisticRemovedMats.length > 0) {
          const curMats = draftMaterials[target] ?? [];
          const curIds = new Set(curMats.map((m) => m.id));
          const toRestore = optimisticRemovedMats
            .filter((m) => !curIds.has(m.id))
            .map((m) => {
              // The Host may have reclaimed an unbound upload. Reuse the normal
              // upload queue only for local originals, never a preview or a thumbnail.
              if (missingAttachment && (m.kind === "image" || m.kind === "file") && m.blobKey && m.ref) {
                const { ref: _expired, ...local } = m;
                return { ...local, status: "uploading" as const };
              }
              return m;
            });
          if (toRestore.length > 0) draftMaterials[target] = [...toRestore, ...curMats];
        }
        return { submissions, drafts, draftTokens, draftMaterials };
      }

      const detached = sendReview && unchangedDraft(s) ? detachDraft(s) : undefined;
      // The optimistic clear already detached the submitted items. Anything in the
      // composer now belongs to the next message, even when the text is identical.
      for (const m of optimisticRemovedMats) {
        if ((detached ?? s).draftMaterials[target]?.some((current) => current.id === m.id)) continue;
        if ((m.kind === "image" || m.kind === "capture") && m.localUrl?.startsWith("blob:")) {
          try {
            URL.revokeObjectURL(m.localUrl);
          } catch {
            /* ignore */
          }
        }
        if ((m.kind === "image" || m.kind === "file") && m.blobKey) {
          void draftBlobStore.remove(m.blobKey);
        }
      }
      if (!nextTarget || nextTarget === target) return { submissions, ...detached };
      const drafts = { ...s.drafts };
      const draftTokens = { ...s.draftTokens };
      const draftMaterials = { ...s.draftMaterials };
      const comp = { ...s.comp };

      if (drafts[nextTarget] === undefined && !draftMaterials[nextTarget] && !draftTokens[nextTarget]) {
        if (drafts[target] !== undefined) drafts[nextTarget] = drafts[target];
        if (draftTokens[target]) draftTokens[nextTarget] = draftTokens[target];
        if (draftMaterials[target]) draftMaterials[nextTarget] = draftMaterials[target];
        delete drafts[target];
        delete draftTokens[target];
        delete draftMaterials[target];
      }
      delete comp[target];
      return { submissions, drafts, draftTokens, draftMaterials, comp };
    });
    // Only a foreground first submit can ask. Receipt recovery, another tab and
    // a changed draft must never initiate a new send.
    if (review && receipt && command.type === "agent.create") {
      const restored = ui.getState();
      const unchanged = () => {
        const current = ui.getState();
        return (
          stillAuthorized(host, submission) &&
          !current.submissions[target] &&
          current.comp[target] === preState.comp[target] &&
          (current.drafts[target] ?? "") === savedDraft &&
          current.draftTokens[target] === restored.draftTokens[target] &&
          current.draftMaterials[target] === restored.draftMaterials[target] &&
          optimisticRemovedMats.every((item) => current.draftMaterials[target]?.includes(item))
        );
      };
      if (unchanged()) {
        if (!(await review(receipt))) return;
        const confirmId = receipt.result?.confirmCommandId;
        if (confirmId && receipt.error?.code === "handoff_confirmation_required" && unchanged()) {
          await submit(
            () => ({
              ...command,
              commandId: confirmId,
              carriedContextConsent: { reviewCommandId: commandId },
            }),
            meta,
          );
          return;
        }
      }
      setError({ message: t("carriedCreate.changed"), unknown: false });
    } else if (
      command.type === "agent.create" &&
      command.carriedContext &&
      receipt?.error?.code === "account_changed"
    ) {
      setError({ message: t("carriedCreate.changed"), unknown: false });
    } else if (
      command.type === "agent.send" &&
      (receipt?.error?.code === "handoff_confirmation_required" || receipt?.error?.code === "account_changed")
    ) {
      setError({ message: t("accountAction.sendChanged"), unknown: false });
    } else if (missingAttachment) setError({ message: t("composer.attach.missing"), unknown: false });
    else if (message) setError({ message, unknown: false });
  }

  // Automatically reconcile pending unresolved submissions once the Host reconnects.
  const submitRef = useRef(submit);
  submitRef.current = submit;
  const checked = useRef<string | null>(null);
  useEffect(() => {
    if (!live || !pending || authorityChanged) {
      checked.current = null;
      return;
    }
    if (
      pending.sending ||
      pending.checkingReceipt ||
      checked.current === pending.command.commandId ||
      !host.recoverReceipt
    )
      return;
    checked.current = pending.command.commandId;
    void submitRef.current();
  }, [authorityChanged, host.recoverReceipt, live, pending]);

  return { live, pending, error, setError, submit, authorityChanged };
}
