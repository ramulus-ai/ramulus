// @vitest-environment happy-dom
import { CommandOutcomeUnknownError, createHostStore } from "@ramulus/client";
import { CompanionPendingPermission, type CompanionTurn, type Receipt } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { companionDestination } from "../destinations/companion.tsx";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider, type T } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { FormTierContext, ShellContext } from "../shell/context.ts";
import { createGroup } from "../state/layout.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { openCompanionCreateWizard } from "./CompanionCreateWizard.tsx";
import { CompanionSettingsView } from "./CompanionSettingsView.tsx";
import { CompanionTalkView } from "./CompanionTalkView.tsx";
import { CompanionTurnDetailView } from "./CompanionTurnDetailView.tsx";
import { resolveCompanionAccess } from "./companion-access.ts";

const companionId = "companion-ramulus";
const permission = CompanionPendingPermission.parse({
  requestId: "request",
  turnId: "turn",
  companionId,
  action: "Read file",
  command: "cat README.md",
  createdAt: 1,
});
const accepted: Receipt = { commandId: "ok", status: "accepted", at: 1, error: null, result: null };
const rejected: Receipt = {
  commandId: "no",
  status: "rejected",
  at: 2,
  result: null,
  error: { code: "forbidden", message: "Request refused" },
};

const disposers: (() => void)[] = [];
afterEach(() => {
  cleanup();
  while (disposers.length) disposers.pop()?.();
  localStorage.clear();
  vi.restoreAllMocks();
});

interface ChatScenario {
  status: "running" | "queued" | "unknown";
  matterId?: string | undefined;
  target?: string | undefined;
  detail?: boolean;
}

async function mount(
  locale: "en" | "zh-CN",
  request?: CompanionPendingPermission,
  scenario?: ChatScenario | "once" | "never",
) {
  const settings = typeof scenario === "string" ? scenario : undefined;
  const chat = typeof scenario === "object" ? scenario : undefined;
  const fixture = createFixtureClient({ latencyMs: 0, script: false });
  await fixture.command("companion.configure", {
    companionId,
    patch: { permissionMode: settings ? "read-only" : "ask" },
  });
  if (settings === "never") {
    const current = await fixture.getPermissionSettings?.();
    if (!current) throw new Error("Expected Host permission preferences");
    await fixture.updatePermissionSettings?.({
      revision: current.revision,
      prefs: { ...current.prefs, fullConfirm: settings },
    });
  }
  const permissions = vi.spyOn(fixture.companion!, "permissions").mockResolvedValue(request ? [request] : []);
  let turn: CompanionTurn | undefined;
  if (chat) {
    // happy-dom has no layout. Give the stream virtualizer a viewport.
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(120);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 120));
    const client = fixture.companion!;
    const page = await client.messages(companionId);
    const message = { ...page.messages[0]!, text: "Draft report", matterId: chat.matterId ?? null };
    turn = {
      ...(await client.turns(companionId))[0]!,
      status: chat.status,
      publicDelivery: null,
      originMessageId: message.messageId,
      startedAt: chat.status === "queued" ? null : 1,
      endedAt: chat.status === "unknown" ? 2 : null,
    };
    const messages = [message];
    if (chat.status === "unknown")
      messages.push({
        ...message,
        seq: 2,
        messageId: "alert",
        role: "system",
        intent: "alert",
        text: "Turn ended without a public reply.",
      });
    vi.spyOn(client, "messages").mockResolvedValue({ ...page, messages, oldestSeq: 1, newestSeq: messages.length });
    vi.spyOn(client, "turns").mockResolvedValue([turn]);
  }
  const host = createHostStore(fixture, { treeCacheKey: null });
  disposers.push(() => {
    host.stop();
    fixture.dispose();
  });
  host.start();
  await waitFor(() => expect(host.getState().connection).toBe("live"));
  const ui = createUiStore(null);
  ui.getState().set((s) => ({ prefs: { ...s.prefs, locale }, companionPreviewAccepted: true }));
  if (chat)
    ui.getState().set(() => ({
      dest: "companion",
      companionView: "talk",
      companionTalkTargets: { [companionId]: chat.target ?? null },
    }));
  const i18n = createI18n(locale);
  const t: T = (key, values) => translate(i18n, key, values);
  const toast = vi.fn();
  function Body() {
    const overlays = useOverlays();
    const api = {
      host,
      ui,
      overlays: { ...overlays, toast },
      t,
      platform: { kind: "web", openExternal: vi.fn() },
      activeKey: () => "companion-talk:companion-ramulus",
      group: () => createGroup([]),
      openTab: vi.fn(),
      openSettings: vi.fn(),
      setRtab: vi.fn(),
      setRight: vi.fn(),
      dests: { workbench: {}, companion: companionDestination },
    } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        <FormTierContext.Provider value="wide">
          {settings ? (
            <CompanionSettingsView />
          ) : turn && chat?.detail ? (
            <CompanionTurnDetailView companionId={companionId} turn={turn} />
          ) : request || chat ? (
            <CompanionTalkView />
          ) : (
            <button type="button" onClick={() => openCompanionCreateWizard(api)}>
              Open
            </button>
          )}
          <OverlayLayer />
        </FormTierContext.Provider>
      </ShellContext.Provider>
    );
  }
  render(
    <I18nProvider i18n={i18n}>
      <HostProvider store={host}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Body />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );
  return { host, toast, permissions, t, turnId: turn?.turnId };
}

