import { createHostClient, createHostStore, type HostClient, type HostState, type HostStore } from "@ramulus/client";
import { COMPANION_ALERT_EVENTS, COMPANION_ALERT_FIELDS } from "@ramulus/companion";
import {
  CompanionNotificationRule,
  type CompanionRef,
  CompanionTriggerRule,
  CompanionTriggerRun,
  type CompanionTurn,
  createDefaultCompanionInstanceConfig,
  createDefaultHostCompanionDefaults,
  type Schedule,
  toCompanionSummary,
} from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { HostProvider } from "../host.tsx";
import { I18nProvider, type T } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext, useUi } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { CompanionTriggersView } from "./CompanionTriggersView.tsx";
import { reminderRunLabel } from "./reminder-status.ts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const i18n = createI18n("zh-CN");
const t: T = (key, values) => translate(i18n, key, values);
function config(companionId: string) {
  return createDefaultCompanionInstanceConfig({
    hostId: "host",
    dataEpoch: "epoch",
    companionId,
    workspacePath: "/fixture",
    isPrimary: companionId === "one",
  });
}
const first = config("one");
const second = config("two");
function policy(companionId: string | null, mode: CompanionNotificationRule["mode"]) {
  return CompanionNotificationRule.parse({ ruleId: companionId ?? "global", companionId, mode });
}

function mount({
  rules = async () => [],
  initialState = {},
  onCommand,
  result = {},
}: {
  rules?: (owner: string) => Promise<CompanionNotificationRule[]>;
  initialState?: Partial<HostState>;
  onCommand?: (payload: unknown) => void;
  result?: Record<string, string>;
} = {}) {
  const client = createHostClient({
    baseUrl: "https://example.invalid",
    fetch: async () => new Response(null, { status: 404 }),
  });
  client.companion!.notificationRules = rules;
  const base = createHostStore(client, { treeCacheKey: null });
  const state: HostState = {
    ...base.getState(),
    connection: "live",
    companions: [first, second].map((c) => toCompanionSummary(c)),
    primaryCompanionId: first.companionId,
    companionConfigs: { one: first, two: second },
    companionDefaults: createDefaultHostCompanionDefaults("host"),
    ...initialState,
  };
  const command = vi.fn(async (_type: string, payload: unknown) => {
    onCommand?.(payload);
    return { status: "accepted", result };
  });
  const host: HostStore = {
    ...base,
    getState: () => state,
    command: command as unknown as HostClient["command"],
    loadCompanionConfig: async (id) => state.companionConfigs?.[id] ?? null,
    loadCompanionTriggers: async () => [],
    loadCompanionTriggerRuns: async () => [],
    loadCompanionNotificationDeliveries: async () => [],
    loadCompanionTurns: async () => [],
  };
  const ui = createUiStore(null);
  const select = (ref: CompanionRef) => act(() => ui.getState().set(() => ({ selectedCompanionRef: ref })));
  select(first);
  const openTab = vi.fn();
  function Inner() {
    const ref = useUi((s) => s.selectedCompanionRef);
    const api = {
      host,
      ui,
      t,
      openTab,
      dests: { workbench: { Single: true } },
      overlays: useOverlays(),
      platform: { kind: "web", capabilities: {} },
    } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        <CompanionTriggersView companionRef={ref} />
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }
  render(
    <I18nProvider i18n={i18n}>
      <HostProvider store={host}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Inner />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );
  return { command, select, openTab };
}

const switchFor = (name: string) => screen.getByRole("switch", { name });
it.each([true, false])(
  "reads back only the selected Companion after toggling notifications (global rule %s)",
  async (hasGlobal) => {
    const global = hasGlobal ? [policy(null, "always")] : [];
    let own: CompanionNotificationRule[] = [];
    const { command } = mount({
      rules: async () => [...global, ...own],
      onCommand: (payload) => {
        own = [policy("one", (payload as CompanionNotificationRule).mode)];
      },
    });
    await screen.findByText("跟随全局设置");
    fireEvent.click(switchFor("伙伴通知"));
    await screen.findByText("仅此伙伴静默");
    expect(switchFor("伙伴通知").getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getAllByRole("button", { name: t("companion.action.refresh") })[0]!);
    await screen.findByText("仅此伙伴静默");
    fireEvent.click(switchFor("伙伴通知"));
    await screen.findByText("跟随全局设置");
    expect(switchFor("伙伴通知").getAttribute("aria-checked")).toBe("true");
    expect(command.mock.calls.map(([type, input]) => [type, input])).toEqual([
      ["companion.notify.rule.update", { companionId: "one", mode: "silent_inbox" }],
      ["companion.notify.rule.update", { companionId: "one", mode: "inherit" }],
    ]);
  },
);

