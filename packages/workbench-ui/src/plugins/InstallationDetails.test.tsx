import {
  PLUGIN_HOME,
  type PluginDetails,
  type PluginInstallation,
  pluginRepository,
  pluginSingleSource,
} from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import * as io from "../platform-io.ts";
import { OverlayLayer, OverlayProvider } from "../ui/overlays.tsx";
import { hashSource } from "./community-files.ts";
import type { PluginTarget } from "./connection.ts";
import { cacheKey, localEdits } from "./draft-edits.ts";
import { InstallationDetails } from "./InstallationDetails.tsx";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const item: PluginInstallation = {
  workspaceId: "ws",
  installationId: "personal",
  digest: "a".repeat(64),
  generation: 7,
  actions: ["run"],
  origin: "private",
  title: "List",
  status: "active",
};
const installed = { revision: 2, sourceDigest: "b".repeat(64) };
const source = { draftId: item.installationId, latestRevision: 5, installed };

it("offers a safe alternative when keeping data would leave no accessible original draft", async () => {
  const { view, command } = setup(undefined, true, undefined, [], undefined, { workspaceId: PLUGIN_HOME });
  expect(await view.findByText(/disable the plugin to keep your data/i)).toBeTruthy();
  expect(view.queryByRole("button", { name: /Uninstall from this Host and keep/ })).toBeNull();
  expect(view.getByRole("button", { name: "Uninstall and delete all saved data" })).toBeTruthy();
  expect(command).not.toHaveBeenCalled();
});

function setup(
  authoring?: PluginDetails["authoring"],
  canEdit = true,
  retainedCredit?: PluginDetails["retainedCredit"],
  history: PluginDetails["history"] = [],
  actionAccess?: PluginDetails["actionAccess"],
  stateTarget?: Pick<PluginTarget, "workspaceId" | "workspaceName"> & {
    diagnosticWorkspaces?: { id: string; name: string }[];
    deviceAccess?: PluginDetails["deviceAccess"];
  },
) {
  const installation = stateTarget ? { ...item, workspaceId: stateTarget.workspaceId } : item;
  const initial = {
    installation,
    authoring,
    retainedCredit,
    actionAccess,
    deviceAccess: stateTarget?.deviceAccess,
    source: stateTarget ? "state" : "sample",
    history,
    agents: [],
    seq: 1,
    storedBytes: stateTarget ? 52 : 0,
    ...(stateTarget ? { privateState: { count: 7 }, preferences: { expanded: true } } : {}),
    ...(stateTarget?.diagnosticWorkspaces ? { recent: [] } : {}),
  };
  const details = vi.fn().mockResolvedValue(initial);
  const command = vi.fn(async (_type, _input, commandId) => ({
    commandId,
    status: "accepted",
    result: { draftId: "new", revision: "1", sourceDigest: installed.sourceDigest } as Record<string, string>,
  }));
  const registry = vi.fn();
  const draft = vi.fn();
  const target = {
    id: "office/1",
    sourceHost: { hostId: "office", dataEpoch: "1" },
    address: `office~${installation.workspaceId}`,
    operator: true,
    online: true,
    workspaceId: installation.workspaceId,
    workspaceName: stateTarget?.workspaceName,
    session: new AbortController().signal,
    editingSession: new AbortController().signal,
    api: {
      details,
      registry,
      draft,
      session: new AbortController().signal,
      async *events(_ws: string, seq: number, signal: AbortSignal) {
        yield { seq, events: [], reset: false };
        if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      },
    },
    client: { command },
  } as unknown as PluginTarget;
  const open = vi.fn();
  const view = render(
    <I18nProvider i18n={createI18n("en")}>
      <OverlayProvider>
        <InstallationDetails
          target={target}
          diagnosticWorkspaces={stateTarget?.diagnosticWorkspaces}
          item={installation}
          refresh={vi.fn()}
          openDraft={canEdit ? open : undefined}
        />
        <OverlayLayer />
      </OverlayProvider>
    </I18nProvider>,
  );
  return { view, command, open, details, initial, target, registry, draft };
}

