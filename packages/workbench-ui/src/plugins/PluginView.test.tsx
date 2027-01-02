import type { HostStore } from "@ramulus/client";
import type { PluginChanges, PluginInstallation, PluginJsonRead, PluginRun } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { OverlayLayer, OverlayProvider } from "../ui/overlays.tsx";
import * as channel from "./channel.ts";
import type { PluginTarget } from "./connection.ts";
import * as connection from "./connection.ts";
import { panelLinks } from "./PanelLinks.tsx";
import { PluginRunView, PluginView, PreviousPluginFrame, RunDisplay } from "./PluginView.tsx";
import { ScriptActions } from "./ScriptActions.tsx";
import { SystemAccess } from "./SystemAccess.tsx";

const i18n = createI18n("en");
const item: PluginInstallation = {
  installationId: "installed",
  workspaceId: "w",
  generation: 2,
  installedGeneration: 1,
  title: "Summary",
  actions: ["open"],
  origin: "private",
  status: "active",
  digest: "a".repeat(64),
};
const prior: PluginRun = {
  runId: "original",
  workspaceId: "w",
  installationId: "installed",
  generation: 1,
  actionId: "open",
  mode: "read",
  status: "succeeded",
  seq: 5,
  frame: {
    protocol: 1,
    instance: "original",
    generation: 1,
    revision: 1,
    root: {
      kind: "panel",
      title: "Summary",
      key: "root",
      children: [
        { kind: "text", key: "headline", text: "Prior result" },
        { kind: "button", key: "button", label: "Update", event: "click" },
        { kind: "input", key: "filter", label: "Filter", value: "", event: "submit" },
      ],
    },
  },
};

it("scales meters against their siblings unless the plugin specifies a maximum", () => {
  const view = render(
    <I18nProvider i18n={i18n}>
      <PluginView
        frame={{
          ...prior.frame!,
          root: {
            kind: "panel",
            key: "root",
            title: "Changes",
            children: [
              { kind: "meter", key: "a", label: "a.ts", value: 6 },
              { kind: "meter", key: "b", label: "b.css", value: 3 },
              { kind: "meter", key: "coverage", label: "Coverage", value: 25, max: 100 },
              { kind: "stack", key: "nested", children: [{ kind: "meter", key: "empty", label: "c.ts", value: 0 }] },
            ],
          },
        }}
        builtin={false}
        disabled
        onInput={vi.fn()}
      />
    </I18nProvider>,
  );
  const bars = view.container.querySelectorAll<HTMLElement>(".plugin-bar > span");
  expect(Array.from(bars, (bar) => bar.style.width)).toEqual(["100%", "50%", "25%", "0%"]);
});

it("offers one explicit retry after a timed-out action instead of polling the failed run", async () => {
  const target = {
    workspaceId: "w",
    session: new AbortController().signal,
    operator: true,
    online: true,
  } as PluginTarget;
  const invoke = vi.fn(async () => "next");
  const refresh = vi.fn();
  const action = {
    id: "open",
    input: { kind: "object", properties: {} },
    uses: ["state.read"],
    entries: [{ kind: "script" }],
  };
  const failed: PluginRun = {
    ...prior,
    frame: undefined,
    status: "failed",
    diagnostic: { code: "runner_timeout", retry: "refresh" },
  };
  vi.spyOn(connection, "usePluginProjection").mockImplementation((_target, key) => ({
    offline: false,
    refresh,
    data: key.startsWith("action/")
      ? { seq: 0, action, missingSteps: [] }
      : { seq: 5, target, run: key === "original" ? failed : { ...prior, runId: "next" } },
  }));
  const view = render(
    <I18nProvider i18n={i18n}>
      <OverlayProvider>
        <ScriptActions
          item={{ ...item, entry: "script", generation: 1 }}
          target={target}
          initial="original"
          clear={vi.fn()}
          rememberModel={vi.fn()}
          invoke={invoke}
        />
      </OverlayProvider>
    </I18nProvider>,
  );
  expect(view.getByText(/timed out/)).toBeTruthy();
  expect(view.queryByRole("button", { name: "Refresh" })).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(view.getByRole("button", { name: "Retry" }));
  });
  expect(invoke).toHaveBeenCalledOnce();
  expect(invoke).toHaveBeenCalledWith("open", {});
  expect(refresh).not.toHaveBeenCalled();
  expect(view.queryByText(/timed out/)).toBeNull();
  expect(view.getByText("Prior result")).toBeTruthy();
});

