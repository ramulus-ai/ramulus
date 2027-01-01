import { EditorView } from "@codemirror/view";
import { type PluginDraft, pluginDirectorySource } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { isMacPlatform } from "../state/shortcuts.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider } from "../ui/overlays.tsx";
import { hashSource } from "./community-files.ts";
import type { PluginTarget } from "./connection.ts";
import { DraftSource, hasUnsavedSource } from "./DraftSource.tsx";

afterEach(cleanup);

const draft: PluginDraft = {
  draftId: "draft",
  revision: 1,
  sourceDigest: "a".repeat(64),
  workspaceId: "ws",
  title: "Labels",
  status: "ready",
  files: [
    { path: "plugin.ts", blobId: "entry" },
    { path: "lib/old.ts", blobId: "module" },
  ],
};

function setup(features = ["draft-watch", "draft-agent-copy"]) {
  const editing = new AbortController();
  const revision = vi.fn(async (_w: string, _d: string, n: number, path?: string) => ({
    revision: n,
    files: draft.files,
    source: path === "plugin.ts" ? "old entry" : "old module",
  }));
  const upload = vi.fn(async (_w: string, _d: string, text: string) => ({ blobId: text }));
  const command = vi.fn(async (type: string, input: { draftId: string; baseRevision: number }, commandId: string) => ({
    status: "accepted",
    commandId,
    result:
      type === "plugin.draft.fork"
        ? { draftId: "copy", revision: "1", sourceDigest: draft.sourceDigest }
        : { draftId: input.draftId, revision: String(input.baseRevision + 1), sourceDigest: "c".repeat(64) },
  }));
  const target = {
    id: "local",
    operator: true,
    workspaceId: "ws",
    online: true,
    session: new AbortController().signal,
    editingSession: editing.signal,
    sourceHost: { hostId: "here", dataEpoch: "epoch" },
    api: { revision, upload, capabilities: async () => ({ features }) },
    client: { command },
  } as unknown as PluginTarget;
  const askAgent = vi.fn();
  const refresh = vi.fn(),
    openCopy = vi.fn();
  const ui = createUiStore(null);
  const i18n = createI18n("en");
  const tree = (current = draft, offline = false, key = 0) => (
    <I18nProvider i18n={i18n}>
      <UiContext.Provider value={ui}>
        <OverlayProvider>
          <DraftSource
            key={key}
            draft={current}
            target={target}
            offline={offline}
            refresh={refresh}
            openCopy={openCopy}
            askAgent={askAgent}
          />
          <OverlayLayer />
        </OverlayProvider>
      </UiContext.Provider>
    </I18nProvider>
  );
  const view = render(tree());
  fireEvent.click(view.getByText(/Source and changes · 2/));
  const click = async (name: string) => fireEvent.click(await view.findByRole("button", { name }));
  const editor = (path: string) =>
    waitFor(() => {
      const content = view.getByRole("textbox", { name: path });
      const instance = EditorView.findFromDOM(content);
      if (!instance) throw Error("Waiting for editor");
      return instance;
    });
  const edit = async (path: string, text: string) => {
    if (path === "Path") {
      fireEvent.change(await view.findByRole("textbox", { name: path }), { target: { value: text } });
      return;
    }
    const instance = await editor(path);
    await waitFor(() => expect(instance.state.readOnly).toBe(false));
    act(() => instance.dispatch({ changes: { from: 0, to: instance.state.doc.length, insert: text } }));
  };
  return { askAgent, tree, view, click, edit, editor, target, editing, revision, upload, command, refresh, openCopy };
}

it.each([true, false])("requires the original binding and current team directory support (%s)", async (available) => {
  const { view, tree, revision, command } = setup([
    "draft-watch",
    "private-source-bundle",
    ...(available ? ["private-directory"] : []),
  ]);
  const provenance = { kind: "directory" as const, name: "Team files", id: "labels", sourceDigest: "d".repeat(64) };
  view.rerender(tree({ ...draft, provenance }));
  fireEvent.click(await view.findByText("File actions"));
  expect(view.getByText("Private directory")).toBeTruthy();
  expect(view.getByText("Adapted locally")).toBeTruthy();
  expect(view.queryByText("Review update")).toBeNull();
  const sourceOrigin = { ...provenance, sourceId: "team", revision: 1 };
  view.rerender(tree({ ...draft, provenance, sourceOrigin }));
  expect(!!view.queryByText("Review update")).toBe(available);
  expect(view.getAllByText(/Team files/)).toHaveLength(1);
  expect(revision).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});

