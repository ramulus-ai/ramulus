import { createHostStore } from "@ramulus/client";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import { webPlatform } from "../../platform.ts";
import type { ShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import { createUiStore, UiContext } from "../../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../../ui/overlays.tsx";
import { LibraryPage } from "../LibraryViews.tsx";
import { ComposioLoginWizard } from "./ConnectorsPanel.tsx";
import { MarketView } from "./MarketView.tsx";
import { PluginsSection } from "./PluginsSection.tsx";

it("keeps Market installs private to the current workspace and Agent and clears manual choices on scope changes", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const install = vi.spyOn(client, "librarySkillsInstall");
  const store = createHostStore(client, { treeCacheKey: null });
  const ui = createUiStore(null);
  const update = (scope: string, agent: string) =>
    ui.getState().set((s) => ({ filter: { ...s.filter, "library:scope": scope, "library:agentFilter": agent } }));
  const done = vi.fn();
  function Inner() {
    const api = { ui, host: store, overlays: useOverlays() } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        <MarketView nativeStatus={null} onAfterInstall={done} />
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }
  try {
    store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    update("w-main", "codex");
    render(
      <I18nProvider i18n={createI18n("en")}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <Inner />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );
    const summary = () => document.querySelector(".lib-mkt-targets .lib-pick-summary")?.textContent;
    expect(summary()).toMatch(/^1\//);
    expect(document.querySelector(".lib-mkt-targets [aria-label*='Companion']")).toBeNull();
    const button = (await screen.findAllByRole("button", { name: "Install" }))[0];
    if (!button) throw Error("No fixture skills");
    fireEvent.click(button);
    const review = await screen.findByRole("button", { name: "Install selected (1)" });
    expect(install).not.toHaveBeenCalled();
    fireEvent.click(review);
    await waitFor(() => expect(done).toHaveBeenCalledOnce());
    expect(install.mock.calls[0]?.[0].reviewVersions).toEqual(["fixture-review"]);
    expect(install.mock.calls[0]?.[0].targets).toEqual([{ executor: "codex", workspaceId: "w-main", mode: "enable" }]);
    const all = document.querySelector(".lib-mkt-targets .lib-pick-all");
    if (!all) throw Error("Missing selection control");
    fireEvent.click(all);
    expect(summary()).not.toMatch(/^1\//);
    act(() => update("global", ""));
    expect(summary()).toMatch(/^0\//);
    expect(document.querySelector(".lib-mkt-targets [aria-label*='Companion']")?.getAttribute("aria-pressed")).toBe(
      "false",
    );
    act(() => update("w-main", "codex"));
    const companionId = store.getState().companions[0]!.companionId;
    act(() =>
      ui.getState().set((s) => ({
        marketReturnCompanionId: companionId,
        filter: { ...s.filter, "library:sec": "market" },
      })),
    );
    expect(screen.getByRole("heading", { name: "Add Skill" })).toBeTruthy();
    expect(document.querySelector(".lib-mkt-targets")).toBeNull();
    expect(screen.getByText(/enabled for all Companions by default/)).toBeTruthy();
    fireEvent.click((await screen.findAllByRole("button", { name: "Add Skill" }))[0]!);
    fireEvent.click(await screen.findByRole("button", { name: "Install selected (1)" }));
    await waitFor(() => expect(done).toHaveBeenCalledTimes(2));
    expect(install.mock.calls[1]?.[0].targets).toBeUndefined();
    expect(ui.getState().filter).toMatchObject({ "library:scope": "w-main", "library:agentFilter": "codex" });
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
});

it("passes the selected plugin name when importing from a marketplace repository", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const install = vi.spyOn(client, "libraryPluginsInstall");
  const store = createHostStore(client, { treeCacheKey: null });
  const ui = createUiStore(null);
  ui.getState().set((s) => ({ filter: { ...s.filter, "library:marketKind": "plugins" } }));
  function Inner() {
    const api = { ui, host: store, overlays: useOverlays() } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        <MarketView nativeStatus={null} onAfterInstall={vi.fn()} />
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }
  try {
    store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    render(
      <I18nProvider i18n={createI18n("en")}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <Inner />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );

    await screen.findByRole("button", { name: /Agent SDK Dev/ });
    fireEvent.click(await screen.findByRole("button", { name: /Assign to all/ }));
    fireEvent.click((await screen.findAllByRole("button", { name: "Import plugin" }))[0]!);
    const review = await screen.findByRole("button", { name: "Install selected (1)" });
    expect(install).not.toHaveBeenCalled();
    fireEvent.click(review);

    await waitFor(() => expect(install).toHaveBeenCalledOnce());
    expect(install.mock.calls[0]?.[0]).toMatchObject({
      source: "anthropics/claude-plugins-official",
      names: ["agent-sdk-dev"],
      reviewVersions: ["a".repeat(64)],
    });
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
});

async function withPluginView(
  client: ReturnType<typeof createFixtureClient>,
  view: "Library" | "Market",
  check: (api: ShellApi) => Promise<void>,
) {
  const store = createHostStore(client, { treeCacheKey: null });
  const ui = createUiStore(null);
  ui.getState().set((s) => ({
    filter: { ...s.filter, "library:marketKind": "plugins", "library:agentFilter": "codex", "library:scope": "global" },
  }));
  const api = { ui, host: store, platform: webPlatform(), overlays: { toast: vi.fn() } } as unknown as ShellApi;
  try {
    store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    render(
      <I18nProvider i18n={createI18n("en")}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <ShellContext.Provider value={api}>
              <OverlayProvider>
                {view === "Market" ? (
                  <MarketView nativeStatus={null} onAfterInstall={vi.fn()} />
                ) : (
                  <PluginsSection
                    title="Plugins"
                    lead=""
                    nativeStatus={null}
                    onOpenNativeSync={vi.fn()}
                    onRefreshNative={vi.fn()}
                  />
                )}
                <OverlayLayer />
              </OverlayProvider>
            </ShellContext.Provider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );
    await check(api);
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
}

it("blocks blind legacy updates while preserving reviewed plugin updates", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const legacy = (await client.libraryPluginsInstall?.({ source: "/legacy" }))?.installed[0];
  if (!legacy) throw Error("Missing plugin fixture");
  vi.spyOn(client, "libraryPlugins").mockResolvedValue([
    legacy,
    { ...legacy, name: "modern", title: "Modern", generation: 1 },
  ]);
  const update = vi.spyOn(client, "libraryPluginUpdate");
  const version = "a".repeat(64);
  const review = vi.fn<NonNullable<typeof client.libraryPluginChange>>(async (input) => ({
    ...input,
    version,
    status: input.version ? "applied" : "preview",
    before: "1.0.0",
    after: "2.0.0",
    disabled: false,
    nativeSync: false,
    bundleEdited: false,
    changes: [],
  }));
  client.libraryPluginChange = review;
  await withPluginView(client, "Library", async () => {
    const [blocked, current] = await screen.findAllByRole<HTMLButtonElement>("button", { name: "Update" });
    if (!blocked || !current) throw Error("Missing plugin update controls");
    expect(blocked.disabled).toBe(true);
    fireEvent.click(blocked);
    expect(review).not.toHaveBeenCalled();
    fireEvent.click(current);
    const dialog = await screen.findByRole("dialog", { name: "Review update" });
    expect(review).toHaveBeenCalledExactlyOnceWith({ name: "modern", action: "update" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Update" }));
    await waitFor(() =>
      expect(review).toHaveBeenLastCalledWith({ name: "modern", action: "update", version, replaceLocal: false }),
    );
    expect(update).not.toHaveBeenCalled();
  });
});

it.each(["Library", "Market"] as const)("protects existing plugins on %s import", async (view) => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const probe = await client.libraryPluginsProbe?.("/source");
  const candidate = probe?.candidates[0];
  if (!probe || !candidate) throw Error("Missing probe fixture");
  vi.spyOn(client, "libraryPluginsProbe").mockResolvedValue({
    ...probe,
    candidates: [{ ...candidate, name: "older", title: "Already here", alreadyInstalled: true }, candidate],
  });
  const install = vi
    .spyOn(client, "libraryPluginsInstall")
    .mockResolvedValue({ installed: [], skipped: [candidate.name] });
  await withPluginView(client, view, async (api) => {
    fireEvent.click(screen.getByRole("button", { name: view === "Library" ? "Import plugin" : "From Git / Folder" }));
    const source = await screen.findByRole("textbox", { name: /local plugin folder/ });
    fireEvent.change(source, { target: { value: "/source" } });
    fireEvent.click(screen.getByRole("button", { name: "Probe source" }));
    const existing = await screen.findByRole<HTMLButtonElement>("checkbox", { name: /Already here/ });
    expect(existing.disabled).toBe(true);
    fireEvent.click(existing);
    fireEvent.click(screen.getByRole("button", { name: "Install selected (1)" }));
    await waitFor(() =>
      expect(api.overlays.toast).toHaveBeenCalledWith(`${candidate.name} is already installed`, { kind: "info" }),
    );
    expect(install).toHaveBeenCalledOnce();
    expect(install.mock.calls[0]?.[0]).toMatchObject({
      source: "/source",
      names: [candidate.name],
      replaceExisting: false,
    });
  });
});

it("connects a Library gateway to the selected workspace Agent without adding Companion bindings", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const connect = vi.spyOn(client, "libraryComposioConnectOAuth").mockRejectedValue(new Error("Offline fixture"));
  const store = createHostStore(client, { treeCacheKey: null });
  const ui = createUiStore(null);
  function Inner() {
    const api = { ui, host: store, overlays: useOverlays() } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        <ComposioLoginWizard
          scope={{ kind: "library", targetExecutors: ["codex", "claude"] }}
          close={vi.fn()}
          onConnected={vi.fn()}
        />
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }
  try {
    store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    ui.getState().set((s) => ({ filter: { ...s.filter, "library:scope": "w-main", "library:agentFilter": "codex" } }));
    render(
      <I18nProvider i18n={createI18n("en")}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <Inner />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );
    const start = document.querySelector(".conn-wiz-primary-row button");
    if (!start) throw Error("Missing connection action");
    fireEvent.click(start);
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(connect.mock.calls[0]?.[0]).toEqual({
      targets: [{ executor: "codex", workspaceId: "w-main", mode: "enable" }],
      companionTarget: "none",
    });
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
});

it("continues Discover searches in Market and reveals the installed row in the original scope", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const skills = vi.spyOn(client, "librarySkillsMarket");
  const mcp = vi.spyOn(client, "libraryMcpMarketPage");
  const install = vi.spyOn(client, "librarySkillsInstall");
  const store = createHostStore(client, { treeCacheKey: null });
  const ui = createUiStore(null);
  const section = (id: string) => act(() => ui.getState().set((s) => ({ filter: { ...s.filter, "library:sec": id } })));
  ui.getState().set((s) => ({
    filter: { ...s.filter, "library:scope": "w-main", "library:agentFilter": "codex" },
  }));
  function Inner() {
    const api = { ui, host: store, platform: webPlatform(), overlays: useOverlays() } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        <LibraryPage />
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }
  try {
    store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    render(
      <I18nProvider i18n={createI18n("en")}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <Inner />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );
    const discover = () => within(screen.getByRole("region", { name: "Discover" }));
    expect(skills).not.toHaveBeenCalled();
    fireEvent.click(discover().getByRole("button", { name: "Discover" }));
    const input = discover().getByRole("searchbox");
    await discover().findByText("find-skills");
    fireEvent.change(input, { target: { value: "  frontend  " } });
    await waitFor(() =>
      expect(skills).toHaveBeenCalledWith("frontend", expect.anything(), { tab: "popular", page: 0 }),
    );
    await waitFor(() => expect(discover().queryByText("find-skills")).toBeNull());
    await discover().findByText("frontend-design");
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(ui.getState().filter["library:sec"]).not.toBe("market");
    fireEvent.keyDown(input, { key: "Enter" });
    expect(ui.getState().filter).toMatchObject({
      "library:sec": "market",
      "library:marketKind": "skills",
      "library:scope": "w-main",
      "library:agentFilter": "codex",
    });
    expect(Object.values(ui.getState().filter)).not.toContain("frontend");
    expect((screen.getByRole("searchbox", { name: /skills.sh/ }) as HTMLInputElement).value).toBe("frontend");
    fireEvent.click(await screen.findByRole("button", { name: "Install" }));
    const review = await screen.findByRole("button", { name: "Install selected (1)" });
    expect(install).not.toHaveBeenCalled();
    fireEvent.click(review);
    const installed = await screen.findByRole("button", { name: "In Library" });
    expect(skills.mock.calls.filter(([q]) => q === "frontend")).toHaveLength(1);
    expect(install.mock.calls[0]?.[0].targets).toEqual([{ workspaceId: "w-main", executor: "codex", mode: "enable" }]);
    fireEvent.click(installed);
    const entry = store.getState().library.find((e) => e.resource.name === "frontend-design");
    expect(entry).toBeDefined();
    await waitFor(() =>
      expect(document.activeElement?.closest("[data-library-entry]")?.getAttribute("data-library-entry")).toBe(
        entry?.id,
      ),
    );
    expect(ui.getState().filter["library:revealEntry"]).toBeUndefined();

    const manage = await discover().findByRole("button", { name: /Manage in Library · frontend-design/ });
    expect(manage.textContent).toContain("In Library");
    const search = discover().getByRole("searchbox") as HTMLInputElement;
    expect(search.value).toBe("  frontend  ");
    fireEvent.click(discover().getByRole("button", { name: "Clear filter" }));
    expect(search.value).toBe("");
    expect(document.activeElement).toBe(search);
    fireEvent.change(search, { target: { value: "/local/private folder" } });
    expect(discover().getByRole("button", { name: "From Git / Folder" })).toBeTruthy();
    fireEvent.click(discover().getByRole("button", { name: "Open Market" }));
    expect((screen.getByRole("searchbox", { name: /skills.sh/ }) as HTMLInputElement).value).toBe(
      "/local/private folder",
    );
    expect(skills.mock.calls.some(([q]) => q?.includes("private"))).toBe(false);

    section("mcp");
    expect(mcp).not.toHaveBeenCalled();
    fireEvent.click(discover().getByRole("button", { name: "Open Market" }));
    expect(ui.getState().filter["library:marketKind"]).toBe("mcp");
    await waitFor(() => expect(mcp).toHaveBeenCalledWith("", expect.anything(), { view: "popular" }));
  } finally {
    cleanup();
    store.stop();
    client.dispose();
  }
}, 20000);

it("uses the pane to continue short and filtered pages, deduplicates and retries an offline first page", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const [item] = await client.librarySkillsMarket!();
  if (!item) throw Error("Missing fixture Skill");
  const first = { ...item, category: "dev" };
  const second = { ...item, name: "second", id: "second", category: "testing" };
  const pages = vi
    .fn()
    .mockResolvedValueOnce({ items: [first], nextPage: null, offline: true })
    .mockResolvedValueOnce({ items: [first], nextPage: 3 })
    .mockResolvedValueOnce({ items: [first, second, second], nextPage: 4 })
    .mockResolvedValueOnce({ items: [second], nextPage: 5 });
  client.librarySkillsMarketPage = pages;
  const store = createHostStore(client, { treeCacheKey: null });
  const ui = createUiStore(null);
  let trigger: (() => void) | undefined;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      callback: (entries: { isIntersecting: boolean }[]) => void;
      options: IntersectionObserverInit;
      constructor(callback: (entries: { isIntersecting: boolean }[]) => void, options: IntersectionObserverInit) {
        this.callback = callback;
        this.options = options;
      }
      observe(node: Element) {
        if (node.classList.contains("lib-mkt-load-more")) {
          expect(this.options.root).toBe(node.closest(".pane-body"));
          trigger = () => this.callback([{ isIntersecting: true }]);
        }
      }
      disconnect() {}
      unobserve() {}
    },
  );
  function Inner() {
    const api = { ui, host: store, platform: webPlatform(), overlays: useOverlays() } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        <div className="pane-body">
          <MarketView nativeStatus={null} onAfterInstall={vi.fn()} />
        </div>
      </ShellContext.Provider>
    );
  }
  try {
    store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    render(
      <I18nProvider i18n={createI18n("en")}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <Inner />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );
    await screen.findByText(/offline collection/);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByRole("button", { name: "Load more" });
    fireEvent.click(screen.getByRole("button", { name: "Testing" }));
    expect(screen.queryByText(first.name)).toBeNull();
    act(() => {
      trigger!();
      trigger!();
    });
    await screen.findByText("second");
    expect(screen.getAllByText("second")).toHaveLength(1);
    act(() => trigger!());
    await screen.findByText("All results loaded");
    expect(pages.mock.calls.map((call) => call[2].page)).toEqual([0, 0, 3, 4]);
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  } finally {
    cleanup();
    store.stop();
    client.dispose();
    vi.unstubAllGlobals();
  }
});

