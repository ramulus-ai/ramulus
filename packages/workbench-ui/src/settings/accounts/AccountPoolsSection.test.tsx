// @vitest-environment happy-dom
import { type ClientCacheStorage, createHostClient, type PoolCreateReference } from "@ramulus/client";
import {
  type AccountPool,
  type AgentProfile,
  type ExecutorInfo,
  type RateLimitWindowView,
  RECEIPT_MATCH_HEADER,
  UsageExecutorQuota,
} from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { translate } from "@ramulus/i18n/runtime";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { I18nProvider, type T } from "../../i18n.tsx";
import type { ShellApi } from "../../shell/api.ts";
import type { Overlays } from "../../ui/overlays.tsx";
import { AccountPoolsSection, openAccountPoolWizard } from "./AccountPoolsSection.tsx";
import { quotaResetTime } from "./account-quotas.ts";
import { bindingActions } from "./binding-actions.ts";
import { PoolReviewNotices } from "./PoolReviewNotices.tsx";

it("previews the selected quota and scoped cooldown without changing the pool", async () => {
  const client = createFixtureClient({ latencyMs: 0, script: false });
  const snapshot = await client.snapshot();
  const executor = snapshot.executors.find((item) => item.id === "codex")!;
  const now = Date.now();
  const account = {
    id: "a",
    source: "native_store",
    provider: "codex",
    stableIdentity: true,
    authKind: "subscription_oauth",
    status: "active",
    email: null,
    displayName: "Selected account",
    orgOrWorkspace: null,
    plan: null,
    endpoint: null,
    expiresAt: null,
    isActive: true,
    rateLimits: {
      ordinaryUsageAllowed: null,
      spendControlReached: false,
      updatedAt: now,
      windows: [
        { id: "ordinary", label: "5h", scope: "ordinary", usedPercent: 100, resetsAt: null },
        { id: "spark", label: "Spark", modelFamily: "spark", usedPercent: 12, resetsAt: null },
      ],
    },
  } as const;
  const info = {
    ...executor,
    accountLifecycle: { poolModelPreview: true },
    auth: {
      ...executor.auth!,
      state: "authenticated" as const,
      accounts: [{ ...account, rateLimits: { ...account.rateLimits, windows: [...account.rateLimits.windows] } }],
      activeAccountId: account.id,
    },
  };
  const pool: AccountPool = {
    id: "pool",
    executor: "codex",
    name: "Team",
    configRevision: "r1",
    strategy: "priority",
    members: [{ id: "primary", label: "Main", target: { kind: "native_default" }, priority: 0, enabled: true }],
    autoSwitchOnRateLimit: false,
    autoSwitchOnAuthFailure: false,
    maxSwitchesPerTurn: 1,
    createdAt: 1,
    updatedAt: 1,
    health: {},
  };
  const menu = vi.fn();
  const api = {
    host: { client, getState: () => ({ ...snapshot, connection: "live" }) },
    overlays: { menu },
  } as unknown as ShellApi;
  const update = vi.spyOn(client.pools!, "update");
  const section = (auth: NonNullable<ExecutorInfo["auth"]>) => (
    <I18nProvider i18n={createI18n("en")}>
      <AccountPoolsSection
        api={api}
        targetClient={client}
        canAuth
        pools={[pool]}
        profiles={[]}
        credentials={[]}
        bindings={[]}
        executors={[{ ...info, auth }]}
        projects={[]}
        workspaces={[]}
      />
    </I18nProvider>
  );
  const view = render(section(info.auth));
  try {
    const subtitle = () => view.container.querySelector(".acct-pool-member-sub")?.textContent;
    const selected = info.auth.accounts[0]!;
    expect(subtitle()).toBe("Selected account");
    view.rerender(section({ ...info.auth, activeAccountId: null, accounts: [{ ...selected, isActive: false }] }));
    expect(subtitle()).toBe(executor.name);
    view.rerender(section({ ...info.auth, accounts: [selected, { ...selected, id: "b" }] }));
    expect(subtitle()).toBe(executor.name);
    view.rerender(section({ ...info.auth, activeAccountId: "other" }));
    expect(subtitle()).toBe(executor.name);
    expect(view.container.querySelector(".acct-pool-quota-pct")).toBeNull();
    view.rerender(section(info.auth));
    expect(view.getByText(/Eligible for new work · 0/)).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Preview · Standard quota" }));
    act(() => menu.mock.calls[0]![1].find((row: { label: string }) => row.label === "spark").run());
    expect(view.getByText(/Eligible for new work · 1/)).toBeTruthy();
    expect(view.container.querySelector(".acct-pool-quota-pct")?.textContent).toContain("88%");
    expect(update).not.toHaveBeenCalled();
  } finally {
    view.unmount();
  }
});

