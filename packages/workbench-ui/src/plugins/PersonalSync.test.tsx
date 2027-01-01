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

function renderPanel(api: unknown, client: unknown, select = vi.fn(), shell: Partial<ShellApi> = {}) {
  const target = {
    id: "local",
    operator: true,
    online: true,
    workspaceId: "w",
    session: new AbortController().signal,
    editingSession: new AbortController().signal,
    api,
    client,
  } as unknown as PluginTarget;
  return render(
    <I18nProvider i18n={createI18n("en")}>
      <ShellContext.Provider value={{ platform: {}, ...shell } as ShellApi}>
        <OverlayProvider>
          <PersonalSync target={target} select={select} refresh={vi.fn()} disabled={false} />
          <OverlayLayer />
        </OverlayProvider>
      </ShellContext.Provider>
    </I18nProvider>,
  );
}

async function setup(action: "push" | "conflict" | "removed") {
  const bundle = await pluginSingleSource("word.ts", "export const n=1", hashSource);
  const remote = await pluginSingleSource("word.ts", "export const n=2", hashSource);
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
    items: [{ action, id: "word", draftId: "a", local: bundle, ...(action === "conflict" ? { remote } : {}) }],
  };
  const personalSync = vi.fn(async (_ws, q) => {
    if (q.type === "status") return status;
    if (q.type === "browse") {
      const cursor = q.cursor ?? { tip: review.commit, page: 1 };
      const commit = q.commit ?? review.commit;
      return {
        type: "browse",
        commit,
        cursor,
        entries: commit === review.commit ? [] : ["word"],
        more: cursor.page === 1,
        history:
          cursor.page === 1
            ? Array.from({ length: 30 }, (_, i) => ({ commit: i.toString(16).padStart(2, "0").padEnd(40, "f") }))
            : [{ commit: "e".repeat(40), at: 1700000000000 }],
      };
    }
    if (q.type === "restore")
      return { ...review, commit: q.commit, handle: "copy-reviewed", items: [{ action: "copy", id: "word", remote }] };
    return review;
  });
  const select = vi.fn();
  const command = vi.fn(async (_type, input, commandId) => ({
    commandId,
    status: "accepted",
    result: input.decision.handle === "copy-reviewed" ? { draftId: "independent" } : { commit: "b".repeat(40) },
  }));
  const view = renderPanel({ personalSync }, { command }, select);
  expect(personalSync).not.toHaveBeenCalled();
  fireEvent.click(view.getByText("Sync with GitHub"));
  fireEvent.click(await view.findByText("Word"));
  fireEvent.click(view.getByText("Review sync"));
  expect(await view.findByText("plugins/word.ts")).toBeTruthy();
  expect(personalSync.mock.calls.at(-1)?.[1]).toEqual({ type: "compare", bindingId: "bound", drafts: ["a"] });
  return { view, command, personalSync, select };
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

it("restores a conflict as an independent draft after reviewing the pinned remote commit", async () => {
  const { view, command, personalSync, select } = await setup("conflict");
  fireEvent.click(view.getByText("Restore as a new draft"));
  const confirm = await view.findByText("Confirm");
  expect(personalSync.mock.calls.at(-1)?.[1]).toEqual({
    type: "restore",
    id: "word",
    bindingId: "bound",
    commit: "a".repeat(40),
  });
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  await waitFor(() => expect(select).toHaveBeenCalledExactlyOnceWith("independent"));
  expect(command).toHaveBeenCalledExactlyOnceWith(
    "plugin.sync",
    { workspaceId: "w", decision: { type: "apply", bindingId: "bound", handle: "copy-reviewed" } },
    expect.any(String),
  );
});

