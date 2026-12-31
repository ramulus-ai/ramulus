// @vitest-environment happy-dom
import {
  accountReviewDigest,
  CommandOutcomeUnknownError,
  createClientCacheStorage,
  type ExecutorBindingsClient,
  type HostClient,
  HostRequestError,
} from "@ramulus/client";
import type { AccountImpact, AccountPool, ExecutorBinding, HostCredential } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { translate } from "@ramulus/i18n/runtime";
import { act, cleanup, fireEvent, render, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { I18nProvider, type T } from "../../i18n.tsx";
import type { ShellApi } from "../../shell/api.ts";
import type { Overlays } from "../../ui/overlays.tsx";
import { AccountPoolsSection, openAccountPoolWizard } from "./AccountPoolsSection.tsx";
import { bindingActions } from "./binding-actions.ts";
import { reviewPoolChange } from "./pool-review.ts";
import { useExistingCredentialBinding } from "./use-existing-credential-binding.ts";

const pool: AccountPool = {
  id: "p",
  executor: "codex",
  name: "Primary",
  configRevision: "r1",
  strategy: "priority",
  members: [{ id: "one", label: "Local", target: { kind: "native_default" }, priority: 0, enabled: true }],
  autoSwitchOnRateLimit: false,
  autoSwitchOnAuthFailure: false,
  maxSwitchesPerTurn: 2,
  createdAt: 1,
  updatedAt: 1,
  health: {},
};
const credential: HostCredential = {
  id: "gateway",
  label: "Backup",
  kind: "custom_gateway",
  provider: "magpie",
  hint: "",
  baseUrl: null,
  region: null,
  headerNames: [],
  verifyStatus: "ok",
  lastVerifiedAt: 1,
  usedBy: [],
  createdAt: 1,
  updatedAt: 1,
  configRevision: "v1",
};
const before: ExecutorBinding = {
  id: "default",
  executor: "codex",
  scope: { kind: "executor_default" },
  target: { kind: "native_default" },
  envOverrides: {},
  customBinary: null,
  updatedAt: 17,
};

function impact(action: AccountImpact["action"]): AccountImpact {
  return {
    action,
    executor: "codex",
    status: "preview",
    version: "a".repeat(64),
    reviewProtocol: 1,
    binding: null,
    inherited: null,
    poolId: action === "bind" ? null : pool.id,
    affectedBindings: [],
    affectedWorkspaces: [],
    affectedSessions: [],
    leasedSessions: [],
  };
}

const dispose: Array<() => void> = [];
afterEach(() => {
  cleanup();
  for (const close of dispose.splice(0)) close();
});

async function setup(
  reviewedBindings = true,
  existing = pool,
  sharedCache?: ReturnType<typeof createClientCacheStorage>,
) {
  const cache = sharedCache ?? createClientCacheStorage({ disableIdb: true });
  if (!sharedCache) dispose.push(() => cache.close());
  const base = createFixtureClient({ latencyMs: 0, script: false });
  dispose.push(() => base.dispose());
  const snapshot = await base.snapshot();
  const info = {
    ...snapshot.executors.find((row) => row.id === "codex")!,
    accountRoutingVersion: 1,
    accountLifecycle: { reviewedBindings },
  };
  const review = vi.fn<NonNullable<ExecutorBindingsClient["review"]>>();
  const recoverReview = vi.fn<NonNullable<ExecutorBindingsClient["recoverReview"]>>();
  const verify = vi.fn<NonNullable<HostClient["vault"]>["verify"]>().mockResolvedValue({
    ok: true,
    models: ["model"],
    status: "ok",
    message: "",
    checkedAt: 1,
  });
  const client: HostClient = {
    ...base,
    bindings: { ...base.bindings!, review, recoverReview, confirmReview: vi.fn(), upsert: vi.fn(), remove: vi.fn() },
    pools: { ...base.pools!, create: vi.fn(), update: vi.fn(), remove: vi.fn() },
    vault: { ...base.vault!, verify },
  };
  const state = {
    ...snapshot,
    host: { ...snapshot.host, id: "owner", dataEpoch: "one" },
    connection: "live",
    executors: [info],
    executorBindings: [before],
    vaultCredentials: [credential],
    accountPools: [existing],
    agentProfiles: [],
    projects: [],
    workspaces: [],
  };
  const i18n = createI18n("en");
  const t: T = (key, values) => translate(i18n, key, values);
  const confirm = vi.fn<Overlays["confirm"]>().mockResolvedValue(true);
  const menu = vi.fn<Overlays["menu"]>();
  const dialog = vi.fn<Overlays["dialog"]>().mockReturnValue(() => {});
  const toast = vi.fn();
  const api = {
    t,
    host: {
      client,
      getState: () => state,
      cache,
      scopeForResource: () => ({ hostId: state.host.id, dataEpoch: state.host.dataEpoch }),
    },
    overlays: { confirm, menu, dialog, toast },
  } as unknown as ShellApi;
  const common = { executors: [info], credentials: [credential], profiles: [], bindings: [before] };
  const close = vi.fn();
  const edit = () => {
    openAccountPoolWizard(api, { ...common, client, existing, existingPools: [existing] });
    const view = render(<I18nProvider i18n={i18n}>{dialog.mock.calls[0]![0](close)}</I18nProvider>);
    fireEvent.change(view.getByLabelText(t("accounts.poolNameLabel")), { target: { value: "Revised" } });
    fireEvent.click(view.container.querySelector<HTMLButtonElement>(".wiz-f .btn.primary")!);
    return view;
  };
  const section = (pools: AccountPool[]) => (
    <I18nProvider i18n={i18n}>
      <AccountPoolsSection
        {...common}
        api={api}
        targetClient={client}
        canAuth
        pools={pools}
        projects={[]}
        workspaces={[]}
      />
    </I18nProvider>
  );
  const success = vi.fn();
  const setError = vi.fn();
  const wizard = () => {
    const options = {
      api,
      client,
      hostState: api.host.getState(),
      executor: "codex",
      methodId: "magpie_gateway",
      startingRef: { current: false },
      mountedRef: { current: true },
      setError,
      setBusy: vi.fn(),
      handleSessionUpdate: success,
    };
    return renderHook(() => useExistingCredentialBinding(options));
  };
  return {
    api,
    common,
    client,
    state,
    t,
    review,
    recoverReview,
    verify,
    confirm,
    toast,
    menu,
    close,
    edit,
    section,
    wizard,
    success,
    setError,
  };
}

it.each(["updatePool", "removePool"] as const)(
  "can verify another tab's %s even after the pool's revision disappears",
  async (action) => {
    const cache = createClientCacheStorage({ disableIdb: true });
    dispose.push(() => cache.close());
    const confirmReview = vi.fn().mockResolvedValue(undefined);
    const open = async () => {
      const { client, state, common, api, review } = await setup(true, pool, cache);
      client.bindings!.confirmReview = confirmReview;
      const owner = bindingActions({
        ...common,
        api,
        targetClient: client,
        pools: [pool],
        workspaces: [],
        projects: [],
      });
      await owner.restore();
      return { owner, state, review };
    };
    const a = await open();
    const b = await open();
    const preview = impact(action);
    const update = action === "updatePool" ? { name: "Next" } : null;
    const stored = await a.owner.receipts!.reservePool(
      action === "updatePool"
        ? { action, id: pool.id, input: { name: "Next", expectedRevision: "r1" }, version: preview.version! }
        : { action, id: pool.id, version: preview.version! },
      pool.executor,
      () => {},
    );
    b.review.mockResolvedValueOnce(preview);
    await expect(reviewPoolChange(b.owner, pool, update, async () => true)).rejects.toMatchObject({
      code: "command_conflict",
    });
    b.state.accountPools = update ? [{ ...pool, name: update.name, configRevision: "r2" }] : [];
    const item = b.owner.receipts!.poolSnapshot()[0]!;
    expect(item.commandId).toBe(stored?.commandId);
    await item.recover();
    expect(confirmReview).toHaveBeenCalledTimes(1);
    expect(confirmReview).toHaveBeenCalledWith(stored?.commandId, stored);
    expect(b.owner.receipts!.poolSnapshot()).toEqual([]);
    expect(b.review).toHaveBeenCalledTimes(1);
    expect(a.review).not.toHaveBeenCalled();
  },
);

it.each(["updatePool", "removePool"] as const)(
  "checks a pending %s in place when only digest confirmation is available",
  async (action) => {
    const { api, client, common, review } = await setup();
    const check = vi.fn().mockRejectedValueOnce(new Error("Not ready")).mockResolvedValueOnce(undefined);
    delete client.bindings!.recoverReview;
    client.bindings!.confirmReview = check;
    const owner = bindingActions({ ...common, api, targetClient: client, pools: [pool], workspaces: [], projects: [] });
    const preview = impact(action);
    const update = action === "updatePool" ? { name: "Revised" } : null;
    review.mockResolvedValueOnce(preview).mockRejectedValueOnce(new CommandOutcomeUnknownError("lost", null));
    await expect(reviewPoolChange(owner, pool, update, async () => true)).rejects.toBeInstanceOf(
      CommandOutcomeUnknownError,
    );
    const entry = owner.receipts!.poolSnapshot()[0]!;
    const [request, , commandId] = review.mock.calls[1]!;
    expect(commandId).toMatch(/^account-c-/);
    expect(entry.commandId).toBe(commandId);
    await expect(entry.recover()).rejects.toBe(entry);
    expect(owner.receipts!.poolSnapshot()).toEqual([entry]);
    await entry.recover();
    const reference = {
      commandId,
      action,
      executor: pool.executor,
      poolId: pool.id,
      version: preview.version,
      hostId: "owner",
      dataEpoch: "one",
      digest: await accountReviewDigest(request),
    };
    expect(check.mock.calls).toEqual([
      [commandId, reference],
      [commandId, reference],
    ]);
    expect(owner.receipts!.poolSnapshot()).toEqual([]);
    expect(review).toHaveBeenCalledTimes(2);
  },
);

it.each(["cache", "epoch", "scope"] as const)(
  "prevents binding and pool commits when the %s is unavailable",
  async (reason) => {
    const { api, client, state, common, review, t, toast, confirm } = await setup();
    const options = { ...common, api, targetClient: client, pools: [pool], projects: [], workspaces: [] };
    // A previously restored journal must not keep a new, incomplete host context writable.
    await bindingActions(options).restore();
    if (reason === "cache") Reflect.deleteProperty(api.host, "cache");
    if (reason === "epoch") state.host.dataEpoch = "";
    if (reason === "scope") Reflect.deleteProperty(api.host, "scopeForResource");
    const actions = bindingActions(options);
    await actions.change("codex", before.scope, null);
    expect(toast).toHaveBeenCalledWith(t("accountAction.storageUnavailable"), { kind: "err" });
    await expect(reviewPoolChange(actions, pool, null, async () => true)).rejects.toMatchObject({
      code: "account_review_storage",
    });
    expect(review).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(client.bindings!.remove).not.toHaveBeenCalled();
    expect(client.pools!.remove).not.toHaveBeenCalled();
  },
);

it("stops a pool edit if local storage disappears during confirmation", async () => {
  const { api, client, common, review } = await setup();
  const actions = bindingActions({ ...common, api, targetClient: client, pools: [pool], projects: [], workspaces: [] });
  review.mockResolvedValueOnce(impact("updatePool"));
  await expect(
    reviewPoolChange(actions, pool, { name: "New" }, async () => {
      Reflect.deleteProperty(api.host, "cache");
      return true;
    }),
  ).rejects.toMatchObject({ code: "account_review_storage" });
  expect(review).toHaveBeenCalledTimes(1);
  expect(review.mock.calls[0]?.[0]).not.toHaveProperty("version");
  expect(client.pools!.update).not.toHaveBeenCalled();
});

it("keeps stored priorities on rename and only renumbers when the visible order changes", async () => {
  const original: AccountPool = {
    ...pool,
    members: [
      { id: "C", target: { kind: "isolated_profile", profileId: "C" }, priority: 10, enabled: true, label: null },
      { id: "D", target: { kind: "isolated_profile", profileId: "D" }, priority: 0, enabled: true },
      { id: "E", target: { kind: "isolated_profile", profileId: "E" }, priority: 10, enabled: false },
    ],
  };
  const { review, confirm, edit, t } = await setup(true, original);
  const preview = impact("updatePool");
  review.mockResolvedValue(preview);
  confirm.mockResolvedValue(false);
  const view = edit();
  const names = () =>
    Array.from(
      view.container.querySelectorAll(".acct-wiz-member-row:not(.is-candidate) .acct-wiz-member-copy > b"),
      (el) => el.textContent,
    );
  const save = async () => {
    await act(async () => fireEvent.click(view.getByRole("button", { name: t("accountChoice.saveOnly") })));
    const change = review.mock.calls.at(-1)?.[0];
    if (change?.action !== "updatePool") throw new Error("Missing edit preview");
    return change.input.members;
  };
  expect(names()).toEqual(["D", "C", "E"]);
  expect(await save()).toEqual(original.members);
  fireEvent.click(view.getAllByRole("button", { name: t("accounts.poolMoveUp") })[1]!);
  expect(names()).toEqual(["C", "D", "E"]);
  expect(await save()).toEqual(original.members.map((member, priority) => ({ ...member, priority })));
  expect(original.members.map((member) => member.priority)).toEqual([10, 0, 10]);
  expect(review).toHaveBeenCalledTimes(2);
});

it("keeps the draft across cancellation and conflict, then checks only the original versioned edit", async () => {
  const { review, recoverReview, client, confirm, close, edit, t } = await setup();
  const preview = impact("updatePool");
  confirm.mockResolvedValueOnce(false);
  review
    .mockResolvedValueOnce(preview)
    .mockResolvedValueOnce(preview)
    .mockRejectedValueOnce(new HostRequestError(409, "command_conflict", "Changed"))
    .mockResolvedValueOnce(preview)
    .mockRejectedValueOnce(new CommandOutcomeUnknownError("edit-1", null));
  recoverReview
    .mockResolvedValueOnce({ ...preview, status: "applied", poolId: "other" })
    .mockResolvedValueOnce({ ...preview, status: "applied" });
  const view = edit();
  const save = () => view.getByRole("button", { name: t("accountChoice.saveOnly") });
  const check = () => view.getByRole("button", { name: t("accountAction.checkReceipt") });
  await act(async () => fireEvent.click(save()));
  expect(review).toHaveBeenCalledTimes(1);
  expect(confirm).toHaveBeenCalledWith(
    expect.objectContaining({
      title: expect.stringContaining("Primary → Revised"),
      focusCancel: true,
    }),
  );
  await act(async () => fireEvent.click(save()));
  expect((await view.findByRole("alert")).textContent).toContain(t("accountChoice.drift"));
  await act(async () => fireEvent.click(save()));
  await view.findByRole("button", { name: t("accountAction.checkReceipt") });
  const request = review.mock.calls[4]![0];
  expect(review.mock.calls[4]![2]).toMatch(/^account-c-/);
  expect(request).toEqual({
    action: "updatePool",
    id: pool.id,
    version: preview.version,
    input: expect.objectContaining({ name: "Revised", expectedRevision: "r1", autoSwitchOnRateLimit: false }),
  });
  await act(async () => fireEvent.click(check()));
  expect(close).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(check()));
  expect(close).toHaveBeenCalledTimes(1);
  expect(recoverReview.mock.calls).toEqual([
    [review.mock.calls[4]![2], request],
    [review.mock.calls[4]![2], request],
  ]);
  expect(review).toHaveBeenCalledTimes(5);
  expect(client.pools!.update).not.toHaveBeenCalled();
  expect(client.pools!.create).not.toHaveBeenCalled();
});

