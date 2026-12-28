import type { PluginRun, PluginWorkspacePreview, WorkspaceChangesStreamEvent } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { OverlayLayer, OverlayProvider } from "../ui/overlays.tsx";
import type { PluginTarget } from "./connection.ts";
import { WorkspaceBatchReview } from "./WorkspaceBatchReview.tsx";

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
  rootPath: "src",
  rootDigest: "a".repeat(64),
  treeDigest: "b".repeat(64),
  requestDigest: "c".repeat(64),
  expiresAt: Date.now() + 120000,
  operations,
  changes: [
    { type: "create", path: "generated.ts", beforeVersion: null, afterBytes: 28 },
    { type: "replace", path: "generated.ts", beforeVersion: `sha256:${"d".repeat(24)}`, afterBytes: 29 },
  ],
};

function mount(overrides: Partial<PluginTarget["api"]> = {}) {
  const openWorkspaceRoot = vi.fn(async () => ({
    handle: "root-handle",
    workspaceId: "w",
    rootPath: "src",
    rootDigest: "a".repeat(64),
    treeDigest: "b".repeat(64),
    expiresAt: Date.now() + 120000,
  }));
  const previewWorkspaceBatch = vi.fn(async () => preview);
  const applyWorkspaceBatch = vi.fn(async () => ({
    handle: preview.handle,
    requestDigest: preview.requestDigest,
    applied: preview.operations.length,
    rootDigest: preview.rootDigest,
    treeDigest: preview.treeDigest,
  }));
  const target = {
    workspaceId: "w",
    online: true,
    operator: true,
    session: new AbortController().signal,
    api: { openWorkspaceRoot, previewWorkspaceBatch, applyWorkspaceBatch, ...overrides },
  } as unknown as PluginTarget;
  const refresh = vi.fn();
  const view = render(
    <I18nProvider i18n={createI18n("en")}>
      <OverlayProvider>
        <WorkspaceBatchReview target={target} run={run} offline={false} refresh={refresh} />
        <OverlayLayer />
      </OverlayProvider>
    </I18nProvider>,
  );
  return {
    view,
    target,
    refresh,
    openWorkspaceRoot: target.api.openWorkspaceRoot,
    previewWorkspaceBatch: target.api.previewWorkspaceBatch,
    applyWorkspaceBatch: target.api.applyWorkspaceBatch,
  };
}

it("previews a plugin directory plan and only applies it after confirmation", async () => {
  const { view, openWorkspaceRoot, previewWorkspaceBatch, applyWorkspaceBatch, refresh } = mount();
  fireEvent.change(view.getByLabelText("Workspace"), { target: { value: "src" } });
  fireEvent.click(view.getByText("Review changes"));
  await waitFor(() => expect(previewWorkspaceBatch).toHaveBeenCalledTimes(1));
  expect(openWorkspaceRoot).toHaveBeenCalledWith("w", "src", expect.any(AbortSignal));
  expect(previewWorkspaceBatch).toHaveBeenCalledWith(
    "w",
    { handle: "root-handle", operations },
    expect.any(AbortSignal),
  );
  expect(view.getByText("replace · generated.ts")).toBeTruthy();

  fireEvent.click(view.getByRole("button", { name: "Apply to working copy" }));
  expect(applyWorkspaceBatch).not.toHaveBeenCalled();
  fireEvent.click(await view.findByText("Confirm"));
  await waitFor(() => expect(applyWorkspaceBatch).toHaveBeenCalledTimes(1));
  expect(applyWorkspaceBatch).toHaveBeenCalledWith(
    "w",
    { handle: preview.handle, requestDigest: preview.requestDigest, operations },
    expect.any(AbortSignal),
  );
  expect(refresh).toHaveBeenCalledOnce();
  expect(view.getByText("Working copy updated. The staged version is unchanged.")).toBeTruthy();
});

it("surfaces a stale scope without offering a second write", async () => {
  const { view, openWorkspaceRoot, applyWorkspaceBatch } = mount({
    openWorkspaceRoot: vi.fn(async () => {
      throw Object.assign(Error("scope_changed"), { code: "scope_changed" });
    }),
  });
  fireEvent.click(view.getByText("Review changes"));
  await waitFor(() => expect(openWorkspaceRoot).toHaveBeenCalledTimes(1));
  expect(view.getByText(/action or its scope changed/i)).toBeTruthy();
  expect(applyWorkspaceBatch).not.toHaveBeenCalled();
});

it("withdraws a preview when the watched directory changes", async () => {
  let emit!: (event: WorkspaceChangesStreamEvent) => void;
  const watchWorkspaceFiles = vi.fn(async function* (): AsyncGenerator<WorkspaceChangesStreamEvent> {
    yield await new Promise<WorkspaceChangesStreamEvent>((resolve) => {
      emit = resolve;
    });
  });
  const { view } = mount({ watchWorkspaceFiles });
  fireEvent.click(view.getByText("Review changes"));
  await waitFor(() => {
    expect(view.getByText("cccccccccccc")).toBeTruthy();
    expect(emit).toBeTypeOf("function");
  });
  emit({
    type: "workspace.changes.dirty",
    workspaceId: "w",
    reason: "fs",
    paths: ["src/other.ts"],
    at: Date.now(),
  });
  await waitFor(() => expect(view.getByText(/action or its scope changed/i)).toBeTruthy());
  expect(view.queryByRole("button", { name: "Apply to working copy" })).toBeNull();
});

it("withdraws a root preview when any workspace path changes", async () => {
  let emit!: (event: WorkspaceChangesStreamEvent) => void;
  const watchWorkspaceFiles = vi.fn(async function* (): AsyncGenerator<WorkspaceChangesStreamEvent> {
    yield await new Promise<WorkspaceChangesStreamEvent>((resolve) => {
      emit = resolve;
    });
  });
  const rootPreview = { ...preview, rootPath: "" };
  const { view } = mount({
    watchWorkspaceFiles,
    previewWorkspaceBatch: vi.fn(async () => rootPreview),
  });
  fireEvent.click(view.getByText("Review changes"));
  await waitFor(() => {
    expect(view.getByText("cccccccccccc")).toBeTruthy();
    expect(emit).toBeTypeOf("function");
  });
  emit({
    type: "workspace.changes.dirty",
    workspaceId: "w",
    reason: "fs",
    paths: ["anywhere.ts"],
    at: Date.now(),
  });
  await waitFor(() => expect(view.getByText(/action or its scope changed/i)).toBeTruthy());
  expect(view.queryByRole("button", { name: "Apply to working copy" })).toBeNull();
});

it("offers a relative workspace directory tree without exposing the host path", async () => {
  const workspaceTree = vi.fn(async () => ({
    files: ["README.md", "src/index.ts", "src/ui/view.tsx"],
    truncated: false,
    digest: "tree",
  }));
  const { view, target } = mount();
  Object.assign(target, { client: { workspaceTree } });
  fireEvent.click(view.getByRole("button", { name: "Workspace" }));
  await waitFor(() => expect(view.getByRole("treeitem", { name: "src" })).toBeTruthy());
  expect(workspaceTree).toHaveBeenCalledWith("w", expect.any(AbortSignal));
  fireEvent.click(view.getByRole("treeitem", { name: "src" }));
  expect((view.getByLabelText("Workspace") as HTMLInputElement).value).toBe("src");
  expect(view.queryByText(/\/Users\//)).toBeNull();
});
