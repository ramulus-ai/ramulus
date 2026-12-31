import { HostRequestError } from "@ramulus/client";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import * as platform from "../platform-io.ts";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { OverlayProvider } from "../ui/overlays.tsx";
import * as connection from "./connection.ts";
import { PluginDrafts, StartDraft } from "./PluginDrafts.tsx";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup(
  features: string[],
  capabilities: string[] = [],
  options: { remoteName?: string; hub?: boolean; original?: { agentId: string; initial: string } } = {},
) {
  const upload = vi.fn(async (_workspace: string, _draft: string, _source: string) => ({ blobId: "blob" }));
  const command = vi.fn(async (type: string, _input: unknown, commandId: string) => ({
    commandId,
    status: "accepted",
    result: type === "plugin.draft.create" ? { draftId: "draft" } : {},
  }));
  const target = {
    id: "local",
    remoteName: options.remoteName,
    workspaceId: "w",
    online: true,
    operator: true,
    session: new AbortController().signal,
    editingSession: new AbortController().signal,
    api: { upload, capabilities: async () => ({ entries: ["script", "toolRef"], features, capabilities }) },
    client: { command },
  } as unknown as connection.PluginTarget;
  vi.spyOn(connection, "usePluginTarget").mockReturnValue(target);
  vi.spyOn(connection, "usePluginProjection").mockReturnValue({ data: null, offline: false, refresh: vi.fn() });
  const select = vi.fn();
  const view = render(
    <I18nProvider i18n={createI18n("en")}>
      <ShellContext.Provider value={{ platform: {} } as ShellApi}>
        <OverlayProvider>
          {options.hub ? (
            <StartDraft target={target} hub offline={false} select={select} refresh={vi.fn()} />
          ) : (
            <PluginDrafts target={target} {...options.original} />
          )}
        </OverlayProvider>
      </ShellContext.Provider>
    </I18nProvider>,
  );
  if (!options.hub && !options.original) {
    expect(view.queryByRole("radio")).toBeNull();
    fireEvent.click(view.getByText("Create draft"));
  }
  return { view, upload, command, select };
}

it("opens only the original draft from an installation even after its conversation has gone", () => {
  const { view } = setup([], [], { original: { agentId: "removed", initial: "retained" } });
  expect(vi.mocked(connection.usePluginProjection).mock.calls.map(([, key]) => key)).toEqual([
    "draft/removed/retained",
  ]);
  expect(view.queryByRole("button", { name: "Back" })).toBeNull();
  expect(view.queryByText("Create draft")).toBeNull();
});

it.each([
  [false, 403, /doesn’t have permission/],
  [true, 409, /scope changed/],
  [true, 404, /Couldn’t load this plugin/],
  [false, 503, /Disconnected/],
] as const)(
  "distinguishes draft read failures and only retries online (detail %s, status %i)",
  async (detail, status, message) => {
    const session = new AbortController().signal;
    const read = vi
      .fn()
      .mockRejectedValueOnce(new HostRequestError(status, "test", "test"))
      .mockRejectedValueOnce(new HostRequestError(403, "test", "test"));
    const target = {
      id: "local",
      workspaceId: "w",
      online: true,
      operator: true,
      session,
      editingSession: session,
      api: { session, drafts: read, draftActivity: read, conversationDrafts: read },
    } as unknown as connection.PluginTarget;
    vi.spyOn(connection, "usePluginTarget").mockImplementation(() => target);
    const panel = () => (
      <I18nProvider i18n={createI18n("en")}>
        <ShellContext.Provider value={{ platform: {} } as ShellApi}>
          <OverlayProvider>
            <PluginDrafts target={target} agentId="a" {...(detail ? { initial: "d" } : {})} />
          </OverlayProvider>
        </ShellContext.Provider>
      </I18nProvider>
    );
    const view = render(panel());
    expect(await view.findByText(message)).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Refresh" }));
    expect(await view.findByText(/doesn’t have permission/)).toBeTruthy();
    expect(read).toHaveBeenCalledTimes(2);
    target.online = false;
    view.rerender(panel());
    expect(view.queryByRole("button", { name: "Refresh" })).toBeNull();
  },
);

function webPages(worker: boolean) {
  vi.stubGlobal("isSecureContext", true);
  const createPluginPageWorker = vi.fn<() => Worker>();
  vi.spyOn(platform, "getActivePlatform").mockReturnValue({
    kind: "web",
    ...(worker ? { createPluginPageWorker } : {}),
  } as ReturnType<typeof platform.getActivePlatform>);
  return createPluginPageWorker;
}