it("keeps expired cooldowns visible and sends a scoped recheck only to a capable Host", async () => {
  const client = createFixtureClient({ latencyMs: 0, script: false });
  const snapshot = await client.snapshot();
  const executor = snapshot.executors.find((item) => item.id === "codex")!;
  const pool: AccountPool = {
    id: "pool",
    name: "Team",
    executor: executor.id,
    configRevision: "revision",
    strategy: "priority",
    members: [{ id: "one", label: "Main", target: { kind: "native_default" }, priority: 0, enabled: true }],
    autoSwitchOnAuthFailure: false,
    autoSwitchOnRateLimit: false,
    maxSwitchesPerTurn: 1,
    createdAt: 1,
    updatedAt: 1,
    health: {
      one: {
        poolId: "pool",
        memberId: "one",
        status: "cooling_down",
        cooldownUntil: 2,
        lastErrorCode: "rate_limited",
        lastErrorMessage: null,
        lastRateLimitedAt: 1,
        consecutiveFailures: 1,
        lastUsedAt: null,
        updatedAt: 1,
      },
    },
  };
  const probe = vi.spyOn(client.pools!, "probe").mockResolvedValue(pool);
  const toast = vi.fn();
  const api = {
    host: { client, getState: () => ({ ...snapshot, connection: "live" }) },
    overlays: { toast },
  } as unknown as ShellApi;
  const i18n = createI18n("en");
  const section = (memberProbe?: boolean) => {
    const info = Object.assign(
      { ...executor },
      { accountLifecycle: memberProbe === undefined ? undefined : { memberProbe } },
    );
    return (
      <I18nProvider i18n={i18n}>
        <AccountPoolsSection
          api={api}
          targetClient={client}
          canAuth
          pools={[pool]}
          profiles={[]}
          credentials={[]}
          bindings={[]}
          executors={[info]}
          projects={[]}
          workspaces={[]}
        />
      </I18nProvider>
    );
  };
  const view = render(section());
  try {
    expect(view.getByText("Recheck required")).toBeTruthy();
    const button = () => view.queryByRole("button", { name: "Check again · Main" });
    expect(button()).toBeNull();
    view.rerender(section(false));
    expect(button()).toBeNull();
    view.rerender(section(true));
    await act(async () => fireEvent.click(button()!));
    expect(probe).toHaveBeenCalledWith(pool.id, { force: true, memberId: "one", expectedRevision: "revision" });
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("unconfirmed"), { kind: "err" });
    pool.health!.one!.lastErrorCode = "probe_unconfirmed";
    pool.health!.one!.cooldownUntil = Date.now() + 600_000;
    view.rerender(section(true));
    expect(view.getByText("Check quota with your provider")).toBeTruthy();
    expect(view.getByText(/Cooling down/).textContent).toContain(quotaResetTime("en", pool.health!.one!.cooldownUntil));
    expect(button()).not.toBeNull();
    probe.mockResolvedValueOnce({
      ...pool,
      health: {
        one: {
          ...pool.health!.one!,
          status: "healthy",
          cooldownUntil: null,
          lastErrorCode: null,
          consecutiveFailures: 0,
        },
      },
    });
    await act(async () => fireEvent.click(button()!));
    expect(probe).toHaveBeenCalledTimes(2);
    expect(toast).toHaveBeenLastCalledWith(expect.any(String), { kind: "ok" });
    pool.health!.one!.lastErrorCode = "rate_limited";
    const pending = structuredClone(pool);
    pending.health!.one!.cooldownUntil = null;
    pending.health!.one!.lastErrorCode = "recheck_pending";
    const clear = vi.spyOn(client.pools!, "clearCooldown").mockResolvedValue(pending);
    view.rerender(section(true));
    await act(async () => fireEvent.click(view.getByRole("button", { name: "Clear cooldown" })));
    expect(clear).toHaveBeenCalledWith(pool.id, "one");
    expect(toast).toHaveBeenLastCalledWith("Main · Recheck required");
    pool.health = pending.health;
    view.rerender(section(true));
    expect(view.queryByRole("button", { name: "Clear cooldown" })).toBeNull();
    expect(button()).not.toBeNull();
    expect(view.getByText("Recheck required")).toBeTruthy();
  } finally {
    view.unmount();
    client.dispose();
  }
});

function profile(id: string, windows: RateLimitWindowView[] = []): AgentProfile {
  return {
    id,
    name: `Profile ${id}`,
    executor: "codex",
    configRevision: "current",
    directory: "fixture",
    mode: "managed",
    envOverrides: {},
    clonedFromDefault: false,
    createdAt: 1,
    updatedAt: 1,
    lastAccountSummary: {
      id,
      source: "isolated_profile",
      provider: "codex",
      stableIdentity: true,
      authKind: "subscription_oauth",
      status: "active",
      email: null,
      displayName: null,
      orgOrWorkspace: null,
      plan: null,
      endpoint: null,
      expiresAt: null,
      isActive: true,
      rateLimits: { ordinaryUsageAllowed: null, spendControlReached: false, updatedAt: 1, windows },
    },
  };
}

function profilePool(profiles: AgentProfile[]): AccountPool {
  return {
    id: "team",
    executor: "codex",
    name: "Team",
    configRevision: "pool-v1",
    strategy: "priority",
    members: profiles.map(({ id }, priority) => ({
      id,
      target: { kind: "isolated_profile", profileId: id },
      priority,
      enabled: true,
    })),
    autoSwitchOnRateLimit: false,
    autoSwitchOnAuthFailure: false,
    maxSwitchesPerTurn: 1,
    createdAt: 1,
    updatedAt: 1,
  };
}

