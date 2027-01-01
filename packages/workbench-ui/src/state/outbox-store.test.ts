// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { answerRequest } from "../workbench/answer.ts";
import { checkAnswerReceipt, OUTBOX_STORAGE_KEY, outboxStore } from "./outbox-store.ts";

beforeEach(() => {
  localStorage.clear();
  outboxStore.getState().clearAll();
});

afterEach(() => {
  localStorage.clear();
  outboxStore.getState().clearAll();
});

describe("outboxStore (offline send queue)", () => {
  it("keeps the submitted upload order across reload and rejects a late upload for the old attempt", () => {
    const box = outboxStore.getState();
    const files = ["first", "second"].map((name) => ({ kind: "file" as const, name, mime: "text/plain" }));
    const refs = files.map((file) => ({ ...file, id: file.name, size: 1, sha256: "a".repeat(64) }));
    const { id, agentId } = box.enqueue({
      agentId: "original",
      text: "",
      mentions: [],
      pendingBlobs: files.map((file) => ({ ...file, workspaceId: "workspace", blobKey: file.name })),
    });
    box.setMessageStatus(agentId, id, "sending", undefined, "host|epoch|grant");
    const sending = box.listForAgent(agentId)[0]!;
    expect(box.recordUploads(sending, refs.slice(1))).toBeNull();
    const setItem = vi.fn(() => {
      throw new Error("full");
    });
    vi.stubGlobal("localStorage", { setItem });
    try {
      expect(() => box.recordUploads(sending, refs)).toThrow("full");
      expect(setItem).toHaveBeenCalledOnce();
      expect(box.listForAgent(agentId)[0]).toBe(sending);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(box.recordUploads(sending, refs)).toMatchObject({ uploadedAttachments: refs });
    box.reloadFromStorage();
    expect(box.recordUploads(sending, [...refs].reverse())).toBeNull();
    expect(box.listForAgent(agentId)).toMatchObject([
      {
        id,
        status: "unconfirmed",
        scopeKey: "host|epoch|grant",
        uploadedAttachments: refs,
      },
    ]);
  });

  it("allows a fresh answer only after a definitive rejection of the interrupted command", async () => {
    const input = {
      agentId: "agent-1",
      requestId: "permission",
      answer: { kind: "permission" as const, optionId: "deny" },
    };
    const command = vi.fn().mockRejectedValueOnce(Error("offline")).mockResolvedValue({ status: "accepted" });
    const recoverReceipt = vi
      .fn()
      .mockResolvedValueOnce({ status: "rejected", error: { code: "outcome_unknown" } })
      .mockResolvedValueOnce({ status: "rejected", error: { code: "invalid_input" } });
    const api = {
      host: {
        command,
        recoverReceipt,
        scopeForResource: () => ({ hostId: "host", dataEpoch: "epoch", grantId: "grant" }),
        connectionForWorkspace: () => "live",
      },
      platform: { desktop: { windows: {} } },
      t: (key: string) => key,
      ui: { getState: () => ({ transferring: false }) },
    } as unknown as Parameters<typeof answerRequest>[0];
    const answer = () => outboxStore.getState().listAnswersForAgent(input.agentId)[0]!;
    await answerRequest(api, input, "Permission", "first");
    expect(await checkAnswerReceipt(api.host, answer(), "missing")).toBe(false);
    await answerRequest(api, input, "Permission", "duplicate");
    expect(command).toHaveBeenCalledTimes(1);
    expect(await checkAnswerReceipt(api.host, answer(), "missing")).toBe("rejected");
    expect(answer()).toBeUndefined();
    await answerRequest(api, input, "Permission", "fresh");
    expect(command).toHaveBeenCalledTimes(2);
    expect(command).toHaveBeenLastCalledWith("agent.answer", input, "fresh");
  });
  it("persists a desktop answer before sending and only checks that receipt after a disconnect", async () => {
    const input = { agentId: "agent-1", requestId: "question-1", answer: { kind: "question" as const, answers: null } };
    let persistedAtSend: unknown;
    const command = vi.fn(async () => {
      persistedAtSend = JSON.parse(localStorage.getItem(`${OUTBOX_STORAGE_KEY}.answers`)!)["agent-1"][0];
      throw new Error("offline");
    });
    let grantId = "original";
    const recoverReceipt = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce({ status: "accepted" });
    const api = {
      host: {
        command,
        recoverReceipt,
        scopeForResource: () => ({ hostId: "host", dataEpoch: "epoch", grantId }),
        connectionForWorkspace: () => "live",
      },
      platform: { desktop: { windows: {} } },
      t: (key: string) => key,
      ui: { getState: () => ({ transferring: false }) },
    } as unknown as Parameters<typeof answerRequest>[0];
    await answerRequest(api, input, "Question", "c-original");
    expect(command).toHaveBeenCalledWith("agent.answer", input, "c-original");
    expect(persistedAtSend).toMatchObject({ id: "c-original", status: "sending", receiptOnly: true });
    outboxStore.getState().reloadFromStorage();
    const answer = () => outboxStore.getState().listAnswersForAgent(input.agentId)[0]!;
    expect(answer()).toMatchObject({ status: "queued", receiptOnly: true, ...input });
    grantId = "replacement";
    expect(await checkAnswerReceipt(api.host, answer(), "missing")).toBe(false);
    expect(recoverReceipt).not.toHaveBeenCalled();
    grantId = "original";
    expect(await checkAnswerReceipt(api.host, answer(), "missing")).toBe(false);
    expect(answer()).toMatchObject({ status: "failed", error: "missing" });
    await answerRequest(api, input, "Question", "c-duplicate");
    expect(command).toHaveBeenCalledTimes(1);
    expect(await checkAnswerReceipt(api.host, answer(), "missing")).toBe(true);
    expect(recoverReceipt).toHaveBeenLastCalledWith({ type: "agent.answer", commandId: "c-original", ...input });
    expect(answer()).toBeUndefined();
  });
  it("enqueues idempotent messages per agent and persists them under ramulus.outbox.v1", () => {
    const first = outboxStore.getState().enqueue({
      agentId: "agent-1",
      text: "Check offline retry",
      mentions: [{ kind: "file", ref: "src/app.ts", label: "app.ts" }],
    });
    const second = outboxStore.getState().enqueue({
      id: "c-fixed-id",
      agentId: "agent-1",
      text: "Second queued prompt",
      mentions: [],
      mode: "steer",
    });
    outboxStore.getState().enqueue({
      agentId: "agent-2",
      text: "Other agent prompt",
      mentions: [],
    });

    expect(first.id).toMatch(/^c-/);
    expect(first.status).toBe("queued");
    expect(second.id).toBe("c-fixed-id");
    expect(outboxStore.getState().listForAgent("agent-1")).toHaveLength(2);
    expect(outboxStore.getState().listForAgent("agent-2")).toHaveLength(1);

    const raw = localStorage.getItem(OUTBOX_STORAGE_KEY);
    expect(raw).toBeTruthy();
    const parsed = JSON.parse(raw!);
    expect(parsed["agent-1"]).toHaveLength(2);
    expect(parsed["agent-1"][1].id).toBe("c-fixed-id");
  });

  it.each([
    { status: "sending" },
    { status: "checking" },
    { status: "queued", syncedDraftRevision: 41 },
    { status: "queued", checkReceipt: true },
  ])("restores $status attempts for receipt lookup with the same command ID and authority", (previous) => {
    const m1 = outboxStore.getState().enqueue({
      id: "c-inflight-1",
      agentId: "agent-1",
      text: "In-flight when tab closed",
      mentions: [],
    });
    const m2 = outboxStore.getState().enqueue({
      id: "c-failed-2",
      agentId: "agent-1",
      text: "Rejected message",
      mentions: [],
    });

    outboxStore.getState().setMessageStatus("agent-1", m1.id, "sending", undefined, "host|epoch|grant");
    outboxStore.getState().setMessageStatus("agent-1", m2.id, "failed", "Workspace is read-only");
    expect(
      outboxStore
        .getState()
        .listForAgent("agent-1")
        .map((m) => m.status),
    ).toEqual(["sending", "failed"]);

    const stored = JSON.parse(localStorage.getItem(OUTBOX_STORAGE_KEY)!);
    Object.assign(stored["agent-1"][0], previous);
    localStorage.setItem(OUTBOX_STORAGE_KEY, JSON.stringify(stored));
    outboxStore.getState().reloadFromStorage();
    const reloaded = outboxStore.getState().listForAgent("agent-1");
    expect(reloaded).toHaveLength(2);
    expect(reloaded[0]).toMatchObject({
      id: "c-inflight-1",
      status: "unconfirmed",
      error: null,
      scopeKey: "host|epoch|grant",
    });
    expect(reloaded[0]).not.toHaveProperty("syncedDraftRevision");
    expect(reloaded[1]).toMatchObject({
      id: "c-failed-2",
      status: "failed",
      error: "Workspace is read-only",
    });
  });

  it.each([
    { status: "queued", resendOf: { turnId: "failed", accountRevision: null } },
    { status: "failed", accountTransferConsent: { reviewCommandId: "original" } },
  ])("restores guarded $status sends as receipt-only", (previous) => {
    const row = { id: "c-original", agentId: "agent-1", text: "Reviewed", mentions: [], ...previous };
    localStorage.setItem(OUTBOX_STORAGE_KEY, JSON.stringify({ "agent-1": [row] }));
    outboxStore.getState().reloadFromStorage();
    expect(outboxStore.getState().listForAgent("agent-1")).toMatchObject([{ ...row, status: "unconfirmed" }]);
  });

  it("never restores incomplete review data as an ordinary send", () => {
    const row = { agentId: "agent-1", text: "Reviewed", mentions: [], status: "queued" };
    localStorage.setItem(
      OUTBOX_STORAGE_KEY,
      JSON.stringify({
        "agent-1": [
          { ...row, id: "missing-revision", resendOf: { turnId: "failed" } },
          { ...row, id: "missing-review", accountTransferConsent: {} },
        ],
      }),
    );
    outboxStore.getState().reloadFromStorage();
    expect(outboxStore.getState().listForAgent("agent-1")).toEqual([]);
  });

  it("supports explicit retry and cancellation and removes empty storage cleanly", () => {
    const item = outboxStore.getState().enqueue({
      id: "c-retry-1",
      agentId: "agent-1",
      text: "Retry me",
      mentions: [],
    });
    outboxStore.getState().setMessageStatus("agent-1", item.id, "failed", "Temporary error");
    expect(outboxStore.getState().listForAgent("agent-1")[0]?.status).toBe("failed");

    outboxStore.getState().setMessageStatus("agent-1", item.id, "queued");
    expect(outboxStore.getState().listForAgent("agent-1")[0]).toMatchObject({
      id: "c-retry-1",
      status: "queued",
      error: null,
    });

    outboxStore.getState().remove("agent-1", item.id);
    expect(outboxStore.getState().listForAgent("agent-1")).toHaveLength(0);
    expect(localStorage.getItem(OUTBOX_STORAGE_KEY)).toBeNull();
  });

  it("handles corrupt localStorage gracefully without throwing", () => {
    localStorage.setItem(OUTBOX_STORAGE_KEY, "{not-valid-json");
    expect(() => outboxStore.getState().reloadFromStorage()).not.toThrow();
    expect(outboxStore.getState().listForAgent("agent-1")).toEqual([]);
  });

  it("queues idempotent offline agent.answer replies, deduplicates by requestId, and recovers across reloads", () => {
    const a1 = outboxStore.getState().enqueueAnswer({
      id: "c-ans-1",
      agentId: "agent-1",
      requestId: "req-1",
      answer: { kind: "permission", optionId: "allow_once" },
      summaryLabel: "Allow once",
    });
    expect(a1.id).toBe("c-ans-1");
    expect(outboxStore.getState().listAnswersForAgent("agent-1")).toHaveLength(1);

    // Updating choice for the same requestId replaces the queued answer cleanly.
    outboxStore.getState().enqueueAnswer({
      id: "c-ans-2",
      agentId: "agent-1",
      requestId: "req-1",
      answer: { kind: "permission", optionId: "reject_once" },
      summaryLabel: "Reject",
    });
    expect(outboxStore.getState().listAnswersForAgent("agent-1")).toHaveLength(1);
    expect(outboxStore.getState().listAnswersForAgent("agent-1")[0]?.id).toBe("c-ans-2");

    // Interrupted `sending` state recovers back to `queued` with original commandId on reload.
    outboxStore.getState().markAnswerSending("agent-1", "c-ans-2");
    outboxStore.getState().reloadFromStorage();
    expect(outboxStore.getState().listAnswersForAgent("agent-1")[0]).toMatchObject({
      id: "c-ans-2",
      requestId: "req-1",
      status: "queued",
      summaryLabel: "Reject",
      receiptOnly: true,
    });

    outboxStore.getState().removeAnswer("agent-1", "c-ans-2");
    expect(outboxStore.getState().listAnswersForAgent("agent-1")).toHaveLength(0);
    expect(localStorage.getItem(`${OUTBOX_STORAGE_KEY}.answers`)).toBeNull();
  });
});