it("checkpoints the page and its table together before opening the preview", async () => {
  const worker = webPages(true);
  const { view, upload, command, select } = setup(["web-program", "web-data-view", "web-graphics"], [], { hub: true });
  let complete: ((value: { blobId: string }) => void) | undefined;
  upload.mockResolvedValueOnce({ blobId: "entry" }).mockImplementationOnce(
    () =>
      new Promise<{ blobId: string }>((resolve) => {
        complete = resolve;
      }),
  );
  fireEvent.click(await view.findByRole("radio", { name: "Compare modules" }));
  expect(view.getByText("plugin.tsx + page.tsx")).toBeTruthy();
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(view.getByText("Create and preview"));
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
  expect(upload.mock.calls[0]?.[2]).toContain('program="page.tsx"');
  expect(upload.mock.calls[1]?.[2]).toContain("export default definePage");
  expect(upload.mock.calls[1]?.[2]).toContain('<Button label={"Next"}');
  expect(command.mock.calls.map(([type]) => type)).toEqual(["plugin.draft.create"]);
  expect(select).not.toHaveBeenCalled();
  complete?.({ blobId: "page" });
  await waitFor(() => expect(select).toHaveBeenCalledWith("draft"));
  expect(command.mock.calls.map(([type, input]) => [type, input])).toEqual([
    ["plugin.draft.create", { workspaceId: "w", title: "Compare modules" }],
    [
      "plugin.draft.checkpoint",
      {
        workspaceId: "w",
        draftId: "draft",
        baseRevision: 0,
        files: [
          { path: "plugin.tsx", blobId: "entry" },
          { path: "page.tsx", blobId: "page" },
        ],
        deletes: [],
      },
    ],
  ]);
  expect(worker).not.toHaveBeenCalled();
});

it.each([true, false])(
  "keeps the single-file report when only one side supports programs (worker %s)",
  async (worker) => {
    webPages(worker);
    const { view } = setup(worker ? ["web-data-view"] : ["web-data-view", "web-program"]);
    expect(await view.findByRole("radio", { name: "Test coverage" })).toBeTruthy();
    expect(view.queryByRole("radio", { name: "Compare modules" })).toBeNull();
  },
);

it("leaves the draft empty if either file fails to upload", async () => {
  webPages(true);
  const { view, upload, command, select } = setup(["web-program"], [], { hub: true });
  upload.mockResolvedValueOnce({ blobId: "entry" }).mockRejectedValueOnce(Error("offline"));
  fireEvent.click(await view.findByRole("radio", { name: "Compare modules" }));
  const create = view.getByRole("button", { name: "Create and preview" });
  fireEvent.click(create);
  await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(create.hasAttribute("disabled")).toBe(false));
  expect(command.mock.calls.map(([type]) => type)).toEqual(["plugin.draft.create"]);
  expect(select).not.toHaveBeenCalled();
});

it("offers coverage trends in the first four templates and saves the selected TSX as a private draft", async () => {
  const { view, command, upload, select } = setup(
    ["web-graphics", "web-data-view", "web-sections"],
    ["workspace.changes.read"],
    { hub: true },
  );
  const title = "Test coverage trend";
  const trend = await view.findByRole("radio", { name: title });
  expect(view.getAllByRole("radio")).toHaveLength(4);
  fireEvent.click(trend);
  expect(trend.getAttribute("aria-checked")).toBe("true");
  expect(view.getByText(/Explore data/)).toBeTruthy();
  fireEvent.click(view.getByText("Show more"));
  expect(view.getByRole("radio", { name: "Test coverage" })).toBeTruthy();
  expect(view.getByRole("radio", { name: "Changes by stage" })).toBeTruthy();
  expect(command).not.toHaveBeenCalled();
  expect(upload).not.toHaveBeenCalled();
  fireEvent.click(view.getByText("Create and preview"));
  await waitFor(() => expect(select).toHaveBeenCalledWith("draft"));
  expect(upload).toHaveBeenCalledExactlyOnceWith(
    "w",
    "draft",
    expect.stringContaining('layout="grid"'),
    expect.any(AbortSignal),
  );
  expect(upload.mock.calls[0]?.[2]).toContain("<svg width={240} height={64} aria-label={label}>");
  expect(command.mock.calls.map(([type, input]) => [type, input])).toEqual([
    ["plugin.draft.create", { workspaceId: "w", title }],
    [
      "plugin.draft.checkpoint",
      {
        workspaceId: "w",
        draftId: "draft",
        baseRevision: 0,
        files: [{ path: "plugin.tsx", blobId: "blob" }],
        deletes: [],
      },
    ],
  ]);
});

