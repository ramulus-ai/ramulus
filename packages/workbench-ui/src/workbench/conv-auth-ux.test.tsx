import { createHostStore } from "@ramulus/client";
import type { AccountPool, Agent, AgentProfile, ExecutorBinding, HostCredential } from "@ramulus/core";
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
import {
  accountMenuItems,
  accountRulePreview,
  choiceLabel,
  draftProfileOption,
  switchSharedLogin,
} from "./model/account-choice.ts";
import {
  applyAgentAuthOverride,
  buildAgentAuthMenuItems,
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
      const executor = snapshot.executors.find((item) => item.id === profile.executor)!;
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
      const primary = { ...executor.auth!.accounts[0]!, isActive: true, stableIdentity: true };
      const alternate = { ...primary, id: "second", isActive: false, organizationId: "east" };
      const auth = { ...executor.auth!, canSwitchAccount: true, accounts: [primary, alternate] };
      const active = { ...alternate, isActive: true };
      const switchAccount = vi.fn(async () => ({
        ok: true,
        executor: { ...executor, auth: { ...auth, accounts: [active] } },
      }));
      const confirm = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
      const toast = vi.fn();
      const api = {
        t: createTestT(),
        overlays: { confirm, toast },
        host: {
          client: { agentAuth: { switchAccount } },
          getState: () => ({
            workspaces: [workspace],
            executorBindings: [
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
      const select = () => switchSharedLogin(api, "local", { ...executor, auth }, executor.id, alternate, workspace.id);
      expect(await select()).toBe(false);
      expect(switchAccount).not.toHaveBeenCalled();
      expect(await select()).toBe(true);
      expect(toast).toHaveBeenLastCalledWith(expect.stringContaining("Studio"), { kind: "ok" });
      switchAccount.mockResolvedValueOnce({
        ok: true,
        executor: { ...executor, auth: { ...auth, accounts: [active, active] } },
      });
      expect(await select()).toBe(false);
      expect(toast).toHaveBeenLastCalledWith(expect.any(String), { kind: "err" });
      expect(switchAccount).toHaveBeenCalledTimes(2);
    } finally {
      base.dispose();
    }
  });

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
    const poolAuth = resolveAgentAuth({
      agent: scopedAgent,
      workspace: scopedWs,
      exec: execWithPool,
      profiles,
      credentials,
      bindings,
      hostKey: "remote",
      canRun: true,
      t,
    });
    const fakeApi = {
      t,
      host: { client, getState: () => snap },
      overlays: { toast: vi.fn() },
    } as unknown as Parameters<typeof buildAgentAuthMenuItems>[0];
    const recItems = buildAgentAuthMenuItems(fakeApi, scopedAgent, poolAuth, { forRecovery: true });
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
        organization: "acme",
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
    const command = vi.fn();
    const confirm = vi.fn<ShellApi["overlays"]["confirm"]>().mockResolvedValue(false);
    const api = {
      t: createTestT(),
      host: {
        client: { command },
        getState: () => ({
          ...snapshot,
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
    return { api, agent, binding, command, confirm, credential, lease, menu, pool, profile, resolve };
  }

  it("shows a short notice only for an actual limit on the chosen model or a possible charge", async () => {
    const { api, pool, profile, credential } = await setup();
    const account = profile.lastAccountSummary!;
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
    expect(preview(fixed, "pro").notice).toBe(api.t("accountChoice.exhausted"));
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
    agent.accountTransfer = { from: "key-owner", to: "profile-owner", poolRevision: null };
    expect(resolve().handoffRequired).toBe(false);
    expect(resolve().activeLabel).toBe(api.t("accountChoice.pendingHandoff", { name: profile.name }));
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

  it("separates a paid assignment from a fresh pool preview and offers a return to subscription", async () => {
    const { agent, api, menu, pool, resolve } = await setup();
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
      const { container } = render(<div>{options.body}</div>);
      expect(container.textContent).toContain("Studio K");
      expect(container.textContent).toContain("计划任务不能使用");
      expect(container.querySelector(".conv-account-risk")?.textContent).toContain(api.t("accountChoice.cost"));
      expect(command).not.toHaveBeenCalled();
    },
  );
});

describe("Conversation account stream hygiene & non-stream switching", () => {
  it("hides the default account line from the conversation stream while keeping Inspector and topbar menu switching", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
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
    await waitFor(() => expect(container.querySelector(".right-auth-pill")).not.toBeNull());

    const rightAuthBtn = container.querySelector<HTMLButtonElement>(".right-auth-pill")!;
    fireEvent.click(rightAuthBtn);
    await waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
    const menuEl = document.querySelector<HTMLElement>('[role="menu"]')!;
    const overrideOption = Array.from(menuEl.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')).find(
      (btn) => btn.textContent?.includes("凭据 ·") || btn.textContent?.includes("档案 ·"),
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

    // Explicit non-default override renders a quiet warning pill in the thread header
    await waitFor(() => expect(convEl.querySelector(".conv-lineage .profile-warn-pill.conv-auth-pill")).not.toBeNull());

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

    // Returning to default removes the override pill and the `.conv-lineage` hairline from the conversation stream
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
                      ? { from: "first", to: "second", poolRevision: null, commandId: "approved" }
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
      const poolPill = await screen.findByTestId("conv-pool-pill");
      expect(poolPill.textContent).toContain(pending ? "待交接 · Backup Work" : "Primary OAuth · Codex Team Pool");

      fireEvent.click(poolPill);
      await waitFor(() => expect(document.querySelector('[role="menu"]')).not.toBeNull());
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
      const approval = await screen.findByRole("dialog", { name: "允许同组织账号交接" });
      expect(approval.textContent).toContain("Backup Work");
      expect(approval.textContent).toContain("下次你手动发送消息");
      expect(approval.textContent).toContain("计划任务不能使用");
      expect(document.activeElement).toBe(within(approval).getByRole("button", { name: "取消" }));
      expect(document.getElementById(approval.getAttribute("aria-describedby")!)?.textContent).toContain("Backup Work");
      expect(commandSpy.mock.calls.some(([name]) => name === "agent.switchAccount")).toBe(false);
      fireEvent.click(within(approval).getByRole("button", { name: "仅允许一次" }));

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

      store.stop();
      base.dispose();
    },
    15_000,
  );
});