it.each(["en", "zh-CN"] as const)(
  "shows the complete native URL and sends only a one-time decision in %s",
  async (locale) => {
    const detail = `Authorize the requested connection.\nhttps://example.invalid/finish?code=${"x".repeat(360)}&next=done`;
    const request = CompanionPendingPermission.parse({
      ...permission,
      confirmation: true,
      allowAlways: true,
      action: "Confirm only after finishing",
      detail,
    });
    const { host, t } = await mount(locale, request);
    const card = await screen.findByRole("region", { name: t("companion.permission.title") });
    expect(card.querySelector("h5")?.textContent).toBe(request.action);
    expect(card.querySelector("p")?.textContent).toBe(detail);
    expect(card.querySelector("details, a, .approval-more-btn")).toBeNull();
    expect(
      within(card)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual([t("question.urlAccept"), t("question.urlDecline")]);
    const command = vi.spyOn(host, "command").mockResolvedValue(accepted);
    const decision = locale === "en" ? "allow" : "deny";
    fireEvent.click(
      within(card).getByRole("button", {
        name: t(decision === "allow" ? "question.urlAccept" : "question.urlDecline"),
      }),
    );
    await waitFor(() =>
      expect(command).toHaveBeenCalledWith(
        "companion.permission.answer",
        { companionId, turnId: "turn", requestId: "request", decision },
        undefined,
      ),
    );
    expect(command.mock.calls.some(([type]) => type === "companion.configure")).toBe(false);
  },
);

it("shows the native confirmation target and keeps the request after a rejected answer", async () => {
  const { host, t, toast } = await mount("zh-CN", { ...permission, confirmation: true });
  const complete = await screen.findByRole<HTMLButtonElement>("button", { name: t("common.confirm") });
  expect(complete.closest("section")?.textContent).toContain(permission.command);
  const send = vi.spyOn(host, "command").mockResolvedValue(rejected);
  fireEvent.click(complete);
  await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.any(String), { kind: "err" }));
  expect(complete.isConnected && !complete.disabled).toBe(true);
  expect(send.mock.calls.filter(([type]) => type === "companion.permission.answer")).toHaveLength(1);
});

it.each(["allow", "deny", "stale", "unknown"] as const)(
  "answers only the current tool request once for %s",
  async (scenario) => {
    const { host, t, permissions, toast } = await mount("en", { ...permission, allowAlways: scenario !== "deny" });
    const card = await screen.findByRole("region", { name: t("companion.permission.title") });
    const buttons = [...card.querySelectorAll<HTMLButtonElement>(".approval-acts button")];
    expect(buttons.map((b) => b.textContent)).toEqual([
      t("companion.permission.allowOnce"),
      t("companion.permission.deny"),
    ]);
    expect(card.querySelector(".approval-more-btn")).toBeNull();
    permissions.mockClear();
    const send = vi.spyOn(host, "command").mockImplementation(async () => {
      if (scenario === "unknown") throw new CommandOutcomeUnknownError("unknown", null);
      if (scenario === "stale") return { ...rejected, error: { code: "not_found", message: "Already answered" } };
      return accepted;
    });
    const decision = scenario === "deny" ? "deny" : "allow";
    const button = buttons[decision === "deny" ? 1 : 0]!;
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(button.disabled).toBe(false));
    expect(send.mock.calls.filter(([type]) => type !== "companion.markRead")).toEqual([
      ["companion.permission.answer", { companionId, turnId: "turn", requestId: "request", decision }, undefined],
    ]);
    if (scenario === "stale" || scenario === "unknown") {
      expect(permissions).toHaveBeenCalledWith(companionId);
      expect(toast).toHaveBeenCalledWith(
        t(scenario === "unknown" ? "err.outcomeUnknown" : "companion.permission.unavailable"),
        { kind: "err" },
      );
    } else expect(toast).not.toHaveBeenCalled();
  },
);

