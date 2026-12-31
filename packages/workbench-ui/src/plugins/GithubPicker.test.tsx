import { type PluginDraft, pluginRepository, pluginSingleSource } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { OverlayLayer, OverlayProvider } from "../ui/overlays.tsx";
import { hashSource } from "./community-files.ts";
import type { PluginTarget } from "./connection.ts";
import { PackageUpdate } from "./PackageUpdate.tsx";
import { ImportSource } from "./SourceTransfer.tsx";

const i18n = createI18n("en");
afterEach(cleanup);
const commit = "f".repeat(40);
const link = `https://github.com/author/widgets/blob/${commit}/demo.ts`;
async function setup(update: boolean | "registry" = false) {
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
  const releaseSource = vi.fn().mockResolvedValue(true);
  const registry = vi.fn();
  const prepareRegistry = vi.fn();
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
    api: { prepareGithub, prepareSource, releaseSource, exportSource, registry, prepareRegistry },
    client: { command },
  } as unknown as PluginTarget;
  const draft = {
    workspaceId: "w",
    draftId: "d",
    revision: 2,
    sourceDigest: local.sourceDigest,
    sourceOrigin: {
      ...origin,
      ...(update === "registry" ? { kind: "registry", repository: pluginRepository, path: "demo" } : {}),
      sourceDigest: base.sourceDigest,
      commit: "a".repeat(40),
      revision: 1,
    },
  } as PluginDraft;
  const select = vi.fn();
  const view = render(
    <I18nProvider i18n={i18n}>
      <OverlayProvider>
        {update ? (
          <PackageUpdate
            target={target}
            features={["github-source", "static-registry"]}
            draft={draft}
            disabled={false}
            commit={(save) => void save().then((id) => id && select(id))}
          />
        ) : (
          <ImportSource github gallery target={target} disabled={false} select={select} />
        )}
        <OverlayLayer />
      </OverlayProvider>
    </I18nProvider>,
  );
  const change = (value: string) => fireEvent.change(view.getByLabelText("GitHub permalink"), { target: { value } });
  const read = () => fireEvent.click(view.getByText("Check link"));
  if (update !== "registry") change(link);
  return {
    view,
    select,
    review,
    session,
    prepareGithub,
    prepareSource,
    releaseSource,
    exportSource,
    command,
    read,
    change,
    base,
    registry,
    prepareRegistry,
  };
}
it("searches the full local catalog in batches and checks GitHub only on demand", async () => {
  const entries = Array.from({ length: 65 }, (_, i) => ({
    id: String(i),
    title: `Tool ${i + 1}`,
    attribution: "Community",
    path: `tool-${i + 1}.ts`,
    summary: "Sample",
    risks: [],
    license: "MIT",
  }));
  const registry = vi.fn(async (_workspace, mode) => ({
    registry: { revision: 1, entries },
    online: true,
    status: mode === "bundled" ? "bundled" : "cached",
  }));
  const prepareRegistry = vi.fn().mockRejectedValue(Error("registry_conflict"));
  const target = {
    operator: true,
    online: true,
    workspaceId: "workspace",
    session: new AbortController().signal,
    api: { registry, prepareRegistry },
  } as unknown as PluginTarget;
  const view = render(
    <I18nProvider i18n={i18n}>
      <ShellContext.Provider value={{ platform: {} } as ShellApi}>
        <OverlayProvider>
          <ImportSource gallery registry target={target} disabled={false} select={vi.fn()} />
        </OverlayProvider>
      </ShellContext.Provider>
    </I18nProvider>,
  );
  const search = await view.findByRole("searchbox");
  expect(view.getAllByText("Try as draft")).toHaveLength(32);
  fireEvent.click(view.getByText("Show more"));
  expect(view.getAllByText("Try as draft")).toHaveLength(64);
  fireEvent.change(search, { target: { value: "TOOL-65.ts" } });
  expect(view.getByText("Tool 65")).toBeTruthy();
  expect(registry.mock.calls.map(([, mode]) => mode)).toEqual(["local"]);
  fireEvent.click(view.getByText("Bundled only"));
  await waitFor(() => expect(view.getByText("Bundled only").getAttribute("aria-pressed")).toBe("true"));
  fireEvent.click(view.getByText("Try as draft"));
  await waitFor(() => expect(registry).toHaveBeenCalledTimes(3));
  await view.findByText("Tool 65");
  expect(prepareRegistry).toHaveBeenCalledOnce();
  expect(registry.mock.calls.map(([, mode]) => mode)).toEqual(["local", "bundled", "bundled"]);
  fireEvent.change(view.getByRole("searchbox"), { target: { value: "" } });
  expect(view.getAllByText("Try as draft")).toHaveLength(32);
  fireEvent.click(view.getByText("Check GitHub"));
  await waitFor(() => expect(view.getByText("Bundled only").getAttribute("aria-pressed")).toBe("false"));
  fireEvent.click(view.getByText("Check GitHub"));
  await waitFor(() =>
    expect(registry.mock.calls.map(([, mode]) => mode)).toEqual(["local", "bundled", "bundled", "refresh", "refresh"]),
  );
});

