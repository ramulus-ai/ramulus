import { createHash } from "node:crypto";
import type { Agent, CommandOf, ItemOf } from "@ramulus/core";
import { newId } from "../../util/ids.ts";
import { CommandError } from "../command-error.ts";
import type { CommandStore } from "../ports.ts";
import { hasSubmittedContext } from "./context-bundle.ts";

type Send = CommandOf<"agent.send">;

function stamp(value: unknown) {
  const json = JSON.stringify(value, (_, field: unknown) =>
    field && typeof field === "object" && !Array.isArray(field)
      ? Object.fromEntries(Object.entries(field).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : field,
  );
  return createHash("sha256").update(json).digest("hex");
}

function changed(): never {
  throw new CommandError("account_changed", "The message, history or account changed. Review the send again.");
}

// None of these failures is a negative acknowledgement of the native input.
export function ambiguousDeliveryError(code: string): boolean {
  return ["start_failed", "internal", "network_error", "protocol_error", "transport_lost"].includes(code);
}

/** Only called in the command transaction. Admission creates the next turn before
 * another operator can claim this failed input. A failed review creates no work. */
export function checkResend(
  repo: CommandStore,
  agent: Agent,
  command: Send,
  currentRevision: string | null | undefined,
) {
  const requested = command.resendOf;
  if (!requested) return;
  const last = repo.latestTurn(agent.id);
  const revision = agent.accountTransfer ? agent.accountTransfer.toRevision : agent.accountHistory?.revision;
  if (
    !last ||
    last.id !== requested.turnId ||
    last.status !== "failed" ||
    last.interruptedWithOpenTool ||
    last.interruptedWaitingForHuman ||
    last.accountAttempts?.some((attempt) => attempt.outcome === "unknown") ||
    (last.origin && last.origin !== "user" && last.origin !== "follow_up") ||
    !agent.accountHistory ||
    revision === undefined ||
    revision !== requested.accountRevision ||
    revision !== currentRevision ||
    command.mode !== "queue" ||
    command.computerSessionId ||
    command.computerLiveRunId ||
    command.computerBackgroundTurnId ||
    command.preferSteer ||
    repo.pendingFollowUps(agent.id).length
  )
    changed();
  const items = repo.itemsForTurns(agent.id, [last.id], false);
  const inputs = items.filter((item): item is ItemOf<"user_message"> => item.kind === "user_message");
  const input = inputs[0];
  if (
    inputs.length !== 1 ||
    !input ||
    input.order !== 0 ||
    input.computerLiveInput ||
    items.some(
      (item) =>
        // Older Hosts could settle an error event as failed before send() returned.
        (last.nativeDispatched === undefined && item.kind === "error" && ambiguousDeliveryError(item.code)) ||
        item.kind === "tool_call" ||
        item.kind === "question" ||
        item.kind === "permission_request" ||
        (item.kind === "agent_message" && item.text.trim()),
    ) ||
    stamp([command.text, command.mentions, command.attachments ?? []]) !==
      stamp([input.text, input.mentions, input.attachments ?? []])
  )
    changed();
}

/** Preparing a switch reserves no draft. A separate receipt binds the final
 * manual send, including edited carried content, to exactly one command ID. */
export function reviewAccountSend(repo: CommandStore, agent: Agent, command: Send, actor: string, now: number) {
  const transfer = agent.accountTransfer;
  const { commandId, accountTransferConsent: consent, ...intent } = command;
  if (!transfer) {
    if (consent) changed();
    return;
  }
  const switchId = transfer.commandId;
  if (
    !switchId ||
    transfer.toRevision === undefined ||
    repo.receiptBinding(switchId)?.authorityId !== actor ||
    repo.receipt(switchId)?.status !== "accepted" ||
    repo.receiptBinding(commandId)?.authorityId !== actor ||
    command.computerLiveRunId ||
    command.computerSessionId ||
    command.computerBackgroundTurnId ||
    command.preferSteer
  ) {
    throw new CommandError("invalid_state", "Confirm the account handoff before sending this message.");
  }
  if (agent.poolLease && transfer.poolRevision !== (repo.accountPool(agent.poolLease.poolId)?.configRevision ?? null))
    changed();
  const history = repo
    .turns(agent.id)
    .filter((t) => hasSubmittedContext(t) && t.index >= (agent.accountContextStart ?? 0));
  const through = history.reduce((end, t) => Math.max(end, t.index), 0);
  const items = repo.items(agent.id);
  const skip = Boolean(
    transfer.skipContext ||
      items.some((item) => item.kind === "carried_context" && item.deliveryStatus === "pending" && item.skipContext),
  );
  const fingerprint = stamp([
    "agent.send",
    intent,
    transfer,
    agent.accountHistory,
    agent.accountContextStart,
    agent.poolLease,
    agent.executor,
    agent.model,
    agent.authBindingOverride,
    agent.nativeRef,
    agent.pendingExecutorSwitch,
    history,
    items,
  ]);
  if (!consent) {
    throw new CommandError("handoff_confirmation_required", "Confirm the message and history for this account.", {
      confirmCommandId: newId("send"),
      fingerprint,
      transferCommandId: switchId,
      through: String(through),
      skipContext: String(skip),
      files: String(command.attachments?.length ?? 0),
      mentions: String(command.mentions.length),
    });
  }
  const review = repo.receipt(consent.reviewCommandId);
  if (
    repo.receiptBinding(consent.reviewCommandId)?.authorityId !== actor ||
    review?.status !== "rejected" ||
    review.error?.code !== "handoff_confirmation_required" ||
    review.result?.confirmCommandId !== commandId ||
    review.result.transferCommandId !== switchId ||
    review.result.fingerprint !== fingerprint ||
    now < review.at ||
    now - review.at >= 5 * 60_000
  )
    changed();
}