const editor = () => document.querySelector<HTMLElement>(".composer .composer-editor")!;
const typeDraft = (detail: string) => fireEvent(editor(), new CustomEvent("ramulus:set-value", { detail }));

it("shows both messages and keeps editing while the first receipt and running event are still missing", async () => {
  const { host } = await mount("en", undefined, { status: "queued" });
  await waitFor(() => expect(host.getState().companionConversations?.[companionId]?.status).toBe("ready"));
  let rejectSend!: () => void;
  const pending = new Promise<Receipt>((resolve) => {
    rejectSend = () => resolve(rejected);
  });
  const command = vi
    .spyOn(host.client, "command")
    .mockImplementation(async (type) => (type === "companion.send" ? pending : accepted));
  try {
    for (const text of ["First question", "Quick correction"]) {
      typeDraft(text);
      fireEvent.click(document.querySelector(".composer .send.morph")!);
      await screen.findByText(text);
      expect(editor().textContent).toBe("");
    }
    typeDraft("Still typing");
    const items = host.getState().companionOutbox?.[companionId] ?? [];
    expect(items.map((item) => item.payload)).toMatchObject([
      { text: "First question", mode: "steer" },
      { text: "Quick correction", mode: "steer" },
    ]);
    expect(items.every((item) => !item.payload.expectedTurnId)).toBe(true);
    expect(command.mock.calls.filter(([type]) => type === "companion.send")).toHaveLength(1);
  } finally {
    rejectSend();
  }
  await waitFor(() => expect(command.mock.calls.filter(([type]) => type === "companion.send")).toHaveLength(2));
  expect(editor().textContent).toBe("Still typing");
});

it.each([
  { matterId: undefined, target: undefined, steer: true },
  { matterId: "mat-release", target: "mat-release", steer: true },
  { matterId: "mat-release", target: undefined, steer: false },
  { matterId: undefined, target: "mat-release", steer: false },
  { matterId: "mat-tablet", target: "mat-release", steer: false },
])("pins the outbox to the intended conversation $matterId → $target", async ({ matterId, target, steer }) => {
  const { host, turnId } = await mount("en", undefined, { status: "running", matterId, target });
  await waitFor(() => {
    expect(host.getState().companionTurns?.[companionId]?.[0]?.turnId).toBe(turnId);
    expect(host.getState().companionConversations?.[companionId]?.status).toBe("ready");
    if (target) expect(document.querySelector(".composer .material-name")).toBeTruthy();
    expect(!!document.querySelector(".composer .stopb")).toBe(steer);
  });
  const send = vi.spyOn(host, "sendCompanionOutbox");
  typeDraft("Follow up");
  fireEvent.click(document.querySelector(".composer .send.morph")!);
  await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
  const [owner, payload] = send.mock.calls[0]!;
  expect(owner).toBe(companionId);
  expect(payload).toMatchObject({ text: "Follow up", mode: "steer" });
  expect(payload.matterId).toBe(target);
  expect(payload.expectedTurnId).toBe(steer ? turnId : undefined);
});

it("does not send to main when the selected matter cannot be resolved", async () => {
  const { host, t } = await mount("en", undefined, { status: "running", target: "missing" });
  await screen.findByText(t("companion.matters.unavailable"));
  const send = vi.spyOn(host, "sendCompanionOutbox");
  typeDraft("Private follow up");
  fireEvent.keyDown(editor(), { key: "Enter", ctrlKey: true, metaKey: true });
  expect(send).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: t("companion.matters.addressBack") })).toBeTruthy();
});