it.each(["reading", "confirming", "submitted", "unknown"])(
  "retires the old import after a Host switch while %s without releasing a dispatched ticket",
  async (phase) => {
    const bundle = await pluginSingleSource("sample.ts", "export const n=1", hashSource);
    const { title, sourceDigest } = bundle;
    const ticket = { handle: "previous", files: 1, title, sourceDigest };
    const entry = {
      ...ticket,
      id: "sample",
      path: "sample.ts",
      risks: [],
      summary: "Example",
      attribution: "Community",
      license: "MIT",
      bundleDigest: await hashSource(JSON.stringify(bundle)),
    };
    let resume!: () => void;
    const pending = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const prepareRegistry = vi.fn(async () => {
      if (phase === "reading") await pending;
      return { ticket, bundle };
    });
    const command = vi.fn(async (_type, _input, commandId) => {
      await pending;
      if (phase === "unknown") throw Error("disconnected");
      return { commandId, status: "accepted", result: { draftId: "previous-draft", sourceDigest } };
    });
    const getReceipt = vi.fn().mockResolvedValue(null);
    const releaseSource = vi.fn().mockResolvedValue(true);
    const select = vi.fn();
    const host = (id: string) =>
      ({
        id,
        workspaceId: "w",
        operator: true,
        online: true,
        session: new AbortController().signal,
        client: { command, getReceipt },
        api: {
          registry: async () => ({
            registry: { revision: 0, entries: id === "a" ? [entry] : [] },
            status: "bundled",
            online: false,
          }),
          prepareRegistry,
          releaseSource,
        },
      }) as unknown as PluginTarget;
    const panel = (target: PluginTarget) => (
      <I18nProvider i18n={i18n}>
        <OverlayProvider>
          <ImportSource key={target.id} gallery registry target={target} disabled={false} select={select} />
          <OverlayLayer />
        </OverlayProvider>
      </I18nProvider>
    );
    const first = host("a");
    const view = render(panel(first));
    fireEvent.click(await view.findByText("Try as draft"));
    expect(prepareRegistry).toHaveBeenCalledOnce();
    const sent = phase === "submitted" || phase === "unknown";
    if (phase !== "reading") {
      const confirm = await view.findByText("Confirm");
      if (sent) {
        fireEvent.click(confirm);
        await waitFor(() => expect(command).toHaveBeenCalledOnce());
      }
    }
    view.rerender(panel(host("b")));
    await act(async () => {
      resume();
      await pending;
    });
    expect(first.session.aborted).toBe(false);
    if (sent) {
      if (phase === "unknown") await waitFor(() => expect(getReceipt).toHaveBeenCalledWith(command.mock.calls[0]?.[2]));
      expect(releaseSource).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(releaseSource).toHaveBeenCalledExactlyOnceWith("w", ticket, first.session));
    }
    expect(view.queryByRole("dialog")).toBeNull();
    expect(command).toHaveBeenCalledTimes(sent ? 1 : 0);
    expect(select).not.toHaveBeenCalled();
  },
);

