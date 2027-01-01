import type { PluginPushReview, PluginRun } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { OverlayLayer, OverlayProvider } from "../ui/overlays.tsx";
import type { PluginTarget } from "./connection.ts";
import { RunDisplay } from "./PluginView.tsx";

afterEach(cleanup);

const branch = { repo: "team/demo", head: "fix/preview", headSha: "a".repeat(40) };
const account = { id: "team", revision: "c".repeat(64), label: "Team" };
const destination = { ...branch, accounts: [account, { ...account, id: "personal", label: "Personal" }] };
const comparison = {
  ...branch,
  base: "release",
  baseSha: "b".repeat(40),
  mergeBase: "b".repeat(40),
  commits: [branch.headSha],
  login: "alice",
  visibility: "private",
  userId: 4,
  repositoryId: 7,
  diff: "-old\n+fix",
  handle: "one",
  requestDigest: "d".repeat(64),
  status: "review",
} as const;
const commitText =
  "author Alice <a@example.test>\ncommitter Sam <s@example.test>\n\nFix preview\n\nInclude all changes.";
const run: PluginRun = {
  workspaceId: "w",
  runId: "run",
  installationId: "local",
  generation: 1,
  actionId: "push",
  mode: "read",
  status: "succeeded",
  push: { status: "available" },
  result: { title: "Untrusted title", body: "Untrusted body" },
};
function setup(overrides: Partial<PluginTarget> = {}, initial = run) {
  const reviewPush = vi.fn(
    async (): Promise<PluginPushReview> => ({
      ...comparison,
      commits: [branch.headSha],
      commitText,
      packDigest: "e".repeat(64),
      expiresAt: Date.now() + 30000,
    }),
  );
  const reviewPull = vi.fn(async () => ({
    ...comparison,
    title: "Draft title",
    body: "Details",
    expiresAt: Date.now() + 30000,
  }));
  const pushTarget = vi.fn(async () => destination);
  const pullTarget = vi.fn(async () => ({ ...destination, accounts: [account] }));
  const command = vi.fn(async (_type: string, _input: unknown, commandId: string) => ({
    commandId,
    status: "accepted",
  }));
  const getReceipt = vi.fn(async () => null);
  const refresh = vi.fn();
  const controller = new AbortController();
  const target = {
    workspaceId: "w",
    online: true,
    operator: true,
    session: controller.signal,
    api: { pushTarget, reviewPush, pullTarget, reviewPull },
    client: { command, getReceipt },
    ...overrides,
  } as unknown as PluginTarget;
  const display = (current: PluginRun) => (
    <I18nProvider i18n={createI18n("en")}>
      <ShellContext.Provider value={{ platform: {} } as ShellApi}>
        <OverlayProvider>
          <RunDisplay run={current} target={target} refresh={refresh} offline={false} />
          <OverlayLayer />
        </OverlayProvider>
      </ShellContext.Provider>
    </I18nProvider>
  );
  const view = render(display(initial));
  const button = (name: string) => view.getByRole("button", { name });
  async function review() {
    fireEvent.click(button("Review branch"));
    fireEvent.click(await view.findByRole("radio", { name: "Team" }));
    const base = view.getByLabelText("Base branch");
    fireEvent.change(base, { target: { value: branch.head } });
    expect(button("Compare with GitHub").hasAttribute("disabled")).toBe(true);
    fireEvent.change(base, { target: { value: "release" } });
    fireEvent.click(button("Compare with GitHub"));
    return view.findByRole("button", { name: "Push new branch" });
  }
  return {
    view,
    refresh,
    review,
    command,
    controller,
    getReceipt,
    reviewPush,
    reviewPull,
    pushTarget,
    button,
    rerender: (next: PluginRun) => view.rerender(display(next)),
  };
}

