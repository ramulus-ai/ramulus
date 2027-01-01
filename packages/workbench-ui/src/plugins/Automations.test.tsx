import type { HostStore } from "@ramulus/client";
import type { PluginInstallation, PluginTurnHookRequest } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { OverlayLayer, OverlayProvider } from "../ui/overlays.tsx";
import { Automations } from "./Automations.tsx";
import type { PluginTarget } from "./connection.ts";

afterEach(cleanup);

const item: PluginInstallation = {
  workspaceId: "ws",
  installationId: "builtin-changes-ranking",
  digest: "a".repeat(64),
  generation: 2,
  actions: ["count"],
  origin: "builtin",
  title: "plugins.ranking",
  status: "active",
};
const support = { turnEnd: true, scheduleSuccess: true, actionIds: ["count"] };
const fixture = {
  installationId: item.installationId,
  generation: item.generation,
  origin: item.origin,
  title: item.title,
  workspaceId: "ws",
  digest: item.digest,
  actionId: "count",
  trigger: "turn-end",
  executor: "pi",
  agentId: "local",
  input: { staged: true },
  maxRuns: 2,
  hours: 1,
  expiresAt: Date.now() + 3600000,
};
const binding = { ...fixture, authorizationId: "grant", remaining: 1, status: "armed", last: { runId: "last" } };
const review = {
  ...fixture,
  handle: "handle",
  requestDigest: "d".repeat(64),
  replacing: null,
  confirmBefore: Date.now() + 120000,
};

function setup(options: { hooks?: unknown[]; privateAction?: boolean; patch?: Record<string, unknown> } = {}) {
  const agents = [
    { id: "local", workspaceId: "ws", title: "Recent chat", executor: "pi" },
    { id: "other", workspaceId: "peer/ws", title: "Cross-host chat" },
    { id: "delegate", workspaceId: "ws", title: "Child chat", parentId: "local" },
  ];
  const plan = {
    workspaceId: "ws",
    id: "sched",
    target: { kind: "agent" },
    deletedAt: null,
    enabled: true,
    executionAuthorized: true,
    title: "Daily report",
    cadence: { kind: "hourly", minute: 5 },
    timeZone: "UTC",
  };
  const state = {
    agents,
    schedules: [
      plan,
      { ...plan, id: "disabled", title: "Disabled", enabled: false },
      { ...plan, id: "forbidden", title: "Unauthorized", executionAuthorized: false },
    ],
  };
  const store = { getState: () => state, subscribe: () => () => {} } as unknown as HostStore;
  const installation: PluginInstallation = options.privateAction
    ? { ...item, installationId: "script", origin: "private", title: "Script" }
    : item;
  const action = {
    id: "count",
    uses: ["workspace.changes.read"],
    optionalUses: [],
    effects: ["read"],
    input: {
      kind: "object",
      properties: {
        staged: { kind: "boolean" },
        ...(options.privateAction
          ? { limit: { kind: "integer", min: 2, max: 5 }, area: { kind: "enum", values: ["staged", "all"] } }
          : {}),
      },
    },
  };
  const turnHooks = vi.fn().mockResolvedValue(options.hooks ?? []);
  const automations = vi.fn().mockResolvedValue([]);
  const run = vi
    .fn()
    .mockResolvedValue({ ...fixture, runId: "last", status: "succeeded", mode: "read", seq: 8, result: { total: 3 } });
  const describe = vi.fn().mockResolvedValue({ installation, action });
  const reviewTurnHook = vi.fn(async (_ws: string, request: PluginTurnHookRequest) => ({
    ...review,
    ...request,
    ...options.patch,
  }));
  const reviewAutomation = vi.fn(async (_ws: string, request: Record<string, unknown>) => ({
    ...review,
    ...request,
    origin: "private",
    title: "Script",
    trigger: "automatic-success",
    scheduleRevision: 1,
    scheduleTitle: plan.title,
    cadence: plan.cadence,
    timeZone: "UTC",
    missedPolicy: "skip",
  }));
  const command = vi.fn(async (_type: string, _input: unknown, commandId: string) => ({
    commandId,
    status: "accepted",
    result: { authorizationId: "grant" },
  }));
  const ctrl = new AbortController();
  const change = new AbortController();
  const target = {
    id: "test",
    operator: true,
    online: true,
    workspaceId: "ws",
    address: "ws",
    workspaceName: "Studio",
    session: ctrl.signal,
    api: {
      session: ctrl.signal,
      turnHooks,
      automations,
      reviewTurnHook,
      reviewAutomation,
      run,
      describe,
      async *events(_ws: string, seq: number, signal: AbortSignal) {
        yield { seq, events: [], reset: false };
        await Promise.race([
          new Promise((resolve) => change.signal.addEventListener("abort", resolve, { once: true })),
          new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true })),
        ]);
        if (signal.aborted) return;
        yield {
          seq: seq + 1,
          events: [{ type: "plugin.installation.changed", resourceId: installation.installationId }],
          reset: false,
        };
        if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      },
    },
    client: { command },
  } as unknown as PluginTarget;
  const view = render(
    <I18nProvider i18n={createI18n("en")}>
      <HostProvider store={store}>
        <ShellContext.Provider value={{ platform: {} } as ShellApi}>
          <OverlayProvider>
            <Automations target={target} item={installation} support={support} seq={1} />
            <OverlayLayer />
          </OverlayProvider>
        </ShellContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );
  const click = async (name: string) => fireEvent.click(await view.findByText(name));
  const open = async () => {
    await click("Automatic runs");
    await click("Add trigger");
  };
  const turn = async () => {
    await open();
    await click("Recent chat");
    await click("Continue");
    await view.findByRole("switch");
  };
  return {
    view,
    click,
    open,
    turn,
    ctrl,
    change,
    turnHooks,
    automations,
    run,
    describe,
    reviewTurnHook,
    reviewAutomation,
    command,
  };
}