async function creationFixture(supported = true, profiles = [profile("PRIVATE-profile")]) {
  const base = createFixtureClient({ latencyMs: 0, script: false });
  const snapshot = await base.snapshot();
  base.dispose();
  const executor = {
    ...snapshot.executors.find((row) => row.id === "codex")!,
    accountRoutingVersion: 1,
    accountLifecycle: { reviewedBindings: true, poolCreateReceipt: supported },
  };
  const scope = { hostId: "owner", dataEpoch: "one", grantId: "browser-partition" };
  const headers = { "x-ramulus-host-id": scope.hostId, "x-ramulus-data-epoch": scope.dataEpoch };
  const common = {
    profiles,
    executors: [executor],
    credentials: [],
    projects: [],
    workspaces: [],
    bindings: [],
    pools: [],
  };
  const storage = new Map<string, readonly unknown[]>();
  const rows = () => [...storage.values()].flat() as PoolCreateReference[];
  const update: NonNullable<ClientCacheStorage["updateBindingReviews"]> = async (owner, key, edit) => {
    const id = JSON.stringify([owner, key]);
    const before = storage.get(id) ?? [];
    const next = edit?.(before);
    if (next) storage.set(id, structuredClone(next));
    return next ?? before;
  };
  const cache = { updateBindingReviews: vi.fn(update), onScopePurged: () => () => {} };
  const writes: { id: string | null; registered: boolean }[] = [];
  const reads: { path: string; match: string | null }[] = [];
  const reply = { matched: false, missing: false, lost: true, hold: Promise.resolve() };
  const toast = vi.fn();
  const review = vi.fn();
  const upsert = vi.fn();
  const i18n = createI18n("en");
  const t: T = (key, values) => translate(i18n, key, values);
  function open() {
    const sdk = createHostClient({
      baseUrl: "https://host.invalid",
      fetch: async (url, init) => {
        const path = new URL(String(url));
        if (init?.method === "POST") {
          const id = path.searchParams.get("commandId");
          writes.push({ id, registered: rows().some((ref) => ref.commandId === id) });
          await reply.hold;
          if (reply.lost) throw new TypeError("lost response");
          return Response.json(profilePool(profiles), { headers, status: 201 });
        }
        if (path.pathname.includes("/receipts/")) {
          reads.push({ path: path.pathname, match: new Headers(init?.headers).get(RECEIPT_MATCH_HEADER) });
          if (reply.missing)
            return Response.json(
              { error: { code: "receipt_not_found", message: "Missing" } },
              { status: 404, headers },
            );
          return Response.json(
            {
              commandId: path.pathname.split("/").at(-1),
              requestMatched: reply.matched,
              status: "accepted",
              at: 1,
              result: { poolId: "team", revision: "pool-v1" },
              error: null,
            },
            { headers },
          );
        }
        return Response.json({ executors: [executor] }, { headers });
      },
    });
    const client = { ...sdk, bindings: { ...sdk.bindings!, review, upsert } };
    const create = vi.spyOn(client.pools!, "create");
    const dialog = vi.fn<Overlays["dialog"]>().mockReturnValue(() => {});
    const menu = vi.fn<Overlays["menu"]>();
    const close = vi.fn();
    const api = {
      t,
      host: {
        client,
        cache,
        scopeForResource: () => ({ ...scope }),
        getState: () => ({
          ...snapshot,
          connection: "live",
          host: { ...snapshot.host, id: scope.hostId, dataEpoch: scope.dataEpoch },
          executors: [executor],
        }),
      },
      overlays: { dialog, menu, toast },
    } as unknown as ShellApi;
    const membersStep = () => {
      openAccountPoolWizard(api, {
        ...common,
        client,
        initialExecutor: "codex",
        preferred: { kind: "isolated_profile", profileId: profiles[0]!.id },
      });
      const view = render(<I18nProvider i18n={i18n}>{dialog.mock.calls.at(-1)![0](close)}</I18nProvider>);
      fireEvent.change(view.getByLabelText(t("accounts.poolNameLabel")), { target: { value: "PRIVATE-pool" } });
      fireEvent.click(view.getByRole("button", { name: t("wizard.next") }));
      return view;
    };
    const wizard = (bind = false) => {
      const view = membersStep();
      if (bind) {
        fireEvent.click(view.getByRole("button", { name: t("accountChoice.scope") }));
        act(() => menu.mock.calls[0]![1][0]!.run?.());
        const name = t("accountChoice.apply", { name: t("perm.source.executor") });
        fireEvent.click(view.getByRole("switch", { name }));
      }
      fireEvent.click(view.container.querySelector<HTMLButtonElement>(".wiz-f .btn.primary")!);
      return view;
    };
    const props = { ...common, api, targetClient: client };
    const notices = (landing: boolean) =>
      render(
        <I18nProvider i18n={i18n}>
          {landing ? (
            <PoolReviewNotices api={api} owner={bindingActions(props)} pools={[]} />
          ) : (
            <AccountPoolsSection {...props} canAuth />
          )}
        </I18nProvider>,
      );
    return { wizard, membersStep, menu, notices, close, create };
  }
  return { open, writes, reads, rows, toast, review, upsert, reply, scope, cache };
}

