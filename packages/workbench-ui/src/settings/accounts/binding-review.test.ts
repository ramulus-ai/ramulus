import {
  accountReviewDigest,
  type ClientCacheStorage,
  CommandOutcomeUnknownError,
  createClientCacheStorage,
  type ExecutorBindingsClient,
  HostRequestError,
} from "@ramulus/client";
import type { AccountChange, ExecutorBinding } from "@ramulus/core";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { bindingReviews, PendingBindingReview, reviewBindingChange } from "./binding-review.ts";

const before: ExecutorBinding = {
  id: "project-default",
  executor: "codex",
  scope: { kind: "project", projectId: "p" },
  target: { kind: "isolated_profile", profileId: "profile" },
  updatedAt: 10,
  customBinary: "/custom/binary",
  envOverrides: { HTTPS_PROXY: "synthetic-proxy" },
};
const preview = { status: "preview", reviewProtocol: 1, version: "1".repeat(64) };
async function withJournal(client: ExecutorBindingsClient) {
  const cache = createClientCacheStorage({ disableIdb: true });
  onTestFinished(() => cache.close());
  await bindingReviews(client, "").restore(cache, { hostId: "owner", dataEpoch: "one" }, () => {});
  return client;
}
const edit = async (review: ReturnType<typeof vi.fn>, confirm = vi.fn().mockResolvedValue(true)) =>
  reviewBindingChange(
    await withJournal({ review, recoverReview: vi.fn() } as unknown as ExecutorBindingsClient),
    before.executor,
    before.scope,
    before,
    null,
    confirm,
  );