it("shows the inherited destination, allows cancellation and checks removal after the list becomes empty", async () => {
  const { client, review, recoverReview, menu, t, section, confirm, toast, state } = await setup();
  const preview: AccountImpact = {
    ...impact("removePool"),
    affectedWorkspaces: ["w"],
    fallbackBindings: [
      {
        workspaceId: "w",
        binding: {
          id: "parent",
          scope: { kind: "executor_default" },
          target: { kind: "host_credential", credentialId: credential.id },
          customBinary: false,
          environmentKeys: [],
        },
      },
    ],
  };
  confirm.mockResolvedValueOnce(false);
  review
    .mockResolvedValueOnce(preview)
    .mockResolvedValueOnce(preview)
    .mockRejectedValueOnce(new CommandOutcomeUnknownError("remove-1", null));
  recoverReview.mockResolvedValue({ ...preview, status: "applied" });
  const view = render(section([pool]));
  fireEvent.click(view.getByRole("button", { name: t("agents.store.moreActions") }));
  const remove = menu.mock.calls[0]![1].find((item) => item.icon === "trash")!;
  await act(async () => {
    remove.run!();
  });
  expect(confirm).toHaveBeenCalledWith(
    expect.objectContaining({
      body: expect.objectContaining({
        props: expect.objectContaining({ children: expect.stringContaining("→ Backup") }),
      }),
      danger: true,
      focusCancel: true,
    }),
  );
  expect(review).toHaveBeenCalledTimes(1);
  await act(async () => {
    remove.run!();
  });
  await view.findByRole("button", { name: t("accountAction.checkReceipt") });
  const request = { action: "removePool", id: pool.id, version: preview.version };
  expect(review.mock.calls).toEqual([
    [{ action: "removePool", id: pool.id }],
    [{ action: "removePool", id: pool.id }],
    [request, undefined, expect.stringMatching(/^account-c-/)],
  ]);
  state.accountPools = [];
  view.rerender(section([]));
  await act(async () => fireEvent.click(view.getByRole("button", { name: t("accountAction.checkReceipt") })));
  expect(recoverReview.mock.calls).toEqual([[review.mock.calls[2]![2], request]]);
  expect(toast).toHaveBeenLastCalledWith(t("accountAction.confirmed"), { kind: "ok" });
  expect(client.pools!.remove).not.toHaveBeenCalled();
  expect(review).toHaveBeenCalledTimes(3);
});