it("restores a closed creation on both pool surfaces and checks only the registered receipt", async () => {
  const f = await creationFixture();
  let finish!: () => void;
  f.reply.hold = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const wizard = f.open().wizard(true);
  await waitFor(() => expect(f.writes).toHaveLength(1));
  wizard.unmount();
  await act(async () => finish());
  const [ref] = f.rows();
  expect(ref).toEqual({
    hostId: "owner",
    dataEpoch: "one",
    grantId: null,
    executor: "codex",
    commandId: expect.stringMatching(/^account-c-/),
    digest: expect.stringMatching(/^[0-9a-f]{64}$/),
  });
  expect(f.writes).toEqual([{ id: ref!.commandId, registered: true }]);
  expect(f.reads).toEqual([]);
  const section = f.open().notices(false);
  const button = { name: "Check result" };
  fireEvent.click(await section.findByRole("button", button));
  await waitFor(() => expect(f.toast).toHaveBeenCalledWith(expect.stringContaining(ref!.commandId), { kind: "err" }));
  expect(f.rows()).toEqual([ref]);
  section.unmount();
  const original = f.scope.grantId;
  f.scope.grantId = "another-partition";
  const other = f.open().notices(true);
  await act(async () => {});
  expect(other.queryByRole("button", button)).toBeNull();
  other.unmount();
  f.scope.grantId = original;
  f.reply.matched = true;
  const landing = f.open().notices(true);
  fireEvent.click(await landing.findByRole("button", button));
  await waitFor(() => expect(f.rows()).toEqual([]));
  await waitFor(() => expect(landing.queryByText(new RegExp(ref!.commandId))).toBeNull());
  expect(f.reads).toEqual(Array(2).fill({ path: `/api/receipts/${ref!.commandId}`, match: `v1.${ref!.digest}` }));
  expect(f.writes).toHaveLength(1);
  expect(f.review).not.toHaveBeenCalled();
  expect(f.upsert).not.toHaveBeenCalled();
  landing.unmount();
});

it("blocks duplicate creation across wizards and never continues to binding on recovery", async () => {
  const f = await creationFixture();
  const first = f.open().wizard(true);
  await first.findByRole("button", { name: "Check result" });
  first.unmount();
  const second = f.open();
  const wizard = second.wizard(true);
  const check = await wizard.findByRole("button", { name: "Check result" });
  expect(f.writes).toHaveLength(1);
  expect(wizard.getByRole("alert").textContent).toContain(f.writes[0]!.id);
  f.reply.matched = true;
  fireEvent.click(check);
  await waitFor(() => expect(second.close).toHaveBeenCalledOnce());
  expect(f.reads).toHaveLength(1);
  expect(f.rows()).toEqual([]);
  expect(f.review).not.toHaveBeenCalled();
  expect(f.upsert).not.toHaveBeenCalled();
  wizard.unmount();
});

it("keeps the creation form open without writing to a Host that cannot recover pool creation", async () => {
  const f = await creationFixture(false);
  const session = f.open();
  const wizard = session.wizard();
  expect(wizard.container.querySelector<HTMLButtonElement>(".wiz-f .btn.primary")?.disabled).toBe(true);
  expect(wizard.getByText(createI18n("en").t("accountChoice.upgrade"))).toBeTruthy();
  expect(session.create).not.toHaveBeenCalled();
  expect(f.writes).toEqual([]);
  expect(session.close).not.toHaveBeenCalled();
  wizard.unmount();
});

it("registers pool creation before submitting to a supporting Host", async () => {
  const f = await creationFixture();
  f.reply.lost = false;
  const session = f.open();
  const wizard = session.wizard();
  await waitFor(() => expect(session.close).toHaveBeenCalledOnce());
  expect(f.writes).toEqual([{ id: expect.any(String), registered: true }]);
  expect(session.create.mock.calls[0]).toHaveLength(3);
  expect(session.create.mock.calls[0]?.[0]).toMatchObject({
    autoSwitchOnRateLimit: false,
    autoSwitchOnAuthFailure: false,
    maxSwitchesPerTurn: 1,
  });
  expect(f.rows()).toEqual([]);
  expect(f.reads).toEqual([]);
  wizard.unmount();
});

function teamProfiles() {
  return ["A", "B"].map((id) => {
    const item = profile(id, [{ id: "hour", label: "Hour", usedPercent: 35, resetsAt: null }]);
    item.lastAccountSummary!.organizationId = "team";
    return item;
  });
}