const deviceAccess = {
  binding: "c".repeat(64),
  devices: [{ id: "pixel", name: "Garden phone", enabled: false }],
};

it("confirms the exact version and device, refreshes the grant and withdraws it without another prompt", async () => {
  const { view, command, details, initial } = setup(undefined, true, undefined, [], undefined, {
    workspaceId: "ws",
    workspaceName: "Garden",
    deviceAccess,
  });
  const binding = "d".repeat(64);
  const toggle = () => view.getByRole("switch", { name: "Garden phone" });
  command.mockImplementation(async (_type, { enabled }, commandId) => {
    details.mockResolvedValue({
      ...initial,
      deviceAccess: { binding, devices: [{ ...deviceAccess.devices[0], enabled }] },
    });
    return { commandId, status: "accepted", result: { installationId: "personal", generation: "7" } };
  });
  fireEvent.click(await view.findByText("Share with devices"));
  fireEvent.click(toggle());
  expect(await view.findByText("Share List with Garden phone?")).toBeTruthy();
  expect(view.getAllByText(/read-only panel for Garden/).length).toBeGreaterThan(0);
  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(toggle().hasAttribute("disabled")).toBe(false));
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(toggle());
  fireEvent.click(await view.findByRole("button", { name: "Share" }));
  const scope = {
    workspaceId: "ws",
    installationId: "personal",
    expectedGeneration: 7,
    digest: item.digest,
    deviceId: "pixel",
  };
  await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("true"));
  expect(command).toHaveBeenCalledExactlyOnceWith(
    "plugin.device.access",
    { ...scope, binding: deviceAccess.binding, enabled: true },
    expect.any(String),
  );
  fireEvent.click(toggle());
  await waitFor(() => expect(toggle().getAttribute("aria-checked")).toBe("false"));
  expect(command).toHaveBeenLastCalledWith(
    "plugin.device.access",
    { ...scope, binding, enabled: false },
    expect.any(String),
  );
  expect(command).toHaveBeenCalledTimes(2);
});

it("keeps a failed change visible and reloads the Host decision without resubmitting", async () => {
  const { view, command, details } = setup(undefined, true, undefined, [], undefined, {
    workspaceId: "ws",
    deviceAccess: { ...deviceAccess, devices: [{ id: "pixel", name: "Phone", enabled: true }] },
  });
  command.mockImplementationOnce(async (_type, _input, commandId) => ({
    commandId,
    status: "rejected",
    error: { code: "consent_expired" },
    result: {},
  }));
  fireEvent.click(await view.findByText("Share with devices"));
  fireEvent.click(view.getByRole("switch", { name: "Phone" }));
  await waitFor(() => {
    expect(details).toHaveBeenCalledTimes(2);
    expect(view.getByRole("switch", { name: "Phone" }).hasAttribute("disabled")).toBe(false);
  });
  expect(view.getByText(/Approval expired/)).toBeTruthy();
  expect(view.getByRole("switch", { name: "Phone" }).getAttribute("aria-checked")).toBe("true");
  expect(command).toHaveBeenCalledOnce();
});

it.each([{ workspaceId: PLUGIN_HOME, deviceAccess }, { workspaceId: "ws" }])(
  "hides sharing without both a workspace and Host eligibility (%j)",
  async (state) => {
    const { view, details, command } = setup(undefined, true, undefined, [], undefined, state);
    await view.findByText(item.digest.slice(0, 12));
    expect(view.queryByText("Share with devices")).toBeNull();
    expect(details).toHaveBeenCalledOnce();
    expect(command).not.toHaveBeenCalled();
  },
);

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const linked = { ...source, update: { kind: "registry" as const, entryId: "word" } };

