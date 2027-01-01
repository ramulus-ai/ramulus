import type { HostStore } from "@ramulus/client";
import {
  PLUGIN_HOME,
  type PluginActivity,
  type PluginDetails,
  type PluginDraft,
  type PluginInstallation,
} from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import * as platform from "../platform-io.ts";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider } from "../ui/overlays.tsx";
import * as connection from "./connection.ts";
import { awaitingCreation, rememberCreation } from "./creation.ts";
import { PluginActivityCard } from "./PluginActivityCard.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup(hasPluginClient = true) {
  const controller = new AbortController();
  const api = {
    editingSession: controller.signal,
    authoring: { observe: () => () => {}, snapshot: () => false },
  };
  const target = {
    id: "host/epoch/w",
    workspaceId: "w",
    address: "w",
    operator: true,
    online: true,
    session: new AbortController().signal,
    editingSession: controller.signal,
    activityHints: true,
    client: { plugins: api },
    api,
  } as unknown as connection.PluginTarget;
  const host = {
    client: hasPluginClient ? target.client : {},
    getState: () => ({ host: { id: "host", dataEpoch: "epoch" } }),
  } as unknown as HostStore;
  const intent = { address: "w", hostId: "host", dataEpoch: "epoch", tab: "new:w:one" };
  const draft: PluginDraft = {
    workspaceId: "w",
    draftId: "one",
    title: "First draft",
    revision: 3,
    status: "failed",
    files: [{ path: "plugin.ts", blobId: "a".repeat(64) }],
  };
  const newer: PluginDraft = {
    ...draft,
    draftId: "two",
    revision: 0,
    status: "editing",
    title: "Second draft",
    files: [],
  };
  const current = { seq: 1, draft: newer, conversationDraftCount: 2 };
  const read = vi.spyOn(connection, "usePluginProjection").mockImplementation((_target, key) => ({
    data: key === "a" ? current : key === "draft-index/a" ? { seq: 1, items: [newer, draft] } : { seq: 1, draft },
    offline: false,
    refresh: vi.fn(),
  }));
  vi.spyOn(connection, "usePluginTarget").mockReturnValue(target);
  const followUp = vi.fn();
  const ui = createUiStore(null);
  const shell = { platform: {}, ui } as ShellApi;
  const element = (writing = true, permitted = true) => (
    <I18nProvider i18n={createI18n("en")}>
      <UiContext.Provider value={ui}>
        <ShellContext.Provider value={shell}>
          <OverlayProvider>
            <PluginActivityCard
              agentId="a"
              workspaceId="w"
              writing={writing}
              followUp={permitted ? followUp : undefined}
            />
            <OverlayLayer />
          </OverlayProvider>
        </ShellContext.Provider>
      </UiContext.Provider>
    </I18nProvider>
  );
  return { host, intent, controller, target, read, followUp, element, draft };
}

