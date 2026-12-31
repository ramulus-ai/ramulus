import type { PluginChanges, PluginInstallation, PluginMeasurementReview } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { OverlayProvider } from "../ui/overlays.tsx";
import type { PluginTarget } from "./connection.ts";
import { ScriptActions } from "./ScriptActions.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const item: PluginInstallation = {
  installationId: "installed",
  workspaceId: "w",
  generation: 4,
  installedGeneration: 1,
  origin: "private",
  status: "active",
  digest: "a".repeat(64),
  title: "Layout",
  actions: ["browser-width", "window-height"],
};
function setup(overrides: Partial<PluginTarget> = {}, response: Record<string, unknown> = {}) {
  const session = new AbortController().signal;
  const choice: PluginMeasurementReview = {
    kind: "browser",
    dimension: "width",
    targetId: "browser-01",
    label: "https://example.test",
    handle: "private-one-use",
    expiresAt: Date.now() + 30000,
  };
  const measureTargets = vi.fn(
    async (
      _workspace: string,
      _itemId: string,
      action: string,
      _signal: AbortSignal,
    ): Promise<PluginMeasurementReview[]> =>
      action === "window-height"
        ? [{ ...choice, label: "Editor", targetId: "window-33", kind: "window", dimension: "height" }]
        : [choice],
  );
  const describe = vi.fn(async (_workspace: string, _itemId: string, id: string) => ({
    installation: item,
    action: {
      id,
      entries: [{ kind: "toolRef", opRef: id === "browser-width" ? "width" : "height" }],
      uses: [id === "browser-width" ? "browser.session" : "computer.window"],
      optionalUses: [],
      effects: ["native"],
      output: { kind: "number" },
    },
  }));
  const run = vi.fn(async () => ({
    runId: "result",
    workspaceId: "w",
    installationId: "installed",
    generation: 4,
    mode: "read",
    actionId: "browser-width",
    status: "succeeded",
    result: 1280,
    seq: 1,
    ...response,
  }));
  const events = async function* (_workspace: string, _seq: number, signal: AbortSignal) {
    const next = await new Promise<PluginChanges | null>((resolve) => {
      signal.addEventListener("abort", () => resolve(null), { once: true });
    });
    if (next) yield next;
  };
  const command = vi.fn(async (_type: string, _input: unknown, commandId: string) => ({
    commandId,
    status: "accepted",
    result: { runId: "result" },
  }));
  const target = {
    id: "local",
    workspaceId: "w",
    workspaceName: "Demo",
    session,
    operator: true,
    online: true,
    client: { command },
    api: { session, run, events, describe, measureTargets },
    ...overrides,
  } as unknown as PluginTarget;
  const view = render(
    <I18nProvider i18n={createI18n("en")}>
      <OverlayProvider>
        <ScriptActions
          target={target}
          item={item}
          initial={null}
          clear={vi.fn()}
          rememberModel={vi.fn()}
          invoke={vi.fn()}
        />
      </OverlayProvider>
    </I18nProvider>,
  );
  const choose = async () => {
    fireEvent.click(await view.findByRole("button", { name: "Choose target" }));
    return view.findByRole("radio");
  };
  return { choice, measureTargets, command, view, choose, run };
}

it("discovers only on demand, discloses the target and scope, and sends just the selected one-time handle", async () => {
  const { view, choose, measureTargets, command, run } = setup();
  expect(await view.findByText(/Browser viewport · Width/)).toBeTruthy();
  expect(measureTargets).not.toHaveBeenCalled();
  const radio = await choose();
  expect(measureTargets).toHaveBeenCalledExactlyOnceWith("w", "installed", "browser-width", expect.any(AbortSignal));
  expect(view.container.textContent).toContain("Demo");
  expect(view.container.textContent).toContain("Layout");
  expect(radio.textContent).toContain("https://example.test");
  expect(radio.textContent).toContain("browser-01");
  expect(view.container.innerHTML).not.toContain("private-one-use");
  const confirm = view.getByRole("button", { name: "Measure once · Width" });
  expect(confirm.hasAttribute("disabled")).toBe(true);
  fireEvent.click(radio);
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  expect(await view.findByText("1,280")).toBeTruthy();
  expect(command).toHaveBeenCalledExactlyOnceWith(
    "plugin.operation.run",
    {
      installationId: "installed",
      workspaceId: "w",
      digest: item.digest,
      expectedGeneration: 4,
      actionId: "browser-width",
      handle: "private-one-use",
    },
    expect.any(String),
  );
  expect(run).toHaveBeenCalledTimes(1);
  expect(view.queryByRole("radio")).toBeNull();
});

