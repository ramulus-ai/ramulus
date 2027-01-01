import { type PluginInstallation, pluginRepository, pluginSingleSource } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { OverlayProvider } from "../ui/overlays.tsx";
import { hashSource } from "./community-files.ts";
import type { PluginTarget } from "./connection.ts";
import { cacheKey, localEdits } from "./draft-edits.ts";
import { OpenPlugins } from "./SourceTransfer.tsx";

const i18n = createI18n("en");
afterEach(cleanup);

async function setup(mode: "offline" | "edited" | "clean" | "live" | "access" = "clean") {
  const source = (n: number) => pluginSingleSource("demo.ts", `export const n=${n}`, hashSource);
  const [base, next] = await Promise.all([source(1), source(3)]);
  const local = mode === "edited" ? await source(2) : base;
  const { title, sourceDigest } = next;
  const identity = { repositoryId: 51, ownerId: 9 };
  const commit = "f".repeat(40);
  const origin = { kind: "registry", repository: pluginRepository, ...identity, path: "demo", commit, sourceDigest };
  const ticket = {
    ...(mode === "access" ? { compareAccess: true } : {}),
    title,
    files: 1,
    sourceDigest,
    handle: "reviewed",
    expiresAt: Date.now() + 60000,
  };
  const entry = {
    id: "demo",
    path: "demo.ts",
    title,
    sourceDigest,
    files: 1,
    risks: [],
    attribution: "Community",
    summary: "Sample",
    license: "MIT",
    bundleDigest: await hashSource(JSON.stringify(next)),
  };
  const copy = {
    entryId: entry.id,
    draftId: "original",
    title,
    revision: local === base ? 1 : 2,
    sourceDigest: local.sourceDigest,
    baselineDigest: base.sourceDigest,
    commit: "a".repeat(40),
  };
  const current = {
    workspaceId: "w",
    ...copy,
    previewRevision: copy.revision,
    sourceOrigin: { ...origin, commit: copy.commit, revision: 1, sourceDigest: base.sourceDigest },
  };
  const offline = mode === "offline";
  // Two entries share a title. The installed draft is not the first copy in the response.
  const entries = offline ? [entry, { ...entry, id: "other", path: "other.ts" }] : [entry];
  const copies = offline
    ? [
        { ...copy, draftId: "second", title: "My variation" },
        copy,
        { ...copy, draftId: "old", entryId: "retired", title: "Archive", removed: true },
      ]
    : [copy];
  const registry = vi.fn(async (_workspace, _mode) => ({
    registry: { ...identity, commit, revision: 7, entries },
    local: { seq: 12, copies },
    online: !offline,
    status: offline ? "offline" : "cached",
  }));
  const compareSource = vi.fn();
  const draft = vi.fn().mockResolvedValue(current);
  const prepareRegistry = vi.fn().mockResolvedValue({ bundle: next, origin, ticket });
  const exportSource = vi.fn(async (_workspace, _draft, revision) => (revision === 1 ? base : local));
  const releaseSource = vi.fn().mockResolvedValue(true);
  const command = vi.fn(async (_type, input: { replace?: unknown }, commandId) => ({
    commandId,
    status: "accepted",
    result: {
      sourceDigest,
      draftId: input.replace ? copy.draftId : "new",
      revision: String(input.replace ? copy.revision + 1 : 1),
    },
  }));
  type Event = { type: string; resourceId: string; status?: string };
  let changed: (events: Event[]) => void = () => {
    throw Error("no active observer");
  };
  const session = new AbortController().signal;
  async function* events(_workspace: string, _seq: number, signal: AbortSignal) {
    const update = await new Promise<Event[] | null>((resolve) => {
      changed = resolve;
      signal.addEventListener("abort", () => resolve(null), { once: true });
    });
    if (update) yield { seq: 13, events: update };
    if (!signal.aborted)
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  }
  const target = {
    operator: true,
    online: true,
    workspaceId: "w",
    sourceHost: { hostId: "here", dataEpoch: "epoch" },
    editingSession: new AbortController().signal,
    session,
    api: {
      ...(mode === "live" ? { events, session } : {}),
      registry,
      draft,
      prepareRegistry,
      exportSource,
      compareSource,
      releaseSource,
    },
    client: { command },
  } as unknown as PluginTarget;
  const installed: PluginInstallation[] = [
    {
      origin: "private",
      installationId: copy.draftId,
      generation: 4,
      status: "active",
      workspaceId: "w",
      title,
      digest: base.sourceDigest,
      actions: ["open"],
    },
  ];
  const select = vi.fn();
  const manage = vi.fn();
  const view = render(
    <I18nProvider i18n={i18n}>
      <OverlayProvider>
        <OpenPlugins
          target={target}
          features={["private-source-bundle", "static-registry", "draft-watch"]}
          installed={installed}
          select={select}
          manage={manage}
        />
      </OverlayProvider>
    </I18nProvider>,
  );
  const search = await view.findByRole("searchbox");
  const click = (name: string) => fireEvent.click(view.getByRole("button", { name }));
  const compare = () => click("Compare versions");
  const input = { workspaceId: "w", handle: ticket.handle, sourceDigest };
  return {
    view,
    search,
    click,
    compare,
    emit: (events: Event[] = [{ type: "plugin.draft.changed", resourceId: copy.draftId }]) => changed(events),
    target,
    input,
    entry,
    ticket,
    current,
    base,
    select,
    manage,
    registry,
    draft,
    prepareRegistry,
    releaseSource,
    exportSource,
    compareSource,
    command,
  };
}

