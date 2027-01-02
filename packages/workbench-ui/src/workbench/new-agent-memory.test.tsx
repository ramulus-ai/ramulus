import { createHostStore } from "@ramulus/client";
import type { ExecutorBinding } from "@ramulus/core";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { webPlatform } from "../platform.ts";
import { primaryModifier, selectWorktrees } from "../shell/navigation.test-support.ts";
import { formatChordText } from "../state/shortcuts.ts";
import * as uiStore from "../state/ui-store.ts";
import { preloadSettings, Workbench } from "../Workbench.tsx";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

function activeNewWrap(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-tab-panel]:not([aria-hidden="true"]) .newwrap');
}

async function openAccountMenu(name: RegExp) {
  const draft = activeNewWrap()!;
  expect(
    draft.querySelector(".draft-account-context, .new-account-notice, .account-context-btn, .is-account"),
  ).toBeNull();
  fireEvent.click(draft.querySelector(".chip.prof")!);
  const picker = await screen.findByRole("menu");
  fireEvent.click(await within(picker).findByRole("button", { name: "账号" }));
  const selected = await screen.findByRole("menuitemradio", { checked: true, name });
  return selected;
}

async function checkAccount(name: RegExp) {
  await openAccountMenu(name);
  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
}

async function openNewAgentTab(label = "开始新对话") {
  fireEvent.click(await screen.findByRole("button", { name: `${label} ${formatChordText("⌘T")}` }));
  await waitFor(() => expect(activeNewWrap()).not.toBeNull());
}

async function pickExecutorInActiveNew(name: string) {
  const wrap = activeNewWrap();
  if (!wrap) throw new Error("expected active .newwrap");
  const btn = wrap.querySelector<HTMLButtonElement>(".chip.prof");
  if (!btn) throw new Error("expected executor chip");
  fireEvent.click(btn);
  const menu = await waitFor(() => {
    const el = document.querySelector<HTMLElement>('.pop.agent-picker[role="menu"]');
    expect(el).not.toBeNull();
    return el!;
  });
  fireEvent.click(within(menu).getByRole("menuitemradio", { name: new RegExp(name) }));
  await waitFor(() => expect(activeNewWrap()?.querySelector(".chip.prof")?.textContent).toContain(name));
}

function createStudyDraft(
  target: ExecutorBinding["target"],
  storageKey: string | null = null,
  options: { pooledReadiness?: boolean; unverifiedProfileId?: string } = {},
) {
  const client = createFixtureClient({ script: false, latencyMs: 0, accountList: "study" });
  const store = createHostStore({
    ...client,
    snapshot: async (signal) => {
      const snapshot = await client.snapshot(signal);
      if (options.pooledReadiness) {
        const codex = snapshot.executors.find((executor) => executor.id === "codex")!;
        codex.accountLifecycle = { ...codex.accountLifecycle, pooledReadiness: true };
      }
      if (options.unverifiedProfileId) {
        const profile = snapshot.agentProfiles!.find((item) => item.id === options.unverifiedProfileId)!;
        profile.lastAccountSummary = null;
      }
      snapshot.executorBindings = [
        {
          id: "default-codex",
          executor: "codex",
          scope: { kind: "executor_default" },
          target,
          envOverrides: {},
          customBinary: null,
          updatedAt: 1,
        },
      ];
      return snapshot;
    },
  });
  const view = render(<Workbench store={store} platform={webPlatform()} storageKey={storageKey} synthetic />);
  return { client, store, view };
}

async function enterAccountDraft(storageKey: string, fixed: boolean) {
  const session = createStudyDraft({ kind: "isolated_profile", profileId: "example-01" }, storageKey);
  await waitFor(() => expect(session.store.getState().connection).toBe("live"));
  await openNewAgentTab();
  if (!activeNewWrap()?.querySelector(".chip.prof")?.textContent?.includes("Codex")) {
    await pickExecutorInActiveNew("Codex");
  }
  const draft = activeNewWrap()!;
  if (fixed) {
    await openAccountMenu(/01 · Acme Engineering/);
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^账号 · 02 · Acme Engineering/ }));
    await checkAccount(/02 · Acme Engineering/);
  }
  fireEvent(draft.querySelector(".ProseMirror")!, new CustomEvent("ramulus:set-value", { detail: "保留原收件账号" }));
  return session;
}

function closeDraftSession(session: ReturnType<typeof createStudyDraft>) {
  session.view.unmount();
  session.store.stop();
  session.client.dispose();
}

