import type { PluginRun, PluginWorkspacePreview, WorkspaceChangesStreamEvent } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { OverlayLayer, OverlayProvider } from "../ui/overlays.tsx";
import type { PluginTarget } from "./connection.ts";
import { RunDisplay } from "./PluginView.tsx";

afterEach(cleanup);

const operations = [
  { type: "create" as const, path: "generated.ts", kind: "file" as const, text: "export const ready = true;\n" },
  { type: "replace" as const, path: "generated.ts", text: "export const ready = false;\n" },
];
const run: PluginRun = {
  runId: "run",
  workspaceId: "w",
  installationId: "i",
  generation: 1,
  actionId: "write",
  mode: "read",
  status: "succeeded",
  workspacePlan: operations,
};
const preview: PluginWorkspacePreview = {
  handle: "root-handle",
  workspaceId: "w",
  runId: "run",
  rootPath: "",
  rootDigest: "a".repeat(64),
  treeDigest: "b".repeat(64),
  requestDigest: "c".repeat(64),
  expiresAt: Date.now() + 120000,
  changes: [
    { type: "create", path: "generated.ts", after: "export const ready = true;\n" },
    {
      type: "replace",
      path: "generated.ts",
      beforeVersion: `sha256:${"d".repeat(24)}`,
      before: "export const ready = true;\n",
      after: "export const ready = false;\n",
    },
  ],
};
function mount(overrides: Partial<PluginTarget["api"]> = {}) {
  const reviewWorkspaceBatch = vi.fn(async (_workspace: string, request: { runId: string; rootPath: string }) => ({
    ...preview,
    ...request,
  }));
  const receipt = (commandId: string) => ({
    commandId,
    status: "accepted",
    result: { runId: run.runId, effectId: preview.handle },
  });
  const command = vi.fn(async (_type: string, _body: unknown, id: string) => receipt(id));
  const getReceipt = vi.fn(async (id: string) => receipt(id));
  const client = {
    command,
    getReceipt,
    workspaceTree: vi.fn(async () => ({ files: ["src/ui/view.tsx", "README.md"], truncated: false })),
  };
  const target = {
    workspaceId: "w",
    online: true,
    operator: true,
    session: new AbortController().signal,
    api: { reviewWorkspaceBatch, ...overrides },
    client,
  } as unknown as PluginTarget;
  const refresh = vi.fn();
  const i18n = createI18n("en");
  const display = (state: PluginRun) => (
    <I18nProvider i18n={i18n}>
      <OverlayProvider>
        <RunDisplay target={target} run={state} offline={false} refresh={refresh} />
        <OverlayLayer />
      </OverlayProvider>
    </I18nProvider>
  );
  const view = render(display(run));
  const review = async () => {
    fireEvent.click(view.getByText("Review changes"));
    return await view.findByRole("button", { name: "Apply to working copy" });
  };
  const browse = async () => {
    fireEvent.click(view.getByRole("button", { name: "Browse folders" }));
    fireEvent.click(await view.findByRole("treeitem", { name: "src" }));
  };
  return {
    view,
    client,
    review,
    browse,
    refresh,
    reviewWorkspaceBatch,
    update: (state: PluginRun) => view.rerender(display(state)),
  };
}

it("reviews exact changes, sends only the approval and waits for Host completion", async () => {
  const { view, client, browse, review, refresh, reviewWorkspaceBatch, update } = mount();
  await browse();
  expect(client.workspaceTree).toHaveBeenCalledWith("w", expect.any(AbortSignal));
  expect((view.getByLabelText("Folder") as HTMLInputElement).value).toBe("src");
  const apply = await review();
  expect(reviewWorkspaceBatch).toHaveBeenCalledWith("w", { runId: "run", rootPath: "src" }, expect.any(AbortSignal));
  expect(view.container.querySelector(".plugin-minus")?.textContent).toContain("ready = true");
  expect(view.container.textContent).toContain("ready = false");
  fireEvent.click(apply);
  expect(client.command).not.toHaveBeenCalled();
  fireEvent.click(await view.findByText("Confirm"));
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(client.command).toHaveBeenCalledWith(
    "plugin.workspace.batch.apply",
    {
      workspaceId: "w",
      runId: "run",
      handle: preview.handle,
      requestDigest: preview.requestDigest,
    },
    expect.any(String),
  );
  expect(view.queryByText(/Working copy updated/)).toBeNull();
  expect(view.queryByRole("button", { name: "Apply to working copy" })).toBeNull();
  const { workspacePlan: _plan, ...finished } = run;
  update({ ...finished, patchStatus: "applied" });
  expect(view.getByText(/Working copy updated/)).toBeTruthy();
});

it("uses the original receipt after a lost response without repeating the write", async () => {
  const { view, client, review, refresh, update } = mount();
  client.command.mockRejectedValueOnce(Error("offline"));
  fireEvent.click(await review());
  fireEvent.click(await view.findByText("Confirm"));
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(client.command).toHaveBeenCalledOnce();
  expect(client.getReceipt).toHaveBeenCalledWith(client.command.mock.calls[0]?.[2]);
  update({ ...run, patchStatus: "unknown" });
  expect(view.getByText(/Check the working copy before trying again/)).toBeTruthy();
  expect(view.queryByText(/Working copy updated/)).toBeNull();
});

it("reports a stale scope and invalidates the old preview on a folder change", async () => {
  const { view, review, browse, client, reviewWorkspaceBatch } = mount();
  await review();
  fireEvent.click(view.getByRole("button", { name: "Back" }));
  await browse();
  expect(view.queryByRole("button", { name: "Apply to working copy" })).toBeNull();
  reviewWorkspaceBatch.mockRejectedValueOnce(Error("scope_changed"));
  fireEvent.click(view.getByText("Review changes"));
  expect(await view.findByText(/action or its scope changed/i)).toBeTruthy();
  expect(client.command).not.toHaveBeenCalled();
});

it.each(["", "src"])("withdraws a pending decision when the selected folder '%s' changes", async (rootPath) => {
  let emit!: (event: WorkspaceChangesStreamEvent) => void;
  const watchWorkspaceFiles = vi.fn(async function* () {
    yield await new Promise<WorkspaceChangesStreamEvent>((resolve) => {
      emit = resolve;
    });
  });
  const { view, review, browse, client } = mount({ watchWorkspaceFiles });
  if (rootPath) await browse();
  fireEvent.click(await review());
  const confirm = await view.findByText("Confirm");
  emit({
    type: "workspace.changes.dirty",
    workspaceId: "w",
    reason: "fs",
    paths: [rootPath ? "src/other.ts" : "any.ts"],
    at: Date.now(),
  });
  await waitFor(() => expect(view.getByText(/action or its scope changed/i)).toBeTruthy());
  fireEvent.click(confirm);
  await waitFor(() => expect(view.queryByText("Confirm")).toBeNull());
  expect(client.command).not.toHaveBeenCalled();
  expect(view.queryByRole("button", { name: "Apply to working copy" })).toBeNull();
});

it("expires an idle approval without a filesystem event", async () => {
  const { view, client } = mount({ reviewWorkspaceBatch: async () => ({ ...preview, expiresAt: Date.now() + 20 }) });
  fireEvent.click(view.getByText("Review changes"));
  expect(await view.findByText(/action or its scope changed/i)).toBeTruthy();
  expect(view.queryByRole("button", { name: "Apply to working copy" })).toBeNull();
  expect(client.command).not.toHaveBeenCalled();
});