it("matches installed copies by ID and filters renamed and unlisted drafts offline without reading source", async () => {
  const { view, search, click, registry, manage, select, draft, prepareRegistry, command } = await setup("offline");
  expect(view.getByText(/Last saved catalog/)).toBeTruthy();
  expect(view.getByText(/Couldn’t refresh/)).toBeTruthy();
  expect(view.getByText("Installed · generation 4")).toBeTruthy();
  expect(view.getByRole("button", { name: "Try as draft · Demo · Community" })).toBeTruthy();
  click("View installation");
  expect(manage).toHaveBeenCalledWith("original");
  click("Open original draft");
  expect(select).toHaveBeenCalledWith("original");
  click("My plugins");
  expect(view.queryByRole("button", { name: /Try as draft/ })).toBeNull();
  const filter = (value: string) => fireEvent.change(search, { target: { value } });
  filter("VARIATION");
  fireEvent.click(view.getByText("My copies (2)"));
  click("Continue editing");
  expect(select).toHaveBeenLastCalledWith("second");
  filter("retired");
  expect(view.getByText("Local copies of unlisted plugins")).toBeTruthy();
  expect(view.queryByRole("button", { name: "Compare versions" })).toBeNull();
  click("Continue editing");
  expect(select).toHaveBeenLastCalledWith("old");
  filter("no match");
  expect(view.getByText("No matching plugins")).toBeTruthy();
  expect(registry.mock.calls.map(([, mode]) => mode)).toEqual(["local"]);
  expect(draft).not.toHaveBeenCalled();
  expect(prepareRegistry).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});

it("compares on demand and commits the reviewed ticket only to the original draft", async () => {
  const { view, compare, prepareRegistry, entry, command, input, base, target, select, releaseSource } = await setup();
  expect(view.getByText("Community version changed")).toBeTruthy();
  expect(prepareRegistry).not.toHaveBeenCalled();
  compare();
  const save = await view.findByRole("button", { name: "Save and preview" });
  expect(prepareRegistry).toHaveBeenCalledExactlyOnceWith(
    "w",
    { revision: 7, id: "demo", bundleDigest: entry.bundleDigest },
    expect.any(AbortSignal),
  );
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(save);
  await waitFor(() => expect(select).toHaveBeenCalledWith("original"));
  const replace = { draftId: "original", revision: 1, sourceDigest: base.sourceDigest, ...target.sourceHost };
  expect(command).toHaveBeenCalledExactlyOnceWith("plugin.draft.import", { ...input, replace }, expect.any(String));
  view.unmount();
  expect(releaseSource).not.toHaveBeenCalled();
});

it("releases a cancelled review once without importing or refreshing GitHub", async () => {
  const { view, compare, releaseSource, ticket, target, command, registry } = await setup();
  compare();
  fireEvent.click(await view.findByRole("button", { name: "Cancel" }));
  const compareAgain = await view.findByRole("button", { name: "Compare versions" });
  expect(document.activeElement).toBe(compareAgain);
  expect(releaseSource).toHaveBeenCalledExactlyOnceWith("w", ticket, target.session);
  expect(registry.mock.calls.map(([, mode]) => mode)).toEqual(["local"]);
  expect(command).not.toHaveBeenCalled();
});

