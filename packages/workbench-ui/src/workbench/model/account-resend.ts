import type { ConversationState, HostStore } from "@ramulus/client";
import type { Agent, CommandOf, Item, ItemOf, Receipt } from "@ramulus/core";
import { type CommandOutcome, runCommand } from "../../host.tsx";
import { answerScope, type OutboxMessage, outboxStore } from "../../state/outbox-store.ts";

export function pendingDelivery(item: { status: string }) {
  return item.status === "sending" || item.status === "checking" || item.status === "unconfirmed";
}

type Send = CommandOf<"agent.send">;
export interface AccountSendDetails {
  through: number;
  skipContext: boolean;
  files: number;
  mentions: number;
}

export interface AccountSendReview {
  transferCommandId: string;
  isCurrent: () => boolean;
  confirm: (details: AccountSendDetails) => Promise<boolean>;
}

function count(value: string | undefined) {
  return value && /^(0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value)) ? Number(value) : null;
}

/** Only a fresh operator action may answer this challenge. The Host binds the
 * review receipt to the full payload and history, including the transfer. */
export async function requestAccountSendConsent(
  receipt: Receipt,
  commandId: string,
  input: Pick<Send, "mentions" | "attachments">,
  review: AccountSendReview,
  unchanged: () => boolean,
) {
  const result = receipt.result;
  const through = count(result?.through);
  const files = count(result?.files);
  const mentions = count(result?.mentions);
  const confirmId = result?.confirmCommandId;
  if (
    receipt.commandId !== commandId ||
    receipt.status !== "rejected" ||
    receipt.error?.code !== "handoff_confirmation_required" ||
    !confirmId?.trim() ||
    confirmId !== confirmId.trim() ||
    confirmId === commandId ||
    !result?.fingerprint?.trim() ||
    !review.transferCommandId ||
    result.transferCommandId !== review.transferCommandId ||
    (result.skipContext !== "true" && result.skipContext !== "false") ||
    through === null ||
    files !== (input.attachments?.length ?? 0) ||
    mentions !== input.mentions.length ||
    !unchanged() ||
    !review.isCurrent()
  )
    return "changed" as const;
  try {
    if (!(await review.confirm({ through, skipContext: result.skipContext === "true", files, mentions })))
      return "cancelled" as const;
  } catch {
    return "changed" as const;
  }
  if (!unchanged() || !review.isCurrent()) return "changed" as const;
  return { commandId: confirmId, accountTransferConsent: { reviewCommandId: commandId } };
}

/** A correction is another user message in the same turn. Keep every instruction in order for review. */
export function turnInputForReview(items: readonly Item[], turnId: string) {
  const inputs = items
    .filter((item): item is ItemOf<"user_message"> => item.turnId === turnId && item.kind === "user_message")
    .sort((a, b) => a.order - b.order);
  if (inputs[0]?.order !== 0 || inputs.some((item) => item.computerLiveInput)) return null;
  return {
    text: inputs.map((input) => input.text).join("\n\n"),
    mentions: inputs.flatMap((input) => input.mentions),
    attachments: inputs.flatMap((input) => input.attachments ?? []),
    corrected: inputs.length > 1,
  };
}

export function reviewTurnForResend(agent: Agent | undefined, view: ConversationState | undefined, turnId: string) {
  const turn = view?.turns.at(-1);
  if (
    !agent?.accountHistory ||
    (agent.accountTransfer && (!agent.accountTransfer.commandId || agent.accountTransfer.toRevision === undefined)) ||
    agent.archived ||
    !["failed", "idle"].includes(agent.state) ||
    !view ||
    view.status !== "ready" ||
    view.cached ||
    view.hasNewer ||
    !turn ||
    turn.id !== turnId ||
    turn.status !== "failed" ||
    turn.interruptedWithOpenTool ||
    turn.interruptedWaitingForHuman ||
    turn.accountAttempts?.some((attempt) => attempt.outcome === "unknown") ||
    view.items.some(
      (item) =>
        (item.kind === "follow_up" && item.status === "pending") ||
        (item.turnId === turnId &&
          ((item.kind === "tool_call" && item.status === "running") ||
            (item.kind === "question" && (item.replyPending || item.status === "pending")) ||
            (item.kind === "permission_request" && item.status === "pending"))),
    )
  )
    return { status: "unconfirmed" as const };
  const input = turnInputForReview(view.items, turnId);
  if (
    !input ||
    input.corrected ||
    (turn.origin && turn.origin !== "user" && turn.origin !== "follow_up") ||
    view.items.some(
      (item) =>
        item.turnId === turnId &&
        (item.kind === "tool_call" ||
          item.kind === "question" ||
          item.kind === "permission_request" ||
          (item.kind === "agent_message" && item.text.trim())),
    )
  )
    return { status: "review" as const };
  // A transfer to a native account can have a null revision. Never substitute the source revision.
  const accountRevision = agent.accountTransfer ? agent.accountTransfer.toRevision : agent.accountHistory.revision;
  return { status: "ready" as const, input, resendOf: { turnId, accountRevision: accountRevision ?? null } };
}