it("opens a conversation page in one click using only the operator's own sample and retires it on update", async () => {
  const { target, element, read } = setup();
  target.activityHints = false;
  const port = Object.assign(new EventTarget(), {
    close: vi.fn(),
    postMessage: vi.fn(),
    onmessage: null as null | ((msg: { data: unknown }) => void),
  });
  vi.stubGlobal("isSecureContext", true);
  vi.stubGlobal(
    "MessageChannel",
    class {
      port1 = port;
      port2 = { close: vi.fn() };
    },
  );
  vi.spyOn(HTMLIFrameElement.prototype, "contentWindow", "get").mockReturnValue({
    postMessage: vi.fn(),
  } as unknown as Window);
  const worker = { postMessage: vi.fn(), terminate: vi.fn() };
  vi.spyOn(platform, "getActivePlatform").mockReturnValue({
    kind: "web",
    createPluginPageWorker: () => worker,
  } as unknown as ReturnType<typeof platform.getActivePlatform>);
  const command = vi.fn(async (type: string, _input: unknown, commandId: string) => ({
    commandId,
    status: "accepted",
    result: type === "plugin.preview.start" ? { runId: "own", viewLease: "lease" } : {},
  }));
  Object.assign(target.client, { command });
  const pageProgram = vi.fn(async () => ({ code: "page" }));
  Object.assign(target.api, { pageProgram });
  let revision = 1;
  const sample = (id: string) => ({
    workspaceId: "w",
    installationId: "one",
    runId: id,
    actionId: "open",
    mode: "sample",
    status: "succeeded",
    generation: revision,
    frame: {
      protocol: 1,
      instance: id,
      revision: 1,
      generation: revision,
      offlinePage: true,
      root: { kind: "webView", key: "p", program: "page.tsx", title: "Metrics", columns: ["Name"], rows: [[id]] },
    },
  });
  read.mockImplementation((_target, key) => ({
    data:
      key === "own"
        ? { seq: 2, run: sample("own"), target }
        : {
            seq: revision,
            draft: {
              draftId: "one",
              workspaceId: "w",
              title: "Chart",
              revision,
              status: "ready",
              runId: "agent",
              previewRevision: revision,
              previewDigest: "a".repeat(64),
              previewAction: "open",
              previewSource: "sample",
              files: [],
              scriptActions: ["open"],
            },
            run: sample("agent"),
            installation: null,
            proposal: null,
          },
    refresh: vi.fn(),
    offline: false,
  }));
  const ui = render(element(false));
  expect(ui.getByText("agent")).toBeTruthy();
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(ui.getByText("Explore data"));
  await waitFor(() => expect(ui.container.querySelector("iframe")).toBeTruthy());
  expect(command).toHaveBeenCalledWith(
    "plugin.preview.start",
    { workspaceId: "w", draftId: "one", revision: 1, mode: "sample" },
    expect.any(String),
  );
  expect(pageProgram).not.toHaveBeenCalled();
  const iframe = ui.container.querySelector("iframe")!;
  if (!port.onmessage) fireEvent.load(iframe);
  const challenge = /script-src 'nonce-([^']+)'/.exec(iframe.srcdoc)?.[1];
  await act(async () => port.onmessage?.({ data: challenge }));
  expect(pageProgram).toHaveBeenCalledExactlyOnceWith("w", sample("own").frame, expect.any(AbortSignal));
  expect(worker.postMessage).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ rows: [["own"]] }) }),
  );
  revision++;
  ui.rerender(element(false));
  expect(command).toHaveBeenLastCalledWith(
    "plugin.preview.stop",
    { workspaceId: "w", runId: "own" },
    expect.any(String),
  );
  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(ui.getByText("agent")).toBeTruthy();
  expect(ui.container.querySelector("iframe")).toBeNull();
});

function crossWorkspaceTrial() {
  const { target, element, read, followUp } = setup();
  target.activityHints = false;
  const command = vi.fn(async (type: string, _input: unknown, commandId: string) => ({
    commandId,
    status: "accepted",
    result: type === "plugin.preview.start" ? { runId: "prun-here" } : { installationId: "one", generation: "1" },
  }));
  Object.assign(target.client, { command });
  const draft = {
    draftId: "one",
    workspaceId: "w",
    title: "Deduplicate",
    revision: 1,
    status: "ready",
    previewRevision: 1,
    previewDigest: "a".repeat(64),
    previewAction: "dedupe",
    files: [{ path: "dedupe.ts", blobId: "b".repeat(64) }],
    scriptActions: ["dedupe"],
    quickKeep: true,
    textActions: [{ actionId: "dedupe", maxBytes: 1000 }],
  };
  const sample = {
    runId: "prun-here",
    workspaceId: "w",
    installationId: "one",
    actionId: "dedupe",
    generation: 1,
    mode: "sample",
    status: "running",
    sampleInput: "One\nOne",
    result: "One",
  };
  let run: typeof sample | null = null;
  read.mockImplementation((_target, key) => ({
    data:
      key === "prun-here"
        ? { seq: 2, run: sample, target }
        : { seq: draft.revision, draft, run, installation: null, proposal: null },
    refresh: vi.fn(),
    offline: false,
  }));
  const textTrial = vi.fn(async (_ws, request) => ({ ...request, result: `Output ${request.revision}` }));
  Object.assign(target.api, { textTrial });
  const view = render(element(false));
  fireEvent.click(view.getByRole("button", { name: "Sample run" }));
  const saveHere = () => {
    run = { ...sample, generation: 2, runId: "prun-new", sampleInput: "New example", result: "New result" };
    Object.assign(draft, { revision: 2, previewRevision: 2, previewDigest: "b".repeat(64), runId: run.runId });
    view.rerender(element(false));
  };
  return { view, element, draft, sample, command, textTrial, saveHere, followUp };
}