it("can stop a pending measurement without repeating it", async () => {
  const { view, choose, command } = setup({}, { status: "running", result: undefined });
  fireEvent.click(await choose());
  fireEvent.click(view.getByRole("button", { name: "Measure once · Width" }));
  fireEvent.click(await view.findByRole("button", { name: "Cancel" }));
  expect(command).toHaveBeenLastCalledWith("plugin.cancel", { workspaceId: "w", runId: "result" }, expect.any(String));
  expect(command).toHaveBeenCalledTimes(2);
});

it.each([
  [{ result: "private text" }, /more capable client/],
  [{ actionId: "window-height" }, /action or its scope changed/],
  [{ push: { status: "unknown" } }, /action or its scope changed/],
] as const)("rejects an unrelated or non-numeric reply %o", async (response, reason) => {
  const { view, choose } = setup({}, response);
  fireEvent.click(await choose());
  fireEvent.click(view.getByRole("button", { name: "Measure once · Width" }));
  expect(await view.findByText(reason)).toBeTruthy();
  expect(view.container.textContent).not.toMatch(/private text|1,280/);
});

it("drops the old target when switching to the focused window and permits cancel without an invocation", async () => {
  const { view, choose, command } = setup();
  fireEvent.click(await choose());
  fireEvent.click(view.getByText("window-height"));
  expect(await view.findByText(/Focused Computer window · Height/)).toBeTruthy();
  expect(view.container.textContent).not.toContain("browser-01");
  const window = await choose();
  expect(window.textContent).toContain("Editor");
  expect(window.textContent).toContain("window-33");
  fireEvent.click(window);
  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  expect(view.queryByText("window-33")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it("checks expiration again on submit even if the timer has not fired", async () => {
  const { view, choose, command, choice } = setup();
  fireEvent.click(await choose());
  vi.spyOn(Date, "now").mockReturnValue(choice.expiresAt + 1);
  fireEvent.click(view.getByRole("button", { name: "Measure once · Width" }));
  expect(view.getByText(/Approval expired/)).toBeTruthy();
  expect(command).not.toHaveBeenCalled();
  expect(view.queryByRole("radio")).toBeNull();
});

it("handles an empty listing and rejects a mismatched dimension without displaying the target", async () => {
  const { view, measureTargets, choice, command } = setup();
  measureTargets.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...choice, dimension: "height" }]);
  fireEvent.click(await view.findByText("Choose target"));
  expect(await view.findByText(/No eligible target/)).toBeTruthy();
  fireEvent.click(view.getByText("Refresh"));
  await waitFor(() => expect(view.queryByText("Loading…")).toBeNull());
  expect(measureTargets).toHaveBeenCalledTimes(2);
  expect(view.container.textContent).not.toContain("example.test");
  expect(view.queryByRole("radio")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it("aborts discovery on cancel and ignores a late reply", async () => {
  const { view, measureTargets, choice, command } = setup();
  let finish!: (targets: PluginMeasurementReview[]) => void;
  measureTargets.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  fireEvent.click(await view.findByText("Choose target"));
  fireEvent.click(view.getByText("Cancel"));
  expect(measureTargets.mock.calls[0]?.[3].aborted).toBe(true);
  finish([choice]);
  await waitFor(() => expect(view.getByText("Choose target").hasAttribute("disabled")).toBe(false));
  expect(view.queryByRole("radio")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it.each([{ operator: false }, { remoteName: "Peer" }])(
  "doesn't discover measurements outside the local operator panel %o",
  async (options) => {
    const { view, measureTargets } = setup(options);
    expect(await view.findByText(/local Host/)).toBeTruthy();
    expect(view.queryByText("Choose target")).toBeNull();
    expect(measureTargets).not.toHaveBeenCalled();
  },
);
