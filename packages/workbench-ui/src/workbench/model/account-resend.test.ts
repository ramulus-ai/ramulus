// @vitest-environment happy-dom
import { CommandOutcomeUnknownError, type ConversationState, type HostStore } from "@ramulus/client";
import type { Agent, Receipt } from "@ramulus/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OUTBOX_STORAGE_KEY, outboxStore } from "../../state/outbox-store.ts";
import {
  checkAccountSendReceipt,
  reviewTurnForResend,
  submitConfirmedResend,
  turnInputForReview,
} from "./account-resend.ts";

const agent = {
  id: "resend-agent",
  state: "idle",
  archived: false,
  accountHistory: {
    executor: "codex",
    subject: "first",
    lease: null,
    organization: "org",
    reference: "primary",
    revision: "old",
  },
} as Agent;
const turn = { id: "failed", status: "failed", origin: "user" };
const resendOf = { turnId: turn.id, accountRevision: "old" };
const transfer = { from: "first", to: "second", poolRevision: null, commandId: "switch", toRevision: "new" };
const pendingResend = { turnId: turn.id, accountRevision: transfer.toRevision };
const input = {
  turnId: turn.id,
  order: 0,
  kind: "user_message",
  text: "Inspect the file",
  mentions: [{ kind: "file", ref: "memo.txt", label: "memo.txt" }],
  attachments: [{ id: "file-a", kind: "file", name: "memo.txt", mime: "text/plain", size: 3, sha256: "1".repeat(64) }],
};
const view = (extra: unknown[] = [], changes = {}) =>
  ({
    status: "ready",
    turns: [{ ...turn, ...changes }],
    items: [input, ...extra],
  }) as unknown as ConversationState;
const original = () => turnInputForReview(view().items, turn.id)!;
const queue = () => outboxStore.getState().listForAgent(agent.id);

function challenge(commandId: string): Receipt {
  return {
    commandId,
    at: Date.now(),
    status: "rejected",
    error: { code: "handoff_confirmation_required", message: "Review" },
    result: {
      transferCommandId: transfer.commandId,
      fingerprint: "scope",
      confirmCommandId: "confirm",
      through: "3",
      skipContext: "false",
      files: "1",
      mentions: "1",
    },
  };
}

const review = () => ({
  transferCommandId: transfer.commandId,
  isCurrent: vi.fn(() => true),
  confirm: vi.fn(async () => true),
});
afterEach(() => {
  for (const item of queue()) outboxStore.getState().remove(agent.id, item.id);
});