it("offers one-step installation only from the new workspace's successful default sample", async () => {
  const { view, element, draft, sample, command } = crossWorkspaceTrial();
  await waitFor(() => expect(command).toHaveBeenCalledTimes(1));
  expect(view.queryByText("Install on this Host")).toBeNull();
  sample.status = "succeeded";
  view.rerender(element(false));
  fireEvent.click(await view.findByText("Install on this Host"));
  await waitFor(() => expect(command).toHaveBeenCalledTimes(2));
  expect(command.mock.calls[1]).toEqual([
    "plugin.keep",
    {
      workspaceId: "w",
      draftId: "one",
      revision: 1,
      digest: draft.previewDigest,
      actionId: "dedupe",
      runId: "prun-here",
    },
    expect.any(String),
  ]);
  Object.assign(draft, { revision: 2, previewRevision: 2, previewDigest: "b".repeat(64) });
  view.rerender(element(false));
  await waitFor(() => expect(command.mock.calls[2]?.[0]).toBe("plugin.preview.stop"));
  expect(view.getByRole("button", { name: "Sample run" }).hasAttribute("disabled")).toBe(false);
});

it("keeps the local sample input and focus when the first save in this workspace replaces the sample", async () => {
  const { view, element, draft, sample, command, textTrial, saveHere } = crossWorkspaceTrial();
  sample.status = "succeeded";
  const input = await view.findByRole("textbox");
  input.focus();
  fireEvent.change(input, { target: { value: "local edits" } });
  expect(await view.findByText("Output 1")).toBeTruthy();
  Object.assign(draft, { revision: 2, status: "building" });
  view.rerender(element(false));
  expect(view.getByDisplayValue("local edits")).toBe(input);
  expect(view.queryByText("Install on this Host")).toBeNull();
  draft.status = "ready";
  saveHere();
  expect(view.getByDisplayValue("local edits")).toBe(input);
  expect(document.activeElement).toBe(input);
  expect(view.queryByDisplayValue("New example")).toBeNull();
  expect(await view.findByText("Output 2")).toBeTruthy();
  expect(view.queryByText("Output 1")).toBeNull();
  expect(textTrial.mock.calls.map((call) => call[1])).toMatchObject([
    { input: "local edits", actionId: "dedupe", revision: 1 },
    { input: "local edits", actionId: "dedupe", revision: 2 },
  ]);
  expect(command.mock.calls[1]?.[0]).toBe("plugin.preview.stop");
  fireEvent.click(view.getByText("Install on this Host"));
  await waitFor(() => expect(command).toHaveBeenCalledTimes(3));
  expect(command.mock.calls[2]?.[1]).toMatchObject({ runId: "prun-new", revision: 2 });
  expect(JSON.stringify(command.mock.calls)).not.toContain("local edits");
});

