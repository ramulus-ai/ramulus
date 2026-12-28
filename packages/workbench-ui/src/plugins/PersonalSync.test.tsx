import { pluginSingleSource } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { OverlayLayer, OverlayProvider } from "../ui/overlays.tsx";
import { hashSource } from "./community-files.ts";
import type { PluginTarget } from "./connection.ts";
import { PersonalSync } from "./PersonalSync.tsx";

afterEach(cleanup);

async function setup(action: "push" | "conflict") {
  const bundle = await pluginSingleSource("word.ts", "export const n=1", hashSource);
  const account = { login: "example", id: 1 },
    repository = { id: 2, name: "mine", branch: "main" };
  const binding = { bindingId: "bound", account, repository };
  const status = {
    type: "status",
    binding,
    drafts: [
      { draftId: "a", title: "Word", revision: 1 },
      { draftId: "b", title: "Unselected", revision: 1 },
    ],
    links: [],
  };
  const review = {
    type: "review",
    bindingId: "bound",
    handle: "reviewed",
    commit: "a".repeat(40),
    items: [{ action, id: "word", draftId: "a", local: bundle }],
  };
  const personalSync = vi.fn(async (_ws, q) => (q.type === "status" ? status : review));
  const command = vi.fn(async (_type, _input, commandId) => ({
    commandId,
    status: "accepted",
    result: { commit: "b".repeat(40) },
  }));
  const target = {
    id: "local",
    operator: true,
    online: true,
    workspaceId: "w",
    session: new AbortController().signal,
    editingSession: new AbortController().signal,
    api: { personalSync },
    client: { command },
  } as unknown as PluginTarget;
  const view = render(
    <I18nProvider i18n={createI18n("en")}>
      <ShellContext.Provider value={{ platform: {} } as ShellApi}>
        <OverlayProvider>
          <PersonalSync target={target} select={vi.fn()} refresh={vi.fn()} disabled={false} />
          <OverlayLayer />
        </OverlayProvider>
      </ShellContext.Provider>
    </I18nProvider>,
  );
  expect(personalSync).not.toHaveBeenCalled();
  fireEvent.click(view.getByText("Sync with GitHub"));
  fireEvent.click(await view.findByText("Word"));
  fireEvent.click(view.getByText("Review sync"));
  expect(await view.findByText("plugins/word.ts")).toBeTruthy();
  expect(personalSync.mock.calls.at(-1)?.[1]).toEqual({ type: "compare", bindingId: "bound", drafts: ["a"] });
  return { view, command };
}
it("only sends the selected draft after the exact diff and audience confirmation", async () => {
  const { view, command } = await setup("push");
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(view.getByText("Confirm"));
  expect(command).not.toHaveBeenCalled();
  await waitFor(() => expect(view.getAllByText("Confirm")).toHaveLength(2));
  fireEvent.click(view.getAllByText("Confirm")[1]!);
  await waitFor(() =>
    expect(command).toHaveBeenCalledExactlyOnceWith(
      "plugin.sync",
      { workspaceId: "w", decision: { type: "apply", bindingId: "bound", handle: "reviewed" } },
      expect.any(String),
    ),
  );
});
it("does not offer to overwrite a conflict", async () => {
  const { view, command } = await setup("conflict");
  expect(view.queryByText("Confirm")).toBeNull();
  fireEvent.click(view.getByText("Cancel"));
  expect(command).not.toHaveBeenCalled();
});