describe("account recovery sends", () => {
  it("requires account history and binds the failed turn to the selected destination, including a null revision", () => {
    const inspect = (current: Agent) => reviewTurnForResend(current, view(), turn.id);
    expect(inspect({ ...agent, accountHistory: undefined }).status).toBe("unconfirmed");
    expect(inspect(agent)).toMatchObject({ status: "ready", resendOf });
    expect(inspect({ ...agent, accountTransfer: transfer })).toMatchObject({
      status: "ready",
      resendOf: pendingResend,
    });
    expect(inspect({ ...agent, accountTransfer: { ...transfer, toRevision: null } })).toMatchObject({
      status: "ready",
      resendOf: { turnId: turn.id, accountRevision: null },
    });
    expect(inspect({ ...agent, accountTransfer: { ...transfer, toRevision: undefined } }).status).toBe("unconfirmed");
  });

  it("preserves mentions and attachments once, only on explicit submission", async () => {
    const command = vi.fn().mockResolvedValue({ status: "accepted" });
    const host = { command } as unknown as HostStore;
    const reviewed = reviewTurnForResend(agent, view(), turn.id);
    expect(reviewed.status).toBe("ready");
    expect(command).not.toHaveBeenCalled();
    const first = submitConfirmedResend(host, agent.id, original(), resendOf);
    expect(await submitConfirmedResend(host, agent.id, original(), resendOf)).toBeNull();
    expect(await first).toMatchObject({ error: null });
    expect(command).toHaveBeenCalledOnce();
    expect(command).toHaveBeenCalledWith(
      "agent.send",
      {
        agentId: agent.id,
        resendOf,
        mode: "queue",
        text: input.text,
        mentions: input.mentions,
        attachments: input.attachments,
      },
      expect.any(String),
    );
    expect(queue()).toEqual([]);
  });

  it("keeps the exact command for receipt checks and cannot resend an unconfirmed message", async () => {
    const command = vi.fn(async (_type, _payload, id) => {
      throw new CommandOutcomeUnknownError(id, null);
    });
    const host = { command } as unknown as HostStore;
    expect(await submitConfirmedResend(host, agent.id, original(), resendOf)).toBeNull();
    expect(queue()).toMatchObject([
      {
        id: command.mock.calls[0]![2],
        status: "unconfirmed",
        mentions: input.mentions,
        attachments: input.attachments,
      },
    ]);
    expect(await submitConfirmedResend(host, agent.id, original(), resendOf)).toBeNull();
    expect(command).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "only recovers the persisted original attempt after a lost resend (confirmed=%s)",
    async (confirmed) => {
      const approval = review();
      const persisted: unknown[] = [];
      const command = vi.fn(async (_type, _payload, id) => {
        persisted.push(JSON.parse(localStorage.getItem(OUTBOX_STORAGE_KEY)!)[agent.id]);
        if (confirmed && id !== "confirm") return challenge(id);
        throw new CommandOutcomeUnknownError(id, null);
      });
      let grantId = "grant";
      const recoverReceipt = vi.fn();
      const host = {
        command,
        recoverReceipt,
        scopeForResource: () => ({ hostId: "host", dataEpoch: "epoch", grantId }),
        connectionForWorkspace: () => "live",
      } as unknown as HostStore;
      const guard = confirmed ? { turnId: turn.id, accountRevision: null } : resendOf;
      expect(await submitConfirmedResend(host, agent.id, original(), guard, approval)).toBeNull();
      const [type, payload, commandId] = command.mock.calls.at(-1)!;
      expect(payload.resendOf).toEqual(guard);
      if (confirmed) expect(payload.accountTransferConsent).toEqual({ reviewCommandId: command.mock.calls[0]![2] });
      expect(persisted.at(-1)).toMatchObject([
        { ...payload, id: commandId, status: "sending", scopeKey: "host|epoch|grant" },
      ]);
      outboxStore.getState().reloadFromStorage();
      expect(queue()).toMatchObject([{ ...payload, id: commandId, status: "unconfirmed" }]);
      const check = () => checkAccountSendReceipt(host, queue()[0]!, "missing");
      grantId = "other";
      expect(await check()).toBeNull();
      expect(recoverReceipt).not.toHaveBeenCalled();
      grantId = "grant";
      recoverReceipt.mockImplementationOnce(async () => {
        grantId = "replacement";
        return { commandId, status: "accepted" };
      });
      expect(await check()).toBeNull();
      expect(queue()).toMatchObject([{ ...payload, status: "unconfirmed", scopeKey: "host|epoch|grant" }]);
      grantId = "grant";
      recoverReceipt
        .mockResolvedValueOnce(null)
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce({ commandId, status: "rejected", error: { code: "outcome_unknown" } })
        .mockResolvedValueOnce({ commandId: "other", status: "accepted" })
        .mockResolvedValueOnce(confirmed ? challenge(commandId) : { commandId, status: "accepted" });
      for (let i = 0; i < 4; i++) {
        expect(await check()).toBeNull();
        outboxStore.getState().reloadFromStorage();
        expect(queue()).toMatchObject([{ ...payload, status: "unconfirmed" }]);
      }
      expect(await check()).toMatchObject({ commandId, status: confirmed ? "rejected" : "accepted" });
      expect(queue()).toEqual([]);
      expect(recoverReceipt).toHaveBeenCalledTimes(6);
      for (const args of recoverReceipt.mock.calls)
        expect(args).toEqual([
          { type, commandId, ...payload },
          undefined,
          { hostId: "host", dataEpoch: "epoch", grantId: "grant" },
        ]);
      expect(approval.confirm).toHaveBeenCalledTimes(confirmed ? 1 : 0);
      expect(command).toHaveBeenCalledTimes(confirmed ? 2 : 1);
    },
  );

  it.each(["accepted", "unknown", "repeated"] as const)(
    "answers one handoff challenge with the exact guarded resend (%s)",
    async (outcome) => {
      const command = vi.fn(async (_type, _payload, id) => {
        if (id !== "confirm" || outcome === "repeated") return challenge(id);
        if (outcome === "unknown") throw new CommandOutcomeUnknownError(id, null);
        return { commandId: id, status: "accepted" };
      });
      const host = { command } as unknown as HostStore;
      const approval = review();
      approval.confirm.mockImplementation(async () => {
        expect(queue()).toMatchObject([{ status: "sending" }]);
        expect(await submitConfirmedResend(host, agent.id, original(), pendingResend, approval)).toBeNull();
        expect(command).toHaveBeenCalledOnce();
        return true;
      });
      const response = await submitConfirmedResend(host, agent.id, original(), pendingResend, approval);
      expect(approval.confirm).toHaveBeenCalledOnce();
      expect(approval.confirm).toHaveBeenCalledWith({ through: 3, skipContext: false, files: 1, mentions: 1 });
      const first = command.mock.calls[0]!;
      expect(first[1]).toMatchObject({ resendOf: pendingResend });
      expect(command.mock.calls[1]).toEqual([
        "agent.send",
        { ...first[1], accountTransferConsent: { reviewCommandId: first[2] } },
        "confirm",
      ]);
      if (outcome === "unknown") {
        expect(response).toBeNull();
        expect(queue()).toMatchObject([{ status: "unconfirmed", id: "confirm" }]);
        expect(await submitConfirmedResend(host, agent.id, original(), pendingResend, approval)).toBeNull();
      } else {
        if (outcome === "accepted") expect(response).toMatchObject({ receipt: { status: "accepted" } });
        else expect(response).toBe("changed");
        expect(queue()).toEqual([]);
      }
      expect(command).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["cancel", "turn", "transfer", "grant", "attachments", "unknown"] as const)(
    "stops the guarded resend on %s",
    async (change) => {
      const command = vi.fn(async (_type, _payload, id) =>
        change === "unknown"
          ? { ...challenge(id), error: { code: "outcome_unknown", message: "Unknown" } }
          : challenge(id),
      );
      const host = { command } as unknown as HostStore;
      const approval = review();
      const message = original();
      if (change === "transfer") approval.transferCommandId = "different";
      approval.confirm.mockImplementation(async () => {
        if (change === "grant") host.scopeForResource = () => ({ hostId: "h", dataEpoch: "e", grantId: "g" });
        if (change === "turn") approval.isCurrent.mockReturnValue(false);
        if (change === "attachments") message.attachments.length = 0;
        return change !== "cancel";
      });
      const response = await submitConfirmedResend(host, agent.id, message, pendingResend, approval);
      expect(command).toHaveBeenCalledOnce();
      if (change === "unknown" || change === "transfer") expect(approval.confirm).not.toHaveBeenCalled();
      if (change === "unknown") {
        expect(response).toBeNull();
        expect(queue()).toMatchObject([{ status: "unconfirmed", id: command.mock.calls[0]![2] }]);
      } else {
        expect(response).toBe(change === "cancel" ? "cancelled" : "changed");
        expect(queue()).toEqual([]);
      }
    },
  );

  it("keeps all corrections for manual review and pauses on partial output or unresolved effects", async () => {
    const correction = { ...input, order: 2, text: "Second", attachments: [{ id: "file-b" }] };
    const corrected = view([{ ...correction, order: 3, text: "Third" }, correction]);
    const review = turnInputForReview(corrected.items, turn.id)!;
    expect(review.text).toBe("Inspect the file\n\nSecond\n\nThird");
    expect(review.mentions).toHaveLength(3);
    expect(review.attachments.map((item) => item.id)).toEqual(["file-a", "file-b", "file-b"]);
    expect(reviewTurnForResend(agent, corrected, turn.id).status).toBe("review");
    const command = vi.fn();
    expect(await submitConfirmedResend({ command } as unknown as HostStore, agent.id, review, resendOf)).toBeNull();
    expect(command).not.toHaveBeenCalled();
    for (const state of [
      view([{ turnId: turn.id, kind: "tool_call", status: "running" }]),
      view([{ turnId: "other", kind: "follow_up", status: "pending" }]),
      view([], { accountAttempts: [{ outcome: "unknown" }] }),
      view([], { interruptedWaitingForHuman: true }),
      { ...view(), cached: true },
      { ...view(), hasNewer: true },
    ])
      expect(reviewTurnForResend(agent, state, turn.id).status).toBe("unconfirmed");
    for (const item of [
      { kind: "tool_call", status: "completed" },
      { kind: "question", status: "answered" },
      { kind: "permission_request", status: "resolved" },
      { kind: "agent_message", text: "Partial" },
    ]) {
      expect(reviewTurnForResend(agent, view([{ ...item, turnId: turn.id }]), turn.id).status).toBe("review");
    }
  });
});