it.each([false, true])("defaults to one authorized quota switch and preserves opt-out = %s", async (optOut) => {
  const f = await creationFixture(true, teamProfiles());
  f.reply.lost = false;
  const session = f.open();
  const view = session.membersStep();
  try {
    const rate = () => view.getByRole("switch", { name: /Auto-switch on rate limit/ });
    const consent = () => view.getAllByRole("switch", { name: /^Allow handoff within one organization/ });
    const backup = view.getByText("Profile B", { selector: "b" }).closest<HTMLElement>(".is-candidate")!;
    fireEvent.click(within(backup).getByRole("button", { name: "Add" }));
    fireEvent.click(view.getByRole("button", { name: "Choose authorization scope" }));
    act(() => session.menu.mock.calls[0]![1][0]!.run?.());
    fireEvent.click(consent()[0]!);
    expect(rate().getAttribute("aria-checked")).toBe("false");
    expect(rate().hasAttribute("disabled")).toBe(true);
    fireEvent.click(consent()[1]!);
    expect(rate().getAttribute("aria-checked")).toBe("true");
    expect(view.getByRole("button", { name: "1", pressed: true })).toBeTruthy();
    expect(view.getByRole("switch", { name: /Auto-switch on auth failure/ }).getAttribute("aria-checked")).toBe(
      "false",
    );
    if (optOut) fireEvent.click(rate());
    fireEvent.click(consent()[1]!);
    expect(rate().getAttribute("aria-checked")).toBe("false");
    fireEvent.click(consent()[1]!);
    expect(rate().getAttribute("aria-checked")).toBe(String(!optOut));
    fireEvent.click(view.getByRole("button", { name: "Save only" }));
    await waitFor(() => expect(session.close).toHaveBeenCalledOnce());
    expect(session.create.mock.calls[0]?.[0]).toMatchObject({
      autoSwitchOnRateLimit: !optOut,
      autoSwitchOnAuthFailure: false,
      maxSwitchesPerTurn: 1,
      policy: {
        allowUnknownQuota: false,
        paidFallbacks: [],
        contextTransfer: [{ categories: ["conversation"] }, { categories: ["conversation"] }],
      },
    });
    expect(f.upsert).not.toHaveBeenCalled();
  } finally {
    view.unmount();
  }
});

it.each(["deliver", "grant", "mismatch"] as const)(
  "retries a missing creation only by explicit original ID and never binds (%s)",
  async (scenario) => {
    const f = await creationFixture();
    const first = f.open().wizard(true);
    await first.findByRole("button", { name: "Check result" });
    first.unmount();
    const [ref] = f.rows();
    const session = f.open();
    const wizard = session.wizard(true);
    const check = await wizard.findByRole("button", { name: "Check result" });
    const retry = { name: "Retry with original ID" };
    expect(wizard.queryByRole("button", retry)).toBeNull();
    f.reply.missing = scenario !== "mismatch";
    await act(async () => fireEvent.click(check));
    expect(f.writes).toHaveLength(1);
    expect(f.reads).toHaveLength(1);
    if (scenario === "mismatch") {
      expect(wizard.queryByRole("button", retry)).toBeNull();
      expect(f.rows()).toEqual([ref]);
    } else {
      const button = await wizard.findByRole("button", retry);
      if (scenario === "grant") f.scope.grantId = "replaced";
      f.reply.lost = false;
      await act(async () => fireEvent.click(button));
      if (scenario === "grant") {
        expect(f.writes).toHaveLength(1);
        expect(f.rows()).toEqual([ref]);
        expect(session.close).not.toHaveBeenCalled();
      } else {
        await waitFor(() => expect(session.close).toHaveBeenCalledOnce());
        expect(f.writes).toEqual(Array(2).fill({ id: ref!.commandId, registered: true }));
        expect(f.rows()).toEqual([]);
      }
    }
    expect(f.review).not.toHaveBeenCalled();
    expect(f.upsert).not.toHaveBeenCalled();
    wizard.unmount();
  },
);

it("fails closed before a registered creation when durable storage fails", async () => {
  const f = await creationFixture();
  f.cache.updateBindingReviews.mockRejectedValue(new Error("unavailable"));
  const wizard = f.open().wizard();
  expect((await wizard.findByRole("alert")).textContent).toContain("Check local storage");
  expect(f.writes).toEqual([]);
  wizard.unmount();
});

async function poolFixture(profiles: AgentProfile[], existing: AccountPool, locale: "en" | "zh-CN" = "en") {
  const client = createFixtureClient({ latencyMs: 0, script: false });
  const snapshot = await client.snapshot();
  const executor = {
    ...snapshot.executors.find((item) => item.id === "codex")!,
    accountRoutingVersion: 1,
    accountLifecycle: { reviewedBindings: true, memberProbe: true, poolModelPreview: true },
  };
  const i18n = createI18n(locale);
  const t: T = (key, values) => translate(i18n, key, values);
  const dialog = vi.fn<Overlays["dialog"]>().mockReturnValue(() => {});
  const menu = vi.fn<Overlays["menu"]>();
  const toast = vi.fn();
  const state = {
    ...snapshot,
    connection: "live",
    accountPools: [existing],
    agentProfiles: profiles,
    executors: [executor],
  };
  const api = {
    t,
    host: { client, getState: () => state },
    overlays: { dialog, menu, toast },
  } as unknown as ShellApi;
  const common = { executors: [executor], profiles, credentials: [], projects: [], workspaces: [], bindings: [] };
  const edit = (quotas: UsageExecutorQuota[] = []) => {
    openAccountPoolWizard(api, { ...common, client, existing, existingPools: [existing], quotas });
    const view = render(<I18nProvider i18n={i18n}>{dialog.mock.calls[0]![0](vi.fn())}</I18nProvider>);
    fireEvent.click(view.getByRole("button", { name: t("wizard.next") }));
    return view;
  };
  const section = (pool: AccountPool) => (
    <I18nProvider i18n={i18n}>
      <AccountPoolsSection {...common} api={api} targetClient={client} canAuth pools={[pool]} />
    </I18nProvider>
  );
  return { client, t, menu, toast, edit, section };
}