it.each(["revision", "owner"])("stops before downloading if the draft %s changed since listing", async (field) => {
  const { view, compare, draft, current, prepareRegistry, command } = await setup();
  draft.mockResolvedValueOnce(
    field === "revision"
      ? { ...current, revision: 2 }
      : { ...current, sourceOrigin: { ...current.sourceOrigin, ownerId: 8 } },
  );
  compare();
  await view.findByText(/draft or catalog changed/);
  expect(prepareRegistry).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});

it("protects edits made after comparison and releases the unused ticket", async () => {
  const { view, compare, click, target, base, command, releaseSource, ticket } = await setup();
  compare();
  const save = await view.findByRole("button", { name: "Save and preview" });
  localEdits(target).set(cacheKey(target, "original"), {
    revision: 1,
    digest: base.sourceDigest,
    active: "renamed.ts",
    files: [{ path: "renamed.ts", origin: base.files[0]! }],
  });
  fireEvent.click(save);
  await view.findByText(/You have unsaved edits/);
  await waitFor(() =>
    expect(view.getByRole("button", { name: "Hide comparison" }).hasAttribute("disabled")).toBe(false),
  );
  click("Hide comparison");
  expect(releaseSource).toHaveBeenCalledExactlyOnceWith("w", ticket, target.session);
  expect(command).not.toHaveBeenCalled();
});

it("shows saved local edits against the baseline and can keep both versions in separate drafts", async () => {
  const { view, compare, click, exportSource, command, select, input } = await setup("edited");
  compare();
  fireEvent.click(await view.findByText("demo.ts", { selector: "summary *" }));
  await view.findByText("Your edits since import");
  expect(exportSource.mock.calls.map((call) => call[2])).toEqual([2, 1]);
  expect(command).not.toHaveBeenCalled();
  click("Save as a new draft");
  await waitFor(() => expect(select).toHaveBeenCalledWith("new"));
  expect(command).toHaveBeenCalledExactlyOnceWith("plugin.draft.import", input, expect.any(String));
});

it("keeps a local draft reachable when it is outside the bundled subset", async () => {
  const { view, click, registry, prepareRegistry } = await setup();
  const initial = await registry.mock.results[0]?.value;
  registry.mockResolvedValueOnce({ ...initial, status: "bundled", registry: { ...initial.registry, entries: [] } });
  click("Bundled only");
  await view.findByText(/Bundled catalog/);
  click("My plugins");
  expect(view.getByText("Open original draft")).toBeTruthy();
  expect(view.queryByText("Local copies of unlisted plugins")).toBeNull();
  expect(view.queryByText("Compare versions")).toBeNull();
  expect(prepareRegistry).not.toHaveBeenCalled();
});
it("revalidates only local data when an earlier checked copy changes in another view", async () => {
  const { view, click, registry, emit, prepareRegistry } = await setup("live");
  click("Check GitHub");
  await waitFor(() => expect(registry).toHaveBeenCalledTimes(2));
  const initial = await registry.mock.results[0]?.value;
  registry.mockResolvedValueOnce({ ...initial, local: { seq: 13, copies: [] } });
  emit();
  await view.findByText("Try as draft");
  expect(view.queryByText("Open original draft")).toBeNull();
  expect(registry.mock.calls.map(([, mode]) => mode)).toEqual(["local", "refresh", "local"]);
  expect(prepareRegistry).not.toHaveBeenCalled();
});

it("keeps the diff readable after expiry and rechecks the selected source before saving", async () => {
  const { view, compare, ticket, prepareRegistry, registry, command } = await setup();
  const expires = ticket.expiresAt;
  ticket.expiresAt = Date.now() - 1;
  compare();
  expect(await view.findByText(/Approval expired/)).toBeTruthy();
  expect(view.queryByRole("button", { name: "Save and preview" })).toBeNull();
  expect(view.getByText("demo.ts", { selector: "bdi" })).toBeTruthy();
  ticket.expiresAt = expires;
  fireEvent.click(view.getByRole("button", { name: "Review update" }));
  await view.findByRole("button", { name: "Save and preview" });
  expect(prepareRegistry).toHaveBeenCalledTimes(2);
  expect(registry).toHaveBeenCalledOnce();
  expect(command).not.toHaveBeenCalled();
});

