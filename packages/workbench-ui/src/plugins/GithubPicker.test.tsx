import { type PluginDraft, pluginSingleSource } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { OverlayLayer, OverlayProvider } from "../ui/overlays.tsx";
import { hashSource } from "./community-files.ts";
import type { PluginTarget } from "./connection.ts";
import { PackageUpdate } from "./PackageUpdate.tsx";
import { ImportSource } from "./SourceTransfer.tsx";

const i18n = createI18n("en");
afterEach(cleanup);
const commit = "f".repeat(40);
const link = `https://github.com/author/widgets/blob/${commit}/demo.ts`;
async function setup(update = false) {
  const source = (n: number) => pluginSingleSource("demo.ts", `export const n=${n}`, hashSource);
  const [base, local, bundle] = await Promise.all([source(1), source(2), source(3)]);
  const origin = {
    kind: "author" as const,
    repository: "author/widgets",
    path: "demo.ts",
    repositoryId: 51,
    ownerId: 9,
    commit,
    sourceDigest: bundle.sourceDigest,
  };
  const ticket = {
    handle: "verified",
    files: 1,
    title: bundle.title,
    sourceDigest: bundle.sourceDigest,
    expiresAt: Date.now() + 60_000,
  };
  const review = { status: "ready", bundle, ticket, origin };
  const prepareGithub = vi.fn().mockResolvedValue(review);
  const prepareSource = vi.fn();
  const exportSource = vi.fn(async (_workspace, _draft, revision) => (revision === 1 ? base : local));
  const command = vi.fn(async (_type, _input, commandId) => ({
    commandId,
    status: "accepted",
    result: { draftId: "d", revision: "3", sourceDigest: bundle.sourceDigest },
  }));
  const session = new AbortController();
  const sourceHost = { hostId: "here", dataEpoch: "epoch" };
  const target = {
    operator: true,
    online: true,
    workspaceId: "w",
    sourceHost,
    session: session.signal,
    api: { prepareGithub, prepareSource, exportSource },
    client: { command },
  } as unknown as PluginTarget;
  const draft = {
    workspaceId: "w",
    draftId: "d",
    revision: 2,
    sourceDigest: local.sourceDigest,
    sourceOrigin: { ...origin, sourceDigest: base.sourceDigest, commit: "a".repeat(40), revision: 1 },
  } as PluginDraft;
  const select = vi.fn();
  const view = render(
    <I18nProvider i18n={i18n}>
      <OverlayProvider>
        {update ? (
          <PackageUpdate target={target} draft={draft} disabled={false} commit={(save) => void save()} />
        ) : (
          <ImportSource github gallery target={target} disabled={false} select={select} />
        )}
        <OverlayLayer />
      </OverlayProvider>
    </I18nProvider>,
  );
  const change = (value: string) => fireEvent.change(view.getByLabelText("GitHub permalink"), { target: { value } });
  const read = () => fireEvent.click(view.getByText("Check link"));
  change(link);
  return { view, select, review, session, prepareGithub, prepareSource, exportSource, command, read, change };
}
it("only checks a pinned link on demand and consumes exactly the reviewed ticket", async () => {
  const { view, change, read, command, select, prepareGithub, prepareSource, review } = await setup();
  change(link.replace(commit, "main"));
  read();
  expect(prepareGithub).not.toHaveBeenCalled();
  change(link);
  expect(prepareGithub).not.toHaveBeenCalled();
  read();
  const confirm = await view.findByText("Confirm");
  expect(view.getByText(/Demo · author\/widgets · demo.ts/)).toBeTruthy();
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  await waitFor(() => expect(select).toHaveBeenCalledWith("d"));
  expect(prepareGithub).toHaveBeenCalledTimes(1);
  expect(prepareSource).not.toHaveBeenCalled();
  expect(command).toHaveBeenCalledExactlyOnceWith(
    "plugin.draft.import",
    { workspaceId: "w", handle: "verified", sourceDigest: review.bundle.sourceDigest },
    expect.any(String),
  );
});
it("cancels a pending request, ignores late completion and displays rate limits", async () => {
  const { view, read, command, prepareGithub, review } = await setup();
  let finish: (result: unknown) => void = () => {};
  prepareGithub
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    )
    .mockResolvedValueOnce({ status: "limited", retryAt: Date.now() + 60000 });
  read();
  fireEvent.click(await view.findByText("Cancel"));
  expect(prepareGithub.mock.calls[0]?.[2].aborted).toBe(true);
  finish(review);
  read();
  expect(await view.findByText(/GitHub request limit/)).toBeTruthy();
  expect(view.queryByText("Confirm")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});