it("lets the operator retry a paused group at the displayed time without replaying or reconciling", () => {
  vi.useFakeTimers();
  try {
    const send = vi.fn();
    const retryAt = Math.floor(Date.now() / 1000) * 1000 + 3000;
    const target = {
      workspaceId: "w",
      operator: true,
      online: true,
      client: { command: send },
    } as unknown as PluginTarget;
    const page = render(
      <I18nProvider i18n={i18n}>
        <OverlayProvider>
          <SystemAccess
            service
            actionId="watch"
            target={target}
            item={item}
            access={{
              trusted: true,
              agents: [],
              eligible: [],
              members: [],
              version: "1.4.2",
              principal: "local",
              bytes: 12000000,
              digest: item.digest,
              binding: "b".repeat(64),
              serviceIssue: "host_cooldown",
              serviceRetryAt: retryAt,
              serviceIssueRunId: "paused",
            }}
            refresh={send}
          />
        </OverlayProvider>
      </I18nProvider>,
    );
    const button = page.getByRole("button", { name: "Start service" }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(page.queryByText("Acknowledge and continue")).toBeNull();
    expect(page.getByText(/repeated crashes/).textContent).toContain(
      new Intl.DateTimeFormat("en", { timeStyle: "medium" }).format(retryAt),
    );
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(button.disabled).toBe(false);
    expect(page.queryByText(/repeated crashes/)).toBeNull();
    expect(send).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("explains a suspended system grant and lets the operator leave without retrying", async () => {
  const send = vi.fn();
  const target = {
    workspaceId: "w",
    session: new AbortController().signal,
    operator: true,
    online: true,
    client: { command: send },
  } as unknown as PluginTarget;
  const page = render(
    <I18nProvider i18n={i18n}>
      <OverlayProvider>
        <SystemAccess
          actionId="open"
          target={target}
          item={item}
          access={{
            trusted: false,
            loadFailed: true,
            agents: [],
            eligible: [],
            members: [],
            version: "1.4.2",
            principal: "local",
            bytes: 12000000,
            digest: item.digest,
            binding: "b".repeat(64),
          }}
          refresh={send}
        />
        <OverlayLayer />
      </OverlayProvider>
    </I18nProvider>,
  );
  expect(page.getByText(/failed to start/).getAttribute("role")).toBe("status");
  fireEvent.click(page.getByRole("button", { name: "Trust this version" }));
  const cancel = await page.findByRole("button", { name: "Cancel" });
  expect(page.getAllByText(/failed to start/)).toHaveLength(2);
  await act(async () => {
    fireEvent.click(cancel);
  });
  expect(send).not.toHaveBeenCalled();
});

it("confirms the named system tool and sends only the Agent list reviewed for that tool", async () => {
  const command = vi.fn(async (_type: string, _input: unknown, commandId: string) => ({
    commandId,
    status: "accepted",
    result: { installationId: item.installationId, generation: String(item.generation) },
  }));
  const target = {
    workspaceId: "w",
    address: "home~w",
    sourceHost: { hostId: "host", dataEpoch: "current" },
    session: new AbortController().signal,
    operator: true,
    online: true,
    client: { command },
  } as unknown as PluginTarget;
  const state = {
    agents: [{ id: "home~a-1", workspaceId: "home~w", title: "Editor" }],
    allCompanions: [
      { companionId: "home~companion-1", name: "Pip", hostId: "host", dataEpoch: "current" },
      { companionId: "peer~companion-1", name: "Other", hostId: "peer", dataEpoch: "current" },
      { companionId: "home~companion-1", name: "Past", hostId: "host", dataEpoch: "previous" },
      { companionId: "home~companion-2", name: "Ineligible", hostId: "host", dataEpoch: "current" },
    ],
  };
  const store = { getState: () => state, subscribe: () => () => {} } as unknown as HostStore;
  const refresh = vi.fn();
  const projection = vi.spyOn(connection, "usePluginProjection");
  const display = (id: string, trusted: boolean, agents: string[]) => {
    const data = {
      seq: 1,
      missingSteps: [],
      action: { id, entries: [{ kind: "host" }], uses: ["host.full"], input: { kind: "object", properties: {} } },
      systemAccess: {
        trusted,
        agents,
        eligible: ["a-1", "companion-1"],
        members: [],
        version: "1.4.2",
        principal: "local",
        bytes: 12000000,
        digest: item.digest,
        binding: "b".repeat(64),
      },
    };
    projection.mockReturnValue({ offline: false, refresh, data });
    return (
      <I18nProvider i18n={i18n}>
        <HostProvider store={store}>
          <OverlayProvider>
            <ScriptActions
              target={target}
              item={{ ...item, entry: "script", actions: ["revision", "publish"] }}
              clear={vi.fn()}
              initial={null}
              invoke={vi.fn()}
              rememberModel={vi.fn()}
            />
            <OverlayLayer />
          </OverlayProvider>
        </HostProvider>
      </I18nProvider>
    );
  };
  const page = render(display("revision", false, []));
  expect(page.queryByText(/Allow Agent access/)).toBeNull();
  page.rerender(display("revision", true, []));
  fireEvent.click(page.getByText("Allow Agent access to this tool", { exact: false }));
  fireEvent.click(await page.findByRole("switch", { name: "Editor" }));
  expect(await page.findByText(/Allow Agent access to this tool · revision/)).toBeTruthy();
  expect(command).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(page.getByText("Confirm"));
  });
  expect(command).toHaveBeenCalledWith(
    "plugin.host.trust",
    expect.objectContaining({ actionId: "revision", trusted: true, agents: ["a-1"], binding: "b".repeat(64) }),
    expect.any(String),
  );
  expect(refresh).toHaveBeenCalledOnce();
  page.rerender(display("revision", true, ["a-1"]));
  expect(page.getAllByText("Revoke trust")).toHaveLength(1);
  expect(page.getByRole("switch", { name: "Editor" }).getAttribute("aria-checked")).toBe("true");
  fireEvent.click(page.getByRole("button", { name: "publish" }));
  expect(page.queryByText(/Allow Agent access/)).toBeNull();
  page.rerender(display("publish", true, []));
  fireEvent.click(page.getByText("Allow Agent access to this tool", { exact: false }));
  expect(page.getByRole("switch", { name: "Editor" }).getAttribute("aria-checked")).toBe("false");
  expect(command).toHaveBeenCalledTimes(1);
  expect(page.queryByRole("switch", { name: /Other|Past|Ineligible/ })).toBeNull();
  fireEvent.click(page.getByRole("switch", { name: "Companion · Pip" }));
  await act(async () => {
    fireEvent.click(await page.findByText("Confirm"));
  });
  expect(command).toHaveBeenLastCalledWith(
    "plugin.host.trust",
    expect.objectContaining({ actionId: "publish", agents: ["companion-1"] }),
    expect.any(String),
  );
});

it("keeps annotations local until an operator opens a compatible tool, never sending a panel event", () => {
  const controller = new AbortController();
  const target = { workspaceId: "w", session: controller.signal, operator: true, online: true } as PluginTarget;
  const open = vi.fn(),
    input = vi.fn();
  const installed: PluginInstallation = {
    ...item,
    entry: "script",
    view: "open",
    generation: 1,
    actions: ["open", "format", "review", "absent"],
    unavailableActions: ["absent"],
    textActions: [{ actionId: "format", maxBytes: 6 }],
  };
  const links = panelLinks(target, prior, installed, open)!;
  expect(panelLinks(target, prior, { ...installed, generation: 2 }, open)).toBeUndefined();
  expect(panelLinks(target, { ...prior, mode: "sample" }, installed, open)).toBeDefined();
  expect(panelLinks(target, { ...prior, mode: "sample" }, undefined, open)).toBeUndefined();
  expect(panelLinks(target, prior, installed, undefined)).toBeUndefined();
  expect(panelLinks({ ...target, operator: false }, prior, installed, open)).toBeUndefined();
  expect(panelLinks(target, { ...prior, workspaceId: "another" }, installed, open)).toBeUndefined();
  for (const id of ["open", "absent", "missing"]) expect(links(id, false)).toBeUndefined();
  expect(links("review", true)).toBeUndefined();
  const frame = prior.frame!;
  const show = (excerpt: string) => (
    <I18nProvider i18n={i18n}>
      <PluginView
        frame={{
          ...frame,
          root: {
            kind: "panel",
            title: "Changes",
            key: "root",
            children: [
              { kind: "annotation", line: 10, key: "a", label: "Review", excerpt, actionId: "format" },
              { kind: "actionLink", key: "b", label: "Select", actionId: "review" },
            ],
          },
        }}
        disabled={false}
        builtin={false}
        links={links}
        onInput={input}
      />
    </I18nProvider>
  );
  const page = render(show("private excerpt"));
  const field = page.getByRole("textbox", { name: "Local note" });
  const submit = page.getByRole("button", { name: "Open format with note" });
  fireEvent.change(field, { target: { value: "一二三" } });
  expect(submit.hasAttribute("disabled")).toBe(true);
  expect(open).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: "一二" } });
  fireEvent.click(submit);
  expect(open).toHaveBeenCalledExactlyOnceWith(target, installed, "format", "一二");
  fireEvent.click(page.getByRole("button", { name: "Open review" }));
  expect(open).toHaveBeenLastCalledWith(target, installed, "review", undefined);
  page.rerender(show("different excerpt"));
  expect((page.getByRole("textbox") as HTMLTextAreaElement).value).toBe("");
  controller.abort();
  fireEvent.click(page.getByRole("button", { name: "Open review" }));
  expect(open).toHaveBeenCalledTimes(2);
  expect(input).not.toHaveBeenCalled();
});

