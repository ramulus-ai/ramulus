import { createHash } from "node:crypto";
import { CommandOutcomeUnknownError, createHostStore, HostRequestError } from "@ramulus/client";
import type {
  AccountPool,
  Agent,
  AgentProfile,
  ExecutorBinding,
  HostCredential,
  TurnAccountAttempt,
} from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { translate } from "@ramulus/i18n/runtime";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import type { T } from "../i18n.tsx";
import { webPlatform } from "../platform.ts";
import { quotaResetTime, quotaSummary } from "../settings/accounts/account-quotas.ts";
import type { ShellApi } from "../shell/api.ts";
import { Workbench } from "../Workbench.tsx";
import { AccountLabel } from "./AccountLabel.tsx";
import { agentMenuItems } from "./actions.tsx";
import { confirmAccountSend } from "./Conversation.tsx";
import {
  accountMenuItems,
  accountRulePreview,
  choiceLabel,
  choiceQuota,
  draftProfileOption,
  switchSharedLogin,
} from "./model/account-choice.ts";
import {
  accountAttemptItems,
  accountHistoryMenuItem,
  agentAccountMenuItem,
  applyAgentAuthOverride,
  buildAgentAuthMenuItems,
  nativeAccountSubject,
  resolveAgentAuth,
  resolveAgentAuthFromApi,
} from "./model/agent-auth.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function createTestT(): T {
  const i18n = createI18n("zh-CN");
  return (key, values) => translate(i18n, key, values);
}

describe("account handoff at send time", () => {
  it.each(["en", "zh-CN"] as const)(
    "shows the destination and exact scope with an explicit choice in %s",
    async (locale) => {
      const i18n = createI18n(locale);
      const t: T = (key, values) => translate(i18n, key, values);
      const newAgent = vi.fn();
      const api: Parameters<typeof confirmAccountSend>[0] = {
        t,
        actions: { newAgent },
        overlays: {
          dialog(body, options) {
            const close = () => options.onClose?.();
            render(
              <div>
                {body(close)}
                {options.foot?.(close)}
              </div>,
            );
            return close;
          },
        },
      };
      const billing = t("accountChoice.cost");
      const ask = (skipContext: boolean) =>
        confirmAccountSend(api, "workspace", "Team B", billing, {
          through: 4,
          skipContext,
          files: 1,
          mentions: 2,
        });
      const initial = ask(false);
      expect(screen.getByText(/Team B/)).toBeTruthy();
      expect(screen.getByText(t("accountAction.sendBilling", { billing }))).toBeTruthy();
      expect(screen.getByText(t("accountAction.sendThrough", { through: 4 }))).toBeTruthy();
      expect(screen.getByText(locale === "en" ? "1 attachment · 2 mentions" : "1 个附件 · 2 个提及")).toBeTruthy();
      const cancel = screen.getByRole("button", { name: t("common.cancel") });
      expect(cancel.hasAttribute("data-dialog-autofocus")).toBe(true);
      fireEvent.click(cancel);
      await expect(initial).resolves.toBe(false);
      expect(newAgent).not.toHaveBeenCalled();
      cleanup();
      const skipped = ask(true);
      expect(screen.getByText(t("accountAction.sendSkipped"))).toBeTruthy();
      expect(screen.queryByText(t("accountAction.sendThrough", { through: 4 }))).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: t("accountAction.sendOnce") }));
      await expect(skipped).resolves.toBe(true);
      expect(newAgent).not.toHaveBeenCalled();
      cleanup();
      const blank = ask(false);
      fireEvent.click(screen.getByRole("button", { name: t("accountChoice.newChat") }));
      await expect(blank).resolves.toBe(false);
      expect(newAgent).toHaveBeenCalledWith("workspace", { blank: true });
    },
  );
});