it("keeps an existing pool's disabled switch and custom cap even with an authorized backup", async () => {
  const profiles = teamProfiles();
  const pool = profilePool(profiles);
  pool.maxSwitchesPerTurn = 4;
  pool.policy = {
    scope: { kind: "executor_default" },
    allowUnknownQuota: false,
    paidFallbacks: [],
    contextTransfer: profiles.map(({ id }) => ({ targetKey: `profile:${id}`, revision: "current" })),
  };
  const { client, edit, t } = await poolFixture(profiles, pool);
  const view = edit();
  try {
    const rate = view.getByRole("switch", { name: t("accounts.poolAutoRateLimit") });
    expect(rate.hasAttribute("disabled")).toBe(false);
    expect(rate.getAttribute("aria-checked")).toBe("false");
    expect(view.getByRole("button", { name: "4", pressed: true })).toBeTruthy();
  } finally {
    view.unmount();
    client.dispose();
  }
});

it.each(["en", "zh-CN"] as const)(
  "separates backup eligibility from observed health and quota in %s",
  async (locale) => {
    const window = { id: "hour", label: "Hour", usedPercent: 35, resetsAt: null };
    const profiles = [
      profile("A", [window]),
      profile("B"),
      profile("C", [window]),
      profile("D", [window]),
      profile("E", [{ ...window, unlimited: true, textOnly: true }]),
      profile("F", [{ ...window, amount: 3, limit: 5, textOnly: true }]),
      profile("G", [{ ...window, displayValue: "Enterprise", textOnly: true }]),
      profile("H", [{ ...window, amount: 3, limit: 5, textOnly: true, resetsAt: 1 }]),
      profile("I", [{ ...window, textOnly: true, unlimited: true, notReadSince: 1 }]),
    ];
    for (const item of profiles) item.lastAccountSummary!.organizationId = "team";
    const pool = profilePool(profiles);
    pool.autoSwitchOnRateLimit = true;
    pool.policy = {
      scope: { kind: "executor_default" },
      allowUnknownQuota: true,
      paidFallbacks: [],
      contextTransfer: profiles.map(({ id }) => ({ targetKey: `profile:${id}`, revision: "current" })),
    };
    const healthy = (memberId: string) => ({
      poolId: pool.id,
      memberId,
      status: "healthy" as const,
      cooldownUntil: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      lastRateLimitedAt: null,
      consecutiveFailures: 0,
      lastUsedAt: null,
      updatedAt: 1,
    });
    pool.health = { D: healthy("D"), H: healthy("H"), I: healthy("I") };
    const { client, section, t } = await poolFixture(profiles, pool, locale);
    const view = render(section(pool));
    const member = (id: string) => view.container.querySelector<HTMLElement>(`[data-pool-member-id="${id}"]`)!;
    const check = () => {
      const details = member("A").querySelector("details")!;
      expect(details.textContent).toContain(t("accountChoice.backups", { count: 8 }));
      for (const [id, value] of [
        ["E", t("quotaObservation.unlimited")],
        ["F", "3 / 5"],
        ["G", "Enterprise"],
      ] as const) {
        const label = member(id).querySelector(".acct-pool-quota-pct")?.textContent;
        expect(label).toContain(value);
        expect(label).not.toContain(t("accountChoice.unknownQuota"));
      }
      expect(within(member("B")).getAllByText(t("accountChoice.unknownQuota"))).toHaveLength(1);
      for (const [id, label] of [
        ["B", t("accountChoice.unknownQuota")],
        ["C", t("usage.quotasStatusUnknown")],
        ["D", t("accounts.poolStatusHealthy")],
        ["E", t("usage.quotasStatusUnknown")],
        ["F", t("usage.quotasStatusUnknown")],
        ["G", t("usage.quotasStatusUnknown")],
        ["H", t("accountPoolRecovery.pending")],
        ["I", t("accountPoolRecovery.pending")],
      ] as const) {
        expect(details.textContent).toContain(`Profile ${id} · ${label}`);
        const status = member(id).querySelector<HTMLElement>(".acct-pool-member-status")!;
        expect(within(status).getByText(label)).toBeTruthy();
        if (id === "H" || id === "I") expect(within(status).getByRole("button")).toBeTruthy();
      }
    };
    try {
      fireEvent.click(member("A").querySelector("summary")!);
      check();
      // A successful login check still cannot fill in a missing quota reading.
      view.rerender(section({ ...pool, health: { ...pool.health, B: healthy("B") } }));
      check();
    } finally {
      view.unmount();
      client.dispose();
    }
  },
);

it.each(["en", "zh-CN"] as const)("shows a pool identity and missing quota reason once in %s", async (locale) => {
  const same = profile("same");
  same.lastAccountSummary!.displayName = same.name;
  const other = profile("other");
  other.lastAccountSummary!.displayName = "Different sign-in";
  const profiles = [same, other];
  const pool = profilePool(profiles);
  const { client, t, section, edit } = await poolFixture(profiles, pool, locale);
  const check = (element: Element) => {
    const text = element.textContent ?? "";
    expect(text.split(same.name)).toHaveLength(2);
    expect(text).toContain(t("accountChoice.quotaMissing"));
    expect(text).not.toContain(t("accountChoice.unknownQuota"));
  };
  const list = render(section(pool));
  try {
    check(list.container.querySelector('[data-pool-member-id="same"]')!);
    expect(list.container.querySelector('[data-pool-member-id="other"]')?.textContent).toContain("Different sign-in");
    list.unmount();
    const wizard = edit();
    try {
      check(wizard.container.querySelector(".acct-wiz-member-copy")!);
      expect(wizard.container.textContent).toContain("Different sign-in");
    } finally {
      wizard.unmount();
    }
  } finally {
    client.dispose();
  }
});