describe("New Agent memory, draft persistence, and recovery", () => {
  it.each(["ready", "partial", "workspace-login", "loading"] as const)(
    "keeps setup out of a working or unresolved draft (%s)",
    async (scenario) => {
      const client = createFixtureClient({ script: false, latencyMs: 0 });
      const snapshot = await client.snapshot();
      const codex = snapshot.executors.find((e) => e.id === "codex")!;
      for (const e of snapshot.executors) e.readiness.status = "not-installed";
      codex.readiness.status = scenario === "ready" || scenario === "partial" ? scenario : "needs-login";
      codex.accountLifecycle = { ...codex.accountLifecycle, pooledReadiness: true };
      snapshot.deferredSlices = scenario === "loading";
      if (scenario === "workspace-login") {
        snapshot.executorBindings = [
          {
            id: "workspace-codex",
            executor: codex.id,
            scope: { kind: "workspace", workspaceId: "w-main" },
            target: { kind: "isolated_profile", profileId: snapshot.agentProfiles![0]!.id },
            envOverrides: {},
            customBinary: null,
            updatedAt: 1,
          },
        ];
      }
      const getStepUpStatus = vi.fn(async () => ({ elevated: true, expiresAt: null, loopback: true }));
      const discover = vi.spyOn(client.profiles!, "discover");
      const store = createHostStore(
        {
          ...client,
          baseUrl: "http://127.0.0.1:12345",
          getStepUpStatus,
          snapshot: async () => snapshot,
          refreshExecutor: async (id) => snapshot.executors.find((e) => e.id === id) ?? null,
        },
        { treeCacheKey: null },
      );
      if (scenario === "loading")
        vi.spyOn(store, "ensureDeferredSnapshot").mockReturnValue(new Promise<void>(() => {}));
      const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      // Catch a setup card that mounts and disappears before the first assertion.
      let flashed = false;
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          for (const node of [...record.addedNodes, ...record.removedNodes]) {
            if (node instanceof Element && (node.matches(".zero-agent-card") || node.querySelector(".zero-agent-card")))
              flashed = true;
          }
        }
      });
      observer.observe(view.container, { childList: true, subtree: true });
      try {
        await waitFor(() => expect(store.getState().connection).toBe("live"));
        await openNewAgentTab();
        const draft = activeNewWrap()!;
        await waitFor(() => expect(draft.querySelector(".chip.prof")?.textContent).toContain("Codex"));
        if (scenario === "loading")
          await waitFor(() => expect(store.ensureDeferredSnapshot).toHaveBeenCalledWith(undefined, ["accounts"]));
        expect(draft.querySelector(".zero-agent-card, .blocked-note")).toBeNull();
        fireEvent(draft.querySelector(".ProseMirror")!, new CustomEvent("ramulus:set-value", { detail: "Hello" }));
        if (scenario !== "loading")
          await waitFor(() => expect(draft.querySelector<HTMLButtonElement>("button.send")?.disabled).toBe(false));
        expect(draft.querySelector(".zero-agent-card, .blocked-note")).toBeNull();
        expect(flashed).toBe(false);
        expect(getStepUpStatus).not.toHaveBeenCalled();
        expect(discover).not.toHaveBeenCalled();
      } finally {
        observer.disconnect();
        view.unmount();
        store.stop();
        client.dispose();
      }
    },
  );

  it.each([
    "catalog",
    "extensions",
    "other-login",
    "known",
    "install",
    "restricted",
    "failure",
    "mixed",
    "signed-in",
    "confirm",
    "decline",
  ])("offers the next setup action below the draft without losing input (%s)", async (scenario) => {
    await Promise.all([preloadSettings(), import("../settings/agents/AgentsPage.tsx")]);
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const snapshot = await client.snapshot();
    const profile = snapshot.agentProfiles![0]!;
    snapshot.agentProfiles = scenario === "known" ? [{ ...profile, executor: "gemini" }] : [];
    snapshot.vaultCredentials = [];
    if (scenario === "extensions") snapshot.executors = snapshot.executors.slice(0, 2);
    for (const e of snapshot.executors) {
      const installed =
        (scenario === "mixed" && e.id === "claude") || (scenario === "other-login" && e.id === "gemini");
      if (e.id === "claude" || e.id === "gemini") e.accountLifecycle = { ...e.accountLifecycle, targetedLogin: true };
      e.readiness.status = installed ? "needs-login" : "not-installed";
      e.readiness.message = installed ? "Sign-in required" : "Missing binary on PATH";
    }
    const request = vi.spyOn(client.agentSoftware!, "request");
    const confirm = scenario === "confirm" || scenario === "decline";
    if (confirm) {
      const claude = (await client.agentSoftware!.list()).find((item) => item.executor === "claude")!;
      vi.spyOn(client.agentSoftware!, "list").mockResolvedValue([
        { ...claude, requiresInstallConfirmation: true, installSummary: "vendor installer" },
      ]);
    }
    if (scenario === "failure") request.mockRejectedValueOnce(new Error("Installation unavailable"));
    if (scenario === "install") {
      const claude = (await client.agentSoftware!.list()).find((item) => item.executor === "claude")!;
      const operation = { ...claude, operation: "install" as const, operationId: "draft-setup" };
      request.mockResolvedValueOnce({ ...operation, phase: "installing" });
      vi.spyOn(client.agentSoftware!, "list").mockResolvedValue([{ ...operation, phase: "complete" }]);
    }
    const restricted = scenario === "restricted";
    const store = createHostStore(
      {
        ...client,
        ...(restricted && { baseUrl: "http://127.0.0.1:12345" }),
        snapshot: async () => snapshot,
        refreshExecutor: async (id) => {
          const exec = snapshot.executors.find((e) => e.id === id);
          if (exec?.id !== "claude" || (scenario !== "install" && scenario !== "signed-in" && !confirm))
            return exec ?? null;
          const status: "ready" | "needs-login" = scenario === "signed-in" ? "ready" : "needs-login";
          return { ...exec, readiness: { ...exec.readiness, status } };
        },
      },
      { treeCacheKey: null },
    );
    const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await openNewAgentTab();
      const draft = activeNewWrap()!;
      const card = draft.querySelector<HTMLElement>(".zero-agent-card")!;
      expect(draft.querySelector(".new-composer-tray")?.nextElementSibling).toBe(card);
      expect(draft.textContent).not.toContain("Missing binary on PATH");
      const editor = draft.querySelector(".ProseMirror")!;
      fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "Keep this draft" }));
      expect(draft.querySelector<HTMLButtonElement>("button.send")?.disabled).toBe(true);
      expect(request).not.toHaveBeenCalled();
      if (scenario === "extensions") {
        fireEvent.click(within(card).getByRole("button", { name: "扩展更多 Agent" }));
        await waitFor(() => expect(document.activeElement?.matches(".ag-more-section")).toBe(true), { timeout: 5000 });
        expect(screen.getByRole("button", { name: /^官方 ACP 注册表/ })).toBeTruthy();
        expect(screen.getByRole("button", { name: /^自定义 ACP Agent/ })).toBeTruthy();
        expect(request).not.toHaveBeenCalled();
        expect(editor.textContent).toBe("Keep this draft");
        return;
      }
      const all = within(card).getByRole("button", { name: `查看全部 ${snapshot.executors.length} 个 Agent` });
      if (scenario === "catalog") {
        expect(all.querySelectorAll(".logo").length).toBeGreaterThan(0);
        fireEvent.click(all);
        await waitFor(() => expect(document.querySelector(".ag-page .ag-search input")).not.toBeNull(), {
          timeout: 5000,
        });
        const page = document.querySelector(".ag-page")!;
        expect(page.querySelectorAll("[data-setting^='agents.']")).toHaveLength(snapshot.executors.length);
        fireEvent.change(page.querySelector(".ag-search input")!, { target: { value: "gemini" } });
        expect(page.querySelector('[data-setting="agents.gemini"]')).not.toBeNull();
        expect(page.querySelector('[data-setting="agents.codex"]')).toBeNull();
        expect(request).not.toHaveBeenCalled();
        expect(editor.textContent).toBe("Keep this draft");
        return;
      }
      if (scenario === "other-login" || scenario === "known") {
        const action = scenario === "known" ? "安装 Gemini CLI" : "登录 Gemini CLI";
        expect(within(card).getByRole("button", { name: action })).toBeTruthy();
        if (scenario === "known") expect(within(card).getByText("已找到可用账号")).toBeTruthy();
        return;
      }
      if (scenario === "mixed") {
        expect(within(card).getByRole("button", { name: "登录 Claude Code" })).toBe(
          card.querySelector(".zero-agent-logins button"),
        );
        expect(within(card).getByRole("button", { name: "安装 Codex" })).toBeTruthy();
        expect(editor.textContent).toBe("Keep this draft");
        return;
      }
      expect(within(card).getByText("ChatGPT 账号")).toBeTruthy();
      expect(within(card).getByText("Claude.ai 账号")).toBeTruthy();
      const action = within(card).getByRole("button", {
        name: restricted ? "打开 Claude Code 的设置" : "安装 Claude Code",
      });
      fireEvent.click(action);
      if (restricted) {
        expect(request).not.toHaveBeenCalled();
      } else {
        expect(action.getAttribute("aria-busy")).toBe("true");
        expect(action.hasAttribute("disabled")).toBe(true);
        fireEvent.click(action);
        if (confirm) {
          const summary = await screen.findByText("vendor installer");
          const dialog = within(summary.closest('[role="dialog"],[role="alertdialog"]') as HTMLElement);
          expect(request).not.toHaveBeenCalled();
          fireEvent.click(dialog.getByRole("button", { name: scenario === "decline" ? "取消" : "确认运行安装" }));
          if (scenario === "decline") {
            await waitFor(() => expect(action.hasAttribute("disabled")).toBe(false));
            expect(request).not.toHaveBeenCalled();
            expect(editor.textContent).toBe("Keep this draft");
            expect(document.querySelector(".set-veil")).toBeNull();
            return;
          }
        }
        await waitFor(() => expect(request).toHaveBeenCalledTimes(1));
        expect(request).toHaveBeenCalledWith("claude", {
          action: "install",
          ...(confirm && { strategy: "native_default", confirmedExternalInstaller: true }),
        });
      }
      if (scenario === "signed-in") {
        await waitFor(() => expect(draft.querySelector(".chip.prof")?.textContent).toContain("Claude Code"));
        expect(draft.querySelector(".zero-agent-card")).toBeNull();
        expect(document.querySelector(".set-veil")).toBeNull();
        expect(draft.querySelector<HTMLButtonElement>("button.send")?.disabled).toBe(false);
      } else if (scenario === "install" || confirm) {
        expect(await within(card).findByRole("button", { name: "登录 Claude Code" })).toBeTruthy();
        expect(document.querySelector(".set-veil")).toBeNull();
      } else {
        await waitFor(() => expect(document.querySelector(".set-veil .ag-page")).not.toBeNull(), { timeout: 5000 });
      }
      if (scenario === "failure") expect(action.hasAttribute("disabled")).toBe(false);
      expect(editor.textContent).toBe("Keep this draft");
    } finally {
      view.unmount();
      store.stop();
      client.dispose();
    }
  });

  it.each(["needs-login", "locked", "missing-profile", "error"] as const)(
    "keeps the selected sign-in on the welcome card and preserves unrelated failures (%s)",
    async (status) => {
      await Promise.all([
        preloadSettings(),
        import("../settings/accounts/AccountsPage.tsx"),
        import("../settings/agents/AuthWizard.tsx"),
      ]);
      const client = createFixtureClient({ script: false, latencyMs: 0 });
      const snapshot = await client.snapshot();
      snapshot.agentProfiles = [];
      snapshot.vaultCredentials = [];
      snapshot.accountPools = [];
      snapshot.executorBindings = [];
      const codex = snapshot.executors.find((e) => e.id === "codex")!;
      codex.accountLifecycle = { ...codex.accountLifecycle, targetedLogin: true };
      if (status === "missing-profile") {
        snapshot.executorBindings.push({
          id: "codex-default",
          executor: "codex",
          scope: { kind: "executor_default" },
          target: { kind: "isolated_profile", profileId: "missing" },
          envOverrides: {},
          customBinary: null,
          updatedAt: 10,
        });
      }
      snapshot.executors = [...snapshot.executors.filter((e) => e !== codex), codex];
      for (const exec of snapshot.executors) {
        exec.readiness.status = exec === codex && status === "error" ? "error" : "needs-login";
        exec.readiness.message = exec.readiness.status === "error" ? "Runtime unavailable" : "Sign-in required";
        exec.readiness.loginCommand = `${exec.id} login`;
        if (exec.auth && exec.readiness.status === "needs-login") {
          exec.auth.state = "unauthenticated";
          exec.auth.accounts = [];
          exec.auth.activeAccountId = null;
        }
      }
      const start = vi.spyOn(client.agentAuth!, "start");
      const getStepUpStatus = vi.fn(async () => ({ elevated: status !== "locked", expiresAt: null, loopback: true }));
      // A catalog retry must read the same failure as the initial inventory.
      const store = createHostStore(
        {
          ...client,
          baseUrl: "http://127.0.0.1:12345",
          getStepUpStatus,
          snapshot: async () => snapshot,
          refreshExecutor: async (id) => snapshot.executors.find((exec) => exec.id === id) ?? null,
        },
        { treeCacheKey: null },
      );
      const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      try {
        await waitFor(() => expect(store.getState().connection).toBe("live"));
        await openNewAgentTab();
        const draft = activeNewWrap()!;
        await waitFor(() => expect(draft.querySelector(".chip.prof")?.textContent).toContain("Codex"));
        const editor = draft.querySelector(".ProseMirror")!;
        fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "Keep this draft" }));
        const card = draft.querySelector<HTMLElement>(".zero-agent-card")!;
        expect(card).not.toBeNull();
        expect(
          within(card).getByRole("button", { name: `查看全部 ${snapshot.executors.length} 个 Agent` }),
        ).toBeTruthy();
        const label = status === "needs-login" ? "登录 Codex" : "账号与模型";
        if (status !== "error") {
          const action = await within(card).findByRole("button", { name: label });
          await waitFor(() => expect(card.querySelector(".zero-agent-logins button")).toBe(action));
          if (status !== "needs-login") expect(within(card).queryByText("登录 Codex")).toBeNull();
          expect(draft.querySelector(".blocked-note")).toBeNull();
          expect(draft.textContent).not.toContain("codex login");
        } else {
          expect(draft.querySelector(".blocked-note")?.textContent).toContain("Runtime unavailable");
        }
        expect(editor.textContent).toBe("Keep this draft");
        expect(draft.querySelector<HTMLButtonElement>("button.send")?.disabled).toBe(true);
        if (status !== "error") {
          await waitFor(() => expect(getStepUpStatus).toHaveBeenCalledTimes(1));
          fireEvent.click(within(card).getByRole("button", { name: label }));
          if (status === "needs-login") {
            const dialog = await screen.findByRole("dialog");
            expect(await within(dialog).findByText("选择登录方式")).toBeTruthy();
          } else {
            await waitFor(() => expect(document.querySelector(".set-veil .account-center")).not.toBeNull());
            expect(document.querySelector(".auth-wiz")).toBeNull();
          }
          expect(start).not.toHaveBeenCalled();
          expect(editor.textContent).toBe("Keep this draft");
        }
      } finally {
        view.unmount();
        store.stop();
        client.dispose();
      }
    },
  );

  it.each([
    "existing",
    "alternate",
    "native",
    "expired",
    "limited",
    "unconfirmed",
    "scoped",
    "recheck",
    "retry",
  ] as const)("offers verified logins without changing defaults or starting sign-in (%s)", async (scenario) => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const snapshot = await client.snapshot();
    const profile = snapshot.agentProfiles![0]!;
    const alternate = scenario === "alternate";
    const agent = alternate ? "claude" : "codex";
    profile.executor = agent;
    profile.name = "Team account";
    profile.lastAccountSummary!.provider = alternate ? "anthropic" : "openai";
    if (scenario === "expired") profile.lastAccountSummary!.expiresAt = Date.now() - 1000;
    if (scenario === "limited") profile.lastAccountSummary!.status = "rate_limited";
    if (scenario === "unconfirmed") profile.loginUnconfirmed = true;
    if (scenario === "recheck" || scenario === "retry" || scenario === "native") snapshot.agentProfiles = [];
    snapshot.vaultCredentials = [];
    snapshot.executorBindings =
      scenario === "scoped"
        ? [
            {
              id: "workspace-rule",
              executor: "codex",
              scope: { kind: "workspace", workspaceId: "w-main" },
              target: { kind: "isolated_profile", profileId: "missing" },
              envOverrides: {},
              customBinary: null,
              updatedAt: 1,
            },
          ]
        : [];
    for (const e of snapshot.executors) {
      e.readiness.status = e.id === agent ? "needs-login" : "not-installed";
      e.accountLifecycle = { ...e.accountLifecycle, targetedLogin: true, pooledReadiness: true };
      if (scenario === "native" && e.id === agent) {
        const auth = e.auth!;
        auth.state = "authenticated";
        auth.canPinAccount = true;
        Object.assign(auth.accounts[0]!, {
          displayName: "Team account",
          stableIdentity: true,
          orgOrWorkspace: null,
          organizationId: null,
          workspaceAccountId: null,
        });
        continue;
      }
      if (e.auth) {
        e.auth.state = "unauthenticated";
        e.auth.accounts = [];
        e.auth.activeAccountId = null;
      }
    }
    const start = vi.spyOn(client.agentAuth!, "start");
    const discover = vi.spyOn(client.profiles!, "discover");
    const add = vi.spyOn(client.profiles!, "import");
    if (scenario === "retry") discover.mockRejectedValueOnce(new Error("offline"));
    let signedIn = false;
    const store = createHostStore(
      {
        ...client,
        snapshot: async () => snapshot,
        refreshExecutor: async (id) => {
          const e = snapshot.executors.find((entry) => entry.id === id)!;
          return signedIn && id === agent ? { ...e, readiness: { ...e.readiness, status: "ready" as const } } : e;
        },
      },
      { treeCacheKey: null },
    );
    const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await openNewAgentTab();
      const draft = activeNewWrap()!;
      await waitFor(() => expect(draft.querySelector(".chip.prof")?.textContent).toContain("Codex"));
      const card = draft.querySelector<HTMLElement>(".zero-agent-card")!;
      const editor = draft.querySelector(".ProseMirror")!;
      fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "Keep my work" }));
      expect(draft.querySelector<HTMLButtonElement>("button.send")?.disabled).toBe(true);
      expect(discover).not.toHaveBeenCalled();
      if (scenario === "existing" || alternate || scenario === "native") {
        const name = alternate ? "选择 Claude Code 账号" : "选择 Codex 账号";
        const button = within(card).getByRole("button", { name });
        expect(card.querySelector(".zero-agent-logins button")).toBe(button);
        fireEvent.click(button);
        const menu = await screen.findByRole("menu");
        fireEvent.click(within(menu).getByText("Team account"));
        await waitFor(() => expect(draft.querySelector(".zero-agent-card")).toBeNull());
        expect(draft.querySelector(".chip.prof")?.textContent).toContain(alternate ? "Claude Code" : "Codex");
        expect(draft.querySelector<HTMLButtonElement>("button.send")?.disabled).toBe(false);
        expect(store.getState().executorBindings).toHaveLength(0);
        await checkAccount(/Team account/);
      } else if (scenario === "recheck" || scenario === "retry") {
        if (scenario === "retry") {
          fireEvent.click(within(card).getByText("查找已有账号"));
          expect(await screen.findByText("未能在主机上查找账号，请重试。")).toBeTruthy();
        }
        signedIn = true;
        fireEvent.click(within(card).getByText("查找已有账号"));
        await waitFor(() => expect(draft.querySelector(".zero-agent-card")).toBeNull());
        expect(discover).toHaveBeenCalledTimes(scenario === "retry" ? 2 : 1);
        expect(draft.querySelector<HTMLButtonElement>("button.send")?.disabled).toBe(false);
      } else {
        expect(within(card).queryByText("选择 Codex 账号")).toBeNull();
        expect(within(card).getByText(scenario === "scoped" ? "账号与模型" : "登录 Codex")).toBeTruthy();
      }
      expect(add).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
      expect(editor.textContent).toBe("Keep my work");
    } finally {
      view.unmount();
      store.stop();
      client.dispose();
    }
  });

  it.each(["workspace", "executor", "scoped", "delayed", "failed"] as const)(
    "keeps a plain native draft quiet after an explicit pick, except for a configured destination (%s)",
    async (scenario) => {
      const client = createFixtureClient({ script: false, latencyMs: 0 });
      const snapshot = await client.snapshot();
      const codex = snapshot.executors.find((executor) => executor.id === "codex")!;
      const profile = snapshot.agentProfiles!.find((entry) => entry.executor === "codex")!;
      codex.auth!.canPinAccount = true;
      codex.auth!.accounts[0]!.stableIdentity = true;
      snapshot.vaultCredentials = [];
      snapshot.accountPools = [];
      snapshot.agentProfiles = scenario === "scoped" ? [profile] : [];
      snapshot.executorBindings =
        scenario === "scoped"
          ? [
              {
                id: "workspace-specific",
                executor: "codex",
                scope: { kind: "workspace", workspaceId: "w-renderer" },
                target: { kind: "isolated_profile", profileId: profile.id },
                envOverrides: {},
                customBinary: null,
                updatedAt: 10,
              },
            ]
          : [];
      snapshot.deferredSlices = scenario === "delayed" || scenario === "failed";
      const store = createHostStore({ ...client, snapshot: async () => snapshot }, { treeCacheKey: null });
      const load = vi.spyOn(store, "ensureDeferredSnapshot");
      if (scenario === "delayed") load.mockReturnValue(new Promise<void>(() => {}));
      if (scenario === "failed") load.mockRejectedValue(new Error("Account catalog unavailable"));
      const command = vi.spyOn(store, "command");
      const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      try {
        await waitFor(() => expect(store.getState().connection).toBe("live"));
        await openNewAgentTab();
        const draft = activeNewWrap()!;
        if (!draft.querySelector(".chip.prof")?.textContent?.includes("Codex")) await pickExecutorInActiveNew("Codex");
        if (snapshot.deferredSlices) await waitFor(() => expect(load).toHaveBeenCalledWith(undefined, ["accounts"]));
        if (scenario !== "scoped") {
          fireEvent.click(draft.querySelector(".chip.prof")!);
          const picker = await screen.findByRole("menu");
          expect(within(picker).queryByRole("button", { name: "账号" })).toBeNull();
          fireEvent.keyDown(document, { key: "Escape" });
          await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
        }
        const editor = draft.querySelector(".ProseMirror")!;
        const text = "Review this change";
        fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: text }));
        if (scenario === "executor") await pickExecutorInActiveNew("Claude Code");
        else {
          fireEvent.click(draft.querySelector(".new-target-seg.is-workspace")!);
          await waitFor(() => expect(document.querySelector('[data-ws-id="w-renderer"].tpk-row')).toBeTruthy());
          fireEvent.click(document.querySelector('[data-ws-id="w-renderer"].tpk-row')!);
          await waitFor(() =>
            expect(draft.querySelector(".new-target-seg.is-workspace")?.textContent).toContain("渲染器实验"),
          );
        }
        const send = draft.querySelector<HTMLButtonElement>("button.send")!;
        await waitFor(() => expect(send.disabled).toBe(false));
        fireEvent.click(send);
        const creates = () => command.mock.calls.filter(([type]) => type === "agent.create");
        if (scenario === "scoped") {
          await screen.findByText(/请核对后重新选择/);
          expect(editor.textContent).toBe(text);
          expect(creates()).toHaveLength(0);
        } else {
          await waitFor(() => expect(creates()).toHaveLength(1));
          expect(creates()[0]?.[1]).toMatchObject({
            text,
            executor: scenario === "executor" ? "claude" : "codex",
            ...(scenario !== "executor" && { workspaceId: "w-renderer" }),
            expectedDefault: { bindingId: null },
          });
        }
      } finally {
        view.unmount();
        store.stop();
        client.dispose();
      }
    },
  );

  it("records the default account in the same update as the first and last character", async () => {
    const ui = uiStore.createUiStore(null);
    const create = vi.spyOn(uiStore, "createUiStore").mockReturnValueOnce(ui);
    const session = createStudyDraft({ kind: "isolated_profile", profileId: "example-01" });
    try {
      await waitFor(() => expect(session.store.getState().connection).toBe("live"));
      await openNewAgentTab();
      await checkAccount(/01 · Acme Engineering/);
      const editor = await within(activeNewWrap()!).findByRole("textbox", { name: "消息输入" });
      const target = editor.closest<HTMLElement>(".composer")!.dataset.target!;
      act(() => editor.focus());
      const edits: Array<[string, boolean]> = [];
      const unsubscribe = ui.subscribe((state, prev) => {
        if (state.drafts[target] !== prev.drafts[target]) {
          edits.push([state.drafts[target]!, Boolean(state.comp[target]?.reviewedDefault)]);
        }
      });
      for (const detail of ["你", "你好", "", "好"]) {
        fireEvent(editor, new CustomEvent("ramulus:set-value", { detail }));
      }
      unsubscribe();
      expect(edits).toEqual([
        ["你", true],
        ["你好", true],
        ["", false],
        ["好", true],
      ]);
      expect(document.activeElement).toBe(editor);
    } finally {
      create.mockRestore();
      closeDraftSession(session);
    }
  });

  it.each(["unchanged", "changed", "stashed", "malformed"] as const)(
    "restores the reviewed default after reload (%s)",
    async (mode) => {
      const storageKey = "ramulus.test.reviewed-default";
      const first = await enterAccountDraft(storageKey, false);
      if (mode === "stashed") {
        fireEvent.click(document.querySelector<HTMLButtonElement>('.tab[aria-selected="true"] .x')!);
        await waitFor(() => expect(activeNewWrap()).toBeNull());
      }
      closeDraftSession(first);
      if (mode === "malformed") {
        const saved = JSON.parse(localStorage.getItem(storageKey)!);
        const drafts = Object.values<{ reviewedDefault?: unknown }>(saved.state.comp);
        const reviewed = drafts.find((entry) => typeof entry.reviewedDefault === "string");
        expect(reviewed).toBeDefined();
        reviewed!.reviewedDefault = {};
        localStorage.setItem(storageKey, JSON.stringify(saved));
      }
      const profileId = mode === "unchanged" ? "example-01" : "example-02";
      const second = createStudyDraft({ kind: "isolated_profile", profileId }, storageKey);
      try {
        await waitFor(() => expect(second.store.getState().connection).toBe("live"));
        if (mode === "stashed") await openNewAgentTab();
        await waitFor(() =>
          expect(activeNewWrap()?.querySelector(".ProseMirror")?.textContent).toContain("保留原收件账号"),
        );
        const draft = activeNewWrap()!;
        if (mode === "unchanged") {
          await checkAccount(/01 · Acme Engineering/);
        } else {
          expect(draft.textContent).not.toContain("请核对后重新选择");
          expect(draft.querySelector(".ProseMirror")?.getAttribute("contenteditable")).toBe("true");
          fireEvent.click(draft.querySelector("button.send")!);
          await screen.findByText(/请核对后重新选择/);
          expect(screen.queryByRole("menuitemradio", { checked: true })).toBeNull();
          fireEvent.click(await screen.findByRole("menuitemradio", { name: /默认.*02 · Acme Engineering/ }));
          await checkAccount(/02 · Acme Engineering/);
        }
        expect(draft.querySelector(".new-account-notice")).toBeNull();
        expect(draft.querySelector(".blocked-note")).toBeNull();
        expect(draft.querySelector(".ProseMirror")?.textContent).toContain("保留原收件账号");
      } finally {
        closeDraftSession(second);
      }
    },
  );

  it.each([false, true])("keeps an explicit account when restoring a closed draft (sole tab %s)", async (sole) => {
    const storageKey = "ramulus.test.closed-account";
    const first = await enterAccountDraft(storageKey, true);
    if (sole) {
      for (const close of document.querySelectorAll<HTMLElement>('.tab[aria-selected="false"] .x')) {
        fireEvent.click(close);
      }
    }
    fireEvent.click(document.querySelector<HTMLButtonElement>('.tab[aria-selected="true"] .x')!);
    await waitFor(() => expect(activeNewWrap()?.querySelector(".ProseMirror")?.textContent ?? "").toBe(""));
    closeDraftSession(first);
    const second = createStudyDraft({ kind: "isolated_profile", profileId: "example-01" }, storageKey);
    try {
      await waitFor(() => expect(second.store.getState().connection).toBe("live"));
      if (sole) {
        await waitFor(() => expect(activeNewWrap()).not.toBeNull());
        fireEvent.click(activeNewWrap()!.querySelector<HTMLElement>("[data-composer-add]")!);
        fireEvent.click(await screen.findByText("恢复已保存的草稿"));
      } else {
        await openNewAgentTab();
      }
      await waitFor(() =>
        expect(activeNewWrap()?.querySelector(".ProseMirror")?.textContent).toContain("保留原收件账号"),
      );
      const selected = await openAccountMenu(/02 · Acme Engineering/);
      expect(selected.textContent).toContain("02 · Acme Engineering");
      expect(selected.textContent).toContain("仅本次对话");
    } finally {
      closeDraftSession(second);
    }
  });

  it("shows accounts and billing only inside the Agent menu, including after switching", async () => {
    const { client, store, view } = createStudyDraft({ kind: "isolated_profile", profileId: "example-01" });
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await openNewAgentTab();
      if (!activeNewWrap()?.querySelector(".chip.prof")?.textContent?.includes("Codex")) {
        await pickExecutorInActiveNew("Codex");
      }
      const draft = activeNewWrap()!;
      expect(draft.textContent).not.toContain("01 · Acme Engineering");
      expect(draft.textContent).not.toMatch(/全局默认|剩余 39%|额度用尽时暂停/);
      const inherited = await openAccountMenu(/01 · Acme Engineering/);
      expect(inherited.textContent).toContain("全局默认");
      expect(inherited.textContent).toContain("剩余 39%");
      expect(inherited.textContent).toContain("额度用尽时暂停");
      expect(inherited.textContent).not.toContain("仅本次对话");
      fireEvent.click(screen.getByRole("menuitemradio", { name: /^账号 · 02 · Acme Engineering/ }));
      expect(draft.textContent).not.toContain("02 · Acme Engineering");
      expect(draft.textContent).not.toMatch(/仅本次对话|剩余 64%|重置|用完暂停/);
      const fixed = await openAccountMenu(/02 · Acme Engineering/);
      expect(fixed.textContent).toContain("team-02@example.invalid");
      expect(fixed.textContent).toContain("仅本次对话 · 用完暂停");
      expect(fixed.textContent).toContain("5 小时窗口 · 剩余 64%");
      expect(fixed.textContent).toContain("重置");
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /Acme Team/ }));
      expect(draft.textContent).not.toContain("Acme Team");
      expect(draft.textContent).not.toMatch(/预计分配|剩余 64%|可自动切换/);
      const pool = await openAccountMenu(/Acme Team/);
      expect(pool.textContent).toContain("预计分配给 02 · Acme Engineering");
      expect(pool.textContent).toContain("剩余 64%");
      expect(pool.textContent).toContain("可自动切换的备用账号 1 个");
      expect(pool.textContent).not.toContain("额度用尽时暂停");
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /Magpie 本地网关/ }));
      expect(draft.textContent).not.toContain("由网关分配 · 费用未知");
      expect(draft.textContent).not.toMatch(/仅本次对话|额度未知|剩余 64%|剩余 39%|全局默认/);
      const gateway = await openAccountMenu(/Magpie 本地网关/);
      expect(gateway.textContent).toContain("由网关分配 · 费用未知");
      expect(gateway.textContent).toContain("仅本次对话");
      expect(gateway.textContent).toContain("实际账号不可见");
      expect(gateway.textContent).toContain("额度未知");
      fireEvent.click(screen.getByRole("menuitemradio", { name: /默认.*01 · Acme Engineering/ }));
      await checkAccount(/01 · Acme Engineering/);
    } finally {
      view.unmount();
      store.stop();
      client.dispose();
    }
  });

  it("leaves an unverified default unchecked and preserves the draft through explicit reselection", async () => {
    const session = createStudyDraft({ kind: "isolated_profile", profileId: "example-01" }, null, {
      pooledReadiness: true,
      unverifiedProfileId: "example-01",
    });
    const command = vi.spyOn(session.store, "command");
    try {
      await waitFor(() => expect(session.store.getState().connection).toBe("live"));
      await openNewAgentTab();
      if (!activeNewWrap()?.querySelector(".chip.prof")?.textContent?.includes("Codex")) {
        await pickExecutorInActiveNew("Codex");
      }
      const draft = activeNewWrap()!;
      const editor = draft.querySelector<HTMLElement>(".ProseMirror")!;
      const send = () => draft.querySelector<HTMLButtonElement>("button.send")!;
      const text = "核实后再发送";
      fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: text }));
      expect(draft.textContent).not.toContain("还没确认登录");
      expect(send().disabled).toBe(false);
      expect(editor.getAttribute("contenteditable")).toBe("true");
      fireEvent.keyDown(editor, { key: "Enter", code: "Enter", keyCode: 13 });
      const fixed = await screen.findByRole("menuitemradio", { name: /^账号 · 01 · Acme Engineering/ });
      expect(fixed.getAttribute("aria-disabled")).toBe("true");
      expect(fixed.textContent).toContain("还没确认登录");
      expect(screen.getByRole("menuitemradio", { name: /^默认/ }).getAttribute("aria-disabled")).toBe("true");
      expect(screen.queryByRole("menuitemradio", { checked: true })).toBeNull();
      expect(screen.getByRole("menuitem", { name: /管理账号与凭据/ }).getAttribute("aria-disabled")).toBeNull();
      fireEvent.click(screen.getByRole("menuitemradio", { name: /^账号 · 02 · Acme Engineering/ }));
      await waitFor(() => expect(send().disabled).toBe(false));
      expect(editor.textContent).toBe(text);
      expect(command.mock.calls.some(([type]) => type === "agent.create")).toBe(false);
      expect((await openAccountMenu(/02 · Acme Engineering/)).textContent).toContain("账号 · 02");
    } finally {
      closeDraftSession(session);
    }
  });

  it("keeps a draft blocked when a second profile takes the deleted selection's name", async () => {
    const session = createStudyDraft({ kind: "isolated_profile", profileId: "example-03" }, null, {
      pooledReadiness: true,
    });
    const { client, store } = session;
    const command = vi.spyOn(store, "command");
    const creates = () => command.mock.calls.filter(([type]) => type === "agent.create");
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await openNewAgentTab();
      if (!activeNewWrap()?.querySelector(".chip.prof")?.textContent?.includes("Codex")) {
        await pickExecutorInActiveNew("Codex");
      }
      await openAccountMenu(/03 · Acme Engineering/);
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /^账号 · 01 · Acme Engineering/ }));
      await checkAccount(/01 · Acme Engineering/);
      const draft = activeNewWrap()!;
      const editor = draft.querySelector<HTMLElement>(".ProseMirror")!;
      const send = () => draft.querySelector<HTMLButtonElement>("button.send")!;
      const text = "同名档案，先核对再发送";
      fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: text }));
      await waitFor(() => expect(send().disabled).toBe(false));

      // The first study profile is outside the pool. Remove it through the same client as account settings.
      await act(async () => {
        await client.profiles!.remove("example-01");
      });
      expect(send().disabled).toBe(false);
      expect(draft.textContent).not.toContain("请核对后重新选择");
      await act(async () => {
        await client.profiles!.update("example-02", { name: "01 · Acme Engineering" });
      });
      expect(draft.textContent).not.toContain("请核对后重新选择");
      expect(draft.querySelector(".blocked-note")).toBeNull();
      expect(editor.getAttribute("contenteditable")).toBe("true");
      expect(editor.textContent).toBe(text);
      const edited = `${text}，已补充`;
      fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: edited }));
      expect(send().disabled).toBe(false);
      fireEvent.click(send());
      expect(creates()).toHaveLength(0);
      await screen.findByText(/请核对后重新选择/);
      const other = await screen.findByRole("menuitemradio", { name: /^账号 · 01 · Acme Engineering/ });
      expect(screen.queryByRole("menuitemradio", { checked: true })).toBeNull();
      expect(other.textContent).toContain("team-02@example.invalid");
      fireEvent.click(other);
      await waitFor(() => expect(send().disabled).toBe(false));
      expect(editor.textContent).toBe(edited);
      expect(creates()).toHaveLength(0);
      fireEvent.click(send());
      await waitFor(() => expect(creates()).toHaveLength(1));
      expect(creates()[0]?.[1]).toMatchObject({
        text: edited,
        authBindingOverride: { kind: "isolated_profile", profileId: "example-02", expectedRevision: "example-02" },
      });
    } finally {
      command.mockRestore();
      closeDraftSession(session);
    }
  });

  it("keeps a draft when the inherited pool loses every member and allows an explicit replacement", async () => {
    const { client, store, view } = createStudyDraft({ kind: "account_pool", poolId: "example-pool" });
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await openNewAgentTab();
      if (!activeNewWrap()?.querySelector(".chip.prof")?.textContent?.includes("Codex")) {
        await pickExecutorInActiveNew("Codex");
      }
      const draft = activeNewWrap()!;
      await checkAccount(/Acme Team/);
      const editor = draft.querySelector<HTMLElement>(".ProseMirror")!;
      fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "保留这条未发送的草稿" }));
      const pool = store.getState().accountPools![0]!;
      await act(async () => {
        await client.pools!.update(pool.id, {
          expectedRevision: pool.configRevision ?? null,
          members: pool.members.map((member) => ({ ...member, enabled: false })),
        });
      });
      expect(draft.textContent).not.toContain("已停用");
      expect(draft.querySelector(".blocked-note")).toBeNull();
      expect(draft.textContent).not.toContain("预计分配");
      expect(editor.getAttribute("contenteditable")).toBe("true");
      fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "保留这条未发送的草稿，继续编辑" }));
      fireEvent.click(draft.querySelector("button.send")!);
      const options = await screen.findAllByRole("menuitemradio", { name: /Acme Team/ });
      expect(options).toHaveLength(2);
      for (const option of options) {
        expect(option.getAttribute("aria-disabled")).toBe("true");
        expect(option.textContent).toContain("已停用");
      }
      expect(screen.queryByRole("menuitemradio", { checked: true })).toBeNull();
      fireEvent.click(screen.getByRole("menuitemradio", { name: /01 · Acme Engineering/ }));
      await checkAccount(/01 · Acme Engineering/);
      expect(draft.querySelector(".new-account-notice")).toBeNull();
      expect(draft.querySelector(".ProseMirror")?.textContent).toContain("保留这条未发送的草稿，继续编辑");
      expect(within(draft).queryByRole("button", { name: "重新选择账号" })).toBeNull();
    } finally {
      view.unmount();
      store.stop();
      client.dispose();
    }
  });

  it("persists Agent, model, effort, Suite/Profile/Grant, and draft text across tab switches, reload, and fresh drafts", async () => {
    const storageKey = "ramulus.test.new-agent-memory.v1";
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    const first = render(<Workbench store={store} platform={webPlatform()} storageKey={storageKey} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    await openNewAgentTab();

    // 1. Switch Agent to Claude Code, select a non-default effort
    await pickExecutorInActiveNew("Claude Code");

    const modelBtn = activeNewWrap()!.querySelector<HTMLButtonElement>(".chip.model");
    if (!modelBtn) throw new Error("expected model chip");
    fireEvent.click(modelBtn);
    const modelPop = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".pop.model-pop");
      expect(el).not.toBeNull();
      return el!;
    });
    const effortStops = [...modelPop.querySelectorAll<HTMLButtonElement>(".effort-stop")];
    const targetStop = effortStops[effortStops.length - 1];
    if (targetStop) fireEvent.click(targetStop);
    const chosenEffortText = targetStop?.textContent?.trim() ?? "";

    // Close popover via Escape
    fireEvent.keyDown(document, { key: "Escape" });

    // 2. Choose Suite (coding)
    const suiteBtn = within(activeNewWrap()!).getByRole("button", { name: /协作 Suite:/ });
    fireEvent.click(suiteBtn);
    const suitePop = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".pop.orch-studio-pop");
      expect(el?.querySelector('button[data-suite="parallel-fanout"]')).not.toBeNull();
      return el!;
    });
    fireEvent.click(suitePop.querySelector<HTMLButtonElement>('button[data-suite="parallel-fanout"]')!);
    fireEvent.click(within(suitePop).getByRole("button", { name: "完成" }));
    await waitFor(() =>
      expect(within(activeNewWrap()!).getByRole("button", { name: /协作 Suite: parallel-fanout/ })).toBeTruthy(),
    );

    // 3. Type a draft in the composer
    const editor = await waitFor(() => {
      const el = activeNewWrap()?.querySelector<HTMLElement>(".ProseMirror");
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "我发现这个页的草稿需要长期保留" }));

    // 4. Switch to an existing conversation tab and click "新建 Agent" -> jumps back to the in-progress draft!
    fireEvent.click(await screen.findByText("完善仓库 Wiki 工作台"));
    await waitFor(() =>
      expect(document.querySelector('[data-tab-panel]:not([aria-hidden="true"]) .conv')).not.toBeNull(),
    );

    await openNewAgentTab();
    await waitFor(() => {
      const wrap = activeNewWrap()!;
      expect(wrap.querySelector(".ProseMirror")?.textContent).toContain("我发现这个页的草稿需要长期保留");
      expect(wrap.querySelector(".chip.prof")?.textContent).toContain("Claude Code");
      expect(within(wrap).getByRole("button", { name: /协作 Suite: parallel-fanout/ })).toBeTruthy();
    });

    // 5. Full reload (unmount flushes localStorage, fresh Workbench rehydrates everything)
    first.unmount();
    store.stop();

    const store2 = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store2} platform={webPlatform()} storageKey={storageKey} synthetic />);
    await waitFor(() => expect(store2.getState().connection).toBe("live"));
    await waitFor(() => {
      const wrap = activeNewWrap();
      expect(wrap).not.toBeNull();
      expect(wrap!.querySelector(".ProseMirror")?.textContent).toContain("我发现这个页的草稿需要长期保留");
      expect(wrap!.querySelector(".chip.prof")?.textContent).toContain("Claude Code");
      expect(within(wrap!).getByRole("button", { name: /协作 Suite: parallel-fanout/ })).toBeTruthy();
      if (chosenEffortText) {
        expect(wrap!.querySelector(".chip.model")?.textContent).toBeTruthy();
      }
    });

    // 6. Clicking "新建 Agent" while already on a non-empty draft opens a second parallel draft
    //    which inherits remembered Agent (Claude Code) + effort, while keeping Suite clean vanilla!
    const firstPanelKey = activeNewWrap()!.closest("[data-tab-panel]")?.getAttribute("data-tab-panel");
    await openNewAgentTab();
    await waitFor(() => {
      const wrap = activeNewWrap();
      expect(wrap).not.toBeNull();
      expect(wrap!.closest("[data-tab-panel]")?.getAttribute("data-tab-panel")).not.toBe(firstPanelKey);
      const text = wrap!.querySelector(".ProseMirror")?.textContent?.trim() ?? "";
      expect(text).toBe("");
      expect(wrap!.querySelector(".chip.prof")?.textContent).toContain("Claude Code");
      expect(within(wrap!).getByRole("button", { name: /协作 Suite: 默认/ })).toBeTruthy();
    });

    store2.stop();
    client.dispose();
  });

  it("follows Host pins in an untouched draft but preserves an explicit model selection", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const snapshot = client.snapshot;
    client.snapshot = async (...args) => {
      const snap = await snapshot(...args);
      snap.host.compatibility = { protocol: 1, minClientProtocol: 1, features: ["preferences-v1"] };
      return snap;
    };
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store} platform={webPlatform()} storageKey="ramulus.test.host-model" synthetic />);
    const pin = (model: string) =>
      act(async () => {
        await client.patchPreferences?.({
          version: 1,
          updatedAt: Date.now(),
          data: {
            composer: {
              defaultExecutor: "codex",
              executorDefaults: { codex: { model, effort: "high", fast: false, updatedAt: 100 } },
            },
          },
        });
      });
    try {
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      await openNewAgentTab();
      const chip = () => activeNewWrap()!.querySelector<HTMLButtonElement>(".chip.model")!;
      await waitFor(() => expect(chip()?.querySelector(".mn")?.textContent).toBe("GPT-5-Codex"));
      fireEvent.click(chip());
      const menu = document.querySelector<HTMLElement>(".pop.model-pop")!;
      fireEvent.click(menu.querySelector(".mv-trigger")!);
      const search = within(menu).getByRole("textbox");
      fireEvent.change(search, { target: { value: "gpt" } });
      await pin("gpt-5");
      await waitFor(() => expect(chip().querySelector(".mn")?.textContent).toBe("GPT-5"));
      await waitFor(() => expect(menu.querySelector('[aria-checked="true"] b')?.textContent).toBe("GPT-5"));
      expect(menu.querySelector('[aria-checked="true"] .is-pinned')).toBeTruthy();
      expect((search as HTMLInputElement).value).toBe("gpt");
      fireEvent.click(within(menu).getByRole("button", { name: "推理强度" }));
      expect(menu.querySelector(".mv-trigger-name")?.textContent).toBe("GPT-5");
      expect(menu.querySelector(".mv-pin")?.getAttribute("aria-pressed")).toBe("true");
      fireEvent.click(document.querySelector(".pop.model-pop .effort-stop")!);
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() =>
        expect(store.getState().userPreferences?.data.composer).toMatchObject({
          byExecutor: { codex: { model: "gpt-5", effort: "minimal" } },
        }),
      );
      await pin("gpt-5-codex");
      await waitFor(() => expect(store.getState().userPreferences?.revision).toBe(3));
      expect(chip().querySelector(".mn")?.textContent).toBe("GPT-5");
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("remembers independent models per Agent when switching back and forth", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store} platform={webPlatform()} storageKey="ramulus.test.switch-exec.v1" synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    await openNewAgentTab();

    await pickExecutorInActiveNew("Codex");
    const initialCodexModel = activeNewWrap()!.querySelector(".chip.model .mn")?.textContent?.trim() ?? "";

    // Open ModelPicker -> browse -> pick a different Codex model
    fireEvent.click(activeNewWrap()!.querySelector<HTMLButtonElement>(".chip.model")!);
    const triggerToBrowse = await waitFor(() => {
      const el = document.querySelector<HTMLButtonElement>(".pop.model-pop .mv-trigger");
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(triggerToBrowse);
    const modelRows = await waitFor(() => {
      const rows = [...document.querySelectorAll<HTMLButtonElement>(".pop.model-pop .mv-row")];
      expect(rows.length).toBeGreaterThan(1);
      return rows;
    });
    const picker = within(document.querySelector<HTMLElement>(".pop.model-pop")!);
    expect(picker.queryByRole("button", { name: "使用 Agent 默认模型" })).toBeNull();
    expect(picker.getAllByRole("menuitemradio", { checked: true })).toHaveLength(1);
    const altRow = modelRows.find((r) => r.getAttribute("aria-checked") !== "true")!;
    const altModelName = altRow.querySelector("b")?.textContent?.trim() ?? "";
    expect(altModelName).not.toBe(initialCodexModel);
    fireEvent.click(altRow);
    fireEvent.keyDown(document, { key: "Escape" });

    await waitFor(() =>
      expect(activeNewWrap()?.querySelector(".chip.model .mn")?.textContent?.trim()).toBe(altModelName),
    );

    // Switch to Claude Code, then back to Codex -> Codex restores altModelName instead of catalog default!
    await pickExecutorInActiveNew("Claude Code");
    await pickExecutorInActiveNew("Codex");
    await waitFor(() =>
      expect(activeNewWrap()?.querySelector(".chip.model .mn")?.textContent?.trim()).toBe(altModelName),
    );

    store.stop();
    client.dispose();
  });

  it("stashes a dirty closed New Agent tab and automatically restores it on the next New Agent click", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store} platform={webPlatform()} storageKey="ramulus.test.stash-recover.v1" synthetic />);
    await selectWorktrees();
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Open New Agent alongside the existing conversation tab, type a draft, then close the New Agent tab
    await openNewAgentTab("新建 Agent");
    const editor = await waitFor(() => {
      const el = activeNewWrap()?.querySelector<HTMLElement>(".ProseMirror");
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "关闭标签后也要找回的草稿" }));

    const activeTabClose = await waitFor(() => {
      const btn = document.querySelector<HTMLButtonElement>('.tab[aria-selected="true"] .x');
      expect(btn).not.toBeNull();
      return btn!;
    });
    fireEvent.click(activeTabClose);
    await waitFor(() => expect(activeNewWrap()).toBeNull());

    // Clicking "新建 Agent" next time automatically restores the stashed draft!
    await openNewAgentTab("新建 Agent");
    await waitFor(() => {
      expect(activeNewWrap()?.querySelector(".ProseMirror")?.textContent).toContain("关闭标签后也要找回的草稿");
    });

    store.stop();
    client.dispose();
  });

  it("exposes New Agent & model memory controls in Settings › Permissions & defaults", async () => {
    // Load the lazy dialog and page before timing the memory controls' response to navigation.
    await Promise.all([preloadSettings(), import("../settings/PermissionsPage.tsx")]);
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store} platform={webPlatform()} storageKey="ramulus.test.settings-mem.v1" synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Trigger a selection first so memory is populated
    await openNewAgentTab();
    await pickExecutorInActiveNew("Claude Code");

    // Open Settings via Cmd+, and navigate to Permissions & defaults
    fireEvent.keyDown(window, { key: ",", ...primaryModifier() });
    const dlg = await screen.findByRole("dialog", { name: "设置" });
    const nav = dlg.querySelector<HTMLElement>(".set-nav") ?? dlg;
    fireEvent.click(within(nav).getByRole("button", { name: "权限与默认" }));
    await within(dlg).findByText("新建对话与模型记忆");
    const memRow = dlg.querySelector<HTMLElement>('[data-setting="set.composer.memoryMode"]')!;
    expect(within(memRow).getByRole("button", { name: "按工作区" }).getAttribute("aria-pressed")).toBe("true");

    // Switch memory mode to "全局上次"
    fireEvent.click(within(memRow).getByRole("button", { name: "全局上次" }));
    expect(within(memRow).getByRole("button", { name: "全局上次" }).getAttribute("aria-pressed")).toBe("true");

    // Clear memory button works cleanly
    const clearBtn = screen.getByRole("button", { name: "清除记忆" });
    fireEvent.click(clearBtn);
    await waitFor(() => expect(screen.queryByRole("button", { name: "清除记忆" })).toBeNull());

    store.stop();
    client.dispose();
  });

  it("restores the sole closed draft and suite only on request from the Add menu", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store} platform={webPlatform()} storageKey="ramulus.test.sole-stash.v1" synthetic />);
    await selectWorktrees();
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Close all existing tabs until a single New Agent tab remains
    await openNewAgentTab("新建 Agent");
    for (let guard = 0; guard < 10; guard++) {
      const inactiveClose = document.querySelector<HTMLButtonElement>('.tab[aria-selected="false"] .x');
      if (!inactiveClose) break;
      fireEvent.click(inactiveClose);
    }
    await waitFor(() => expect(document.querySelectorAll(".tab")).toHaveLength(1));

    // Enter a draft and Suite on the sole New Agent tab
    const editor = await waitFor(() => {
      const el = activeNewWrap()?.querySelector<HTMLElement>(".ProseMirror");
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "唯一标签关闭时暂存的草稿" }));
    fireEvent.click(within(activeNewWrap()!).getByRole("button", { name: /协作 Suite:/ }));
    const suitePop = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".pop.orch-studio-pop");
      expect(el?.querySelector('button[data-suite="parallel-fanout"]')).not.toBeNull();
      return el!;
    });
    fireEvent.click(suitePop.querySelector<HTMLButtonElement>('button[data-suite="parallel-fanout"]')!);
    fireEvent.click(within(suitePop).getByRole("button", { name: "完成" }));

    const soleClose = document.querySelector<HTMLButtonElement>('.tab[aria-selected="true"] .x')!;
    fireEvent.click(soleClose);

    await waitFor(() => {
      const wrap = activeNewWrap();
      expect(wrap).not.toBeNull();
      expect(wrap!.textContent).not.toContain("唯一标签关闭时暂存的草稿");
      expect(wrap!.querySelector(".ProseMirror")?.textContent?.trim() ?? "").toBe("");
    });

    fireEvent.click(activeNewWrap()!.querySelector<HTMLElement>("[data-composer-add]")!);
    fireEvent.click(await screen.findByText("恢复已保存的草稿"));
    await waitFor(() => {
      const wrap = activeNewWrap()!;
      expect(wrap.querySelector(".ProseMirror")?.textContent).toContain("唯一标签关闭时暂存的草稿");
      expect(within(wrap).getByRole("button", { name: /协作 Suite: parallel-fanout/ })).toBeTruthy();
    });

    store.stop();
    client.dispose();
  });

  it("applies explicitly pinned workspace Suite default to fresh drafts and reverts to vanilla when unpinned", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 25 });
    render(<Workbench store={store} platform={webPlatform()} storageKey="ramulus.test.orch-pin.v1" synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    await openNewAgentTab();
    // Pick coding suite and pin it for this workspace in one continuous studio flow
    fireEvent.click(within(activeNewWrap()!).getByRole("button", { name: /协作 Suite:/ }));
    const suitePop = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".pop.orch-studio-pop");
      expect(el?.querySelector('button[data-suite="parallel-fanout"]')).not.toBeNull();
      return el!;
    });
    fireEvent.click(suitePop.querySelector<HTMLButtonElement>('button[data-suite="parallel-fanout"]')!);
    await waitFor(() => {
      expect(document.querySelector(".pop.orch-studio-pop")).toBeNull();
      expect(within(activeNewWrap()!).getByRole("button", { name: /协作 Suite: parallel-fanout/ })).toBeTruthy();
    });
    // Re-open studio to pin the selected suite as workspace default
    fireEvent.click(within(activeNewWrap()!).getByRole("button", { name: /协作 Suite: parallel-fanout/ }));
    const suitePop2 = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".pop.orch-studio-pop");
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(within(suitePop2).getByRole("button", { name: "固定为工作区默认" }));
    fireEvent.click(within(suitePop2).getByRole("button", { name: "完成" }));

    // Type text so next "新建 Agent" opens a parallel fresh draft -> fresh draft inherits pinned Suite!
    const editor = activeNewWrap()!.querySelector<HTMLElement>(".ProseMirror")!;
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "第一份草稿" }));
    const firstPanelKey = activeNewWrap()!.closest("[data-tab-panel]")?.getAttribute("data-tab-panel");
    await openNewAgentTab();
    await waitFor(() => {
      const wrap = activeNewWrap()!;
      expect(wrap.closest("[data-tab-panel]")?.getAttribute("data-tab-panel")).not.toBe(firstPanelKey);
      expect(wrap.querySelector(".ProseMirror")?.textContent?.trim() ?? "").toBe("");
      expect(within(wrap).getByRole("button", { name: /协作 Suite: parallel-fanout/ })).toBeTruthy();
    });

    // Unpin workspace default -> next fresh draft returns to clean vanilla!
    fireEvent.click(within(activeNewWrap()!).getByRole("button", { name: /协作 Suite: parallel-fanout/ }));
    const suitePop3 = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".pop.orch-studio-pop");
      expect(el).not.toBeNull();
      return el!;
    });
    fireEvent.click(within(suitePop3).getByRole("button", { name: "清除本工作区默认" }));
    fireEvent.click(within(suitePop3).getByRole("button", { name: "完成" }));

    const editor2 = activeNewWrap()!.querySelector<HTMLElement>(".ProseMirror")!;
    fireEvent(editor2, new CustomEvent("ramulus:set-value", { detail: "第二份草稿" }));
    const secondPanelKey = activeNewWrap()!.closest("[data-tab-panel]")?.getAttribute("data-tab-panel");
    await openNewAgentTab();
    await waitFor(() => {
      const wrap = activeNewWrap()!;
      expect(wrap.closest("[data-tab-panel]")?.getAttribute("data-tab-panel")).not.toBe(secondPanelKey);
      expect(wrap.querySelector(".ProseMirror")?.textContent?.trim() ?? "").toBe("");
      expect(within(wrap).getByRole("button", { name: /协作 Suite: 默认/ })).toBeTruthy();
    });

    store.stop();
    client.dispose();
  });
});