async function linkedPackage(kind: "author" | "directory") {
  const current = await pluginSingleSource("list.ts", "export const n=1", hashSource);
  const bundle = await pluginSingleSource("list.ts", "export const n=2", hashSource);
  const identity =
    kind === "directory"
      ? { kind, sourceId: "team", id: "list", name: "Studio" }
      : { kind, repository: "maker/tools", path: "list.ts", repositoryId: 18, ownerId: 8 };
  const origin = {
    ...identity,
    sourceDigest: bundle.sourceDigest,
    ...(kind === "author" ? { commit: "b".repeat(40) } : {}),
  };
  const ticket = {
    handle: "checked",
    title: bundle.title,
    sourceDigest: bundle.sourceDigest,
    files: 1,
    expiresAt: Date.now() + 60000,
  };
  const ctx = setup({ ...source, update: { kind } });
  const releaseSource = vi.fn().mockResolvedValue(true);
  const prepareDirectory = vi.fn().mockResolvedValue({ bundle, origin, ticket });
  const prepareGithub = vi.fn().mockResolvedValue({ status: "ready", bundle, origin, ticket });
  const exportSource = vi.fn().mockResolvedValue(current);
  Object.assign(ctx.target.api, { prepareDirectory, prepareGithub, exportSource, releaseSource });
  const head = {
    draftId: source.draftId,
    workspaceId: "ws",
    revision: source.latestRevision,
    sourceDigest: current.sourceDigest,
    sourceOrigin: {
      ...identity,
      sourceDigest: current.sourceDigest,
      revision: source.latestRevision,
      ...(kind === "author" ? { commit: "a".repeat(40) } : {}),
    },
  };
  ctx.draft.mockResolvedValue(head);
  ctx.command.mockImplementation(async (_type, _input, commandId) => ({
    commandId,
    status: "accepted",
    result: { draftId: source.draftId, revision: "6", sourceDigest: bundle.sourceDigest },
  }));
  const check = await ctx.view.findByText(kind === "author" ? "Compare author version" : "Check team updates");
  return { ...ctx, check, head, ticket, prepareGithub, prepareDirectory, exportSource, releaseSource };
}

it("checks the bound team entry only on request and recovers after a missing directory", async () => {
  const { view, check, draft, command, open, prepareDirectory, releaseSource, head, ticket, registry } =
    await linkedPackage("directory");
  expect(draft).not.toHaveBeenCalled();
  expect(prepareDirectory).not.toHaveBeenCalled();
  prepareDirectory.mockRejectedValueOnce(Error("source_ref_invalid"));
  fireEvent.click(check);
  expect(await view.findByText(/team directory is unavailable/)).toBeTruthy();
  fireEvent.click(check);
  await view.findByText("Save and preview");
  expect(prepareDirectory).toHaveBeenLastCalledWith("ws", { sourceId: "team", id: "list" }, expect.any(AbortSignal));
  fireEvent.click(view.getByText("Cancel"));
  expect(releaseSource).toHaveBeenCalledOnce();
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(await view.findByText("Check team updates"));
  fireEvent.click(await view.findByText("Save and preview"));
  await waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith(source.draftId));
  expect(command).toHaveBeenCalledExactlyOnceWith(
    "plugin.draft.import",
    {
      workspaceId: "ws",
      handle: ticket.handle,
      sourceDigest: ticket.sourceDigest,
      replace: {
        draftId: source.draftId,
        revision: head.revision,
        sourceDigest: head.sourceDigest,
        hostId: "office",
        dataEpoch: "1",
      },
    },
    expect.any(String),
  );
  expect(releaseSource).toHaveBeenCalledOnce();
  expect(registry).not.toHaveBeenCalled();
});

it("opens an author comparison without contacting GitHub until a pinned link is checked", async () => {
  const { view, check, prepareDirectory, prepareGithub, command, open, registry } = await linkedPackage("author");
  fireEvent.click(check);
  const input = await view.findByLabelText("GitHub permalink");
  const link = `https://github.com/maker/tools/blob/${"b".repeat(40)}/list.ts`;
  fireEvent.change(input, { target: { value: link } });
  expect(prepareGithub).not.toHaveBeenCalled();
  fireEvent.click(view.getByText("Check link"));
  fireEvent.click(await view.findByText("Save and preview"));
  await waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith(source.draftId));
  expect(command).toHaveBeenCalledOnce();
  expect(prepareGithub).toHaveBeenCalledExactlyOnceWith("ws", link, expect.any(AbortSignal));
  expect(prepareDirectory).not.toHaveBeenCalled();
  expect(registry).not.toHaveBeenCalled();
});