it("discards late reads and never toggles a globally muted rule for a different Companion", async () => {
  let resolveLate!: (rules: CompanionNotificationRule[]) => void;
  const late = new Promise<CompanionNotificationRule[]>((resolve) => {
    resolveLate = resolve;
  });
  const { select, command } = mount({
    rules: async (owner) => (owner === "one" ? late : [policy(null, "silent_inbox"), policy("two", "inherit")]),
  });
  select(second);
  await screen.findByText("跟随全局设置，已静默");
  await act(async () => resolveLate([policy("one", "always")]));
  expect(switchFor("伙伴通知").getAttribute("aria-checked")).toBe("false");
  expect(switchFor("伙伴通知").hasAttribute("disabled")).toBe(true);
  expect(command).not.toHaveBeenCalled();
});

it("keeps the last notification setting visible and disabled while refreshing", async () => {
  let finish!: (rules: CompanionNotificationRule[]) => void;
  const pending = new Promise<CompanionNotificationRule[]>((resolve) => {
    finish = resolve;
  });
  const rules = vi
    .fn()
    .mockResolvedValueOnce([policy("one", "silent_inbox")])
    .mockReturnValue(pending);
  mount({ rules });
  await screen.findByText("仅此伙伴静默");
  fireEvent.click(screen.getAllByRole("button", { name: t("companion.action.refresh") })[0]!);
  await waitFor(() => expect(rules).toHaveBeenCalledTimes(2));
  expect(switchFor("伙伴通知").getAttribute("aria-checked")).toBe("false");
  expect(switchFor("伙伴通知").hasAttribute("disabled")).toBe(true);
  await act(async () => finish([]));
  await screen.findByText("跟随全局设置");
  expect(switchFor("伙伴通知").hasAttribute("disabled")).toBe(false);
});

it("retries a failed notification read without presenting an enabled switch", async () => {
  const rules = vi
    .fn()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce([policy("one", "silent_inbox")]);
  mount({ rules });
  const retry = await screen.findByRole("button", { name: t("common.retry") });
  expect(screen.queryByRole("switch", { name: "伙伴通知" })).toBeNull();
  fireEvent.click(retry);
  await screen.findByText("仅此伙伴静默");
});

async function start(title: string) {
  fireEvent.click(screen.getAllByRole("button", { name: "新建提醒" })[0]!);
  const dlg = within(await screen.findByRole("dialog"));
  fireEvent.click(dlg.getByText(title));
  const next = () => fireEvent.click(dlg.getByRole("button", { name: "下一步" }));
  next();
  return { dlg, next };
}

it("reviews the human event names, quiet policy and delivery before saving only allowlisted alert fields", async () => {
  const { command } = mount({ rules: async () => [policy(null, "always"), policy("one", "silent_inbox")] });
  const { dlg, next } = await start("工作台事件提醒");
  for (const name of ["任务失败", "任务需要我批准", "工作树同步或合并冲突"]) {
    expect(switchFor(name).getAttribute("aria-checked")).toBe("true");
  }
  expect(switchFor("收到权限请求").getAttribute("aria-checked")).toBe("false");
  expect(dlg.getByText(/每条待批准的操作/)).toBeTruthy();
  expect(dlg.queryByText("agent.failed")).toBeNull();
  next();
  next();
  expect(await dlg.findByText("消息只在伙伴对话里显示。")).toBeTruthy();
  expect(dlg.getByText(/任务失败.*任务需要我批准.*合并冲突/)).toBeTruthy();
  expect(dlg.getByText("照常处理")).toBeTruthy();
  fireEvent.click(dlg.getByRole("button", { name: "保存" }));
  await waitFor(() =>
    expect(command).toHaveBeenCalledWith(
      "companion.trigger.upsert",
      {
        companionId: "one",
        trigger: expect.objectContaining({
          source: { type: "ramulus_event", eventTypes: [...COMPANION_ALERT_EVENTS] },
          fields: [...COMPANION_ALERT_FIELDS],
          grantCap: "readonly_triage",
          quietHoursPolicy: "urgent_breakthrough",
        }),
      },
      undefined,
    ),
  );
});