it("keeps the working trial and routes a type error to the Agent with the failed revision", async () => {
  const { view, element, draft, sample, command, followUp } = crossWorkspaceTrial();
  sample.status = "succeeded";
  const input = await view.findByRole("textbox");
  fireEvent.change(input, { target: { value: "private input" } });
  await view.findByText("Output 1");
  Object.assign(draft, {
    revision: 2,
    status: "failed",
    diagnostic: { code: "type_error", retry: "edit", file: "dedupe.ts", line: 3, column: 1 },
  });
  view.rerender(element(false));
  expect(view.getByText(/Showing the last working preview/)).toBeTruthy();
  expect(view.getByDisplayValue("private input")).toBe(input);
  expect(view.getByText("Output 1")).toBeTruthy();
  expect(view.queryByRole("button", { name: "Retry" })).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Ask the Agent to fix it" }));
  expect(followUp).toHaveBeenCalledExactlyOnceWith(
    "Use ramulus-plugin to check and fix draft one (revision 2). Save your changes to the same draft.",
  );
  expect(command.mock.calls.map(([type]) => type)).toEqual(["plugin.preview.start"]);
});

it.each([
  ["interrupted", { code: "interrupted", retry: "refresh" }],
  ["failed", { code: "runner_timeout", retry: "refresh" }],
  ["interrupted", { code: "digest_mismatch", retry: "refresh" }],
  ["failed", { code: "scope_changed", retry: "reauthorize" }],
  ["cancelled", undefined],
] as const)("retries a %s build only on request with the saved revision (%j)", async (status, diagnostic) => {
  const { target, element, draft, read } = setup();
  target.activityHints = false;
  const command = vi.fn(async (_type, _input, commandId) => ({ commandId, status: "accepted" }));
  Object.assign(target.client, { command });
  const data = { seq: 2, draft: { ...draft, status, diagnostic } };
  const refresh = vi.fn();
  read.mockReturnValue({ data, offline: false, refresh });
  const view = render(element(false));
  expect(view.queryByText("Ask the Agent to fix it")).toBeNull();
  if (diagnostic?.retry === "reauthorize") expect(view.getByText(/action or its scope changed/)).toBeTruthy();
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(command).toHaveBeenCalledExactlyOnceWith(
    "plugin.draft.retry",
    { workspaceId: "w", draftId: "one", revision: 3 },
    expect.any(String),
  );
});

it("keeps source available without offering a retry or code repair on an unsupported Host", () => {
  const { target, element, draft, read } = setup();
  target.activityHints = false;
  const data = { seq: 2, draft: { ...draft, diagnostic: { code: "isolation_unavailable", retry: "none" } } };
  read.mockReturnValue({ data, offline: false, refresh: vi.fn() });
  const view = render(element(false));
  expect(view.getByText(/This Host cannot run isolated scripts/)).toBeTruthy();
  expect(view.getByText(/Source and changes/)).toBeTruthy();
  expect(view.queryByRole("button", { name: "Retry" })).toBeNull();
  expect(view.queryByText("Ask the Agent to fix it")).toBeNull();
});