it("restores a deleted plugin from page two only after reviewing its pinned commit", async () => {
  const { view, command, personalSync, select } = await setup("removed");
  const tip = "a".repeat(40);
  const older = "e".repeat(40);
  const browse = { type: "browse", bindingId: "bound" };
  expect(view.queryByText("Confirm")).toBeNull();
  fireEvent.click(view.getByText("Restore from GitHub"));
  const picker = (await view.findByRole("combobox", { name: "Revision history" })) as HTMLSelectElement;
  expect(personalSync.mock.calls.at(-1)?.[1]).toEqual(browse);
  expect(picker.value).toBe(tip);
  expect(view.queryByText("Restore as a new draft")).toBeNull();
  fireEvent.click(view.getByText("Older commits"));
  const entry = await view.findByRole("option", { name: /eeeeeeeeeeee/ });
  expect(entry.textContent).toContain(
    new Intl.DateTimeFormat("en", { dateStyle: "short", timeStyle: "short" }).format(1700000000000),
  );
  expect(personalSync.mock.calls.at(-1)?.[1]).toEqual({ ...browse, commit: tip, cursor: { tip, page: 2 } });
  expect(picker.value).toBe(tip);
  expect(view.queryByText("Restore as a new draft")).toBeNull();
  fireEvent.change(picker, { target: { value: older } });
  expect(await view.findByText("word")).toBeTruthy();
  expect(personalSync.mock.calls.at(-1)?.[1]).toEqual({ ...browse, commit: older, cursor: { tip, page: 2 } });
  fireEvent.click(view.getByText("Newer commits"));
  await waitFor(() => expect(picker.options).toHaveLength(31));
  expect(personalSync.mock.calls.at(-1)?.[1]).toEqual({ ...browse, commit: older, cursor: { tip, page: 1 } });
  expect(picker.value).toBe(older);
  fireEvent.click(view.getByText("Restore as a new draft"));
  const confirm = await view.findByText("Confirm");
  expect(personalSync.mock.calls.at(-1)?.[1]).toEqual({
    type: "restore",
    bindingId: "bound",
    id: "word",
    commit: older,
  });
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  await waitFor(() => expect(select).toHaveBeenCalledExactlyOnceWith("independent"));
  expect(command).toHaveBeenCalledOnce();
});

