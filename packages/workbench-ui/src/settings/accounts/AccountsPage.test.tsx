import {
  type AgentAuthClient,
  type AgentProfilesClient,
  createHostStore,
  type ExecutorBindingsClient,
  HostRequestError,
  type VaultClient,
} from "@ramulus/client";
import type { AgentProfile, ExecutorBinding, HostCredential, HostEvent } from "@ramulus/core";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { Workbench } from "../../Workbench.tsx";
import { accountDraftScope } from "../../workbench/model/account-choice.ts";
import { accountRows } from "./account-center.ts";
import { accountQuotaResource, quotaNativeAccount, quotaProfile } from "./account-quotas.ts";
import { useAccountClock } from "./use-account-clock.ts";

afterEach(() => {
  cleanup();
});

describe("Accounts, Vault, Local Service Discovery, Bindings & Isolated Profiles", () => {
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
      expect(probe).toHaveBeenCalledWith(profile.id);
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
      const center = within(await screen.findByRole("region", { name: "按服务管理" }));
      const open = await center.findByRole("button", { name: "前往 Magpie" });
      const error = within(center.getByRole("article", { name: "Transient" }));
      expect(error.getByText("异常")).toBeTruthy();
      expect(error.getByRole("button", { name: "重新检查" })).toBeTruthy();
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
      expect(local.getByText("已过期")).toBeTruthy();
      await act(async () => fireEvent.click(local.getByRole("button", { name: "重新检查" })));
      expect(getUsageQuotas).toHaveBeenCalledTimes(2);
      expect(local.getByText("已过期")).toBeTruthy();
      getUsageQuotas.mockResolvedValueOnce([{ ...quota, status: "active" }, remote, legacy, failed]);
      const recheck = local.getByRole("button", { name: "重新检查" });
      recheck.focus();
      const article = recheck.closest("article")!;
      await act(async () => fireEvent.click(recheck));
      await waitFor(() => expect(local.queryByText("已过期")).toBeNull());
      expect(local.queryByRole("button", { name: "前往 Magpie" })).toBeNull();
      expect(local.queryByRole("button", { name: "去对话" })).toBeNull();
      expect(document.activeElement).toBe(article);
    } finally {
      view.unmount();
      store.stop();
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
      fireEvent.click(row.querySelector("summary")!);
      const weekly = within(row).getByText(/7 天窗口 · 剩余 72% · 已用 28% · .*重置/);
      expect(weekly.childNodes).toHaveLength(1);
      fireEvent.click(within(row).getByRole("button", { name: "重新登录" }));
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
      await screen.findByText("账号与订阅", {}, { timeout: 5_000 });
      fireEvent.click(await screen.findByRole("button", { name: "高级管理" }));
      const overview = within(view.container.querySelector<HTMLElement>('[data-setting="accounts.overview"]')!);
      expect((await overview.findByRole("alert")).textContent).toContain("Quota read interrupted");
      fireEvent.click(overview.getByRole("button", { name: "重试" }));
      const cards = await overview.findAllByRole("article");
      expect(cards).toHaveLength(2);
      expect(cards[0]?.textContent).toContain("work@example.org · Studio");
      expect(cards[0]?.textContent).toContain("Pro");
      expect(cards[1]?.textContent).toContain("personal@example.org · Studio");
      expect(cards[1]?.textContent).toContain("Free");
      expect(overview.getByRole("tab", { name: /全部/ }).getAttribute("aria-selected")).toBe("true");
      fireEvent.click(overview.getByRole("tab", { name: /需重新登录/ }));
      expect(overview.getAllByRole("article")).toHaveLength(1);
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

    const bindingsClient: ExecutorBindingsClient = {
      list: vi.fn(async () => bindings),
      upsert: vi.fn(async (input) => {
        const next: ExecutorBinding = {
          id: "bind-codex-proxy",
          executor: input.executor,
          scope: input.scope,
          target: input.target,
          envOverrides: input.envOverrides ?? {},
          customBinary: input.customBinary ?? null,
          updatedAt: 220,
        };
        bindings = [...bindings.filter((b) => b.executor !== input.executor), next];
        emitEvent({ type: "bindings.updated", bindings });
        return next;
      }),
      remove: vi.fn(async (id) => {
        bindings = bindings.filter((b) => b.id !== id);
        emitEvent({ type: "bindings.updated", bindings });
      }),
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
      probe: vi.fn(),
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
    const store = createHostStore({
      ...base,
      baseUrl: "http://127.0.0.1:4317",
      snapshot: async (signal) => {
        const snap = await base.snapshot(signal);
        seq = Math.max(seq, snap.seq);
        return {
          ...snap,
          host: { ...snap.host, kind: "local" },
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
    });

    const revealPath = vi.fn(async () => true);
    const view = render(<Workbench store={store} platform={{ kind: "desktop", revealPath }} storageKey={null} />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      await vi.dynamicImportSettled();
      await screen.findByRole("dialog", { name: "设置" }, { timeout: 5_000 });
      const nav = view.container.querySelector<HTMLElement>(".set-nav");
      if (!nav) throw new Error("Missing Settings nav");
      fireEvent.click(within(nav).getByRole("button", { name: "账号与模型" }));
      fireEvent.click(await screen.findByRole("button", { name: "高级管理" }));
      await vi.dynamicImportSettled();

      // 1. Section order places Native CLI sign-ins first, Local AI Services & Model Gateways below it,
      // Isolated Profiles after gateways, and Accounts & subscriptions at the very bottom.
      const discoveryBanner = await screen.findByRole("region", { name: "发现本机 AI 服务" }, { timeout: 5_000 });
      expect(within(discoveryBanner).getByText("Ollama 本地模型")).toBeTruthy();
      expect(within(discoveryBanner).queryByText("Magpie Local Gateway")).toBeNull();
      expect(await screen.findByText("系统钥匙串保护")).toBeTruthy();

      const accountsPanel = discoveryBanner.closest<HTMLElement>("[data-keep-alive-panel]") ?? view.container;
      await within(accountsPanel).findByText("账号与订阅");
      const sectionOrder = [...accountsPanel.querySelectorAll<HTMLElement>(".set-section[data-setting]")].map(
        (el) => el.dataset.setting,
      );
      expect(sectionOrder).toEqual([
        "accounts.nativeSection",
        "accounts.vaultSection",
        "accounts.profilesSection",
        "accounts.overview",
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

      // Expand discovered models drawer (zero Built-in Engine label)
      expect(within(magpieRow).queryByText(/内置引擎/)).toBeNull();
      fireEvent.click(within(magpieRow).getByRole("button", { name: /2 个模型/ }));
      expect(within(magpieRow).getByRole("button", { name: /codex\/gpt-6-luna/ })).toBeTruthy();

      // Toggle external Agent assignment switch for Codex — must preserve existing envOverrides & customBinary
      fireEvent.click(within(magpieRow).getByRole("button", { name: "分配给外部 Agent" }));
      const codexSwitch = within(magpieRow).getByRole("switch", { name: "Magpie 本地网关 · Codex" });
      await act(async () => fireEvent.click(codexSwitch));
      expect(bindingsClient.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          executor: "codex",
          scope: { kind: "executor_default" },
          target: { kind: "host_credential", credentialId: "cred-magpie" },
          envOverrides: { HTTPS_PROXY: "http://127.0.0.1:7890" },
          customBinary: "/opt/bin/codex",
        }),
      );

      // Toggling Codex OFF reverts to native_default while keeping proxy & customBinary intact
      await act(async () => fireEvent.click(codexSwitch));
      expect(bindingsClient.upsert).toHaveBeenLastCalledWith(
        expect.objectContaining({
          executor: "codex",
          target: { kind: "native_default" },
          envOverrides: { HTTPS_PROXY: "http://127.0.0.1:7890" },
          customBinary: "/opt/bin/codex",
        }),
      );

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
      expect(vault.remove).toHaveBeenLastCalledWith("cred-magpie", { force: true });

      // 4. Isolated profile renders, supports revealPath via overflow menu, and creating a new managed profile with cloneBaseConfig=true
      const profileRow = view.container.querySelector<HTMLElement>('[data-od-id="profile.prof-work"]');
      if (!profileRow) throw new Error("Missing profile row");
      expect(within(profileRow).getByText("公司工作号")).toBeTruthy();
      fireEvent.click(within(profileRow).getByRole("button", { name: "更多操作" }));
      await act(async () => fireEvent.click(await screen.findByRole("menuitem", { name: "打开目录" })));
      expect(revealPath).toHaveBeenCalledWith("/Users/dev/.ramulus/agent-profiles/codex/prof-work");

      fireEvent.click(screen.getByRole("button", { name: "新建隔离档案" }));
      const profileDlg = await screen.findByRole("dialog", { name: "新建隔离档案" });
      expect(within(profileDlg).getByText("克隆基础设置与 MCP，仅隔离账号与会话")).toBeTruthy();
      const name = within(profileDlg).getByLabelText("名称");
      fireEvent.change(name, { target: { value: "公司工作号" } });
      expect(within(profileDlg).getByRole("button", { name: "创建并立即登录" }).hasAttribute("disabled")).toBe(true);
      fireEvent.change(name, { target: { value: "个人账号" } });
      await act(async () => fireEvent.click(within(profileDlg).getByRole("button", { name: "创建并立即登录" })));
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
      fireEvent.click(await screen.findByRole("button", { name: "高级管理" }));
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

  it("auto-discovers local multi-account profiles on Accounts open, opens batch adopt wizard, and supports safe RT/setup-token import", async () => {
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
      import: vi.fn(async () => ({
        profile: importedProfile,
        probe: { state: "authenticated" as const, account: importedProfile.lastAccountSummary },
        warnings: [],
        updatedExisting: false,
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
      fireEvent.click(await screen.findByRole("button", { name: "高级管理" }));

      // Silent auto-discovery runs automatically and shows discovery banner
      const banner = await screen.findByTestId("accounts-discover-banner");
      expect(banner.textContent).toContain("发现 1 个本机账号可一键纳管");
      expect(profilesClient.discover).toHaveBeenCalled();

      // Open batch adopt wizard from discovery banner
      fireEvent.click(within(banner).getByRole("button", { name: "查看并纳管" }));
      const discWiz = await screen.findByRole("dialog", { name: "一键纳管本机账号" });
      expect(discWiz.textContent).toContain("Work (alice)");
      expect(discWiz.textContent).toContain("~/.codex-work");
      fireEvent.click(within(discWiz).getByRole("button", { name: "取消" }));

      // Open Import Credential wizard and preview Claude sk-ant-oat… setup-token
      fireEvent.click(screen.getByRole("button", { name: "导入凭据" }));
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
      executor: "codex",
      name: "Codex Main",
      mode: "managed",
      directory: "/tmp/codex-a",
      clonedFromDefault: false,
      envOverrides: {},
      lastAccountSummary: {
        id: "acct-a",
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
    const createSpy = vi.spyOn(base.pools!, "create");
    const bindSpy = vi.spyOn(base.bindings!, "upsert");

    const store = createHostStore({
      ...base,
      baseUrl: "http://127.0.0.1:4317",
      snapshot: async (signal) => {
        const snap = await base.snapshot(signal);
        return {
          ...snap,
          host: { ...snap.host, kind: "local" },
          agentProfiles: [profA, profB],
          accountPools: [coolingPool],
        };
      },
    });

    const view = render(<Workbench store={store} platform={{ kind: "desktop" }} storageKey={null} />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.keyDown(window, { key: ",", ctrlKey: true });
      await screen.findByRole("dialog", { name: "设置" });
      const nav = view.container.querySelector<HTMLElement>(".set-nav");
      if (!nav) throw new Error("Missing Settings nav");
      fireEvent.click(within(nav).getByRole("button", { name: "账号与模型" }));
      fireEvent.click(await screen.findByRole("button", { name: "高级管理" }));

      const poolsSection = await screen.findByTestId("accounts-pools-section");
      expect(poolsSection.textContent).toContain("Primary Codex Pool");
      expect(poolsSection.textContent).toContain("Codex Main");
      expect(poolsSection.textContent).toContain("60%");
      expect(poolsSection.textContent).toContain("冷却中");
      // Verified profile row shows ready status + secondary relogin action, and pool quota bar fill matches remaining %
      const profRow = view.container.querySelector<HTMLElement>('[data-od-id="profile.prof-codex-a"]');
      expect(profRow?.textContent).toContain("可用");
      expect(within(profRow!).getByRole("button", { name: "重新登录" })).toBeTruthy();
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
      );
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "新建账号池" })).toBeNull());
      expect(bindSpy).not.toHaveBeenCalled();
      bindSpy.mockRejectedValueOnce(new HostRequestError(503, "unavailable", "Unavailable"));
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
      expect(bindSpy).toHaveBeenCalledWith(
        expect.objectContaining({ target: { kind: "account_pool", poolId: savedPool.id } }),
      );
      await act(async () => fireEvent.click(controls.getByRole("button", { name: "重试绑定" })));
      expect(createSpy).toHaveBeenCalledTimes(2);
      expect(bindSpy).toHaveBeenCalledTimes(2);
      expect(bindSpy.mock.calls[1]).toEqual(bindSpy.mock.calls[0]);
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "新建账号池" })).toBeNull());
    } finally {
      view.unmount();
      base.dispose();
    }
  });
});