it("disables the three entries on a Host without reviewed bindings", async () => {
  const { menu, t, section, wizard, review, verify } = await setup(false);
  const view = render(section([pool]));
  fireEvent.click(view.getByRole("button", { name: t("agents.store.moreActions") }));
  for (const icon of ["edit", "trash"]) {
    expect(menu.mock.calls[0]![1].find((item) => item.icon === icon)?.disabled).toBe(true);
  }
  const { result } = wizard();
  expect(result.current.supported).toBe(false);
  await act(() => result.current.bindExistingCredential(credential));
  expect(review).not.toHaveBeenCalled();
  expect(verify).not.toHaveBeenCalled();
});

it("checks the gateway only after approval and completes the wizard once on the original bind receipt", async () => {
  const { client, wizard, review, recoverReview, confirm, verify, success } = await setup();
  const preview = impact("bind");
  confirm.mockResolvedValueOnce(false);
  review
    .mockResolvedValueOnce(preview)
    .mockResolvedValueOnce(preview)
    .mockRejectedValueOnce(new CommandOutcomeUnknownError("bind-1", null));
  recoverReview
    .mockRejectedValueOnce(new CommandOutcomeUnknownError("bind-1", null))
    .mockResolvedValueOnce({ ...preview, status: "applied" });
  const { result } = wizard();
  await act(() => result.current.bindExistingCredential(credential));
  expect(verify).not.toHaveBeenCalled();
  expect(review).toHaveBeenCalledTimes(1);
  expect(success).not.toHaveBeenCalled();
  await act(() => result.current.bindExistingCredential(credential));
  const request = {
    action: "bind",
    input: {
      executor: "codex",
      scope: { kind: "executor_default" },
      expectedRevision: 17,
      target: { kind: "host_credential", credentialId: credential.id },
    },
    version: preview.version,
  };
  expect(review.mock.calls[2]).toEqual([request, undefined, expect.stringMatching(/^account-c-/)]);
  const commandId = review.mock.calls[2]![2];
  expect(result.current.pending).toBe(commandId);
  await act(() => result.current.checkReceipt());
  expect(success).not.toHaveBeenCalled();
  await act(() => result.current.checkReceipt());
  expect(result.current.pending).toBeUndefined();
  expect(recoverReview.mock.calls).toEqual([
    [commandId, request],
    [commandId, request],
  ]);
  expect(review).toHaveBeenCalledTimes(3);
  expect(verify).toHaveBeenCalledTimes(1);
  expect(client.bindings!.upsert).not.toHaveBeenCalled();
  expect(success).toHaveBeenCalledTimes(1);
  expect(success).toHaveBeenCalledWith(
    expect.objectContaining({
      state: "succeeded",
      methodId: "magpie_gateway",
      modelCount: 1,
      account: expect.objectContaining({ id: credential.id, source: "host_vault" }),
    }),
  );
});

