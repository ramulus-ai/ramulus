import { type PluginDraft, pluginSingleSource } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { AgentChanges } from "./AgentChanges.tsx";
import { hashSource } from "./community-files.ts";
import type { PluginTarget } from "./connection.ts";

afterEach(cleanup);

async function setup() {
  const base = await pluginSingleSource("first.ts", "export const n=1", hashSource);
  const next = await pluginSingleSource("next.ts", "export const n=2", hashSource);
  const sourceHost = { hostId: "here", dataEpoch: "epoch" };
  const original = {
    ...sourceHost,
    workspaceId: "space",
    draftId: "original",
    revision: 7,
    sourceDigest: base.sourceDigest,
  };
  const editingBase = vi.fn().mockResolvedValue(original);
  const exportSource = vi.fn(async (_ws, id) => (id === original.draftId ? base : next));
  const command = vi.fn(async (type, _input, commandId) => ({
    commandId,
    status: "accepted",
    result: {
      ...(type === "plugin.draft.fork" ? { draftId: "new", revision: "1" } : { draftId: "original", revision: "8" }),
      sourceDigest: next.sourceDigest,
    },
  }));
  const target = {
    operator: true,
    online: true,
    workspaceId: "space",
    sourceHost,
    session: new AbortController().signal,
    editingSession: new AbortController().signal,
    api: { editingBase, exportSource },
    client: { command },
  } as unknown as PluginTarget;
  const draft: PluginDraft = {
    workspaceId: "space",
    draftId: "copy",
    revision: 2,
    previewRevision: 2,
    sourceDigest: next.sourceDigest,
    files: next.files,
    title: "Example",
    status: "ready",
  };
  const open = vi.fn();
  const locale = createI18n("en");
  const tree = (item = draft, offline = false, scope = target) => (
    <I18nProvider i18n={locale}>
      <AgentChanges target={scope} draft={item} original={original} offline={offline} openOriginal={open} />
    </I18nProvider>
  );
  const view = render(tree());
  const compare = () => fireEvent.click(view.getByRole("button", { name: "Compare with original draft" }));
  return { view, tree, target, command, original, draft, open, compare, editingBase, exportSource };
}

it("compares both snapshots without writing and applies only their pinned references after review", async () => {
  const { view, command, original, draft, open, compare } = await setup();
  compare();
  expect(await view.findByText("first.ts")).toBeTruthy();
  expect(view.getByText("next.ts")).toBeTruthy();
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole("button", { name: "Save changes to original draft" }));
  expect(await view.findByText(/Changes saved to the original draft/)).toBeTruthy();
  expect(command).toHaveBeenCalledExactlyOnceWith(
    "plugin.draft.applyCopy",
    {
      workspaceId: "space",
      original,
      draftId: "copy",
      revision: 2,
      sourceDigest: draft.sourceDigest,
    },
    expect.any(String),
  );
  fireEvent.click(view.getByText("Open original draft"));
  expect(open).toHaveBeenCalledExactlyOnceWith("original");
});

it("leaves a changed original intact and opens a separate private draft on request", async () => {
  const { view, command, original, compare, open, editingBase } = await setup();
  editingBase.mockResolvedValue({ ...original, revision: 8 });
  compare();
  expect(await view.findByText(/original draft has changed/)).toBeTruthy();
  expect(view.getByText("first.ts")).toBeTruthy();
  expect(view.queryByText("Save changes to original draft")).toBeNull();
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(view.getByText("Save as a new draft"));
  await waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith("new"));
  expect(command).toHaveBeenCalledExactlyOnceWith(
    "plugin.draft.fork",
    {
      workspaceId: "space",
      draftId: "copy",
      revision: 2,
      title: "Agent copy · Example",
    },
    expect.any(String),
  );
});

it("never offers to apply an unverified, disconnected or foreign revision", async () => {
  const { view, target, tree, compare, draft, command, exportSource } = await setup();
  view.rerender(tree(draft, true));
  compare();
  for (const item of [
    { ...draft, previewRevision: 1 },
    { ...draft, status: "failed" as const },
  ]) {
    view.rerender(tree(item));
    expect(view.queryByText("Compare with original draft")).toBeNull();
  }
  view.rerender(tree(draft, false, { ...target, sourceHost: { hostId: "here", dataEpoch: "other" } }));
  expect(view.container.textContent).toBe("");
  expect(exportSource).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});
