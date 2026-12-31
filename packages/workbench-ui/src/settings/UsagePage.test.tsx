// @vitest-environment happy-dom
import { createHostStore, type HostClient, HostRequestError } from "@ramulus/client";
import { UsageQuotaWindow } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { createShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { accountQuotaResource } from "./accounts/account-quotas.ts";
import { UsagePage } from "./UsagePage.tsx";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function renderUsagePage(client: HostClient, onNavigate = vi.fn(), platform = webPlatform()) {
  const host = createHostStore(client, { reconnectDelayMs: 50, treeCacheKey: null });
  const ui = createUiStore(null);
  const toast = vi.fn();
  const overlays = {
    toast,
    confirm: vi.fn(),
    dialog: vi.fn(),
    menu: vi.fn(),
    popover: vi.fn(),
    lightbox: vi.fn(),
    closeAll: vi.fn(),
  } as unknown as Parameters<typeof createShellApi>[0]["overlays"];
  const api = createShellApi({
    ui,
    host,
    overlays,
    platform,
    dests: {} as Parameters<typeof createShellApi>[0]["dests"],
    t: (k) => k,
    actions: () => ({
      newAgent: vi.fn(),
      newTerminal: vi.fn(),
      newBrowser: vi.fn(),
      createProject: vi.fn(),
      addWorkspace: vi.fn(),
    }),
  });

  const i18n = createI18n("zh-CN");
  const view = render(
    <I18nProvider i18n={i18n}>
      <UiContext.Provider value={ui}>
        <HostProvider store={host}>
          <ShellContext.Provider value={api}>
            <UsagePage hostKey="local" setHostKey={vi.fn()} onNavigate={onNavigate} />
          </ShellContext.Provider>
        </HostProvider>
      </UiContext.Provider>
    </I18nProvider>,
  );

  return {
    ...view,
    api,
    toast,
    onNavigate,
    dispose() {
      view.unmount();
      host.stop();
    },
  };
}

describe("UsagePage", () => {
  it.each(["cold", "manual"])("rejects the account portion of a late %s summary after a login change", async (mode) => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const base = await fixture.getUsageSummary!("30d");
    const card = base.quotas.find((row) => row.source !== "native_log")!;
    const original = { ...card, id: "old-login" };
    const current = { ...card, id: "current-login" };
    const getUsageQuotas = vi.fn().mockResolvedValueOnce([original]).mockResolvedValue([current]);
    let finish!: (value: typeof base) => void;
    const pending = new Promise<typeof base>((resolve) => {
      finish = resolve;
    });
    const getUsageSummary = vi.fn();
    if (mode === "manual") getUsageSummary.mockResolvedValueOnce({ ...base, quotas: [] });
    getUsageSummary.mockReturnValueOnce(pending);
    const view = renderUsagePage({ ...fixture, getUsageSummary, getUsageQuotas });
    const cache = view.api.host.resources;
    const key = accountQuotaResource(undefined, view.api.host).key;
    try {
      await waitFor(() => expect(cache.peek(key)?.data).toEqual([original]));
      if (mode === "manual") {
        fireEvent.click(await screen.findByRole("button", { name: "刷新" }));
        await waitFor(() => expect(getUsageSummary).toHaveBeenCalledTimes(2));
      }
      act(() => cache.invalidate("accountQuotas:", { hard: true }));
      await waitFor(() => expect(cache.peek(key)?.data).toEqual([current]));
      await act(async () => finish({ ...base, quotas: [original] }));
      expect(cache.peek(key)?.data).toEqual([current]);
      expect(getUsageQuotas).toHaveBeenCalledTimes(2);
    } finally {
      view.dispose();
      fixture.dispose();
    }
  });

  it("requests only the chosen gateway card on a deliberate click and reconciles with passive GETs", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const example = (await fixture.getUsageQuotas!()).find((row) => row.source === "gateway_live" && row.gateway)!;
    const gateway = { ...example.gateway!, recheckId: "approval" };
    const card = { ...example, gateway, id: "one", configRevision: "v1", status: "active" as const };
    const other = { ...card, id: "two", gateway: example.gateway };
    const getUsageQuotas = vi.fn(async () => [card, other]);
    const getUsageSummary = vi.fn(async () => ({
      ...(await fixture.getUsageSummary!("30d")),
      quotas: [],
      nativeScanFailed: true,
    }));
    let release!: () => void;
    const recheckUsageQuota = vi.fn(
      () =>
        new Promise<{ status: "throttled" }>((resolve) => {
          release = () => resolve({ status: "throttled" });
        }),
    );
    const view = renderUsagePage({ ...fixture, getUsageSummary, getUsageQuotas, recheckUsageQuota });
    try {
      view.api.host.start();
      expect(await screen.findByText(/无法读取本机日志/)).toBeTruthy();
      const button = await screen.findByRole("button", { name: "请求上游复查" });
      expect(screen.getAllByRole("button", { name: "重读快照" })).toHaveLength(2);
      const reads = getUsageQuotas.mock.calls.length;
      expect(recheckUsageQuota).not.toHaveBeenCalled();
      fireEvent.click(button);
      fireEvent.click(button);
      expect(recheckUsageQuota).toHaveBeenCalledTimes(1);
      expect(recheckUsageQuota).toHaveBeenCalledWith(
        { gatewayKey: gateway.key, quotaId: "one", configRevision: "v1", recheckId: "approval" },
        expect.anything(),
      );
      expect(button.getAttribute("aria-busy")).toBe("true");
      await act(async () => release());
      await waitFor(() => expect(getUsageQuotas).toHaveBeenCalledTimes(reads + 1));
      expect(view.toast).toHaveBeenCalledWith(expect.stringMatching(/复查过于频繁/), { kind: "err" });
      expect(recheckUsageQuota).toHaveBeenCalledTimes(1);
    } finally {
      view.dispose();
      fixture.dispose();
    }
  });

  it("delays the cold scaffold and carries chart and breakdown choices into the first report", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const report = await fixture.getUsageSummary!("30d");
    let finish!: (value: typeof report) => void;
    const getUsageSummary = vi.fn(
      () =>
        new Promise<typeof report>((resolve) => {
          finish = resolve;
        }),
    );
    const view = renderUsagePage({ ...fixture, getUsageSummary });
    try {
      const refresh = screen.getByRole<HTMLButtonElement>("button", { name: "刷新" });
      expect(refresh.disabled).toBe(true);
      expect(view.container.querySelector(".usage-skeleton")).toBeNull();
      await screen.findByText("正在扫描并统计用量数据…");
      expect(view.container.querySelectorAll(".usage-skeleton .usage-kpi-card")).toHaveLength(4);
      expect(view.container.querySelector("[data-kpi], .usage-bar-btn, .swr-bar")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Token" }));
      fireEvent.click(screen.getByRole("button", { name: "按模型" }));
      await act(async () => finish(report));
      expect(await screen.findByText("GPT-6 Luna")).toBeTruthy();
      expect(screen.getByText("缓存命中")).toBeTruthy();
      expect(view.container.querySelector(".usage-skeleton")).toBeNull();
      expect(refresh.disabled).toBe(false);
      expect(getUsageSummary).toHaveBeenCalledTimes(1);
    } finally {
      view.dispose();
      fixture.dispose();
    }
  });

  it("keeps precise token readings accessible when the overview abbreviates large numbers", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const base = await fixture.getUsageSummary!("30d");
    const totals = {
      ...base.totals,
      estimatedCostUsd: 4321.5,
      inputTokens: 12_345_678_901,
      outputTokens: 54_321_098,
      cacheReadTokens: 10_876_543_210,
      reasoningTokens: 4_567_890,
    };
    const view = renderUsagePage({ ...fixture, getUsageSummary: async () => ({ ...base, totals }) });
    try {
      expect(await screen.findByText("12.40B")).toBeTruthy();
      expect(screen.getByText("$4,321.5")).toBeTruthy();
      expect(screen.getByText("输入 12.35B · 输出 54.32M")).toBeTruthy();
      const info = screen.getByRole("button", { name: /输入 12,345,678,901 · 输出 54,321,098/ });
      expect(info.getAttribute("aria-label")).toContain("命中缓存 10,876,543,210");
      fireEvent.click(info);
      expect(view.api.overlays.popover).toHaveBeenCalledWith(
        info,
        expect.any(Function),
        expect.objectContaining({ role: "dialog" }),
      );
    } finally {
      view.dispose();
      fixture.dispose();
    }
  });

  it("shows exact counts before quotas settle and reuses a fresh range without another read", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    if (!fixture.getUsageSummary) throw new Error("Missing fixture summary");
    const base = await fixture.getUsageSummary("30d");
    const totals = {
      ...base.totals,
      inputTokens: 18_000,
      outputTokens: 2_000,
      cacheReadTokens: 12_000,
      cacheWriteTokens: 4_000,
    };
    const report = { ...base, totals, quotas: [] };
    const getUsageSummary = vi
      .fn()
      .mockResolvedValueOnce(report)
      .mockResolvedValueOnce({ ...report, range: "7d" });
    const getUsageQuotas = vi.fn(() => new Promise<never>(() => {}));
    const view = renderUsagePage({ ...fixture, getUsageSummary, getUsageQuotas });
    try {
      const text = "输入 18,000 · 输出 2,000";
      expect(await screen.findByText(text)).toBeTruthy();
      expect(getUsageSummary.mock.calls[0]?.[0]).toMatchObject({ includeQuotas: false, source: "ramulus" });
      expect(getUsageQuotas).toHaveBeenCalledTimes(1);
      const bar = view.container.querySelector(".usage-mix-bar");
      expect(bar?.querySelector<HTMLElement>(".is-output")?.style.width).toBe("10%");
      expect(bar?.querySelector<HTMLElement>(".is-fresh")?.style.width).toBe("30%");
      fireEvent.click(screen.getByRole("button", { name: "近 7 天" }));
      expect(await screen.findByText(text)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "近 30 天" }));
      expect(screen.getByText(text)).toBeTruthy();
      expect(view.container.querySelector(".usage-skeleton, .swr-bar")).toBeNull();
      expect(getUsageSummary).toHaveBeenCalledTimes(2);
      expect(getUsageQuotas).toHaveBeenCalledTimes(1);
    } finally {
      view.dispose();
      fixture.dispose();
    }
  });

  it("does not attribute another range's counts to a failed query and can retry it", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const base = await fixture.getUsageSummary!("30d");
    const getUsageSummary = vi
      .fn()
      .mockResolvedValueOnce(base)
      .mockRejectedValueOnce(new HostRequestError(500, "failed", "Read failed"))
      .mockResolvedValueOnce({ ...base, range: "7d", totals: { ...base.totals, inputTokens: 100, outputTokens: 30 } });
    const view = renderUsagePage({ ...fixture, getUsageSummary });
    try {
      await screen.findByLabelText("月度预算上限（美元）");
      fireEvent.click(screen.getByRole("button", { name: "近 7 天" }));
      const retry = await screen.findByRole("button", { name: "重试" });
      expect(view.container.querySelector('[data-kpi="tokens"]')).toBeNull();
      fireEvent.click(retry);
      expect(await screen.findByText("输入 100 · 输出 30")).toBeTruthy();
      expect(getUsageSummary.mock.calls[2]?.[0]).toMatchObject({ range: "7d", refresh: true });
    } finally {
      view.dispose();
      fixture.dispose();
    }
  });

  it("keeps matching results and budget edits through revalidation and clears data on a denied reload", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    if (!fixture.getUsageSummary) throw new Error("Missing fixture summary");
    const base = await fixture.getUsageSummary("30d");
    let finishRefresh!: (report: typeof base) => void;
    const pending = new Promise<typeof base>((resolve) => {
      finishRefresh = resolve;
    });
    const getUsageSummary = vi
      .fn()
      .mockResolvedValueOnce(base)
      .mockReturnValueOnce(pending)
      .mockRejectedValueOnce(new HostRequestError(403, "forbidden", "Access revoked"));
    const view = renderUsagePage({ ...fixture, getUsageSummary });
    try {
      const input = (await screen.findByLabelText("月度预算上限（美元）")) as HTMLInputElement;
      fireEvent.change(input, { target: { value: "42" } });
      act(() => view.api.host.resources.invalidate("usageSummary:"));
      await waitFor(() => expect(getUsageSummary).toHaveBeenCalledTimes(2));
      expect(view.container.querySelector('[data-kpi="tokens"]')).toBeTruthy();
      expect(view.container.querySelector(".usage-skeleton")).toBeNull();
      expect(view.container.querySelector(".usage-toolbar .swr-bar")).toBeTruthy();
      expect(screen.getByRole("button", { name: "正在刷新…" }).getAttribute("aria-busy")).toBe("true");
      finishRefresh({ ...base, totals: { ...base.totals, inputTokens: 12345, outputTokens: 67 } });
      expect(await screen.findByText("输入 12,345 · 输出 67")).toBeTruthy();
      expect(view.container.querySelector(".swr-bar")).toBeNull();
      expect(input.value).toBe("42");
      const otherKey = "usageSummary:local:7d:ramulus:0";
      view.api.host.resources.prime(otherKey, base);
      fireEvent.click(screen.getByRole("button", { name: "刷新" }));
      expect(await screen.findByText(/当前会话无权查看/)).toBeTruthy();
      expect(view.api.host.resources.peek(otherKey)).toBeNull();
      expect(getUsageSummary.mock.calls[2]?.[0]).toMatchObject({ refresh: true });
      expect(view.container.querySelector('[data-kpi="tokens"]')).toBeNull();
    } finally {
      view.dispose();
      fixture.dispose();
    }
  });

  it("renders KPIs, connected sources, live quotas, interactive daily chart, 5 breakdown tabs, and monthly budget controls", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    if (!fixture.getUsageSummary || !fixture.updateUsageBudget) {
      throw new Error("Expected usage methods on fixture client");
    }
    const summarySpy = vi.fn(fixture.getUsageSummary.bind(fixture));
    const budgetSpy = vi.fn(fixture.updateUsageBudget.bind(fixture));
    const client: HostClient = {
      ...fixture,
      getUsageSummary: summarySpy,
      updateUsageBudget: budgetSpy,
    };

    const view = renderUsagePage(client);
    try {
      await waitFor(() => {
        expect(view.container.querySelector('[data-kpi="cost"]')).not.toBeNull();
        expect(view.container.querySelector('[data-kpi="tokens"]')).not.toBeNull();
        expect(view.container.querySelector('[data-kpi="cache"]')).not.toBeNull();
        expect(view.container.querySelector('[data-kpi="turns"]')).not.toBeNull();
      });

      // Every ExecLogo inside breakdown/sources/quotas is wrapped in a sized tile/logo container (never bare).
      const logos = view.container.querySelectorAll(".logo");
      expect(logos.length).toBeGreaterThan(0);
      for (const logo of logos) {
        expect(logo.closest(".usage-icon-tile, .usage-src-logo")).not.toBeNull();
      }

      // Live quota cards render Codex 5-hour window, Antigravity model groups, Grok Build On-demand, and filter tabs
      expect((await screen.findAllByText("5 小时窗口")).length).toBeGreaterThanOrEqual(2);
      expect(screen.getByText("Gemini 模型组")).toBeTruthy();
      expect(screen.getByText("Claude / GPT 模型组")).toBeTruthy();
      expect(screen.getByText("$0.00")).toBeTruthy();
      expect(screen.getByText("可用重置次数 · 1")).toBeTruthy();

      // Switch to Needs sign-in tab to inspect expired gateway accounts cleanly
      fireEvent.click(screen.getByRole("tab", { name: /需重新登录/ }));
      expect(await screen.findByText(/在 Magpie 里重新授权/)).toBeTruthy();
      expect(screen.queryByText(/Antigravity sign-in has expired/)).toBeNull();
      fireEvent.click(screen.getByRole("tab", { name: /可用 \(/ }));

      fireEvent.click(screen.getByRole("button", { name: /管理账户/ }));
      expect(view.onNavigate).toHaveBeenCalledWith("providers");

      // Default scope is Ramulus-only (`source: "ramulus"`), with opt-in toggle to include external CLIs (`source: "all"`)
      const ramulusScopeBtn = screen.getByRole("button", { name: "仅 Ramulus" });
      const allScopeBtn = screen.getByRole("button", { name: "+ 外部 CLI" });
      expect(ramulusScopeBtn.getAttribute("aria-pressed")).toBe("true");
      expect(allScopeBtn.getAttribute("aria-pressed")).toBe("false");
      const firstQuery = summarySpy.mock.calls[0]?.[0];
      expect(typeof firstQuery === "object" ? firstQuery.source : undefined).toBe("ramulus");

      fireEvent.click(allScopeBtn);
      await waitFor(() => {
        const last = summarySpy.mock.calls.at(-1)?.[0];
        expect(typeof last === "object" ? last.source : undefined).toBe("all");
      });
      expect(allScopeBtn.getAttribute("aria-pressed")).toBe("true");

      // Switch time range
      fireEvent.click(screen.getByRole("button", { name: "近 7 天" }));
      await waitFor(() => {
        const last = summarySpy.mock.calls.at(-1)?.[0];
        expect(typeof last === "string" ? last : last?.range).toBe("7d");
      });

      // Switch chart metric to Tokens and verify stacked legend
      fireEvent.click(screen.getByRole("button", { name: "Token" }));
      expect(await screen.findByText("缓存命中")).toBeTruthy();

      // Switch across all breakdown tabs: Model, Project, Workspace, Top Sessions
      fireEvent.click(screen.getByRole("button", { name: "按模型" }));
      expect(await screen.findByText("GPT-6 Luna")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "按工作区" }));
      expect(await screen.findByText("ramulus-docs")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "高消耗会话" }));
      expect(await screen.findByText("Usage Analytics & Native Telemetry Overhaul")).toBeTruthy();

      // Budget preset chip updates input draft, toggles off on second click, and saving below month spend triggers exceeded alert
      const preset20 = screen.getByRole("button", { name: "$20" });
      fireEvent.click(preset20);
      const limitInput = screen.getByLabelText("月度预算上限（美元）") as HTMLInputElement;
      expect(limitInput.value).toBe("20");
      expect(preset20.getAttribute("aria-pressed")).toBe("true");

      // Clicking active preset toggles it off
      fireEvent.click(preset20);
      expect(limitInput.value).toBe("");
      expect(preset20.getAttribute("aria-pressed")).toBe("false");

      // Inline clear button clears input draft and refocuses the input without saving immediately
      fireEvent.change(limitInput, { target: { value: "5" } });
      const inlineClear = screen.getByRole("button", { name: "清空输入" });
      fireEvent.click(inlineClear);
      expect(limitInput.value).toBe("");
      expect(document.activeElement).toBe(limitInput);
      expect(screen.queryByRole("button", { name: "清空输入" })).toBeNull();
      expect(budgetSpy).not.toHaveBeenCalled();

      // Save a low budget to trigger exceeded alert
      fireEvent.change(limitInput, { target: { value: "5" } });
      const saveBtn = screen.getByRole("button", { name: "保存预算" }) as HTMLButtonElement;
      const clearBudgetBtn = screen.getByRole("button", { name: "清空预算" }) as HTMLButtonElement;
      expect(saveBtn.disabled).toBe(false);
      expect(clearBudgetBtn.disabled).toBe(false);
      fireEvent.click(saveBtn);

      await waitFor(() => {
        expect(budgetSpy).toHaveBeenCalledWith({ monthlyLimitUsd: 5, warnAtPercent: 80 });
        expect(screen.getByRole("alert")).toBeTruthy();
      });

      // Clicking footer Clear budget clears the saved limit on the Host and removes the alert
      fireEvent.click(clearBudgetBtn);
      await waitFor(() => {
        expect(budgetSpy).toHaveBeenLastCalledWith({ monthlyLimitUsd: null, warnAtPercent: 80 });
        expect(limitInput.value).toBe("");
        expect(screen.queryByRole("alert")).toBeNull();
        expect(clearBudgetBtn.disabled).toBe(true);
        expect(saveBtn.disabled).toBe(true);
      });
      expect(view.toast).toHaveBeenCalledWith("已清空月度预算上限", { kind: "ok" });

      // With no saved limit, Clear budget clears an unsaved draft locally without calling Host
      const callsBeforeDraftClear = budgetSpy.mock.calls.length;
      fireEvent.click(screen.getByRole("button", { name: "$50" }));
      expect(limitInput.value).toBe("50");
      expect(clearBudgetBtn.disabled).toBe(false);
      expect(saveBtn.disabled).toBe(false);
      fireEvent.click(clearBudgetBtn);
      expect(limitInput.value).toBe("");
      expect(clearBudgetBtn.disabled).toBe(true);
      expect(saveBtn.disabled).toBe(true);
      expect(budgetSpy.mock.calls.length).toBe(callsBeforeDraftClear);

      // Escape inside non-empty budget input clears the draft
      fireEvent.change(limitInput, { target: { value: "120" } });
      fireEvent.keyDown(limitInput, { key: "Escape" });
      expect(limitInput.value).toBe("");
    } finally {
      view.dispose();
      fixture.dispose();
    }
  });

  it.each(["profile", "gateway"])(
    "shows a long %s alias once without dropping the signed-in identity",
    async (kind) => {
      const fixture = createFixtureClient({ script: false, latencyMs: 0 });
      const report = await fixture.getUsageSummary!("30d");
      const gateway = kind === "gateway";
      const alias = `North · ${"enterprise".repeat(7)}`;
      const original = report.quotas.find((row) => row.executor === "codex" && row.windows.length)!;
      const quota = {
        ...original,
        source: gateway ? ("gateway_live" as const) : ("isolated_profile" as const),
        profileName: gateway ? null : alias,
        gatewayLabel: gateway ? alias : null,
        accountLabel: alias,
        email: "team@example.test",
        orgOrWorkspace: "North Office",
        plan: "Team",
      };
      const view = renderUsagePage({ ...fixture, getUsageSummary: async () => ({ ...report, quotas: [quota] }) });
      try {
        const card = (await screen.findByText(/team@example\.test/)).closest("article")!;
        // The snapshot action has its own screen-reader description. Count the visible headings and source.
        const labels = [...card.querySelectorAll(".usage-quota-head, .usage-quota-foot")];
        expect(
          labels
            .map((label) => label.textContent)
            .join(" ")
            .split(alias),
        ).toHaveLength(2);
        if (gateway) {
          const action = screen.getByRole("button", { name: "重读快照" });
          const description = document.getElementById(action.getAttribute("aria-describedby")!);
          expect(description?.textContent).toBe(alias);
        }
        expect(card.textContent).toContain("North Office");
        expect(card.querySelector(".usage-quota-title-row")?.textContent).toContain("Team");
        expect(card.querySelector(gateway ? ".usage-quota-foot" : ".usage-quota-identity")?.textContent).toContain(
          alias,
        );
      } finally {
        view.dispose();
        fixture.dispose();
      }
    },
  );

  it("routes invalid keys to the credential manager and keeps unverified keys out of active usage", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const report = await fixture.getUsageSummary!("30d");
    const key = report.quotas.find((quota) => quota.source === "host_vault")!;
    const getUsageSummary = async () => ({
      ...report,
      quotas: [
        { ...key, status: "error" as const, statusDetail: "private-detail" },
        { ...key, id: "vault:untested", status: "unknown" as const },
      ],
    });
    const view = renderUsagePage({ ...fixture, getUsageSummary });
    try {
      expect(await screen.findByText("鉴权失败")).toBeTruthy();
      expect(screen.getByText("未验证")).toBeTruthy();
      expect(screen.queryByText(/需重新登录|private-detail/)).toBeNull();
      expect(screen.queryByRole("tab", { name: /可用/ })).toBeNull();
      const actions = screen.getAllByRole("button", { name: "模型网关与 API 凭据" });
      expect(actions).toHaveLength(2);
      fireEvent.click(actions[0]!);
      expect(view.onNavigate).toHaveBeenCalledWith("providers", "accounts.vaultSection");
    } finally {
      view.dispose();
      fixture.dispose();
    }
  });

  it.each(["remote Host", "unverified installation"])("keeps Magpie repair manual for a %s", async (reason) => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const snapshot = await fixture.snapshot();
    const remote = reason === "remote Host";
    const magpieApp = vi.fn(async (_action: "check" | "open") => remote);
    const view = renderUsagePage(
      {
        ...fixture,
        snapshot: async () => ({
          ...snapshot,
          host: { ...snapshot.host, kind: remote ? "remote" : "local" },
        }),
      },
      vi.fn(),
      { kind: "desktop", magpieApp },
    );
    try {
      view.api.host.start();
      await waitFor(() => expect(view.api.host.getState().connection).toBe("live"));
      fireEvent.click(await screen.findByRole("tab", { name: /需重新登录/ }));
      expect(await screen.findByText(/在 Magpie 里重新授权/)).toBeTruthy();
      expect(screen.queryByRole("button", { name: "前往 Magpie" })).toBeNull();
      expect(screen.getAllByRole("button", { name: "重读快照" }).length).toBeGreaterThan(0);
      expect(screen.queryByRole("button", { name: "请求上游复查" })).toBeNull();
      expect(magpieApp.mock.calls).toEqual(remote ? [] : [["check"]]);
    } finally {
      view.dispose();
      fixture.dispose();
    }
  });

  it("keeps the manual repair and recheck actions if launching a verified gateway fails", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const magpieApp = vi.fn(async (action: "check" | "open") => action === "check");
    const view = renderUsagePage(fixture, vi.fn(), { kind: "desktop", magpieApp });
    try {
      view.api.host.start();
      fireEvent.click(await screen.findByRole("tab", { name: /需重新登录/ }));
      const open = await screen.findByRole("button", { name: "前往 Magpie" });
      open.focus();
      fireEvent.click(open);
      await waitFor(() => expect(screen.queryByRole("button", { name: "前往 Magpie" })).toBeNull());
      expect(magpieApp.mock.calls).toEqual([["check"], ["open"]]);
      expect(view.toast).toHaveBeenCalledWith(expect.stringMatching(/无法打开 Magpie/), { kind: "err" });
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "重读快照" }));
      expect(screen.getByText(/在 Magpie 里重新授权/)).toBeTruthy();
      expect(screen.getByRole("button", { name: "重读快照" })).toBeTruthy();
    } finally {
      view.dispose();
      fixture.dispose();
    }
  });

  it("keeps typed readings without a textOnly hint out of percentage meters and their filter", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const base = await fixture.getUsageSummary!("30d");
    const original = base.quotas.find((item) => item.executor === "codex" && item.windows.length)!;
    const windows = [
      { id: "calls", amount: 0, limit: 45, unit: "calls" },
      { id: "wallet", balance: 12.5, unit: "USD" },
      { id: "pass", unlimited: true },
      { id: "cap", limit: 0 },
      { id: "pending", notReadSince: 1 },
    ].map((reading) => UsageQuotaWindow.parse({ label: reading.id, usedPercent: 0, ...reading }));
    const numeric = UsageQuotaWindow.parse({ id: "ordinary", label: "Daily", usedPercent: 61 });
    const quotas = [
      { ...original, windows },
      { ...original, id: "first", profileName: "Cedar", windows: [numeric] },
      { ...original, id: "second", profileName: "Maple", windows: [{ ...numeric, usedPercent: 100 }] },
    ];
    const view = renderUsagePage({ ...fixture, getUsageSummary: async () => ({ ...base, quotas }) });
    try {
      expect(await screen.findByText("剩余 39%")).toBeTruthy();
      expect(screen.getAllByRole("meter")).toHaveLength(2);
      fireEvent.click(screen.getByRole("tab", { name: /其他账号 \(1\)/ }));
      for (const label of ["0 / 45 calls", "12.5 USD", "不限量", "— / 0"]) {
        expect(screen.getByText(label)).toBeTruthy();
      }
      expect(screen.queryByRole("meter")).toBeNull();
      fireEvent.click(screen.getByRole("tab", { name: /配额窗口 \(2\)/ }));
      expect(screen.queryByText("12.5 USD")).toBeNull();
      expect(screen.getByRole("meter", { name: /Cedar.*Daily/ }).getAttribute("aria-valuetext")).toBe("剩余 39%");
      expect(screen.getByRole("meter", { name: /Maple.*Daily/ }).getAttribute("aria-valuetext")).toBe("剩余 0%");
    } finally {
      view.dispose();
      fixture.dispose();
    }
  });

  it("keeps the current window readable and rechecks a partially reset report on demand", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const base = await fixture.getUsageSummary!("30d");
    const quota = base.quotas.find((item) => item.executor === "codex" && item.windows.length)!;
    const now = Date.now();
    const getUsageSummary = vi.fn(async (query) => ({
      ...base,
      generatedAt: now - 60000,
      quotas: [
        {
          ...quota,
          status: "active" as const,
          stale: false,
          windows: [
            { ...quota.windows[0]!, usedPercent: query.refresh ? 5 : 100, resetsAt: query.refresh ? now + 60000 : now },
            { ...quota.windows[0]!, id: "week", label: "7-day window", usedPercent: 28, resetsAt: now + 120000 },
          ],
        },
      ],
    }));
    const view = renderUsagePage({ ...fixture, getUsageSummary });
    try {
      expect(await screen.findByText("快照已过时")).toBeTruthy();
      expect(screen.getByText("已用 100%")).toBeTruthy();
      expect(screen.getByText("剩余 72%")).toBeTruthy();
      expect(screen.getAllByRole("meter")).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: "重新检查" }));
      expect(await screen.findByText("剩余 95%")).toBeTruthy();
      expect(screen.queryByText("快照已过时")).toBeNull();
      expect(getUsageSummary).toHaveBeenCalledTimes(2);
    } finally {
      view.dispose();
      fixture.dispose();
    }
  });

  it("renders stale past-reset log snapshots as Reset/Stale instead of Rate limited / Resets soon", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const base = await fixture.getUsageSummary!("30d");
    const pastTs = Date.now() - 2 * 86_400_000;
    const client: HostClient = {
      ...fixture,
      getUsageSummary: async (_query, _signal) => ({
        ...base,
        quotas: [
          {
            id: "log:codex",
            executor: "codex",
            executorLabel: "Codex",
            accountLabel: null,
            email: null,
            orgOrWorkspace: null,
            provider: null,
            authKind: "subscription_oauth",
            plan: null,
            profileId: null,
            profileName: null,
            gatewayLabel: null,
            isActive: true,
            status: "unknown",
            statusDetail: null,
            ordinaryUsageAllowed: null,
            spendControlReached: null,
            resetCreditsAvailable: null,
            balanceDisplay: null,
            windows: [
              {
                id: "primary",
                label: "7-day window",
                group: null,
                usedPercent: 100,
                resetsAt: pastTs,
                displayValue: null,
                textOnly: false,
              },
            ],
            source: "native_log",
            stale: true,
            updatedAt: pastTs - 3_600_000,
          },
        ],
      }),
    };
    const view = renderUsagePage(client);
    try {
      // Unattributed local logs belong to the opt-in external CLI report only.
      fireEvent.click(await screen.findByRole("button", { name: "+ 外部 CLI" }));
      expect(await screen.findByText("快照已过时")).toBeTruthy();
      expect(screen.getByText("已重置")).toBeTruthy();
      expect(screen.queryByText("即将重置")).toBeNull();
      expect(screen.queryByText("已触达限额")).toBeNull();
    } finally {
      view.dispose();
      fixture.dispose();
    }
  });

  it("keeps detailed quota errors readable inside the account card", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const base = await fixture.getUsageSummary!("30d");
    const detail = "Unknown: Devin's model list couldn't be read (provider returned an invalid response)";
    const client: HostClient = {
      ...fixture,
      getUsageSummary: async () => ({
        ...base,
        quotas: [
          {
            id: "error:devin",
            executor: "devin",
            executorLabel: "Devin",
            accountLabel: null,
            email: null,
            orgOrWorkspace: null,
            provider: null,
            authKind: "unknown",
            plan: null,
            profileId: null,
            profileName: null,
            gatewayLabel: null,
            isActive: true,
            status: "error",
            statusDetail: detail,
            ordinaryUsageAllowed: null,
            spendControlReached: null,
            resetCreditsAvailable: null,
            balanceDisplay: null,
            windows: [],
            source: "live_probe",
            stale: false,
            updatedAt: null,
          },
        ],
      }),
    };
    const view = renderUsagePage(client);
    try {
      expect(await screen.findByText(detail)).toBeTruthy();
      expect(view.container.querySelector(".usage-quota-note.has-detail")).not.toBeNull();
    } finally {
      view.dispose();
      fixture.dispose();
    }
  });

  it("shows a calm read-only notice on HTTP 403", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const client: HostClient = {
      ...fixture,
      getUsageSummary: () => Promise.reject(new HostRequestError(403, "human_only", "Human operator required")),
    };
    const view = renderUsagePage(client);
    try {
      expect(await screen.findByText(/当前会话无权查看此 Host 的用量统计/)).toBeTruthy();
    } finally {
      view.dispose();
      fixture.dispose();
    }
  });
});