it.each(["running", "completed", "ambiguous", "lost", "wrong turn"] as const)(
  "does not restore, claim success or stop after a %s withdrawal receipt",
  async (scenario) => {
    const { host, t, toast, turnId } = await mount("en", undefined, { status: "queued" });
    const withdraw = await screen.findByLabelText(t("companion.stream.withdrawQueued"));
    const send = vi.spyOn(host, "command").mockImplementation(async () => {
      if (scenario === "lost") throw new CommandOutcomeUnknownError("unknown", null);
      if (scenario === "wrong turn") return { ...accepted, result: { turnId: "another", withdrawn: "true" } };
      if (scenario === "ambiguous") return { ...accepted, result: { turnId: turnId! } };
      return {
        ...rejected,
        error: { code: "invalid_state", message: "Not queued" },
        result: { turnId: turnId!, status: scenario },
      };
    });
    typeDraft("Keep this");
    fireEvent.click(withdraw);
    const label =
      scenario === "running"
        ? "companion.stream.withdrawStarted"
        : scenario === "completed"
          ? "companion.stream.withdrawEnded"
          : "err.outcomeUnknown";
    await waitFor(() => expect(toast).toHaveBeenCalledWith(t(label), expect.anything()));
    expect(send.mock.calls.filter(([type]) => type !== "companion.markRead")).toEqual([
      ["companion.turn.cancel", { companionId, turnId, withdrawMessage: true }, undefined],
    ]);
    expect(editor().textContent).toBe("Keep this");
    expect(toast).not.toHaveBeenCalledWith(t("companion.stream.withdrawnToast"), expect.anything());
    if (scenario === "running") {
      const action = toast.mock.calls.at(-1)![1].action;
      expect(action.label).toBe(t("companion.turn.stop"));
      await act(async () => action.run());
      expect(send).toHaveBeenCalledWith("companion.turn.cancel", { companionId, turnId }, undefined);
    }
  },
);

it.each(["empty", "typing", "occupied"] as const)(
  "offers recovery only after a confirmed withdrawal and protects a draft that is %s",
  async (scenario) => {
    const { host, t, toast, turnId } = await mount("en", undefined, {
      status: "queued",
      target: "mat-release",
      matterId: "mat-release",
    });
    await screen.findByText(t("companion.stream.queuedMatter", { title: "v2.0 发布巡检与视觉验收" }));
    const withdraw = await screen.findByLabelText(t("companion.stream.withdrawQueued"));
    vi.spyOn(host, "command").mockResolvedValue({
      ...accepted,
      result: { turnId: turnId!, withdrawn: "true", status: "cancelled" },
    });
    if (scenario === "occupied") typeDraft("Writing");
    fireEvent.click(withdraw);
    await waitFor(() => expect(toast).toHaveBeenCalledWith(t("companion.stream.withdrawnToast"), expect.anything()));
    const action = toast.mock.calls.at(-1)![1].action;
    expect(editor().textContent).not.toContain("Draft report");
    if (scenario !== "occupied") {
      expect(action.label).toBe(t("queue.putBack"));
      if (scenario === "typing") typeDraft("Writing");
      act(() => action.run());
    }
    if (scenario === "empty") {
      await waitFor(() => expect(editor().textContent).toBe("Draft report"));
    } else {
      expect(editor().textContent).toBe("Writing");
      expect(toast.mock.calls.at(-1)![1].action.label).toBe(t("ctx.copyRaw"));
    }
  },
);

it.each(["detail", "stream"] as const)(
  "checks an unknown result before explicit repeat consent in %s",
  async (where) => {
    const { host, t, turnId } = await mount("en", undefined, { status: "unknown", detail: where === "detail" });
    const check = await screen.findByRole("button", { name: t("companion.failure.checkStatus") });
    expect(screen.queryByRole("button", { name: t("common.retry") })).toBeNull();
    expect(screen.queryByRole("button", { name: t("companion.failure.editResend") })).toBeNull();
    const send = vi.spyOn(host, "command").mockImplementation(async (type) =>
      type === "companion.turn.check"
        ? {
            ...accepted,
            commandId: "check-id",
            result: { turnId: turnId!, status: "unknown", checkedCompanionId: companionId },
          }
        : accepted,
    );
    fireEvent.click(check);
    const decisions = () => send.mock.calls.filter(([type]) => type !== "companion.markRead");
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain(t("companion.failure.unknownBody"));
    expect(decisions()).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole("button", { name: t("common.cancel") }));
    await waitFor(() => expect(check.hasAttribute("disabled")).toBe(false));
    expect(decisions()).toHaveLength(1);
    fireEvent.click(check);
    const again = await screen.findByRole("dialog");
    fireEvent.click(within(again).getByRole("button", { name: t("companion.failure.action.retry") }));
    await waitFor(() => expect(decisions()).toHaveLength(3));
    expect(decisions()).toEqual([
      ["companion.turn.check", { companionId, turnId }, undefined],
      ["companion.turn.check", { companionId, turnId }, undefined],
      ["companion.turn.retry", { companionId, turnId, confirmedCheckId: "check-id" }, undefined],
    ]);
  },
);