it("drops a withdrawn listing after an expired confirmation without resending or downloading again", async () => {
  const bundle = await pluginSingleSource("demo.ts", "export const example=1", hashSource);
  const { sourceDigest, title } = bundle;
  const entry = {
    id: "demo",
    title,
    summary: "Example",
    attribution: "Community",
    path: "demo.ts",
    license: "MIT",
    files: 1,
    risks: [],
    sourceDigest,
    bundleDigest: await hashSource(JSON.stringify(bundle)),
  };
  const index = { repositoryId: 51, ownerId: 9, commit, revision: 1, entries: [entry] };
  const page = { registry: index, online: true, status: "current" };
  const registry = vi
    .fn()
    .mockResolvedValueOnce(page)
    .mockResolvedValueOnce(page)
    .mockResolvedValueOnce({ ...page, registry: { ...index, revision: 2, entries: [] } });
  const prepareRegistry = vi.fn().mockResolvedValue({
    bundle,
    ticket: { handle: "selected", sourceDigest, title, files: 1 },
    origin: {
      kind: "registry",
      repository: pluginRepository,
      repositoryId: 51,
      ownerId: 9,
      path: "demo",
      commit,
      sourceDigest,
    },
  });
  const command = vi.fn(async (_type, _input, commandId) => ({
    commandId,
    status: "rejected",
    error: { code: "consent_expired" },
  }));
  const select = vi.fn();
  const target = {
    operator: true,
    online: true,
    workspaceId: "workspace",
    session: new AbortController().signal,
    api: { registry, prepareRegistry },
    client: { command },
  } as unknown as PluginTarget;
  const view = render(
    <I18nProvider i18n={i18n}>
      <ShellContext.Provider value={{ platform: {} } as ShellApi}>
        <OverlayProvider>
          <ImportSource gallery registry target={target} disabled={false} select={select} />
          <OverlayLayer />
        </OverlayProvider>
      </ShellContext.Provider>
    </I18nProvider>,
  );
  const open = await view.findByText("Try as draft");
  expect(registry.mock.calls.map(([, mode]) => mode)).toEqual(["local"]);
  fireEvent.click(view.getByText("Check GitHub"));
  await waitFor(() => expect(registry).toHaveBeenCalledTimes(2));
  fireEvent.click(open);
  fireEvent.click(await view.findByText("Confirm"));
  await view.findByText("No compatible plugins found");
  expect(view.queryByText("Try as draft")).toBeNull();
  expect(registry.mock.calls.map(([, mode]) => mode)).toEqual(["local", "refresh", "local"]);
  expect(prepareRegistry).toHaveBeenCalledOnce();
  expect(command).toHaveBeenCalledOnce();
  expect(select).not.toHaveBeenCalled();
});

it("distinguishes offline, limited, withdrawn and current sources without fetching unchanged code", async () => {
  const { view, command, registry, prepareRegistry, exportSource, base } = await setup("registry");
  const index = { ownerId: 9, repositoryId: 51, entries: [] };
  registry
    .mockResolvedValueOnce({ status: "offline", registry: index })
    .mockResolvedValueOnce({ status: "limited", retryAt: Date.now() + 60000, registry: index })
    .mockResolvedValueOnce({ status: "current", registry: { ...index, ownerId: 20 } })
    .mockResolvedValueOnce({ status: "current", registry: index })
    .mockResolvedValueOnce({
      status: "current",
      registry: { ...index, entries: [{ id: "demo", sourceDigest: base.sourceDigest }] },
    });
  const refresh = () => fireEvent.click(view.getByText("Review update"));
  refresh();
  await view.findByText(/Couldn’t refresh/);
  refresh();
  await view.findByText(/GitHub request limit/);
  refresh();
  await view.findByText(/The plugin changed/);
  expect(view.queryByText(/no longer listed/)).toBeNull();
  refresh();
  await view.findByText(/no longer listed/);
  expect(view.getByText("View security advisories")).toBeTruthy();
  refresh();
  await view.findByText("No changes");
  expect(view.queryByText("View security advisories")).toBeNull();
  expect(prepareRegistry).not.toHaveBeenCalled();
  expect(exportSource).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});

it.each([false, true])("releases an abandoned import review without sending a command (update %s)", async (update) => {
  const { view, read, review, session, releaseSource, command } = await setup(update);
  read();
  await view.findByText(update ? "demo.ts" : "Confirm");
  expect(releaseSource).not.toHaveBeenCalled();
  fireEvent.click(view.getByText("Cancel"));
  await waitFor(() => expect(releaseSource).toHaveBeenCalledExactlyOnceWith("w", review.ticket, session.signal));
  expect(command).not.toHaveBeenCalled();
});