it("retries the same Skills page and ignores late pages after a new search", async () => {
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const [skill] = await client.librarySkillsMarket!();
  if (!skill) throw new Error("Expected a fixture skill");
  const page = (prefix: string) =>
    Array.from({ length: 25 }, (_, index) => ({ ...skill, id: `${prefix}-${index}`, name: `${prefix}-${index}` }));
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const pages: number[] = [];
  let signal: AbortSignal | undefined;
  vi.spyOn(client, "librarySkillsMarket").mockImplementation(async (query, current, options) => {
    if (query) return [{ ...skill, name: "fresh-result" }];
    const index = options?.page ?? 0;
    pages.push(index);
    if (index === 0) return page("first");
    if (pages.length === 2) throw new Error("Offline");
    if (index === 1) return page("second");
    signal = current;
    await pending;
    return page("late");
  });
  const store = createHostStore(client, { treeCacheKey: null });
  const ui = createUiStore(null);
  function Inner() {
    const api = { ui, host: store, platform: webPlatform(), overlays: useOverlays() } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        <MarketView nativeStatus={null} onAfterInstall={vi.fn()} />
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }
  try {
    store.start();
    await waitFor(() => expect(store.getState().connection).toBe("live"));
    render(
      <I18nProvider i18n={createI18n("en")}>
        <HostProvider store={store}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <Inner />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );
    const more = await screen.findByRole<HTMLButtonElement>("button", { name: "Load more" });
    fireEvent.click(more);
    await waitFor(() => expect(more.disabled).toBe(false));
    expect(more.textContent).toContain("Retry");
    expect(screen.getByText("first-0")).toBeTruthy();
    fireEvent.click(more);
    await screen.findByText("second-0");
    expect(screen.getByText("first-0")).toBeTruthy();
    expect(pages).toEqual([0, 1, 1]);
    fireEvent.click(more);
    await waitFor(() => expect(more.querySelector(".loading-dots")).toBeTruthy());
    expect(pages.at(-1)).toBe(2);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "fresh" } });
    expect(signal?.aborted).toBe(true);
    await screen.findByText("fresh-result");
    await act(async () => release());
    expect(screen.queryByText("late-0")).toBeNull();
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  } finally {
    release();
    cleanup();
    store.stop();
    client.dispose();
  }
});
