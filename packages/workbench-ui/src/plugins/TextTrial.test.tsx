import { HostRequestError } from "@ramulus/client";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import type { PluginTarget } from "./connection.ts";
import { sampleLifetime } from "./sample-snapshot.ts";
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
  expect(view.queryByRole("textbox")).toBeNull();
  expect(view.queryByText("Latest")).toBeNull();
  expect(view.queryByRole("button", { name: "Copy" })).toBeNull();
  renderRevision(2);
  expect((view.getByRole("textbox") as HTMLTextAreaElement).value).toBe("keep");
  expect(view.queryByText("Latest")).toBeNull();
});

const sample = "Atlas\nMaple\nAtlas\natlas\nCedar";
const result = "Atlas\nMaple\natlas\nCedar";
type TrialProps = ComponentProps<typeof TextTrial>;
function sampleTrial(offline = false) {
  const session = new AbortController();
  const textTrial = vi.fn();
  const target = {
    id: "host",
    online: true,
    operator: true,
    session: session.signal,
    workspaceId: "w",
    api: { textTrial },
  } as unknown as PluginTarget;
  const element = (changes: Partial<TrialProps>) => (
    <I18nProvider i18n={i18n}>
      <TextTrial
        target={target}
        draftId="draft"
        revision={1}
        digest={"a".repeat(64)}
        actionId="dedupe"
        maxBytes={160}
        sample={sample}
        result={result}
        offline={false}
        {...changes}
      />
    </I18nProvider>
  );
  const view = render(element({ offline }));
  return {
    view,
    target,
    session,
    textTrial,
    update: (changes: Partial<TrialProps>) => view.rerender(element(changes)),
  };
}

const nextRevision = { revision: 2, digest: "b".repeat(64) };
async function settleTrial() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(300);
  });
}

async function editedTrial() {
  const trial = sampleTrial();
  trial.textTrial.mockImplementationOnce(async (_ws, request) => ({ ...request, result: "Earlier" }));
  fireEvent.change(trial.view.getByRole("textbox"), { target: { value: "Private" } });
  await settleTrial();
  expect(trial.view.getByText("Earlier")).toBeTruthy();
  return trial;
}

it("labels the prior draft result while recalculating and after failure, then replaces it on retry", async () => {
  vi.useFakeTimers();
  try {
    const { view, update, textTrial } = await editedTrial();
    const beforeUpdate = Date.now();
    vi.advanceTimersByTime(60_000);
    textTrial.mockRejectedValueOnce(new HostRequestError(400, "interrupted", "private error"));
    update(nextRevision);
    const time = view.container.querySelector("time")!;
    expect(Date.parse(time.dateTime)).toBeLessThanOrEqual(beforeUpdate);
    expect(time.textContent).toContain("Revision 1");
    expect(time.textContent).toMatch(/read-only/i);
    expect(view.getByText("Earlier")).toBeTruthy();
    expect(view.queryByRole("button")).toBeNull();
    await settleTrial();
    expect(view.getByText("Earlier")).toBeTruthy();
    expect(view.queryByText("private error")).toBeNull();
    expect(view.queryByRole("button", { name: "Copy" })).toBeNull();
    textTrial.mockImplementationOnce(async (_ws, request) => ({ ...request, result: "Current" }));
    fireEvent.click(view.getByRole("button", { name: "Retry" }));
    expect(view.container.querySelector("time")?.dateTime).toBe(time.dateTime);
    await settleTrial();
    expect(view.getByText("Current")).toBeTruthy();
    expect(view.queryByText("Earlier")).toBeNull();
    expect(view.container.querySelector("time")).toBeNull();
    expect(view.getByRole("button", { name: "Copy" })).toBeTruthy();
  } finally {
    vi.useRealTimers();
  }
});

it("forgets the prior draft result on edits, disconnect, revocation or a different scope", async () => {
  vi.useFakeTimers();
  try {
    const { view, update, textTrial, target, session } = await editedTrial();
    const change = (value: string) => fireEvent.change(view.getByRole("textbox"), { target: { value } });
    update(nextRevision);
    change("Private ");
    change("Private");
    expect(view.queryByText("Earlier")).toBeNull();
    for (const patch of [
      { offline: true },
      { target: { ...target, online: false } },
      { target: { ...target, workspaceId: "other" } },
      { target: { ...target, session: new AbortController().signal } },
      { target: { ...target, operator: false } },
      { draftId: "other" },
      { actionId: "other" },
      { installed: { safetyRevision: 1 } },
    ]) {
      update({});
      change("Private");
      textTrial.mockImplementationOnce(async (_ws, request) => ({ ...request, result: "Earlier" }));
      await settleTrial();
      update(nextRevision);
      expect(view.getByText("Earlier")).toBeTruthy();
      update({ ...nextRevision, ...patch });
      expect(view.queryByText("Earlier")).toBeNull();
      update(nextRevision);
      expect(view.queryByText("Earlier")).toBeNull();
    }
    update({});
    change("Private");
    textTrial.mockImplementationOnce(async (_ws, request) => ({ ...request, result: "Earlier" }));
    await settleTrial();
    update(nextRevision);
    act(() => session.abort());
    expect(view.container.textContent).toBe("");
  } finally {
    vi.useRealTimers();
  }
});