it("only checks a pinned link on demand and consumes exactly the reviewed ticket", async () => {
  const { view, change, read, command, select, prepareGithub, prepareSource, review } = await setup();
  change(link.replace(commit, "main"));
  read();
  expect(prepareGithub).not.toHaveBeenCalled();
  change(link);
  expect(view.getByText(commit)).toBeTruthy();
  expect(prepareGithub).not.toHaveBeenCalled();
  read();
  const confirm = await view.findByText("Confirm");
  const dialog = view.getByRole("dialog");
  expect(dialog.textContent).toContain("Demo");
  expect(dialog.textContent).toContain("author/widgets · demo.ts");
  expect(dialog.textContent).toContain(commit);
  expect(dialog.textContent).toContain(review.bundle.sourceDigest.slice(0, 12));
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
it.each(["registry", "other-file", "tree"])(
  "rejects a %s response that does not match the selected author link",
  async (kind) => {
    const { view, change, read, command, prepareGithub, review } = await setup();
    if (kind === "registry")
      prepareGithub.mockResolvedValueOnce({ ...review, origin: { ...review.origin, kind: "registry" } });
    if (kind === "other-file") {
      const bundle = await pluginSingleSource("other.ts", "export const n=4", hashSource);
      prepareGithub.mockResolvedValueOnce({
        ...review,
        bundle,
        origin: { ...review.origin, sourceDigest: bundle.sourceDigest },
        ticket: { ...review.ticket, title: bundle.title, sourceDigest: bundle.sourceDigest },
      });
    }
    if (kind === "tree") {
      change(link.replace("/blob/", "/tree/").replace("demo.ts", "demo"));
      prepareGithub.mockResolvedValueOnce({ ...review, origin: { ...review.origin, path: "demo" } });
    }
    read();
    expect(await view.findByText(/verify this source/)).toBeTruthy();
    expect(view.queryByText("Confirm")).toBeNull();
    expect(command).not.toHaveBeenCalled();
  },
);

it("releases a local ticket if the import view closes during staging after confirmation", async () => {
  const { view, select, session, command, prepareSource, releaseSource, review } = await setup();
  let finish!: () => void;
  prepareSource.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve(review.ticket);
      }),
  );
  const file = new File([review.bundle.files[0]!.source], "demo.ts");
  fireEvent.change(view.getByLabelText("Import source as a draft"), { target: { files: [file] } });
  fireEvent.click(await view.findByText("Confirm"));
  await waitFor(() => expect(prepareSource).toHaveBeenCalledOnce());
  view.unmount();
  finish();
  await waitFor(() => expect(releaseSource).toHaveBeenCalledExactlyOnceWith("w", review.ticket, session.signal));
  expect(command).not.toHaveBeenCalled();
  expect(select).not.toHaveBeenCalled();
});

