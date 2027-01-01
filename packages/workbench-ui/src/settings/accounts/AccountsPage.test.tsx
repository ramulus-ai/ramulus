import {
  type AgentAuthClient,
  type AgentProfilesClient,
  CommandOutcomeUnknownError,
  createClientCacheStorage,
  createHostStore,
  type ExecutorBindingsClient,
  HostRequestError,
  type VaultClient,
} from "@ramulus/client";
import {
  type AccountImpact,
  type AgentProfile,
  type DiscoveredAccountCandidate,
  displayedLogin,
  type ExecutorBinding,
  type HostCredential,
  type HostEvent,
  supportsTargetedLogin,
  UsageExecutorQuota,
} from "@ramulus/core";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { useHostResource } from "../../model/use-host-resource.ts";
import { webPlatform } from "../../platform.ts";
import { Workbench } from "../../Workbench.tsx";
import { accountChoiceExecutor, accountDraftScope } from "../../workbench/model/account-choice.ts";
import { accountChatWorkspace } from "./AccountsPage.tsx";
import { accountRows } from "./account-center.ts";
import { accountQuotaResource, quotaNativeAccount, quotaProfile } from "./account-quotas.ts";
import { useAccountClock } from "./use-account-clock.ts";

afterEach(() => {
  cleanup();
});

