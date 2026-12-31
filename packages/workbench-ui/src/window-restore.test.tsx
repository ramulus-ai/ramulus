import { cacheScopeKey, createHostDirectoryStore } from "@ramulus/client";
import { createI18n } from "@ramulus/i18n";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createFixtureClient } from "./fixtures/fixture-client.ts";
import { type WorkbenchPlatform, webPlatform } from "./platform.ts";
import { createGroup } from "./state/layout.ts";
import { setOutboxStorageKey } from "./state/outbox-store.ts";
import { createUiStore } from "./state/ui-store.ts";
import { checkWindowOwners, flushWindow, restoreWindow } from "./state/window-transfer.ts";
import { mountWorkbench } from "./Workbench.tsx";
import { type DesktopWindows, outboxKey, windowStorageKey } from "./windows.ts";

const id = "initial";
const storageKey = windowStorageKey(id);
const ownersKey = `${storageKey}.owners`;
const msg = "This window is locked to protect your drafts.";
const stops: (() => void)[] = [];

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(() => {
  vi.useRealTimers();
  for (const stop of stops.splice(0).reverse()) stop();
  setOutboxStorageKey(null);
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
});

function openDirectory(epoch = "stable") {
  const fixture = createFixtureClient({ script: false, latencyMs: 0 });
  const read = fixture.snapshot.bind(fixture);
  const gate = deferred();
  const snapshots = vi.spyOn(fixture, "snapshot").mockImplementation(async () => {
    await gate.promise;
    const snap = await read();
    return { ...snap, host: { ...snap.host, dataEpoch: epoch } };
  });
  const dir = createHostDirectoryStore(fixture, () => async () => new Response(null, { status: 404 }), {
    sharedSse: true,
  });
  stops.push(() => {
    dir.dispose?.();
    fixture.dispose();
  });
  dir.start();
  return {
    dir,
    snapshots,
    load: async () => {
      gate.resolve();
      await vi.waitFor(() => expect(dir.getState().connection).toBe("live"), { timeout: 3000, interval: 10 });
    },
  };
}

function openUi() {
  setOutboxStorageKey(outboxKey(storageKey));
  const ui = createUiStore(storageKey, { desktopWindow: true });
  stops.push(() => ui.dispose());
  return ui;
}

async function saveDraft() {
  const first = openDirectory();
  await first.load();
  const ws = first.dir.getState().workspaces[0]!.id;
  const key = `new:${ws}:initial`;
  const ui = openUi();
  ui.setState({
    onboarded: true,
    dest: "workbench",
    ws,
    groups: { [`workbench@${ws}`]: createGroup([key]) },
    drafts: { [key]: "draft-marker" },
  });
  flushWindow(ui, id, first.dir);
  const owner = JSON.parse(localStorage.getItem(ownersKey) ?? "{}")[ws];
  expect(owner).toBe(cacheScopeKey(first.dir.scopeForResource!(ws)!));
  expect(checkWindowOwners(id, first.dir)).toBe(true);
  ui.dispose();
  first.dir.stop();
  return { ws, key };
}

function mount(store: ReturnType<typeof openDirectory>["dir"], initialHostBindings = Promise.resolve()) {
  const send = vi.fn<DesktopWindows["send"]>(async () => undefined);
  const windows: DesktopWindows = {
    identity: { id, kind: "workbench", pinned: false, compact: false },
    send,
    listen: () => () => {},
  };
  const platform: WorkbenchPlatform = webPlatform();
  platform.kind = "desktop";
  platform.desktop = { windows } as NonNullable<WorkbenchPlatform["desktop"]>;
  const root = document.body.appendChild(document.createElement("div"));
  const launch = root.appendChild(document.createElement("main"));
  act(() => {
    const unmount = mountWorkbench(root, {
      store,
      platform,
      storageKey,
      i18n: createI18n("en"),
      manageStore: false,
      initialHostBindings,
    });
    stops.push(() => act(unmount));
  });
  return { launch, send };
}

