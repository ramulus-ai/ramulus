import {
  CommandOutcomeUnknownError,
  createClientCacheStorage,
  type HostClient,
  HostRequestError,
} from "@ramulus/client";
import type { ExecutorInfo } from "@ramulus/core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { ShellApi } from "../../shell/api.ts";
import { bindingActions } from "./binding-actions.ts";

function actions(supported = true) {
  const preview = {
    executor: "codex",
    action: "bind",
    status: "preview",
    version: "a".repeat(64),
    reviewProtocol: 1,
    binding: null,
    inherited: null,
  };
  const review = vi.fn().mockResolvedValue(preview);
  const recoverReview = vi.fn().mockResolvedValue({
    ...preview,
    status: "applied",
    binding: { id: "b", updatedAt: 44 },
  });
  const targetClient = { bindings: { review, recoverReview } } as unknown as HostClient;
  const host = { id: "owner", dataEpoch: "one" };
  const confirm = vi.fn().mockResolvedValue(true);
  const toast = vi.fn();
  const dialog = vi.fn();
  const executors = [
    { id: "codex", name: "Codex", accountRoutingVersion: 1, accountLifecycle: { reviewedBindings: supported } },
  ] as unknown as ExecutorInfo[];
  const cache = createClientCacheStorage({ disableIdb: true });
  onTestFinished(() => cache.close());
  const api = {
    host: {
      cache,
      scopeForResource: () => ({ hostId: host.id, dataEpoch: host.dataEpoch }),
      client: targetClient,
      getState: () => ({ host, connection: "live", executors }),
    },
    overlays: { confirm, dialog, toast },
    t: (key: string) => key,
  } as unknown as ShellApi;
  const context = {
    api,
    targetClient,
    executors,
    bindings: [],
    profiles: [],
    credentials: [],
    pools: [],
    projects: [],
    workspaces: [],
  };
  const scope = { kind: "workspace" as const, workspaceId: "work", label: "Workspace" };
  const change = () =>
    bindingActions(context).change("codex", scope, { kind: "isolated_profile", profileId: "profile" });
  return { change, host, review, recoverReview, confirm, dialog, toast, preview, context };
}