it("defers all reads until expanded and requires a separate confirmation for a specific chat and input", async () => {
  const s = setup();
  expect(s.turnHooks).not.toHaveBeenCalled();
  expect(s.automations).not.toHaveBeenCalled();
  await s.open();
  expect(s.view.queryByText(/Cross-host chat|Child chat/)).toBeNull();
  expect(s.describe).not.toHaveBeenCalled();
  await s.click("Recent chat");
  await s.click("Continue");
  fireEvent.click(await s.view.findByRole("switch", { name: "Count only staged changes" }));
  const limit = s.view.getByLabelText("Maximum runs");
  fireEvent.change(limit, { target: { value: "25" } });
  expect((s.view.getByRole("button", { name: /Review automatic runs/ }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(limit, { target: { value: "2" } });
  fireEvent.change(s.view.getByLabelText("Valid for (hours)"), { target: { value: "1" } });
  await s.click("Review automatic runs");
  const allow = await s.view.findByText("Allow automatic runs");
  expect(s.command).not.toHaveBeenCalled();
  expect(s.reviewTurnHook).toHaveBeenCalledExactlyOnceWith(
    "ws",
    {
      installationId: item.installationId,
      actionId: "count",
      agentId: "local",
      input: { staged: true },
      maxRuns: 2,
      hours: 1,
    },
    expect.any(AbortSignal),
  );
  s.turnHooks.mockResolvedValue([binding]);
  fireEvent.click(allow);
  expect(await s.view.findByText("1 run left", { exact: false })).toBeTruthy();
  expect(s.command).toHaveBeenCalledExactlyOnceWith(
    "plugin.hook.approve",
    { workspaceId: "ws", handle: "handle", requestDigest: review.requestDigest },
    expect.any(String),
  );
});

it("shows only enabled, authorized schedules and derives bounded controls from the installed private action", async () => {
  const s = setup({ privateAction: true });
  await s.open();
  await s.click("After a scheduled run succeeds");
  expect(s.view.queryByText(/Disabled|Unauthorized/)).toBeNull();
  await s.click("Daily report");
  await s.click("Continue");
  const limit = await s.view.findByLabelText("limit");
  expect((limit as HTMLInputElement).value).toBe("2");
  fireEvent.change(limit, { target: { value: "4" } });
  await s.click("Review automatic runs");
  await s.click("Allow automatic runs");
  expect(s.reviewAutomation).toHaveBeenCalledExactlyOnceWith(
    "ws",
    {
      installationId: "script",
      actionId: "count",
      scheduleId: "sched",
      input: { staged: false, area: "staged", limit: 4 },
      maxRuns: 1,
      hours: 24,
    },
    expect.any(AbortSignal),
  );
  expect(s.command).toHaveBeenCalledExactlyOnceWith(
    "plugin.automation.approve",
    { workspaceId: "ws", handle: "handle", requestDigest: review.requestDigest },
    expect.any(String),
  );
});

it.each([{ generation: 3 }, { replacing: "new-grant" }])(
  "blocks a changed review %o before dispatch",
  async (patch) => {
    const s = setup({ patch });
    await s.turn();
    await s.click("Review automatic runs");
    await waitFor(() => expect(s.view.container.ownerDocument.querySelector(".plugin-problem")).toBeTruthy());
    expect(s.view.queryByText("Allow automatic runs")).toBeNull();
    expect(s.command).not.toHaveBeenCalled();
  },
);

it("identifies a superseded installation and closes the pending review when the session ends", async () => {
  const s = setup({
    hooks: [{ ...binding, installationId: "other", origin: "private", title: "Old action" }],
    patch: { replacing: "grant" },
  });
  await s.turn();
  await s.click("Review automatic runs");
  expect(await s.view.findByText("Replace automatic runs")).toBeTruthy();
  expect(s.view.getByText("Old action")).toBeTruthy();
  act(() => s.ctrl.abort());
  await waitFor(() => expect(s.view.queryByText("Replace automatic runs")).toBeNull());
  expect(s.command).not.toHaveBeenCalled();
});

it("reads only an expanded last result and removes the grant after confirmation", async () => {
  const s = setup({ hooks: [binding] });
  await s.click("Automatic runs");
  const result = await s.view.findByText("Last result");
  expect(s.run).not.toHaveBeenCalled();
  fireEvent.click(result);
  expect(await s.view.findByText("3 changes in total")).toBeTruthy();
  await s.click("Remove automatic runs");
  expect(s.command).not.toHaveBeenCalled();
  s.turnHooks.mockResolvedValue([]);
  await s.click("Confirm");
  expect(await s.view.findByText(/No automatic runs set up yet/)).toBeTruthy();
  expect(s.command).toHaveBeenCalledExactlyOnceWith(
    "plugin.hook.revoke",
    { workspaceId: "ws", authorizationId: "grant" },
    expect.any(String),
  );
});

it("invalidates the open confirmation on a remote revocation and can review again without closing", async () => {
  const patch: { replacing: string | null } = { replacing: "grant" };
  const s = setup({ hooks: [{ ...binding, installationId: "other", origin: "private", title: "Old action" }], patch });
  await s.turn();
  await s.click("Review automatic runs");
  const replace = await s.view.findByText("Replace automatic runs");
  s.turnHooks.mockResolvedValue([]);
  patch.replacing = null;
  s.change.abort();
  await s.view.findByText(/The action or its scope changed/);
  expect((replace.closest("button") as HTMLButtonElement).disabled).toBe(true);
  await s.click("Back");
  await s.click("Review automatic runs");
  expect(await s.view.findByText("Allow automatic runs")).toBeTruthy();
  expect(s.view.queryByText("Old action")).toBeNull();
  expect(s.command).not.toHaveBeenCalled();
});

it.each(["expired", "deleted"])(
  "drops prior results on collapse and presents a recovery hint for a %s run",
  async (state) => {
    const s = setup({ hooks: [binding] });
    await s.click("Automatic runs");
    await s.click("Last result");
    await s.view.findByText("3 changes in total");
    await s.click("Last result");
    await waitFor(() => expect(s.view.queryByText("3 changes in total")).toBeNull());
    if (state === "expired")
      s.run.mockResolvedValueOnce({
        ...fixture,
        runId: "last",
        status: "succeeded",
        mode: "read",
        seq: 9,
        diagnostic: { code: "stale_frame" },
      });
    else s.run.mockRejectedValueOnce(Object.assign(new Error("not_found"), { status: 404 }));
    await s.click("Last result");
    expect(await s.view.findByText(/This result is no longer available/)).toBeTruthy();
    expect(s.view.queryByText("3 changes in total")).toBeNull();
    expect(s.command).not.toHaveBeenCalled();
  },
);
