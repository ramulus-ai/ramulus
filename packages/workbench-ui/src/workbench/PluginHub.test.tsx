import { PLUGIN_HOME, type PluginCatalog, type PluginInstallation, type PluginRun } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import * as channel from "../plugins/channel.ts";
import * as connection from "../plugins/connection.ts";
import * as pinned from "../plugins/PinnedChangeView.tsx";
import { replyAction } from "../plugins/ReplyPlugins.tsx";
import { rememberTextAction, textActions } from "../plugins/text-actions.ts";
import { invoke, openPlugin } from "../plugins/WorkspacePlugins.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, type Overlays } from "../ui/overlays.tsx";
import * as actions from "./actions.tsx";
import { PluginHub } from "./PluginHub.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function setup({
  store = false,
  remote = false,
  paused = false,
  offline = false,
  operator = true,
  workspaceId = "w",
  scripts = true,
  scriptLoader = false,
} = {}) {
  const capabilities = vi.fn(async () => ({
    entries: scripts ? ["script", "toolRef"] : ["builtin"],
    features: [],
    capabilities: [],
  }));
  const command = vi.fn();
  const target = {
    id: "local",
    address: workspaceId,
    sourceHost: { hostId: "host", dataEpoch: "epoch" },
    workspaceId,
    workspaceName: remote ? "Garden" : undefined,
    online: !offline,
    operator,
    scriptLoader,
    session: new AbortController().signal,
    editingSession: new AbortController().signal,
    api: { capabilities },
    client: { command },
  } as unknown as connection.PluginTarget;
  const scope = vi.spyOn(connection, "usePluginTarget").mockReturnValue(target);
  vi.spyOn(channel, "storeBuild", "get").mockReturnValue(store);
  vi.spyOn(channel, "remotePluginBuild", "get").mockReturnValue(remote);
  vi.spyOn(pinned, "PinChangeView").mockReturnValue(null);
  const data: PluginCatalog = {
    seq: 1,
    cursor: null,
    items: [],
    canManage: true,
    safeMode: { enabled: paused, revision: 2 },
  };
  const refresh = vi.fn();
  vi.spyOn(connection, "usePluginProjection").mockReturnValue({ data, offline, refresh });
  const openTab = vi.fn();
  const ui = createUiStore(null);
  const api = { platform: {}, openTab, ui } as unknown as ShellApi;
  const element = () => (
    <I18nProvider i18n={createI18n("en")}>
      <UiContext.Provider value={ui}>
        <ShellContext.Provider value={api}>
          <OverlayProvider>
            <PluginHub workspaceId={workspaceId} hostPicker="Garden" />
            <OverlayLayer />
          </OverlayProvider>
        </ShellContext.Provider>
      </UiContext.Provider>
    </I18nProvider>
  );
  const view = render(element());
  return {
    view,
    data,
    api,
    command,
    openTab,
    capabilities,
    refresh,
    scope,
    target,
    redraw: () => view.rerender(element()),
  };
}

const panel: PluginInstallation = {
  workspaceId: "w",
  installationId: "panel",
  generation: 2,
  digest: "a".repeat(64),
  title: "Weekly",
  status: "active",
  origin: "private",
  entry: "script",
  view: "open",
  actions: ["open"],
};

function sharedPanel(changes: Partial<PluginRun> = {}) {
  const ctx = setup({ store: true, remote: true, operator: false });
  const { data, command, target, refresh, redraw } = ctx;
  const run: PluginRun = {
    runId: "r",
    workspaceId: "w",
    installationId: "panel",
    generation: 2,
    actionId: "open",
    mode: "read",
    status: "succeeded",
    frame: {
      protocol: 1,
      instance: "r",
      generation: changes.generation ?? 2,
      revision: 1,
      root: {
        kind: "panel",
        title: "Summary",
        key: "root",
        children: [{ kind: "text", key: "headline", text: "Shared result" }],
      },
    },
    ...changes,
  };
  command.mockImplementation(async (_type, _input, commandId) => ({
    commandId,
    status: "accepted",
    result: { runId: "r", viewLease: "lease" },
  }));
  vi.mocked(connection.usePluginProjection).mockImplementation((_target, key) => ({
    offline: false,
    refresh,
    data: key === "list" ? data : { target, run, seq: 2 },
  }));
  data.items = [panel];
  redraw();
  return ctx;
}