it("does not count a previous wizard's pending receipt as success even for the same selected ID", async () => {
  const { wizard, review, recoverReview, verify, success } = await setup();
  const preview = impact("bind");
  review.mockResolvedValueOnce(preview).mockRejectedValueOnce(new CommandOutcomeUnknownError("old", null));
  recoverReview.mockResolvedValueOnce({ ...preview, status: "applied" });
  const first = wizard();
  await act(() => first.result.current.bindExistingCredential(credential));
  first.unmount();
  const next = wizard();
  await act(() => next.result.current.bindExistingCredential(credential));
  expect(review.mock.calls[1]![2]).toMatch(/^account-c-/);
  expect(next.result.current.pending).toBe(review.mock.calls[1]![2]);
  await act(() => next.result.current.checkReceipt());
  expect(next.result.current.pending).toBeUndefined();
  expect(success).not.toHaveBeenCalled();
  expect(verify).toHaveBeenCalledTimes(1);
  expect(review).toHaveBeenCalledTimes(2);
});

it("keeps the wizard open when the Host changes between preview and confirmation", async () => {
  const { wizard, review, confirm, success, setError, t, state, verify } = await setup();
  review.mockResolvedValueOnce(impact("bind"));
  confirm.mockImplementationOnce(async () => {
    state.host = { ...state.host, id: "changed" };
    return true;
  });
  const { result } = wizard();
  await act(() => result.current.bindExistingCredential(credential));
  expect(setError).toHaveBeenLastCalledWith(t("accountChoice.drift"));
  expect(success).not.toHaveBeenCalled();
  expect(verify).not.toHaveBeenCalled();
  expect(review).toHaveBeenCalledTimes(1);
});

