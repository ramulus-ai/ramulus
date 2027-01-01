// @vitest-environment happy-dom
import { CommandOutcomeUnknownError, type HostStore } from "@ramulus/client";
import type { CommandOf, Receipt } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { agentKey } from "./keys.ts";
import { useDraftSubmission } from "./use-draft-submission.ts";

afterEach(cleanup);

const workspaceId = "workspace";
const agentId = "conversation";
const target = agentKey(agentId);
const text = "Review @memo.txt";
const mention = { kind: "file" as const, ref: "memo.txt", label: "memo.txt" };
const attachment = {
  kind: "file" as const,
  id: "upload",
  name: "memo.txt",
  mime: "text/plain",
  size: 3,
  sha256: "1".repeat(64),
};
const material = {
  kind: "file" as const,
  id: "draft-file",
  name: attachment.name,
  mime: attachment.mime,
  size: attachment.size,
  ref: attachment,
  status: "ready" as const,
};

function challenge(commandId: string): Receipt {
  return {
    commandId,
    status: "rejected",
    at: Date.now(),
    error: { code: "handoff_confirmation_required", message: "Review" },
    result: {
      confirmCommandId: "send-once",
      transferCommandId: "switch",
      fingerprint: "reviewed-content",
      through: "4",
      skipContext: "false",
      files: "1",
      mentions: "1",
    },
  };
}

function setup() {
  const transfer = { commandId: "switch", toRevision: "new" };
  const state = { connection: "live", agents: [{ id: agentId, workspaceId, accountTransfer: transfer }] };
  const command = vi.fn(
    async (_type: string, _payload: unknown, id: string): Promise<Receipt> =>
      id === "send-once"
        ? { commandId: id, at: Date.now(), status: "accepted", result: { turnId: "next" }, error: null }
        : challenge(id),
  );
  const host = { command, getState: () => state, subscribe: () => () => {} } as unknown as HostStore;
  const i18n = createI18n("en");
  const ui = createUiStore(null);
  const tokens = [mention];
  const materials = [material];
  ui.getState().set(() => ({
    drafts: { [target]: text },
    draftTokens: { [target]: tokens },
    draftMaterials: { [target]: materials },
  }));
  const accepted = vi.fn(() => undefined);
  const hook = renderHook(() => useDraftSubmission(target, accepted, workspaceId), {
    wrapper: ({ children }) => (
      <I18nProvider i18n={i18n}>
        <HostProvider store={host}>
          <UiContext.Provider value={ui}>{children}</UiContext.Provider>
        </HostProvider>
      </I18nProvider>
    ),
  });
  const prepare = (commandId: string): CommandOf<"agent.send"> => ({
    type: "agent.send",
    commandId,
    agentId,
    text,
    mentions: tokens,
    attachments: [attachment],
    mode: "queue",
  });
  const review = {
    transferCommandId: transfer.commandId,
    isCurrent: vi.fn(() => true),
    confirm: vi.fn(async () => true),
  };
  const send = () =>
    act(async () => {
      await hook.result.current.submit(prepare, {
        rawDraft: text,
        materialIds: [material.id],
        reviewAccountSend: review,
      });
    });
  return { command, host, state, transfer, ui, tokens, materials, accepted, hook, review, send };
}