it("opens a paired panel once, drops it on access changes and never exposes authoring or callback controls", async () => {
  const { view, data, command, capabilities } = sharedPanel();
  expect(view.getByText("Shared · Read-only · Garden")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Open · Weekly" }));
  expect(await view.findByText("Shared result")).toBeTruthy();
  expect(command).toHaveBeenCalledExactlyOnceWith(
    "plugin.invoke",
    {
      workspaceId: "w",
      installationId: "panel",
      generation: 2,
      actionId: "open",
      input: {},
      resourceRefs: [],
    },
    expect.any(String),
  );
  expect(capabilities).not.toHaveBeenCalled();
  expect(view.queryByRole("switch")).toBeNull();
  expect(view.queryByRole("textbox")).toBeNull();
  expect(view.queryByText(/Refresh|My drafts|Private script/)).toBeNull();
  const dialog = vi.mocked(connection.usePluginProjection).mock.calls.findLast(([, key]) => key === "list");
  await act(async () => {
    dialog?.[3](
      {
        seq: 3,
        reset: false,
        events: [
          {
            seq: 3,
            type: "plugin.access.changed",
            workspaceId: "w",
            status: "revoked",
            resourceId: "workspace",
            revision: 2,
          },
        ],
      },
      data,
    );
  });
  expect(view.queryByText("Shared result")).toBeNull();
  expect(view.getByText("This shared view has expired.")).toBeTruthy();
  const back = view.getByRole("button", { name: "Back to plugins" });
  expect(back.closest(".plugin-dialog > .plugin-line")).toBeTruthy();
  fireEvent.click(back);
  expect(view.queryByText("This shared view has expired.")).toBeNull();
  expect(command).toHaveBeenLastCalledWith(
    "plugin.view.release",
    { workspaceId: "w", runId: "r", lease: "lease" },
    expect.any(String),
  );
  expect(command).toHaveBeenCalledTimes(2);
});

it.each([{ installationId: "other" }, { generation: 3 }])(
  "rejects a panel result for another installation or version %j",
  async (changes) => {
    const { view } = sharedPanel(changes);
    fireEvent.click(view.getByRole("button", { name: "Open · Weekly" }));
    expect(await view.findByText(/scope changed/)).toBeTruthy();
    expect(view.queryByText("Shared result")).toBeNull();
  },
);

it("only offers projected shared panels for real workspaces and rejects inputs before selecting any resources", async () => {
  const { view, data, redraw, target, command } = setup({ store: true, remote: true, operator: false });
  expect(view.getAllByText(/No panels shared for Garden/)).toHaveLength(1);
  data.items = [
    { ...panel, actions: ["open", "send"] },
    { ...panel, workspaceId: "other" },
  ];
  redraw();
  expect(view.queryByText("Weekly")).toBeNull();
  await expect(invoke(target, panel, ["work.txt"])).rejects.toThrow("unsupported_channel");
  await expect(invoke(target, panel, undefined, "open", { query: "work" })).rejects.toThrow("unsupported_channel");
  await expect(invoke(target, panel, undefined, "open", {}, "handle")).rejects.toThrow("unsupported_channel");
  expect(command).not.toHaveBeenCalled();
});

it("keeps an ordinary store build on the built-in catalog even if a private panel is returned", async () => {
  const { view, data, redraw, target, command } = setup({ store: true, operator: false });
  data.items = [panel];
  data.cursor = "panel";
  redraw();
  expect(view.queryByText("Weekly")).toBeNull();
  expect(view.queryByRole("button", { name: "Load more" })).toBeNull();
  expect(view.getByText("Only built-in plugins are available here.")).toBeTruthy();
  await expect(invoke(target, panel)).rejects.toThrow("unsupported_channel");
  expect(command).not.toHaveBeenCalled();
});

it("lets a paired Nightly reader request another batch without exposing authoring", () => {
  const { view, data, redraw } = setup({ store: true, remote: true, operator: false });
  data.items = [panel];
  data.canManage = false;
  data.cursor = "panel";
  redraw();
  const more = view.getByRole("button", { name: "Load more" });
  fireEvent.click(more);
  expect(more.hasAttribute("disabled")).toBe(true);
  expect(view.queryByRole("switch")).toBeNull();
});

it("keeps the next batch reachable when a search has no loaded matches", () => {
  const { view, data, redraw } = setup();
  data.cursor = "last";
  data.retained = Array.from({ length: 5 }, (_, index) => retainedCopy(String(index).padStart(8, "0")));
  redraw();
  fireEvent.change(view.getByRole("searchbox"), { target: { value: "not yet loaded" } });
  const more = view.getByRole("button", { name: "Load more" });
  fireEvent.click(more);
  expect(more.hasAttribute("disabled")).toBe(true);
});

it("keeps the experimental catalog useful on a Host without script support", async () => {
  const { view, capabilities, command } = setup({ scripts: false });
  expect(view.getByText("Experimental")).toBeTruthy();
  expect(await view.findByText("Only built-in plugins are available here.")).toBeTruthy();
  expect(view.queryByText("Refresh")).toBeNull();
  for (const label of ["Discover", "My drafts", "Use a template", "Create a plugin with an Agent"]) {
    expect(view.queryByText(label)).toBeNull();
  }
  expect(view.queryByRole("textbox")).toBeNull();
  expect(view.queryByRole("button", { name: "Safe mode" })).toBeNull();
  expect(command).not.toHaveBeenCalled();
  expect(capabilities).toHaveBeenCalledOnce();
});

it("keeps Refresh through a failed check and a built-in-only cooldown without replaying commands", async () => {
  const { view, capabilities, command, refresh, data, redraw } = setup({ scripts: false, scriptLoader: true });
  const retry = () => view.findByRole("button", { name: "Refresh" });
  expect(await retry()).toBeTruthy();
  expect(view.queryByText("Use a template")).toBeNull();
  capabilities.mockRejectedValueOnce(new Error("timeout"));
  fireEvent.click(await retry());
  await retry();
  expect(refresh).not.toHaveBeenCalled();
  fireEvent.click(await retry());
  await retry();
  expect(view.queryByText("Only built-in plugins are available here.")).toBeNull();
  data.items = [{ ...copy("copy-00001111", "Finch"), unavailable: "isolation_unavailable" }];
  redraw();
  capabilities.mockResolvedValueOnce({ entries: ["builtin", "script"], features: [], capabilities: [] });
  fireEvent.click(await retry());
  expect(await view.findByText("Use a template")).toBeTruthy();
  expect(view.queryByText("Refresh")).toBeNull();
  expect(refresh).toHaveBeenCalledOnce();
  expect(capabilities).toHaveBeenCalledTimes(4);
  expect(command).not.toHaveBeenCalled();
});

it("does not offer a runtime check to a paired device", async () => {
  const { view } = setup({ operator: false, scripts: false, scriptLoader: true });
  expect(await view.findByText("Only built-in plugins are available here.")).toBeTruthy();
  expect(view.queryByText("Refresh")).toBeNull();
});

it("keeps management available without a workspace and omits the Agent action", async () => {
  const { view, command } = setup({ workspaceId: PLUGIN_HOME });
  expect(await view.findByText("Use a template")).toBeTruthy();
  expect(view.getByText("My drafts")).toBeTruthy();
  expect(view.queryByRole("textbox")).toBeNull();
  expect(view.queryByText(PLUGIN_HOME)).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it("carries an idea to a new editable Agent draft for this workspace without sending it", async () => {
  const create = vi.spyOn(actions, "openAgentDraftWithContext").mockReturnValue("new:w:plugin");
  vi.spyOn(actions, "focusComposerForTarget").mockImplementation(() => {});
  const { view, api, command, openTab } = setup();
  fireEvent.change(await view.findByRole("textbox"), { target: { value: "  Sort my notes  " } });
  fireEvent.click(view.getByRole("button", { name: "Continue in a new conversation" }));
  expect(create).toHaveBeenCalledExactlyOnceWith(
    api,
    "w",
    expect.stringMatching(/ramulus-plugin.*\nSort my notes$/),
    undefined,
    { stayInPlace: true, forceNew: true, pluginCreation: { hostId: "host", dataEpoch: "epoch" } },
  );
  expect(openTab).toHaveBeenCalledExactlyOnceWith("new:w:plugin", { dest: "workbench", forceWorkspace: true });
  expect(view.queryByDisplayValue("  Sort my notes  ")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it("keeps an idea across navigation, clearing it on a new editing authorization", async () => {
  const { view, scope, target, redraw } = setup();
  fireEvent.change(await view.findByRole("textbox"), { target: { value: "unfinished" } });
  scope.mockReturnValue(null);
  redraw();
  expect(view.queryByRole("textbox")).toBeNull();
  expect(view.getByText("Garden")).toBeTruthy();
  scope.mockReturnValue(target);
  redraw();
  expect(view.getByDisplayValue("unfinished")).toBeTruthy();
  scope.mockReturnValue({ ...target, editingSession: new AbortController().signal });
  redraw();
  expect(view.queryByDisplayValue("unfinished")).toBeNull();
});

it("waits to load starters until requested and never installs on selection", async () => {
  const { view, command, capabilities } = setup();
  fireEvent.click(await view.findByText("Use a template"));
  expect(await view.findByRole("radio", { name: "Remove duplicate lines" })).toBeTruthy();
  expect(capabilities).toHaveBeenCalledOnce();
  fireEvent.click(view.getByText("Installed"));
  expect(view.queryByRole("radio")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it.each([{ store: true }, { paused: true }])("hides entry points for private plugins and discovery in %j", (config) => {
  const { view, capabilities } = setup({ ...config, scriptLoader: true });
  expect(view.queryByText("Refresh")).toBeNull();
  expect(view.queryByText("Discover")).toBeNull();
  expect(view.queryByText("My drafts")).toBeNull();
  expect(view.queryByText("Use a template")).toBeNull();
  expect(view.queryByRole("textbox")).toBeNull();
  expect(Boolean(view.queryByText("Leave safe mode"))).toBe(!!config.paused);
  expect(capabilities).not.toHaveBeenCalled();
});

it("disables Host actions offline, leaving the idea editable", async () => {
  const { view, data, command, scope, target, redraw } = setup();
  await view.findByRole("textbox");
  vi.mocked(connection.usePluginProjection).mockReturnValue({ data, offline: true, refresh: vi.fn() });
  scope.mockReturnValue({ ...target, online: false });
  redraw();
  expect(view.getByText("Disconnected")).toBeTruthy();
  fireEvent.change(view.getByRole("textbox"), { target: { value: "save this" } });
  expect(view.getByDisplayValue("save this")).toBeTruthy();
  for (const name of ["Safe mode", "Use a template", "Continue in a new conversation"]) {
    expect(view.getByRole("button", { name }).hasAttribute("disabled")).toBe(true);
  }
  expect(command).not.toHaveBeenCalled();
});

it("shows the access decision when the live catalog read is rejected", () => {
  const { view, redraw } = setup();
  vi.mocked(connection.usePluginProjection).mockReturnValue({
    data: null,
    offline: true,
    readFailure: "permission_denied",
    refresh: vi.fn(),
  });
  redraw();
  expect(view.getByText("This session doesn’t have permission for this action.")).toBeTruthy();
  expect(view.queryByText("Disconnected")).toBeNull();
  expect(view.queryByText("Use a template")).toBeNull();
});

it("keeps operator-only discovery and new Agent conversations out of delegated views", async () => {
  const { view } = setup({ operator: false });
  await view.findByText("My drafts");
  expect(view.queryByText("Discover")).toBeNull();
  expect(view.queryByRole("textbox")).toBeNull();
  expect(view.getByText("My drafts")).toBeTruthy();
});

function copy(installationId: string, attribution: string): PluginInstallation {
  return {
    workspaceId: "w",
    installationId,
    generation: 3,
    digest: "a".repeat(64),
    origin: "private",
    title: "Text Stamp",
    actions: ["format"],
    entry: "script",
    sourceCredit: { kind: "registry", attribution, adapted: false },
    status: "active",
  };
}

it("orders authorized text actions by the last success within this session and installation", () => {
  const { target, data } = setup();
  const first = { ...copy("copy-00001111", "Amber Finch"), textActions: [{ actionId: "format", maxBytes: 10 }] };
  const second = { ...first, installationId: "copy-11112222", installedGeneration: 1 };
  data.items = [
    first,
    second,
    { ...first, workspaceId: "other" },
    { ...second, status: "disabled" },
    { ...second, unavailableActions: ["format"] },
    { ...first, actions: ["other"] },
  ];
  rememberTextAction(target, second, "format");
  expect(textActions(target, data).map((a) => a.item.installationId)).toEqual([
    second.installationId,
    first.installationId,
  ]);
  expect(textActions({ ...target, session: new AbortController().signal }, data)[0]?.item).toBe(first);
  expect(textActions({ ...target, operator: false }, data)).toEqual([]);
  expect(textActions(target, { ...data, canManage: false })).toEqual([]);
  expect(textActions(target, { ...data, safeMode: { enabled: true, revision: 3 } })).toEqual([]);
  data.items[1] = { ...second, installedGeneration: 3 };
  expect(textActions(target, data).some((a) => a.preferred)).toBe(false);
});

function conversation() {
  const { target, data, scope, command, view: hub } = setup();
  hub.unmount();
  const dialog = vi.fn();
  const toast = vi.fn();
  const reply = {
    kind: "agent_message",
    id: "answer",
    turnId: "one",
    agentId: "a",
    streaming: false,
    text: "  Blue\\n蓝莓  ",
  };
  const turn = { id: "one", status: "completed" };
  const view = {
    status: "ready",
    cached: false,
    turns: [turn],
    items: [reply, { ...reply, id: "later", text: "Other reply" }],
  };
  const agent = { id: "a", workspaceId: "w" };
  const state = { agents: [agent], conversations: { a: view } };
  const api = { platform: {}, overlays: { dialog, toast }, host: { getState: () => state } } as unknown as ShellApi;
  const open = replyAction(api, target, "a", (key) => key);
  const show = () => (
    <I18nProvider i18n={createI18n("en")}>
      <ShellContext.Provider value={api}>
        <OverlayProvider>{dialog.mock.calls.at(-1)?.[0](vi.fn())}</OverlayProvider>
      </ShellContext.Provider>
    </I18nProvider>
  );
  const first = { ...copy("copy-00001111", "Amber Finch"), textActions: [{ actionId: "format", maxBytes: 5 }] };
  const second = { ...copy("copy-11112222", "River Fox"), textActions: [{ actionId: "format", maxBytes: 32 }] };
  data.items = [first, second];
  const trial = vi.fn(async (_workspace, request) => ({ ...request, revision: request.generation, result: "ready" }));
  Object.assign(target.api, { textTrial: trial });
  return { open, agent, reply, turn, view, dialog, toast, data, target, scope, command, trial, show };
}

it("passes only the selected bytes to the chosen copy, never opening a panel or replaying after reconnect", async () => {
  const { open, reply, dialog, command, trial, show, scope, target } = conversation();
  const run = open(reply, "蓝莓");
  expect(dialog).not.toHaveBeenCalled();
  run?.();
  const picker = render(show());
  expect(picker.queryByText(/Amber Finch/)).toBeNull(); // Six UTF-8 bytes exceed the first tool's budget.
  expect(trial).not.toHaveBeenCalled();
  fireEvent.click(picker.getByRole("button", { name: /River Fox/ }));
  picker.rerender(show());
  await waitFor(() =>
    expect(trial).toHaveBeenCalledExactlyOnceWith(
      "w",
      expect.objectContaining({
        installationId: "copy-11112222",
        actionId: "format",
        input: "蓝莓",
        generation: 3,
        safetyRevision: 2,
      }),
      expect.anything(),
    ),
  );
  expect(command).not.toHaveBeenCalled();
  expect(picker.queryByRole("button", { name: /Replace/ })).toBeNull();
  scope.mockReturnValue({ ...target, session: new AbortController().signal });
  picker.rerender(show());
  expect(picker.queryByRole("textbox")).toBeNull();
  expect(trial).toHaveBeenCalledOnce();
});

it.each(["interruption", "reset", "remote"])(
  "keeps edits until explicit resume after a same-session %s",
  async (kind) => {
    const { open, reply, show, trial, data, target } = conversation();
    if (kind === "remote") target.remoteName = "Garden";
    open(reply, "蓝莓")?.();
    const picker = render(show());
    fireEvent.click(picker.getByRole("button", { name: /River Fox/ }));
    const projection = vi.mocked(connection.usePluginProjection);
    const live = { data, offline: false, refresh: vi.fn() };
    projection.mockReturnValue({ ...live, data: null });
    picker.rerender(show());
    expect(picker.queryByRole("textbox")).toBeNull();
    projection.mockReturnValue(live);
    picker.rerender(show());
    if (kind === "remote") fireEvent.click(picker.getByRole("button", { name: /Garden/ }));
    await waitFor(() => expect(trial).toHaveBeenCalledOnce());
    fireEvent.change(picker.getByRole("textbox"), { target: { value: "edited" } });
    projection.mockReturnValue(kind === "reset" ? { ...live, data: null } : { ...live, offline: true });
    picker.rerender(show());
    projection.mockReturnValue(live);
    picker.rerender(show());
    expect(picker.getByDisplayValue("edited")).toBeTruthy();
    const resume = picker.getByRole("button", { name: kind === "remote" ? /Garden/ : "Resume preview" });
    expect(trial).toHaveBeenCalledOnce();
    fireEvent.click(resume);
    await waitFor(() => expect(trial).toHaveBeenCalledTimes(2));
    expect(trial.mock.calls.at(-1)?.[1].input).toBe("edited");
  },
);

it("keeps text local across automatic recovery until the operator resumes the restored code", async () => {
  const { open, reply, show, trial, data } = conversation();
  open(reply, "Blue")?.();
  const picker = render(show());
  fireEvent.click(picker.getByRole("button", { name: /River Fox/ }));
  picker.rerender(show());
  fireEvent.change(picker.getByRole("textbox"), { target: { value: "edited" } });
  await waitFor(() => expect(trial).toHaveBeenCalledOnce());
  const current = data.items[1]!;
  const restored = { ...current, generation: 4, restoredGeneration: 2, digest: "b".repeat(64) };
  data.items[1] = restored;
  picker.rerender(show());
  expect(picker.getByText("Automatically restored generation 2")).toBeTruthy();
  expect(picker.getByDisplayValue("edited")).toBeTruthy();
  expect(picker.queryByText("ready")).toBeNull();
  const button = picker.getByRole("button", { name: "Resume preview" });
  expect(trial).toHaveBeenCalledOnce();
  fireEvent.click(button);
  await waitFor(() => expect(trial).toHaveBeenCalledTimes(2));
  expect(trial.mock.calls.at(-1)?.[1]).toMatchObject({ input: "edited", generation: 4, digest: restored.digest });
  for (const next of [
    { ...current, generation: 4 },
    { ...restored, generation: 5 },
    { ...restored, installedGeneration: 4 },
    { ...restored, unavailableActions: ["format"] },
  ]) {
    data.items[1] = next;
    picker.rerender(show());
    expect(picker.queryByRole("textbox")).toBeNull();
  }
  data.items[1] = restored;
  data.safeMode = { enabled: false, revision: 3 };
  picker.rerender(show());
  expect(picker.queryByRole("textbox")).toBeNull();
  expect(trial).toHaveBeenCalledTimes(2);
});

it("offers a way to find plugins on the same Host and never truncates a long reply", () => {
  const { open, reply, show, data, trial } = conversation();
  reply.text = "蓝".repeat(12);
  open(reply)?.();
  const picker = render(show());
  expect(picker.getByRole("status").textContent).toContain("32");
  expect(picker.queryByRole("button")).toBeNull();
  data.items = [];
  picker.rerender(show());
  expect(picker.getByRole("button", { name: "Browse plugins" })).toBeTruthy();
  expect(trial).not.toHaveBeenCalled();
});

it("preserves the original answer, rejecting changed, cached, streaming and mismatched turns", () => {
  const { open, reply, view, agent, turn, toast, show, trial } = conversation();
  open(reply)?.();
  const picker = render(show());
  expect(picker.container.querySelector(".plugin-reply-excerpt")?.textContent).toBe(reply.text);
  reply.text = "different";
  fireEvent.click(picker.getByRole("button", { name: /River Fox/ }));
  expect(toast).toHaveBeenCalledOnce();
  expect(trial).not.toHaveBeenCalled();
  expect(open({ ...reply, turnId: "other" })).toBeUndefined();
  expect(open({ ...reply, text: "old" })).toBeUndefined();
  turn.status = "failed";
  expect(open(reply)).toBeUndefined();
  turn.status = "completed";
  reply.streaming = true;
  expect(open(reply)).toBeUndefined();
  reply.streaming = false;
  view.cached = true;
  expect(open(reply)).toBeUndefined();
  view.cached = false;
  agent.workspaceId = "other";
  expect(open(reply)).toBeUndefined();
});

it("expands the plugin identity without opening or toggling it and keeps read-only scope visible", () => {
  const { view, data, redraw, command } = setup();
  data.items = [
    {
      workspaceId: "w",
      installationId: "builtin-changes-ranking",
      generation: 1,
      digest: "a".repeat(64),
      origin: "builtin",
      title: "Ranking",
      status: "active",
      actions: ["open"],
    },
  ];
  redraw();
  const details = view.getByRole("button", { name: "Details · Ranking" });
  expect(details.getAttribute("aria-expanded")).toBe("false");
  expect(view.queryByText(/Read file names/)).toBeNull();
  fireEvent.click(view.getByText("Ranking"));
  expect(details.getAttribute("aria-expanded")).toBe("true");
  expect(view.getByRole("switch").getAttribute("aria-checked")).toBe("true");
  expect(view.getByRole("button", { name: "Open · Ranking" })).toBeTruthy();
  fireEvent.click(details);
  expect(details.getAttribute("aria-expanded")).toBe("false");
  data.canManage = false;
  redraw();
  expect(view.queryByRole("switch")).toBeNull();
  expect(view.getByText(/Read file names/)).toBeTruthy();
  expect(command).not.toHaveBeenCalled();
});

it("offers search even for two copies with different authors", () => {
  const { view, data, redraw } = setup();
  data.items = [copy("copy-00001111", "Amber Finch"), copy("copy-11112222", "River Fox")];
  redraw();
  fireEvent.change(view.getByRole("searchbox"), { target: { value: "Amber" } });
  expect(view.getByText(/Amber Finch/)).toBeTruthy();
  expect(view.queryByText(/River Fox/)).toBeNull();
});

it("keeps the right copy identifiable when filtering identical titles by author, action or ID", async () => {
  const { view, data, command, redraw } = setup();
  const river = copy("copy-11112222", "River Fox");
  data.items = [copy("copy-00001111", "Amber Finch"), river, copy("copy-33334444", "River Fox")];
  command.mockImplementation(async (_op, _body, commandId) => ({ status: "accepted", commandId }));
  redraw();
  const search = view.getByRole("searchbox");
  const filter = (value: string) => fireEvent.change(search, { target: { value } });
  filter("RIVER");
  expect(view.getAllByRole("switch")).toHaveLength(2);
  expect(view.queryByText(/Amber Finch/)).toBeNull();
  filter("format");
  expect(view.getAllByRole("switch")).toHaveLength(3);
  filter("11112222");
  expect(view.getByRole("button", { name: /Open .*River Fox .*11112222/ })).toBeTruthy();
  expect(view.getByRole("button", { name: /Details .*River Fox .*11112222/ })).toBeTruthy();
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole("switch", { name: /River Fox .*11112222/ }));
  await waitFor(() =>
    expect(command).toHaveBeenCalledWith(
      "plugin.disable",
      {
        installationId: river.installationId,
        expectedGeneration: 3,
        workspaceId: "w",
      },
      expect.any(String),
    ),
  );
  expect(command).toHaveBeenCalledOnce();
});

function retainedCopy(id: string, agentId?: string): NonNullable<PluginCatalog["retained"]>[number] {
  return {
    installationId: `copy-${id}`,
    title: "Text Stamp",
    storedBytes: 50,
    generation: 4,
    digest: "a".repeat(64),
    reinstall: { latestRevision: 5, agentId },
  };
}

async function withRetainedDrafts() {
  const { view, data, command, redraw } = setup();
  data.retained = [retainedCopy("11112222"), retainedCopy("33334444", "author")];
  const activity = (id: string, title: string) => ({
    seq: 2,
    installation: null,
    proposal: null,
    run: null,
    draft: {
      workspaceId: "w",
      draftId: id,
      revision: 5,
      previewRevision: 5,
      previewAction: "format",
      previewDigest: "b".repeat(64),
      files: [{ path: "plugin.ts", blobId: "a".repeat(64) }],
      title,
      status: "ready",
    },
  });
  vi.mocked(connection.usePluginProjection).mockImplementation((_target, key) => ({
    data:
      key === "list"
        ? data
        : key === "draft/private/copy-11112222"
          ? activity("copy-11112222", "Original personal draft")
          : key === "draft/author/copy-33334444"
            ? activity("copy-33334444", "Original conversation draft")
            : null,
    offline: false,
    refresh: vi.fn(),
  }));
  redraw();
  await view.findByText("My drafts");
  return { view, command };
}

it("opens the exact retained personal draft for review and returns to the same list position", async () => {
  const { view, command } = await withRetainedDrafts();
  const hub = view.container.querySelector<HTMLDivElement>(".plugin-hub")!;
  hub.scrollTop = 186;
  fireEvent.click(view.getByRole("button", { name: "Open original draft · Revision 5 · Text Stamp · 11112222" }));
  expect(await view.findByText("Original personal draft")).toBeTruthy();
  expect(view.getByRole("button", { name: "Review actions and permissions · Revision 5" })).toBeTruthy();
  expect(view.queryByRole("dialog")).toBeNull();
  expect(hub.scrollTop).toBe(0);
  fireEvent.click(view.getByRole("button", { name: "Back" }));
  expect(view.getByRole("button", { name: /Open original draft .*11112222/ })).toBeTruthy();
  expect(hub.scrollTop).toBe(186);
  expect(command).not.toHaveBeenCalled();
});

it("reviews the retained Agent copy in its own conversation without activating it", async () => {
  const { view, command } = await withRetainedDrafts();
  fireEvent.click(view.getByRole("button", { name: "Open original draft · Revision 5 · Text Stamp · 33334444" }));
  const dialog = await view.findByRole("dialog");
  expect(dialog.textContent).toContain("Original conversation draft");
  expect(dialog.textContent).not.toContain("Original personal draft");
  expect(dialog.textContent).toContain("Review actions and permissions · Revision 5");
  expect(command).not.toHaveBeenCalled();
});

it.each([{ operator: false }, { store: true }, { paused: true }, { offline: true }])(
  "hides retained draft review in %j",
  (config) => {
    const { view, data, command, redraw } = setup(config);
    data.retained = [retainedCopy("11112222"), retainedCopy("33334444", "author")];
    redraw();
    expect(view.queryByRole("button", { name: /Open original draft/ })).toBeNull();
    expect(command).not.toHaveBeenCalled();
  },
);

it("hides retained draft review when the operator loses management access", async () => {
  const { view, data, redraw } = setup();
  data.retained = [retainedCopy("11112222")];
  redraw();
  expect(await view.findByRole("button", { name: /Open original draft/ })).toBeTruthy();
  data.canManage = false;
  redraw();
  expect(view.queryByRole("button", { name: /Open original draft/ })).toBeNull();
});

it("carries the selected copy into the retained data confirmation", async () => {
  const { view, data, command, redraw } = setup();
  data.retained = ["11112222", "33334444"].map((id) => ({
    installationId: `copy-${id}`,
    title: "Text Stamp",
    storedBytes: 50,
    generation: 4,
    digest: "a".repeat(64),
  }));
  redraw();
  expect(view.queryByRole("button", { name: /Open original draft/ })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: /Delete all saved plugin data .*33334444/ }));
  const dialog = await view.findByRole("dialog");
  expect(dialog.textContent).toContain("33334444");
  expect(dialog.textContent).not.toContain("11112222");
  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  expect(command).not.toHaveBeenCalled();
});

it("offers a standalone theme without a redundant open action and keeps author views accessible", () => {
  const { view, data, redraw } = setup();
  const palette = { base: "#f4f8f4", accent: "#18765c" };
  const item: PluginInstallation = {
    ...copy("copy-1", "Amber Finch"),
    view: "open",
    actions: ["open"],
    installedGeneration: 2,
    theme: { light: palette, dark: palette },
  };
  data.items = [{ ...item, summaryOnly: true }];
  redraw();
  expect(view.queryByRole("button", { name: /^Open .*Text Stamp/ })).toBeNull();
  data.items = [item];
  redraw();
  expect(view.getByRole("button", { name: /^Open .*Text Stamp/ })).toBeTruthy();
});

it("opens a declared tab in the execution workspace instead of running it in the plugin dialog", () => {
  const { view, data, openTab, command, redraw } = setup();
  data.items = [
    { ...copy("copy-1", "Amber Finch"), view: "open", actions: ["open"], tab: true, installedGeneration: 2 },
  ];
  redraw();
  fireEvent.click(view.getByRole("button", { name: /Open in tab .*Text Stamp/ }));
  expect(openTab).toHaveBeenCalledExactlyOnceWith("plugin:w:copy-1:2:host:epoch", {
    dest: "workbench",
    forceWorkspace: true,
  });
  expect(command).not.toHaveBeenCalled();
  expect(view.queryByRole("dialog")).toBeNull();
});

it("launches only the chosen text action on a plugin that also has a default panel", async () => {
  const { target, command } = setup();
  const dialog = vi.fn();
  const overlays = { dialog } as unknown as Overlays;
  const plugin: PluginInstallation = {
    ...copy("copy-11112222", "Amber Finch"),
    view: "open",
    actions: ["open", "stamp"],
    textActions: [{ actionId: "stamp", maxBytes: 100 }],
  };
  command.mockImplementation(async (_op, _body, commandId) => ({
    status: "accepted",
    commandId,
    result: { runId: "one" },
  }));
  for (const text of [{ actionId: "stamp" }, { actionId: "stamp", input: "Hello" }]) {
    await openPlugin(overlays, "w", target, plugin, plugin.title, 2, undefined, text);
  }
  expect(dialog).toHaveBeenCalledTimes(2);
  expect(command).not.toHaveBeenCalled();
  await openPlugin(overlays, "w", target, plugin, plugin.title, 2);
  expect(command).toHaveBeenCalledOnce();
  expect(command).toHaveBeenCalledWith(
    "plugin.invoke",
    expect.objectContaining({ installationId: plugin.installationId, actionId: "open" }),
    expect.any(String),
  );
});