it("queues an unrelated edit and ignores expired run views while a comparison holds the source reader", async () => {
  const { view, compare, registry, emit, prepareRegistry, command } = await setup("live");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const result = await prepareRegistry.getMockImplementation()?.();
  prepareRegistry.mockImplementationOnce(async () => {
    await gate;
    return result;
  });
  compare();
  await waitFor(() => expect(prepareRegistry).toHaveBeenCalledOnce());
  emit([
    { type: "plugin.access.changed", resourceId: "prun-last", status: "expired" },
    { type: "plugin.draft.changed", resourceId: "another" },
  ]);
  release();
  await view.findByRole("button", { name: "Save and preview" });
  expect(registry).toHaveBeenCalledOnce();
  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(registry.mock.calls.map(([, m]) => m)).toEqual(["local", "local"]));
  expect(command).not.toHaveBeenCalled();
});

it("drops a comparison immediately when access is revoked", async () => {
  const { view, compare, registry, emit, releaseSource, command } = await setup("live");
  compare();
  await view.findByRole("button", { name: "Save and preview" });
  const initial = await registry.mock.results[0]?.value;
  registry.mockResolvedValueOnce({ ...initial, local: { seq: 13, copies: [] } });
  emit([{ type: "plugin.access.changed", resourceId: "policy", status: "revoked" }]);
  await view.findByText("Try as draft");
  expect(view.queryByRole("button", { name: "Save and preview" })).toBeNull();
  expect(releaseSource).toHaveBeenCalledOnce();
  expect(command).not.toHaveBeenCalled();
});

it("waits for a staged declaration check before replacing a draft and cancels without writing", async () => {
  const { view, compare, compareSource, command, base, ticket, click } = await setup("access");
  let finish!: (value: unknown) => void;
  const pending = new Promise<unknown>((resolve) => {
    finish = resolve;
  });
  compareSource.mockReturnValueOnce(pending);
  expect(compareSource).not.toHaveBeenCalled();
  compare();
  const save = await view.findByRole("button", { name: "Save and preview" });
  await waitFor(() => expect(compareSource).toHaveBeenCalledOnce());
  expect(save.hasAttribute("disabled")).toBe(true);
  expect(compareSource).toHaveBeenCalledExactlyOnceWith(
    "w",
    {
      draftId: "original",
      revision: 1,
      baseDigest: base.sourceDigest,
      sourceDigest: ticket.sourceDigest,
      handle: ticket.handle,
    },
    expect.any(AbortSignal),
  );
  finish({ actions: [{ id: "count", after: { required: ["workspace.changes.read"], optional: [] } }] });
  await view.findByText("Changes to declared actions and permissions");
  expect(view.getByText("count")).toBeTruthy();
  expect(save.hasAttribute("disabled")).toBe(false);
  click("Cancel");
  await waitFor(() => expect(compareSource.mock.calls[0]?.[2].aborted).toBe(true));
  expect(command).not.toHaveBeenCalled();
});

it("defers an unavailable source check to the selected-action review without claiming parity", async () => {
  const { view, compare, compareSource, command } = await setup("access");
  compareSource.mockRejectedValueOnce(Error("runner_timeout"));
  compare();
  await view.findByText(/Review permissions for your selected actions/);
  expect(view.queryByText(/unchanged|runner_timeout/i)).toBeNull();
  expect(view.getByRole("button", { name: "Save and preview" }).hasAttribute("disabled")).toBe(false);
  expect(command).not.toHaveBeenCalled();
});

it("keeps a review usable when a source check stalls and ignores a late response", async () => {
  const { view, compare, compareSource, command } = await setup("access");
  let finish!: (value: unknown) => void;
  compareSource.mockReturnValueOnce(
    new Promise<unknown>((resolve) => {
      finish = resolve;
    }),
  );
  const timers = vi.spyOn(globalThis, "setTimeout");
  try {
    compare();
    const save = await view.findByRole("button", { name: "Save and preview" });
    // The disabled button renders before the effect arms its timeout and starts the request.
    await waitFor(() => expect(compareSource).toHaveBeenCalledOnce());
    expect(save.hasAttribute("disabled")).toBe(true);
    const timeout = timers.mock.calls.find(([, delay]) => delay === 16000)?.[0];
    if (typeof timeout !== "function") throw Error("missing comparison timeout");
    timeout();
    await view.findByText(/Review permissions for your selected actions/);
    expect(compareSource.mock.calls[0]?.[2].aborted).toBe(true);
    finish({ actions: [] });
    await Promise.resolve();
    expect(save.hasAttribute("disabled")).toBe(false);
    expect(view.queryByText(/unchanged/i)).toBeNull();
    expect(command).not.toHaveBeenCalled();
  } finally {
    timers.mockRestore();
  }
});