describe("reviewed authentication defaults", () => {
  it("blocks a write without registration and only retries the original review after storage is restored", async () => {
    const review = vi.fn().mockResolvedValueOnce(preview).mockResolvedValueOnce(applied);
    const client = { review, recoverReview: vi.fn() } as unknown as ExecutorBindingsClient;
    const confirm = vi.fn().mockResolvedValue(true);
    const change = () => reviewBindingChange(client, before.executor, before.scope, before, null, confirm);
    await expect(change()).rejects.toMatchObject({ code: "account_review_storage" });
    expect(review).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    await withJournal(client);
    await expect(change()).resolves.toMatchObject({ undo: expect.any(Function) });
    expect(review).toHaveBeenCalledTimes(2);
    expect(review.mock.calls[1]?.[2]).toMatch(/^account-c-/);
  });

  it("previews and undoes with the committed revision, without copying launch values", async () => {
    const review = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({
        ...preview,
        executor: before.executor,
        action: "unbind",
        status: "applied",
        binding: { id: before.id, updatedAt: 11, inheritAuth: true },
      })
      .mockResolvedValueOnce({ ...preview, version: "2".repeat(64) })
      .mockRejectedValueOnce(new HostRequestError(409, "command_conflict", "concurrent edit"));
    const saved = await edit(review);
    const change = { action: "unbind", id: before.id, expectedRevision: 10 };
    expect(review.mock.calls).toEqual([
      [change],
      [{ ...change, version: preview.version }, undefined, expect.stringMatching(/^account-c-/)],
    ]);
    expect(saved?.bindingRevision).toBe(11);
    await expect(saved!.undo!()).rejects.toThrow("concurrent edit");
    const inverse = {
      action: "bind",
      input: { executor: before.executor, scope: before.scope, target: before.target, expectedRevision: 11 },
    };
    expect(review.mock.calls.slice(2)).toEqual([
      [inverse],
      [{ ...inverse, version: "2".repeat(64) }, undefined, expect.stringMatching(/^account-c-/)],
    ]);
    expect(JSON.stringify(review.mock.calls)).not.toMatch(/custom\/binary|synthetic-proxy/);
  });

  it("does not apply on cancellation, unchanged review or unsupported receipt protocol", async () => {
    const cancel = vi.fn().mockResolvedValue(false);
    const review = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({ ...preview, status: "unchanged" })
      .mockResolvedValueOnce({ ...preview, reviewProtocol: undefined });
    expect(await edit(review, cancel)).toBeUndefined();
    expect(await edit(review, cancel)).toEqual({ undo: null });
    await expect(edit(review, cancel)).rejects.toMatchObject({ code: "account_review_unsupported" });
    expect(cancel).toHaveBeenCalledOnce();
    expect(review).toHaveBeenCalledTimes(3);
  });

  it("recovers only the original versioned request, including a lost undo response", async () => {
    const review = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockRejectedValueOnce(new CommandOutcomeUnknownError("account-change", null))
      .mockResolvedValueOnce({ ...preview, version: "2".repeat(64) })
      .mockRejectedValueOnce(new CommandOutcomeUnknownError("account-undo", null));
    const receipt = {
      ...preview,
      executor: before.executor,
      action: "unbind",
      status: "applied",
      binding: { id: before.id, updatedAt: 11, inheritAuth: true },
    };
    const recoverReview = vi
      .fn()
      .mockResolvedValueOnce({ ...receipt, version: "3".repeat(64) })
      .mockResolvedValueOnce(receipt)
      .mockResolvedValueOnce({ ...receipt, action: "bind", version: "2".repeat(64) });
    const client = await withJournal({ review, recoverReview } as unknown as ExecutorBindingsClient);
    const change = () => reviewBindingChange(client, before.executor, before.scope, before, null, async () => true);
    const pending = await change().catch((error: unknown) => error);
    if (!(pending instanceof PendingBindingReview)) throw new Error("Missing pending change");
    await expect(pending.recover()).rejects.toBe(pending);
    await expect(change()).rejects.toBe(pending);
    expect(review).toHaveBeenCalledTimes(2);
    const [confirmed] = await Promise.all([pending.recover(), pending.recover()]);
    expect(recoverReview.mock.calls).toEqual([
      [review.mock.calls[1]![2], review.mock.calls[1]![0]],
      [review.mock.calls[1]![2], review.mock.calls[1]![0]],
    ]);
    const undo = confirmed.undo!();
    expect(confirmed.undo!()).toBe(undo);
    const uncertain = await undo.catch((error: unknown) => error);
    if (!(uncertain instanceof PendingBindingReview)) throw new Error("Missing pending undo");
    await expect(uncertain.recover()).resolves.toEqual({ undo: null });
    expect(review.mock.calls[3]![2]).toMatch(/^account-c-/);
    expect(review.mock.calls[3]![2]).not.toBe(review.mock.calls[1]![2]);
    expect(recoverReview).toHaveBeenLastCalledWith(review.mock.calls[3]![2], {
      action: "bind",
      input: { executor: before.executor, scope: before.scope, target: before.target, expectedRevision: 11 },
      version: "2".repeat(64),
    });
    expect(review).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(recoverReview.mock.calls)).not.toMatch(/custom\/binary|synthetic-proxy/);
  });

  it("recovers after reopening only in the original grant and preserves the serialized proposal", async () => {
    const cache = createClientCacheStorage({ disableIdb: true });
    onTestFinished(() => cache.close());
    const put = vi.fn(cache.putKnowledge!);
    cache.putKnowledge = put;
    const partition = { hostId: "owner", dataEpoch: "one", grantId: "a" };
    const review = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockRejectedValueOnce(new CommandOutcomeUnknownError("account-lost", null));
    const client = { review, recoverReview: vi.fn() } as unknown as ExecutorBindingsClient;
    const live = bindingReviews(client, "original");
    await live.restore(cache, partition, () => {});
    const target = { kind: "account_pool" as const, poolId: "pool" };
    await expect(
      reviewBindingChange(
        client,
        before.executor,
        before.scope,
        before,
        target,
        async () => true,
        () => {},
        "original",
      ),
    ).rejects.toBeInstanceOf(PendingBindingReview);
    const saved = put.mock.calls[0]!;
    expect(JSON.stringify(saved[2])).not.toMatch(/custom\/binary|synthetic-proxy/);
    const record = (saved[2] as unknown[])[0];
    await cache.putKnowledge!(partition, saved[1], [null, {}, { commandId: "bad/path" }, record]);
    const recoverReview = vi
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue({
        ...preview,
        executor: before.executor,
        action: "bind",
        status: "applied",
        binding: { id: before.id, updatedAt: 11 },
      });
    const reopen = () => bindingReviews({ review, recoverReview } as unknown as ExecutorBindingsClient, "original");
    for (const changed of [{ grantId: "b" }, { dataEpoch: "two" }, { hostId: "another" }]) {
      const other = reopen();
      await other.restore(cache, { ...partition, ...changed }, () => {});
      expect(other.snapshot()).toEqual([]);
    }
    const restored = reopen();
    await restored.restore(cache, partition, () => {});
    const [pending] = restored.snapshot();
    expect(restored.snapshot()).toHaveLength(1);
    expect(recoverReview).not.toHaveBeenCalled();
    await expect(pending!.recover()).rejects.toBe(pending);
    expect(restored.snapshot()).toEqual([pending]);
    await expect(pending!.recover()).resolves.toEqual({ undo: null });
    expect(recoverReview).toHaveBeenLastCalledWith(review.mock.calls[1]![2], review.mock.calls[1]![0]);
    expect(JSON.stringify(recoverReview.mock.calls[1]![1])).toBe(JSON.stringify(review.mock.calls[1]![0]));
    expect(review).toHaveBeenCalledTimes(2);
    expect(restored.snapshot()).toEqual([]);
    const again = reopen();
    await again.restore(cache, partition, () => {});
    expect(again.snapshot()).toEqual([]);
  });

  it("drops pending lookups and disables old undo callbacks on a matching authorization purge", async () => {
    const cache = createClientCacheStorage({ disableIdb: true });
    onTestFinished(() => cache.close());
    const partition = { hostId: "owner", dataEpoch: "one", grantId: "a" };
    const review = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({ ...preview, status: "applied", executor: before.executor, action: "unbind" })
      .mockResolvedValueOnce(preview)
      .mockRejectedValueOnce(new CommandOutcomeUnknownError("account-lost", null));
    const recoverReview = vi.fn();
    const client = { review, recoverReview } as unknown as ExecutorBindingsClient;
    const live = bindingReviews(client, "");
    await live.restore(cache, partition, () => {});
    const saved = await reviewBindingChange(client, before.executor, before.scope, before, null, async () => true);
    await expect(
      reviewBindingChange(
        client,
        before.executor,
        { kind: "executor_default" },
        undefined,
        { kind: "account_pool", poolId: "pool" },
        async () => true,
      ),
    ).rejects.toBeInstanceOf(PendingBindingReview);
    await cache.purgeScope({ ...partition, grantId: "b" });
    expect(live.snapshot()).toHaveLength(1);
    const [pending] = live.snapshot();
    await cache.purgeScope(partition);
    expect(live.snapshot()).toEqual([]);
    await expect(pending!.recover()).rejects.toBe(pending);
    expect(recoverReview).not.toHaveBeenCalled();
    await expect(saved!.undo!()).rejects.toMatchObject({ code: "account_authority_changed" });
    expect(review).toHaveBeenCalledTimes(4);
  });

  it("does not submit a native identity without receipt verification support", async () => {
    const cache = createClientCacheStorage({ disableIdb: true });
    onTestFinished(() => cache.close());
    const put = vi.fn(cache.putKnowledge!);
    cache.putKnowledge = put;
    const review = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockRejectedValueOnce(new CommandOutcomeUnknownError("account-native", null));
    const client = { review } as unknown as ExecutorBindingsClient;
    const live = bindingReviews(client, "");
    await live.restore(cache, { hostId: "owner", dataEpoch: "one" }, () => {});
    await expect(
      reviewBindingChange(
        client,
        before.executor,
        before.scope,
        before,
        {
          kind: "native_account",
          accountId: "private-identity",
        },
        async () => true,
      ),
    ).rejects.toMatchObject({ code: "account_review_unsupported" });
    expect(review).toHaveBeenCalledTimes(1);
    expect(live.snapshot()).toHaveLength(0);
    expect(put).not.toHaveBeenCalled();
    expect(JSON.stringify(put.mock.calls)).not.toContain("private-identity");
  });

  it("registers native identity changes before writing without storing the selected identity", async () => {
    const cache = createClientCacheStorage({ disableIdb: true });
    onTestFinished(() => cache.close());
    const put = vi.fn(cache.putKnowledge!);
    cache.putKnowledge = put;
    const scope = { hostId: "owner", dataEpoch: "one", grantId: "a" };
    const confirmReview = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    const review = vi
      .fn()
      .mockResolvedValueOnce(preview)
      .mockImplementationOnce(async (_request, _signal, commandId) => {
        expect(put).toHaveBeenCalledTimes(1);
        throw new CommandOutcomeUnknownError(commandId, null);
      });
    const open = async (client: unknown) => {
      const reviews = bindingReviews(client as ExecutorBindingsClient, "a");
      await reviews.restore(cache, scope, () => {});
      return reviews;
    };
    const client = { review, confirmReview } as unknown as ExecutorBindingsClient;
    await open(client);
    await expect(
      reviewBindingChange(
        client,
        before.executor,
        before.scope,
        before,
        { kind: "native_account", accountId: "sensitive-id" },
        async () => true,
        () => {},
        "a",
      ),
    ).rejects.toBeInstanceOf(PendingBindingReview);
    const [request, , id] = review.mock.calls[1]!;
    expect(id).toMatch(/^account-c-/);
    expect(JSON.stringify(put.mock.calls)).not.toMatch(/sensitive-id|accountId|custom.binary|synthetic-proxy/);
    const restored = await open({ review, confirmReview });
    const [item] = restored.snapshot();
    expect(item?.record).toMatchObject({
      commandId: id,
      digest: await accountReviewDigest(request),
      action: "bind",
      scope: before.scope,
    });
    expect(confirmReview).not.toHaveBeenCalled();
    await expect(item!.recover()).rejects.toBe(item);
    await expect(item!.recover()).resolves.toEqual({ undo: null });
    expect((await open({ review, confirmReview })).snapshot()).toEqual([]);
    expect(confirmReview).toHaveBeenCalledTimes(2);
    expect(review).toHaveBeenCalledTimes(2);
  });

  it.each(["updatePool", "removePool"] as const)(
    "restores only the original %s verification after a tab closes",
    async (action) => {
      const cache = createClientCacheStorage({ disableIdb: true });
      onTestFinished(() => cache.close());
      const put = vi.fn(cache.putKnowledge!);
      cache.putKnowledge = put;
      const confirmReview = vi.fn().mockResolvedValue(undefined);
      const review = vi.fn();
      const open = async (grantId = "owner") => {
        const live = bindingReviews({ review, confirmReview } as unknown as ExecutorBindingsClient, "local");
        await live.restore(cache, { hostId: "owner", dataEpoch: "one", grantId }, () => {});
        return live;
      };
      const first = await open();
      const other = await open();
      const input =
        action === "updatePool"
          ? {
              action,
              id: "pool",
              version: preview.version,
              input: { name: "Private name", autoSwitchOnRateLimit: true },
            }
          : { action, id: "pool", version: preview.version };
      const stored = await first.reservePool(input, "codex", () => {});
      expect(stored?.digest).toBe(await accountReviewDigest(input));
      expect(JSON.stringify(put.mock.calls)).not.toMatch(/Private name|autoSwitchOnRateLimit|members/);
      await expect(other.reservePool(input, "codex", () => {})).rejects.toMatchObject({ code: "command_conflict" });
      expect((await open("another")).poolSnapshot()).toEqual([]);
      const reopened = await open();
      const [item] = reopened.poolSnapshot();
      expect(item?.poolId).toBe("pool");
      expect(confirmReview).not.toHaveBeenCalled();
      await Promise.all([item!.recover(), item!.recover()]);
      expect(confirmReview).toHaveBeenCalledTimes(1);
      expect(confirmReview).toHaveBeenCalledWith(stored?.commandId, stored);
      expect((await open()).poolSnapshot()).toEqual([]);
      expect(review).not.toHaveBeenCalled();
    },
  );

  it.each([
    { kind: "executor_default" },
    { kind: "project", projectId: "p" },
    { kind: "workspace", workspaceId: "w" },
  ] as const)("restores a launch-only $kind rule after undoing a new pool assignment", async (scope) => {
    const launch = { ...before, scope, target: { kind: "native_default" as const }, inheritAuth: true as const };
    const target = { kind: "account_pool" as const, poolId: "pool" };
    const review = vi.fn(async (input: AccountChange) =>
      "version" in input
        ? {
            ...preview,
            action: input.action,
            executor: before.executor,
            status: "applied",
            binding: { id: before.id, updatedAt: 16 },
          }
        : preview,
    );
    const client = await withJournal({ review, recoverReview: vi.fn() } as unknown as ExecutorBindingsClient);
    const saved = await reviewBindingChange(client, before.executor, scope, launch, target, async () => true);
    expect(saved?.bindingRevision).toBe(16);
    await saved!.undo!();
    expect(review.mock.calls[1]?.[0]).toEqual({
      action: "bind",
      input: { executor: before.executor, scope, target, expectedRevision: 10 },
      version: preview.version,
    });
    expect(review.mock.calls[3]?.[0]).toEqual({
      action: "unbind",
      id: before.id,
      expectedRevision: 16,
      version: preview.version,
    });
  });
});