it("shows an approved field in the current locale without displaying unregistered service text", () => {
  const view = (output: PluginJsonRead["output"], result: string | number | boolean) => (
    <I18nProvider i18n={i18n}>
      <OverlayProvider>
        <RunDisplay
          run={{ ...prior, result }}
          operation={{ kind: "json", url: "http://127.0.0.1:5001/status", field: ["queue", "ready"], output }}
          target={{ online: true, operator: true } as PluginTarget}
          offline={false}
          refresh={vi.fn()}
        />
      </OverlayProvider>
    </I18nProvider>
  );
  const page = render(view("number", 12345));
  expect(page.getByText("queue.ready")).toBeTruthy();
  expect(page.getByText("12,345")).toBeTruthy();
  page.rerender(view("boolean", false));
  expect(page.getByText("No")).toBeTruthy();
  expect(page.queryByText("Check failed")).toBeNull();
  page.rerender(view(["running", "idle"], "idle"));
  expect(page.getByText("idle")).toBeTruthy();
  page.rerender(view(["running", "idle"], "unexpected"));
  expect(page.queryByText("unexpected")).toBeNull();
  expect(page.queryByText("idle")).toBeNull();
});

function session(snapshot = prior) {
  const signal = new AbortController().signal;
  const run = vi.fn(async () => snapshot);
  const command = vi.fn();
  let notify!: (change: PluginChanges) => void;
  const events = async function* (_workspace: string, _seq: number, signal: AbortSignal) {
    const batch = await new Promise<PluginChanges | null>((resolve) => {
      notify = resolve;
      signal.addEventListener("abort", () => resolve(null), { once: true });
    });
    if (batch) yield batch;
  };
  const target = {
    id: "client",
    workspaceId: "w",
    online: true,
    session: signal,
    client: { command },
    api: { session: signal, run, events },
  } as unknown as PluginTarget;
  const view = (current = item, catalogSeq = 5) => (
    <I18nProvider i18n={i18n}>
      <PreviousPluginFrame target={target} generation={1} runId="original" item={current} catalogSeq={catalogSeq} />
    </I18nProvider>
  );
  return { target, view, run, command, notify: (batch: PluginChanges) => notify(batch) };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("leaves ranking recovery to the outer rerun button and keeps private result retries", async () => {
  const { target, command } = session();
  const refresh = vi.fn();
  const show = (run: PluginRun) => (
    <I18nProvider i18n={i18n}>
      <OverlayProvider>
        <RunDisplay key={run.installationId} target={target} run={run} offline={false} refresh={refresh} />
      </OverlayProvider>
    </I18nProvider>
  );
  const { frame: _frame, ...result } = prior;
  const expired: PluginRun = { ...result, diagnostic: { code: "stale_frame", retry: "refresh" } };
  const ranking = { ...expired, installationId: "builtin-changes-ranking" };
  const page = render(show(ranking));
  const retry = () => page.queryByRole("button", { name: "Refresh" });
  expect(page.getByRole("status")).toBeTruthy();
  expect(retry()).toBeNull();

  command.mockImplementationOnce(async (_type, _input, commandId) => ({
    commandId,
    status: "rejected",
    error: { code: "stale_frame" },
  }));
  page.rerender(show({ ...prior, installationId: ranking.installationId }));
  fireEvent.click(page.getByRole("button", { name: "Update" }));
  expect(await page.findByRole("status")).toBeTruthy();
  expect(command).toHaveBeenCalledTimes(1);
  expect(retry()).toBeNull();
  expect(refresh).not.toHaveBeenCalled();

  page.rerender(show(expired));
  fireEvent.click(page.getByRole("button", { name: "Refresh" }));
  expect(refresh).toHaveBeenCalledTimes(1);
});

it.each(["reset", "revoked"])("retires the shared result without reading it again on %s", async (kind) => {
  vi.spyOn(channel, "storeBuild", "get").mockReturnValue(true);
  vi.spyOn(channel, "remotePluginBuild", "get").mockReturnValue(true);
  const { installedGeneration: _, ...base } = item;
  const installed: PluginInstallation = { ...base, generation: 1, entry: "script", view: "open" };
  const { target, run, command, notify } = session({
    ...prior,
    frame: {
      ...prior.frame!,
      root: {
        kind: "panel",
        key: "root",
        title: "Summary",
        children: [{ kind: "text", key: "headline", text: "Shared result" }],
      },
    },
  });
  const view = render(
    <I18nProvider i18n={i18n}>
      <PluginRunView target={target} runId="original" installed={installed} />
    </I18nProvider>,
  );
  expect(await view.findByText("Shared result")).toBeTruthy();
  await act(async () =>
    notify({
      seq: 6,
      reset: kind === "reset",
      events:
        kind === "reset"
          ? []
          : [
              {
                seq: 6,
                type: "plugin.access.changed",
                workspaceId: "w",
                resourceId: "workspace",
                revision: 1,
                status: "revoked",
              },
            ],
    }),
  );
  expect(run).toHaveBeenCalledTimes(1);
  expect(view.queryByText("Shared result")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it("keeps only this session's verified ranking read-only while offline and rechecks it after reconnecting", async () => {
  const installed = {
    ...item,
    generation: 1,
    origin: "builtin" as const,
    installationId: "builtin-changes-ranking",
    title: "plugins.ranking",
  };
  const saved: PluginRun = {
    ...prior,
    installationId: installed.installationId,
    result: { rows: [{ path: "a.ts", area: "staged", lines: 3 }], missing: 0, truncated: 0 },
    frame: {
      ...prior.frame!,
      root: {
        kind: "panel",
        title: "plugins.ranking",
        key: "root",
        children: [
          { kind: "toggle", key: "includeTests", label: "plugins.includeTests", event: "filter", checked: false },
          { kind: "meter", key: "a", label: "a.ts", area: "staged", value: 3 },
        ],
      },
    },
  };
  const { target, command, run } = session(saved);
  const offline = { ...target, online: false };
  const show = (current: PluginTarget, plugin = installed, catalogOffline = false) => (
    <I18nProvider i18n={i18n}>
      <OverlayProvider>
        <PluginRunView target={current} runId="original" installed={plugin} catalogOffline={catalogOffline} />
      </OverlayProvider>
    </I18nProvider>
  );
  const page = render(show(target));
  expect(await page.findByText("a.ts")).toBeTruthy();
  page.rerender(show(target, installed, true));
  expect(page.getByRole("switch").hasAttribute("disabled")).toBe(true);
  expect(page.getByText("a.ts")).toBeTruthy();
  page.rerender(show(offline));
  expect(page.getByText(/Last result is read-only/)).toBeTruthy();
  expect(page.getByText("a.ts")).toBeTruthy();
  expect(page.getByRole("switch").hasAttribute("disabled")).toBe(true);
  fireEvent.click(page.getByRole("switch"));
  expect(command).not.toHaveBeenCalled();
  page.rerender(show(offline, { ...installed, generation: 2 }));
  expect(page.queryByText("a.ts")).toBeNull();
  page.rerender(show({ ...offline, workspaceId: "other" }));
  expect(page.queryByText("a.ts")).toBeNull();
  page.rerender(show({ ...target }));
  expect(page.queryByRole("switch")).toBeNull();
  expect((await page.findByRole("switch")).hasAttribute("disabled")).toBe(false);
  expect(run).toHaveBeenCalledTimes(2);
  page.rerender(show({ ...offline, session: new AbortController().signal }));
  expect(page.queryByText("a.ts")).toBeNull();
});

it.each(["sample", "read", "other"] as const)(
  "keeps manual text previews scoped to the requested sample (%s)",
  async (scope) => {
    const { frame: _frame, ...source } = prior;
    const snapshot: PluginRun = {
      ...source,
      runId: scope === "other" ? "different" : "original",
      mode: scope === "read" ? "read" : "sample",
      sampleInput: "Atlas",
      result: "ATLAS",
    };
    const { target, command } = session(snapshot);
    const renderSample = vi.fn(() => <strong>Editable text preview</strong>);
    const page = render(
      <I18nProvider i18n={i18n}>
        <OverlayProvider>
          <PluginRunView target={target} runId="original" renderSample={renderSample} />
        </OverlayProvider>
      </I18nProvider>,
    );
    await act(async () => {});
    if (scope === "sample") {
      expect(renderSample).toHaveBeenCalledWith(snapshot);
      expect(page.getByText("Editable text preview")).toBeTruthy();
    } else expect(renderSample).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
  },
);

it.each(["expired", "revoked"] as const)(
  "removes the prior frame on %s without replaying a command",
  async (status) => {
    const { view, run, command, notify } = session();
    const screen = render(view());
    expect(screen.queryByText("Prior result")).toBeNull();
    await act(async () => {});
    expect(screen.getByText("Prior result")).toBeTruthy();
    expect(run).toHaveBeenCalledExactlyOnceWith("w", "original", expect.any(AbortSignal));
    const inputs = screen.container.querySelectorAll<HTMLInputElement>("input,button");
    expect(inputs).toHaveLength(3);
    for (const input of inputs) expect(input.disabled).toBe(true);
    fireEvent.click(screen.getByText("Update"));
    fireEvent.submit(screen.container.querySelector("form")!);
    expect(command).not.toHaveBeenCalled();
    await act(async () =>
      notify({
        seq: 6,
        reset: false,
        events: [
          {
            seq: 6,
            type: "plugin.access.changed",
            resourceId: "original",
            revision: 1,
            workspaceId: "w",
            status,
          },
        ],
      }),
    );
    expect(screen.queryByText("Prior result")).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
  },
);

it("never extends the first deadline when another update arrives with the stream stalled", async () => {
  vi.useFakeTimers();
  const { view, run } = session();
  const screen = render(view());
  await act(async () => vi.advanceTimersByTimeAsync(24000));
  expect(screen.getByText("Prior result")).toBeTruthy();
  run.mockResolvedValueOnce({ ...prior, seq: 6 });
  screen.rerender(view({ ...item, generation: 3 }, 6));
  expect(screen.queryByText("Prior result")).toBeNull();
  await act(async () => vi.advanceTimersByTimeAsync(5999));
  expect(screen.getByText("Prior result")).toBeTruthy();
  await act(async () => vi.advanceTimersByTimeAsync(1));
  expect(screen.queryByText("Prior result")).toBeNull();
  expect(run).toHaveBeenCalledTimes(2);
});

it("does not fetch old data for other workspaces, reinstalls, absent identity or unavailable actions", async () => {
  const { view, run } = session();
  const { installedGeneration: _, ...legacy } = item;
  for (const next of [
    { ...item, workspaceId: "other" },
    { ...item, installedGeneration: 2 },
    legacy,
    { ...item, unavailableActions: ["open"] },
    { ...item, status: "disabled" as const },
  ]) {
    const screen = render(view(next));
    await act(async () => {});
    expect(screen.container.textContent).toBe("");
    screen.unmount();
  }
  expect(run).not.toHaveBeenCalled();
});

it.each([
  { seq: 4 },
  { workspaceId: "elsewhere" },
  { installationId: "other" },
  { generation: 2 },
  { runId: "other" },
  { actionId: "other" },
  { mode: "sample" as const },
  { status: "cancelled" as const },
  { diagnostic: { code: "stale_frame" as const, retry: "refresh" as const } },
])("ignores responses outside the original read %j", async (override) => {
  const { view, run } = session({ ...prior, ...override });
  const screen = render(view());
  await act(async () => {});
  expect(run).toHaveBeenCalledTimes(1);
  expect(screen.container.textContent).toBe("");
});

it("offers a separate staging decision for one applied edit and keeps recovery distinct from a file write", async () => {
  const command = vi.fn(async (_type: string, _input: unknown, id: string) => ({ status: "accepted", commandId: id }));
  const target = {
    workspaceId: "w",
    session: new AbortController().signal,
    operator: true,
    online: true,
    client: { command },
  } as unknown as PluginTarget;
  const { frame: _frame, ...action } = prior;
  const stage = {
    branch: "feature/newline",
    head: "d".repeat(40),
    handle: "confirm",
    requestDigest: "b".repeat(64),
    expiresAt: Date.now() + 60000,
  };
  const suggestion = { before: "foo", after: "foo\n", path: "entry.ts", version: "a".repeat(64), stage };
  const show = (changes: Partial<PluginRun> = {}, offline = false) => (
    <I18nProvider i18n={i18n}>
      <OverlayProvider>
        <RunDisplay
          target={target}
          offline={offline}
          refresh={vi.fn()}
          run={{ ...action, patchStatus: "applied", suggestion, ...changes }}
        />
        <OverlayLayer />
      </OverlayProvider>
    </I18nProvider>
  );
  const page = render(show({}, true));
  const button = () => page.getByRole("button", { name: "Stage this edit" });
  expect(button().hasAttribute("disabled")).toBe(true);
  page.rerender(show());
  fireEvent.click(button());
  expect(await page.findByText(/entry.ts · feature\/newline · d{12}/)).toBeTruthy();
  await act(async () => {
    fireEvent.click(page.getByRole("button", { name: "Cancel" }));
  });
  expect(button().hasAttribute("disabled")).toBe(false);
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(button());
  fireEvent.click(await page.findByRole("button", { name: "Confirm" }));
  await vi.waitFor(() =>
    expect(command).toHaveBeenCalledExactlyOnceWith(
      "plugin.git.stage",
      { workspaceId: "w", runId: prior.runId, handle: stage.handle, requestDigest: stage.requestDigest },
      expect.any(String),
    ),
  );
  page.rerender(show({ patchTarget: "index" }));
  expect(page.getByText(/Edit staged/)).toBeTruthy();
  expect(page.queryByRole("button", { name: "Stage this edit" })).toBeNull();
  const unknownRun = {
    ...action,
    patchTarget: "index" as const,
    patchStatus: "unknown" as const,
  };
  page.rerender(
    <I18nProvider i18n={i18n}>
      <OverlayProvider>
        <RunDisplay target={target} offline={false} refresh={vi.fn()} run={unknownRun} />
      </OverlayProvider>
    </I18nProvider>,
  );
  expect(page.getByText(/staging result is unknown/)).toBeTruthy();
});