it("reviews one exact GitHub destination, account, commit and diff before a separate push confirmation", async () => {
  const { view, review, reviewPush, reviewPull, command, refresh, rerender } = setup();
  expect(reviewPush).not.toHaveBeenCalled();
  const submit = await review();
  expect(reviewPush).toHaveBeenCalledExactlyOnceWith(
    "w",
    { ...branch, runId: "run", base: "release", accountId: account.id, revision: account.revision },
    expect.any(AbortSignal),
  );
  expect(reviewPull).not.toHaveBeenCalled();
  expect(view.queryByLabelText("Pull Request title")).toBeNull();
  for (const text of [
    "GitHub · @alice · Private repository",
    "origin · https://github.com/team/demo",
    "HEAD → origin/fix/preview",
    "origin/release",
    branch.headSha,
    comparison.baseSha,
  ])
    expect(view.getByText(text)).toBeTruthy();
  expect(Array.from(view.container.querySelectorAll("pre"), (p) => p.textContent)).toEqual(
    expect.arrayContaining([commitText, comparison.diff]),
  );
  expect(view.getByText(/No staging or pull request/)).toBeTruthy();
  fireEvent.click(submit);
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(await view.findByText("Confirm"));
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
  expect(command).toHaveBeenCalledExactlyOnceWith(
    "plugin.git.push",
    { workspaceId: "w", runId: "run", handle: "one", requestDigest: comparison.requestDigest },
    expect.any(String),
  );
  rerender({ ...run, status: "running", push: { status: "submitting" } });
  expect(view.getByText("Pushing…")).toBeTruthy();
  expect(view.queryByText("Cancel")).toBeNull();
  rerender({ ...run, push: { status: "confirmed" } });
  expect(view.getByText("GitHub confirmed the branch and commit.")).toBeTruthy();
  expect(view.queryByRole("button", { name: "Push new branch" })).toBeNull();
});

it("only checks the receipt and remote branch after a lost response, including an absent lookup", async () => {
  const { view, review, command, getReceipt, reviewPush, button } = setup();
  command.mockRejectedValueOnce(Error("disconnected"));
  fireEvent.click(await review());
  fireEvent.click(await view.findByText("Confirm"));
  expect(await view.findByText(/won’t be sent again/)).toBeTruthy();
  expect(getReceipt).toHaveBeenCalledExactlyOnceWith(command.mock.calls[0]?.[2]);
  reviewPush.mockResolvedValueOnce({ status: "absent" }).mockResolvedValueOnce({ status: "existing" });
  fireEvent.click(button("Check remote branch"));
  expect(await view.findByText(/No matching push/)).toBeTruthy();
  expect(view.queryByText("Compare with GitHub")).toBeNull();
  fireEvent.click(button("Check remote branch"));
  expect(await view.findByText("GitHub confirmed the branch and commit.")).toBeTruthy();
  expect(reviewPush).toHaveBeenLastCalledWith(
    "w",
    expect.objectContaining({ lookupOnly: true, base: "release" }),
    expect.any(AbortSignal),
  );
  expect(command).toHaveBeenCalledTimes(1);
});

it("invalidates the open confirmation if the Host marks the outcome unknown", async () => {
  const { view, review, command, rerender } = setup();
  fireEvent.click(await review());
  const confirm = await view.findByText("Confirm");
  rerender({ ...run, push: { status: "unknown" } });
  fireEvent.click(confirm);
  expect(await view.findByText(/won’t be sent again/)).toBeTruthy();
  expect(view.queryByText("Compare with GitHub")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it.each([{ operator: false }, { remoteName: "Remote" }, { workspaceId: "other" }])(
  "keeps the branch picker local to the operator and workspace %o",
  (options) => {
    const { view, pushTarget } = setup(options);
    expect(view.queryByText("Review branch")).toBeNull();
    expect(pushTarget).not.toHaveBeenCalled();
  },
);

it("continues to review a PR title and body without enabling a push", async () => {
  const { push: _, ...rest } = run;
  const { view, command, button, reviewPush } = setup(
    {},
    { ...rest, actionId: "draft", pull: { status: "available" } },
  );
  fireEvent.click(button("Prepare draft PR"));
  const title = await view.findByLabelText("Pull Request title");
  fireEvent.change(title, { target: { value: "Draft title" } });
  fireEvent.change(view.getByLabelText("Description"), { target: { value: "Details" } });
  fireEvent.click(button("Compare with GitHub"));
  expect(await view.findByText("Draft title")).toBeTruthy();
  expect(view.queryByText("Push new branch")).toBeNull();
  fireEvent.click(button("Create as Draft PR"));
  fireEvent.click(await view.findByText("Confirm"));
  await waitFor(() => expect(command).toHaveBeenCalledTimes(1));
  expect(command.mock.calls[0]?.[0]).toBe("plugin.pull.create");
  expect(reviewPush).not.toHaveBeenCalled();
});
