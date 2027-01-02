import type { PluginInstallation } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { OverlayProvider } from "../ui/overlays.tsx";
import { PluginHub } from "../workbench/PluginHub.tsx";
import * as channel from "./channel.ts";
import * as connection from "./connection.ts";
import * as pinned from "./PinnedChangeView.tsx";
import { ScriptActions } from "./ScriptActions.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const item: PluginInstallation = {
  installationId: "installed",
  workspaceId: "w",
  generation: 4,
  origin: "private",
  status: "active",
  entry: "script",
  digest: "a".repeat(64),
  title: "Formatter",
  actions: ["format"],
};

function setup(plugin: PluginInstallation, { offline = false, operator = true, remoteName = "", store = false } = {}) {
  vi.spyOn(channel, "storeBuild", "get").mockReturnValue(store);
  const command = vi.fn();
  const invoke = vi.fn((_id: string, _input: unknown) => new Promise<string>(() => {}));
  const target = {
    id: "local",
    workspaceId: "w",
    online: true,
    operator,
    remoteName,
    session: new AbortController().signal,
    editingSession: new AbortController().signal,
    client: { command },
    api: {},
  } as unknown as connection.PluginTarget;
  const catalog = { seq: 1, items: [plugin], canManage: false, cursor: null };
  const description = {
    seq: 1,
    missingSteps: [],
    action: { id: "inspect", entries: [{ kind: "script" }], uses: [], input: { kind: "object", properties: {} } },
  };
  vi.spyOn(pinned, "PinChangeView").mockReturnValue(null);
  vi.spyOn(connection, "usePluginTarget").mockReturnValue(target);
  vi.spyOn(connection, "usePluginProjection").mockReturnValue({
    data: plugin.unavailable ? catalog : description,
    offline,
    refresh: vi.fn(),
  });
  const view = render(
    <I18nProvider i18n={createI18n("en")}>
      <OverlayProvider>
        {plugin.unavailable ? (
          <ShellContext.Provider value={{ platform: {} } as ShellApi}>
            <PluginHub workspaceId="w" />
          </ShellContext.Provider>
        ) : (
          <ScriptActions
            target={target}
            item={plugin}
            initial={null}
            clear={vi.fn()}
            rememberModel={vi.fn()}
            invoke={invoke}
          />
        )}
      </OverlayProvider>
    </I18nProvider>,
  );
  return { view, command, invoke };
}

const desktop: PluginInstallation = {
  ...item,
  unavailable: "isolation_unavailable",
  bunRepair: { distribution: "desktop", actions: ["format"] },
};

it("offers only the desktop repair path for a locally unavailable Host plugin", () => {
  const { view, command } = setup(desktop);
  expect(view.getByText(/Bun is unavailable/)).toBeTruthy();
  expect(view.queryByText(/Private scripts are paused/)).toBeNull();
  const trigger = view.getByText("Show repair steps");
  expect(trigger.closest("details")?.open).toBe(false);
  fireEvent.click(trigger.closest("summary")!);
  expect(trigger.closest("details")?.open).toBe(true);
  expect(view.getByText(/app or Host package/)).toBeTruthy();
  expect(view.container.textContent).not.toContain("plugin-bun");
  expect(command).not.toHaveBeenCalled();
});

it("offers one read-only repair hint for affected actions and leaves portable actions runnable", () => {
  const { view, command, invoke } = setup({
    ...item,
    actions: ["format", "inspect", "rebuild", "other"],
    unavailableActions: ["format", "rebuild", "other"],
    bunRepair: { distribution: "self-managed", actions: ["format", "rebuild", "inspect", "hidden"] },
  });
  expect(view.getByRole("button", { name: "format" }).hasAttribute("disabled")).toBe(true);
  expect(view.getByRole("button", { name: "inspect" }).getAttribute("aria-pressed")).toBe("true");
  const warning = view.getByText(/Bun is unavailable/);
  expect(warning.textContent).toMatch(/format.*rebuild/);
  expect(warning.textContent).not.toMatch(/inspect|hidden|other/);
  expect(view.getByText(/Unavailable on this Host/).textContent).toBe("Unavailable on this Host other");
  fireEvent.click(view.getByText("Show repair steps").closest("summary")!);
  expect(view.getByText("pnpm --filter @ramulus/host plugins:bun")).toBeTruthy();
  expect(view.getByText("node start.mjs plugin-bun")).toBeTruthy();
  expect(view.queryByText(/app or Host package/)).toBeNull();
  expect(command).not.toHaveBeenCalled();
  expect(invoke).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole("button", { name: "Run" }));
  expect(invoke).toHaveBeenCalledExactlyOnceWith("inspect", {});
});

it.each([{ offline: true }, { operator: false }, { remoteName: "Peer" }])(
  "keeps the existing fallback outside local operator scope %o",
  (options) => {
    const { view } = setup(desktop, options);
    expect(view.queryByText(/Bun is unavailable/)).toBeNull();
    expect(view.queryByText("Show repair steps")).toBeNull();
    expect(view.getByText(/Private scripts are paused/)).toBeTruthy();
  },
);

it("omits private plugins and repair instructions from a store catalog", () => {
  const { view, command } = setup(desktop, { store: true });
  expect(view.getByText(/Only built-in plugins are available/)).toBeTruthy();
  expect(view.queryByText(desktop.title)).toBeNull();
  expect(view.queryByText(/Bun is unavailable|Show repair steps|Private scripts are paused/)).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it("never infers a Bun problem from generic isolation failure", () => {
  const { view } = setup({ ...item, unavailable: "isolation_unavailable" });
  expect(view.queryByText("Show repair steps")).toBeNull();
  expect(view.getByText(/Private scripts are paused/)).toBeTruthy();
});