it("cancels a pending request, ignores late completion and displays rate limits", async () => {
  const { view, read, command, prepareGithub, review, releaseSource, session } = await setup();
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
  expect(releaseSource).toHaveBeenCalledExactlyOnceWith("w", review.ticket, session.signal);
  expect(view.queryByText("Confirm")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it("withdraws the previous comparison on edit and only submits the newly checked permalink", async () => {
  const { view, read, change, prepareGithub, review, releaseSource, command, session } = await setup(true);
  read();
  await view.findByText("Replace local edits");
  change(link.replace(commit, "main"));
  expect(view.queryByText("Replace local edits")).toBeNull();
  expect(view.queryByText("Save as a new draft")).toBeNull();
  expect(releaseSource).toHaveBeenCalledExactlyOnceWith("w", review.ticket, session.signal);
  const next = "b".repeat(40);
  change(link.replace(commit, next));
  expect(prepareGithub).toHaveBeenCalledOnce();
  prepareGithub.mockResolvedValueOnce({
    ...review,
    origin: { ...review.origin, commit: next },
    ticket: { ...review.ticket, handle: "latest" },
  });
  read();
  fireEvent.click(await view.findByText("Replace local edits"));
  await waitFor(() => expect(command).toHaveBeenCalledOnce());
  expect(command.mock.calls[0]?.[1]).toMatchObject({ handle: "latest" });
  expect(view.queryByText("Replace local edits")).toBeNull();
  view.unmount();
  expect(releaseSource).toHaveBeenCalledOnce();
});

it.each(["limited", "unavailable"])("drops an earlier comparison immediately when a retry is %s", async (status) => {
  const { view, read, review, prepareGithub, releaseSource, session, command } = await setup(true);
  read();
  await view.findByText("Replace local edits");
  prepareGithub.mockResolvedValueOnce({ status, retryAt: Date.now() + 60_000 });
  read();
  expect(view.queryByText("Replace local edits")).toBeNull();
  expect(releaseSource).toHaveBeenCalledExactlyOnceWith("w", review.ticket, session.signal);
  await view.findByText(status === "limited" ? /GitHub request limit/ : /verify this source/);
  expect(view.queryByText("Save as a new draft")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it.each(["cancel", "edit"])(
  "retires an in-flight comparison on %s even when the old export finishes last",
  async (action) => {
    const { view, read, change, review, base, exportSource, prepareGithub, releaseSource, session, command } =
      await setup(true);
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    exportSource.mockImplementationOnce(async () => {
      await pending;
      throw Error("draft_conflict");
    });
    read();
    await waitFor(() => expect(exportSource).toHaveBeenCalledOnce());
    if (action === "cancel") fireEvent.click(view.getByText("Cancel"));
    else change(link.replace(commit, "main"));
    expect(prepareGithub.mock.calls[0]?.[2].aborted).toBe(true);
    expect(releaseSource).toHaveBeenCalledExactlyOnceWith("w", review.ticket, session.signal);
    const next = "c".repeat(40);
    change(link.replace(commit, next));
    prepareGithub.mockResolvedValueOnce({
      ...review,
      origin: { ...review.origin, sourceDigest: base.sourceDigest, commit: next },
      bundle: base,
      ticket: { ...review.ticket, sourceDigest: base.sourceDigest, handle: "unchanged" },
    });
    read();
    await view.findByText("No changes");
    await act(async () => {
      finish();
      await pending;
    });
    expect(view.queryByText(/plugin changed/)).toBeNull();
    expect(view.getByText("No changes")).toBeTruthy();
    expect(releaseSource.mock.calls.map(([, ticket]) => ticket.handle)).toEqual(["verified", "unchanged"]);
    expect(command).not.toHaveBeenCalled();
  },
);

it("releases a late GitHub ticket without replacing a local file comparison", async () => {
  const { view, read, review, prepareGithub, session, command, releaseSource } = await setup(true);
  let finish!: () => void;
  prepareGithub.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve(review);
      }),
  );
  read();
  fireEvent.change(view.getByLabelText("Compare package"), {
    target: { files: [new File(["export const local = true"], "local.ts")] },
  });
  expect(prepareGithub.mock.calls[0]?.[2].aborted).toBe(true);
  await view.findByText("local.ts");
  finish();
  await waitFor(() => expect(releaseSource).toHaveBeenCalledExactlyOnceWith("w", review.ticket, session.signal));
  expect(view.getByText("local.ts")).toBeTruthy();
  expect(view.queryByText("Replace local edits")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it("rejects a changed repository identity and shows local edits against the imported revision before replacing", async () => {
  const { view, read, prepareGithub, review, exportSource, command, prepareSource, releaseSource } = await setup(true);
  prepareGithub.mockResolvedValueOnce({ ...review, origin: { ...review.origin, repositoryId: 85 } });
  read();
  expect(await view.findByText(/plugin changed/)).toBeTruthy();
  expect(releaseSource).toHaveBeenCalledOnce();
  expect(command).not.toHaveBeenCalled();
  read();
  fireEvent.click(await view.findByText("demo.ts"));
  expect(await view.findByText("Your edits since import")).toBeTruthy();
  expect(view.getByText("Changes to your copy")).toBeTruthy();
  expect(exportSource.mock.calls.map((c) => c[2])).toEqual([2, 2, 1]);
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(view.getByText("Replace local edits"));
  await waitFor(() => expect(command).toHaveBeenCalledOnce());
  view.unmount();
  expect(releaseSource).toHaveBeenCalledOnce();
  expect(prepareSource).not.toHaveBeenCalled();
  expect(command.mock.calls[0]?.[1]).toMatchObject({
    handle: "verified",
    replace: {
      draftId: "d",
      revision: 2,
      hostId: "here",
      dataEpoch: "epoch",
      reviewedBaseline: expect.stringMatching(/^[0-9a-f]{64}$/),
    },
  });
});

it("offers a separate draft first when an update would discard local edits", async () => {
  const { view, read, command, review, select } = await setup(true);
  command.mockImplementationOnce(async (_type, _input, commandId) => ({
    commandId,
    status: "accepted",
    result: { draftId: "copy", revision: "1", sourceDigest: review.bundle.sourceDigest },
  }));
  read();
  const copy = await view.findByText("Save as a new draft");
  expect(copy.classList.contains("primary")).toBe(true);
  expect(view.getByText("Local edits")).toBeTruthy();
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(copy);
  await waitFor(() => expect(select).toHaveBeenCalledWith("copy"));
  expect(command.mock.calls[0]?.[1]).toEqual({
    workspaceId: "w",
    handle: "verified",
    sourceDigest: review.bundle.sourceDigest,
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
  const dialog = view.getByRole("dialog");
  expect(dialog.textContent).toContain("Demo");
  expect(dialog.textContent).toContain("Private directory · Team · demo");
  expect(dialog.textContent).toContain(bundle.sourceDigest.slice(0, 12));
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