it("retains the selected commit on a failed page read and can restart from the latest tip", async () => {
  const { view, command, personalSync } = await setup("removed");
  fireEvent.click(view.getByText("Restore from GitHub"));
  const picker = (await view.findByRole("combobox", { name: "Revision history" })) as HTMLSelectElement;
  const revision = picker.options[1]!.value;
  fireEvent.change(picker, { target: { value: revision } });
  expect(await view.findByText("word")).toBeTruthy();
  personalSync.mockRejectedValueOnce(Object.assign(Error("redacted"), { code: "github_unavailable" }));
  fireEvent.click(view.getByText("Older commits"));
  expect(await view.findByText(/GitHub is unavailable/)).toBeTruthy();
  expect(picker.value).toBe(revision);
  fireEvent.click(view.getByText("Back to latest"));
  await waitFor(() => expect(picker.value).toBe("a".repeat(40)));
  expect(personalSync.mock.calls.at(-1)?.[1]).toEqual({ type: "browse", bindingId: "bound" });
  expect(view.queryByText(/GitHub is unavailable/)).toBeNull();
  expect(view.queryByText("Restore as a new draft")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it("refreshes the private repository list after a lost creation reply instead of offering another write", async () => {
  const account = { login: "example", id: 1 };
  const repository = { id: 2, name: "ramulus-plugins", branch: "main" };
  const command = vi.fn(async (_type, _input, _id) => {
    throw Error("disconnected");
  });
  const getReceipt = vi.fn(async (commandId) => ({
    commandId,
    status: "rejected",
    error: { code: "outcome_unknown" },
  }));
  const personalSync = vi.fn(async (_ws, q) => {
    if (q.type === "status") return { type: "status", binding: null, links: [], drafts: [] };
    return { type: "account", account, repositories: command.mock.calls.length ? [repository] : [], more: false };
  });
  const view = renderPanel({ personalSync }, { command, getReceipt });
  fireEvent.click(view.getByText("Sync with GitHub"));
  fireEvent.click(await view.findByText("Create private ramulus-plugins"));
  fireEvent.click(await view.findByText("Confirm"));
  const reconnect = await view.findByText("Connect a private repository");
  expect(getReceipt).toHaveBeenCalledExactlyOnceWith(command.mock.calls[0]?.at(2));
  expect(view.queryByText("Create private ramulus-plugins")).toBeNull();
  fireEvent.click(reconnect);
  expect(await view.findByText("ramulus-plugins")).toBeTruthy();
  expect(personalSync.mock.calls.map((call) => call[1].type)).toEqual(["status", "account", "status", "account"]);
  expect(command).toHaveBeenCalledOnce();
});

it("links an empty private repository for README setup and retries binding only after confirmation", async () => {
  const account = { login: "example", id: 1 };
  const repository = { id: 2, name: "ramulus-plugins", branch: "main" };
  const personalSync = vi
    .fn()
    .mockResolvedValueOnce({ type: "status", binding: null })
    .mockResolvedValueOnce({ type: "account", account, repositories: [repository], more: false })
    .mockResolvedValueOnce({
      type: "status",
      binding: { bindingId: "bound", account, repository },
      drafts: [],
      links: [],
    });
  const command = vi
    .fn()
    .mockImplementationOnce(async (_type, _input, commandId) => ({
      commandId,
      status: "rejected",
      error: { code: "github_repo_empty" },
    }))
    .mockImplementationOnce(async (_type, _input, commandId) => ({ commandId, status: "accepted", result: {} }));
  const openExternal = vi.fn();
  const view = renderPanel({ personalSync }, { command }, vi.fn(), { platform: { kind: "web", openExternal } });
  fireEvent.click(view.getByText("Sync with GitHub"));
  fireEvent.click(await view.findByText(repository.name));
  fireEvent.click(await view.findByText("Confirm"));
  expect(await view.findByText(/README/)).toBeTruthy();
  expect(openExternal).not.toHaveBeenCalled();
  fireEvent.click(view.getByText("example/ramulus-plugins"));
  expect(openExternal).toHaveBeenCalledExactlyOnceWith("https://github.com/example/ramulus-plugins");
  expect(view.queryByText(repository.name)).toBeNull();
  fireEvent.click(view.getByText("Retry"));
  const retry = await view.findByText("Confirm");
  expect(command).toHaveBeenCalledOnce();
  fireEvent.click(retry);
  expect(await view.findByText("Disconnect repository")).toBeTruthy();
  expect(view.queryByText(/README/)).toBeNull();
  expect(command.mock.calls.map(([, input]) => input.decision)).toEqual([
    { type: "bind", account, repository },
    { type: "bind", account, repository },
  ]);
});

it("offers the right recovery at each step and retries only the account read", async () => {
  const personalSync = vi
    .fn()
    .mockResolvedValueOnce({ type: "status", binding: null })
    .mockRejectedValueOnce(Object.assign(Error("redacted"), { code: "github_cli_missing" }))
    .mockResolvedValueOnce({ type: "status", binding: null })
    .mockRejectedValueOnce(Object.assign(Error("redacted"), { code: "github_login_required" }))
    .mockResolvedValueOnce({ type: "status", binding: null })
    .mockRejectedValueOnce(Object.assign(Error("redacted"), { code: "github_unavailable" }))
    .mockResolvedValueOnce({ type: "status", binding: null })
    .mockResolvedValueOnce({ type: "account", account: { id: 1, login: "example" }, repositories: [], more: false });
  const command = vi.fn(),
    openSettings = vi.fn(),
    writeClipboardText = vi.fn(async () => {});
  const view = renderPanel({ personalSync }, { command }, vi.fn(), {
    openSettings,
    platform: { kind: "web", device: { writeClipboardText } },
  });
  fireEvent.click(view.getByText("Sync with GitHub"));
  fireEvent.click(await view.findByText("Native CLI tools"));
  expect(openSettings).toHaveBeenCalledWith("nativeCli", "nativeCli.gh");
  fireEvent.click(view.getByText("Retry"));
  fireEvent.click(await view.findByText("Copy command"));
  await waitFor(() =>
    expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith("gh auth login --hostname github.com --web"),
  );
  fireEvent.click(view.getByText("Retry"));
  expect(await view.findByText(/GitHub is unavailable/)).toBeTruthy();
  expect(view.queryByText("Copy command")).toBeNull();
  expect(view.queryByText("redacted")).toBeNull();
  fireEvent.click(view.getByText("Retry"));
  expect(await view.findByText("Create private ramulus-plugins")).toBeTruthy();
  expect(command).not.toHaveBeenCalled();
});

it("keeps a dedicated repository visible and lets the operator filter other choices before binding", async () => {
  const repositories = Array.from({ length: 16 }, (_, i) => ({ name: `repo-${i}`, id: i + 1, branch: "main" }));
  repositories.push({ name: "Ramulus-Plugins", id: 17, branch: "main" });
  const personalSync = vi
    .fn()
    .mockResolvedValueOnce({ type: "status", binding: null })
    .mockResolvedValueOnce({
      type: "account",
      account: { login: "example", id: 1 },
      repositories,
      more: false,
    });
  const command = vi.fn();
  const view = renderPanel({ personalSync }, { command });
  fireEvent.click(view.getByText("Sync with GitHub"));
  expect(await view.findByText("Ramulus-Plugins")).toBeTruthy();
  expect(view.queryByText("Create private ramulus-plugins")).toBeNull();
  expect(view.queryByText("repo-15")).toBeNull();
  fireEvent.change(view.getByRole("searchbox"), { target: { value: "REPO-15" } });
  fireEvent.click(view.getByText("repo-15"));
  expect(await view.findByText(/example\/repo-15/)).toBeTruthy();
  expect(command).not.toHaveBeenCalled();
  expect(personalSync).toHaveBeenCalledTimes(2);
});

it.each([true, false])(
  "waits for the next page before offering the dedicated repository (exists %s)",
  async (exists) => {
    const account = { login: "example", id: 1 };
    const repository = { id: 101, name: "ramulus-plugins", branch: "main" };
    const repositories = Array.from({ length: 100 }, (_, id) => ({ id: id + 1, name: `repo-${id}`, branch: "main" }));
    const personalSync = vi
      .fn()
      .mockResolvedValueOnce({ type: "status", binding: null })
      .mockResolvedValueOnce({ type: "account", account, repositories, more: true })
      .mockResolvedValueOnce({ type: "account", account, repositories: exists ? [repository] : [], more: false })
      .mockResolvedValue({
        type: "status",
        binding: { bindingId: "bound", account, repository },
        drafts: [],
        links: [],
      });
    const command = vi.fn(async (_type, _input, commandId) => ({ commandId, status: "accepted" }));
    const view = renderPanel({ personalSync }, { command });
    fireEvent.click(view.getByText("Sync with GitHub"));
    const more = await view.findByText("Show more");
    expect(view.queryByText("Create private ramulus-plugins")).toBeNull();
    fireEvent.click(more);
    const choice = await view.findByText(exists ? repository.name : "Create private ramulus-plugins");
    expect(personalSync.mock.calls.at(-1)?.[1]).toEqual({ type: "account", page: 2 });
    expect(command).not.toHaveBeenCalled();
    if (exists) expect(view.queryByText("Create private ramulus-plugins")).toBeNull();
    fireEvent.click(choice);
    fireEvent.click(await view.findByText("Confirm"));
    await waitFor(() =>
      expect(command).toHaveBeenCalledExactlyOnceWith(
        "plugin.sync",
        { workspaceId: "w", decision: exists ? { type: "bind", account, repository } : { type: "create", account } },
        expect.any(String),
      ),
    );
  },
);

it("starts again at page one if the GitHub account changes while paging", async () => {
  const account = { id: 2, login: "new-account" };
  const repository = { id: 1, name: "ramulus-plugins", branch: "main" };
  const personalSync = vi
    .fn()
    .mockResolvedValueOnce({ type: "status", binding: null })
    .mockResolvedValueOnce({ type: "account", account: { id: 1, login: "old-account" }, repositories: [], more: true })
    .mockResolvedValueOnce({ type: "account", account, repositories: [], more: false })
    .mockResolvedValueOnce({ type: "account", account, repositories: [repository], more: true });
  const view = renderPanel({ personalSync }, { command: vi.fn() });
  fireEvent.click(view.getByText("Sync with GitHub"));
  fireEvent.click(await view.findByText("Show more"));
  expect(await view.findByText(repository.name)).toBeTruthy();
  expect(view.queryByText("old-account")).toBeNull();
  expect(view.queryByText("Create private ramulus-plugins")).toBeNull();
  expect(personalSync.mock.calls.slice(1).map(([, request]) => request.page)).toEqual([1, 2, 1]);
});

it("links to the last successful commit without starting another sync", async () => {
  const commit = "a".repeat(40);
  const personalSync = vi.fn().mockResolvedValue({
    type: "status",
    binding: {
      bindingId: "bound",
      account: { login: "example", id: 1 },
      repository: { name: "mine", id: 2, branch: "main" },
    },
    drafts: [{ draftId: "d", title: "Word", revision: 2 }],
    links: [{ draftId: "d", id: "word", commit, at: 1234 }],
  });
  const command = vi.fn(),
    openExternal = vi.fn();
  const view = renderPanel({ personalSync }, { command }, vi.fn(), {
    platform: { kind: "web", openExternal },
  });
  fireEvent.click(view.getByText("Sync with GitHub"));
  const row = await view.findByRole("group", { name: "Word" });
  const link = await view.findByText(commit.slice(0, 12));
  expect(row.contains(link)).toBe(true);
  expect(row.contains(view.getByText("Stop syncing"))).toBe(true);
  fireEvent.click(link);
  expect(openExternal).toHaveBeenCalledExactlyOnceWith(`https://github.com/example/mine/commit/${commit}`);
  expect(personalSync).toHaveBeenCalledOnce();
  expect(command).not.toHaveBeenCalled();
});