it("does not carry an explicitly closed sample into a later save", async () => {
  const { view, sample, textTrial, saveHere } = crossWorkspaceTrial();
  sample.status = "succeeded";
  fireEvent.change(await view.findByRole("textbox"), { target: { value: "private input" } });
  expect(await view.findByText("Output 1")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Close" }));
  await view.findByRole("button", { name: "Sample run" });
  saveHere();
  expect(view.getByDisplayValue("New example")).toBeTruthy();
  expect(view.queryByDisplayValue("private input")).toBeNull();
  expect(textTrial).toHaveBeenCalledOnce();
});

it("keeps a named text sample independent of the default action and its byte limit", async () => {
  const { target, element, read } = setup();
  target.activityHints = false;
  const draft = {
    draftId: "one",
    workspaceId: "w",
    title: "Text tools",
    revision: 1,
    status: "ready",
    previewRevision: 1,
    previewDigest: "a".repeat(64),
    previewAction: "trim",
    previewSource: "sample",
    files: [{ path: "plugin.ts", blobId: "b".repeat(64) }],
    scriptActions: ["trim", "upper"],
    textActions: [
      { actionId: "upper", maxBytes: 4 },
      { actionId: "trim", maxBytes: 50 },
    ],
    runId: "prun-main",
  };
  const run = {
    runId: draft.runId,
    workspaceId: "w",
    installationId: draft.draftId,
    actionId: "trim",
    generation: 1,
    mode: "sample",
    status: "succeeded",
    sampleInput: " sample ",
    result: "sample",
  };
  const named = { ...run, runId: "prun-extra", actionId: "upper", sampleInput: "Ab", result: "AB" };
  const command = vi.fn(async (_type: string, _input: unknown, commandId: string) => ({
    commandId,
    status: "accepted",
    result: { runId: named.runId },
  }));
  const textTrial = vi.fn(async (_ws, request) => ({ ...request, result: `${request.actionId} result` }));
  Object.assign(target.api, { textTrial });
  Object.assign(target.client, { command });
  read.mockImplementation((_target, key) => ({
    data:
      key === named.runId ? { seq: 2, run: named, target } : { seq: 1, draft, run, installation: null, proposal: null },
    refresh: vi.fn(),
    offline: false,
  }));
  const view = render(element(false));
  const main = view.getByRole("textbox");
  expect(view.getByText("Plain text · Revision 1 · trim")).toBeTruthy();
  fireEvent.change(main, { target: { value: "personal text" } });
  expect(await view.findByText("trim result")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Sample run · upper" }));
  const extra = await view.findByDisplayValue("Ab");
  expect(command.mock.calls[0]?.[1]).toMatchObject({ mode: "sample", actionId: "upper" });
  expect(view.getByText("Plain text · Revision 1 · upper")).toBeTruthy();
  fireEvent.change(extra, { target: { value: "你好" } });
  expect(view.getByText("Use up to 4 bytes of text.")).toBeTruthy();
  fireEvent.change(extra, { target: { value: "yes" } });
  expect(await view.findByText("upper result")).toBeTruthy();
  expect(textTrial.mock.calls.map((call) => call[1])).toMatchObject([
    { actionId: "trim", input: "personal text" },
    { actionId: "upper", input: "yes" },
  ]);
  expect(view.getByDisplayValue("personal text")).toBe(main);
  expect(view.queryByText("Install on this Host")).toBeNull();

  const expired = { ...named, diagnostic: { code: "stale_frame" } };
  read.mockImplementation((_target, key) => ({
    data:
      key === named.runId
        ? { seq: 3, run: expired, target }
        : { seq: 1, draft, run, installation: null, proposal: null },
    refresh: vi.fn(),
    offline: false,
  }));
  view.rerender(element(false));
  expect(view.getByText("Sample expired.")).toBeTruthy();
  expect(view.queryByDisplayValue("yes")).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Sample run" }));
  await waitFor(() =>
    expect(command.mock.calls[1]?.[1]).toEqual({
      workspaceId: "w",
      draftId: "one",
      revision: 1,
      mode: "sample",
      actionId: "upper",
    }),
  );
  expect(textTrial).toHaveBeenCalledTimes(2);
  expect(view.getByDisplayValue("personal text")).toBe(main);

  // A successful but mismatched projection must not enable the requested editor.
  Object.assign(expired, { actionId: "trim", diagnostic: undefined });
  view.rerender(element(false));
  expect(view.getByRole("textbox")).toBe(main);
  // A text-capable secondary action does not turn the primary sample into a trial.
  draft.textActions = [{ actionId: "upper", maxBytes: 4 }];
  view.rerender(element(false));
  expect(view.queryByRole("textbox")).toBeNull();
});

async function updatedCard() {
  const { target, element, read } = setup();
  target.activityHints = false;
  const refresh = vi.fn();
  const command = vi.fn(async (type: string, _input: unknown, commandId: string) => ({
    commandId,
    status: "accepted",
    result:
      type === "plugin.prepare"
        ? { operationId: "op" }
        : { installationId: "one", generation: type === "plugin.activate" ? "8" : "9" },
  }));
  let resolve!: (data: PluginDetails) => void;
  const details = vi.fn(
    () =>
      new Promise<PluginDetails>((done) => {
        resolve = done;
      }),
  );
  Object.assign(target.api, { details });
  Object.assign(target.client, { command });
  const previous: PluginInstallation = {
    workspaceId: "w",
    installationId: "one",
    title: "Formatter",
    generation: 7,
    digest: "a".repeat(64),
    origin: "private",
    status: "active",
    entry: "script",
    actions: ["format"],
  };
  const current = { ...previous, generation: 8, digest: "b".repeat(64) };
  const data: PluginActivity = {
    seq: 1,
    draft: {
      workspaceId: "w",
      draftId: "one",
      title: current.title,
      revision: 2,
      files: [{ path: "plugin.ts", blobId: current.digest }],
      status: "proposed",
      previewRevision: 2,
      previewAction: "format",
      previewDigest: current.digest,
      scriptActions: current.actions,
    },
    installation: previous,
    run: null,
    proposal: {
      proposalId: "change",
      workspaceId: "w",
      draftId: "one",
      revision: 2,
      expectedGeneration: previous.generation,
      digest: current.digest,
      source: "sample",
      requestedActions: current.actions,
      expiresAt: Date.now() + 60000,
    },
  };
  read.mockReturnValue({ data, offline: false, refresh });
  const view = render(element(false));
  fireEvent.click(view.getByRole("button", { name: "Update" }));
  fireEvent.click(within(await view.findByRole("dialog")).getByRole("button", { name: "Update" }));
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  expect(details).not.toHaveBeenCalled();
  const project = (installation: PluginInstallation) => {
    const snapshot = { ...data, seq: installation.generation, installation, proposal: null };
    read.mockReturnValue({ data: snapshot, offline: false, refresh });
    view.rerender(element(false));
  };
  project(current);
  expect(details).toHaveBeenCalledExactlyOnceWith("w", "one", expect.any(AbortSignal));
  expect(view.queryByText("Undo")).toBeNull();
  const version: PluginDetails["history"][number] = {
    generation: previous.generation,
    digest: previous.digest,
    source: "sample",
    actions: previous.actions,
    draftRevision: 1,
    stateChange: { hidden: ["newLabel"], visible: [], renamed: [], review: "c".repeat(64) },
  };
  const deliver = (entry = version, installation = current) =>
    act(async () => {
      resolve({ seq: 8, installation, history: [entry], source: "sample", agents: [], storedBytes: 0 });
    });
  return { view, command, refresh, project, current, version, deliver };
}

it("undoes the reviewed update from the same card with the exact previous generation and state review", async () => {
  const { view, command, deliver, refresh } = await updatedCard();
  await deliver();
  fireEvent.click(view.getByRole("button", { name: "Undo" }));
  const dialog = await view.findByRole("dialog");
  expect(dialog.textContent).toMatch(/Revision 1.*aaaaaaaaaaaa.*newLabel.*original draft unchanged/);
  fireEvent.click(within(dialog).getByRole("button", { name: "Confirm" }));
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
  expect(command.mock.calls.map(([type]) => type)).toEqual(["plugin.prepare", "plugin.activate", "plugin.rollback"]);
  expect(command.mock.calls[2]?.[1]).toEqual({
    workspaceId: "w",
    installationId: "one",
    expectedGeneration: 8,
    generation: 7,
    digest: "a".repeat(64),
    stateReview: "c".repeat(64),
  });
  expect(view.queryByText("Undo")).toBeNull();
});

it.each(["incompatible", "other generation", "other actions", "stale digest", "late details"])(
  "omits update undo for %s",
  async (reason) => {
    const { view, current, version, deliver, project, command } = await updatedCard();
    if (reason === "late details") project({ ...current, generation: 9 });
    if (reason === "incompatible") version.rollbackUnavailable = true;
    if (reason === "other generation") version.generation = 6;
    if (reason === "other actions") version.actions = ["sort"];
    await deliver(version, reason === "stale digest" ? { ...current, digest: "d".repeat(64) } : current);
    expect(view.queryByText("Undo")).toBeNull();
    expect(command).toHaveBeenCalledTimes(2);
  },
);

it("retires an open undo confirmation if another client pins the same generation", async () => {
  const { view, current, deliver, project, command } = await updatedCard();
  await deliver();
  fireEvent.click(view.getByRole("button", { name: "Undo" }));
  const dialog = await view.findByRole("dialog");
  project({ ...current, pinned: true });
  await waitFor(() => expect(dialog.isConnected).toBe(false));
  await waitFor(() => expect(view.getByRole("button", { name: "Allow updates" }).hasAttribute("disabled")).toBe(false));
  expect(command).toHaveBeenCalledTimes(2);
});

it("shows the remote workspace and the exact read before trying a draft, while keeping the Host catalog usable alone", async () => {
  const { target, element, read } = setup();
  target.activityHints = false;
  target.remoteName = "Garden";
  target.workspaceName = "Tools";
  const command = vi.fn();
  Object.assign(target.client, { command });
  const draft: PluginDraft = {
    workspaceId: PLUGIN_HOME,
    draftId: "names",
    title: "File names",
    revision: 3,
    status: "ready",
    files: [{ path: "plugin.ts", blobId: "a".repeat(64) }],
    previewRevision: 3,
    previewSource: "workspace.directory.read",
    previewAction: "open",
    actionPermissions: [{ id: "open", uses: ["workspace.directory.read"] }],
  };
  const data = {
    seq: 1,
    draft,
    run: { runId: "sample", mode: "sample", status: "succeeded", result: "sample" },
  };
  read.mockReturnValue({
    data,
    offline: false,
    refresh: vi.fn(),
  });
  const view = render(element(false));
  fireEvent.click(view.getByText("Try with my changes"));
  expect(await view.findByText("Garden · Tools")).toBeTruthy();
  expect(view.getByText("Read workspace file names")).toBeTruthy();
  expect(view.queryByText(/change counts/)).toBeNull();
  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  expect(command).not.toHaveBeenCalled();
  vi.mocked(connection.usePluginTarget).mockReturnValue({ ...target, workspaceId: PLUGIN_HOME });
  view.rerender(element(false));
  expect(view.queryByText("Try with my changes")).toBeNull();
  expect(view.getByText("File names")).toBeTruthy();
});

it("skips the waiting hint on a Host without a plugin client", () => {
  const { host, intent, target } = setup(false);
  rememberCreation(host, intent, "a");
  expect(awaitingCreation(target, "a")).toBe(false);
});

it("only shows accepted creation requests while waiting for the first real draft, without polling", () => {
  const { host, intent, target, read, followUp, element } = setup();
  const view = render(element());
  expect(view.queryByRole("status")).toBeNull();
  rememberCreation(host, { ...intent, dataEpoch: "old" }, "a");
  rememberCreation(host, intent, "other");
  expect(awaitingCreation(target, "a")).toBe(false);
  rememberCreation(host, intent, "a");
  expect(awaitingCreation({ ...target, address: "other" }, "a")).toBe(false);
  expect(awaitingCreation({ ...target, editingSession: new AbortController().signal }, "a")).toBe(false);
  view.rerender(element());
  expect(view.getByText(/Waiting for the Agent/)).toBeTruthy();
  expect(view.queryByText("Ask for a draft")).toBeNull();
  target.online = false;
  view.rerender(element(false));
  expect(view.queryByText("Ask for a draft")).toBeNull();
  target.online = true;
  view.rerender(element(false, false));
  expect(view.queryByText("Ask for a draft")).toBeNull();
  view.rerender(element(false));
  fireEvent.click(view.getByText("Ask for a draft"));
  expect(followUp).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/ramulus-plugin/));
  expect(read).not.toHaveBeenCalled();
  target.activityHints = false;
  view.rerender(element());
  expect(view.getByText("Second draft")).toBeTruthy();
  expect(view.queryByText(/Waiting for the Agent/)).toBeNull();
  expect(awaitingCreation(target, "a")).toBe(false);
});