it.each(["completed", "stale", "wrong companion", "already retried", "rejected", "lost"] as const)(
  "does not offer to repeat after a %s check",
  async (scenario) => {
    const { host, t, turnId, toast } = await mount("en", undefined, { status: "unknown", detail: true });
    const check = await screen.findByRole("button", { name: t("companion.failure.checkStatus") });
    const send = vi.spyOn(host, "command").mockImplementation(async () => {
      if (scenario === "lost") throw new CommandOutcomeUnknownError("unknown", null);
      if (scenario === "rejected") return rejected;
      return {
        ...accepted,
        result: {
          turnId: scenario === "stale" ? "another" : turnId!,
          checkedCompanionId: scenario === "wrong companion" ? "another" : companionId,
          status: scenario === "completed" ? "completed" : "unknown",
          ...(scenario === "already retried" ? { retryTurnId: "successor" } : {}),
        },
      };
    });
    fireEvent.click(check);
    await waitFor(() => expect(toast).toHaveBeenCalled());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(send.mock.calls.filter(([type]) => type !== "companion.markRead")).toEqual([
      ["companion.turn.check", { companionId, turnId }, undefined],
    ]);
  },
);

it.each(["en", "zh-CN"] as const)("omits an automatic slug and shows the Host-assigned value in %s", async (locale) => {
  const { host, t } = await mount(locale);
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  const input = await screen.findByLabelText<HTMLInputElement>(t("companion.create.name"));
  expect(input.value).toBe("Ramulus 2");
  expect(screen.queryByLabelText(t("companion.create.slug"))).toBeNull();
  expect(screen.queryByText(t("companion.dir.collision"))).toBeNull();
  expect(document.body.textContent).not.toContain("<companionDir>");
  fireEvent.click(screen.getByRole("button", { name: t("companion.wizard.next") }));
  expect(screen.getByText(t("perm.full"))).toBeTruthy();
  expect(screen.getByText(t("companion.wsPolicy.all_workspaces"))).toBeTruthy();
  expect(screen.getByText(t("companion.create.managed"))).toBeTruthy();
  const command = vi
    .spyOn(host, "command")
    .mockResolvedValue({ ...accepted, result: { companionId: "new", slug: "ramulus-2" } });
  fireEvent.click(screen.getByRole("button", { name: t("companion.create.finish") }));
  await screen.findByText(/ramulus-2/);
  expect(command.mock.calls[0]?.[0]).toBe("companion.create");
  expect(command.mock.calls[0]?.[1]).toMatchObject({ name: "Ramulus 2", workspacePath: null });
  expect(command.mock.calls[0]?.[1]).not.toHaveProperty("slug");
});

it("submits an explicit slug and keeps the wizard open on a conflict", async () => {
  const { host, t } = await mount("zh-CN");
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  fireEvent.click(await screen.findByText(t("companion.create.more")));
  const input = await screen.findByLabelText<HTMLInputElement>(t("companion.create.slug"));
  expect(input.placeholder).toBe(t("host.path.auto"));
  fireEvent.change(input, { target: { value: "---" } });
  expect(input.getAttribute("aria-invalid")).toBe("true");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: t("companion.wizard.next") }).disabled).toBe(true);
  fireEvent.change(input, { target: { value: "Ramulus" } });
  fireEvent.click(screen.getByRole("button", { name: t("companion.wizard.next") }));
  const command = vi
    .spyOn(host, "command")
    .mockResolvedValue({ ...rejected, error: { code: "conflict", message: "Taken" } });
  fireEvent.click(screen.getByRole("button", { name: t("companion.create.finish") }));
  await screen.findByText(t("companion.create.slugTaken", { slug: "ramulus" }));
  expect(command.mock.calls[0]?.[1]).toMatchObject({ slug: "ramulus" });
  expect(screen.getByRole("button", { name: t("companion.create.finish") })).toBeTruthy();
});