it("shows personal sync only for a saved source with that provenance", async () => {
  const { view, tree } = setup();
  await view.findByText("Ask an Agent to edit it");
  expect(view.queryByText("Personal GitHub sync")).toBeNull();
  view.rerender(tree({ ...draft, provenance: { kind: "sync", sourceDigest: draft.sourceDigest! } }));
  expect(view.getByText("Personal GitHub sync")).toBeTruthy();
  expect(view.queryByText("Adapted locally")).toBeNull();
});

it("shares only the saved revision on an explicit handoff and disables it during local edits", async () => {
  const { view, askAgent, edit, upload, command, click } = setup();
  const button = await view.findByRole("button", { name: "Ask an Agent to edit it" });
  fireEvent.click(button);
  expect(askAgent).toHaveBeenCalledExactlyOnceWith(draft);
  await click("plugin.ts");
  await edit("plugin.ts", "local only");
  expect(button.hasAttribute("disabled")).toBe(true);
  fireEvent.click(button);
  expect(askAgent).toHaveBeenCalledOnce();
  expect(upload).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});

it("saves a rename, an import edit and a new module as one conditional revision", async () => {
  const { click, edit, view, target, command, upload, refresh } = setup();
  await click("lib/old.ts");
  await click("Rename");
  await edit("Path", "lib/new.ts");
  await click("Rename");
  await click("New file");
  await edit("Path", "lib/New.ts");
  expect(view.getByRole("button", { name: "New file" }).hasAttribute("disabled")).toBe(true);
  await edit("Path", "lib/extra.ts");
  await click("New file");
  await edit("lib/extra.ts", "new module");
  await click("plugin.ts");
  await edit("plugin.ts", "new imports");
  expect(hasUnsavedSource(target, "draft")).toBe(true);
  expect(upload).not.toHaveBeenCalled();
  await click("Save all and preview");
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(upload).toHaveBeenCalledTimes(2);
  expect(command).toHaveBeenCalledExactlyOnceWith(
    "plugin.draft.checkpoint",
    {
      workspaceId: "ws",
      draftId: "draft",
      baseRevision: 1,
      editingBase: { ...target.sourceHost, sourceDigest: draft.sourceDigest },
      files: [
        { path: "plugin.ts", blobId: "new imports" },
        { path: "lib/new.ts", blobId: "module" },
        { path: "lib/extra.ts", blobId: "new module" },
      ],
      deletes: ["lib/old.ts"],
    },
    expect.any(String),
  );
  expect(hasUnsavedSource(target, "draft")).toBe(false);
});

async function historySetup() {
  const source = (name: string) =>
    pluginDirectorySource(
      "labels",
      [
        { path: "plugin.ts", source: `export { label } from "./lib/${name}";` },
        { path: `lib/${name}.ts`, source: `export const label = "${name}";` },
        { path: "shared.ts", source: "export const count = 1;" },
      ],
      hashSource,
    );
  const [prior, current] = await Promise.all([source("old"), source("new")]);
  const at = (n: number) => (n === 1 ? prior : current);
  const refs = (bundle: typeof prior) => bundle.files.map(({ path, blobId }) => ({ path, blobId }));
  const f = setup(["draft-watch", "private-source-bundle"]);
  f.revision.mockImplementation(async (_w, _d, n, path) => ({
    revision: n,
    files: refs(at(n)),
    source: at(n).files.find((row) => row.path === path)?.source ?? "",
  }));
  const exportSource = vi.fn(async (_w: string, _d: string, n: number) => at(n));
  Object.assign(f.target.api, { exportSource });
  f.command.mockImplementation(async (_type, _input, commandId) => ({
    status: "accepted",
    commandId,
    result: { draftId: draft.draftId, revision: "3", sourceDigest: prior.sourceDigest },
  }));
  const latest = { ...draft, revision: 2, sourceDigest: current.sourceDigest, files: refs(current) };
  f.view.rerender(f.tree(latest));
  await f.view.findByRole("button", { name: "− lib/old.ts" });
  return { ...f, latest, exportSource, prior, changed: refs(prior).filter((file) => file.path !== "shared.ts") };
}

it("reviews and restores a whole revision in one checkpoint without reuploading files", async () => {
  const { click, view, exportSource, command, upload, refresh, latest, prior, changed, target } = await historySetup();
  const { pending, resume } = pause();
  exportSource.mockImplementationOnce(async () => {
    await pending;
    return prior;
  });
  await click("Restore this version");
  expect(view.getByRole("button", { name: "Restore this version" }).hasAttribute("disabled")).toBe(true);
  resume();
  const save = await view.findByRole("button", { name: "Save and preview" });
  expect(exportSource.mock.calls.map((call) => call[2])).toEqual([1, 2]);
  expect(view.getByText("Add").closest("summary")?.textContent).toContain("lib/old.ts");
  expect(view.getByText("Remove").closest("summary")?.textContent).toContain("lib/new.ts");
  expect(view.getByText("Modified").closest("summary")?.textContent).toContain("plugin.ts");
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(save);
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(command).toHaveBeenCalledExactlyOnceWith(
    "plugin.draft.checkpoint",
    {
      workspaceId: "ws",
      draftId: "draft",
      baseRevision: 2,
      editingBase: { ...target.sourceHost, sourceDigest: latest.sourceDigest },
      files: changed,
      deletes: ["lib/new.ts"],
    },
    expect.any(String),
  );
  expect(upload).not.toHaveBeenCalled();
});