describe("existing conversation handoff", () => {
  it("keeps the live draft intact until approval and sends exactly the reviewed payload once", async () => {
    const { command, ui, tokens, materials, send, review, accepted } = setup();
    const visibleDraft = () => {
      expect(ui.getState().drafts[target]).toBe(text);
      expect(ui.getState().draftTokens[target]).toBe(tokens);
      expect(ui.getState().draftMaterials[target]).toBe(materials);
    };
    command.mockImplementationOnce(async (_type, _input, id) => {
      visibleDraft();
      return challenge(id);
    });
    review.confirm.mockImplementation(async () => {
      visibleDraft();
      expect(command).toHaveBeenCalledOnce();
      expect(ui.getState().submissions[target]?.sending).toBe(true);
      return true;
    });
    await send();
    expect(review.confirm).toHaveBeenCalledOnce();
    expect(review.confirm).toHaveBeenCalledWith({ through: 4, skipContext: false, files: 1, mentions: 1 });
    expect(command).toHaveBeenCalledTimes(2);
    const [first, second] = command.mock.calls;
    expect(second).toEqual([
      "agent.send",
      { ...(first![1] as object), accountTransferConsent: { reviewCommandId: first![2] } },
      "send-once",
    ]);
    expect(accepted).toHaveBeenCalledOnce();
    expect(ui.getState().drafts[target]).toBeUndefined();
    expect(ui.getState().draftMaterials[target]).toBeUndefined();
    expect(ui.getState().submissions[target]).toBeUndefined();
  });

  it.each(["cancel", "text", "tokens", "materials", "account", "grant", "offline", "transfer"] as const)(
    "preserves the current draft and does not submit after %s",
    async (change) => {
      const { ui, command, host, state, transfer, review, accepted, send } = setup();
      review.confirm.mockImplementation(async () => {
        if (change === "text") ui.getState().set(() => ({ drafts: { [target]: "New draft" } }));
        if (change === "tokens") ui.getState().set(() => ({ draftTokens: { [target]: [] } }));
        if (change === "materials")
          ui.getState().set(() => ({
            draftMaterials: { [target]: [{ ...material, ref: { ...attachment, id: "new-file" } }] },
          }));
        if (change === "grant") host.scopeForResource = () => ({ hostId: "h", dataEpoch: "e", grantId: "g" });
        if (change === "offline") state.connection = "offline";
        if (change === "account") review.isCurrent.mockReturnValue(false);
        if (change === "transfer") transfer.commandId = "new-switch";
        return change !== "cancel";
      });
      await send();
      expect(review.confirm).toHaveBeenCalledOnce();
      expect(command).toHaveBeenCalledOnce();
      expect(accepted).not.toHaveBeenCalled();
      expect(ui.getState().drafts[target]).toBe(change === "text" ? "New draft" : text);
      expect(ui.getState().draftTokens[target]).toEqual(change === "tokens" ? [] : [mention]);
      expect(ui.getState().draftMaterials[target]?.[0]).toMatchObject({
        ref: { id: change === "materials" ? "new-file" : attachment.id },
      });
      expect(ui.getState().submissions[target]).toBeUndefined();
    },
  );

  it.each([
    { fingerprint: "" },
    { through: "-1" },
    { through: "1.2" },
    { files: "2" },
    { mentions: "0" },
    { transferCommandId: "another" },
    { skipContext: "maybe" },
    { confirmCommandId: "" },
  ])("does not offer approval for an invalid or unrelated review %o", async (fields) => {
    const { command, send, ui, review } = setup();
    command.mockImplementationOnce(async (_type, _input, id) => {
      const receipt = challenge(id);
      return { ...receipt, result: { ...receipt.result, ...fields } };
    });
    await send();
    expect(review.confirm).not.toHaveBeenCalled();
    expect(command).toHaveBeenCalledOnce();
    expect(ui.getState().drafts[target]).toBe(text);
  });

  it("rejects a second challenge without asking again", async () => {
    const { command, send, ui, review } = setup();
    command.mockImplementation(async (_type, _input, id) => challenge(id));
    await send();
    expect(command).toHaveBeenCalledTimes(2);
    expect(review.confirm).toHaveBeenCalledOnce();
    expect(ui.getState().drafts[target]).toBe(text);
    expect(ui.getState().draftMaterials[target]).toEqual([material]);
  });

  it("uses the Host's skip decision even if earlier turns exist", async () => {
    const { command, send, review } = setup();
    command.mockImplementationOnce(async (_type, _input, id) => {
      const receipt = challenge(id);
      return { ...receipt, result: { ...receipt.result, skipContext: "true" } };
    });
    await send();
    expect(review.confirm).toHaveBeenCalledWith({ through: 4, skipContext: true, files: 1, mentions: 1 });
    expect(command).toHaveBeenCalledTimes(2);
  });

  it.each(["edited", "superseded", "wrong-receipt", "unknown"] as const)(
    "does not open a late approval for a request that is %s",
    async (change) => {
      const { command, send, review, ui, transfer } = setup();
      command.mockImplementationOnce(async (_type, _input, id) => {
        if (change === "edited") ui.getState().set(() => ({ drafts: { [target]: "Edited" } }));
        if (change === "superseded") transfer.commandId = "replacement";
        if (change === "unknown") return { ...challenge(id), error: { code: "outcome_unknown", message: "Unknown" } };
        return challenge(change === "wrong-receipt" ? "different" : id);
      });
      await send();
      expect(review.confirm).not.toHaveBeenCalled();
      expect(command).toHaveBeenCalledOnce();
      expect(ui.getState().drafts[target]).toBe(change === "edited" ? "Edited" : text);
      if (change === "unknown") expect(ui.getState().submissions[target]?.outcomeUnknown).toBe(true);
    },
  );

  it.each([false, true])("only checks the original receipt on lost response (confirmed=%s)", async (confirmed) => {
    const { command, send, ui, review, hook, host, accepted } = setup();
    command.mockImplementation(async (_type, _payload, id) => {
      if (confirmed && id !== "send-once") return challenge(id);
      throw new CommandOutcomeUnknownError(id, null);
    });
    const scope = { hostId: "original", dataEpoch: "epoch", grantId: "sender" };
    host.scopeForResource = () => scope;
    await send();
    const attempted = ui.getState().submissions[target]?.command;
    expect(attempted?.commandId).toBe(confirmed ? "send-once" : command.mock.calls[0]![2]);
    const recover = vi.fn(async () => challenge(attempted!.commandId));
    host.recoverReceipt = recover;
    await act(async () => {
      await hook.result.current.submit();
    });
    expect(recover).toHaveBeenCalledWith(attempted, undefined, scope);
    expect(review.confirm).toHaveBeenCalledTimes(confirmed ? 1 : 0);
    expect(command).toHaveBeenCalledTimes(confirmed ? 2 : 1);
    expect(accepted).not.toHaveBeenCalled();
    expect(ui.getState().drafts[target]).toBe(text);
    expect(ui.getState().draftMaterials[target]).toEqual([material]);
    expect(ui.getState().submissions[target]).toBeUndefined();
  });
});