it("keeps existing event filters, scope and fields when editing an older reminder", async () => {
  const source = {
    type: "ramulus_event",
    eventTypes: ["project.upserted", "agent.failed"],
    workspaceIds: ["workspace"],
    tags: ["selected"],
  };
  const rule = CompanionTriggerRule.parse({
    triggerId: "custom",
    companionId: "one",
    slug: "custom",
    title: "My alert",
    enabled: true,
    health: "ready",
    source,
    fields: ["project.id"],
    filter: { eventType: "project.upserted" },
    yamlRelPath: "triggers/custom.yaml",
    updatedAt: 1,
  });
  const { command } = mount({ initialState: { companionTriggers: { one: [rule] } } });
  fireEvent.click(screen.getByRole("button", { name: t("common.edit") }));
  const dlg = within(await screen.findByRole("dialog"));
  const next = () => fireEvent.click(dlg.getByRole("button", { name: "下一步" }));
  next();
  for (const name of ["任务失败", "project.upserted"]) fireEvent.click(switchFor(name));
  next();
  expect(dlg.getByText("请至少选一种事件。")).toBeTruthy();
  for (const name of ["project.upserted", "任务失败"]) fireEvent.click(switchFor(name));
  next();
  next();
  await dlg.findByText("消息发到对话，通知取决于全局设置。");
  fireEvent.click(dlg.getByRole("button", { name: "保存" }));
  await waitFor(() =>
    expect(command).toHaveBeenCalledWith(
      "companion.trigger.upsert",
      {
        companionId: "one",
        trigger: expect.objectContaining({
          triggerId: rule.triggerId,
          source,
          filter: rule.filter,
          fields: rule.fields,
          untrustedSource: true,
        }),
      },
      undefined,
    ),
  );
});

it("checks the next local briefing at both policy selection and review, and lets the user move it", async () => {
  const zone = Intl.DateTimeFormat.prototype.resolvedOptions;
  vi.spyOn(Intl.DateTimeFormat.prototype, "resolvedOptions").mockImplementation(function (this: Intl.DateTimeFormat) {
    return { ...zone.call(this), timeZone: "Asia/Singapore" };
  });
  mount();
  const { dlg, next } = await start("每日定时简报");
  next();
  expect(dlg.getByText(/07:00–16:00.*Asia\/Singapore/)).toBeTruthy();
  expect(dlg.getByText(/23:00–08:00.*UTC/)).toBeTruthy();
  expect(dlg.getByText(/09:00.*16:00 后汇总/)).toBeTruthy();
  next();
  expect(dlg.getByText(/09:00.*16:00 后汇总/)).toBeTruthy();
  fireEvent.click(dlg.getByText("触发条件"));
  fireEvent.change(dlg.getByRole("spinbutton", { name: t("companion.trigger.hour") }), { target: { value: "17" } });
  next();
  expect(dlg.queryByText(/正在免打扰/)).toBeNull();
});

it.each(["paused", "revoked", "ready"])("shows live Plan state %s ahead of a stale ready trigger", async (state) => {
  const plan: Schedule = {
    id: "plan",
    workspaceId: null,
    revision: 1,
    title: "Brief",
    timeZone: "Asia/Singapore",
    target: { kind: "companion_trigger", companionId: "one", triggerId: "trigger" },
    cadence: { kind: "daily", hour: 9, minute: 0 },
    missedPolicy: "skip",
    enabled: state !== "paused",
    executionAuthorized: state !== "revoked",
    nextAt: state === "ready" ? Date.UTC(2026, 11, 30, 1) : null,
    calendarVersion: 1,
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
  };
  const rule = CompanionTriggerRule.parse({
    triggerId: "trigger",
    companionId: "one",
    title: "Brief",
    slug: "brief",
    enabled: true,
    health: "ready",
    source: { ...plan, type: "schedule", scheduleId: plan.id },
    nextRunAt: 1,
    yamlRelPath: "triggers/brief.yaml",
    updatedAt: 1,
  });
  const { openTab, command } = mount({ initialState: { companionTriggers: { one: [rule] }, schedules: [plan] } });
  expect(
    screen.getByText(state === "paused" ? "计划已暂停" : state === "revoked" ? "需要执行授权" : "就绪"),
  ).toBeTruthy();
  expect(!!screen.queryByRole("switch", { name: "Brief" })).toBe(state === "ready");
  expect(!!screen.queryByText(/^下次 /)).toBe(state === "ready");
  fireEvent.click(screen.getByText("查看计划"));
  expect(openTab).toHaveBeenCalledWith("schedule:plan", { dest: "plans" });
  expect(command).not.toHaveBeenCalled();
  await screen.findByText("跟随全局设置");
});