it("blocks whole-revision restore while an editor has unsaved changes", async () => {
  const { click, edit, target, view, exportSource, command } = await historySetup();
  await click("± plugin.ts");
  await edit("plugin.ts", "local change");
  const restore = view.getByRole("button", { name: "Restore this version" });
  expect(restore.hasAttribute("disabled")).toBe(true);
  fireEvent.click(restore);
  expect(hasUnsavedSource(target, "draft")).toBe(true);
  expect(exportSource).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});

it("invalidates a whole-revision restore review after a concurrent save", async () => {
  const { click, tree, view, latest, command } = await historySetup();
  await click("Restore this version");
  const save = await view.findByRole("button", { name: "Save and preview" });
  expect(save.hasAttribute("disabled")).toBe(false);
  view.rerender(tree({ ...latest, revision: 3, sourceDigest: "b".repeat(64) }));
  await waitFor(() => {
    const pending = view.queryByRole("button", { name: "Save and preview" });
    expect(!pending || pending.hasAttribute("disabled")).toBe(true);
  });
  expect(command).not.toHaveBeenCalled();
});

it("keeps opened buffers offline across remounts but never after losing the editing session", async () => {
  const { tree, click, view, edit, editor, revision, command, target, editing } = setup();
  await click("plugin.ts");
  await edit("plugin.ts", "first");
  await click("lib/old.ts");
  await edit("lib/old.ts", "second");
  view.rerender(tree(draft, true, 1));
  fireEvent.click(view.getByRole("button", { name: /plugin.ts Modified/ }));
  expect((await editor("plugin.ts")).state.doc.toString()).toBe("first");
  await edit("plugin.ts", "offline");
  expect(view.getByText("Save all and preview").hasAttribute("disabled")).toBe(true);
  expect(revision).toHaveBeenCalledTimes(2);
  expect(command).not.toHaveBeenCalled();
  expect(hasUnsavedSource(target, "draft")).toBe(true);
  editing.abort();
  view.rerender(tree(draft, false, 2));
  expect(hasUnsavedSource(target, "draft")).toBe(false);
  expect(view.queryByRole("textbox", { name: "plugin.ts" })).toBeNull();
});

it("submits the whole batch only to a copy after a concurrent save, and retains it there if uploading fails", async () => {
  const { tree, click, view, edit, upload, command, openCopy, target } = setup();
  await click("plugin.ts");
  await edit("plugin.ts", "changed");
  await click("lib/old.ts");
  await click("Remove");
  view.rerender(tree({ ...draft, revision: 2, sourceDigest: "b".repeat(64) }));
  expect(view.queryByText("Save all and preview")).toBeNull();
  upload.mockRejectedValueOnce(Error("offline"));
  await click("Make a private copy");
  await waitFor(() => expect(openCopy).toHaveBeenCalledWith("copy"));
  expect(command).toHaveBeenCalledExactlyOnceWith(
    "plugin.draft.fork",
    { draftId: "draft", revision: 1, title: "Labels", workspaceId: "ws" },
    expect.any(String),
  );
  expect(upload).toHaveBeenCalledWith("ws", "copy", "changed", target.session);
  expect(hasUnsavedSource(target, "draft")).toBe(false);
  expect(hasUnsavedSource(target, "copy")).toBe(true);
  view.rerender(tree({ ...draft, draftId: "copy" }, false, 1));
  await click("Save all and preview");
  await waitFor(() => expect(command).toHaveBeenCalledTimes(2));
  expect(command.mock.calls[1]?.[1]).toMatchObject({
    draftId: "copy",
    baseRevision: 1,
    files: [{ path: "plugin.ts", blobId: "changed" }],
    deletes: ["lib/old.ts"],
  });
});