it("shows the effective executor limit independently of workspace scope and grants", async () => {
  const { host, t } = await mount("zh-CN");
  const defaults = host.getState().companionDefaults;
  const executor = host.getState().executors[0];
  const config = await host.loadCompanionConfig?.(companionId);
  if (!defaults || !executor || !config) throw new Error("Missing Companion fixture");
  for (const [policy, label] of [
    ["all_workspaces", "所有工作区"],
    ["readonly_all", "所有工作区默认只读"],
    ["deny_all", "仅指定工作区"],
  ] as const) {
    const access = resolveCompanionAccess(
      t,
      { ...defaults, defaultWorkspacePolicy: policy, mainExecutor: executor.id, permissionMode: "full" },
      [{ ...executor, capabilities: { ...executor.capabilities, permissionModes: ["read-only"] } }],
      { ...config, permissionMode: null },
    );
    expect(access.requestedMode).toBe("full");
    expect(access.effectiveMode).toBe("read-only");
    expect(access.inheritedMode).toBe("read-only");
    expect(access.adjustment).toBe(
      t("companion.access.adjusted", { requested: t("perm.full"), effective: t("perm.read-only") }),
    );
    expect(access.workspaceLabel).toBe(`${label} · ${t("companion.wsAccess.overrideCount", { n: 2 })}`);
  }
});

it("preserves a chosen look and notification pace when switching roles", async () => {
  const { host, t } = await mount("en");
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  fireEvent.click(await screen.findByRole("radio", { name: /^Custom/ }));
  fireEvent.click(await screen.findByRole("button", { name: "Shiba" }));
  fireEvent.click(screen.getByRole("button", { name: t("companion.cfg.pace.all") }));
  fireEvent.click(screen.getByRole("radio", { name: /Code review/ }));
  expect(screen.getByRole("button", { name: "Shiba", pressed: true })).toBeTruthy();
  expect(screen.getByRole("button", { name: t("companion.cfg.pace.all"), pressed: true })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: t("companion.wizard.next") }));
  const command = vi.spyOn(host, "command").mockResolvedValue(accepted);
  fireEvent.click(screen.getByRole("button", { name: t("companion.create.finish") }));
  expect(command.mock.calls[0]?.[1]).toMatchObject({
    appearance: { speciesId: "shiba" },
    paceOverride: "all",
    persona: { rules: [t("companion.template.reviewer.rule1"), t("companion.template.reviewer.rule2")] },
  });
});

it("keeps an explicit name and read-only access when the executor returns to inheritance", async () => {
  const { host, t } = await mount("en");
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  const input = await screen.findByLabelText<HTMLInputElement>(t("companion.create.name"));
  fireEvent.change(input, { target: { value: "Ramulus" } });
  expect(screen.getByRole("button", { name: /Ramulus 2/ })).toBeTruthy();
  fireEvent.change(input, { target: { value: "Patch reviewer" } });
  fireEvent.click(screen.getByRole("radio", { name: /Code review/ }));
  expect(input.value).toBe("Patch reviewer");
  fireEvent.click(screen.getByText(t("companion.create.more")));
  const main = await screen.findByRole("group", { name: t("companion.cfg.mainExec") });
  fireEvent.click(await within(main).findByRole("button", { name: /GPT-5-Codex/ }));
  fireEvent.click(await screen.findByRole("button", { name: /^Switch model/ }));
  fireEvent.click(await screen.findByRole("menuitemradio", { name: /^GPT-5 gpt-5$/i }));
  const reset = await within(main).findByRole("button", { name: t("set.companion.inheritHost") });
  fireEvent.click(screen.getByRole("button", { name: t("perm.read-only") }));
  fireEvent.click(reset);
  await waitFor(() => expect(reset.isConnected).toBe(false));
  expect(screen.getByRole("button", { name: t("perm.read-only"), pressed: true })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: t("companion.wizard.next") }));
  expect(screen.getByText(t("perm.read-only"))).toBeTruthy();
  const command = vi.spyOn(host, "command").mockResolvedValue(accepted);
  fireEvent.click(screen.getByRole("button", { name: t("companion.create.finish") }));
  expect(command.mock.calls[0]?.[1]).toMatchObject({ name: "Patch reviewer", permissionMode: "read-only" });
  expect(command.mock.calls[0]?.[1]).not.toHaveProperty("mainExec");
});