it("offers one authorized refresh after a conversation draft stream ends and forgets dismissed or revoked cards", () => {
  const { host, intent, target, element, read } = setup();
  target.activityHints = false;
  rememberCreation(host, intent, "a");
  const view = render(element());
  expect(view.getByText("Second draft")).toBeTruthy();
  expect(awaitingCreation(target, "a")).toBe(false);
  const refresh = vi.fn();
  const lost = { data: null, offline: true, refresh };
  const current = read.getMockImplementation()!;
  read.mockReturnValue(lost);
  view.rerender(element());
  expect(view.queryByText("Second draft")).toBeNull();
  expect(refresh).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole("button", { name: "Refresh" }));
  expect(refresh).toHaveBeenCalledOnce();
  read.mockImplementation(current);
  view.rerender(element());
  expect(view.getAllByText("Second draft")).toHaveLength(1);
  expect(view.queryByText("Disconnected")).toBeNull();

  read.mockReturnValue({ ...lost, readFailure: "permission_denied" });
  view.rerender(element());
  expect(view.getByText(/doesn’t have permission/)).toBeTruthy();
  target.session = new AbortController().signal;
  view.rerender(element());
  expect(view.queryByRole("button", { name: "Refresh" })).toBeNull();
  read.mockImplementation(current);
  view.rerender(element());
  read.mockReturnValue({ data: { seq: 2 }, offline: false, refresh });
  view.rerender(element());
  read.mockReturnValue(lost);
  view.rerender(element());
  expect(view.queryByRole("button", { name: "Refresh" })).toBeNull();
});