it("finishes a recovered edit before a separate binding review and retries only the cancelled binding", async () => {
  const { review, recoverReview, confirm, edit, menu, client, close, t } = await setup();
  const update = impact("updatePool");
  const bind = impact("bind");
  review
    .mockResolvedValueOnce(update)
    .mockRejectedValueOnce(new CommandOutcomeUnknownError("edit-bind", null))
    .mockResolvedValueOnce(bind)
    .mockResolvedValueOnce(bind)
    .mockResolvedValueOnce({ ...bind, status: "applied" });
  recoverReview.mockResolvedValueOnce({ ...update, status: "applied" });
  confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const view = edit();
  const button = (name: string) => view.getByRole("button", { name });
  fireEvent.click(button(t("accountChoice.scope")));
  const name = t("perm.source.executor");
  act(() => {
    menu.mock.calls[0]![1].find((row) => row.label === name)!.run!();
  });
  const apply = t("accountChoice.apply", { name });
  fireEvent.click(view.getByRole("switch", { name: apply }));
  await act(async () => fireEvent.click(button(apply)));
  const check = await view.findByRole("button", { name: t("accountAction.checkReceipt") });
  await act(async () => fireEvent.click(check));
  expect(close).not.toHaveBeenCalled();
  expect(view.getByText(t("accountChoice.partial"))).toBeTruthy();
  await act(async () => fireEvent.click(button(t("accountChoice.retryBinding"))));
  await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
  expect(review.mock.calls.map(([request]) => request.action)).toEqual([
    "updatePool",
    "updatePool",
    "bind",
    "bind",
    "bind",
  ]);
  expect(review.mock.calls[1]![2]).toMatch(/^account-c-/);
  expect(recoverReview.mock.calls).toEqual([[review.mock.calls[1]![2], review.mock.calls[1]![0]]]);
  expect(client.pools!.create).not.toHaveBeenCalled();
});