it("shows the inherited value before creating and only reports a folder collision after Host rejection", async () => {
  const { host, t } = await mount("zh-CN");
  fireEvent.click(screen.getByRole("button", { name: "Open" }));
  fireEvent.click(await screen.findByRole("button", { name: t("perm.read-only") }));
  fireEvent.click(screen.getByRole("button", { name: t("companion.access.inherit", { mode: t("perm.full") }) }));
  expect(screen.getByRole("button", { name: t("perm.full"), pressed: true })).toBeTruthy();
  fireEvent.click(screen.getByText(t("companion.create.more")));
  fireEvent.click(await screen.findByRole("radio", { name: t("companion.dir.customMode") }));
  expect(screen.getByText(t("companion.create.folderWrites"))).toBeTruthy();
  expect(screen.queryByText(t("companion.dir.collision"))).toBeNull();
  const next = screen.getByRole<HTMLButtonElement>("button", { name: t("companion.wizard.next") });
  expect(next.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText(t("companion.dir.path")), { target: { value: "/demo" } });
  fireEvent.click(next);
  expect(screen.getByText(t("perm.full"))).toBeTruthy();
  const command = vi
    .spyOn(host, "command")
    .mockResolvedValue({ ...rejected, error: { code: "path_collision", message: "Conflict" } });
  fireEvent.click(screen.getByRole("button", { name: t("companion.create.finish") }));
  await screen.findByText(t("companion.dir.collision"));
  expect(command.mock.calls[0]?.[1]).toMatchObject({ workspacePath: "/demo" });
  expect(command.mock.calls[0]?.[1]).not.toHaveProperty("permissionMode");
  fireEvent.click(screen.getByRole("button", { name: t("companion.wizard.prev") }));
  expect(screen.getByLabelText<HTMLInputElement>(t("companion.dir.path")).value).toBe("/demo");
});

it("confirms both paths to Full access and keeps read-only on cancellation", async () => {
  const { host, t } = await mount("en", undefined, "once");
  fireEvent.click(await screen.findByRole("button", { name: t("companion.cfg.executors") }));
  const group = await screen.findByRole("radiogroup", { name: t("companion.cfg.permission") });
  const command = vi.spyOn(host, "command");
  const restore = screen.getByRole("button", { name: t("companion.access.inherit", { mode: t("perm.full") }) });
  for (const action of [within(group).getByRole("radio", { name: /Full access/ }), restore]) {
    fireEvent.click(action);
    const dialog = await screen.findByRole("dialog", { name: t("perm.fullConfirmTitle") });
    fireEvent.click(within(dialog).getByRole("button", { name: t("common.cancel") }));
    await waitFor(() => expect(dialog.isConnected).toBe(false));
    expect(command).not.toHaveBeenCalled();
    expect(within(group).getByRole("radio", { name: /Read-only/, checked: true })).toBeTruthy();
  }
  fireEvent.click(restore);
  fireEvent.click(await screen.findByRole("button", { name: t("perm.fullConfirmOk") }));
  const mode = () => host.getState().companionConfigs?.[companionId]?.permissionMode;
  await waitFor(() => expect(mode()).toBeNull());
  const restrict = within(group).getByRole<HTMLButtonElement>("radio", { name: /Read-only/ });
  await waitFor(() => expect(restrict.disabled).toBe(false));
  fireEvent.click(restrict);
  await waitFor(() => expect(mode()).toBe("read-only"));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("honors a Host preference to skip confirmation for inherited Full access", async () => {
  const { host, t } = await mount("zh-CN", undefined, "never");
  fireEvent.click(await screen.findByRole("button", { name: t("companion.cfg.executors") }));
  fireEvent.click(await screen.findByRole("button", { name: t("companion.access.inherit", { mode: t("perm.full") }) }));
  await waitFor(() => expect(host.getState().companionConfigs?.[companionId]?.permissionMode).toBeNull());
  expect(screen.queryByRole("dialog")).toBeNull();
});