function gate() {
  let open!: () => void;
  const waiting = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { waiting, open };
}

const partition = { hostId: "owner", dataEpoch: "one", grantId: "a" };
const applied = { ...preview, executor: before.executor, action: "unbind", status: "applied", binding: null };

function journalFixture() {
  let rows: readonly unknown[] = [];
  const commit = vi.fn(async () => {});
  const update = vi.fn<NonNullable<ClientCacheStorage["updateBindingReviews"]>>(async (_scope, _authority, edit) => {
    const next = edit?.(structuredClone(rows));
    if (next) {
      await commit();
      rows = structuredClone(next);
    }
    return structuredClone(rows);
  });
  const cache = { updateBindingReviews: update, onScopePurged: () => () => {} } as unknown as ClientCacheStorage;
  const review = vi.fn().mockResolvedValue(preview);
  const recoverReview = vi.fn().mockResolvedValue(applied);
  const open = async (assertCurrent = () => {}) => {
    const client = { review, recoverReview } as unknown as ExecutorBindingsClient;
    const live = bindingReviews(client, "owner");
    await live.restore(cache, partition, assertCurrent);
    const change = (scope = before.scope, confirm = async () => true) => {
      const row = scope === before.scope ? before : { ...before, id: "other-rule", scope };
      return reviewBindingChange(client, before.executor, scope, row, null, confirm, assertCurrent, "owner");
    };
    return { live, change };
  };
  return { commit, update, review, recoverReview, open, rows: () => rows };
}