it("retires the old result when the Host declines the trial or returns a mismatched revision", async () => {
  vi.useFakeTimers();
  try {
    const { view, update, textTrial } = await editedTrial();
    textTrial.mockRejectedValueOnce(new HostRequestError(400, "permission_denied", "denied"));
    update(nextRevision);
    await settleTrial();
    expect(view.queryByText("Earlier")).toBeNull();
    expect(view.container.querySelector("time")).toBeNull();
    textTrial.mockImplementationOnce(async (_ws, request) => ({ ...request, result: "Current" }));
    fireEvent.click(view.getByRole("button", { name: "Retry" }));
    await settleTrial();
    expect(view.getByText("Current")).toBeTruthy();
    textTrial.mockImplementationOnce(async (_ws, request) => ({ ...request, revision: 2, result: "Unrelated" }));
    update({ revision: 3, digest: "c".repeat(64) });
    await settleTrial();
    expect(view.queryByText("Current")).toBeNull();
    expect(view.queryByText("Unrelated")).toBeNull();
    expect(view.container.querySelector("time")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("retains the verified sample at its first observation time with no controls until it expires", () => {
  vi.useFakeTimers();
  try {
    const seen = new Date().toISOString();
    const { view, update, textTrial } = sampleTrial();
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    update({ offline: true });
    const field = view.getByRole("textbox") as HTMLTextAreaElement;
    expect(field.value).toBe(sample);
    expect(field.readOnly).toBe(true);
    expect(view.container.querySelector("pre")?.textContent).toBe(result);
    expect(view.getByText(/Read-only sample/).getAttribute("datetime")).toBe(seen);
    expect(view.queryByRole("button")).toBeNull();
    update({});
    expect(field.readOnly).toBe(false);
    expect(view.getByRole("button", { name: "Copy" })).toBeTruthy();
    update({ offline: true });
    act(() => {
      vi.advanceTimersByTime(sampleLifetime - 60_000);
    });
    expect(view.getByText("Disconnected")).toBeTruthy();
    expect(view.container.querySelector("time, pre, textarea")).toBeNull();
    expect(textTrial).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("does not manufacture a sample on cold start or carry one across scope, version, or output changes", () => {
  const { view, update, target, session } = sampleTrial(true);
  expect(view.getByText("Disconnected")).toBeTruthy();
  for (const change of [
    { target: { ...target, id: "other" } },
    { target: { ...target, session: new AbortController().signal } },
    { draftId: "other" },
    { actionId: "other" },
    { revision: 2 },
    { digest: "b".repeat(64) },
    { result: "Atlas\nMaple\nCedar" },
    { result: "private" },
    { sample: "private" },
    { installed: { safetyRevision: 1 } },
  ]) {
    update({});
    update({ ...change, offline: true });
    expect(view.getByText("Disconnected")).toBeTruthy();
    expect(view.container.querySelector("time, pre, textarea, button")).toBeNull();
  }
  update({});
  update({ offline: true });
  expect(view.getByText(/Read-only sample/)).toBeTruthy();
  act(() => session.abort());
  expect(view.container.textContent).toBe("");
});

it("never substitutes an old sample for private edits or shares them with a different session", () => {
  const { view, update, target, textTrial } = sampleTrial();
  const remote = { ...target, remoteName: "Review Mac" };
  update({ target: remote });
  fireEvent.change(view.getByRole("textbox"), { target: { value: "private" } });
  fireEvent.click(view.getByRole("button", { name: /Review Mac/ }));
  update({ target: remote, offline: true });
  expect(view.container.querySelector("time, pre, textarea")).toBeNull();
  update({ target: remote });
  expect(view.getByRole("button", { name: /Review Mac/ })).toBeTruthy();
  update({ target: { ...target, session: new AbortController().signal } });
  expect((view.getByRole("textbox") as HTMLTextAreaElement).value).toBe(sample);
  expect(textTrial).not.toHaveBeenCalled();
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