it("protects a same-number restore and confirms before discarding multiple files", async () => {
  const { tree, click, view, edit, command, target } = setup();
  await click("plugin.ts");
  await edit("plugin.ts", "changed");
  await click("lib/old.ts");
  await edit("lib/old.ts", "later");
  view.rerender(tree({ ...draft, sourceDigest: "d".repeat(64) }));
  expect(view.getByText("Make a private copy").hasAttribute("disabled")).toBe(true);
  await click("Discard changes");
  expect(await view.findByText(/2 files have unsaved changes/)).toBeTruthy();
  await click("Cancel");
  expect(hasUnsavedSource(target, "draft")).toBe(true);
  expect(command).not.toHaveBeenCalled();
});

function pause() {
  let resume!: () => void;
  const pending = new Promise<void>((resolve) => {
    resume = resolve;
  });
  return { pending, resume };
}

it.each(["open", "save", "shortcut"])(
  "ignores a late %s after leaving and editing the same draft again",
  async (operation) => {
    const { view, tree, click, edit, editor, revision, upload, command, target } = setup();
    const { pending, resume } = pause();
    await click("plugin.ts");
    await edit("plugin.ts", "snapshot");
    if (operation === "open") {
      revision.mockImplementationOnce(async () => {
        await pending;
        return { files: draft.files, source: "delayed", revision: 1 };
      });
      await click("lib/old.ts");
      expect(revision).toHaveBeenCalledTimes(2);
    } else {
      upload.mockImplementationOnce(async () => {
        await pending;
        return { blobId: "snapshot" };
      });
      if (operation === "save") await click("Save and preview");
      else
        fireEvent.keyDown((await editor("plugin.ts")).contentDOM, {
          key: "s",
          code: "KeyS",
          ctrlKey: !isMacPlatform(),
          metaKey: isMacPlatform(),
        });
      await waitFor(() => expect(upload).toHaveBeenCalledOnce());
    }
    view.rerender(tree(draft, false, 1));
    await edit("plugin.ts", "new buffer");
    await act(async () => {
      resume();
      await pending;
    });
    expect(command).toHaveBeenCalledTimes(operation === "open" ? 0 : 1);
    expect(hasUnsavedSource(target, "draft")).toBe(true);
    view.rerender(tree(draft, false, 2));
    expect((await editor("plugin.ts")).state.doc.toString()).toBe("new buffer");
    expect(view.queryByText("Make a private copy")).toBeNull();
  },
);

it("does not accept typing in a deleted historical path outside the pending shortcut checkpoint", async () => {
  const { tree, click, view, edit, editor, upload, command, refresh } = setup();
  const { pending, resume } = pause();
  view.rerender(tree({ ...draft, revision: 2, files: draft.files.slice(0, 1) }));
  await view.findByRole("button", { name: /− lib\/old.ts/ });
  await click("plugin.ts");
  await edit("plugin.ts", "new entry");
  await click("− lib/old.ts");
  const field = await editor("lib/old.ts");
  await waitFor(() => expect(field.state.readOnly).toBe(false));
  upload.mockImplementationOnce(async () => {
    await pending;
    return { blobId: "new" };
  });
  fireEvent.keyDown(field.contentDOM, { key: "s", code: "KeyS", ctrlKey: !isMacPlatform(), metaKey: isMacPlatform() });
  await waitFor(() => expect(upload).toHaveBeenCalledOnce());
  expect(field.state.readOnly).toBe(true);
  resume();
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(command.mock.calls[0]?.[1]).toMatchObject({
    files: [{ path: "plugin.ts", blobId: "new" }],
    deletes: [],
  });
});

it("keeps an undo made during shortcut save even after leaving before the receipt", async () => {
  const { tree, click, view, edit, editor, upload, target, command } = setup();
  const { pending, resume } = pause();
  await click("plugin.ts");
  await edit("plugin.ts", "snapshot");
  upload.mockImplementationOnce(async () => {
    await pending;
    return { blobId: "snapshot" };
  });
  fireEvent.keyDown((await editor("plugin.ts")).contentDOM, {
    key: "s",
    code: "KeyS",
    ctrlKey: !isMacPlatform(),
    metaKey: isMacPlatform(),
  });
  await waitFor(() => expect(upload).toHaveBeenCalledOnce());
  await edit("plugin.ts", "old entry");
  view.rerender(<div />);
  await act(async () => {
    resume();
    await pending;
  });
  expect(command).toHaveBeenCalledOnce();
  expect(hasUnsavedSource(target, "draft")).toBe(true);
  view.rerender(tree({ ...draft, revision: 2, sourceDigest: "c".repeat(64) }, false, 1));
  expect((await editor("plugin.ts")).state.doc.toString()).toBe("old entry");
  await click("Save and preview");
  await waitFor(() => expect(command).toHaveBeenCalledTimes(2));
  expect(command.mock.calls[1]?.[1]).toMatchObject({
    baseRevision: 2,
    files: [{ path: "plugin.ts", blobId: "old entry" }],
  });
});