it("keeps the launch screen until the real directory resolves the draft owner, even with a matching scope hint", async () => {
  const { ws, key } = await saveDraft();
  const { dir, load, snapshots } = openDirectory();
  expect(cacheScopeKey(dir.scopeForResource!(ws)!)).toBe(JSON.parse(localStorage.getItem(ownersKey)!)[ws]);
  expect(dir.connectionForWorkspace!(ws)).toBe("unauthorized");
  expect(() => restoreWindow(openUi(), id, dir)).toThrow("Window authority unavailable");
  const { launch, send } = mount(dir);
  await act(async () => {});
  expect(launch.isConnected).toBe(true);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(document.querySelector(".app")).toBeNull();
  expect(send).not.toHaveBeenCalledWith({ type: "ready" });
  await act(load);
  await waitFor(() => expect(document.querySelector(".app")).toBeTruthy());
  expect(launch.isConnected).toBe(false);
  expect(snapshots).toHaveBeenCalledTimes(1);
  expect(openUi().getState().drafts[key]).toBe("draft-marker");
});

it("does not wait for unrelated Hosts when all owners are known", async () => {
  const { key } = await saveDraft();
  const next = openDirectory();
  await next.load();
  const { launch } = mount(next.dir, deferred().promise);
  expect(launch.isConnected).toBe(false);
  expect(document.querySelector(".app")).toBeTruthy();
  expect(openUi().getState().drafts[key]).toBe("draft-marker");
});

it("restores as soon as a missing directory entry arrives after the local Host is live", async () => {
  const { key } = await saveDraft();
  const { dir, load } = openDirectory();
  await load();
  const source = vi.spyOn(dir.directory, "sourceForWorkspace").mockReturnValue(undefined);
  const registry = deferred();
  const { launch } = mount(dir, registry.promise);
  expect(launch.isConnected).toBe(true);
  source.mockRestore();
  await act(async () => registry.resolve());
  expect(document.querySelector(".app")).toBeTruthy();
  expect(openUi().getState().drafts[key]).toBe("draft-marker");
});

it("shows a known denial immediately even if another owner is still missing", async () => {
  const { ws } = await saveDraft();
  const { dir, load } = openDirectory();
  await load();
  const owners = JSON.parse(localStorage.getItem(ownersKey)!);
  localStorage.setItem(ownersKey, JSON.stringify({ missing: "unresolved", ...owners }));
  const source = dir.directory.sourceForWorkspace(ws)!;
  vi.spyOn(dir.directory, "sourceForWorkspace").mockImplementation((id) =>
    id === ws ? { ...source, connection: "unauthorized" } : undefined,
  );
  mount(dir, deferred().promise);
  expect(screen.getByRole("alert").textContent).toContain(msg);
  expect(document.querySelector(".app")).toBeNull();
});

it("mounts an empty window while both directory reads are pending", async () => {
  const { dir, load } = openDirectory();
  const { launch } = mount(dir, deferred().promise);
  expect(launch.isConnected).toBe(false);
  expect(document.querySelector(".app")).toBeTruthy();
  await act(load);
});

it("locks a changed epoch when the initial directory reads settle and leaves the draft intact", async () => {
  const { key } = await saveDraft();
  const { dir, load } = openDirectory("changed");
  await load();
  const registry = deferred();
  const { launch, send } = mount(dir, registry.promise);
  expect(launch.isConnected).toBe(true);
  await act(async () => registry.resolve());
  expect(screen.getByRole("alert").textContent).toContain(msg);
  fireEvent.click(screen.getByRole("button", { name: "Check result" }));
  expect(document.querySelector(".app")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "New Window" }));
  expect(send).toHaveBeenCalledWith({ type: "new" });
  expect(openUi().getState().drafts[key]).toBe("draft-marker");
});

it("offers recovery after a bounded wait and still reopens automatically on a late match", async () => {
  const { key } = await saveDraft();
  const { dir, load } = openDirectory();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { launch } = mount(dir, deferred().promise);
  act(() => {
    vi.advanceTimersByTime(4_999);
  });
  expect(launch.isConnected).toBe(true);
  act(() => {
    vi.advanceTimersByTime(1);
  });
  expect(screen.getByRole("alert").textContent).toContain(msg);
  expect(document.querySelector(".app")).toBeNull();
  vi.useRealTimers();
  await act(load);
  await waitFor(() => expect(document.querySelector(".app")).toBeTruthy());
  expect(screen.queryByRole("alert")).toBeNull();
  expect(openUi().getState().drafts[key]).toBe("draft-marker");
});