describe("binding review registration", () => {
  it("waits for the commit and can reopen before the first writer receives any response", async () => {
    const { commit, open, review, recoverReview, rows } = journalFixture();
    const storing = gate();
    const persisted = gate();
    const dispatched = gate();
    const reply = gate();
    commit.mockImplementationOnce(async () => {
      storing.open();
      await persisted.waiting;
    });
    review.mockResolvedValueOnce(preview).mockImplementationOnce(async () => {
      dispatched.open();
      await reply.waiting;
      return applied;
    });
    const { live, change } = await open();
    const saving = change();
    await storing.waiting;
    expect(review).toHaveBeenCalledTimes(1);
    expect(rows()).toEqual([]);
    persisted.open();
    await dispatched.waiting;
    const [request, signal, id] = review.mock.calls[1]!;
    expect(id).toMatch(/^account-c-/);
    expect(signal).toBeUndefined();
    expect(rows()).toEqual([{ commandId: id, request, executor: before.executor, scope: before.scope }]);
    expect(JSON.stringify(rows())).not.toMatch(/custom\/binary|synthetic-proxy/);
    expect(live.snapshot()).toEqual([]);
    const reopened = await open();
    const [pending] = reopened.live.snapshot();
    expect(pending?.commandId).toBe(id);
    expect(recoverReview).not.toHaveBeenCalled();
    await expect(reopened.change()).rejects.toBe(pending);
    recoverReview
      .mockRejectedValueOnce(new HostRequestError(404, "not_found", "Receipt unavailable"))
      .mockResolvedValueOnce({ ...applied, executor: "different" });
    await expect(pending!.recover()).rejects.toBe(pending);
    await expect(pending!.recover()).rejects.toBe(pending);
    expect(rows()).toHaveLength(1);
    await expect(pending!.recover()).resolves.toEqual({ undo: null });
    expect(recoverReview).toHaveBeenCalledTimes(3);
    expect(recoverReview).toHaveBeenLastCalledWith(id, request);
    expect(rows()).toEqual([]);
    reply.open();
    await saving;
    expect(review).toHaveBeenCalledTimes(2);
    expect((await open()).live.snapshot()).toEqual([]);
  });

  it("never commits a cancelled preview or dispatches after storage failure or an authority change", async () => {
    const { commit, open, review, rows, update } = journalFixture();
    let current = true;
    const { change } = await open(() => {
      if (!current) throw new HostRequestError(409, "account_authority_changed", "Changed");
    });
    await change(before.scope, async () => false);
    expect(commit).not.toHaveBeenCalled();
    commit.mockRejectedValueOnce(new Error("Storage unavailable"));
    await expect(change()).rejects.toMatchObject({ code: "account_review_storage" });
    commit.mockImplementationOnce(async () => {
      current = false;
    });
    await expect(change()).rejects.toMatchObject({ code: "account_authority_changed" });
    expect(rows()).toEqual([]);
    expect(review.mock.calls.map(([request]) => request.version)).toEqual([undefined, undefined, undefined]);
    update.mockRejectedValueOnce(new Error("Read failed"));
    const reopened = await open();
    await expect(reopened.change()).rejects.toThrow("Binding review storage unavailable");
    expect(review).toHaveBeenCalledTimes(3);
  });

  it("clears a definite conflict, retains an ambiguous write and never replaces its preassigned ID", async () => {
    const { open, review, recoverReview, rows } = journalFixture();
    const { change, live } = await open();
    review
      .mockResolvedValueOnce(preview)
      .mockRejectedValueOnce(new HostRequestError(409, "command_conflict", "Changed"))
      .mockResolvedValueOnce(preview)
      .mockRejectedValueOnce(new HostRequestError(409, "outcome_unknown", "Check the receipt"));
    await expect(change()).rejects.toMatchObject({ code: "command_conflict" });
    expect(rows()).toEqual([]);
    expect(live.snapshot()).toEqual([]);
    await expect(change()).rejects.toBeInstanceOf(PendingBindingReview);
    const [pending] = live.snapshot();
    expect(pending!.commandId).toBe(review.mock.calls[3]![2]);
    await expect(change()).rejects.toBe(pending);
    expect(rows()).toHaveLength(1);
    await pending!.recover();
    expect(recoverReview).toHaveBeenCalledTimes(1);
    expect(review).toHaveBeenCalledTimes(4);
    expect(rows()).toEqual([]);
  });

  it("registers undo separately and leaves another scope intact across stale clients", async () => {
    const { open, review, rows } = journalFixture();
    const first = await open();
    const second = await open();
    const stale = await open();
    const ids: string[] = [];
    review.mockImplementation(async (input: AccountChange, _signal: unknown, id: string) => {
      if (!("version" in input && input.version)) return preview;
      expect(rows()).toContainEqual(expect.objectContaining({ commandId: id, request: input }));
      ids.push(id);
      if (ids.length === 1) throw new CommandOutcomeUnknownError("different-id", null);
      return { ...applied, action: input.action };
    });
    await expect(first.change()).rejects.toBeInstanceOf(PendingBindingReview);
    expect(first.live.snapshot()[0]?.commandId).toBe(ids[0]);
    await expect(stale.change()).rejects.toBeInstanceOf(PendingBindingReview);
    const saved = await second.change({ kind: "executor_default" });
    await saved!.undo!();
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(rows()).toEqual([expect.objectContaining({ commandId: ids[0] })]);
    await first.live.snapshot()[0]!.recover();
    expect(rows()).toEqual([]);
  });

  it("keeps an unverified reply pending and rejects a late lookup after authorization changes", async () => {
    const { open, review, recoverReview, rows } = journalFixture();
    let current = true;
    const { live, change } = await open(() => {
      if (!current) throw new HostRequestError(409, "account_authority_changed", "Changed");
    });
    review.mockResolvedValueOnce(preview).mockResolvedValueOnce({ ...applied, version: "2".repeat(64) });
    await expect(change()).rejects.toBeInstanceOf(PendingBindingReview);
    const [entry] = live.snapshot();
    recoverReview.mockImplementationOnce(async () => {
      current = false;
      return applied;
    });
    await expect(entry!.recover()).rejects.toBe(entry);
    expect(rows()).toHaveLength(1);
    expect(live.snapshot()).toEqual([entry]);
    current = true;
    await entry!.recover();
    expect(rows()).toEqual([]);
    expect(review).toHaveBeenCalledTimes(2);
  });

  it("retries failed cleanup locally before allowing a new edit", async () => {
    const { open, review, rows, commit } = journalFixture();
    const { change } = await open();
    commit.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Storage unavailable"));
    review.mockResolvedValueOnce(preview).mockResolvedValueOnce(applied);
    await change();
    expect(rows()).toHaveLength(1);
    await change(before.scope, async () => false);
    expect(rows()).toEqual([]);
    expect(review).toHaveBeenCalledTimes(3);
  });
});