it("refuses unsaved or changed drafts before reading the team's files", async () => {
  const { view, check, target, head, draft, command, prepareDirectory } = await linkedPackage("directory");
  const key = cacheKey(target, source.draftId);
  localEdits(target).set(key, { revision: 5, digest: undefined, files: [{ path: "extra.ts" }], active: "extra.ts" });
  fireEvent.click(check);
  await view.findByText(/unsaved/i);
  expect(draft).not.toHaveBeenCalled();
  localEdits(target).delete(key);
  draft.mockResolvedValueOnce({ ...head, draftId: "another" });
  fireEvent.click(check);
  await view.findByText(/plugin changed/i);
  expect(prepareDirectory).not.toHaveBeenCalled();
  expect(command).not.toHaveBeenCalled();
});
const copy = {
  draftId: source.draftId,
  entryId: "word",
  commit: "a".repeat(40),
  revision: source.latestRevision,
  sourceDigest: installed.sourceDigest,
  baselineDigest: installed.sourceDigest,
};
const updated = {
  status: "current",
  registry: { entries: [{ id: "word", sourceDigest: "c".repeat(64) }] },
  local: { copies: [{ ...copy, draftId: "different", removed: true }, copy] },
};

it("checks the installed copy on demand and opens only its own verified draft when asked to compare", async () => {
  const { view, registry, draft, command } = setup(linked);
  registry.mockResolvedValue(updated);
  const check = await view.findByText("Check GitHub");
  expect(registry).not.toHaveBeenCalled();
  fireEvent.click(check);
  const compare = await view.findByText("Compare versions");
  expect(registry).toHaveBeenCalledExactlyOnceWith("ws", "refresh", expect.any(AbortSignal));
  expect(draft).not.toHaveBeenCalled();
  draft.mockResolvedValue({ draftId: "different" });
  fireEvent.click(compare);
  expect(await view.findByText("The draft or catalog changed. Compare again.")).toBeTruthy();
  expect(draft).toHaveBeenCalledExactlyOnceWith("ws", source.draftId, expect.any(AbortSignal));
  expect(command).not.toHaveBeenCalled();
});