it("finds the last alias in a full pool and edits its original member and rank", async () => {
  const profiles = Array.from({ length: 31 }, (_, index) => profile(String(index)));
  const pool = profilePool(profiles);
  pool.members.push({ id: "local", target: { kind: "native_default" }, enabled: true, priority: 30 });
  const alias = `${"Long ".repeat(13)}Tail Alias`;
  pool.members[7] = { ...pool.members[7]!, label: alias, priority: 50, enabled: false };
  pool.members[0]!.enabled = false;
  const original = structuredClone(pool.members);
  const { client, edit } = await poolFixture(profiles, pool);
  const view = edit();
  try {
    const search = view.getByRole("searchbox");
    if (!(search instanceof HTMLInputElement)) throw new Error("Expected an account search input");
    const find = (value: string) => fireEvent.change(search, { target: { value } });
    const rows = () => Array.from(view.container.querySelectorAll<HTMLElement>(".acct-wiz-member-row"));
    const labels = () => rows().map((row) => row.querySelector("b")?.textContent);
    const order = labels();
    expect(order).toHaveLength(32);
    expect(order[31]).toBe(alias);
    find("  tail ALIAS ");
    expect(labels()).toEqual([alias]);
    expect(view.queryByText("No matching accounts")).toBeNull();
    expect(view.getByText("#32")).toBeTruthy();
    expect(view.getByRole("button", { name: "Move down" }).hasAttribute("disabled")).toBe(true);
    const toggle = within(rows()[0]!).getByRole("switch");
    const scroll = vi.fn();
    toggle.scrollIntoView = scroll;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(view.getByRole("button", { name: "Clear search" }));
    expect(document.activeElement).toBe(toggle);
    expect(scroll).toHaveBeenCalledWith(expect.objectContaining({ block: "nearest" }));
    expect(labels()).toEqual(order);
    expect(rows()[0]!.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("false");
    expect(rows()[31]!.querySelector('[role="switch"]')?.getAttribute("aria-checked")).toBe("true");
    find("Profile 7");
    expect(labels()).toEqual([alias]);
    fireEvent.click(view.getByRole("button", { name: "Move up" }));
    expect(view.getByText("#31")).toBeTruthy();
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search.value).toBe("");
    expect(document.activeElement).toBe(toggle);
    expect(labels()).toEqual([...order.slice(0, 30), alias, order[30]]);
    find("Tail Alias");
    fireEvent.click(view.getByRole("button", { name: "Remove from pool" }));
    expect(view.getByText("No matching accounts")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Clear search" }));
    expect(document.activeElement).toBe(search);
    expect(labels()).toEqual([...order.slice(0, 31), "Profile 7"]);
    expect(pool.members).toEqual(original);
  } finally {
    view.unmount();
    client.dispose();
  }
});

it.each(["en", "zh-CN"] as const)("keeps windows and units on both wizard lists in %s", async (locale) => {
  const start = Date.now();
  const reset = start + 3_600_000;
  const short = { id: "short", label: "5-hour window", usedPercent: 61, resetsAt: reset };
  const week = { id: "week", label: "7-day window", usedPercent: 28, resetsAt: reset + 86_400_000 };
  const count = { ...short, label: "Requests", textOnly: true, limit: 45, unit: "requests" };
  const profiles = [
    profile("windows", [short, week, { ...short, id: "spark", label: "Spark only", modelFamily: "spark" }]),
    profile("zero", [{ ...count, amount: 0 }]),
    profile("limit", [count]),
    profile("small", [{ ...short, usedPercent: 99.7 }]),
    profile("empty", [{ ...short, usedPercent: 100 }]),
    profile("text", [{ ...short, textOnly: true, displayValue: "Enterprise" }]),
    profile("unlimited", [{ ...short, textOnly: true, unlimited: true }]),
    profile("wallet", [short]),
  ];
  const pool = profilePool(profiles.slice(0, -1));
  pool.members[1]!.enabled = false;
  const { client, t, edit } = await poolFixture(profiles, pool, locale);
  const wallet = UsageExecutorQuota.parse({
    id: "wallet",
    source: "isolated_profile",
    profileId: "wallet",
    executor: "codex",
    executorLabel: "Codex",
    updatedAt: start,
    windows: [{ ...short, label: "Balance", textOnly: true, balance: 12.52, unit: "USD" }],
  });
  const view = edit([wallet]);
  try {
    const row = (id: string) =>
      view.getByText(`Profile ${id}`, { selector: "b" }).closest<HTMLElement>(".acct-wiz-member-row")!;
    const primary = row("windows");
    const toggle = within(primary).getByRole("switch");
    const summary = document.getElementById(toggle.getAttribute("aria-describedby")!)!;
    expect(summary.textContent).toContain(
      `${t("usage.quotasWindow5h")} · ${t("accountChoice.remaining", { value: "39%" })}`,
    );
    expect(summary.textContent).toContain(t("accountChoice.reset", { time: quotaResetTime(locale, reset) }));
    fireEvent.click(primary.querySelector("summary")!);
    expect(primary.textContent).toContain(
      `${t("usage.quotasWindow7d")} · ${t("accountChoice.remaining", { value: "72%" })}`,
    );
    expect(primary.textContent).toContain(quotaResetTime(locale, week.resetsAt));
    expect(primary.textContent).not.toContain("Spark only");
    expect(row("zero").textContent).toContain(t("accounts.poolStatusDisabled"));
    expect(row("zero").textContent).toContain("0 / 45 requests");
    expect(row("limit").textContent).toContain("— / 45 requests");
    expect(row("small").textContent).toContain(t("accountChoice.remaining", { value: "<1%" }));
    expect(row("empty").textContent).toContain(t("accountChoice.remaining", { value: "0%" }));
    expect(row("empty").textContent).toContain(t("accountChoice.exhausted"));
    expect(row("text").textContent).toContain("Enterprise");
    expect(row("unlimited").textContent).toContain(t("quotaObservation.unlimited"));
    const walletRow = row("wallet");
    expect(walletRow.textContent).toContain("12.52 USD");
    fireEvent.click(within(walletRow).getByRole("button", { name: t("accounts.poolAddMember") }));
    expect(row("wallet").classList.contains("is-candidate")).toBe(false);
    expect(row("wallet").textContent).toContain("12.52 USD");
  } finally {
    view.unmount();
    client.dispose();
  }
});

it.each([false, true])("waits for the selected model deadline with base health present = %s", async (healthy) => {
  const start = Date.now();
  const profiles = [
    profile("one", [
      {
        id: "short",
        label: "5-hour window",
        modelFamily: "spark",
        usedPercent: 10,
        resetsAt: start + 100,
      },
    ]),
  ];
  const pool = profilePool(profiles);
  const health = {
    poolId: pool.id,
    memberId: "one",
    status: "healthy" as const,
    cooldownUntil: null,
    lastErrorCode: null,
    lastErrorMessage: null,
    lastRateLimitedAt: null,
    consecutiveFailures: 0,
    lastUsedAt: null,
    updatedAt: start,
  };
  const denial = { memberId: "one", revision: "current", model: "spark", cooldownUntil: start + 500, updatedAt: start };
  pool.modelCooldowns = [
    { ...denial, model: "other", cooldownUntil: start + 900 },
    { ...denial, revision: "old", cooldownUntil: start + 800 },
    denial,
  ];
  if (healthy) pool.health = { one: health };
  const { client, menu, toast, section } = await poolFixture(profiles, pool);
  const probe = vi
    .spyOn(client.pools!, "probe")
    .mockResolvedValueOnce({ ...pool, health: { one: health } })
    .mockResolvedValueOnce({
      ...pool,
      health: { one: health },
      // A different model and a previous login still have recorded denials.
      modelCooldowns: pool.modelCooldowns.filter((entry) => entry !== denial),
    });
  vi.useFakeTimers();
  vi.setSystemTime(start);
  let view = render(section(pool));
  const selectSpark = () => {
    expect(view.queryByText(/spark · Cooling down/)).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "Preview · Standard quota" }));
    const items = menu.mock.calls.at(-1)![1];
    const select = items.find((option) => option.label === "spark")?.run;
    if (!select) throw new Error("Missing Spark preview");
    act(select);
  };
  const check = () => view.queryByRole("button", { name: "Check again · Profile one" });
  try {
    selectSpark();
    expect(view.getByText(/spark · Cooling down/).textContent).toContain(quotaResetTime("en", start + 500));
    expect(view.queryByRole("button", { name: "Clear cooldown" })).toBeNull();
    expect(check()).toBeNull();
    act(() => vi.advanceTimersByTime(100));
    expect(view.getByText("Stale snapshot")).toBeTruthy();
    expect(check()).toBeNull();
    act(() => vi.advanceTimersByTime(399));
    expect(view.getByText(/spark · Cooling down/)).toBeTruthy();
    act(() => vi.advanceTimersByTime(1));
    expect(view.getByText("spark · Recheck required")).toBeTruthy();
    expect(check()).not.toBeNull();
    expect(probe).not.toHaveBeenCalled();
    view.unmount();
    view = render(section(pool));
    selectSpark();
    expect(view.getByText("spark · Recheck required")).toBeTruthy();
    await act(async () => fireEvent.click(check()!));
    expect(probe).toHaveBeenCalledWith(pool.id, { force: true, memberId: "one", expectedRevision: "pool-v1" });
    expect(toast).toHaveBeenLastCalledWith(expect.stringContaining("unconfirmed"), { kind: "err" });
    expect(view.getByText(/Eligible for new work · 0/)).toBeTruthy();
    await act(async () => fireEvent.click(check()!));
    expect(probe).toHaveBeenCalledTimes(2);
    expect(toast).toHaveBeenLastCalledWith(expect.any(String), { kind: "ok" });
  } finally {
    view.unmount();
    vi.useRealTimers();
    client.dispose();
  }
});
