import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import type { PluginTarget } from "./connection.ts";
import { TextTrial } from "./TextTrial.tsx";

const i18n = createI18n("en");
afterEach(cleanup);
function setup(textTrial: ReturnType<typeof vi.fn>) {
  const session = new AbortController();
  const target = {
    operator: true,
    session: session.signal,
    workspaceId: "w",
    api: { textTrial },
  } as unknown as PluginTarget;
  const element = (revision: number, offline = false) => (
    <I18nProvider i18n={i18n}>
      <TextTrial
        draftId="draft"
        target={target}
        actionId="dedupe"
        revision={revision}
        digest={String(revision).repeat(64)}
        maxBytes={64}
        sample={"A\nA"}
        result="A"
        offline={offline}
      />
    </I18nProvider>
  );
  const view = render(element(1));
  const input = view.getByRole("textbox") as HTMLTextAreaElement;
  return {
    input,
    view,
    renderRevision: (n: number, offline = false) => view.rerender(element(n, offline)),
    change: (value: string) => fireEvent.change(input, { target: { value } }),
  };
}
it("shows the synthetic result without a request and coalesces composition and rapid edits", async () => {
  const trial = vi.fn(async (_id, request) => ({ ...request, result: request.input.trim() }));
  const { input, view, change } = setup(trial);
  expect(view.getByText("A", { selector: "pre" })).toBeTruthy();
  expect(trial).not.toHaveBeenCalled();
  fireEvent.compositionStart(input);
  change("中");
  await new Promise((resolve) => setTimeout(resolve, 260));
  expect(trial).not.toHaveBeenCalled();
  fireEvent.compositionEnd(input);
  change("中文");
  change("中文 🐣 ");
  expect(await view.findByText("中文 🐣", { selector: "pre" })).toBeTruthy();
  expect(trial).toHaveBeenCalledOnce();
  change("🙂".repeat(17));
  expect(view.getByText(/64 bytes/)).toBeTruthy();
  expect(view.queryByRole("button", { name: "Copy" })).toBeNull();
  change("");
  expect(await view.findByText("Empty result")).toBeTruthy();
  expect(trial).toHaveBeenCalledTimes(2);
});
it("preserves input and focus across revisions, rejects late replies and resumes after a failed request", async () => {
  let finish: (value: unknown) => void = () => {};
  const old = new Promise((resolve) => {
    finish = resolve;
  });
  const trial = vi
    .fn()
    .mockReturnValueOnce(old)
    .mockRejectedValueOnce(Error("internal details"))
    .mockImplementation(async (_id, request) => ({ ...request, result: "Latest" }));
  const { input, view, change, renderRevision } = setup(trial);
  input.focus();
  change("keep");
  await waitFor(() => expect(trial).toHaveBeenCalledOnce());
  renderRevision(2);
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("keep");
  expect(trial.mock.calls[0]?.[2].aborted).toBe(true);
  finish({ ...trial.mock.calls[0]?.[1], result: "Outdated" });
  fireEvent.click(await view.findByRole("button", { name: "Retry" }));
  expect(view.queryByText("Outdated")).toBeNull();
  expect(view.queryByText("internal details")).toBeNull();
  expect(await view.findByText("Latest")).toBeTruthy();
  renderRevision(2, true);
  expect(view.queryByText("Latest")).toBeNull();
  expect(view.queryByRole("button", { name: "Copy" })).toBeNull();
});

it("sends a selected range to a remote Host only after consent and never applies a stale result", async () => {
  const textTrial = vi.fn(async (_ws, request) => ({
    ...request,
    revision: request.generation,
    result: "River\nMoss",
  }));
  const target = {
    operator: true,
    session: new AbortController().signal,
    workspaceId: "w",
    remoteName: "Review Mac",
    api: { textTrial },
  } as unknown as PluginTarget;
  const replace = vi.fn(() => false);
  const view = render(
    <I18nProvider i18n={i18n}>
      <TextTrial
        target={target}
        installed={{ safetyRevision: 2, replace }}
        draftId="item"
        revision={3}
        digest={"a".repeat(64)}
        actionId="dedupe"
        maxBytes={160}
        sample={"River\nriver\nMoss\nRiver"}
        offline={false}
      />
    </I18nProvider>,
  );
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(textTrial).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole("button", { name: /Review Mac/ }));
  const apply = await view.findByRole("button", { name: "Replace" });
  expect(textTrial).toHaveBeenCalledExactlyOnceWith(
    "w",
    {
      input: "River\nriver\nMoss\nRiver",
      installationId: "item",
      generation: 3,
      digest: "a".repeat(64),
      actionId: "dedupe",
      safetyRevision: 2,
    },
    expect.anything(),
  );
  expect(replace).not.toHaveBeenCalled();
  fireEvent.click(apply);
  expect(replace).toHaveBeenCalledExactlyOnceWith("River\nMoss");
  expect(view.queryByRole("button", { name: "Replace" })).toBeNull();
  expect(view.getByText(/selection or file changed/)).toBeTruthy();
});