it("keeps an update saved to a draft distinct from an installed or withdrawn version", async () => {
  const { view, registry, command } = setup(linked);
  const current = { ...copy, sourceDigest: "c".repeat(64), baselineDigest: "c".repeat(64) };
  registry
    .mockResolvedValueOnce({ ...updated, local: { copies: [current] } })
    .mockResolvedValueOnce({ ...updated, local: { copies: [{ ...copy, removed: true }] }, registry: { entries: [] } })
    .mockResolvedValueOnce({ ...updated, registry: { entries: [{ id: "word", sourceDigest: copy.sourceDigest }] } });
  const check = await view.findByText("Check GitHub");
  fireEvent.click(check);
  expect(await view.findByText(/community version is in your draft/)).toBeTruthy();
  fireEvent.click(check);
  expect(await view.findByText("View security advisories")).toBeTruthy();
  fireEvent.click(check);
  expect(await view.findByText(/No changes to the community version/)).toBeTruthy();
  expect(view.queryByText("Compare versions")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it("protects unsaved edits, ignores stale copies and does not treat an offline index as current", async () => {
  const { view, registry, target } = setup(linked);
  const key = cacheKey(target, source.draftId);
  localEdits(target).set(key, { revision: 5, digest: undefined, files: [{ path: "extra.ts" }], active: "extra.ts" });
  registry
    .mockResolvedValueOnce(updated)
    .mockResolvedValueOnce({ ...updated, local: { copies: [{ ...copy, revision: 6 }] } })
    .mockResolvedValueOnce({ ...updated, status: "offline" })
    .mockResolvedValueOnce({ ...updated, status: "limited", retryAt: Date.now() + 30000 });
  const check = await view.findByText("Check GitHub");
  fireEvent.click(check);
  expect(await view.findByText(/unsaved/i)).toBeTruthy();
  expect(view.queryByText("Compare versions")).toBeNull();
  localEdits(target).delete(key);
  fireEvent.click(check);
  expect(await view.findByText(/draft or catalog changed/i)).toBeTruthy();
  fireEvent.click(check);
  expect(await view.findByText(/installed version is unaffected/)).toBeTruthy();
  fireEvent.click(check);
  expect(await view.findByText(/GitHub request limit/)).toBeTruthy();
  expect(view.queryByText("Compare versions")).toBeNull();
});

it("aborts an index check when leaving details and hides updates without an editable binding", async () => {
  const { view, registry } = setup(linked);
  const pending = deferred<typeof updated>();
  registry.mockReturnValue(pending.promise);
  fireEvent.click(await view.findByText("Check GitHub"));
  const signal = registry.mock.calls[0]![2] as AbortSignal;
  view.unmount();
  expect(signal.aborted).toBe(true);
  pending.resolve(updated);
  const locked = setup(linked, false);
  await locked.view.findByText(/Installed · Revision/);
  expect(locked.view.queryByText("Check GitHub")).toBeNull();
  expect(locked.registry).not.toHaveBeenCalled();
});

function scopedDetails() {
  const result = setup(undefined, true, undefined, [], undefined, {
    workspaceId: "ws",
    workspaceName: "Field notes",
    diagnosticWorkspaces: [
      { id: "office~ws", name: "Field notes" },
      { id: "office~garden", name: "Garden" },
      { id: "other~garden", name: "Other Host" },
    ],
  });
  const { view, initial, details } = result;
  const garden = {
    ...initial,
    installation: { ...initial.installation, workspaceId: "garden" },
    privateState: { count: 23 },
    recent: [
      {
        runId: "recent",
        actionId: "checkPlants",
        startedAt: 123,
        digest: item.digest,
        generation: 7,
        status: "succeeded",
      },
    ],
  };
  details.mockImplementation(async (ws: string) => (ws === "garden" ? garden : initial));
  const choose = async (name: string) => {
    fireEvent.click(await view.findByRole("button", { name: /switch Workspace/ }));
    const option = await view.findByRole("menuitemradio", { name });
    expect(view.queryByRole("menuitemradio", { name: "Other Host" })).toBeNull();
    fireEvent.click(option);
  };
  return { ...result, garden, choose, report: () => view.container.querySelector(".plugin-preview pre")?.textContent };
}

it("uses the selected Host workspace for recent runs and export only, with no eager reads", async () => {
  const save = vi.spyOn(io, "saveClientFileDetailed").mockResolvedValue({ saved: true, filename: "report.json" });
  const { view, details, choose, command, report } = scopedDetails();
  const { t } = createI18n("en");
  const toggle = await view.findByText(t("plugins.recent"));
  expect(details).toHaveBeenCalledOnce();
  fireEvent.click(toggle);
  await waitFor(() => expect(details).toHaveBeenCalledTimes(2));
  await choose("Garden");
  await view.findByText("checkPlants");
  expect(details).toHaveBeenLastCalledWith("garden", "personal", expect.any(AbortSignal));
  fireEvent.click(toggle);
  await waitFor(() => expect(view.queryByRole("button", { name: /switch Workspace/ })).toBeNull());
  fireEvent.click(view.getByRole("button", { name: t("plugins.export") }));
  const include = await view.findByRole("switch", {
    description: t("plugins.workspaceDataOnly", { workspace: "Garden" }),
  });
  expect(report()).toContain("checkPlants");
  expect(report()).not.toContain("privateState");
  fireEvent.click(include);
  const preview = report();
  expect(preview).toContain('"count": 23');
  fireEvent.click(view.getByRole("button", { name: t("common.save") }));
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  expect(details).toHaveBeenLastCalledWith("garden", "personal", expect.any(AbortSignal));
  expect(await save.mock.calls[0]?.[0].blob?.text()).toBe(preview);
  fireEvent.click(view.getByText(t("plugins.privateValues")));
  await waitFor(() => expect(details).toHaveBeenLastCalledWith("ws", "personal", expect.any(AbortSignal)));
  expect(command).not.toHaveBeenCalled();
});

it("clears private opt-in and aborts obsolete diagnostic reads and saves", async () => {
  const save = vi.spyOn(io, "saveClientFileDetailed").mockResolvedValue({ saved: true, filename: "report.json" });
  const { view, details, choose, initial, garden, report } = scopedDetails();
  const { t } = createI18n("en");
  fireEvent.click(await view.findByRole("button", { name: t("plugins.export") }));
  fireEvent.click(await view.findByRole("switch"));
  const pending = deferred<typeof initial>();
  details.mockReturnValueOnce(pending.promise);
  fireEvent.click(view.getByRole("button", { name: t("common.save") }));
  const signal = details.mock.lastCall?.[2];
  await choose("Garden");
  expect(signal).toMatchObject({ aborted: true });
  await act(async () => pending.resolve(initial));
  expect(save).not.toHaveBeenCalled();
  expect((await view.findByRole("switch")).getAttribute("aria-checked")).toBe("false");
  expect(report()).toContain("checkPlants");
  await choose("Field notes");
  await view.findByRole("switch");
  const late = deferred<typeof garden>();
  details.mockReturnValueOnce(late.promise);
  await choose("Garden");
  expect(report()).toBeUndefined();
  const loading = details.mock.lastCall?.[2];
  fireEvent.click(view.getByRole("button", { name: t("common.cancel") }));
  expect(loading).toMatchObject({ aborted: true });
  await act(async () => late.resolve(garden));
  expect(report()).toBeUndefined();
});

it("keeps denied and mismatched workspace reads out of previews and recovers in place", async () => {
  const { view, details, choose, initial, report, command } = scopedDetails();
  const { t } = createI18n("en");
  fireEvent.click(await view.findByRole("button", { name: t("plugins.export") }));
  await view.findByRole("switch");
  details.mockRejectedValueOnce(Object.assign(Error("private"), { status: 403 })).mockResolvedValueOnce(initial);
  await choose("Garden");
  const denied = await view.findByText(t("plugins.accessDenied"));
  expect(report()).toBeUndefined();
  fireEvent.click(within(denied.parentElement!).getByRole("button", { name: t("right.refresh") }));
  await view.findByText(t("plugins.scopeChanged"));
  expect(report()).toBeUndefined();
  await choose("Field notes");
  await view.findByRole("switch");
  expect(report()).not.toContain("checkPlants");
  expect(command).not.toHaveBeenCalled();
});

it.each(["Field notes", undefined])(
  "labels only the workspace values in details and the export preview (%s)",
  async (workspaceName) => {
    const i18n = createI18n("en");
    const scope = workspaceName
      ? i18n.t("plugins.workspaceDataOnly", { workspace: workspaceName })
      : i18n.t("plugins.workspaceDataFallback");
    const save = vi.spyOn(io, "saveClientFileDetailed").mockResolvedValue({ saved: true, filename: "report.json" });
    const { view } = setup(undefined, true, undefined, [], undefined, { workspaceId: "private-id", workspaceName });
    fireEvent.click(await view.findByText(i18n.t("plugins.privateValues")));
    expect(view.getByText(scope)).toBeTruthy();
    expect(view.getByText(/Saved data across all workspaces/)).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: i18n.t("plugins.export") }));
    const toggle = await view.findByRole("switch", { name: i18n.t("plugins.includeValues"), description: scope });
    const report = () => view.container.querySelector(".plugin-preview pre")?.textContent;
    expect(report()).not.toMatch(/privateState|preferences/);
    fireEvent.click(toggle);
    expect(report()).toContain('"count": 7');
    fireEvent.click(view.getByRole("button", { name: i18n.t("common.save") }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    const blob = save.mock.calls[0]?.[0].blob;
    if (!blob) throw Error("Missing diagnostic file");
    const contents = await blob.text();
    expect(contents).not.toMatch(/Field notes|private-id/);
    expect(JSON.parse(contents)).toMatchObject({ privateState: { count: 7 }, preferences: { expanded: true } });
  },
);

it("keeps redacted diagnostics at the Host catalog without presenting initial values as saved workspace data", async () => {
  const i18n = createI18n("en");
  const { view } = setup(undefined, true, undefined, [], undefined, { workspaceId: PLUGIN_HOME });
  fireEvent.click(await view.findByRole("button", { name: i18n.t("plugins.export") }));
  await view.findByText(i18n.t("plugins.exportPreview"));
  expect(view.queryByText(i18n.t("plugins.privateValues"))).toBeNull();
  expect(view.queryByText(i18n.t("plugins.workspaceDataFallback"))).toBeNull();
  expect(view.queryByRole("switch")).toBeNull();
  expect(view.container.querySelector(".plugin-preview pre")?.textContent).not.toMatch(/privateState|preferences/);
  expect(view.getByRole("button", { name: i18n.t("common.save") })).toBeTruthy();
});

it("credits the installed source even without an edit action and compares the source digest only", async () => {
  const { view, command } = setup(
    {
      ...source,
      installed: {
        ...installed,
        provenance: {
          kind: "registry",
          repository: pluginRepository,
          path: "labels",
          sourceDigest: installed.sourceDigest,
          attribution: "Labels team",
          license: "MIT",
        },
      },
    },
    false,
  );
  expect(await view.findByText("Community catalog")).toBeTruthy();
  for (const text of ["Labels team", "MIT", pluginRepository, "labels"]) expect(view.getByText(text)).toBeTruthy();
  expect(view.queryByText("Adapted locally")).toBeNull();
  const clipboard = vi.spyOn(io, "copyClientText").mockResolvedValue(false);
  fireEvent.click(view.getByRole("button", { name: "Copy attribution" }));
  expect(await view.findByText(/Select the preview text/)).toBeTruthy();
  expect(clipboard).toHaveBeenCalledExactlyOnceWith(
    `Labels team · MIT\n${pluginRepository} · plugins/labels · SHA-256 ${installed.sourceDigest}`,
  );
  const field = view.getByRole("textbox", { name: "Copy attribution" }) as HTMLTextAreaElement;
  expect(field.value).toBe(clipboard.mock.calls[0]![0]);
  fireEvent.click(field);
  expect(field.selectionEnd - field.selectionStart).toBe(field.value.length);
  expect(view.queryByText(/Copy installed|Open original draft/)).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it("keeps public credit but no editing or copy actions after deleting the original", async () => {
  const { view } = setup(undefined, true, {
    provenance: {
      kind: "registry",
      repository: pluginRepository,
      path: "demo.ts",
      commit: "a".repeat(40),
      sourceDigest: installed.sourceDigest,
      attribution: "Example author",
      license: "ISC",
    },
    adapted: true,
  });
  expect(await view.findByText("Example author")).toBeTruthy();
  expect(view.queryByText("Check GitHub")).toBeNull();
  expect(view.getByText("Adapted locally")).toBeTruthy();
  const clipboard = vi.spyOn(io, "copyClientText").mockResolvedValue(true);
  fireEvent.click(view.getByRole("button", { name: "Copy attribution" }));
  await waitFor(() => expect(view.container.querySelector("[data-copied=true]")).toBeTruthy());
  expect(clipboard).toHaveBeenCalledExactlyOnceWith(
    `Example author · ISC · Adapted locally\nhttps://github.com/${pluginRepository}/blob/${"a".repeat(40)}/plugins/demo.ts`,
  );
  expect(view.queryByText(/Copy installed|Open original draft|Continue editing/)).toBeNull();
});

it("shows the original author commit for a locally adapted installation", async () => {
  const commit = "c".repeat(40);
  const { view } = setup({
    ...source,
    installed: {
      ...installed,
      provenance: {
        kind: "author",
        repository: "example/tools",
        path: "plugins/labels.ts",
        commit,
        sourceDigest: item.digest,
      },
    },
  });
  expect(await view.findByText("Adapted locally")).toBeTruthy();
  expect(view.getByText("example/tools")).toBeTruthy();
  expect(view.queryByRole("button", { name: "Copy attribution" })).toBeNull();
  expect(view.getByText("plugins/labels.ts")).toBeTruthy();
  expect(view.getByTitle(commit).textContent).toBe(commit.slice(0, 12));
});

it("continues a current personal draft without creating a second copy", async () => {
  const { view, command, open } = setup({ ...source, latestRevision: 2 });
  fireEvent.click(await view.findByRole("button", { name: "Continue editing" }));
  expect(open).toHaveBeenCalledWith("personal");
  expect(command).not.toHaveBeenCalled();
  expect(view.queryByText(/Copy installed/)).toBeNull();
});

it("separates the latest draft from the installed revision and verifies the new copy before opening it", async () => {
  const { view, command, open } = setup(source);
  fireEvent.click(await view.findByText("Open original draft · Revision 5"));
  expect(open).toHaveBeenCalledWith("personal");
  expect(command).not.toHaveBeenCalled();
  fireEvent.click(view.getByText("Copy installed revision 2"));
  await waitFor(() => expect(open).toHaveBeenLastCalledWith("new"));
  expect(command).toHaveBeenCalledWith(
    "plugin.draft.fork",
    {
      workspaceId: "ws",
      draftId: "personal",
      title: "Copy of revision 2 · List",
      revision: 2,
      installed: { expectedGeneration: 7, digest: item.digest, sourceDigest: installed.sourceDigest },
    },
    expect.any(String),
  );
});

it("offers a private copy for a conversation source and refuses a mismatched receipt", async () => {
  const { view, command, open } = setup({ ...source, agentId: "author", latestRevision: 2 });
  command.mockImplementationOnce(async (_type, _input, commandId) => ({
    commandId,
    status: "accepted",
    result: { draftId: "new", revision: "1", sourceDigest: "c".repeat(64) },
  }));
  fireEvent.click(await view.findByText("Copy installed revision 2"));
  await waitFor(() => expect((view.getByText("Copy installed revision 2") as HTMLButtonElement).disabled).toBe(false));
  expect(command).toHaveBeenCalledOnce();
  expect(open).not.toHaveBeenCalled();
});

it.each([true, false])("hides private editing after deletion or access loss (can edit %s)", async (canEdit) => {
  const { view } = setup(canEdit ? undefined : source, canEdit);
  expect(await view.findByText(item.digest.slice(0, 12))).toBeTruthy();
  expect(view.queryByText(/Copy installed|Open original draft|Continue editing/)).toBeNull();
});

it("keeps private details usable without guessing permissions from a sample input", async () => {
  const { view, command } = setup(undefined, false);
  await view.findByText("Permission details unavailable");
  expect(view.queryByText("Sample data")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it("shows installed permissions even without a draft and never labels full access as sample data", async () => {
  const { view, command } = setup(
    undefined,
    false,
    undefined,
    [],
    [{ id: "run", required: ["host.full"], optional: ["state.read"], service: true }],
  );
  await view.findByText("Installed actions and permissions");
  expect(view.getByText(/Required · Full system access/).textContent).toMatch(
    /Optional · Read .*settings.*Background service/,
  );
  expect(view.queryByText("Sample data")).toBeNull();
  expect(command).not.toHaveBeenCalled();
});

it("shows each historical action and reviews dependency changes in the restore direction", async () => {
  const dep = { name: "example", license: "MIT" as const, version: "1.0.0", digest: "1".repeat(64) };
  const { view, command } = setup(source, true, undefined, [
    {
      generation: 6,
      digest: "6".repeat(64),
      source: "sample",
      actions: ["run"],
      dependencyChanges: [{ before: { ...dep, version: "1.0.1", digest: "2".repeat(64) }, after: dep }],
    },
    {
      generation: 5,
      digest: "5".repeat(64),
      source: "workspace.directory.read",
      actions: ["run", "list"],
      rollbackUnavailable: true,
    },
  ]);
  await view.findByText("run and list");
  expect(view.getByText(/Read workspace file names/)).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Restore this version" }));
  await view.findByText("Dependency changes");
  const dialog = view.getByRole("dialog");
  expect(dialog.textContent).toMatch(/1\.0\.1.*1\.0\.0/);
  fireEvent.click(view.getByRole("button", { name: "Cancel" }));
  expect(command).not.toHaveBeenCalled();
});