it("rejects a changed repository identity and shows local edits against the imported revision before replacing", async () => {
  const { view, read, prepareGithub, review, exportSource, command, prepareSource } = await setup(true);
  prepareGithub.mockResolvedValueOnce({ ...review, origin: { ...review.origin, repositoryId: 85 } });
  read();
  expect(await view.findByText(/plugin changed/)).toBeTruthy();
  expect(command).not.toHaveBeenCalled();
  read();
  fireEvent.click(await view.findByText("demo.ts"));
  expect(await view.findByText("Your edits since import")).toBeTruthy();
  expect(view.getByText("Changes to your copy")).toBeTruthy();
  expect(exportSource.mock.calls.map((c) => c[2])).toEqual([2, 2, 1]);
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(view.container.querySelector("button.primary")!);
  await waitFor(() => expect(command).toHaveBeenCalledOnce());
  expect(prepareSource).not.toHaveBeenCalled();
  expect(command.mock.calls[0]?.[1]).toMatchObject({
    handle: "verified",
    replace: { draftId: "d", revision: 2, hostId: "here", dataEpoch: "epoch" },
  });
});

it("opens a local directory only on demand and uses the reviewed ticket after confirmation", async () => {
  const bundle = await pluginSingleSource("demo.ts", "export const a=1", hashSource);
  const ticket = {
    title: bundle.title,
    files: 1,
    sourceDigest: bundle.sourceDigest,
    handle: "local",
    expiresAt: Date.now() + 60000,
  };
  const directory = vi.fn(async () => ({ name: "Team", sourceId: "it", entries: [{ id: "demo", folder: false }] }));
  const prepareDirectory = vi.fn(async () => ({
    bundle,
    ticket,
    origin: { kind: "directory", sourceId: "it", name: "Team", id: "demo", sourceDigest: bundle.sourceDigest },
  }));
  const command = vi.fn(async (_type, _input, commandId) => ({
    commandId,
    status: "accepted",
    result: { draftId: "copy", sourceDigest: bundle.sourceDigest },
  }));
  const select = vi.fn();
  const target = {
    operator: true,
    online: true,
    workspaceId: "w",
    session: new AbortController().signal,
    api: { directory, prepareDirectory },
    client: { command },
  } as unknown as PluginTarget;
  const view = render(
    <I18nProvider i18n={i18n}>
      <OverlayProvider>
        <ImportSource directory gallery target={target} disabled={false} select={select} />
        <OverlayLayer />
      </OverlayProvider>
    </I18nProvider>,
  );
  expect(directory).not.toHaveBeenCalled();
  fireEvent.click(view.getByText("Private directory"));
  const load = await view.findByLabelText("Try as draft · demo");
  expect(prepareDirectory).not.toHaveBeenCalled();
  fireEvent.click(load);
  const confirm = await view.findByText("Confirm");
  expect(view.getByText(/Demo · Team · demo/)).toBeTruthy();
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(confirm);
  await waitFor(() => expect(select).toHaveBeenCalledWith("copy"));
  expect(prepareDirectory).toHaveBeenCalledTimes(1);
  expect(command).toHaveBeenCalledWith(
    "plugin.draft.import",
    expect.objectContaining({ handle: "local" }),
    expect.any(String),
  );
});