it("dismisses a request without suppressing an actual draft and forgets revoked editing sessions", () => {
  const { host, intent, controller, target, element } = setup();
  rememberCreation(host, intent, "a");
  const view = render(element());
  fireEvent.click(view.getByRole("button", { name: "Close" }));
  expect(awaitingCreation(target, "a")).toBe(false);
  rememberCreation(host, intent, "other");
  controller.abort();
  expect(awaitingCreation(target, "other")).toBe(false);
  target.activityHints = false;
  view.rerender(element());
  expect(view.getByText("Second draft")).toBeTruthy();
});

it("routes repair from the history dialog to the older draft only while this conversation is editable", async () => {
  const { target, element, followUp } = setup();
  target.activityHints = false;
  const view = render(element(false));
  const history = () => fireEvent.click(view.container.querySelector(".plugin-conversation-drafts")!);
  target.session = new AbortController().signal;
  view.rerender(element(false));
  history();
  fireEvent.click(await view.findByRole("button", { name: /^Open · First draft/ }));
  fireEvent.click(await view.findByText("Ask the Agent to fix it"));
  expect(followUp).toHaveBeenCalledExactlyOnceWith(
    "Use ramulus-plugin to check and fix draft one (revision 3). Save your changes to the same draft.",
  );
  history();
  fireEvent.click(await view.findByRole("button", { name: /^Open · First draft/ }));
  const repair = await view.findByText("Ask the Agent to fix it");
  view.rerender(element(false, false));
  fireEvent.click(repair);
  expect(followUp).toHaveBeenCalledTimes(1);
});