/** A lost send response leaves a receipt-only outbox item. The error card must not enqueue a second send. */
export async function submitConfirmedResend(
  host: HostStore,
  agentId: string,
  input: NonNullable<ReturnType<typeof turnInputForReview>>,
  resendOf: NonNullable<Send["resendOf"]>,
  review?: AccountSendReview,
) {
  const owner = answerScope(host, agentId);
  const outbox = outboxStore.getState();
  if (input.corrected || outbox.listForAgent(agentId).some(pendingDelivery)) return null;
  const payload = {
    agentId,
    resendOf,
    text: input.text,
    mentions: input.mentions,
    mode: "queue" as const,
    ...(input.attachments.length ? { attachments: input.attachments } : {}),
  };
  const original = JSON.stringify(payload);
  async function send(
    consent?: Required<Pick<Send, "commandId" | "accountTransferConsent">>,
  ): Promise<CommandOutcome | "changed" | "cancelled" | null> {
    const attempt = consent ? { ...payload, accountTransferConsent: consent.accountTransferConsent } : payload;
    const { id } = outbox.enqueue({ ...attempt, id: consent?.commandId, scopeKey: owner });
    const message = () => outbox.listForAgent(agentId).find((item) => item.id === id);
    const pending = message();
    const result = await runCommand(host, "agent.send", attempt, id);
    const { receipt } = result;
    if (!receipt || receipt.error?.code === "outcome_unknown" || owner !== answerScope(host, agentId)) {
      outbox.setMessageStatus(agentId, id, "unconfirmed");
      return null;
    }
    if (receipt.error?.code === "handoff_confirmation_required" && review && !consent) {
      // Keep the original row locked through the dialog. Only a confirmed second
      // command may replace it, and only that ID survives a lost second response.
      const decision = await requestAccountSendConsent(
        receipt,
        id,
        payload,
        review,
        () =>
          pending?.status === "sending" &&
          message() === pending &&
          owner === answerScope(host, agentId) &&
          JSON.stringify(payload) === original &&
          !outbox
            .listForAgent(agentId)
            .some((item) => item.id === receipt.result?.confirmCommandId || (item.id !== id && pendingDelivery(item))),
      );
      outbox.remove(agentId, id);
      return typeof decision === "string" ? decision : send(decision);
    }
    outbox.remove(agentId, id);
    if (receipt.error?.code === "handoff_confirmation_required" || receipt.error?.code === "account_changed")
      return "changed" as const;
    return result;
  }
  return send();
}

/** Recovery of an explicit resend or handoff approval can only query its original receipt. */
export async function checkAccountSendReceipt(host: HostStore, item: OutboxMessage, missing: string) {
  const { id, agentId, text, mentions, attachments, resendOf, accountTransferConsent } = item;
  const box = outboxStore.getState();
  const current = () => box.listForAgent(agentId).find((row) => row.id === id);
  const owner = item.scopeKey;
  const available = () =>
    owner === answerScope(host, agentId) &&
    (host.connectionForWorkspace?.(agentId) ?? host.getState().connection) === "live";
  if (
    (!resendOf && !accountTransferConsent) ||
    item.status === "sending" ||
    item.status === "checking" ||
    current() !== item ||
    !available()
  )
    return null;
  box.setMessageStatus(agentId, id, "checking", undefined, owner);
  const checking = current();
  try {
    const receipt = await host.recoverReceipt?.(
      {
        type: "agent.send",
        commandId: id,
        agentId,
        text,
        mentions,
        mode: item.mode ?? "queue",
        ...(attachments?.length ? { attachments } : {}),
        ...(resendOf ? { resendOf } : {}),
        ...(accountTransferConsent ? { accountTransferConsent } : {}),
      },
      undefined,
      owner ? (host.scopeForResource?.(agentId) ?? undefined) : undefined,
    );
    if (
      receipt?.commandId === id &&
      (receipt.status === "accepted" || receipt.status === "rejected") &&
      receipt.error?.code !== "outcome_unknown" &&
      available() &&
      current() === checking
    ) {
      box.remove(agentId, id);
      return receipt;
    }
  } catch {}
  if (current() === checking) box.setMessageStatus(agentId, id, "unconfirmed", missing);
  return null;
}