describe("account binding actions", () => {
  it("reports a definite conflict without retry and drops differences after an authority change", async () => {
    const conflict = new HostRequestError(409, "command_conflict", "synthetic-value", undefined, {
      kind: "binding_review_conflict",
      reason: "version",
      baseline: "preview",
      changes: [{ field: "httpsProxy", before: "set", current: "set" }],
    });
    const { change, review, confirm, dialog, preview, toast } = actions();
    review.mockResolvedValueOnce(preview).mockRejectedValueOnce(conflict);
    await change();
    expect(review).toHaveBeenCalledTimes(2);
    expect(confirm).toHaveBeenCalledOnce();
    expect(dialog).toHaveBeenCalledWith(expect.any(Function), { title: "accountAction.conflict.version" });
    const lines = JSON.stringify(dialog.mock.calls[0]![0]());
    expect(lines).toContain("accountAction.conflict.changed");
    expect(lines).not.toContain("synthetic-value");
    expect(toast).not.toHaveBeenCalled();
    confirm.mockResolvedValueOnce(false);
    await change();
    expect(review).toHaveBeenCalledTimes(3);
    expect(confirm).toHaveBeenCalledTimes(2);

    const replaced = actions();
    replaced.review.mockImplementationOnce(async () => {
      replaced.host.dataEpoch = "other";
      throw conflict;
    });
    await replaced.change();
    expect(replaced.dialog).not.toHaveBeenCalled();
    expect(replaced.toast).toHaveBeenCalledWith("accountChoice.drift", { kind: "err" });
  });

  it("compares undo with the saved revision and never submits a rejected inverse preview", async () => {
    const { change, review, dialog, toast, preview } = actions();
    review
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({
        ...preview,
        status: "applied",
        binding: { id: "binding", updatedAt: 44 },
      })
      .mockRejectedValueOnce(
        new HostRequestError(409, "command_conflict", "conflict", undefined, {
          kind: "binding_review_conflict",
          reason: "revision",
          baseline: "revision",
          changes: [{ field: "authentication", before: "isolated_profile", current: "native_account" }],
        }),
      );
    await change();
    toast.mock.calls.at(-1)![1].action.run();
    await vi.waitFor(() => expect(dialog).toHaveBeenCalledOnce());
    expect(JSON.stringify(dialog.mock.calls[0]![0]())).toContain("accountAction.conflict.revisionHeader");
    expect(review).toHaveBeenCalledTimes(3);
    expect(review).toHaveBeenLastCalledWith({ action: "unbind", id: "binding", expectedRevision: 44 });
  });

  it("blocks unsupported Hosts and a change of authority while confirming", async () => {
    const old = actions(false);
    await old.change();
    expect(old.review).not.toHaveBeenCalled();
    expect(old.toast).toHaveBeenCalledWith("accountChoice.upgrade", { kind: "err" });
    const edited = actions();
    edited.confirm.mockImplementationOnce(async () => {
      edited.host.dataEpoch = "different";
      return true;
    });
    await edited.change();
    expect(edited.review).toHaveBeenCalledOnce();
    expect(edited.toast).toHaveBeenCalledWith("accountChoice.drift", { kind: "err" });
    const downgraded = actions();
    downgraded.confirm.mockImplementationOnce(async () => {
      downgraded.context.executors[0] = actions(false).context.executors[0]!;
      return true;
    });
    await downgraded.change();
    expect(downgraded.review).toHaveBeenCalledOnce();
    expect(downgraded.toast).toHaveBeenLastCalledWith("accountChoice.upgrade", { kind: "err" });
  });

  it("uses the selected Host and grant even without a workspace and isolates replaced grants", async () => {
    const { context, change, host, preview, review, recoverReview, toast } = actions();
    const source = {
      key: "secondary",
      reference: "original",
      enabled: true,
      local: false,
      capabilities: ["admin"],
      connection: "live",
    };
    const scopeForResource = vi.fn((id?: string) =>
      id === "secondary~codex"
        ? { hostId: host.id, dataEpoch: host.dataEpoch, grantId: source.reference }
        : { hostId: "primary", dataEpoch: "one" },
    );
    const state = { host, connection: "live", executors: context.executors };
    const cache = createClientCacheStorage({ disableIdb: true });
    onTestFinished(() => cache.close());
    Object.assign(context.api.host, {
      cache,
      getState: () => ({ hostSources: [source], workspaces: [] }),
      scopeForResource,
      directory: {
        clientForHost: () => context.targetClient,
        hostState: () => state,
        executors: () => [{ id: "secondary~codex" }],
      },
    });
    review.mockResolvedValueOnce(preview).mockImplementationOnce(async (_request, _signal, commandId) => {
      throw new CommandOutcomeUnknownError(commandId, null);
    });
    await change();
    expect(scopeForResource).toHaveBeenCalledWith("secondary~codex");
    const original = bindingActions(context);
    const [receipt] = original.receipts!.snapshot();
    expect(receipt?.commandId).toMatch(/^account-c-/);
    expect(receipt?.commandId).toBe(review.mock.calls[1]?.[2]);
    source.reference = "replacement";
    const replaced = bindingActions(context);
    await replaced.restore();
    expect(replaced.receipts!.snapshot()).toEqual([]);
    await original.check(receipt!);
    expect(recoverReview).not.toHaveBeenCalled();
    expect(toast).toHaveBeenLastCalledWith("accountAction.checkChange", expect.objectContaining({ kind: "err" }));
    expect(review).toHaveBeenCalledTimes(2);
  });

  it("offers the digest-only receipt action for native bindings without exposing the target", async () => {
    const { context, review, toast, preview } = actions();
    const check = vi.fn().mockResolvedValue(undefined);
    delete context.targetClient.bindings!.recoverReview;
    context.targetClient.bindings!.confirmReview = check;
    review.mockResolvedValueOnce(preview).mockRejectedValueOnce(new CommandOutcomeUnknownError("lost", null));
    await bindingActions(context).change(
      "codex",
      { kind: "executor_default" },
      { kind: "native_account", accountId: "native-test-account" },
    );
    expect(toast).toHaveBeenLastCalledWith("accountAction.checkChange", {
      kind: "err",
      action: { label: "accountAction.checkReceipt", run: expect.any(Function) },
    });
    toast.mock.calls.at(-1)![1].action.run();
    await vi.waitFor(() => expect(toast).toHaveBeenLastCalledWith("accountAction.confirmed", { kind: "ok" }));
    const commandId = review.mock.calls[1]![2];
    expect(commandId).toMatch(/^account-c-/);
    expect(check).toHaveBeenCalledTimes(1);
    expect(check).toHaveBeenCalledWith(
      commandId,
      expect.objectContaining({
        commandId,
        action: "bind",
        version: preview.version,
        digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      }),
    );
    expect(JSON.stringify(check.mock.calls)).not.toContain("native-test-account");
    expect(review).toHaveBeenCalledTimes(2);
  });

  it("offers a localized receipt check after a lost reply and undo only after confirmation", async () => {
    const { change, review, recoverReview, host, toast, preview } = actions();
    review.mockResolvedValueOnce(preview).mockRejectedValueOnce(new CommandOutcomeUnknownError("account-id", null));
    await change();
    expect(toast).toHaveBeenLastCalledWith("accountAction.checkChange", {
      kind: "err",
      action: { label: "accountAction.checkReceipt", run: expect.any(Function) },
    });
    const check = toast.mock.calls.at(-1)![1].action.run;
    host.dataEpoch = "different";
    check();
    await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(2));
    expect(recoverReview).not.toHaveBeenCalled();
    host.dataEpoch = "one";
    await change();
    expect(review).toHaveBeenCalledTimes(2);
    toast.mock.calls.at(-1)![1].action.run();
    await vi.waitFor(() =>
      expect(toast).toHaveBeenLastCalledWith("accountAction.confirmed", {
        kind: "ok",
        action: { label: "common.undo", run: expect.any(Function) },
      }),
    );
    const commandId = review.mock.calls[1]?.[2];
    expect(commandId).toMatch(/^account-c-/);
    expect(recoverReview).toHaveBeenCalledWith(commandId, {
      action: "bind",
      input: {
        executor: "codex",
        scope: { kind: "workspace", workspaceId: "work" },
        target: { kind: "isolated_profile", profileId: "profile" },
        expectedRevision: null,
      },
      version: preview.version,
    });
    expect(review).toHaveBeenCalledTimes(2);
    review
      .mockResolvedValueOnce({ ...preview, action: "unbind" })
      .mockResolvedValueOnce({ ...preview, action: "unbind", status: "applied" });
    toast.mock.calls.at(-1)![1].action.run();
    await vi.waitFor(() =>
      expect(review).toHaveBeenLastCalledWith(
        {
          action: "unbind",
          id: "b",
          expectedRevision: 44,
          version: preview.version,
        },
        undefined,
        expect.stringMatching(/^account-c-/),
      ),
    );
    expect(review.mock.calls[3]?.[2]).not.toBe(commandId);
  });
});