describe("resolveAgentAuth", () => {
  it("pins the selected rule once and keeps account management reachable above long lists", () => {
    const translateText = createTestT();
    const manage = vi.fn();
    const rules = Array.from({ length: 32 }, (_, index) => ({
      label: `Profile ${index + 1}`,
      checked: index === 31,
    }));
    const menu = accountMenuItems(translateText, manage, rules);
    expect(menu[0]?.search?.label).toBe(translateText("accountChoice.search"));
    expect(menu.filter((item) => item.sheetAutoFocus)).toEqual([{ ...rules.at(-1), sheetAutoFocus: true }]);
    expect(menu[1]?.checked).toBe(true);
    expect(menu.filter((item) => item.checked)).toHaveLength(1);
    expect(menu.filter((item) => item.checked === false)).toEqual(rules.slice(0, -1));
    menu[2]?.run?.();
    expect(manage).toHaveBeenCalledOnce();
    const stale = accountMenuItems(translateText, manage, rules.slice(0, 3));
    expect(stale.some((item) => item.checked || item.search)).toBe(false);
    expect(stale.filter((item) => item.sheetAutoFocus).map((item) => item.run)).toEqual([manage]);
  });

  it("shows the remaining quota for this model without rounding a positive balance down to zero", () => {
    const windows = [
      { label: "5-hour window", usedPercent: 61 },
      { label: "7-day window", usedPercent: 28 },
      { label: "Pro", usedPercent: 99.7, modelIds: ["pro"] },
    ];
    const summary = (model: string) => quotaSummary(createTestT(), "zh-CN", { windows }, model);
    expect(summary("standard").text).toContain("剩余 39%");
    expect(summary("pro").text).toContain("剩余 <1%");
    expect(summary("pro").remaining).toBeGreaterThan(0);
    expect(quotaSummary(createTestT(), "zh-CN", { windows: [], balanceDisplay: "12 USD" }).text).toBe("12 USD");
  });

  it("retires a quota at any applicable numeric reset without claiming recovery", () => {
    const translateText = createTestT();
    const now = Date.now();
    const weekly = { label: "7-day window", usedPercent: 28, resetsAt: now + 60000 };
    const hourly = { label: "5-hour window", usedPercent: 100, resetsAt: now };
    for (const usedPercent of [100, 10]) {
      const windows = [{ ...hourly, usedPercent }, weekly];
      expect(quotaSummary(translateText, "zh-CN", { windows })).toMatchObject({
        expired: true,
        text: translateText("usage.quotasStatusStale"),
        remaining: null,
        reset: null,
      });
    }
    const windows = [weekly, { ...hourly, modelIds: ["pro"] }, { ...hourly, textOnly: true }];
    expect(quotaSummary(translateText, "zh-CN", { windows }, "standard").remaining).toBe(72);
    expect(quotaSummary(translateText, "zh-CN", { windows }, "pro").remaining).toBeNull();
    expect(quotaSummary(translateText, "zh-CN", { windows: [weekly], stale: true }).remaining).toBeNull();
  });

  it("keeps elapsed or unconfirmed logins out of draft targets and recovery recommendations", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    try {
      const snapshot = await client.snapshot();
      const profile = snapshot.agentProfiles![0]!;
      const account = profile.lastAccountSummary!;
      const executor = {
        ...snapshot.executors.find((item) => item.id === profile.executor)!,
        accountLifecycle: { reviewedBindings: true },
      };
      const agent = {
        ...snapshot.agents[0]!,
        executor: executor.id,
        state: "idle" as const,
        authBindingOverride: null,
      };
      const translateText = createTestT();
      const api = {
        t: translateText,
        host: { client, getState: () => snapshot },
      } as unknown as ShellApi;
      const profiles = [
        { ...profile, id: "expired", name: "Elapsed", lastAccountSummary: { ...account, expiresAt: Date.now() } },
        { ...profile, id: "unconfirmed", name: "Unconfirmed", loginUnconfirmed: true },
        { ...profile, id: "unknown", name: "Unknown", lastAccountSummary: { ...account, rateLimits: null } },
        { ...profile, id: "current", name: "Current" },
      ];
      const auth = resolveAgentAuth({
        agent,
        workspace: snapshot.workspaces[0]!,
        exec: executor,
        profiles,
        credentials: [],
        bindings: [],
        hostKey: "local",
        canRun: true,
        t: translateText,
      });
      const menu = buildAgentAuthMenuItems(api, agent, auth, { forRecovery: true });
      for (const item of profiles) {
        const label = translateText("newAgent.authOverrideProfile", { name: item.name });
        const entry = menu.find((option) => option.label === label)!;
        const target = { kind: "isolated_profile" as const, profileId: item.id };
        const valid = item.id === "current" || item.id === "unknown";
        expect(entry.disabled).toBe(!valid);
        expect(entry.sub?.includes("推荐")).toBe(item.id === "current");
        if (item.id === "current") {
          expect(entry.sub).toContain("5 小时窗口 · 剩余 39%");
          expect(entry.sub).toContain("7 天窗口 · 剩余 72%");
          const [hour, week] = account.rateLimits!.windows;
          const locale = document.documentElement.lang || "en";
          for (const window of [hour!, week!]) {
            expect(entry.sub).toContain(quotaResetTime(locale, window.resetsAt!));
          }
          const read = (windows: NonNullable<typeof account.rateLimits>["windows"]) =>
            choiceQuota(
              translateText,
              locale,
              { ...account, rateLimits: { ...account.rateLimits!, windows } },
              "standard",
            );
          const ordinary = { ...week!, scope: "ordinary" as const };
          const extra = { ...week!, id: "extra", usedPercent: 100, resetsAt: 1 };
          const paired = read([hour!, ordinary]);
          expect(paired).toContain("7 天窗口 · 剩余 72%");
          expect(paired).toContain(quotaResetTime(locale, week!.resetsAt!));
          for (const side of [
            { aside: true },
            { credits: true },
            { textOnly: true },
            { aside: true, modelIds: ["standard"] },
          ]) {
            const additional = { ...extra, ...side };
            expect(read([hour!, additional, ordinary])).toBe(paired);
            expect(read([hour!, ordinary, additional])).toBe(paired);
            expect(read([hour!, additional])).toBe(read([hour!]));
          }
          expect(read([{ ...hour!, modelIds: ["standard"] }, ordinary])).not.toContain("7 天窗口");
          expect(read([hour!, { ...week!, modelIds: ["pro"] }])).not.toContain("7 天窗口");
          expect(read([hour!, { ...week!, resetsAt: 1 }])).not.toContain("剩余");
          expect(read([hour!, { ...week!, usedPercent: 90 }])).toMatch(/7 天窗口 · 剩余 10%.*5 小时窗口 · 剩余 39%/);
        }
        expect(choiceLabel(translateText, target, executor, profiles, [], [])).toBe(valid ? label : null);
      }
    } finally {
      client.dispose();
    }
  });

  it("cancels without switching, reports a retained workspace pool, and rejects ambiguous readback", async () => {
    const base = createFixtureClient({ script: false, latencyMs: 0 });
    try {
      const snapshot = await base.snapshot();
      const workspace = snapshot.workspaces[0]!;
      const executor = snapshot.executors.find((item) => item.id === "codex")!;
      const primary = {
        ...executor.auth!.accounts[0]!,
        isActive: true,
        stableIdentity: true,
        workspaceAccountId: "W1",
        orgOrWorkspace: "W1",
        organizationId: "east",
      };
      const alternate = {
        ...primary,
        id: "second",
        isActive: false,
        orgOrWorkspace: "Other",
        workspaceAccountId: undefined,
      };
      const auth = {
        ...executor.auth!,
        state: "authenticated" as const,
        activeAccountId: primary.id,
        canSwitchAccount: true,
        accounts: [primary, alternate],
      };
      const active = { ...alternate, isActive: true };
      const observed = { ...auth, activeAccountId: active.id, accounts: [active] };
      const switchAccount = vi
        .fn<NonNullable<NonNullable<ShellApi["host"]["client"]["agentAuth"]>["switchAccount"]>>()
        .mockResolvedValue({
          ok: true,
          readback: "observed",
          executor: { ...executor, auth: observed },
        });
      const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
      const toast = vi.fn();
      const refreshExecutorModels = vi.fn().mockResolvedValue({ ...executor, auth: observed });
      const api = {
        t: createTestT(),
        overlays: { confirm, toast },
        host: {
          client: { agentAuth: { switchAccount } },
          refreshExecutorModels,
          scopeForResource: () => ({ hostId: snapshot.host.id, dataEpoch: "one" }),
          getState: () => ({
            connection: "live",
            workspaces: [workspace],
            executorBindings: [
              {
                executor: executor.id,
                scope: { kind: "executor_default" },
                target: { kind: "native_default" },
                updatedAt: 52,
              },
              {
                executor: executor.id,
                scope: { kind: "workspace", workspaceId: workspace.id },
                target: { kind: "account_pool", poolId: "pool" },
              },
            ],
            accountPools: [{ id: "pool", name: "Studio" }],
          }),
        },
      } as unknown as ShellApi;
      const select = () =>
        switchSharedLogin(
          api,
          "local",
          { ...executor, accountLifecycle: { targetedLogin: true }, auth },
          executor.id,
          alternate,
          workspace.id,
        );
      expect(await select()).toBe(false);
      expect(switchAccount).not.toHaveBeenCalled();
      expect(confirm.mock.calls[0]?.[0].body.match(/W1/g)).toHaveLength(1);
      expect(await select()).toBe(true);
      expect(toast).toHaveBeenLastCalledWith(expect.stringContaining("Studio"), { kind: "ok" });
      expect(switchAccount).toHaveBeenCalledWith(
        executor.id,
        expect.objectContaining({
          expectedActiveAccountId: primary.id,
          expectedActiveProvider: primary.provider,
          expectedActiveOrganizationId: "east",
          expectedActiveWorkspaceAccountId: "W1",
          workspaceAccountId: null,
          organizationId: "east",
          profileId: null,
          review: expect.objectContaining({
            activeAccountId: primary.id,
            activeProvider: primary.provider,
            workspaceAccountId: "W1",
            organizationId: "east",
            expectedBindingRevision: 52,
            expectedProfileRevision: null,
          }),
        }),
      );
      switchAccount.mockResolvedValueOnce({
        ok: true,
        readback: "observed",
        executor: { ...executor, auth: { ...observed, accounts: [active, active] } },
      });
      confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      expect(await select()).toBe(false);
      expect(confirm).toHaveBeenLastCalledWith(
        expect.objectContaining({ ok: api.t("accounts.profileProbe"), body: api.t("accountChoice.unconfirmed") }),
      );
      expect(refreshExecutorModels).not.toHaveBeenCalled();
      switchAccount.mockRejectedValueOnce(new HostRequestError(409, "account_changed", "changed"));
      expect(await select()).toBe(false);
      expect(toast).toHaveBeenLastCalledWith(api.t("accounts.profileAction.changed"), { kind: "err" });
      switchAccount.mockResolvedValueOnce({
        ok: false,
        readback: "mismatch",
        actual: { ...primary, workspaceAccountId: "W2" },
      });
      expect(await select()).toBe(false);
      expect(confirm).toHaveBeenLastCalledWith(
        expect.objectContaining({ ok: api.t("accounts.profileProbe"), body: expect.stringContaining("W1 · W2") }),
      );
      expect(refreshExecutorModels.mock.calls).toEqual([[executor.id]]);
      expect(toast).toHaveBeenLastCalledWith(expect.stringContaining(api.t("accountChoice.sharedLogin")), {
        kind: "info",
      });
      expect(switchAccount).toHaveBeenCalledTimes(4);
    } finally {
      base.dispose();
    }
  });

  it.each(["unknown", "lost", "409", "mismatch", "grant", "client", "binding", "missing", "late", "failed"])(
    "checks only the original shared login after an unconfirmed switch (%s)",
    async (scenario) => {
      const base = createFixtureClient({ script: false, latencyMs: 0 });
      const snapshot = await base.snapshot();
      base.dispose();
      const executor = snapshot.executors.find((item) => item.id === "codex")!;
      const first = { ...executor.auth!.accounts[0]!, stableIdentity: true, isActive: true };
      const target = { ...first, id: "target", workspaceAccountId: "expected", isActive: false };
      const auth = {
        ...executor.auth!,
        state: "authenticated" as const,
        activeAccountId: first.id,
        accounts: [first, target],
        canSwitchAccount: true,
      };
      const observed = { ...target, isActive: true, workspaceAccountId: "other" };
      const info = { ...executor, auth: { ...auth, activeAccountId: target.id, accounts: [observed] } };
      const switchAccount = vi.fn().mockResolvedValue({ ok: false, readback: "unknown" });
      if (scenario === "lost") switchAccount.mockRejectedValueOnce(new CommandOutcomeUnknownError("switch", null));
      if (scenario === "409") switchAccount.mockRejectedValueOnce(new HostRequestError(409, "outcome_unknown", ""));
      if (scenario === "mismatch")
        switchAccount.mockResolvedValueOnce({ ok: true, readback: "observed", executor: info });
      const client = { agentAuth: { switchAccount } };
      const source = {
        key: "peer",
        reference: "original",
        host: snapshot.host,
        enabled: true,
        local: false,
        connection: "live",
        capabilities: ["read", "operate", "admin"],
      };
      let owner = client;
      const binding = {
        id: "default",
        executor: executor.id,
        scope: { kind: "executor_default" },
        target: { kind: "native_default" },
        updatedAt: 7,
      };
      const refreshExecutor = vi.fn(async () => {
        if (scenario === "late") source.reference = "replacement";
        if (scenario === "failed") throw new Error("offline");
        return info;
      });
      const refreshExecutorModels = vi.fn();
      const confirm = vi
        .fn()
        .mockResolvedValueOnce(true)
        .mockImplementationOnce(() => {
          expect(refreshExecutor).not.toHaveBeenCalled();
          if (scenario === "grant") source.reference = "replacement";
          if (scenario === "client") owner = { agentAuth: { switchAccount } };
          if (scenario === "binding") binding.updatedAt++;
          return true;
        });
      const toast = vi.fn();
      const api = {
        t: createTestT(),
        overlays: { confirm, toast },
        host: {
          getState: () => ({ hostSources: [source] }),
          refreshExecutorModels,
          directory: {
            clientForHost: (key: string) => (key === source.key ? owner : undefined),
            hostState: () => ({ connection: "live", executorBindings: [binding] }),
            refreshExecutor: scenario === "missing" ? undefined : refreshExecutor,
          },
        },
      } as unknown as ShellApi;
      const scoped = { ...executor, id: "peer~codex", accountLifecycle: { targetedLogin: true }, auth };
      expect(await switchSharedLogin(api, source.key, scoped, executor.id, target)).toBe(false);
      expect(confirm).toHaveBeenCalledTimes(2);
      expect(confirm).toHaveBeenLastCalledWith(
        expect.objectContaining({
          ok: api.t("accounts.profileProbe"),
          body: scenario === "mismatch" ? expect.stringContaining("other") : api.t("accountChoice.unconfirmed"),
        }),
      );
      expect(switchAccount).toHaveBeenCalledOnce();
      expect(refreshExecutorModels).not.toHaveBeenCalled();
      const skipped = ["grant", "client", "binding", "missing"].includes(scenario);
      expect(refreshExecutor.mock.calls).toEqual(skipped ? [] : [["peer", "codex"]]);
      if (skipped || scenario === "late" || scenario === "failed") {
        expect(toast).toHaveBeenLastCalledWith(expect.not.stringContaining("other"), { kind: "err" });
      } else {
        expect(toast).toHaveBeenLastCalledWith(expect.stringContaining("other"), { kind: "info" });
      }
    },
  );

  it("resolves workspace > project > executor default bindings cleanly across host-scoped IDs", async () => {
    const t = createTestT();
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const snap = await client.snapshot();
    const baseWs = snap.workspaces[0];
    const baseExec = snap.executors.find((e) => e.id === "codex");
    const baseAgent = snap.agents.find((a) => !a.parentId && !a.forkOf);
    expect(baseWs && baseExec && baseAgent).toBeTruthy();
    if (!baseWs || !baseExec || !baseAgent) return;

    const scopedWs = { ...baseWs, id: "remote~ws-1", projectId: "remote~p-1" };
    const scopedExec = { ...baseExec, id: "remote~codex" };
    const scopedAgent: Agent = {
      ...baseAgent,
      id: "remote~a-1",
      workspaceId: "remote~ws-1",
      executor: "remote~codex",
      authBindingOverride: null,
    };

    const profiles: AgentProfile[] = [
      {
        id: "prof-work",
        executor: "codex",
        name: "Work Profile",
        mode: "managed",
        directory: "/tmp/work",
        clonedFromDefault: true,
        envOverrides: {},
        lastAccountSummary: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const credentials: HostCredential[] = [
      {
        id: "cred-magpie",
        provider: "magpie",
        kind: "custom_gateway",
        label: "Magpie Gateway",
        hint: "mp-***",
        baseUrl: "http://127.0.0.1:4141/v1",
        region: null,
        headerNames: [],
        verifyStatus: "ok",
        lastVerifiedAt: 1,
        usedBy: [],
        createdAt: 1,
        updatedAt: 1,
      },
    ];
    const bindings: ExecutorBinding[] = [
      {
        id: "b-exec",
        executor: "codex",
        scope: { kind: "executor_default" },
        target: { kind: "isolated_profile", profileId: "prof-work" },
        envOverrides: {},
        customBinary: null,
        updatedAt: 1,
      },
      {
        id: "b-ws",
        executor: "codex",
        scope: { kind: "workspace", workspaceId: "ws-1" },
        target: { kind: "host_credential", credentialId: "cred-magpie" },
        envOverrides: {},
        customBinary: null,
        updatedAt: 1,
      },
    ];

    const resolved = resolveAgentAuth({
      agent: scopedAgent,
      workspace: scopedWs,
      exec: scopedExec,
      profiles,
      credentials,
      bindings,
      hostKey: "remote",
      canRun: true,
      t,
    });

    expect(resolved.loginProfileId).toBeNull();
    const inherited = resolveAgentAuth({
      agent: scopedAgent,
      workspace: scopedWs,
      exec: scopedExec,
      profiles,
      credentials,
      bindings: bindings.slice(0, 1),
      hostKey: "remote",
      canRun: true,
      t,
    });
    expect(inherited.loginProfileId).toBe("prof-work");
    expect(resolved.hasExplicitOverride).toBe(false);
    expect(resolved.canSwitch).toBe(true);
    expect(resolved.defaultDetail).toBe("Magpie Gateway");
    expect(resolved.defaultScope).toBe("按工作区覆盖");
    expect(resolved.activeLabel).toBe("Magpie Gateway");
    expect(resolved.billingNotice).toBe(t("accountChoice.gateway"));

    const explicit = resolveAgentAuth({
      agent: { ...scopedAgent, authBindingOverride: { kind: "isolated_profile", profileId: "prof-work" } },
      workspace: scopedWs,
      exec: scopedExec,
      profiles,
      credentials,
      bindings,
      hostKey: "remote",
      canRun: true,
      t,
    });
    expect(explicit.loginProfileId).toBe("prof-work");
    expect(explicit.hasExplicitOverride).toBe(true);
    expect(explicit.isolatedProfileName).toBe("Work Profile");
    expect(explicit.menuSummary).toBe("Work Profile");
    expect(explicit.billingNotice).toBeNull();

    const execWithPool = {
      ...scopedExec,
      auth: {
        ...scopedExec.auth!,
        canSwitchAccount: true,
        accounts: [
          {
            id: "acct-rl",
            provider: "openai",
            source: "native_store" as const,
            authKind: "subscription_oauth" as const,
            status: "rate_limited" as const,
            email: "limited@example.com",
            displayName: "limited@example.com",
            orgOrWorkspace: null,
            plan: "Plus",
            endpoint: null,
            expiresAt: null,
            rateLimits: null,
            isActive: true,
          },
          {
            id: "acct-ok",
            provider: "openai",
            source: "native_store" as const,
            authKind: "subscription_oauth" as const,
            status: "available" as const,
            email: "healthy@example.com",
            displayName: "healthy@example.com",
            orgOrWorkspace: null,
            plan: "Pro",
            endpoint: null,
            expiresAt: null,
            rateLimits: null,
            isActive: false,
          },
        ],
      },
    };
    const recoveryAuth = (defaults: ExecutorBinding[]) =>
      resolveAgentAuth({
        agent: scopedAgent,
        workspace: scopedWs,
        exec: execWithPool,
        profiles,
        credentials,
        bindings: defaults,
        hostKey: "remote",
        canRun: true,
        t,
      });
    const fakeApi = {
      t,
      host: { client, getState: () => snap },
      overlays: { toast: vi.fn() },
    } as unknown as Parameters<typeof buildAgentAuthMenuItems>[0];
    // The executor default determines the directory that supplied this roster, even on an older Host.
    const isolated = buildAgentAuthMenuItems(fakeApi, scopedAgent, recoveryAuth(bindings), { forRecovery: true });
    expect(isolated.some((item) => "label" in item && /^(healthy|limited)@example\.com$/.test(item.label))).toBe(false);
    // Removing only the executor default restores shared switching while the workspace keeps its gateway.
    const recItems = buildAgentAuthMenuItems(fakeApi, scopedAgent, recoveryAuth(bindings.slice(1)), {
      forRecovery: true,
    });
    const current = recItems.find((entry) => entry.checked);
    expect(current?.sub).toContain(resolved.defaultScope);
    expect(current?.sub).toContain(t("accountChoice.gateway"));
    expect(current?.sub).toContain(t("accountChoice.hidden"));
    expect(current?.sub).toContain(t("accountChoice.endsOnLimit"));
    const nativeMenuEntries = recItems.flatMap((item) =>
      "label" in item && (item.label === "healthy@example.com" || item.label === "limited@example.com") ? [item] : [],
    );
    expect(nativeMenuEntries.map((i) => i.label)).toEqual(["healthy@example.com", "limited@example.com"]);
    expect(nativeMenuEntries[0]?.sub).toContain("切换共享登录");
    expect(nativeMenuEntries[0]?.sub).not.toContain("推荐");
    expect(nativeMenuEntries.every((item) => item.checked === undefined)).toBe(true);
    expect(recItems.filter((item) => item.checked)).toHaveLength(1);
    expect(nativeMenuEntries[1]?.sub).toContain("已限流");

    client.dispose();
  });
});

describe("Conversation billing and account assignments", () => {
  async function setup() {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const snapshot = await client.snapshot();
    client.dispose();
    const workspace = snapshot.workspaces[0]!;
    const profile = snapshot.agentProfiles![0]!;
    const credential: HostCredential = {
      ...snapshot.vaultCredentials![1]!,
      id: "studio-key",
      label: "Studio K",
      provider: "openai",
      organizationId: "acme",
      configRevision: "key-1",
      billingEvidence: { kind: "metered", subject: "key-owner", revision: "key-1" },
    };
    const pool: AccountPool = {
      id: "studio",
      name: "Studio",
      executor: profile.executor,
      configRevision: "pool-1",
      strategy: "priority",
      members: [
        {
          id: "first",
          enabled: true,
          priority: 0,
          label: "Team C",
          target: { kind: "isolated_profile", profileId: profile.id },
        },
        {
          id: "paid",
          enabled: true,
          priority: 1,
          label: credential.label,
          target: { kind: "host_credential", credentialId: credential.id },
        },
      ],
      policy: {
        scope: { kind: "workspace", workspaceId: workspace.id },
        allowUnknownQuota: false,
        paidFallbacks: [{ credentialId: credential.id, revision: "key-1" }],
        contextTransfer: [],
      },
      autoSwitchOnRateLimit: true,
      autoSwitchOnAuthFailure: true,
      maxSwitchesPerTurn: 1,
      createdAt: 1,
      updatedAt: 1,
    };
    const lease = {
      poolId: pool.id,
      memberId: "paid",
      targetKey: "cred:studio-key",
      revision: "key-1",
      pinnedAt: 1,
    };
    const agent: Agent = {
      ...snapshot.agents[0]!,
      workspaceId: workspace.id,
      executor: profile.executor,
      state: "idle",
      authBindingOverride: null,
      poolLease: lease,
      accountHistory: {
        subject: "key-owner",
        organization: createHash("sha256")
          .update(JSON.stringify(["openai", "acme"]))
          .digest("hex")
          .slice(0, 24),
        executor: profile.executor,
        lease,
        reference: credential.id,
        revision: "key-1",
      },
    };
    const binding: ExecutorBinding = {
      id: "workspace-rule",
      scope: pool.policy!.scope,
      executor: profile.executor,
      target: { kind: "account_pool", poolId: pool.id },
      envOverrides: {},
      customBinary: null,
      updatedAt: 1,
    };
    const command = vi.fn().mockResolvedValue({ status: "accepted", error: null });
    const confirm = vi.fn<ShellApi["overlays"]["confirm"]>().mockResolvedValue(false);
    const executors = snapshot.executors.map((executor) => ({
      ...executor,
      accountLifecycle: { reviewedBindings: true },
    }));
    const api = {
      t: createTestT(),
      host: {
        client: { command },
        command,
        getState: () => ({
          ...snapshot,
          executors,
          agents: [agent],
          accountPools: [pool],
          executorBindings: [binding],
          vaultCredentials: [credential],
        }),
      },
      overlays: { confirm, toast: vi.fn() },
    } as unknown as ShellApi;
    const resolve = () => resolveAgentAuthFromApi(api, agent);
    const menu = () => buildAgentAuthMenuItems(api, agent, resolve());
    return { api, agent, binding, command, confirm, credential, executors, lease, menu, pool, profile, resolve };
  }

  const gatewayAttempt: TurnAccountAttempt = {
    route: "gateway",
    source: "workspace",
    reference: "removed-route",
    revision: "previous",
    subject: "opaque-route",
    poolId: null,
    memberId: null,
    billing: "unknown",
    outcome: "completed",
    at: 1,
  };

  it("keeps gateway history read-only in the topbar and Inspector with no remaining target", async () => {
    const { api, agent, command } = await setup();
    const t = api.t;
    agent.state = "done";
    agent.poolLease = null;
    agent.accountHistory = undefined;
    const turn = { id: "last", agentId: agent.id, status: "completed", accountAttempts: [gatewayAttempt] };
    const view = { turns: [turn], hasNewer: false };
    const state = {
      ...api.host.getState(),
      conversations: { [agent.id]: view },
      executorBindings: [],
      accountPools: [],
      agentProfiles: [],
      vaultCredentials: [],
    };
    const shell = {
      ...api,
      platform: webPlatform(),
      host: { ...api.host, getState: () => state },
      ui: { getState: () => ({ prefs: { sidebarOrder: { agents: {} } } }) },
    } as unknown as ShellApi;
    const auth = resolveAgentAuthFromApi(shell, agent);
    expect(auth.canSwitch).toBe(false);
    for (const surface of ["topbar", "inspector"] as const) {
      const items = agentMenuItems(shell, agent, { surface });
      expect(items.some((item) => item.label === t("newAgent.authOverride"))).toBe(false);
      const entry = items.find((item) => item.label === t("accountChoice.history"));
      expect(entry?.run).toBeUndefined();
      const rows = typeof entry?.submenu === "function" ? entry.submenu() : entry?.submenu;
      expect(rows).toHaveLength(1);
      expect(rows?.[0]).toMatchObject({
        label: [t("accountChoice.gateway"), t("accountChoice.complete")].join(" · "),
        sub: expect.stringContaining(t("accountChoice.hidden")),
        disabled: true,
      });
      expect(rows?.[0]?.sub).toContain(t("accounts.scopeWorkspace"));
      expect(rows?.[0]?.run).toBeUndefined();
      expect(JSON.stringify(rows)).not.toMatch(/opaque-route|removed-route/);
    }

    // An older window or a fresh turn without a dispatch must not inherit the previous route.
    view.hasNewer = true;
    expect(accountHistoryMenuItem(shell, agent, auth)).toBeNull();
    expect(accountHistoryMenuItem(shell, agent, auth, turn.id)?.sub).toContain(t("accountChoice.gateway"));
    view.hasNewer = false;
    view.turns.push({ ...turn, id: "next", accountAttempts: [] });
    expect(accountHistoryMenuItem(shell, agent, auth)).toBeNull();
    expect(accountHistoryMenuItem(shell, agent, auth, "missing")).toBeNull();
    expect(command).not.toHaveBeenCalled();
  });

  it("keeps only the recorded gateway boundary when account management access is withdrawn", async () => {
    const { api, agent, credential } = await setup();
    credential.kind = "custom_gateway";
    const attempt = { ...gatewayAttempt, reference: credential.id, revision: credential.configRevision! };
    const state = api.host.getState();
    const source = { key: "local", local: true, capabilities: ["read", "operate", "admin"] };
    Object.assign(api.host, {
      getState: () => ({
        ...state,
        conversations: { [agent.id]: { turns: [{ agentId: agent.id, accountAttempts: [attempt] }] } },
      }),
      directory: { sourceForWorkspace: () => source },
    });
    const entry = () => agentAccountMenuItem(api, agent, resolveAgentAuthFromApi(api, agent));
    expect(entry()?.label).toBe(api.t("newAgent.authOverride"));
    source.capabilities = ["read", "operate"];
    const history = entry();
    expect(history?.label).toBe(api.t("accountChoice.history"));
    expect(history?.sub).toContain(api.t("accountChoice.gateway"));
    expect(JSON.stringify(history)).not.toContain(credential.label);
  });

  it("only names a gateway route at its recorded revision and distinguishes an unsubmitted launch", async () => {
    const { api, credential, profile, resolve } = await setup();
    const t = api.t;
    credential.kind = "custom_gateway";
    credential.id = profile.id;
    credential.configRevision = profile.configRevision;
    const attempt = { ...gatewayAttempt, reference: credential.id, revision: credential.configRevision! };
    const [same, changed, opening] = accountAttemptItems(
      [attempt, { ...attempt, revision: "previous" }, { ...attempt, submitted: false, outcome: "interrupted" }],
      resolve(),
      t,
      "zh-CN",
    );
    expect(same?.label).toContain(t("accountChoice.gateway"));
    expect(same?.label).toContain(t("newAgent.authOverrideCred", { name: credential.label }));
    expect(same?.sub).toContain(t("accountChoice.hidden"));
    expect(JSON.stringify(same)).not.toContain(profile.name);
    expect(changed?.label).toContain(t("accountChoice.gateway"));
    expect(JSON.stringify(changed)).not.toContain(credential.label);
    expect(opening?.label).toContain(t("accountChoice.messageNotSent"));
    expect(JSON.stringify(opening)).not.toContain(t("accountChoice.gateway"));
  });

  it("never changes the selection through a Host without reviewed bindings", async () => {
    const { agent, api, command, executors, menu, profile } = await setup();
    for (const exec of executors) exec.accountLifecycle.reviewedBindings = false;
    expect(menu().some((entry) => entry.label === api.t("accountChoice.upgrade"))).toBe(true);
    const poolChoice = menu().find((entry) => entry.label === "Team C");
    expect(poolChoice?.disabled).toBe(true);
    await poolChoice?.run?.();
    expect(
      await applyAgentAuthOverride(api, agent, { kind: "isolated_profile", profileId: profile.id }, profile.name),
    ).toBe(false);
    expect(command).not.toHaveBeenCalled();
  });

  it("keeps direct, metered and pool switches independent from sending and respects cancelled consent", async () => {
    const { agent, api, command, confirm, credential, profile, resolve } = await setup();
    const switched = vi.fn();
    const member = () =>
      buildAgentAuthMenuItems(api, agent, resolve(), { forRecovery: true, onSwitched: switched }).find(
        (entry) => entry.label === "Team C",
      )!;
    expect(member().disabled).toBe(false);
    await member().run?.();
    expect(command).not.toHaveBeenCalled();
    expect(switched).not.toHaveBeenCalled();
    confirm.mockResolvedValue(true);
    command.mockResolvedValueOnce({ status: "accepted", commandId: "reviewed-pool", error: null });
    await member().run?.();
    expect(switched).toHaveBeenCalledWith("reviewed-pool");
    expect(command.mock.calls.map(([type]) => type)).toEqual(["agent.switchAccount"]);
    agent.poolLease = null;
    agent.accountHistory = undefined;
    for (const target of [
      { kind: "isolated_profile" as const, profileId: profile.id },
      { kind: "host_credential" as const, credentialId: credential.id },
    ]) {
      expect(await applyAgentAuthOverride(api, agent, target, "Choice", { onSwitched: switched })).toBe(true);
    }
    expect(switched).toHaveBeenCalledTimes(3);
    expect(switched).toHaveBeenLastCalledWith(undefined);
    expect(command.mock.calls.map(([type]) => type)).toEqual([
      "agent.switchAccount",
      "agent.configure",
      "agent.configure",
    ]);
  });

  it("requires independent profile proof only on capable executors and keeps account recovery actionable", async () => {
    const { agent, api, binding, command, executors, profile, resolve } = await setup();
    const exec = executors.find((item) => item.id === agent.executor)!;
    exec.accountRoutingVersion = 1;
    agent.poolLease = null;
    agent.accountHistory = undefined;
    const fixed = { kind: "isolated_profile" as const, profileId: profile.id };
    binding.target = fixed;
    const label = api.t("newAgent.authOverrideProfile", { name: profile.name });
    const onOpenAccounts = vi.fn();
    const menu = () => buildAgentAuthMenuItems(api, agent, resolve(), { forRecovery: true, onOpenAccounts });
    const account = profile.lastAccountSummary!;
    const revision = profile.configRevision!;
    profile.lastAccountSummary = null;
    expect(menu().find((item) => item.label === label)?.disabled).toBe(false);
    expect(menu().filter((item) => item.checked)).toHaveLength(1);

    Object.assign(exec.accountLifecycle, { pooledReadiness: true });
    for (const change of [
      { lastAccountSummary: null, configRevision: revision },
      { lastAccountSummary: { ...account, stableIdentity: false }, configRevision: revision },
      { lastAccountSummary: account, configRevision: undefined },
    ]) {
      Object.assign(profile, change);
      for (const override of [null, fixed]) {
        agent.authBindingOverride = override;
        expect(resolve()).toMatchObject({ reviewRequired: true, invalidDefault: true });
        const rows = menu();
        expect(rows.some((row) => row.checked)).toBe(false);
        const row = rows.find((item) => item.label === label)!;
        expect(row.disabled).toBe(true);
        expect(row.sub).toContain(api.t("accounts.profileUnconfirmed"));
        expect(row.sub).not.toContain(api.t("accounts.statusRecommended"));
        const manage = rows.find((item) => item.sheetAutoFocus)!;
        expect(manage.label).toBe(api.t("hostAccess.cap.manage_auth"));
        expect(manage.disabled).toBeFalsy();
        manage.run?.();
        expect(await applyAgentAuthOverride(api, agent, override, label)).toBe(false);
      }
    }
    expect(onOpenAccounts).toHaveBeenCalledTimes(6);
    expect(command).not.toHaveBeenCalled();
    profile.configRevision = revision;
    profile.lastAccountSummary = { ...account, rateLimits: null };
    expect(resolve().reviewRequired).toBe(false);
    expect(
      menu()
        .filter((item) => item.checked)
        .map((item) => item.label),
    ).toEqual([label]);
    expect(menu().find((item) => item.label === label)?.disabled).toBe(false);
  });

  it("distinguishes repeated organization names and recommends only one alternate sharing the pin ID", async () => {
    const { agent, api, executors, profile, resolve } = await setup();
    const exec = executors.find((item) => item.id === agent.executor)!;
    const account = {
      ...profile.lastAccountSummary!,
      displayName: "Team",
      orgOrWorkspace: "Studio",
      source: "native_store" as const,
      organizationId: "east",
      workspaceAccountId: "one",
      status: "available" as const,
    };
    const west = { ...account, organizationId: "west" };
    const second = { ...account, workspaceAccountId: "two" };
    exec.auth = {
      ...exec.auth!,
      state: "authenticated",
      canPinAccount: true,
      activeAccountId: null,
      accounts: [account, west, second],
    };
    agent.poolLease = null;
    agent.accountHistory = undefined;
    agent.authBindingOverride = {
      kind: "native_account",
      accountId: account.id,
      provider: account.provider,
      organizationId: account.organizationId,
      workspaceAccountId: account.workspaceAccountId,
    };
    const auth = resolve();
    const rows = buildAgentAuthMenuItems(api, agent, auth, { forRecovery: true });
    const pins = rows.filter((item) => item.label?.startsWith("Team · Studio"));
    expect(pins.map((item) => item.label)).toEqual([
      "Team · Studio · east · one",
      "Team · Studio · west",
      "Team · Studio · east · two",
    ]);
    expect(auth.activeLabel).toBe(pins[0]?.label);
    expect(rows.filter((item) => item.checked)).toEqual([pins[0]]);
    expect(pins.filter((item) => item.sub?.includes(api.t("accounts.statusRecommended")))).toEqual([pins[1]]);
    exec.auth.accounts = [account];
    expect(resolve().activeLabel).toBe("Team · Studio");
  });

  it("keeps an independent native pin ready on subsequent turns only for the verified subject", async () => {
    const { agent, api, executors, profile } = await setup();
    const exec = executors.find((entry) => entry.id === agent.executor)!;
    Object.assign(exec.accountLifecycle, { pooledReadiness: true });
    exec.accountRoutingVersion = 1;
    exec.readiness.status = "needs-login";
    const account = {
      ...profile.lastAccountSummary!,
      id: "pinned",
      provider: "example",
      source: "native_store" as const,
      organizationId: "team",
      workspaceAccountId: "studio",
      status: "available" as const,
      isActive: false,
      stableIdentity: true,
      expiresAt: null,
      rateLimits: null,
    };
    exec.auth = {
      ...exec.auth!,
      state: "authenticated",
      canPinAccount: true,
      accounts: [account],
      activeAccountId: null,
    };
    agent.poolLease = null;
    agent.authBindingOverride = {
      kind: "native_account",
      provider: account.provider,
      accountId: account.id,
      organizationId: account.organizationId,
      workspaceAccountId: account.workspaceAccountId,
    };
    const subject = nativeAccountSubject(agent.executor, account, true)!;
    agent.accountHistory = { ...agent.accountHistory!, subject, lease: null, reference: null, revision: null };
    const check = () => resolveAgentAuthFromApi(api, agent);
    expect(check()).toMatchObject({ independentCredential: true, reviewRequired: false });
    agent.accountHistory.subject = "other";
    expect(check()).toMatchObject({ independentCredential: false, reviewRequired: true });
    agent.accountHistory.subject = subject;
    exec.auth.accounts = [{ ...account, stableIdentity: false }];
    expect(check().independentCredential).toBe(false);
    exec.auth.accounts = [{ ...account, status: "rate_limited" }];
    expect(check().independentCredential).toBe(false);
    exec.auth.accounts = [account, account];
    expect(check().independentCredential).toBe(false);
    exec.auth.accounts = [account];
    exec.auth.canPinAccount = false;
    expect(check().independentCredential).toBe(false);
  });

  it("checks the shared Host subject before sending, including same-name replacement, organization and workspace drift", async () => {
    const { agent, api, binding, command, confirm, executors, profile } = await setup();
    const exec = executors.find((entry) => entry.id === agent.executor)!;
    const original = {
      ...profile.lastAccountSummary!,
      source: "native_store" as const,
      id: "a",
      stableIdentity: true,
      isActive: true,
      workspaceAccountId: "workspace-a",
      organizationId: "org-a",
    };
    exec.auth = { ...exec.auth!, state: "authenticated", accounts: [original], activeAccountId: original.id };
    agent.poolLease = null;
    binding.target = { kind: "native_default" };
    const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
    const tuple = [original.provider, original.id, original.workspaceAccountId, original.organizationId];
    const subject = hash([agent.executor, "native_default", null, hash(tuple)]);
    agent.accountHistory = { ...agent.accountHistory!, subject, lease: null, reference: null, revision: null };
    expect(nativeAccountSubject(agent.executor, original, true)).toBe(
      hash([agent.executor, `native:${JSON.stringify(tuple)}`, null, null]),
    );
    const evaluate = (accounts: (typeof original)[]) => {
      exec.auth = { ...exec.auth!, accounts, activeAccountId: accounts[0]?.id ?? null };
      return resolveAgentAuthFromApi(api, agent);
    };
    expect(evaluate([original]).handoffRequired).toBe(false);
    expect(evaluate([]).handoffRequired).toBe(true);
    for (const changes of [
      { id: "b" },
      { organizationId: "org-b" },
      { workspaceAccountId: "workspace-b" },
      { stableIdentity: false },
    ]) {
      expect(evaluate([{ ...original, ...changes }]).handoffRequired).toBe(true);
    }
    expect(evaluate([original, original]).handoffRequired).toBe(true);
    const newAgent = vi.fn();
    Object.assign(api, { actions: { newAgent } });
    confirm.mockResolvedValue(true);
    expect(await applyAgentAuthOverride(api, agent, null, null)).toBe(false);
    expect(newAgent).toHaveBeenCalledWith(agent.workspaceId, { blank: true });
    expect(command).not.toHaveBeenCalled();
  });

  it("matches shared routes without promoting an unverified identity to handoff permission", async () => {
    const { agent, api, binding, confirm, executors, profile, resolve } = await setup();
    const exec = executors.find((row) => row.id === agent.executor)!;
    const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
    const shared = hash([exec.id, "native_default", null, null]);
    const login = { ...profile.lastAccountSummary!, source: "native_store" as const, isActive: true };
    agent.poolLease = null;
    binding.target = { kind: "native_default" };
    agent.accountHistory = {
      executor: exec.id,
      subject: shared,
      lease: null,
      reference: null,
      organization: null,
      revision: null,
    };
    exec.auth = { ...exec.auth!, state: "authenticated", accounts: [], activeAccountId: null };
    expect(resolve().reviewRequired).toBe(false);
    // Re-selecting the same default in the recovery menu is not a transfer.
    expect(await applyAgentAuthOverride(api, agent, null, null)).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    exec.auth.accounts = [{ ...login, stableIdentity: false }];
    expect(resolve().reviewRequired).toBe(false);
    expect(nativeAccountSubject(exec.id, exec.auth.accounts[0]!, true)).toBeNull();
    for (const state of ["partial", "unknown"] as const) {
      exec.auth.state = state;
      expect(resolve().reviewRequired).toBe(false);
    }
    exec.auth.activeAccountId = "other";
    expect(resolve().reviewRequired).toBe(true);
    exec.auth.activeAccountId = null;
    exec.auth.state = "authenticated";
    exec.auth.accounts.push({ ...login, stableIdentity: false });
    expect(resolve().reviewRequired).toBe(true);
    const legacy = { ...login };
    delete legacy.stableIdentity;
    exec.auth.accounts = [legacy];
    expect(resolve().reviewRequired).toBe(true);
    const identity = hash([login.provider, login.id, login.workspaceAccountId, login.organizationId]);
    agent.accountHistory.subject = hash([exec.id, "native_default", null, identity]);
    expect(resolve().reviewRequired).toBe(false);
    exec.auth.accounts = [{ ...legacy, id: "another" }];
    expect(resolve().reviewRequired).toBe(true);
  });

  it("shows a short notice only for an actual limit on the chosen model or a possible charge", async () => {
    const { api, pool, profile, credential } = await setup();
    const account = profile.lastAccountSummary!;
    account.stableIdentity = true;
    account.rateLimits = {
      windows: [
        { id: "pro", label: "Pro", usedPercent: 100, modelIds: ["pro"], resetsAt: null },
        { id: "base", label: "Base", usedPercent: 99.7, modelIds: ["base"], resetsAt: null },
      ],
      ordinaryUsageAllowed: true,
      spendControlReached: false,
      updatedAt: Date.now(),
    };
    const context = {
      profiles: [profile],
      credentials: [credential],
      workspace: api.host.getState().workspaces[0]!,
      native: null,
    };
    const preview = (target: ExecutorBinding["target"], model = "base") =>
      accountRulePreview(api.t, "zh-CN", null, target, [pool], { ...context, model });
    const fixed = { kind: "isolated_profile" as const, profileId: profile.id };
    expect(preview(fixed).notice).toBeNull();
    expect(preview(fixed, "pro")).toMatchObject({ available: false, notice: api.t("accountChoice.exhausted") });
    expect(draftProfileOption(api.t, "zh-CN", profile, "pro").available).toBe(false);
    expect(draftProfileOption(api.t, "zh-CN", profile, "base").available).toBe(true);
    expect(preview(fixed).available).toBe(true);
    expect(preview(fixed, "unobserved").available).toBe(true);
    account.stableIdentity = false;
    expect(preview(fixed, "pro").available).toBe(true);
    account.stableIdentity = true;
    expect(preview({ kind: "host_credential", credentialId: credential.id }).notice).toBe(api.t("accountChoice.cost"));
    expect(preview({ kind: "account_pool", poolId: pool.id }, "pro").notice).toBe(api.t("accountChoice.cost"));
    account.status = "rate_limited";
    expect(preview(fixed).notice).toBe(api.t("accounts.statusRateLimited"));
  });

  it("keeps billing and verification risks visible without flagging an unknown quota", async () => {
    const { api, profile } = await setup();
    const target = { kind: "isolated_profile" as const, profileId: profile.id };
    const preview = (lastAccountSummary: AgentProfile["lastAccountSummary"]) =>
      accountRulePreview(api.t, "zh-CN", null, target, [], {
        profiles: [{ ...profile, lastAccountSummary }],
        credentials: [],
        workspace: api.host.getState().workspaces[0]!,
        native: null,
        model: null,
      });
    const account = { ...profile.lastAccountSummary!, rateLimits: null };
    const unconfirmed = draftProfileOption(api.t, "zh-CN", { ...profile, loginUnconfirmed: true });
    expect(unconfirmed).toEqual({ summary: api.t("accounts.profileUnconfirmed"), available: false });
    expect(draftProfileOption(api.t, "zh-CN", { ...profile, lastAccountSummary: null })).toEqual({
      summary: api.t("accounts.vaultUnverified"),
      available: true,
    });
    expect(preview(null).notice).toBe(api.t("accounts.vaultUnverified"));
    expect(preview(account).notice).toBeNull();
    expect(preview({ ...account, authKind: "api_key" }).notice).toBe(api.t("accountChoice.cost"));
    expect(preview({ ...account, authKind: "custom_gateway" }).notice).toBe(api.t("accountChoice.gateway"));
    expect(preview({ ...account, authKind: "api_key", provider: "magpie" }).notice).toBe(
      api.t("accountChoice.gateway"),
    );
  });

  it("requires review of a changed inherited destination until consent or a return to the previous identity", async () => {
    const { agent, api, binding, command, confirm, credential, menu, profile, resolve } = await setup();
    agent.poolLease = null;
    binding.target = { kind: "isolated_profile", profileId: profile.id };
    expect(resolve()).toMatchObject({
      handoffRequired: true,
      reviewRequired: true,
      activeLabel: api.t("accountChoice.predicted", { name: profile.name }),
    });
    expect(menu().some((option) => option.checked)).toBe(false);
    expect(await applyAgentAuthOverride(api, agent, null, null)).toBe(false);
    expect(confirm).toHaveBeenCalledOnce();
    expect(command).not.toHaveBeenCalled();
    expect(resolve().handoffRequired).toBe(true);
    agent.accountTransfer = {
      from: "key-owner",
      to: "profile-owner",
      poolRevision: null,
      commandId: "switch",
      toRevision: profile.configRevision ?? null,
    };
    expect(resolve().handoffRequired).toBe(false);
    expect(resolve().activeLabel).toBe(api.t("accountChoice.pendingHandoff", { name: profile.name }));
    expect(resolve().sendDestination).toBe(profile.name);
    agent.accountTransfer.toRevision = "replaced";
    expect(resolve().handoffRequired).toBe(true);
    agent.accountTransfer = null;
    expect(resolve().handoffRequired).toBe(true);
    binding.target = { kind: "host_credential", credentialId: credential.id };
    expect(resolve().handoffRequired).toBe(false);
    credential.configRevision = "key-2";
    expect(resolve().handoffRequired).toBe(true);
    expect(resolve().billingNotice).toBeTruthy();
    binding.target = { kind: "native_default" };
    expect(resolve().handoffRequired).toBe(true);
  });

  it("checks only the selected rule when an inherited or explicit pool leases the same isolated account", async () => {
    const { agent, api, command, lease, menu, pool, profile, resolve } = await setup();
    const assigned = {
      ...lease,
      memberId: "first",
      targetKey: `profile:${profile.id}`,
      revision: profile.configRevision!,
    };
    agent.poolLease = assigned;
    agent.accountHistory = {
      ...agent.accountHistory!,
      subject: "team-c",
      reference: profile.id,
      revision: assigned.revision,
      lease: assigned,
    };
    const fixed = api.t("newAgent.authOverrideProfile", { name: profile.name });
    const explicit = api.t("newAgent.authOverridePool", { name: pool.name });
    const inherited = api.t("newAgent.authEffectiveDefault", { detail: resolve().defaultDetail });
    const selected = () => menu().filter((entry) => entry.checked);
    expect(resolve().assignedMemberId).toBe("first");
    expect(selected().map((entry) => entry.label)).toEqual([inherited]);
    expect(menu().find((entry) => entry.label === fixed)?.checked).toBe(false);
    agent.authBindingOverride = { kind: "account_pool", poolId: pool.id };
    expect(selected().map((entry) => entry.label)).toEqual([explicit]);
    expect(menu().find((entry) => entry.label === fixed)?.checked).toBe(false);
    agent.authBindingOverride = { kind: "isolated_profile", profileId: profile.id };
    agent.poolLease = null;
    expect(selected().map((entry) => entry.label)).toEqual([fixed]);
    expect(command).not.toHaveBeenCalled();
  });

  it("keeps authorized pool routing available while checking changes to the inherited pool", async () => {
    const { agent, pool, resolve } = await setup();
    agent.poolLease = null;
    expect(resolve().handoffRequired).toBe(false);
    agent.accountHistory!.lease = null;
    expect(resolve().handoffRequired).toBe(true);
    agent.accountHistory!.reference = null;
    agent.accountHistory!.revision = null;
    expect(resolve().handoffRequired).toBe(true);
    agent.accountHistory = undefined;
    expect(resolve().handoffRequired).toBe(false);
    expect(resolve().effectivePool?.id).toBe(pool.id);
  });

  it.each(["highest_headroom", "round_robin"] as const)(
    "shows the pool rather than a speculative member for a %s tie",
    async (strategy) => {
      const { api, agent, pool, profile, resolve, menu, command, confirm } = await setup();
      const other: AgentProfile = {
        ...profile,
        id: "other",
        name: "Team D",
        configRevision: "other-rev",
        lastAccountSummary: {
          ...profile.lastAccountSummary!,
          id: "other-account",
          rateLimits: null,
        },
      };
      profile.lastAccountSummary!.rateLimits = null;
      pool.policy!.allowUnknownQuota = true;
      pool.policy!.paidFallbacks = [];
      const state = api.host.getState();
      vi.spyOn(api.host, "getState").mockReturnValue({ ...state, agentProfiles: [profile, other] });
      pool.strategy = strategy;
      pool.members.push({
        id: "second",
        target: { kind: "isolated_profile", profileId: other.id },
        label: other.name,
        enabled: true,
        priority: 2,
      });
      agent.poolLease = null;
      const rule = { kind: "account_pool" as const, poolId: pool.id };
      expect(await applyAgentAuthOverride(api, agent, rule, pool.name)).toBe(false);
      expect(confirm).not.toHaveBeenCalled();
      expect(command).not.toHaveBeenCalled();
      agent.accountHistory = undefined;
      const display = resolve();
      expect(display.assignedMemberId).toBeNull();
      expect(display.reviewRequired).toBe(false);
      expect(display.activeLabel).toBe(api.t("conv.poolBadgeUnleased", { pool: pool.name }));
      expect(display.sendDestination).toBe(display.activeLabel);
      const option = menu().find((item) => item.checked);
      expect(option?.sub).toContain(api.t("accountPoolRecovery.initial", { count: 2 }));
      expect(option?.sub).not.toMatch(/Team C|Team D/);
      expect(option?.disabled).toBe(false);
      agent.poolLease = {
        poolId: pool.id,
        memberId: "second",
        targetKey: "profile:other",
        revision: "other-rev",
        pinnedAt: 10,
      };
      expect(resolve().assignedMemberId).toBe("second");
      expect(resolve().activeLabel).toContain("Team D");
    },
  );

  it("separates a paid assignment from a fresh pool preview and offers a return to subscription", async () => {
    const { agent, api, menu, pool, profile, resolve } = await setup();
    // A subscription excluded only by missing transfer consent cannot justify continuing automatic spending.
    expect(resolve().reviewRequired).toBe(true);
    expect(menu().some((entry) => entry.checked)).toBe(false);
    pool.policy!.contextTransfer = [
      { targetKey: "cred:studio-key", revision: "key-1" },
      { targetKey: `profile:${profile.id}`, revision: profile.configRevision! },
    ];
    const current = menu().filter((entry) => entry.checked);
    expect(current).toHaveLength(1);
    expect(current[0]?.sub).toContain("按工作区覆盖 · 当前分配 · Studio K");
    expect(current[0]?.run).toBeUndefined();
    expect(current[0]?.sub).toContain(api.t("accountChoice.cost"));
    expect(current[0]?.sub).toContain(api.t("accountChoice.switchBack"));
    expect(resolve().billingNotice).toBe(api.t("accountChoice.cost"));
    expect(menu().find((entry) => entry.label === "Team C")?.sub).toContain(api.t("accountChoice.switchBack"));
    agent.authBindingOverride = { kind: "account_pool", poolId: pool.id };
    const choices = menu();
    expect(choices.find((entry) => entry.checked)?.sub).toContain("当前分配 · Studio K");
    const inherited = choices.find((entry) => entry.sub?.startsWith("按工作区覆盖"));
    expect(inherited?.sub).toContain("预计分配给 Team C");
    expect(inherited?.sub).toContain("剩余 39%");
    expect(inherited?.sub).not.toContain("Studio K");
    agent.state = "running";
    const running = menu();
    expect(running.some((entry) => entry.label === api.t("accountChoice.waitForTurn"))).toBe(true);
    expect(running.filter((entry) => entry.checked !== undefined).every((entry) => entry.disabled)).toBe(true);
  });

  it("keeps the current turn's charge visible when subscription recovery blocks the next automatic assignment", async () => {
    const { agent, api, pool, profile, resolve } = await setup();
    pool.autoSwitchOnRateLimit = false;
    pool.autoSwitchOnAuthFailure = false;
    const limits = profile.lastAccountSummary!.rateLimits!;
    limits.ordinaryUsageAllowed = false;
    agent.state = "running";
    const cost = api.t("accountChoice.cost");
    const { container, rerender } = render(<AccountLabel auth={resolve()} pending={false} />);
    const notice = () => container.querySelector(".conv-account-risk")?.textContent;
    expect(notice()).toBe(cost);
    limits.ordinaryUsageAllowed = true;
    for (const state of ["running", "waiting"] as const) {
      agent.state = state;
      const current = resolve();
      expect(current.reviewRequired).toBe(true);
      expect(current.billingNotice).toBe(cost);
      rerender(<AccountLabel auth={current} pending={false} />);
      expect(notice()).toBe(cost);
    }
    const history = agent.accountHistory!;
    agent.accountHistory = { ...history, revision: "another-revision" };
    expect(resolve().billingNotice).toBeNull();
    agent.accountHistory = history;
    agent.state = "idle";
    rerender(<AccountLabel auth={resolve()} pending={false} />);
    expect(notice()).toBeUndefined();
  });

  it("keeps a pool without eligible members out of inherited and explicit choices", async () => {
    const { api, menu, pool, resolve } = await setup();
    for (const member of pool.members) member.enabled = false;
    expect(resolve().reviewRequired).toBe(true);
    const choices = menu().filter((entry) => entry.label?.includes(pool.name) && entry.label.includes("账号池"));
    expect(choices).toHaveLength(2);
    for (const option of choices) {
      expect(option.disabled).toBe(true);
      expect(option.checked).toBe(false);
      expect(option.sub).toContain(api.t("accounts.poolStatusDisabled"));
    }
  });

  it("shows the earliest known cooldown in the pool and each member's own time without assuming recovery", async () => {
    const { agent, pool, menu } = await setup();
    agent.poolLease = null;
    const now = Date.now();
    const soon = now + 3600000;
    const later = now + 7200000;
    const locale = document.documentElement.lang || "en";
    const cooling = (memberId: string, cooldownUntil: number) => ({
      poolId: pool.id,
      memberId,
      status: "cooling_down" as const,
      cooldownUntil,
      lastErrorCode: null,
      lastErrorMessage: null,
      lastRateLimitedAt: now,
      consecutiveFailures: 1,
      lastUsedAt: now,
      updatedAt: now,
    });
    pool.health = { first: cooling("first", later), paid: cooling("paid", soon) };
    const choices = menu();
    const rule = choices.find((entry) => entry.label?.startsWith("默认"));
    expect(rule?.disabled).toBe(true);
    expect(rule?.sub).toContain(quotaResetTime(locale, soon));
    expect(rule?.sub).not.toContain(quotaResetTime(locale, later));
    expect(choices.find((entry) => entry.label === "Team C")?.sub).toContain(quotaResetTime(locale, later));
    pool.health.paid!.cooldownUntil = now - 1;
    const updated = menu().find((entry) => entry.label?.startsWith("默认"));
    expect(updated?.disabled).toBe(true);
    expect(updated?.sub).toContain(quotaResetTime(locale, later));
  });

  it.each(["member", "revision", "grant", "pool"] as const)(
    "does not reuse a changed %s to show an assignment or choose a login",
    async (change) => {
      const { agent, credential, menu, pool, profile, resolve } = await setup();
      if (change === "member") pool.members[1]!.target = { kind: "isolated_profile", profileId: profile.id };
      if (change === "revision") credential.configRevision = "replacement";
      if (change === "grant") pool.policy!.paidFallbacks = [];
      if (change === "pool") agent.accountTransfer = { from: "old", to: "new", poolRevision: "previous" };
      expect(resolve().reviewRequired).toBe(true);
      expect(resolve().billingNotice).toBeNull();
      expect(resolve().loginProfileId).toBeNull();
      expect(menu().some((entry) => entry.checked || entry.r === "当前分配")).toBe(false);
    },
  );

  it.each(["direct", "default", "pool"] as const)(
    "warns about %s charges before one-time consent and cancels without a command",
    async (mode) => {
      const { agent, api, binding, command, confirm, credential, lease, menu, profile } = await setup();
      const source = {
        ...lease,
        memberId: "first",
        targetKey: `profile:${profile.id}`,
        revision: profile.configRevision!,
      };
      agent.poolLease = source;
      agent.accountHistory = {
        ...agent.accountHistory!,
        subject: "team-c",
        reference: profile.id,
        revision: source.revision,
        lease: source,
      };
      const target = { kind: "host_credential" as const, credentialId: credential.id, expectedRevision: "key-1" };
      if (mode === "pool") {
        profile.lastAccountSummary!.status = "rate_limited";
        const item = menu().find((entry) => entry.label === credential.label);
        expect(item?.disabled).toBe(false);
        await item?.run?.();
      } else {
        if (mode === "default") {
          binding.target = target;
          agent.authBindingOverride = { kind: "isolated_profile", profileId: profile.id };
          agent.poolLease = null;
        }
        await applyAgentAuthOverride(
          api,
          agent,
          mode === "default" ? null : target,
          mode === "default" ? null : credential.label,
        );
      }
      expect(confirm).toHaveBeenCalledTimes(1);
      const options = confirm.mock.calls[0]![0];
      expect(options.focusCancel).toBe(true);
      expect(options.ok).toBe(api.t("accountAction.prepare"));
      const { container } = render(<div>{options.body}</div>);
      expect(container.textContent).toContain("Studio K");
      expect(container.textContent).toContain("最终确认");
      expect(container.textContent).toContain("计划任务不能使用");
      expect(container.querySelector(".conv-account-risk")?.textContent).toContain(api.t("accountChoice.cost"));
      expect(command).not.toHaveBeenCalled();
    },
  );
});

describe("Conversation account stream hygiene & non-stream switching", () => {
  async function openStructure(container: HTMLElement) {
    const toggleRight = container.querySelector<HTMLButtonElement>('[data-act="toggle-right"]');
    if (toggleRight && toggleRight.getAttribute("aria-pressed") !== "true") {
      fireEvent.click(toggleRight);
    }
    const structTab = await waitFor(() => {
      const el = Array.from(container.querySelectorAll<HTMLButtonElement>('.hd-right [data-act="rtab"]')).find((btn) =>
        /Agent 结构|Structure/i.test(btn.getAttribute("aria-label") ?? btn.textContent ?? ""),
      );
      if (!el) throw new Error("structure tab not found");
      return el;
    });
    fireEvent.click(structTab);
  }

  it.each(["ready", "delayed", "failed", "metered", "changed"] as const)(
    "only interrupts a shared-login reply for a changed destination (%s)",
    async (scenario) => {
      const client = createFixtureClient({ script: false, latencyMs: 0 });
      const snapshot = await client.snapshot();
      const agent = snapshot.agents.find((row) => row.id === "a-theme")!;
      const exec = snapshot.executors.find((row) => row.id === agent.executor)!;
      const metered = scenario === "metered";
      const account = { ...exec.auth!.accounts[0]!, authKind: "api_key" as const, stableIdentity: false };
      exec.auth = {
        ...exec.auth!,
        state: "authenticated",
        accounts: metered ? [account] : [],
        activeAccountId: metered ? account.id : null,
      };
      exec.accountLifecycle = { reviewedBindings: true };
      const subject = createHash("sha256")
        .update(JSON.stringify([exec.id, "native_default", null, null]))
        .digest("hex")
        .slice(0, 24);
      agent.accountHistory = {
        subject: scenario === "changed" ? "previous-login" : subject,
        executor: exec.id,
        reference: null,
        revision: null,
        organization: null,
        lease: null,
      };
      snapshot.agentProfiles = [];
      snapshot.vaultCredentials = [];
      snapshot.executorBindings = [];
      snapshot.accountPools = [];
      snapshot.deferredSlices = scenario === "failed" || scenario === "delayed" || metered;
      vi.spyOn(client, "snapshot").mockResolvedValue(snapshot);
      const command = vi.spyOn(client, "command");
      const store = createHostStore(client, { reconnectDelayMs: 50 });
      const load = vi.spyOn(store, "ensureDeferredSnapshot");
      if (scenario === "delayed" || metered) load.mockReturnValue(new Promise<void>(() => {}));
      if (scenario === "failed") load.mockRejectedValue(new Error("Account details unavailable"));
      const view = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      try {
        await waitFor(() => expect(store.getState().connection).toBe("live"));
        fireEvent.click(await screen.findByText(agent.title, { selector: ".row.agent .t" }));
        const editor = await screen.findByRole("textbox", { name: "消息输入" });
        const dock = editor.closest(".dock")!;
        const send = () => dock.querySelector<HTMLButtonElement>("button.send")!;
        const text = "Check the contrast again.";
        fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: text }));
        const sends = () => command.mock.calls.filter(([type]) => type === "agent.send");
        if (snapshot.deferredSlices) await waitFor(() => expect(load).toHaveBeenCalledWith(undefined, ["accounts"]));
        const conv = dock.closest(".conv")!;
        expect(
          conv.querySelector(".conv-lineage, .conv-account-risk, .conv-auth-pill, .account-context-btn"),
        ).toBeNull();
        expect(conv.textContent).not.toContain(createTestT()("accountAction.loadFailed"));
        expect(conv.textContent).not.toContain(createTestT()("accountChoice.cost"));
        expect(dock.querySelector(".blocked-note")).toBeNull();
        await waitFor(() => expect(send().disabled).toBe(false));
        if (scenario === "changed") {
          fireEvent.keyDown(editor, { key: "Enter", code: "Enter", keyCode: 13 });
          const menu = await screen.findByRole("menu");
          expect(within(menu).getByText(createTestT()("accountAction.reviewAccount"))).toBeTruthy();
          expect(menu.querySelector("button")?.getAttribute("role")).toBe("menuitemradio");
          expect(menu.querySelector("button")?.textContent).toContain("默认账号");
          expect(menu.querySelector("button")?.textContent).not.toContain(createTestT()("accountChoice.unknownQuota"));
          expect(within(menu).getByText(createTestT()("accountChoice.newChat"))).toBeTruthy();
          fireEvent.keyDown(document, { key: "Escape" });
          await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
          fireEvent.click(send());
          expect(await screen.findByRole("menu")).toBeTruthy();
          expect(editor.textContent).toBe(text);
          expect(sends()).toHaveLength(0);
          return;
        }
        if (scenario === "ready") fireEvent.keyDown(editor, { key: "Enter", code: "Enter", keyCode: 13 });
        else fireEvent.click(send());
        await waitFor(() => expect(sends()).toHaveLength(1));
        expect(sends()[0]?.[1]).toMatchObject({ agentId: agent.id, text });
      } finally {
        view.unmount();
        store.stop();
        client.dispose();
      }
    },
  );

  it("opens read-only history without treating a single shared login as the execution identity", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const snapshot = await client.snapshot();
    const agent = snapshot.agents.find((a) => a.id === "a-theme")!;
    const exec = snapshot.executors.find((item) => item.id === agent.executor)!;
    const auth = exec.auth!;
    const login = { ...auth.accounts[0]!, stableIdentity: true, displayName: "Current login" };
    exec.auth = { ...auth, accounts: [login], activeAccountId: login.id };
    exec.accountLifecycle = { reviewedBindings: true };
    snapshot.agentProfiles = [];
    snapshot.vaultCredentials = [];
    const subject = nativeAccountSubject(exec.id, login, false)!;
    agent.accountHistory = {
      subject,
      executor: exec.id,
      reference: null,
      revision: null,
      organization: null,
      lease: null,
    };
    vi.spyOn(client, "snapshot").mockResolvedValue(snapshot);
    const conversation = client.conversation.bind(client);
    vi.spyOn(client, "conversation").mockImplementation(async (...args) => {
      const view = await conversation(...args);
      const turn = view.turns.at(-1);
      if (view.agentId === agent.id && turn) {
        turn.accountAttempts = [
          {
            route: "native_default",
            source: "native",
            reference: null,
            revision: null,
            poolId: null,
            memberId: null,
            subject,
            billing: "subscription",
            at: turn.startedAt,
            outcome: "completed",
          },
        ];
      }
      return view;
    });
    const command = vi.spyOn(client, "command");
    const switchLogin = vi.spyOn(client.agentAuth!, "switchAccount");
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.click(await screen.findByText(agent.title, { selector: ".row.agent .t" }));
      const message = await waitFor(() => {
        const el = container.querySelector<HTMLElement>('.m.user[data-msg-turn-id="a-theme-t1"]');
        if (!el) throw new Error("Completed message missing");
        return el;
      });
      const conv = message.closest<HTMLElement>(".conv")!;
      await waitFor(() => expect(conv.querySelector(".conv-auth-pill")).toBeNull());
      fireEvent.contextMenu(conv);
      const menu = await screen.findByRole("menu");
      expect(within(menu).queryByText("账号")).toBeNull();
      fireEvent.click(within(menu).getByText("本轮账号记录"));
      const rows = within(menu).getAllByRole("menuitem");
      expect(rows).toHaveLength(1);
      expect(rows[0]?.getAttribute("aria-disabled")).toBe("true");
      expect(rows[0]?.textContent).toContain("共享登录 · 已完成");
      expect(rows[0]?.textContent).toContain("实际账号不可见");
      expect(menu.textContent).not.toContain(login.displayName);
      expect(within(menu).queryByRole("menuitemradio")).toBeNull();
      fireEvent.click(rows[0]!);
      expect(within(menu).getByRole("menuitem")).toBe(rows[0]);
      fireEvent.click(within(menu).getByRole("button", { name: "返回" }));
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

      fireEvent.contextMenu(message);
      const messageMenu = await screen.findByRole("menu");
      expect(within(messageMenu).getByText("本轮账号记录")).toBeTruthy();
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

      await openStructure(container);
      await waitFor(() => expect(container.querySelector(".struct-hero-more")).not.toBeNull());
      expect(container.querySelector(".struct-account-val, .right-auth-pill")).toBeNull();
      fireEvent.click(container.querySelector(".struct-hero-more")!);
      const inspector = await screen.findByRole("menu");
      expect(within(inspector).queryByText("账号")).toBeNull();
      fireEvent.click(within(inspector).getByText("本轮账号记录"));
      expect(inspector.textContent).toContain("实际账号不可见");
      expect(inspector.textContent).not.toContain(login.displayName);
      expect(switchLogin).not.toHaveBeenCalled();
      expect(command.mock.calls.map(([name]) => name)).not.toContain("agent.configure");
      expect(command.mock.calls.map(([name]) => name)).not.toContain("agent.switchAccount");
    } finally {
      store.stop();
      client.dispose();
    }
  }, 15_000);

  it("hides the default account line from the conversation stream while keeping Inspector and topbar menu switching", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const snapshot = client.snapshot.bind(client);
    vi.spyOn(client, "snapshot").mockImplementation(async (...args) => {
      const data = await snapshot(...args);
      return {
        ...data,
        executors: data.executors.map((exec) => ({ ...exec, accountLifecycle: { reviewedBindings: true } })),
      };
    });
    const commandSpy = vi.spyOn(client, "command");
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    // Pick a normal root conversation using the default account (no forkOf, no outgoing forks/transfers, no parentId, no override)
    const allAgents = store.getState().agents;
    const normalAgent = allAgents.find(
      (a) =>
        !a.archived &&
        a.state === "done" &&
        !a.parentId &&
        !a.forkOf &&
        !a.nativeSubagent &&
        !a.authBindingOverride &&
        !allAgents.some((other) => !other.archived && other.forkOf === a.id) &&
        (a.executor === "claude" || a.executor === "codex"),
    );
    expect(normalAgent).toBeDefined();
    if (!normalAgent) return;

    fireEvent.click(await screen.findByText(normalAgent.title, { selector: ".row.agent .t" }));
    await waitFor(() => {
      const targetConv = container
        .querySelector<HTMLElement>(`.conv .dock[data-target="agent:${normalAgent.id}"]`)
        ?.closest<HTMLElement>(".conv");
      expect(targetConv).not.toBeNull();
    });

    const convEl = container
      .querySelector<HTMLElement>(`.conv .dock[data-target="agent:${normalAgent.id}"]`)!
      .closest<HTMLElement>(".conv")!;

    // Default account must NOT inject a hairline divider or account pill into the conversation stream
    expect(convEl.querySelector(".conv-lineage")).toBeNull();
    expect(convEl.querySelector(".conv-auth-pill")).toBeNull();

    // Open Right Inspector › Structure tab and switch to an explicit credential/profile from there
    await openStructure(container);
    await waitFor(() => expect(container.querySelector(".right-auth-pill")).not.toBeNull());

    const rightAuthBtn = container.querySelector<HTMLButtonElement>(".right-auth-pill")!;
    fireEvent.click(rightAuthBtn);
    await waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
    const menuEl = document.querySelector<HTMLElement>('[role="menu"]')!;
    const overrideOption = Array.from(menuEl.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')).find(
      (btn) => btn.textContent?.includes("凭据 ·") || btn.textContent?.includes("账号 ·"),
    );
    expect(overrideOption).toBeDefined();
    fireEvent.click(overrideOption!);

    await waitFor(() =>
      expect(commandSpy).toHaveBeenCalledWith(
        "agent.configure",
        expect.objectContaining({
          agentId: normalAgent.id,
          authBindingOverride: expect.objectContaining({
            kind: expect.stringMatching(/host_credential|isolated_profile/),
          }),
        }),
        expect.any(String),
      ),
    );

    await waitFor(() =>
      expect(store.getState().agents.find((a) => a.id === normalAgent.id)?.authBindingOverride).toBeTruthy(),
    );
    expect(convEl.querySelector(".conv-lineage, .conv-auth-pill, .profile-warn-pill")).toBeNull();

    // Switch back to Default via the topbar overflow menu (`agent.actions` -> `账号` submenu)
    const topbarEl = container.querySelector<HTMLElement>(".topbar");
    expect(topbarEl).not.toBeNull();
    const actionsBtn = within(topbarEl!).getByRole("button", { name: "Agent 操作" });
    fireEvent.click(actionsBtn);
    await waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
    const topMenu = document.querySelector<HTMLElement>('[role="menu"]')!;
    fireEvent.click(within(topMenu).getByRole("menuitem", { name: /账号/ }));

    await waitFor(() => {
      const defaultOpt = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')).find((b) =>
        b.textContent?.includes("默认（当前："),
      );
      expect(defaultOpt).toBeDefined();
    });
    const defaultOpt = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')).find((b) =>
      b.textContent?.includes("默认（当前："),
    )!;
    fireEvent.click(defaultOpt);

    await waitFor(() =>
      expect(commandSpy).toHaveBeenCalledWith(
        "agent.configure",
        expect.objectContaining({ agentId: normalAgent.id, authBindingOverride: null }),
        expect.any(String),
      ),
    );

    // Switching back also leaves the conversation stream untouched.
    await waitFor(() => expect(convEl.querySelector(".conv-lineage")).toBeNull());
    expect(convEl.querySelector(".conv-auth-pill")).toBeNull();

    store.stop();
    client.dispose();
  }, 15_000);

  it("keeps fork lineage clean without appending a default account pill beside it", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    const forkedAgent = store.getState().agents.find((a) => !a.archived && Boolean(a.forkOf) && !a.authBindingOverride);
    expect(forkedAgent).toBeDefined();
    if (!forkedAgent) return;

    fireEvent.click(await screen.findByText(forkedAgent.title));
    await waitFor(() => {
      const targetConv = container
        .querySelector<HTMLElement>(`.conv .dock[data-target="agent:${forkedAgent.id}"]`)
        ?.closest<HTMLElement>(".conv");
      expect(targetConv?.querySelector(".conv-lineage")).not.toBeNull();
    });

    const convEl = container
      .querySelector<HTMLElement>(`.conv .dock[data-target="agent:${forkedAgent.id}"]`)!
      .closest<HTMLElement>(".conv")!;
    expect(convEl.querySelector(".conv-lineage .conv-lineage-chip")).not.toBeNull();
    expect(convEl.querySelector(".conv-lineage .conv-auth-pill")).toBeNull();

    store.stop();
    client.dispose();
  }, 15_000);

  it("never shows an account divider line in the conversation stream when sending the first message on default account", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const { container } = render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
    await waitFor(() => expect(store.getState().connection).toBe("live"));

    fireEvent.click(await screen.findByRole("button", { name: /^开始新对话 / }));

    const newWrap = await waitFor(() => {
      const wrap = container.querySelector<HTMLElement>('[data-tab-panel]:not([aria-hidden="true"]) .newwrap');
      if (!wrap) throw new Error("new-agent wrap not ready");
      return wrap;
    });
    const input = await waitFor(() => {
      const box = newWrap.querySelector<HTMLElement>('[role="textbox"]');
      if (!box) throw new Error("new-agent composer textbox not ready");
      return box;
    });
    fireEvent(input, new CustomEvent("ramulus:set-value", { detail: "帮我检查一下当前仓库结构" }));
    const sendBtn = newWrap.querySelector<HTMLButtonElement>(".send");
    expect(sendBtn).not.toBeNull();
    fireEvent.click(sendBtn!);

    const convEl = await waitFor(() => {
      const activePanel = container.querySelector<HTMLElement>('[data-tab-panel]:not([aria-hidden="true"]) .conv');
      if (!activePanel || !activePanel.textContent?.includes("帮我检查一下当前仓库结构")) {
        throw new Error("new conversation did not render first message yet");
      }
      return activePanel;
    });
    expect(convEl.querySelector(".conv-lineage")).toBeNull();
    expect(convEl.querySelector(".conv-auth-pill")).toBeNull();

    store.stop();
    client.dispose();
  }, 15_000);

  it.each([false, true])(
    "shows the actual pool source and allows a one-time handoff or withdrawal (pending=%s)",
    async (pending) => {
      const base = createFixtureClient({ script: false, latencyMs: 0 });
      const now = Date.now();
      const pool = {
        id: "pool-conv-1",
        executor: "codex",
        name: "Codex Team Pool",
        strategy: "priority" as const,
        members: [
          {
            id: "pm-1",
            target: { kind: "isolated_profile" as const, profileId: "primary" },
            enabled: true,
            priority: 0,
            label: "Primary OAuth",
          },
          {
            id: "pm-2",
            target: { kind: "isolated_profile" as const, profileId: "prof-codex-work" },
            enabled: true,
            priority: 1,
            label: "Backup Work",
          },
        ],
        autoSwitchOnRateLimit: true,
        autoSwitchOnAuthFailure: true,
        maxSwitchesPerTurn: 2,
        health: {},
        createdAt: now - 1000,
        updatedAt: now - 1000,
      };
      const client = {
        ...base,
        snapshot: async (signal?: AbortSignal) => {
          const snap = await base.snapshot(signal);
          const target = snap.agents.find(
            (a) =>
              !a.archived &&
              !a.parentId &&
              !a.nativeSubagent &&
              a.state === "done" &&
              a.executor === "codex" &&
              !a.forkOf,
          );
          const template = snap.agentProfiles?.[0];
          if (!template?.lastAccountSummary) throw new Error("Missing profile");
          const account = template.lastAccountSummary;
          const source = {
            poolId: pool.id,
            memberId: "pm-1",
            targetKey: "profile:primary",
            revision: "primary",
            label: "Primary OAuth",
            pinnedAt: now,
            switchCount: 0,
          };
          return {
            ...snap,
            executors: snap.executors.map((exec) => ({ ...exec, accountLifecycle: { reviewedBindings: true } })),
            accountPools: [pool],
            agentProfiles: ["primary", "prof-codex-work"].map((id) => ({
              ...template,
              id,
              configRevision: id,
              lastAccountSummary: {
                ...account,
                id,
                organizationId: "acme",
                stableIdentity: true,
                rateLimits: {
                  ordinaryUsageAllowed: true,
                  spendControlReached: false,
                  updatedAt: now,
                  windows: [{ id: "hour", label: "Hour", usedPercent: 61, resetsAt: null }],
                },
              },
            })),
            agents: snap.agents.map((a) =>
              target && a.id === target.id
                ? {
                    ...a,
                    authBindingOverride: { kind: "account_pool" as const, poolId: pool.id },
                    accountHistory: {
                      executor: "codex",
                      subject: "first",
                      organization: "acme",
                      lease: source,
                      reference: "primary",
                      revision: "primary",
                    },
                    accountTransfer: pending
                      ? {
                          from: "first",
                          to: "second",
                          poolRevision: null,
                          commandId: "approved",
                          toRevision: "prof-codex-work",
                        }
                      : null,
                    poolLease: pending
                      ? {
                          ...source,
                          memberId: "pm-2",
                          label: "Backup Work",
                          targetKey: "profile:prof-codex-work",
                          revision: "prof-codex-work",
                        }
                      : source,
                  }
                : a,
            ),
          };
        },
      };
      const commandSpy = vi.spyOn(client, "command");
      const store = createHostStore(client, { reconnectDelayMs: 50 });
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      const pooledAgent = store.getState().agents.find((a) => a.poolLease?.poolId === pool.id);
      expect(pooledAgent).toBeDefined();
      if (!pooledAgent) return;

      fireEvent.click(await screen.findByText(pooledAgent.title, { selector: ".row.agent .t" }));
      const editor = await screen.findByRole("textbox", { name: "消息输入" });
      const thread = editor.closest(".conv")!;
      expect(thread.querySelector(".conv-auth-pill, .conv-account-context, .conv-account-label")).toBeNull();
      expect(thread.textContent).not.toContain("Codex Team Pool");
      const bar = document.querySelector<HTMLElement>(".topbar")!;
      fireEvent.click(within(bar).getByRole("button", { name: "Agent 操作" }));
      const menu = await screen.findByRole("menu");
      fireEvent.click(within(menu).getByRole("menuitem", { name: /账号/ }));
      const current = await screen.findByRole("menuitemradio", { checked: true });
      expect(current.textContent).toContain(pending ? "待交接 · Backup Work" : "Primary OAuth");
      expect(document.querySelectorAll('[role="menuitemradio"][aria-checked="true"]')).toHaveLength(1);
      if (pending) {
        const selected = document.querySelector('[role="menuitemradio"][aria-checked="true"]');
        expect(selected?.textContent).toContain("待交接 · Backup Work");
        expect(selected?.textContent).not.toContain("Primary OAuth");
        const previous = await screen.findByRole("menuitem", { name: /Primary OAuth.*选回并撤回交接/ });
        fireEvent.click(previous);
        await waitFor(() =>
          expect(commandSpy).toHaveBeenCalledWith(
            "agent.switchAccount",
            { agentId: pooledAgent.id, poolId: pool.id, memberId: "pm-1" },
            expect.any(String),
          ),
        );
        store.stop();
        base.dispose();
        return;
      }
      const backupItem = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find((el) =>
        el.textContent?.includes("Backup Work"),
      );
      expect(backupItem).toBeDefined();
      fireEvent.click(backupItem!);
      const approval = await screen.findByRole("dialog", { name: "准备同组织账号交接" });
      expect(approval.textContent).toContain("Backup Work");
      expect(approval.textContent).toContain("下次你手动发送消息");
      expect(approval.textContent).toContain("计划任务不能使用");
      expect(document.activeElement).toBe(within(approval).getByRole("button", { name: "取消" }));
      expect(document.getElementById(approval.getAttribute("aria-describedby")!)?.textContent).toContain("Backup Work");
      expect(commandSpy.mock.calls.some(([name]) => name === "agent.switchAccount")).toBe(false);
      fireEvent.click(within(approval).getByRole("button", { name: "准备交接" }));

      await waitFor(() =>
        expect(commandSpy).toHaveBeenCalledWith(
          "agent.switchAccount",
          expect.objectContaining({
            agentId: pooledAgent.id,
            poolId: pool.id,
            memberId: "pm-2",
            transferConsent: {
              fromMemberId: "pm-1",
              poolRevision: null,
              fromRevision: "primary",
              toRevision: "prof-codex-work",
            },
          }),
          expect.any(String),
        ),
      );
      expect(commandSpy.mock.calls.some(([type]) => type === "agent.send")).toBe(false);

      store.stop();
      base.dispose();
    },
    15_000,
  );
});