it.each([
  ["false", "投递失败"],
  [null, "结果未知"],
] as const)(
  "hides sensitive webhook details and does not present command acceptance as delivery (%s)",
  async (ok, expected) => {
    const { command } = mount({
      result: ok ? { ok } : {},
      rules: async () => [
        {
          ...policy("one", "custom"),
          outboundWebhookUrl: "https://events.example.test/private-path?key=private-token",
        },
      ],
    });
    await screen.findByText("events.example.test");
    expect(screen.queryByText(/private-path|private-token/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: t("companion.notify.testWebhook") }));
    expect(await screen.findByText(expected)).toBeTruthy();
    expect(screen.queryByText("渠道已接收")).toBeNull();
    expect(command).toHaveBeenCalledWith(
      "companion.notify.webhook.test",
      { companionId: "one", ruleId: "one" },
      undefined,
    );
  },
);

it("shows one publication for a digest without claiming its individual events were sent", async () => {
  const pending = CompanionTriggerRun.parse({
    triggerId: "trigger",
    companionId: "one",
    runId: "event",
    eventId: null,
    outcome: "quiet_deferred",
    turnId: null,
    extractedPayload: null,
    reason: null,
    createdAt: 1,
  });
  const digest = CompanionTriggerRun.parse({
    ...pending,
    runId: "digest",
    turnId: "turn",
    outcome: "accepted",
    digestOf: ["event"],
    createdAt: 2,
  });
  const turn = {
    turnId: "turn",
    companionId: "one",
    status: "completed",
    publicDelivery: "published",
  } as CompanionTurn;
  mount({ initialState: { companionTriggerRuns: { one: [digest, pending] }, companionTurns: { one: [turn] } } });
  await screen.findByText("跟随全局设置");
  expect(screen.getAllByText("已发到对话")).toHaveLength(1);
  expect(screen.getByText("已合并")).toBeTruthy();
  expect(screen.queryByText("已排入免打扰后的摘要")).toBeNull();
});

it("uses only a matching public turn receipt to report chat publication, failure or silence", () => {
  const run = CompanionTriggerRun.parse({
    triggerId: "trigger",
    companionId: "one",
    runId: "run",
    eventId: null,
    outcome: "accepted",
    turnId: "turn",
    extractedPayload: null,
    reason: null,
    createdAt: 1,
  });
  const turn = {
    turnId: "turn",
    companionId: "one",
    status: "completed",
    publicDelivery: "published",
  } as CompanionTurn;
  expect(reminderRunLabel(run, undefined, t)).toBe("已交给伙伴");
  expect(reminderRunLabel({ ...run, turnId: null }, undefined, t)).toBe(t("plans.status.unknown"));
  expect(reminderRunLabel(run, { ...turn, companionId: "two" }, t)).toBe("已交给伙伴");
  expect(reminderRunLabel(run, turn, t)).toBe("已发到对话");
  expect(reminderRunLabel(run, { ...turn, publicDelivery: "silenced" }, t)).toBe("已静默，不再补发");
  expect(reminderRunLabel(run, { ...turn, publicDelivery: null, status: "failed" }, t)).toBe("失败");
  expect(reminderRunLabel(run, { ...turn, publicDelivery: null }, t)).toBe("未发布回复");
  expect(
    reminderRunLabel(
      { ...run, turnId: null, outcome: "quiet_deferred", reason: "Deferred due to Companion quietHours (silence)" },
      undefined,
      t,
    ),
  ).toBe("已静默，不再补发");
});