describe("Accounts, Vault, Local Service Discovery, Bindings & Isolated Profiles", () => {
  it.each([false, true])(
    "counts saved logins in the avatar menu, ignoring unconfigured tools (expired: %s)",
    async (expired) => {
      const base = createFixtureClient({ script: false, latencyMs: 0 });
      const snapshot = await base.snapshot();
      const codex = snapshot.executors.find((entry) => entry.id === "codex")!;
      const login = codex.auth!.accounts[0]!;
      const profile = snapshot.agentProfiles![0]!;
      for (const executor of snapshot.executors) {
        if (executor.kind !== "external") continue;
        executor.readiness.status = "needs-login";
        if (executor.auth) executor.auth.accounts = [];
      }
      snapshot.agentProfiles = [];
      if (expired) {
        codex.readiness.status = "ready";
        codex.auth!.accounts = [
          { ...login, expiresAt: Date.now() - 1 },
          { ...login, id: "limited", status: "rate_limited", expiresAt: null },
          { ...login, id: "key", authKind: "api_key", status: "invalid" },
        ];
        snapshot.agentProfiles = [
          { ...profile, lastAccountSummary: { ...profile.lastAccountSummary!, status: "invalid" } },
          { ...profile, id: "pending", loginUnconfirmed: true },
        ];
      }
      const store = createHostStore({ ...base, snapshot: async () => snapshot }, { treeCacheKey: null });
      const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      try {
        await waitFor(() => expect(store.getState().connection).toBe("live"));
        fireEvent.click(view.container.querySelector<HTMLButtonElement>("button.avatar")!);
        const item = await screen.findByRole("menuitem", { name: /账号与模型/ });
        if (expired) expect(within(item).getByRole("img", { name: "2 个账号需要重新登录" }).textContent).toBe("2");
        else expect(within(item).queryByRole("img")).toBeNull();
      } finally {
        view.unmount();
        store.stop();
        base.dispose();
      }
    },
  );

  it("revalidates interrupted account reads on reconnect once, only in the current authorized scope", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { treeCacheKey: null });
    const read = vi.fn(async () => "current");
    read.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    const options = accountQuotaResource();
    const view = renderHook(
      ({ scope }) => [useHostResource(store, scope, read, options), useHostResource(store, scope, read, options)],
      { initialProps: { scope: "accountQuotas:one" } },
    );
    const online = () =>
      act(async () => {
        window.dispatchEvent(new Event("online"));
        await Promise.resolve();
      });
    try {
      await waitFor(() => expect(view.result.current.every((s) => s.error)).toBe(true));
      expect(read).toHaveBeenCalledTimes(1);
      await online();
      await waitFor(() => expect(view.result.current.every((s) => s.data === "current" && !s.error)).toBe(true));
      await online();
      expect(read).toHaveBeenCalledTimes(2);
      read.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      view.rerender({ scope: "accountQuotas:two" });
      await waitFor(() => expect(view.result.current.every((s) => s.error)).toBe(true));
      read.mockRejectedValueOnce(new HostRequestError(403, "forbidden", "Denied"));
      view.rerender({ scope: "accountQuotas:three" });
      await waitFor(() => expect(view.result.current.every((s) => s.errorCode === "forbidden")).toBe(true));
      await online();
      expect(read).toHaveBeenCalledTimes(4);
      expect(view.result.current.every((s) => s.data === null)).toBe(true);
    } finally {
      view.unmount();
      client.dispose();
    }
  });

  it("returns focus to the account list row and search result on phone back navigation", async () => {
    const size = { innerWidth: window.innerWidth, innerHeight: window.innerHeight };
    Object.assign(window, { innerWidth: 390, innerHeight: 844 });
    window.dispatchEvent(new Event("resize"));
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { treeCacheKey: null });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.click(screen.getByRole("button", { name: "更多" }));
      fireEvent.click(await screen.findByRole("button", { name: "设置" }));
      const dialog = await screen.findByRole("dialog", { name: "设置" }, { timeout: 5_000 });
      const list = dialog.querySelector<HTMLElement>(".set-root")!;
      const accounts = within(list).getByRole("button", { name: /账号与模型/ });
      const back = dialog.querySelector<HTMLButtonElement>(".set-back")!;
      list.scrollTop = 180;
      fireEvent.scroll(list);
      fireEvent.click(accounts);
      await waitFor(() => expect(document.activeElement).toBe(back));
      fireEvent.keyDown(window, { key: "Escape" });
      expect(document.activeElement).toBe(accounts);
      expect(list.scrollTop).toBe(180);
      expect(dialog.dataset.titled).toBe("true");

      const search = list.querySelector<HTMLInputElement>("input")!;
      fireEvent.change(search, { target: { value: "账号" } });
      const hit = list.querySelector<HTMLButtonElement>(".set-row.hit")!;
      fireEvent.click(hit);
      expect(dialog.dataset.root).toBe("false");
      fireEvent.click(back);
      expect(search.value).toBe("账号");
      expect(document.activeElement).toBe(hit);
    } finally {
      try {
        cleanup();
        store.stop();
        client.dispose();
      } finally {
        Object.assign(window, size);
        window.dispatchEvent(new Event("resize"));
      }
    }
  });

  it("prefers the current usable workspace and falls back only to a usable conversation workspace", () => {
    const first = { id: "first", role: null, unavailable: null, archived: false };
    const current = { ...first, id: "current" };
    const excluded = [
      { ...current, unavailable: "Folder offline" },
      { ...first, id: "old", archived: true },
      { ...first, id: "private", role: "companion" as const },
    ];
    expect(accountChatWorkspace([first, current], current.id, "local")).toBe(current.id);
    for (const item of excluded) {
      expect(accountChatWorkspace([...excluded, first], item.id, "local")).toBe(first.id);
      expect(accountChatWorkspace(excluded, item.id, "local")).toBeUndefined();
    }
    expect(accountChatWorkspace([], null, "local")).toBeUndefined();
  });

  it("keeps the selected Host's scoped ID even when another Host has the same workspace ID", () => {
    const other = { id: "east~one", role: null, unavailable: null, archived: false };
    const offline = { ...other, id: "west~one", unavailable: "Folder offline" };
    const fallback = { ...other, id: "west~two" };
    const sources = new Map([
      [other.id, { key: "east" }],
      [offline.id, { key: "west" }],
      [fallback.id, { key: "west" }],
    ]);
    const source = (id: string) => sources.get(id);
    const rows = [other, { ...other, id: "unknown" }, offline];
    expect(accountChatWorkspace(rows, other.id, "west", source)).toBeUndefined();
    expect(accountChatWorkspace([...rows, fallback], offline.id, "west", source)).toBe(fallback.id);
    expect(accountChatWorkspace([...rows, fallback], other.id, "west", source)).toBe(fallback.id);
    expect(accountChatWorkspace([...rows, fallback], fallback.id, "east", source)).toBe(other.id);
  });

  it("blocks new chats while keeping unavailable workspaces in the default binding menu", async () => {
    const base = createFixtureClient({ script: false, latencyMs: 0 });
    const snapshot = await base.snapshot();
    const profile = snapshot.agentProfiles![0]!;
    const store = createHostStore(
      {
        ...base,
        bindings: {
          ...base.bindings!,
          review: vi.fn<NonNullable<ExecutorBindingsClient["review"]>>(),
          recoverReview: vi.fn(),
        },
        snapshot: async () => ({
          ...snapshot,
          host: { ...snapshot.host, dataEpoch: "offline-bindings-test" },
          executors: snapshot.executors.map((item) => ({
            ...item,
            accountLifecycle: { ...item.accountLifecycle, reviewedBindings: true },
          })),
          workspaces: snapshot.workspaces.map((workspace) => ({ ...workspace, unavailable: "Folder offline" })),
        }),
      },
      { treeCacheKey: null, cache: createClientCacheStorage({ disableIdb: true }) },
    );
    const view = render(<Workbench store={store} platform={{ kind: "desktop" }} storageKey={null} />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      await vi.dynamicImportSettled();
      await screen.findByRole("dialog", { name: "设置" }, { timeout: 5_000 });
      const nav = within(view.container.querySelector<HTMLElement>(".set-nav")!);
      fireEvent.click(nav.getByRole("button", { name: "账号与模型" }));
      await vi.dynamicImportSettled();
      const article = await screen.findByRole("article", { name: profile.name }, { timeout: 5_000 });
      const row = within(article);
      expect(row.getByRole<HTMLButtonElement>("button", { name: "去对话" }).disabled).toBe(true);
      const center = within(view.container.querySelector<HTMLElement>(".account-center")!);
      expect(center.getByText("工作区均暂不可用")).toBeTruthy();
      const command = vi.spyOn(store, "command");
      fireEvent.click(row.getByRole("button", { name: "选择工作区" }));
      const picker = within(await screen.findByRole("dialog", { name: "选择工作区" }));
      expect(picker.getByText(`账号 · ${profile.name} · Codex`)).toBeTruthy();
      const offline = picker.getAllByRole<HTMLButtonElement>("radio");
      expect(offline.every((item) => item.disabled)).toBe(true);
      expect(picker.getByRole<HTMLButtonElement>("button", { name: "去对话" }).disabled).toBe(true);
      fireEvent.click(picker.getByRole("button", { name: "添加工作区" }));
      await vi.dynamicImportSettled();
      const add = await screen.findByRole("dialog", { name: "打开文件夹" });
      fireEvent.click(within(add).getByRole("button", { name: "取消" }));
      expect(picker.getByRole<HTMLButtonElement>("button", { name: "去对话" }).disabled).toBe(true);
      fireEvent.click(picker.getByRole("button", { name: "取消" }));
      expect(command).not.toHaveBeenCalled();
      expect(row.getByRole<HTMLButtonElement>("button", { name: "去对话" }).disabled).toBe(true);
      fireEvent.click(row.getByRole("button", { name: "更多操作" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "管理默认账号" }));
      const target = snapshot.workspaces.find((item) => !item.archived && item.role !== "companion")!;
      const options = await screen.findAllByRole("menuitem");
      expect(options.some((item) => item.textContent?.includes(`工作区 · ${target.name}`))).toBe(true);
    } finally {
      view.unmount();
      store.stop();
      base.dispose();
    }
  });

  it("keeps archived workspace bindings removable once, from their own profile only", async () => {
    const base = createFixtureClient({ script: false, latencyMs: 0 });
    const snapshot = await base.snapshot();
    const profile = snapshot.agentProfiles![0]!;
    const workspace = { ...snapshot.workspaces[0]!, id: "archive-target", name: "Winter archive", archived: true };
    const binding: ExecutorBinding = {
      id: "binding-archive",
      scope: { kind: "workspace", workspaceId: workspace.id },
      executor: profile.executor,
      target: { kind: "isolated_profile", profileId: profile.id },
      envOverrides: {},
      customBinary: null,
      updatedAt: 117,
    };
    const preview: AccountImpact = {
      action: "unbind",
      executor: profile.executor,
      status: "preview",
      reviewProtocol: 1,
      version: "4".repeat(64),
      binding: {
        id: binding.id,
        scope: binding.scope,
        target: binding.target,
        updatedAt: binding.updatedAt,
        customBinary: false,
        environmentKeys: [],
      },
      inherited: null,
      poolId: null,
      affectedBindings: [binding.id],
      affectedWorkspaces: [workspace.id],
      affectedSessions: [],
      leasedSessions: [],
    };
    const review = vi
      .fn<NonNullable<ExecutorBindingsClient["review"]>>()
      .mockResolvedValueOnce(preview)
      .mockResolvedValueOnce({ ...preview, status: "applied" });
    const store = createHostStore(
      {
        ...base,
        bindings: { ...base.bindings!, review, recoverReview: vi.fn() },
        snapshot: async () => ({
          ...snapshot,
          host: { ...snapshot.host, dataEpoch: "archived-scope-test" },
          executors: snapshot.executors.map((e) => ({
            ...e,
            accountLifecycle: { ...e.accountLifecycle, reviewedBindings: true },
          })),
          executorBindings: [binding],
          workspaces: [...snapshot.workspaces, workspace],
          agentProfiles: [
            {
              ...profile,
              lastAccountSummary: { ...profile.lastAccountSummary!, email: null, displayName: profile.name },
              authCredentialHint: null,
            },
          ],
        }),
      },
      { treeCacheKey: null, cache: createClientCacheStorage({ disableIdb: true }) },
    );
    const view = render(<Workbench store={store} platform={{ kind: "desktop" }} storageKey={null} />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      await vi.dynamicImportSettled();
      const nav = within(view.container.querySelector<HTMLElement>(".set-nav")!);
      fireEvent.click(nav.getByRole("button", { name: "账号与模型" }));
      await vi.dynamicImportSettled();
      const settings = within(await screen.findByRole("region", { name: "账号与订阅" }));
      const item = await settings.findByRole("article", { name: profile.name });
      expect(item.querySelector(".acct-profile-id")?.textContent).not.toContain(profile.name);
      const action = settings.getByRole("button", { name: "移除 · Winter archive" });
      expect(item.contains(action)).toBe(true);
      await act(async () => fireEvent.click(action));
      const reset = await screen.findByRole("button", { name: "恢复继承" });
      expect(reset.closest("[role=dialog]")?.textContent).toContain(workspace.name);
      await act(async () => fireEvent.click(reset));
      expect(review).toHaveBeenCalledTimes(2);
      expect(review).toHaveBeenLastCalledWith(
        { action: "unbind", id: binding.id, expectedRevision: binding.updatedAt, version: preview.version },
        undefined,
        expect.stringMatching(/^account-c-/),
      );
    } finally {
      view.unmount();
      store.stop();
      base.dispose();
    }
  });

  it.each(["single", "multiple", "empty", "register", "legacy"] as const)(
    "opens only the explicitly targeted credential draft (%s)",
    async (scenario) => {
      const base = createFixtureClient({ script: false, latencyMs: 0 });
      const snapshot = await base.snapshot();
      const credential = {
        ...snapshot.vaultCredentials![0]!,
        id: "route-choice",
        label: "Gateway route",
        provider: "magpie",
        configRevision: "route-1",
      };
      const codex = snapshot.executors.find((item) => item.id === "codex")!;
      const claude = snapshot.executors.find((item) => item.id === "claude")!;
      const store = createHostStore(
        {
          ...base,
          getUsageQuotas: async () => [],
          snapshot: async () => ({
            ...snapshot,
            workspaces: scenario === "empty" || scenario === "register" ? [] : snapshot.workspaces,
            vaultCredentials: [credential],
            executors: [codex, claude].map((item) => ({
              ...item,
              accountLifecycle: {
                ...item.accountLifecycle,
                reviewedBindings: scenario === "multiple" || (scenario !== "legacy" && item.id === "claude"),
              },
            })),
          }),
        },
        { treeCacheKey: null },
      );
      const view = render(<Workbench store={store} platform={{ kind: "desktop" }} storageKey={null} />);
      try {
        await waitFor(() => expect(store.getState().connection).toBe("live"));
        fireEvent.keyDown(window, { key: ",", ctrlKey: true });
        await vi.dynamicImportSettled();
        await screen.findByRole("dialog", { name: "设置" }, { timeout: 5_000 });
        const nav = within(view.container.querySelector<HTMLElement>(".set-nav")!);
        fireEvent.click(nav.getByRole("button", { name: "账号与模型" }));
        await vi.dynamicImportSettled();
        const row = within(await screen.findByRole("article", { name: credential.label }, { timeout: 5_000 }));
        const chat = row.getByRole<HTMLButtonElement>("button", { name: "去对话" });
        const command = vi.spyOn(store, "command");
        const executorButton = { name: "执行器：Claude Code" };
        if (scenario === "legacy") {
          expect(chat.disabled).toBe(true);
          expect(row.queryByRole("button", { name: "选择工作区" })).toBeNull();
          const upgrade = screen.getByText("请先升级主机再修改账号设置");
          expect(chat.getAttribute("aria-describedby")?.split(" ")).toContain(upgrade.id);
          return;
        }
        if (scenario === "empty" || scenario === "register") {
          expect(chat.disabled).toBe(true);
          fireEvent.click(row.getByRole("button", { name: "选择工作区" }));
          const picker = within(await screen.findByRole("dialog", { name: "选择工作区" }));
          expect(picker.getByText("还没有可用的工作区")).toBeTruthy();
          expect(picker.getByRole("button", { name: "添加工作区" })).toBeTruthy();
          expect(command).not.toHaveBeenCalled();
          if (scenario === "register") {
            fireEvent.click(picker.getByRole("button", { name: "添加工作区" }));
            await vi.dynamicImportSettled();
            const add = within(await screen.findByRole("dialog", { name: "打开文件夹" }));
            fireEvent.change(add.getByRole("textbox", { name: "手动输入路径" }), { target: { value: "/demo/Second" } });
            fireEvent.click(add.getByRole("button", { name: "下一步" }));
            fireEvent.click(add.getByRole("button", { name: "添加工作区" }));
            await add.findByText("工作区已就绪");
            expect(command.mock.calls.map(([type]) => type)).toEqual(["workspace.add"]);
            command.mockClear();
            fireEvent.click(add.getByRole("button", { name: "完成" }));
            await waitFor(() => expect(screen.queryByRole("dialog", { name: "打开文件夹" })).toBeNull());
            expect(screen.queryByRole("button", executorButton)).toBeNull();
          } else {
            // Another view registers two folders while the picker is open. Neither becomes an implicit choice.
            await act(async () => {
              for (const name of ["First", "Second"]) {
                await base.command("workspace.add", { projectId: null, path: `/demo/${name}`, name });
              }
            });
          }
          const second = await picker.findByRole("radio", { name: /Second/ });
          const confirm = picker.getByRole<HTMLButtonElement>("button", { name: "去对话" });
          expect(confirm.disabled).toBe(true);
          fireEvent.click(second);
          expect(second.getAttribute("aria-checked")).toBe("true");
          expect(confirm.disabled).toBe(false);
          fireEvent.click(confirm);
        } else {
          expect(chat.disabled).toBe(false);
          fireEvent.click(chat);
          if (scenario === "multiple") {
            const menu = within(await screen.findByRole("menu"));
            expect(menu.getByRole("menuitem", { name: /Codex/ })).toBeTruthy();
            expect(screen.queryByRole("button", executorButton)).toBeNull();
            fireEvent.click(menu.getByRole("menuitem", { name: /Claude Code/ }));
          } else {
            expect(screen.queryByRole("menuitem")).toBeNull();
          }
        }
        await vi.dynamicImportSettled();
        const agent = await screen.findByRole("button", executorButton, { timeout: 5_000 });
        const draft = agent.closest<HTMLElement>(".newwrap")!;
        expect(draft.textContent).not.toContain(credential.label);
        fireEvent.click(agent);
        const picker = await screen.findByRole("menu");
        fireEvent.click(within(picker).getByRole("button", { name: "账号" }));
        const selected = await screen.findByRole("menuitemradio", { checked: true });
        expect(selected.textContent).toContain(`凭据 · ${credential.label}`);
        expect(selected.textContent).toContain("由网关分配");
        if (scenario === "empty" || scenario === "register")
          expect(draft.querySelector(".new-target-seg.is-workspace")?.textContent).toContain("Second");
        expect(command).not.toHaveBeenCalled();
      } finally {
        view.unmount();
        store.stop();
        base.dispose();
      }
    },
    15_000,
  );

  it("only targets the displayed, verified profile on a capable Host", async () => {
    const base = createFixtureClient({ script: false, latencyMs: 0 });
    try {
      const original = (await base.snapshot()).agentProfiles![0]!;
      const account = {
        ...original.lastAccountSummary!,
        stableIdentity: true,
        workspaceAccountId: "team",
        isActive: true,
      };
      const profile = { ...original, lastAccountSummary: account, configRevision: "profile-2" };
      const binding: ExecutorBinding = {
        executor: profile.executor,
        id: "default",
        scope: { kind: "executor_default" },
        target: { kind: "isolated_profile", profileId: profile.id },
        envOverrides: {},
        customBinary: null,
        updatedAt: 17,
      };
      expect(supportsTargetedLogin({ id: profile.executor })).toBe(false);
      expect(supportsTargetedLogin({ id: profile.executor, accountLifecycle: { targetedLogin: false } })).toBe(false);
      expect(supportsTargetedLogin({ id: profile.executor, accountLifecycle: { targetedLogin: true } })).toBe(true);
      expect(displayedLogin(account, binding, [profile], [])).toMatchObject({
        profile: { id: profile.id },
        localOnly: false,
        review: {
          expectedBindingRevision: 17,
          expectedProfileRevision: "profile-2",
          activeAccountId: account.id,
          activeProvider: account.provider,
          workspaceAccountId: "team",
        },
      });
      expect(displayedLogin(account, binding, [], [])).toBeNull();
      expect(displayedLogin({ ...account, workspaceAccountId: "personal" }, binding, [profile], [])).toBeNull();
      expect(displayedLogin(account, binding, [{ ...profile, loginUnconfirmed: true }], [])).toBeNull();
      expect(displayedLogin({ ...account, source: "native_store" }, undefined, [], [])?.profile).toBeUndefined();
    } finally {
      base.dispose();
    }
  });

  it("does not mark a saved key in a disabled pool as an active login", async () => {
    const base = createFixtureClient({ script: false, latencyMs: 0 });
    try {
      const key = (await base.snapshot()).vaultCredentials![0]!;
      const cred = {
        ...key,
        usedBy: [{ kind: "builtin_engine" as const, dependency: "pool" as const, id: "backup", label: "Backup" }],
      };
      expect(accountRows([], [], [cred], [])[0]?.active).toBe(false);
    } finally {
      base.dispose();
    }
  });

  it("flags expired credentials, partial quota resets and explicit denials using the latest profile observation", async () => {
    const base = createFixtureClient({ script: false, latencyMs: 0 });
    try {
      const snapshot = await base.snapshot();
      const profile = snapshot.agentProfiles![0]!;
      const account = profile.lastAccountSummary!;
      const limits = account.rateLimits!;
      const example = (await base.getUsageQuotas!()).find((item) => item.executor === profile.executor)!;
      const stale = {
        ...example,
        provider: account.provider,
        email: account.email,
        updatedAt: limits.updatedAt - 1,
        stale: true,
        profileId: profile.id,
      };
      const attention = (lastAccountSummary: typeof account) =>
        accountRows(snapshot.executors, [{ ...profile, lastAccountSummary }], [], [stale])[0]?.attention;
      expect(attention(account)).toBe(false);
      const previous = { ...stale, email: "previous@example.invalid", updatedAt: limits.updatedAt + 1 };
      expect(quotaProfile(previous, [profile])).toBeNull();
      const rows = accountRows(snapshot.executors, [profile], [], [previous]);
      expect(rows.some((row) => row.quota === previous)).toBe(false);
      expect(attention({ ...account, expiresAt: Date.now() })).toBe(true);
      expect(attention({ ...account, rateLimits: { ...limits, ordinaryUsageAllowed: false } })).toBe(true);
      const windows = limits.windows.map((item, index) => (index ? { ...item, resetsAt: Date.now() } : item));
      expect(attention({ ...account, rateLimits: { ...limits, windows } })).toBe(true);
    } finally {
      base.dispose();
    }
  });

  it("updates at each account deadline and cancels pending timers on unmount", async () => {
    const base = createFixtureClient({ script: false, latencyMs: 0 });
    const snapshot = await base.snapshot();
    const profiles = snapshot.agentProfiles!;
    const account = profiles[0]!.lastAccountSummary!;
    vi.useFakeTimers();
    try {
      const start = Date.now();
      account.expiresAt = start + 400;
      account.rateLimits!.windows[0]!.resetsAt = start + 100;
      const clock = renderHook(() => useAccountClock({ profiles }));
      act(() => vi.advanceTimersByTime(99));
      expect(clock.result.current).toBe(start);
      act(() => vi.advanceTimersByTime(1));
      expect(clock.result.current).toBe(start + 100);
      act(() => vi.advanceTimersByTime(300));
      expect(clock.result.current).toBe(start + 400);
      clock.unmount();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      base.dispose();
    }
  });

  it("checks a changed login from its row and explains missing readings without probing on open", async () => {
    const base = createFixtureClient({ script: false, latencyMs: 0 });
    const snapshot = await base.snapshot();
    const profile = snapshot.agentProfiles![0]!;
    const account = { ...profile.lastAccountSummary!, authKind: "subscription_oauth" as const };
    const pending = {
      ...profile,
      loginUnconfirmed: true,
      lastAccountSummary: { ...account, email: "detected@example.invalid" },
    };
    const discovered = {
      ...profile,
      id: "profile-discovered",
      name: "Discovered login",
      origin: "discovered" as const,
      loginUnconfirmed: true,
      lastAccountSummary: null,
    };
    const unread = {
      ...profile,
      id: "profile-unread",
      name: "Unread profile",
      loginUnconfirmed: false,
      lastAccountSummary: { ...account, id: "unread", displayName: "Current login", email: null, rateLimits: null },
    };
    const probe = vi.fn(async () => ({ state: "unknown" as const, account: null }));
    const store = createHostStore(
      {
        ...base,
        snapshot: async () => ({
          ...snapshot,
          agentProfiles: [pending, unread, discovered],
          executors: snapshot.executors.map((executor) => ({
            ...executor,
            accountLifecycle: { ...executor.accountLifecycle, reviewedBindings: true },
          })),
        }),
        getUsageQuotas: async () => [
          UsageExecutorQuota.parse({
            id: "empty-window-list",
            profileId: unread.id,
            executor: unread.executor,
            executorLabel: "Codex",
            source: "isolated_profile",
            windows: [],
          }),
        ],
        profiles: { ...base.profiles!, probe },
      },
      { treeCacheKey: null, cache: createClientCacheStorage({ disableIdb: true }) },
    );
    const view = render(<Workbench store={store} platform={{ kind: "desktop" }} storageKey={null} />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      await vi.dynamicImportSettled();
      const settings = within(await screen.findByRole("dialog", { name: "设置" }, { timeout: 10_000 }));
      fireEvent.click(await settings.findByRole("button", { name: "账号与模型" }, { timeout: 10_000 }));
      await vi.dynamicImportSettled();
      const changed = within(await settings.findByRole("article", { name: pending.name }, { timeout: 10_000 }));
      const missing = within(await screen.findByRole("article", { name: unread.name }));
      expect(missing.queryByText("当前登录暂无额度读数")).toBeNull();
      expect(missing.queryByRole("button", { name: "检测状态" })).toBeNull();
      const initial = within(screen.getByRole("article", { name: discovered.name }));
      expect(initial.getByRole("button", { name: "检测状态" })).toBeTruthy();
      expect(initial.queryByRole("button", { name: "登录" })).toBeNull();
      expect(initial.queryByRole("button", { name: "去对话" })).toBeNull();
      expect(missing.queryByText("额度未知")).toBeNull();
      expect(changed.queryByText("使用前请先核对登录状态。")).toBeNull();
      expect(
        missing.getByRole<HTMLButtonElement>("button", { name: "去对话", description: /Current login/ }).disabled,
      ).toBe(false);
      expect(changed.queryByRole("button", { name: "去对话" })).toBeNull();
      expect(changed.queryByRole("meter")).toBeNull();
      expect(probe).not.toHaveBeenCalled();
      const check = changed.getByRole("button", {
        name: "检测状态",
        description: /detected@example.invalid.*还没确认登录/,
      });
      check.focus();
      await act(async () => fireEvent.click(check));
      expect(probe).toHaveBeenCalledWith(pending.id, expect.any(AbortSignal));
      await waitFor(() => expect(document.activeElement).toBe(check));
      expect(changed.queryByRole("button", { name: "去对话" })).toBeNull();
      fireEvent.click(missing.getByRole("button", { name: "更多操作" }));
      await act(async () => fireEvent.click(await screen.findByRole("menuitem", { name: "检测状态" })));
      expect(probe).toHaveBeenLastCalledWith(unread.id, expect.any(AbortSignal));
      expect(probe).toHaveBeenCalledTimes(2);
      expect(initial.queryByText(/还没确认登录/)).toBeNull();
      const firstCheck = initial.getByRole("button", { name: "检测状态" });
      firstCheck.focus();
      await act(async () => fireEvent.click(firstCheck));
      expect(initial.getByRole("status").textContent).toContain("暂时无法确认");
      expect(document.activeElement).toBe(firstCheck);
      expect(initial.queryByRole("button", { name: "去对话" })).toBeNull();
      expect(missing.getByRole<HTMLButtonElement>("button", { name: "去对话" }).disabled).toBe(false);
      const search = view.container.querySelector<HTMLInputElement>(".account-center-search input")!;
      search.focus();
      fireEvent.change(search, { target: { value: "Current login" } });
      expect(screen.getByRole("article", { name: unread.name })).toBeTruthy();
      expect(screen.queryByRole("article", { name: pending.name })).toBeNull();

      fireEvent.change(search, { target: { value: "" } });
      fireEvent.click(screen.getByRole("button", { name: "需处理" }));
      const pendingRow = within(screen.getByRole("article", { name: pending.name }));
      const retry = pendingRow.getByRole("button", { name: "检测状态" });
      retry.focus();
      await act(async () => fireEvent.click(retry));
      expect(probe).toHaveBeenCalledTimes(4);
      // The confirmed fixture profile arrives in a later profiles.updated event.
      await act(async () => {
        await base.profiles!.update(profile.id, { name: profile.name });
      });
      await waitFor(() => expect(screen.queryByRole("article", { name: profile.name })).toBeNull());
      await waitFor(() => expect(document.activeElement).toBe(search));
    } finally {
      view.unmount();
      store.stop();
      base.dispose();
    }
  });

  it("explains recovery for an expired alternative without switching or starting a login", async () => {
    const base = createFixtureClient({ script: false, latencyMs: 0, accountList: "study" });
    const snapshot = await base.snapshot();
    const codex = snapshot.executors.find((entry) => entry.id === "codex")!;
    const auth = codex.auth!;
    const active = { ...auth.accounts[0]!, stableIdentity: true, isActive: true, source: "native_store" as const };
    codex.auth = {
      ...auth,
      state: "authenticated",
      canSwitchAccount: true,
      accounts: [
        {
          ...active,
          email: "same@example.invalid",
          orgOrWorkspace: "Studio",
          organizationId: "first-org",
          authKind: "api_key",
          status: "rate_limited",
        },
        {
          ...active,
          email: "same@example.invalid",
          orgOrWorkspace: "Studio",
          organizationId: "other-org",
          id: "expired-alt",
          authKind: "subscription_oauth",
          status: "expired",
          isActive: false,
        },
        {
          ...active,
          email: "former@example.invalid",
          id: "invalid-alt",
          authKind: "subscription_oauth",
          status: "invalid",
          expiresAt: null,
          isActive: false,
        },
      ],
      activeAccountId: active.id,
      canLogout: true,
      methods: [auth.methods.find((method) => method.channel === "protocol_device_code")!],
    };
    snapshot.executorBindings = [];
    const start = vi.spyOn(base.agentAuth!, "start");
    const change = vi.spyOn(base.agentAuth!, "switchAccount");
    const store = createHostStore(
      { ...base, getUsageQuotas: async () => [], snapshot: async () => snapshot },
      { treeCacheKey: null },
    );
    const view = render(<Workbench store={store} platform={{ kind: "desktop" }} storageKey={null} />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      await vi.dynamicImportSettled();
      const settings = within(await screen.findByRole("dialog", { name: "设置" }, { timeout: 10_000 }));
      fireEvent.click(await settings.findByRole("button", { name: "账号与模型" }, { timeout: 10_000 }));
      await vi.dynamicImportSettled();
      const row = within(await settings.findByRole("article", { name: codex.name }, { timeout: 10_000 }));
      expect(row.getByText(/first-org/)).toBeTruthy();
      expect(row.getByText(/other-org/)).toBeTruthy();
      expect(row.getByText(/已过期/)).toBeTruthy();
      expect(row.getByText(/登录已失效/)).toBeTruthy();
      const search = view.container.querySelector<HTMLInputElement>(".account-center-search input")!;
      fireEvent.change(search, { target: { value: "former@" } });
      expect(row.queryByText(/other-org/)).toBeNull();
      expect(row.getByText(/first-org/)).toBeTruthy();
      expect(row.getByText(/登录时选这个账号/)).toBeTruthy();
      expect(row.getByText(/登录已失效/)).toBeTruthy();
      expect(row.queryByText("可用")).toBeNull();
      expect(row.getAllByText(/可能按量计费/)).toHaveLength(1);
      fireEvent.click(row.getByRole("button", { name: "登录方式" }));
      const dialog = within(await screen.findByRole("dialog", { name: /登录 Codex/ }));
      expect(dialog.getByText(/命令行工具/)).toBeTruthy();
      fireEvent.click(dialog.getByRole("button", { name: "取消" }));
      expect(start).not.toHaveBeenCalled();
      expect(change).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      store.stop();
      base.dispose();
    }
  });

  it("opens the matching sign-in scope without starting auth, even with a single shared method", async () => {
    const base = createFixtureClient({ script: false, latencyMs: 0, accountList: "study" });
    const snapshot = await base.snapshot();
    const codex = snapshot.executors.find((entry) => entry.id === "codex")!;
    const auth = codex.auth!;
    const active = { ...auth.accounts[0]!, stableIdentity: true, isActive: true, source: "native_store" as const };
    codex.auth = {
      ...auth,
      state: "authenticated",
      accounts: [active],
      activeAccountId: active.id,
      canLogout: true,
      methods: [auth.methods.find((method) => method.channel === "protocol_device_code")!],
    };
    snapshot.executorBindings = [];
    const expired = snapshot.agentProfiles![0]!;
    expired.lastAccountSummary = { ...expired.lastAccountSummary!, status: "expired", authKind: "subscription_oauth" };
    const start = vi.spyOn(base.agentAuth!, "start");
    const logout = vi.spyOn(base.agentAuth!, "logout");
    const store = createHostStore({ ...base, snapshot: async () => snapshot }, { treeCacheKey: null });
    const view = render(<Workbench store={store} platform={{ kind: "desktop" }} storageKey={null} />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      await vi.dynamicImportSettled();
      const settings = within(await screen.findByRole("dialog", { name: "设置" }, { timeout: 10_000 }));
      fireEvent.click(await settings.findByRole("button", { name: "账号与模型" }, { timeout: 10_000 }));
      await vi.dynamicImportSettled();
      const row = within(await settings.findByRole("article", { name: codex.name }, { timeout: 10_000 }));
      expect(row.queryByRole("button", { name: /重新登录|退出登录/ })).toBeNull();
      const menu = row.getByRole("button", { name: "更多操作" });
      menu.focus();
      fireEvent.click(menu);
      expect(await screen.findByRole("menuitem", { name: "退出登录" })).toBeTruthy();
      fireEvent.click(screen.getByRole("menuitem", { name: "选择登录方式" }));
      const shared = within(await screen.findByRole("dialog", { name: /登录 Codex/ }));
      expect(shared.getByText(/命令行工具/)).toBeTruthy();
      expect(shared.getByText("选择登录方式")).toBeTruthy();
      fireEvent.click(shared.getByRole("button", { name: "取消" }));
      await waitFor(() => expect(document.activeElement).toBe(menu));
      const study = within(screen.getByRole("article", { name: /02 · Acme/ }));
      expect(study.getByRole<HTMLButtonElement>("button", { name: "去对话" }).disabled).toBe(false);
      const profile = within(screen.getByRole("article", { name: expired.name }));
      expect(profile.queryByRole("button", { name: "去对话" })).toBeNull();
      const recover = profile.getByRole("button", { name: "重新登录" });
      recover.focus();
      fireEvent.click(recover);
      const isolated = within(await screen.findByRole("dialog", { name: /登录 Codex/ }));
      expect(isolated.getByText(/账号 · 01 · Acme/)).toBeTruthy();
      expect(isolated.queryByText(/命令行工具/)).toBeNull();
      fireEvent.click(isolated.getByRole("button", { name: "取消" }));
      await waitFor(() => expect(document.activeElement).toBe(recover));
      expect(start).not.toHaveBeenCalled();
      expect(logout).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      store.stop();
      base.dispose();
    }
  });

  it("uses the newest matching quota expiry for both the login badge and recovery action", async () => {
    const base = createFixtureClient({ script: false, latencyMs: 0, accountList: "study" });
    const snapshot = await base.snapshot();
    const codex = snapshot.executors.find((e) => e.id === "codex")!;
    const auth = codex.auth!;
    const active = {
      ...auth.accounts[0]!,
      stableIdentity: true,
      isActive: true,
      status: "active" as const,
      authKind: "subscription_oauth" as const,
      source: "native_store" as const,
      expiresAt: null,
      rateLimits: { windows: [], ordinaryUsageAllowed: true, spendControlReached: false, updatedAt: Date.now() },
    };
    codex.auth = { ...auth, state: "authenticated", accounts: [active], activeAccountId: active.id, canLogout: true };
    snapshot.executorBindings = [];
    const quota = UsageExecutorQuota.parse({
      id: "observed-expiry",
      executor: codex.id,
      executorLabel: codex.name,
      source: "native_account",
      nativeAccountId: active.id,
      provider: active.provider,
      organizationId: active.organizationId,
      workspaceAccountId: active.workspaceAccountId,
      windows: [],
      status: "expired",
      updatedAt: active.rateLimits.updatedAt + 1,
    });
    const getUsageQuotas = vi
      .fn()
      .mockResolvedValueOnce([quota])
      .mockResolvedValue([{ ...quota, updatedAt: active.rateLimits.updatedAt - 1 }]);
    const store = createHostStore({ ...base, getUsageQuotas, snapshot: async () => snapshot }, { treeCacheKey: null });
    const view = render(<Workbench store={store} platform={{ kind: "desktop" }} storageKey={null} />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      await vi.dynamicImportSettled();
      const settings = within(await screen.findByRole("dialog", { name: "设置" }, { timeout: 10_000 }));
      fireEvent.click(await settings.findByRole("button", { name: "账号与模型" }, { timeout: 10_000 }));
      await vi.dynamicImportSettled();
      const row = within(await settings.findByRole("article", { name: codex.name }, { timeout: 10_000 }));
      expect(await row.findByRole("button", { name: "重新登录" })).toBeTruthy();
      expect(row.getAllByText("已过期")).toHaveLength(1);
      expect(row.queryByText("可用")).toBeNull();
      expect(row.queryByRole("button", { name: "去对话" })).toBeNull();
      fireEvent.click(view.container.querySelector(".account-center-refresh")!);
      await waitFor(() => expect(row.queryByText("已过期")).toBeNull());
      expect(row.queryByRole("button", { name: "重新登录" })).toBeNull();
      expect(getUsageQuotas).toHaveBeenCalledTimes(2);
    } finally {
      view.unmount();
      store.stop();
      base.dispose();
    }
  });

  it("hides saved profile percentages and detail windows on refusal until a new read succeeds", async () => {
    const base = createFixtureClient({ script: false, latencyMs: 0, accountList: "study" });
    const getUsageQuotas = vi.fn(async (): Promise<UsageExecutorQuota[]> => []);
    const store = createHostStore({ ...base, getUsageQuotas }, { treeCacheKey: null });
    const view = render(<Workbench store={store} platform={{ kind: "desktop" }} storageKey={null} />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      await vi.dynamicImportSettled();
      await screen.findByRole("dialog", { name: "设置" }, { timeout: 5_000 });
      const nav = within(view.container.querySelector<HTMLElement>(".set-nav")!);
      fireEvent.click(nav.getByRole("button", { name: "账号与模型" }));
      await vi.dynamicImportSettled();
      await screen.findByRole("article", { name: /02 · Acme/ });
      const refresh = view.container.querySelector<HTMLButtonElement>(".account-center-refresh")!;
      expect(screen.queryByRole("button", { name: "全部" })).toBeNull();
      const activeFilter = screen.getByRole("button", { name: "正在使用" });
      fireEvent.click(activeFilter);
      expect(activeFilter.getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(activeFilter);
      expect(activeFilter.getAttribute("aria-pressed")).toBe("false");
      const filterMenu = screen.getByRole("button", { name: "筛选" });
      fireEvent.click(filterMenu);
      const compactMenu = within(await screen.findByRole("menu"));
      expect(compactMenu.getByText(refresh.getAttribute("aria-label")!)).toBeTruthy();
      fireEvent.click(compactMenu.getByText("正在使用"));
      expect(activeFilter.getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(activeFilter);
      const article = await screen.findByRole("article", { name: /02 · Acme/ });
      const row = within(article);
      const checkSummary = async () => {
        expect((await row.findByRole("meter")).getAttribute("aria-valuetext")).toContain("剩余 64%");
        expect(row.getByText(/7 天窗口 · 剩余 72%/)).toBeTruthy();
        await waitFor(() => expect(refresh.disabled).toBe(false));
      };
      await checkSummary();
      const details = row.getByRole("button", { name: "额度使用" });
      const windows = document.getElementById(details.getAttribute("aria-controls")!);
      expect(windows?.textContent).toContain("7 天窗口");
      expect(details.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(details);
      expect(details.getAttribute("aria-expanded")).toBe("true");
      fireEvent.click(details);
      expect(details.getAttribute("aria-expanded")).toBe("false");
      for (const code of [401, 403]) {
        getUsageQuotas.mockRejectedValueOnce(new HostRequestError(code, "forbidden", "Denied"));
        fireEvent.click(refresh);
        await row.findByText(/没有读取额度的权限/);
        expect(row.queryByRole("meter")).toBeNull();
        expect(article.textContent).not.toMatch(/64%|72%/);
        await waitFor(() => expect(refresh.disabled).toBe(false));
        fireEvent.click(refresh);
        await checkSummary();
      }
      expect(getUsageQuotas).toHaveBeenCalledTimes(5);
    } finally {
      view.unmount();
      store.stop();
      base.dispose();
    }
  });

  it("rechecks stale profile quota in place and restores the chat action on fresh evidence", async () => {
    const base = createFixtureClient({ script: false, latencyMs: 0 });
    const profile = (await base.snapshot()).agentProfiles![0]!;
    const example = (await base.getUsageQuotas!()).find((item) => item.executor === profile.executor)!;
    const observation = {
      ...example,
      source: "isolated_profile" as const,
      profileId: profile.id,
      provider: profile.lastAccountSummary!.provider,
      email: profile.lastAccountSummary!.email,
      updatedAt: Date.now(),
      stale: false,
      windows: [{ ...example.windows[0]!, usedPercent: 100, resetsAt: Date.now() }],
    };
    const getUsageQuotas = vi.fn(async (_signal?: AbortSignal, force?: boolean) => [
      force
        ? { ...observation, windows: [{ ...observation.windows[0]!, usedPercent: 20, resetsAt: Date.now() + 60000 }] }
        : observation,
    ]);
    const probe = vi.fn(async () => ({ state: "unknown" as const, account: null }));
    const store = createHostStore(
      { ...base, getUsageQuotas, profiles: { ...base.profiles!, probe } },
      { treeCacheKey: null },
    );
    const view = render(<Workbench store={store} platform={{ kind: "desktop" }} storageKey={null} />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      await vi.dynamicImportSettled();
      await screen.findByRole("dialog", { name: "设置" }, { timeout: 5_000 });
      const nav = within(view.container.querySelector<HTMLElement>(".set-nav")!);
      fireEvent.click(nav.getByRole("button", { name: "账号与模型" }));
      await vi.dynamicImportSettled();
      const row = within(await screen.findByRole("article", { name: profile.name }, { timeout: 5_000 }));
      await row.findByText("快照已过时");
      expect(row.queryByRole("meter")).toBeNull();
      expect(row.queryByText(/剩余 0%/)).toBeNull();
      expect(row.getByRole("button", { name: "去对话" })).toBeTruthy();
      await act(async () => fireEvent.click(row.getByRole("button", { name: "重新检查", description: /快照已过时/ })));
      expect(probe).toHaveBeenCalledWith(profile.id, expect.any(AbortSignal));
      expect(getUsageQuotas).toHaveBeenCalledTimes(1);
      expect(row.getByText("快照已过时")).toBeTruthy();
      fireEvent.click(view.container.querySelector(".account-center-refresh")!);
      expect((await row.findByRole("meter")).getAttribute("aria-valuetext")).toContain("剩余 80%");
      expect(row.getByRole("button", { name: "去对话" })).toBeTruthy();
      expect(getUsageQuotas).toHaveBeenCalledTimes(2);
      expect(getUsageQuotas.mock.calls[1]?.[1]).toBe(true);
    } finally {
      view.unmount();
      store.stop();
      base.dispose();
    }
  });

  it("offers verified local Magpie recovery without treating a gateway identity as a chat target", async () => {
    const base = createFixtureClient({ script: false, latencyMs: 0 });
    const quota = (await base.getUsageQuotas!()).find(
      (row) => row.source === "gateway_live" && row.status === "expired",
    )!;
    const remote = {
      ...quota,
      id: "other",
      gateway: { ...quota.gateway!, key: "other", origin: "https://other.example.invalid" },
    };
    const legacy = { ...quota, id: "legacy", gateway: undefined };
    const failed = { ...quota, id: "failed", status: "error" as const, accountLabel: "Transient" };
    const quotas = [quota, remote, legacy, failed];
    const rows = accountRows([], [], [], quotas);
    expect(new Set(rows.map((row) => row.service)).size).toBe(3);
    const getUsageQuotas = vi.fn(async () => quotas);
    const magpieApp = vi.fn(async (_action: "open" | "check") => true);
    const openExternal = vi.fn();
    const store = createHostStore({ ...base, getUsageQuotas }, { treeCacheKey: null });
    const view = render(
      <Workbench store={store} platform={{ kind: "desktop", magpieApp, openExternal }} storageKey={null} />,
    );
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      await vi.dynamicImportSettled();
      await screen.findByRole("dialog", { name: "设置" }, { timeout: 5_000 });
      const nav = within(view.container.querySelector<HTMLElement>(".set-nav")!);
      fireEvent.click(nav.getByRole("button", { name: "账号与模型" }));
      await vi.dynamicImportSettled();
      const center = within(await screen.findByRole("region", { name: "账号与订阅" }));
      const open = await center.findByRole("button", { name: "前往 Magpie" });
      const error = within(center.getByRole("article", { name: /Transient/ }));
      expect(error.getByText("异常")).toBeTruthy();
      expect(error.getByRole("button", { name: "重读快照" })).toBeTruthy();
      expect(error.queryByText(/重新授权/)).toBeNull();
      const local = within(open.closest("article")!);
      expect(local.getByText(/127\.0\.0\.1:3425/)).toBeTruthy();
      expect(local.queryByText("额度已用尽")).toBeNull();
      expect(local.queryByRole("button", { name: "去对话" })).toBeNull();
      expect(local.queryByRole("button", { name: "重新登录" })).toBeNull();
      await act(async () => fireEvent.click(open));
      expect(magpieApp.mock.calls).toEqual([["check"], ["open"]]);
      expect(openExternal).not.toHaveBeenCalled();
      expect(getUsageQuotas).toHaveBeenCalledTimes(1);
      expect(local.getByText("需重新登录")).toBeTruthy();
      await act(async () => fireEvent.click(local.getByRole("button", { name: "重读快照" })));
      expect(getUsageQuotas).toHaveBeenCalledTimes(2);
      expect(local.getByText("需重新登录")).toBeTruthy();
      getUsageQuotas.mockResolvedValueOnce([{ ...quota, status: "active" }, remote, legacy, failed]);
      const recheck = local.getByRole("button", { name: "重读快照" });
      recheck.focus();
      await act(async () => fireEvent.click(recheck));
      await waitFor(() => expect(local.queryByText("需重新登录")).toBeNull());
      expect(local.queryByRole("button", { name: "前往 Magpie" })).toBeNull();
      expect(local.queryByRole("button", { name: "去对话" })).toBeNull();
      expect(document.activeElement).toBe(local.getByRole("button", { name: "重读快照" }));
    } finally {
      view.unmount();
      store.stop();
      base.dispose();
    }
  });

  it("keeps a profile's CLI roster out of shared login choices even on older Hosts", async () => {
    const base = createFixtureClient({ script: false, latencyMs: 0 });
    try {
      const executor = (await base.snapshot()).executors.find((item) => item.id === "codex")!;
      const login = { ...executor.auth!.accounts[0]!, source: "native_store" as const };
      const auth = {
        ...executor.auth!,
        accounts: [login],
        activeAccountId: login.id,
        canSwitchAccount: true,
        canPinAccount: true,
      };
      const binding: ExecutorBinding = {
        id: "selected",
        executor: "codex",
        scope: { kind: "executor_default" },
        target: { kind: "isolated_profile", profileId: "profile" },
        updatedAt: 1,
        envOverrides: {},
        customBinary: null,
      };
      const legacy = { ...executor, auth };
      const scoped = { ...legacy, auth: { ...auth, accounts: [{ ...login, source: "isolated_profile" as const }] } };
      for (const view of [accountChoiceExecutor(legacy, [binding], []), accountChoiceExecutor(scoped, [], [])]) {
        expect(view.auth).toMatchObject({
          accounts: [],
          activeAccountId: null,
          canSwitchAccount: false,
          canPinAccount: false,
        });
        expect(accountRows([view], [], [], [])).toEqual([]);
      }
      expect(legacy.auth.accounts).toEqual([login]);
      const local = accountChoiceExecutor(
        legacy,
        [{ ...binding, scope: { kind: "workspace", workspaceId: "work" } }],
        [],
      );
      expect(local).toBe(legacy);
      expect(accountRows([local], [], [], [])).toHaveLength(1);
    } finally {
      base.dispose();
    }
  });

  it("separates the same native ID across organizations and ignores ambiguous and gateway observations", async () => {
    const base = createFixtureClient({ script: false, latencyMs: 0 });
    try {
      const snapshot = await base.snapshot();
      const executor = snapshot.executors.find((item) => item.id === "codex")!;
      const native = executor.auth!.accounts[0]!;
      const accounts = ["west", "east"].map((organizationId) => ({ ...native, organizationId }));
      const example = (await base.getUsageQuotas!()).find((item) => item.executor === "codex")!;
      const quotas = accounts.map((item) => ({
        ...example,
        nativeAccountId: item.id,
        organizationId: item.organizationId,
        id: item.organizationId,
        provider: item.provider,
      }));
      const rows = accountRows([{ ...executor, auth: { ...executor.auth!, accounts } }], [], [], quotas.toReversed());
      expect(rows.map((item) => item.quota?.id)).toEqual(["west", "east"]);
      expect(quotaNativeAccount({ ...quotas[0]!, source: "gateway_live" }, accounts)).toBeUndefined();
      expect(quotaNativeAccount(quotas[0]!, [...accounts, accounts[0]!])).toBeUndefined();
      expect(new Set(rows.map((item) => item.key)).size).toBe(2);
    } finally {
      base.dispose();
    }
  });
  it("uses distinct quota and draft contexts across Hosts, epochs and permission changes", async () => {
    const base = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(base, { treeCacheKey: null });
    try {
      const snapshot = await base.snapshot();
      const context = {
        key: "same",
        reference: null,
        host: snapshot.host,
        name: null,
        local: true,
        enabled: true,
        path: null,
        observations: [],
        observedAt: null,
        capabilities: null,
        authorization: null,
        paths: [],
        mode: "auto" as const,
        connection: "live" as const,
        error: null,
      };
      const key = accountQuotaResource(context).key;
      const second = accountQuotaResource({ ...context, host: { ...snapshot.host, id: "second" } }).key;
      const changed = accountQuotaResource({ ...context, host: { ...snapshot.host, dataEpoch: "new" } }).key;
      const revoked = accountQuotaResource({ ...context, capabilities: [] }).key;
      expect(new Set([key, second, changed, revoked]).size).toBe(4);
      const draft = (hostId: string, dataEpoch: string, grantId: string, workspaceId = "one") =>
        accountDraftScope({ ...store, scopeForResource: () => ({ hostId, dataEpoch, grantId }) }, workspaceId);
      const scopes = [
        draft("first", "old", "user"),
        draft("second", "old", "user"),
        draft("first", "new", "user"),
        draft("first", "old", "other"),
        draft("first", "old", "user", "two"),
      ];
      expect(new Set(scopes).size).toBe(5);
      const fetcher = vi.fn(async () => "first");
      await Promise.all([
        store.resources!.read(key, fetcher, { staleTimeMs: 30000 }),
        store.resources!.read(key, fetcher, { staleTimeMs: 30000 }),
      ]);
      await store.resources!.read(key, fetcher, { staleTimeMs: 30000 });
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(store.resources!.peek(second)).toBeNull();
      expect(store.resources!.peek(revoked)).toBeNull();
    } finally {
      base.dispose();
    }
  });
  it("keeps search and account context accessible and returns to the signed-in profile after closing the wizard", async () => {
    const base = createFixtureClient({ script: false, latencyMs: 0, accountList: "large" });
    const auth = base.agentAuth!;
    const store = createHostStore({
      ...base,
      snapshot: async (signal) => {
        const snap = await base.snapshot(signal);
        return {
          ...snap,
          executors: snap.executors.map((item) => ({
            ...item,
            accountLifecycle: {
              ...("accountLifecycle" in item && typeof item.accountLifecycle === "object" ? item.accountLifecycle : {}),
              targetedLogin: true,
            },
          })),
        };
      },
      agentAuth: {
        ...auth,
        async *events(id) {
          const session = await auth.get(id);
          yield { type: "auth.state", session: { ...session, state: "succeeded" } };
        },
      },
    });
    const openExternal = vi.fn();
    const view = render(<Workbench store={store} platform={{ kind: "desktop", openExternal }} storageKey={null} />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      await vi.dynamicImportSettled();
      await screen.findByRole("dialog", { name: "设置" }, { timeout: 5_000 });
      const nav = within(view.container.querySelector<HTMLElement>(".set-nav")!);
      fireEvent.click(nav.getByRole("button", { name: "账号与模型" }));
      await vi.dynamicImportSettled();
      const input = await screen.findByLabelText<HTMLInputElement>(
        "搜索账号、组织或服务",
        { selector: ".account-center-search input" },
        { timeout: 5_000 },
      );
      await waitFor(() => expect(document.activeElement?.textContent).toBe("账号与模型"));
      input.focus();
      fireEvent.change(input, { target: { value: "missing-identity" } });
      fireEvent.keyDown(input, { key: "Escape" });
      expect(input.value).toBe("");
      expect(document.activeElement).toBe(input);
      fireEvent.change(input, { target: { value: "team-32" } });
      const row = await screen.findByRole("article", { name: /32 · Acme/ });
      const meter = within(row).getByRole("meter", { name: /32 · Acme/ });
      expect(meter.getAttribute("aria-valuetext")).toContain("剩余 <1%");
      expect(within(row).getByRole("button", { name: "去对话", description: /32 · Acme.*剩余 <1%/ })).toBeTruthy();
      const weekly = within(row).getByText(/7 天窗口 · 剩余 72% · 已用 28% · .*重置/);
      expect(weekly.childNodes).toHaveLength(1);
      expect(row.querySelector("details")).toBeNull();
      expect(within(row).getByRole("button", { name: "更多操作" })).toBeTruthy();
      expect(within(row).queryByRole("button", { name: "重新登录" })).toBeNull();
      within(row).getByRole("button", { name: "更多操作" }).focus();
      expect(view.container.querySelector(".account-center-row")).toBeNull();
      const scroll = vi.spyOn(row, "scrollIntoView");
      input.focus();
      fireEvent.keyDown(input, { key: "Escape" });
      await waitFor(() => expect(document.activeElement).toBe(row));
      expect(input.value).toBe("");
      expect(scroll).toHaveBeenCalledWith({ block: "nearest", behavior: "instant" });
      expect(view.container.querySelectorAll(".acct-profile-row").length).toBeGreaterThan(31);
      input.focus();
      fireEvent.change(input, { target: { value: "team-32" } });
      const login = within(row).getByRole("button", { name: "更多操作" });
      const pane = vi.spyOn(login.closest(".set-main")!, "getBoundingClientRect");
      pane.mockReturnValue(new DOMRect(0, 60, 820, 800));
      const bounds = vi.spyOn(login, "getBoundingClientRect").mockReturnValue(new DOMRect(580, 573, 120, 44));
      const reveal = vi.spyOn(login, "scrollIntoView");
      login.focus();
      expect(reveal).not.toHaveBeenCalled();
      fireEvent.click(login);
      fireEvent.click(await screen.findByRole("menuitem", { name: "选择登录方式" }));
      const first = await screen.findByRole("dialog", { name: /登录 Codex/ });
      expect(within(first).getByText(/更换登录会影响使用此账号的对话和账号池/)).toBeTruthy();
      pane.mockReturnValue(new DOMRect(0, 60, 820, 540));
      fireEvent.click(within(first).getByRole("button", { name: "取消" }));
      await waitFor(() => expect(document.activeElement).toBe(login));
      expect(reveal).toHaveBeenCalledWith({ block: "center", inline: "nearest", behavior: "instant" });
      expect(input.value).toBe("team-32");
      expect(openExternal).not.toHaveBeenCalled();
      input.focus();
      reveal.mockClear();
      const header = vi.spyOn(login.closest(".set-veil")!.querySelector(".set-hd")!, "getBoundingClientRect");
      header.mockReturnValue(new DOMRect(0, 0, 844, 44));
      pane.mockReturnValue(new DOMRect(0, 0, 844, 390));
      bounds.mockReturnValue(new DOMRect(725, 37, 90, 44));
      login.focus();
      expect(reveal).toHaveBeenCalledTimes(1);
      header.mockRestore();
      bounds.mockRestore();
      pane.mockRestore();
      fireEvent.click(login);
      fireEvent.click(await screen.findByRole("menuitem", { name: "选择登录方式" }));
      const dialog = await screen.findByRole("dialog", { name: /登录 Codex/ });
      expect(within(dialog).getByText("ChatGPT 账号")).toBeTruthy();
      expect(within(dialog).getByText("ChatGPT 设备码")).toBeTruthy();
      fireEvent.click(within(dialog).getByRole("button", { name: "继续" }));
      await within(dialog).findByText(/Codex 已就绪/);
      expect(openExternal).toHaveBeenCalledTimes(1);
      expect(input.value).toBe("team-32");
      fireEvent.click(within(dialog.querySelector<HTMLElement>(".wiz-f")!).getByRole("button", { name: "关闭" }));
      await waitFor(() => expect(document.activeElement?.getAttribute("aria-label")).toMatch(/32 · Acme/));
      expect(input.value).toBe("");
    } finally {
      view.unmount();
      store.stop();
      base.dispose();
    }
  });

  it("retries the account read and shows each subscription even when the executor and display names match", async () => {
    const base = createFixtureClient({ script: false, latencyMs: 0 });
    const codex = (await base.getUsageQuotas!()).find((row) => row.executor === "codex")!;
    const getUsageQuotas = vi.fn(async () => [
      { ...codex, id: "one", accountLabel: "Studio", email: "work@example.org", plan: "Pro" },
      {
        ...codex,
        id: "two",
        accountLabel: "Studio",
        email: "personal@example.org",
        plan: "Free",
        status: "expired" as const,
        windows: [],
      },
    ]);
    getUsageQuotas.mockRejectedValueOnce(new Error("Quota read interrupted"));
    const getUsageSummary = vi.fn(base.getUsageSummary!);
    const store = createHostStore({ ...base, getUsageQuotas, getUsageSummary }, { treeCacheKey: null });
    const view = render(<Workbench store={store} platform={{ kind: "desktop" }} storageKey={null} />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      await vi.dynamicImportSettled();
      await screen.findByRole("dialog", { name: "设置" }, { timeout: 5_000 });
      const nav = within(view.container.querySelector<HTMLElement>(".set-nav")!);
      fireEvent.click(nav.getByRole("button", { name: "账号与模型" }));
      await vi.dynamicImportSettled();
      await screen.findByRole("region", { name: "账号与订阅" }, { timeout: 5_000 });
      const overview = within(view.container.querySelector<HTMLElement>('[data-setting="accounts.overview"]')!);
      expect((await overview.findByRole("alert")).textContent).toContain("Quota read interrupted");
      fireEvent.click(overview.getByRole("button", { name: "重试" }));
      const cards = await overview.findAllByRole("article", { name: /Studio/ });
      expect(cards).toHaveLength(2);
      expect(cards[0]?.textContent).toContain("work@example.org · Studio");
      expect(cards[0]?.textContent).toContain("Pro");
      expect(cards[1]?.textContent).toContain("personal@example.org · Studio");
      expect(cards[1]?.textContent).toContain("Free");
      expect(overview.getByRole("tab", { name: /全部/ }).getAttribute("aria-selected")).toBe("true");
      fireEvent.click(overview.getByRole("tab", { name: /需重新登录/ }));
      expect(overview.getAllByRole("article", { name: /Studio/ })).toHaveLength(1);
      expect(getUsageQuotas).toHaveBeenCalledTimes(2);
      expect(getUsageSummary).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      base.dispose();
    }
  });

  it("hides already-adopted local services, adopts + auto-verifies pending ones with ready banner, supports models/bindings/overflow actions, and handles 409 force-delete", async () => {
    let credentials: HostCredential[] = [
      {
        id: "cred-magpie",
        referenceVersion: "f".repeat(64),
        label: "Magpie 本地网关",
        kind: "custom_gateway",
        provider: "magpie",
        hint: "local",
        baseUrl: "http://127.0.0.1:3425/v1/",
        region: null,
        headerNames: [],
        verifyStatus: "ok",
        lastVerifiedAt: 100,
        usedBy: [{ kind: "builtin_engine" as const, id: "ramulus", label: "Built-in Engine" }],
        createdAt: 100,
        updatedAt: 100,
      },
    ];
    let bindings: ExecutorBinding[] = [
      {
        id: "bind-codex-proxy",
        executor: "codex",
        scope: { kind: "executor_default" },
        target: { kind: "native_default" },
        envOverrides: { HTTPS_PROXY: "http://127.0.0.1:7890" },
        customBinary: "/opt/bin/codex",
        updatedAt: 90,
      },
    ];
    const profiles: AgentProfile[] = [
      {
        id: "prof-work",
        executor: "codex",
        name: "公司工作号",
        mode: "managed",
        directory: "/Users/dev/.ramulus/agent-profiles/codex/prof-work",
        clonedFromDefault: true,
        envOverrides: {},
        lastAccountSummary: null,
        createdAt: 100,
        updatedAt: 100,
      },
    ];

    const second = { ...profiles[0]!, id: "prof-second" };
    const duplicateNames = [...profiles, second];
    const quota = {
      profileId: "prof-second",
      profileName: second.name,
      executor: "codex",
      source: "live_probe" as const,
    };
    expect(quotaProfile(quota, duplicateNames)?.id).toBe("prof-second");
    expect(quotaProfile({ ...quota, profileId: null }, duplicateNames)).toBeNull();
    expect(quotaProfile({ ...quota, profileId: "removed" }, profiles)).toBeNull();
    expect(quotaProfile({ ...quota, profileId: null }, profiles)).toBeNull();
    const listeners = new Set<(ev: HostEvent) => void>();
    let seq = 1000;
    const emitEvent = (
      ev:
        | { type: "vault.updated"; credentials: HostCredential[] }
        | { type: "bindings.updated"; bindings: ExecutorBinding[] },
    ) => {
      seq += 1;
      const full = { ...ev, seq } as HostEvent;
      for (const l of listeners) l(full);
    };

    const vault: VaultClient = {
      status: vi.fn(async () => ({
        securityLevel: "os_keychain" as const,
        credentialCount: credentials.length,
        localServices: [
          {
            id: "local-magpie",
            kind: "magpie" as const,
            name: "Magpie Local Gateway",
            baseUrl: "http://127.0.0.1:3425/v1",
            models: ["codex/gpt-6-luna", "devin/swe-2-1"],
            healthy: true,
            requiresAuth: false,
            detail: "Local unified model routing gateway · 2 models available",
          },
          {
            id: "local-ollama",
            kind: "ollama" as const,
            name: "Ollama 本地模型",
            baseUrl: "http://127.0.0.1:11434/v1",
            models: ["qwen2.5-coder:14b"],
            healthy: true,
            requiresAuth: false,
            detail: "Running locally · 1 model",
          },
        ],
      })),
      list: vi.fn(async () => credentials),
      create: vi.fn(async (input) => {
        const created: HostCredential = {
          id: "cred-ollama",
          label: input.label,
          kind: input.kind,
          provider: input.provider,
          hint: "local",
          baseUrl: input.baseUrl ?? null,
          region: input.region ?? null,
          headerNames: [],
          verifyStatus: "unverified",
          lastVerifiedAt: null,
          usedBy: [{ kind: "builtin_engine" as const, id: "ramulus", label: "Built-in Engine" }],
          createdAt: 200,
          updatedAt: 200,
        };
        credentials = [...credentials, created];
        emitEvent({ type: "vault.updated", credentials });
        return created;
      }),
      update: vi.fn(async (id, patch) => {
        credentials = credentials.map((c) => (c.id === id ? { ...c, label: patch.label ?? c.label } : c));
        emitEvent({ type: "vault.updated", credentials });
        return credentials.find((c) => c.id === id)!;
      }),
      remove: vi.fn(async (id, opts) => {
        if (!opts?.force) {
          throw new HostRequestError(409, "credential_in_use", "凭据正在使用", [
            { kind: "executor", id: "codex", label: "codex 默认" },
          ]);
        }
        credentials = credentials.filter((c) => c.id !== id);
        emitEvent({ type: "vault.updated", credentials });
      }),
      verify: vi.fn(async (id) => {
        credentials = credentials.map((c) => (c.id === id ? { ...c, verifyStatus: "ok", lastVerifiedAt: 210 } : c));
        emitEvent({ type: "vault.updated", credentials });
        return {
          ok: true,
          status: "ok" as const,
          message: "连接正常 · 发现 2 个模型",
          models: id === "cred-ollama" ? ["qwen2.5-coder:14b"] : ["codex/gpt-6-luna", "devin/swe-2-1"],
          checkedAt: 210,
        };
      }),
    };

    const review = vi.fn<NonNullable<ExecutorBindingsClient["review"]>>(async (change) => {
      if (change.action !== "bind" && change.action !== "unbind") throw new Error("Unexpected action");
      if (change.version) {
        const { inheritAuth: _inherit, ...prior } = bindings[0]!;
        bindings = [
          {
            ...prior,
            ...(change.action === "bind"
              ? { target: change.input.target }
              : { target: { kind: "native_default" as const }, inheritAuth: true as const }),
            updatedAt: prior.updatedAt + 1,
          },
        ];
        emitEvent({ type: "bindings.updated", bindings });
      }
      const row = bindings[0]!;
      return {
        action: change.action,
        executor: row.executor,
        status: change.version ? "applied" : "preview",
        reviewProtocol: 1,
        version: change.version ?? "1".repeat(64),
        binding: {
          id: row.id,
          scope: row.scope,
          target: row.target,
          updatedAt: row.updatedAt,
          customBinary: !!row.customBinary,
          environmentKeys: Object.keys(row.envOverrides),
        },
        inherited: null,
        poolId: null,
        affectedBindings: [row.id],
        affectedWorkspaces: [],
        affectedSessions: [],
        leasedSessions: [],
      };
    });
    const bindingsClient: ExecutorBindingsClient = {
      list: vi.fn(async () => bindings),
      review,
      recoverReview: vi.fn(),
      upsert: vi.fn(),
      remove: vi.fn(),
    };

    const profilesClient: AgentProfilesClient = {
      list: vi.fn(async () => profiles),
      create: vi.fn(async (input) => ({
        id: "prof-2",
        executor: input.executor,
        name: input.name,
        mode: input.mode,
        directory: input.mode === "external" ? input.directory : "/tmp/prof-2",
        clonedFromDefault: input.mode === "managed" ? input.cloneBaseConfig : false,
        envOverrides: {},
        lastAccountSummary: null,
        createdAt: 200,
        updatedAt: 200,
      })),
      update: vi.fn(async () => profiles[0]!),
      remove: vi.fn(async () => {}),
      probe: vi.fn(async () => ({ state: "unknown" as const, account: null })),
      discover: vi.fn(async () => ({ candidates: [], scannedAt: 200 })),
      previewImport: vi.fn(async (input) => ({
        ok: true,
        executor: input.kind === "payload" ? input.executor : "codex",
        detectedFormat: "codex_auth_json" as const,
        suggestedName: "Imported Account",
        email: "imported@example.com",
        displayName: "Imported Account",
        orgOrWorkspace: null,
        plan: "Plus",
        expiresAt: null,
        hasRefreshToken: true,
        isSetupToken: false,
        credentialHint: "rt_…1234",
        matchedProfileId: null,
        matchedProfileName: null,
        isOlderThanExisting: false,
        warnings: ["single_use_rt_shared" as const],
        errorCode: null,
        errorMessage: null,
      })),
      import: vi.fn(async () => ({
        profile: profiles[0]!,
        probe: { state: "authenticated" as const, account: null },
        warnings: [],
        updatedExisting: false,
      })),
    };

    const agentAuth: AgentAuthClient = {
      start: vi.fn(async (input) => ({
        id: "auth-1",
        executor: input.executor,
        profileId: input.profileId ?? null,
        methodId: input.methodId,
        channel: "api_key" as const,
        state: "succeeded" as const,
        browserUrl: null,
        deviceCode: null,
        detectedAssist: null,
        account: null,
        modelCount: 2,
        error: null,
        createdAt: 200,
        updatedAt: 200,
      })),
      get: vi.fn(),
      events: vi.fn(),
      input: vi.fn(),
      resize: vi.fn(),
      callbackRelay: vi.fn(),
      cancel: vi.fn(),
      switchAccount: vi.fn(),
      logout: vi.fn(),
    };

    const base = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore(
      {
        ...base,
        baseUrl: "http://127.0.0.1:4317",
        snapshot: async (signal) => {
          const snapshot = await base.snapshot(signal);
          const snap = {
            ...snapshot,
            executors: snapshot.executors.map((item) => ({
              ...item,
              accountLifecycle: { ...item.accountLifecycle, reviewedBindings: true },
            })),
          };
          seq = Math.max(seq, snap.seq);
          return {
            ...snap,
            host: { ...snap.host, kind: "local", dataEpoch: "binding-review-test" },
            executors: snap.executors.map((item) => ({
              ...item,
              accountLifecycle: {
                ...("accountLifecycle" in item && typeof item.accountLifecycle === "object"
                  ? item.accountLifecycle
                  : {}),
                targetedLogin: true,
              },
            })),
            vaultCredentials: credentials,
            agentProfiles: profiles,
            executorBindings: bindings,
          };
        },
        observe: async function* (_since, signal, onOpen) {
          const queue: HostEvent[] = [];
          let wake: (() => void) | null = null;
          const onEv = (ev: HostEvent) => {
            queue.push(ev);
            wake?.();
            wake = null;
          };
          listeners.add(onEv);
          const onAbort = () => {
            wake?.();
            wake = null;
          };
          signal.addEventListener("abort", onAbort, { once: true });
          onOpen?.();
          try {
            while (!signal.aborted) {
              if (queue.length > 0) {
                yield queue.shift()!;
              } else {
                await new Promise<void>((resolve) => {
                  wake = resolve;
                });
              }
            }
          } finally {
            listeners.delete(onEv);
          }
        },
        vault,
        bindings: bindingsClient,
        profiles: profilesClient,
        agentAuth,
      },
      { cache: createClientCacheStorage({ disableIdb: true }) },
    );

    const revealPath = vi.fn(async () => true);
    const pickFolder = vi.fn(async () => "/home/example/.codex-project");
    const view = render(
      <Workbench store={store} platform={{ kind: "desktop", revealPath, pickFolder }} storageKey={null} />,
    );
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      await vi.dynamicImportSettled();
      await screen.findByRole("dialog", { name: "设置" }, { timeout: 5_000 });
      const nav = view.container.querySelector<HTMLElement>(".set-nav");
      if (!nav) throw new Error("Missing Settings nav");
      fireEvent.click(within(nav).getByRole("button", { name: "账号与模型" }));
      await vi.dynamicImportSettled();

      // Search filters the settings in place. Each login and profile appears only in its own section.
      const discoveryBanner = await screen.findByRole("region", { name: "发现本机 AI 服务" }, { timeout: 5_000 });
      expect(within(discoveryBanner).getByText("Ollama 本地模型")).toBeTruthy();
      expect(within(discoveryBanner).queryByText("Magpie Local Gateway")).toBeNull();
      expect(await screen.findByText("系统钥匙串保护")).toBeTruthy();

      const accountsPanel = discoveryBanner.closest<HTMLElement>("[data-keep-alive-panel]") ?? view.container;
      const overview = within(accountsPanel).getByRole("region", { name: "账号与订阅" });
      expect(within(accountsPanel).queryByRole("button", { name: "高级管理" })).toBeNull();
      expect(overview.closest("details")).toBeNull();
      expect(accountsPanel.querySelectorAll('[data-od-id="profile.prof-work"]')).toHaveLength(1);
      const order = [...accountsPanel.querySelectorAll<HTMLElement>('[data-setting^="accounts."]')].map(
        (el) => el.dataset.setting,
      );
      expect(order).toEqual([
        "accounts.overview",
        "accounts.nativeSection",
        "accounts.profilesSection",
        "accounts.vaultSection",
      ]);
      const nativeSection = accountsPanel.querySelector<HTMLElement>('[data-setting="accounts.nativeSection"]')!;
      const vaultSection = accountsPanel.querySelector<HTMLElement>('[data-setting="accounts.vaultSection"]')!;
      expect(nativeSection.compareDocumentPosition(discoveryBanner) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(discoveryBanner.compareDocumentPosition(vaultSection) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      // Clicking "接入并启用" adopts + auto-verifies Ollama, removes discovery banner, and shows dismissible ready strip
      await act(async () => fireEvent.click(within(discoveryBanner).getByRole("button", { name: "接入并启用" })));
      expect(vault.create).toHaveBeenCalledWith(
        expect.objectContaining({ baseUrl: "http://127.0.0.1:11434/v1", provider: "ollama" }),
      );
      expect(vault.verify).toHaveBeenCalledWith("cred-ollama");
      await waitFor(() => expect(screen.queryByRole("region", { name: "发现本机 AI 服务" })).toBeNull());
      expect(await screen.findByText("Ollama 本地模型 已就绪")).toBeTruthy();

      // Dismissing ready notice leaves zero top banners (clean steady state)
      fireEvent.click(screen.getByRole("button", { name: "关闭提示" }));
      expect(screen.queryByText("Ollama 本地模型 已就绪")).toBeNull();

      // 2. Credential card shows live status, expandable models, and external Agent binding (preserving proxy/binary!)
      const magpieRow = view.container.querySelector<HTMLElement>('[data-od-id="vault.cred-magpie"]');
      if (!magpieRow) throw new Error("Missing magpie vault row");
      expect(within(magpieRow).getByText("运行中 · 已连通")).toBeTruthy();
      expect(magpieRow.tabIndex).toBe(-1);
      expect(magpieRow.hasAttribute("tabindex")).toBe(true);
      expect(within(magpieRow).getByText(/由网关分配 · 费用未知/)).toBeTruthy();

      // Expand discovered models drawer (zero Built-in Engine label)
      expect(within(magpieRow).queryByText(/内置引擎/)).toBeNull();
      fireEvent.click(within(magpieRow).getByRole("button", { name: /2 个模型/ }));
      expect(within(magpieRow).getByRole("button", { name: /codex\/gpt-6-luna/ })).toBeTruthy();

      // Only the authentication target crosses the review boundary.
      fireEvent.click(within(magpieRow).getByRole("button", { name: "分配给外部 Agent" }));
      const codexSwitch = within(magpieRow).getByRole("switch", { name: "Magpie 本地网关 · Codex" });
      await act(async () => fireEvent.click(codexSwitch));
      const bind = await screen.findByRole("dialog", { name: /本机默认登录态 → Magpie 本地网关/ });
      expect(bind.textContent).toContain("保留现有的可执行文件和环境变量设置");
      expect(review).toHaveBeenCalledTimes(1);
      await act(async () => fireEvent.click(within(bind).getByRole("button", { name: "保存" })));
      await waitFor(() => expect(codexSwitch.getAttribute("aria-checked")).toBe("true"));
      expect(review).toHaveBeenLastCalledWith(
        {
          action: "bind",
          version: "1".repeat(64),
          input: {
            executor: "codex",
            expectedRevision: 90,
            scope: { kind: "executor_default" },
            target: { kind: "host_credential", credentialId: "cred-magpie" },
          },
        },
        undefined,
        expect.stringMatching(/^account-c-/),
      );
      await act(async () => fireEvent.click(codexSwitch));
      const unbind = await screen.findByRole("dialog", { name: /Magpie 本地网关 → 本机默认登录态/ });
      await act(async () => fireEvent.click(within(unbind).getByRole("button", { name: "恢复继承" })));
      expect(review).toHaveBeenLastCalledWith(
        {
          action: "unbind",
          id: "bind-codex-proxy",
          expectedRevision: 91,
          version: "1".repeat(64),
        },
        undefined,
        expect.stringMatching(/^account-c-/),
      );
      expect(bindings[0]).toMatchObject({
        inheritAuth: true,
        updatedAt: 92,
        customBinary: "/opt/bin/codex",
        envOverrides: { HTTPS_PROXY: "http://127.0.0.1:7890" },
      });
      expect(bindingsClient.upsert).not.toHaveBeenCalled();
      expect(bindingsClient.remove).not.toHaveBeenCalled();

      // 3. Verify + Overflow Menu (Edit / Rotate & 409 Force Delete)
      await act(async () => fireEvent.click(within(magpieRow).getByRole("button", { name: "测连通" })));
      expect(vault.verify).toHaveBeenCalledWith("cred-magpie");

      fireEvent.click(within(magpieRow).getByRole("button", { name: "更多操作" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "编辑 / 轮换" }));
      const editDlg = await screen.findByRole("dialog", { name: "编辑凭据或轮换密钥" });
      fireEvent.change(within(editDlg).getByLabelText("名称"), { target: { value: "Magpie 更新名称" } });
      await act(async () => fireEvent.click(within(editDlg).getByRole("button", { name: "保存" })));
      expect(vault.update).toHaveBeenCalledWith("cred-magpie", expect.objectContaining({ label: "Magpie 更新名称" }));

      // Delete via overflow menu triggers 409 credential_in_use -> second force confirmation -> vault.remove(id, { force: true })
      fireEvent.click(within(magpieRow).getByRole("button", { name: "更多操作" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "删除" }));
      const confirm1 = await screen.findByRole("dialog", { name: /删除 Magpie 更新名称/ });
      await act(async () => fireEvent.click(within(confirm1).getByRole("button", { name: "删除" })));
      const confirmForce = await screen.findByRole("dialog", { name: "凭据仍被以下配置引用" });
      expect(within(confirmForce).getByText(/Codex/)).toBeTruthy();
      await act(async () => fireEvent.click(within(confirmForce).getByRole("button", { name: "解除引用并强制删除" })));
      expect(vault.remove).toHaveBeenLastCalledWith("cred-magpie", { force: true, referenceVersion: "f".repeat(64) });

      // 4. Isolated profile renders, supports revealPath via overflow menu, and creating a new managed profile with cloneBaseConfig=true
      const profileRow = view.container.querySelector<HTMLElement>('[data-od-id="profile.prof-work"]');
      if (!profileRow) throw new Error("Missing profile row");
      expect(within(profileRow).getByText("公司工作号")).toBeTruthy();
      fireEvent.click(within(profileRow).getByRole("button", { name: "更多操作" }));
      await act(async () => fireEvent.click(await screen.findByRole("menuitem", { name: "打开目录" })));
      expect(revealPath).toHaveBeenCalledWith("/Users/dev/.ramulus/agent-profiles/codex/prof-work");

      const addAccount = async () => {
        fireEvent.click(screen.getByRole("button", { name: "添加账号" }));
        const menu = within(await screen.findByRole("menu"));
        expect(menu.getByText("更多选项")).toBeTruthy();
        expect(menu.queryByText("查找已有账号")).toBeNull();
        expect(menu.queryByText("导入凭据")).toBeNull();
        fireEvent.click(menu.getByText("Codex"));
        return screen.findByRole("dialog", { name: "添加账号" });
      };
      const fromFolder = await addAccount();
      expect(within(fromFolder).queryByRole("button", { name: "Codex" })).toBeNull();
      expect(fromFolder.querySelector("details")?.open).toBe(false);
      fireEvent.click(within(fromFolder).getByText("更多选项"));
      fireEvent.click(within(fromFolder).getByRole("switch", { name: "使用已有的登录文件夹" }));
      const submit = within(fromFolder).getByRole<HTMLButtonElement>("button", { name: "添加并检查登录" });
      expect(submit.disabled).toBe(true);
      await act(async () => fireEvent.click(within(fromFolder).getByRole("button", { name: "主机上的登录文件夹" })));
      expect(submit.disabled).toBe(false);
      await act(async () => fireEvent.click(submit));
      expect(profilesClient.create).toHaveBeenCalledWith({
        executor: "codex",
        mode: "external",
        directory: "/home/example/.codex-project",
        name: "新账号",
      });
      expect(profilesClient.probe).toHaveBeenCalledWith("prof-2", expect.any(AbortSignal));
      expect(agentAuth.start).not.toHaveBeenCalled();
      expect(screen.queryByText("选择登录方式")).toBeNull();

      const profileDlg = await addAccount();
      expect(within(profileDlg).getByRole<HTMLButtonElement>("button", { name: "继续登录" }).disabled).toBe(false);
      const name = within(profileDlg).getByLabelText("备注名（可选）");
      fireEvent.change(name, { target: { value: "公司工作号" } });
      expect(within(profileDlg).getByRole("button", { name: "继续登录" }).hasAttribute("disabled")).toBe(true);
      fireEvent.change(name, { target: { value: "个人账号" } });
      await act(async () => fireEvent.click(within(profileDlg).getByRole("button", { name: "继续登录" })));
      expect(profilesClient.create).toHaveBeenCalledWith(
        expect.objectContaining({ mode: "managed", cloneBaseConfig: true }),
      );
    } finally {
      view.unmount();
      base.dispose();
    }
  });

  it("opens pre-filled Add Credential wizard when adopting an auth-required (401) local gateway without surfacing Built-in Engine chat buttons", async () => {
    const credentials: HostCredential[] = [
      {
        id: "cred-ollama-live",
        label: "Ollama 本地模型",
        kind: "custom_gateway",
        provider: "ollama",
        hint: "local",
        baseUrl: "http://127.0.0.1:11434/v1",
        region: null,
        headerNames: [],
        verifyStatus: "ok",
        lastVerifiedAt: 100,
        usedBy: [{ kind: "builtin_engine" as const, id: "ramulus", label: "Built-in Engine" }],
        createdAt: 100,
        updatedAt: 100,
      },
    ];
    const vault: VaultClient = {
      status: vi.fn(async () => ({
        securityLevel: "os_keychain" as const,
        credentialCount: credentials.length,
        localServices: [
          {
            id: "local-magpie",
            kind: "magpie" as const,
            name: "Magpie Local Gateway",
            baseUrl: "http://127.0.0.1:3425/v1",
            models: [],
            healthy: true,
            requiresAuth: true,
            detail: "Local unified model routing gateway (gateway key or local auth bypass required)",
          },
        ],
      })),
      list: vi.fn(async () => credentials),
      create: vi.fn(async (input) => ({
        id: "cred-magpie-key",
        label: input.label,
        kind: input.kind,
        provider: input.provider,
        hint: "mgp-...1234",
        baseUrl: input.baseUrl ?? null,
        region: null,
        headerNames: [],
        verifyStatus: "unverified" as const,
        lastVerifiedAt: null,
        usedBy: [{ kind: "builtin_engine" as const, id: "ramulus", label: "Built-in Engine" }],
        createdAt: 200,
        updatedAt: 200,
      })),
      update: vi.fn(),
      remove: vi.fn(),
      verify: vi.fn(async () => ({
        ok: true,
        status: "ok" as const,
        message: "Connected",
        models: ["codex/gpt-6-luna"],
        checkedAt: 210,
      })),
    };

    const base = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore({
      ...base,
      baseUrl: "http://127.0.0.1:4317",
      snapshot: async (signal) => {
        const snap = await base.snapshot(signal);
        return {
          ...snap,
          host: { ...snap.host, kind: "local" },
          vaultCredentials: credentials,
          agentProfiles: [],
          executorBindings: [],
        };
      },
      vault,
    });

    const view = render(<Workbench store={store} platform={{ kind: "desktop" }} storageKey={null} />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      await vi.dynamicImportSettled();
      await screen.findByRole("dialog", { name: "设置" }, { timeout: 5_000 });
      const nav = view.container.querySelector<HTMLElement>(".set-nav");
      if (!nav) throw new Error("Missing Settings nav");
      fireEvent.click(within(nav).getByRole("button", { name: "账号与模型" }));
      await vi.dynamicImportSettled();

      // Auth-required local gateway prompts with "填密钥并接入" and opens prefilled wizard instead of calling vault.create immediately
      const addKeyBtn = await screen.findByRole("button", { name: "填密钥并接入" }, { timeout: 5_000 });
      fireEvent.click(addKeyBtn);
      expect(vault.create).not.toHaveBeenCalled();

      const wiz = await screen.findByRole("dialog", { name: "添加凭据或模型网关" });
      expect((within(wiz).getByLabelText("名称") as HTMLInputElement).value).toBe("Magpie Local Gateway");
      expect((within(wiz).getByLabelText("接口地址 Base URL（可选）") as HTMLInputElement).value).toBe(
        "http://127.0.0.1:3425/v1",
      );
      fireEvent.change(within(wiz).getByLabelText("API Key / 令牌"), { target: { value: "mgp-secret-1234" } });
      await act(async () => fireEvent.click(within(wiz).getByRole("button", { name: "保存" })));
      expect(vault.create).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: "magpie",
          baseUrl: "http://127.0.0.1:3425/v1",
          secrets: { apiKey: "mgp-secret-1234" },
        }),
      );

      // Built-in Engine "去对话" / "用内置引擎对话" buttons must not appear on vault credential cards
      const ollamaRow = view.container.querySelector<HTMLElement>('[data-od-id="vault.cred-ollama-live"]');
      if (!ollamaRow) throw new Error("Missing ollama row");
      expect(within(ollamaRow).queryByRole("button", { name: "去对话" })).toBeNull();
      expect(within(ollamaRow).queryByText(/内置引擎/)).toBeNull();
    } finally {
      view.unmount();
      base.dispose();
    }
  });

  it("keeps setup inside Add for an ordinary login and rechecks local accounts only on demand", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const snapshot = await client.snapshot();
    snapshot.vaultCredentials = [];
    snapshot.agentProfiles = [];
    snapshot.executorBindings = [];
    snapshot.accountPools = [];
    const discover = vi.fn<AgentProfilesClient["discover"]>(async () => ({ candidates: [], scannedAt: Date.now() }));
    const profiles = { ...client.profiles!, discover, import: vi.fn(client.profiles!.import) };
    const store = createHostStore({ ...client, snapshot: async () => snapshot, profiles }, { treeCacheKey: null });
    const view = render(<Workbench store={store} platform={{ kind: "desktop" }} storageKey={null} synthetic />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      expect(discover).not.toHaveBeenCalled();
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      await vi.dynamicImportSettled();
      await screen.findByRole("dialog", { name: "设置" });
      const nav = view.container.querySelector<HTMLElement>(".set-nav")!;
      expect(discover).not.toHaveBeenCalled();
      fireEvent.click(within(nav).getByRole("button", { name: "账号与模型" }));
      await vi.dynamicImportSettled();
      await waitFor(() => expect(discover).toHaveBeenCalledTimes(1));
      expect(screen.queryByTestId("accounts-discover-banner")).toBeNull();
      expect(screen.queryByTestId("accounts-pools-section")).toBeNull();
      expect(screen.queryByText(/当前使用 CLI 的登录信息/)).toBeNull();
      const overview = await screen.findByRole("region", { name: "账号与订阅" });
      fireEvent.click(within(overview).getByRole("button", { name: "添加账号" }));
      const menu = await screen.findByRole("menu");
      fireEvent.click(within(menu).getByText("更多选项"));
      expect(within(menu).getByText("导入凭据")).toBeTruthy();
      expect(within(menu).getByText("新建账号池")).toBeTruthy();
      fireEvent.click(within(menu).getByText("查找已有账号"));
      await waitFor(() => expect(discover).toHaveBeenCalledTimes(2));
      await screen.findByText(/没有找到新的账号/);
      expect(profiles.import).not.toHaveBeenCalled();

      discover.mockResolvedValueOnce({
        scannedAt: Date.now(),
        candidates: ["Work", "Personal"].map((name) => ({
          id: name,
          executor: "codex",
          sourceKind: "external_dir",
          suggestedName: name,
          previouslyRemoved: false,
          pathHint: `~/.codex-${name}`,
          recommendedMode: "external",
          email: null,
          displayName: name,
          orgOrWorkspace: null,
          plan: "Plus",
          expiresAt: null,
          hasRefreshToken: true,
          alreadyManagedProfileId: null,
          warnings: [],
        })),
      });
      fireEvent.click(within(overview).getByRole("button", { name: "添加账号" }));
      fireEvent.click(await screen.findByText("更多选项"));
      fireEvent.click(await screen.findByText("查找已有账号"));
      await waitFor(() => expect(profiles.import).toHaveBeenCalledTimes(2));
      expect(profiles.import.mock.calls.map(([arg]) => arg.kind === "discovered" && arg.candidateId)).toEqual([
        "Work",
        "Personal",
      ]);
      expect(screen.queryByRole("dialog", { name: "添加已有账号" })).toBeNull();
      await screen.findByText("已添加 2 个账号");
      expect(discover).toHaveBeenCalledTimes(3);
      expect(store.getState().executorBindings).toEqual([]);
      expect(store.getState().accountPools).toEqual([]);
    } finally {
      view.unmount();
      store.stop();
      client.dispose();
    }
  });

  it.each(["failed", "stalled"] as const)(
    "continues after a %s import, keeps exceptions private, and never replays a cached scan",
    async (mode) => {
      const client = createFixtureClient({ script: false, latencyMs: 0 });
      const candidate = (id: string): DiscoveredAccountCandidate => ({
        id,
        executor: "codex",
        sourceKind: "external_dir",
        recommendedMode: "external",
        suggestedName: id,
        pathHint: `~/.codex-${id}`,
        email: null,
        displayName: id,
        orgOrWorkspace: null,
        plan: null,
        expiresAt: null,
        hasRefreshToken: true,
        alreadyManagedProfileId: null,
        previouslyRemoved: false,
        warnings: [],
      });
      const candidates: DiscoveredAccountCandidate[] = [
        { ...candidate("Mounted"), alreadyManagedProfileId: "prof-mounted" },
        { ...candidate("Removed"), previouslyRemoved: true },
        { ...candidate("Expired"), hasRefreshToken: false, warnings: ["missing_refresh_token"] },
        {
          ...candidate("Keychain"),
          executor: "agy",
          sourceKind: "agy_current_keychain",
          recommendedMode: "managed",
          warnings: ["keychain_requires_consent"],
        },
        { ...candidate("Older Host"), previouslyRemoved: undefined },
        candidate("Unavailable"),
        {
          ...candidate("Export"),
          sourceKind: "codexbar_export",
          recommendedMode: "managed",
          warnings: ["single_use_rt_shared"],
        },
        candidate("Export"),
      ];
      const deadline = new AbortController();
      const timeout = vi.spyOn(AbortSignal, "timeout");
      const discover = vi.fn<AgentProfilesClient["discover"]>(async () => {
        if (mode === "stalled") timeout.mockReturnValueOnce(deadline.signal);
        return { candidates, scannedAt: Date.now() };
      });
      const add = vi.fn(client.profiles!.import);
      if (mode === "stalled") {
        add.mockImplementationOnce(() => {
          deadline.abort();
          return new Promise(() => {});
        });
      } else add.mockRejectedValueOnce(new Error("Transient import failure"));
      const store = createHostStore(
        { ...client, profiles: { ...client.profiles!, discover, import: add } },
        { treeCacheKey: null },
      );
      const view = render(<Workbench store={store} platform={{ kind: "desktop" }} storageKey={null} synthetic />);
      try {
        await waitFor(() => expect(store.getState().connection).toBe("live"));
        fireEvent.keyDown(window, { key: ",", ctrlKey: true });
        await screen.findByRole("dialog", { name: "设置" });
        const nav = within(view.container.querySelector<HTMLElement>(".set-nav")!);
        fireEvent.click(nav.getByRole("button", { name: "账号与模型" }));
        await waitFor(() => expect(add).toHaveBeenCalledTimes(2));
        expect(add.mock.calls[0]?.[0]).toMatchObject({ candidateId: "Unavailable", mode: "external" });
        expect(add.mock.calls[1]?.[0]).toMatchObject({
          candidateId: "Export",
          mode: "managed",
          forceOverwrite: false,
          allowKeychainRead: false,
        });
        expect(screen.queryByText(/Transient import failure/)).toBeNull();
        expect(screen.queryByRole("dialog", { name: "添加已有账号" })).toBeNull();
        fireEvent.click(nav.getByRole("button", { name: "通用" }));
        await vi.dynamicImportSettled();
        fireEvent.click(nav.getByRole("button", { name: "账号与模型" }));
        await vi.dynamicImportSettled();
        expect(discover).toHaveBeenCalledTimes(1);
        expect(add).toHaveBeenCalledTimes(2);
        discover.mockResolvedValueOnce({ candidates: candidates.slice(0, 4), scannedAt: Date.now() });
        fireEvent.click(screen.getByRole("button", { name: "添加账号" }));
        fireEvent.click(await screen.findByText("更多选项"));
        fireEvent.click(await screen.findByRole("menuitem", { name: "查找已有账号" }));
        const wizard = await screen.findByRole("dialog", { name: "添加已有账号" });
        expect(wizard.textContent).toContain("Removed");
        expect(wizard.textContent).toContain("Keychain");
        expect(wizard.textContent).not.toContain("Mounted");
        expect(within(wizard).queryAllByRole("checkbox", { checked: true })).toHaveLength(0);
        expect(add).toHaveBeenCalledTimes(2);
      } finally {
        timeout.mockRestore();
        view.unmount();
        store.stop();
        client.dispose();
      }
    },
  );

  it("does not queue another automatic import after leaving account settings", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    let failImport!: (error: Error) => void;
    const add = vi.fn<AgentProfilesClient["import"]>(
      () =>
        new Promise((_resolve, reject) => {
          failImport = reject;
        }),
    );
    const discover: AgentProfilesClient["discover"] = async () => ({
      candidates: ["One", "Two"].map((id) => ({
        id,
        executor: "codex",
        sourceKind: "external_dir",
        recommendedMode: "external",
        suggestedName: id,
        previouslyRemoved: false,
        pathHint: `~/.codex-${id}`,
        email: null,
        displayName: id,
        orgOrWorkspace: null,
        plan: null,
        expiresAt: null,
        hasRefreshToken: true,
        alreadyManagedProfileId: null,
        warnings: [],
      })),
      scannedAt: Date.now(),
    });
    const store = createHostStore(
      { ...client, profiles: { ...client.profiles!, discover, import: add } },
      { treeCacheKey: null },
    );
    const view = render(<Workbench store={store} platform={{ kind: "desktop" }} storageKey={null} synthetic />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      await screen.findByRole("dialog", { name: "设置" });
      const nav = within(view.container.querySelector<HTMLElement>(".set-nav")!);
      fireEvent.click(nav.getByRole("button", { name: "账号与模型" }));
      await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
      fireEvent.click(nav.getByRole("button", { name: "通用" }));
      await vi.dynamicImportSettled();
      await act(async () => failImport(new Error("Lost response")));
      expect(add).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(/Lost response/)).toBeNull();
    } finally {
      view.unmount();
      store.stop();
      client.dispose();
    }
  });

  it("adds local accounts in the background on open and keeps the separate credential import flow", async () => {
    const importedProfile: AgentProfile = {
      id: "prof-vault-1",
      executor: "claude",
      name: "Claude Setup Pro",
      mode: "managed",
      directory: "/tmp/prof-vault-1",
      clonedFromDefault: true,
      envOverrides: {},
      origin: "imported",
      sourceHint: "setup-token",
      vaultSecretBacked: true,
      authCredentialHint: "sk-ant-oat…abcd",
      lastAccountSummary: {
        id: "setup-user",
        provider: "anthropic",
        source: "isolated_profile",
        authKind: "subscription_oauth",
        status: "active",
        email: "setup@anthropic.test",
        displayName: "Setup User",
        orgOrWorkspace: null,
        plan: "Max",
        endpoint: null,
        expiresAt: null,
        rateLimits: null,
        isActive: true,
      },
      createdAt: 300,
      updatedAt: 300,
    };

    const profilesClient: AgentProfilesClient = {
      list: vi.fn(async () => []),
      create: vi.fn(),
      update: vi.fn(),
      remove: vi.fn(async () => {}),
      probe: vi.fn(),
      discover: vi.fn(async () => ({
        candidates: [
          {
            previouslyRemoved: false,
            id: "cand_codex_work",
            executor: "codex" as const,
            sourceKind: "external_dir" as const,
            suggestedName: "Work (alice)",
            recommendedMode: "external" as const,
            pathHint: "~/.codex-work",
            email: "alice@openai.test",
            displayName: "Alice",
            orgOrWorkspace: null,
            plan: "Plus",
            expiresAt: null,
            hasRefreshToken: true,
            alreadyManagedProfileId: null,
            warnings: [],
          },
        ],
        scannedAt: 300,
      })),
      previewImport: vi.fn(async () => ({
        ok: true,
        executor: "claude" as const,
        detectedFormat: "claude_setup_token" as const,
        suggestedName: "Claude Setup Pro",
        email: null,
        displayName: "Claude Setup Token",
        orgOrWorkspace: null,
        plan: null,
        expiresAt: null,
        hasRefreshToken: false,
        isSetupToken: true,
        credentialHint: "sk-ant-oat…abcd",
        matchedProfileId: null,
        matchedProfileName: null,
        isOlderThanExisting: false,
        warnings: [],
        errorCode: null,
        errorMessage: null,
      })),
      import: vi.fn<AgentProfilesClient["import"]>(async (input) =>
        input.kind === "discovered"
          ? base.profiles!.import(input)
          : {
              profile: importedProfile,
              probe: { state: "authenticated" as const, account: importedProfile.lastAccountSummary },
              warnings: [],
              updatedExisting: false,
            },
      ),
    };

    const base = createFixtureClient({ latencyMs: 0, script: false });
    const store = createHostStore({
      ...base,
      baseUrl: "http://127.0.0.1:4317",
      snapshot: async (signal) => {
        const snap = await base.snapshot(signal);
        return {
          ...snap,
          host: { ...snap.host, kind: "local" },
          vaultCredentials: [],
          agentProfiles: [],
          executorBindings: [],
        };
      },
      profiles: profilesClient,
    });

    const view = render(<Workbench store={store} platform={{ kind: "desktop" }} storageKey={null} />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      await screen.findByRole("dialog", { name: "设置" });
      const nav = view.container.querySelector<HTMLElement>(".set-nav");
      if (!nav) throw new Error("Missing Settings nav");
      fireEvent.click(within(nav).getByRole("button", { name: "账号与模型" }));

      await waitFor(() => expect(profilesClient.import).toHaveBeenCalledTimes(1));
      expect(profilesClient.import).toHaveBeenCalledWith(
        {
          kind: "discovered",
          candidateId: "cand_codex_work",
          automatic: true,
          mode: "external",
          name: "Work (alice)",
          forceOverwrite: false,
          allowKeychainRead: false,
          cloneBaseConfig: true,
          skipProbe: false,
        },
        expect.any(AbortSignal),
      );
      expect(profilesClient.discover).toHaveBeenCalledTimes(1);
      await waitFor(() =>
        expect(
          Array.from(view.container.querySelectorAll(".acct-profile-row"), (row) => row.textContent).join(" "),
        ).toContain("Work (alice)"),
      );
      expect(screen.queryByTestId("accounts-discover-banner")).toBeNull();
      expect(screen.queryByRole("dialog", { name: "添加已有账号" })).toBeNull();
      expect(screen.queryByText("已添加 1 个账号")).toBeNull();
      expect(screen.queryByText(/当前使用 CLI 的登录信息/)).toBeNull();
      expect(screen.queryByText(/暂无账号池/)).toBeNull();
      const overview = screen.getByRole("region", { name: "账号与订阅" });
      fireEvent.click(within(overview).getByRole("button", { name: "添加账号" }));
      const setupMenu = await screen.findByRole("menu");
      fireEvent.click(within(setupMenu).getByText("更多选项"));
      expect(within(setupMenu).getByText("新建账号池")).toBeTruthy();
      fireEvent.click(within(setupMenu).getByText("导入凭据"));
      const impWiz = await screen.findByRole("dialog", { name: "导入 OAuth 凭据 / 刷新令牌" });
      fireEvent.click(within(impWiz).getByRole("radio", { name: /Claude Code/i }));
      fireEvent.change(within(impWiz).getByLabelText("凭据 JSON 或令牌文本"), {
        target: { value: "sk-ant-oat01-testSetupTokenPayload1234567890abcd" },
      });
      const previewBtn = impWiz.querySelector<HTMLButtonElement>(".wiz-f .btn.primary");
      if (!previewBtn) throw new Error("Missing preview submit button");
      await act(async () => fireEvent.click(previewBtn));
      expect(impWiz.textContent).toContain("Host 加密保险箱（AES-256-GCM）");
      const confirmBtn = impWiz.querySelector<HTMLButtonElement>(".wiz-f .btn.primary");
      if (!confirmBtn) throw new Error("Missing confirm submit button");
      await act(async () => fireEvent.click(confirmBtn));
      expect(profilesClient.import).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: "payload",
          executor: "claude",
          format: "claude_setup_token",
        }),
      );
      expect(impWiz.textContent).toContain("凭据导入完成");
    } finally {
      view.unmount();
      base.dispose();
    }
  });

  it("creates an account pool via guided wizard, renders member quota & cooldown status, probes, and clears cooldown", async () => {
    const base = createFixtureClient({ latencyMs: 0, script: false });
    const now = Date.now();
    const profA: AgentProfile = {
      id: "prof-codex-a",
      configRevision: "main-login-1",
      executor: "codex",
      name: "Codex Main",
      mode: "managed",
      directory: "/tmp/codex-a",
      clonedFromDefault: false,
      envOverrides: {},
      lastAccountSummary: {
        id: "acct-a",
        stableIdentity: true,
        provider: "openai",
        source: "isolated_profile",
        authKind: "subscription_oauth",
        status: "active",
        email: "main@example.com",
        displayName: "Main",
        orgOrWorkspace: null,
        plan: "Plus",
        endpoint: null,
        expiresAt: null,
        rateLimits: {
          windows: [
            {
              id: "5h",
              label: "5h window",
              usedPercent: 40,
              resetsAt: now + 3_600_000,
              textOnly: false,
            },
          ],
          ordinaryUsageAllowed: true,
          spendControlReached: false,
          updatedAt: now,
        },
        isActive: true,
      },
      createdAt: now - 10_000,
      updatedAt: now - 10_000,
    };
    const profB: AgentProfile = {
      id: "prof-codex-b",
      executor: "codex",
      name: "Codex Backup",
      mode: "managed",
      directory: "/tmp/codex-b",
      clonedFromDefault: false,
      envOverrides: {},
      lastAccountSummary: null,
      createdAt: now - 5_000,
      updatedAt: now - 5_000,
    };

    const existingPool = await base.pools!.create({
      executor: "codex",
      name: "Primary Codex Pool",
      strategy: "priority",
      members: [
        {
          id: "pm-a",
          target: { kind: "isolated_profile", profileId: profA.id },
          enabled: true,
          priority: 0,
          label: "Codex Main",
        },
        {
          id: "pm-b",
          target: { kind: "isolated_profile", profileId: profB.id },
          enabled: true,
          priority: 1,
          label: "Codex Backup",
        },
      ],
      autoSwitchOnRateLimit: true,
      autoSwitchOnAuthFailure: true,
      maxSwitchesPerTurn: 2,
    });
    const coolingPool = {
      ...existingPool,
      health: {
        "pm-a": {
          poolId: existingPool.id,
          memberId: "pm-a",
          status: "cooling_down" as const,
          cooldownUntil: now + 900_000,
          lastErrorCode: "rate_limited",
          lastErrorMessage: "429",
          lastRateLimitedAt: now,
          consecutiveFailures: 1,
          lastUsedAt: now,
          updatedAt: now,
        },
      },
    };
    const probeSpy = vi.spyOn(base.pools!, "probe").mockResolvedValue(coolingPool);
    const clearSpy = vi.spyOn(base.pools!, "clearCooldown").mockResolvedValue({ ...coolingPool, health: {} });
    const createPool = base.pools!.create.bind(base.pools);
    const { host } = await base.snapshot();
    const createSpy = vi.spyOn(base.pools!, "create").mockImplementation(async (input, commandId, options) => {
      if (!commandId || !options) throw Error("Missing creation review");
      await options.register({
        commandId,
        executor: input.executor,
        hostId: host.id,
        dataEpoch: "pool-review-test",
        digest: "2".repeat(64),
      });
      return createPool(input);
    });
    const bindSpy = vi.spyOn(base.bindings!, "upsert");
    const preview: AccountImpact = {
      action: "bind",
      executor: "codex",
      status: "preview",
      reviewProtocol: 1,
      version: "1".repeat(64),
      binding: null,
      inherited: null,
      poolId: null,
      affectedBindings: [],
      affectedWorkspaces: [],
      affectedSessions: [],
      leasedSessions: [],
    };
    const review = vi
      .fn<NonNullable<ExecutorBindingsClient["review"]>>()
      .mockRejectedValueOnce(new HostRequestError(503, "unavailable", "Unavailable"))
      .mockResolvedValueOnce(preview)
      .mockImplementationOnce(async (_request, _signal, id) => {
        throw new CommandOutcomeUnknownError(id!, null);
      });
    const recoverReview = vi
      .fn<NonNullable<ExecutorBindingsClient["recoverReview"]>>()
      .mockRejectedValueOnce(new CommandOutcomeUnknownError("account-pool", null))
      .mockResolvedValue({ ...preview, status: "applied" });

    const cache = createClientCacheStorage({ disableIdb: true });
    const records = new Map<string, readonly unknown[]>();
    cache.updateBindingReviews = async (scope, authority, update) => {
      const key = JSON.stringify([scope, authority]);
      const previous = records.get(key) ?? [];
      const next = update?.(previous);
      if (next) records.set(key, structuredClone(next));
      return next ?? previous;
    };
    const store = createHostStore(
      {
        ...base,
        bindings: { ...base.bindings!, review, recoverReview },
        pools: { ...base.pools!, confirmCreate: vi.fn() },
        baseUrl: "http://127.0.0.1:4317",
        snapshot: async (signal) => {
          const snap = await base.snapshot(signal);
          return {
            ...snap,
            host: { ...snap.host, kind: "local", dataEpoch: "pool-review-test" },
            executors: snap.executors.map((item) => ({
              ...item,
              accountLifecycle: { ...item.accountLifecycle, reviewedBindings: true, poolCreateReceipt: true },
            })),
            agentProfiles: [profA, profB],
            accountPools: [coolingPool],
          };
        },
      },
      { cache },
    );

    const view = render(<Workbench store={store} platform={{ kind: "desktop" }} storageKey={null} />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      await screen.findByRole("dialog", { name: "设置" });
      const nav = view.container.querySelector<HTMLElement>(".set-nav");
      if (!nav) throw new Error("Missing Settings nav");
      fireEvent.click(within(nav).getByRole("button", { name: "账号与模型" }));

      const poolsSection = await screen.findByTestId("accounts-pools-section");
      expect(poolsSection.textContent).toContain("Primary Codex Pool");
      expect(poolsSection.textContent).toContain("Codex Main");
      expect(poolsSection.textContent).toContain("60%");
      expect(poolsSection.textContent).toContain("冷却中");
      // A ready profile shows chat directly, without a recovery prompt.
      const profRow = view.container.querySelector<HTMLElement>('[data-od-id="profile.prof-codex-a"]');
      expect(profRow?.textContent).toContain("可用");
      expect(within(profRow!).queryByRole("button", { name: "重新登录" })).toBeNull();
      expect(within(profRow!).getByRole("button", { name: "去对话" })).toBeTruthy();
      const quotaFill = poolsSection.querySelector<HTMLElement>(".acct-pool-quota-fill");
      expect(quotaFill?.style.width).toBe("60%");

      // Probe & Clear cooldown controls invoke Host pool APIs
      await act(async () => fireEvent.click(within(poolsSection).getByRole("button", { name: "探测额度" })));
      expect(probeSpy).toHaveBeenCalledWith(existingPool.id, { force: true });

      await act(async () => fireEvent.click(within(poolsSection).getByRole("button", { name: "解除冷却" })));
      expect(clearSpy).toHaveBeenCalledWith(existingPool.id, "pm-a");

      // Create Pool Wizard: auto-fills selected agent's pool name, tracks agent switches, and supports Step 1 -> Step 2 save
      fireEvent.click(screen.getByTestId("accounts-pools-new-btn"));
      const wiz = await screen.findByRole("dialog", { name: "新建账号池" });
      const nameInput = within(wiz).getByLabelText<HTMLInputElement>("账号池名称");
      expect(nameInput.value).toBe("Codex 账号池");
      fireEvent.click(within(wiz).getByRole("radio", { name: "Antigravity" }));
      expect(nameInput.value).toBe("Antigravity 账号池");
      fireEvent.click(within(wiz).getByRole("radio", { name: "Codex" }));
      expect(nameInput.value).toBe("Codex 账号池");
      fireEvent.change(nameInput, { target: { value: "Team Overflow" } });
      const nextBtn = wiz.querySelector<HTMLButtonElement>(".wiz-f .btn.primary");
      if (!nextBtn) throw new Error("Missing next button");
      fireEvent.click(nextBtn);
      expect(wiz.textContent).toContain("池内优先级顺序（0）");
      expect(within(wiz).getByRole("button", { name: "仅保存" }).hasAttribute("disabled")).toBe(true);
      fireEvent.click(within(wiz).getAllByRole("button", { name: "加入" })[0]!);
      const toggle = within(wiz).getByRole("switch", { name: /启用成员.*Codex Main/ });
      expect(toggle.getAttribute("aria-checked")).toBe("true");
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-checked")).toBe("false");
      fireEvent.click(toggle);
      expect(wiz.textContent).toContain("暂无备用");
      const saveBtn = wiz.querySelector<HTMLButtonElement>(".wiz-f .btn.primary");
      if (!saveBtn) throw new Error("Missing save button");
      await act(async () => fireEvent.click(saveBtn));
      expect(createSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          executor: "codex",
          name: "Team Overflow",
          autoSwitchOnRateLimit: false,
          autoSwitchOnAuthFailure: false,
          members: [expect.objectContaining({ target: { kind: "isolated_profile", profileId: profA.id } })],
          strategy: "priority",
        }),
        expect.any(String),
        expect.objectContaining({ register: expect.any(Function) }),
      );
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "新建账号池" })).toBeNull());
      expect(bindSpy).not.toHaveBeenCalled();
      expect(review).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId("accounts-pools-new-btn"));
      const retryWizard = await screen.findByRole("dialog", { name: "新建账号池" });
      const controls = within(retryWizard);
      fireEvent.click(retryWizard.querySelector<HTMLButtonElement>(".wiz-f .btn.primary")!);
      fireEvent.click(controls.getAllByRole("button", { name: "加入" })[0]!);
      fireEvent.click(controls.getByRole("button", { name: "选择授权范围" }));
      fireEvent.click(await screen.findByRole("menuitemradio", { name: "执行器默认" }));
      const applyLabel = "保存并应用到 执行器默认";
      fireEvent.click(controls.getByRole("switch", { name: applyLabel }));
      await act(async () => fireEvent.click(controls.getByRole("button", { name: applyLabel })));
      await controls.findByText(/账号池已保存，绑定未更改/);
      expect(createSpy).toHaveBeenCalledTimes(2);
      const savedPool = await createSpy.mock.results[1]!.value;
      expect(review).toHaveBeenCalledWith({
        action: "bind",
        input: expect.objectContaining({ target: { kind: "account_pool", poolId: savedPool.id } }),
      });
      await act(async () => fireEvent.click(controls.getByRole("button", { name: "重试绑定" })));
      const confirm = await screen.findByRole("dialog", { name: /→ Codex 账号池/ });
      await act(async () => fireEvent.click(within(confirm).getByRole("button", { name: "保存" })));
      expect(review.mock.calls[1]).toEqual(review.mock.calls[0]);
      expect(review.mock.calls[2]?.[0]).toEqual({ ...review.mock.calls[0]![0], version: preview.version });
      const commandId = review.mock.calls[2]![2]!;
      expect(commandId).toMatch(/^account-c-/);
      expect(await controls.findByText(new RegExp(`核对原回执 ${commandId}`))).toBeTruthy();
      await act(async () => fireEvent.click(controls.getByRole("button", { name: "核对结果" })));
      expect(view.container.querySelector(".account-center")?.textContent).toContain(`核对原回执 ${commandId}`);
      expect(controls.queryByRole("button", { name: "重试绑定" })).toBeNull();
      await act(async () => fireEvent.click(controls.getByRole("button", { name: "核对结果" })));
      expect(recoverReview.mock.calls).toEqual([
        [commandId, review.mock.calls[2]![0]],
        [commandId, review.mock.calls[2]![0]],
      ]);
      expect(view.container.querySelector(".account-center")?.textContent).not.toContain(`核对原回执 ${commandId}`);
      expect(createSpy).toHaveBeenCalledTimes(2);
      expect(review).toHaveBeenCalledTimes(3);
      expect(bindSpy).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "新建账号池" })).toBeNull());
    } finally {
      view.unmount();
      base.dispose();
    }
  });
});