it("creates a single-file offline report and requests a preview only after selection and confirmation", async () => {
  const { view, command, upload } = setup(["web-data-view"]);
  const report = await view.findByRole("radio", { name: "Test coverage" });
  expect(view.queryByRole("radio", { name: "Test coverage trend" })).toBeNull();
  fireEvent.click(report);
  expect(report.getAttribute("aria-checked")).toBe("true");
  expect(view.getByText(/Explore data/)).toBeTruthy();
  expect(command).not.toHaveBeenCalled();
  expect(upload).not.toHaveBeenCalled();
  fireEvent.click(view.getByText("Create and preview"));
  await waitFor(() => expect(command).toHaveBeenCalledTimes(2));
  expect(command.mock.calls[0]?.slice(0, 2)).toEqual([
    "plugin.draft.create",
    { workspaceId: "w", title: "Test coverage" },
  ]);
  expect(upload).toHaveBeenCalledExactlyOnceWith(
    "w",
    "draft",
    expect.stringContaining("renderDetail={(row, index)"),
    expect.any(AbortSignal),
  );
  expect(command.mock.calls[1]?.slice(0, 2)).toEqual([
    "plugin.draft.checkpoint",
    {
      workspaceId: "w",
      draftId: "draft",
      baseRevision: 0,
      files: [{ path: "plugin.tsx", blobId: "blob" }],
      deletes: [],
    },
  ]);
});

it("keeps the report out of the picker when the Host lacks the offline page contract", async () => {
  const { view } = setup([]);
  expect(await view.findByRole("radio", { name: "Remove duplicate lines" })).toBeTruthy();
  expect(view.queryByRole("radio", { name: "Test coverage" })).toBeNull();
  expect(view.queryByRole("radio", { name: "Check layout" })).toBeNull();
  expect(view.queryByRole("radio", { name: "Push new branch" })).toBeNull();
});

it("offers a separate push template on a capable local Host without starting a push", async () => {
  const { view, command, upload } = setup(["optional-steps"], ["workspace.changes.read", "git.push"]);
  fireEvent.click(await view.findByRole("radio", { name: "Push new branch" }));
  expect(view.getByText(/No staging or pull request/)).toBeTruthy();
  fireEvent.click(view.getByText("Create and preview"));
  await waitFor(() => expect(command).toHaveBeenCalledTimes(2));
  expect(command.mock.calls.map(([type]) => type)).toEqual(["plugin.draft.create", "plugin.draft.checkpoint"]);
  expect(upload).toHaveBeenCalledExactlyOnceWith(
    "w",
    "draft",
    expect.stringContaining('optionalUses: ["git.push"]'),
    expect.any(AbortSignal),
  );
});

it("offers a local layout check using only supported target types", async () => {
  const { view, upload, command } = setup([], ["browser.session"]);
  fireEvent.click(await view.findByRole("radio", { name: "Check layout" }));
  expect(view.getByText(/No screenshots or input/)).toBeTruthy();
  fireEvent.click(view.getByText("Create and preview"));
  await waitFor(() => expect(command).toHaveBeenCalledTimes(2));
  expect(upload).toHaveBeenCalledExactlyOnceWith(
    "w",
    "draft",
    expect.stringContaining('capability: "browser.session"'),
    expect.any(AbortSignal),
  );
  expect(upload.mock.calls[0]?.[2]).not.toContain("computer.window");
});

it("hides local-only starters for a remote workspace even if the Host advertises the capability", async () => {
  const { view } = setup(
    ["optional-steps"],
    ["workspace.changes.read", "git.push", "browser.session", "computer.window"],
    { remoteName: "Remote" },
  );
  expect(await view.findByRole("radio", { name: "Remove duplicate lines" })).toBeTruthy();
  expect(view.queryByRole("radio", { name: "Check layout" })).toBeNull();
  expect(view.queryByRole("radio", { name: "Push new branch" })).toBeNull();
});
