import type { HostState, HostStore } from "@ramulus/client";
import type { Agent, BrowserSession, Project, TerminalInfo, Workspace } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import * as icons from "../icons.tsx";
import { webPlatform } from "../platform.ts";
import { createShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { chooseWorkbenchView } from "../state/workbench-view.ts";
import * as avatars from "../ui/EntityAvatar.tsx";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { WorkbenchSidebarBody, WorkbenchSidebarTop } from "./Sidebar.tsx";
import { RECENT_SORT_HOVER_RELEASE_MS, RECENT_SORT_REFRESH_MS } from "./use-settled-recent.ts";

function makeAgent(overrides: Partial<Agent> & Pick<Agent, "id" | "title">): Agent {
  return {
    workspaceId: "w-1",
    executor: "codex",
    model: null,
    effort: null,
    permissionMode: "ask",
    state: "idle",
    parentId: null,
    forkOf: null,
    attention: null,
    unread: false,
    archived: false,
    pinned: false,
    nativeRef: null,
    createdAt: 100,
    updatedAt: 100,
    ...overrides,
  };
}

function makeBrowserSession(overrides: Partial<BrowserSession> & Pick<BrowserSession, "id" | "name">): BrowserSession {
  return {
    workspaceId: "w-1",
    agentId: "a-1",
    ownerKind: "agent",
    customTitle: null,
    lifecycle: "task",
    url: "http://127.0.0.1:4317/",
    title: overrides.name ?? "Browser",
    favicon: null,
    profileId: "default",
    viewport: "desktop",
    customViewport: null,
    rotated: false,
    zoom: 1,
    appearance: "system",
    state: "ready",
    backend: "headless_cdp",
    loading: false,
    canGoBack: false,
    canGoForward: false,
    audible: false,
    muted: false,
    consoleErrorCount: 0,
    networkErrorCount: 0,
    lastError: null,
    controller: { kind: "none", actorId: null, leaseId: null, expiresAt: null },
    handoff: null,
    createdAt: 100,
    updatedAt: 100,
    lastActivityAt: 100,
    ...overrides,
  };
}

function createReactiveHostStore(seed: {
  projects: Project[];
  workspaces: Workspace[];
  agents: Agent[];
  browserSessions?: BrowserSession[];
  terminals?: TerminalInfo[];
}) {
  let state = {
    connection: "live",
    connectionError: null,
    seq: 1,
    host: { id: "h-1", name: "Local", platform: "darwin", arch: "arm64", version: "0.0.1", dataEpoch: "e1" },
    hostSources: [{ key: "local", host: null, name: "Local", local: true, enabled: true, connection: "live" }],
    executors: [],
    projects: seed.projects,
    workspaces: seed.workspaces,
    agents: seed.agents,
    terminals: seed.terminals ?? [],
    browserSessions: seed.browserSessions ?? [],
    computerSessions: [],
    library: [],
    schedules: [],
    runs: [],
    assignments: [],
    reports: [],
    crossQuestions: [],
    worktreeOps: [],
    conversations: {},
  } as unknown as HostState;

  const listeners = new Set<() => void>();
  const store = {
    client: {},
    resources: {},
    getState: () => state,
    subscribe: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    subscribeTree: (fn: () => void) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    command: vi.fn(),
    loadConversation: vi.fn(),
    stop: vi.fn(),
  } as unknown as HostStore;

  const setAgents = (next: Agent[]) => {
    state = { ...state, agents: next };
    for (const fn of listeners) fn();
  };

  const setBrowserSessions = (next: BrowserSession[]) => {
    state = { ...state, browserSessions: next };
    for (const fn of listeners) fn();
  };

  return { store, setAgents, setBrowserSessions };
}

function renderSidebar(
  seedAgents: Agent[],
  seedBrowsers: BrowserSession[] = [],
  workspaces = (root: Workspace) => [root],
  terminals: TerminalInfo[] = [],
  onMount?: (list: HTMLDivElement | null) => void,
) {
  const project: Project = { id: "p-1", name: "Ramulus", personal: false, createdAt: 10 };
  const workspace: Workspace = {
    id: "w-1",
    projectId: "p-1",
    hostId: "h-1",
    name: "ramulus",
    path: "/Users/dev/ramulus",
    branch: "main",
    primary: true,
    worktree: false,
    role: null,
    unavailable: null,
    archived: false,
    createdAt: 10,
  };
  const { store, setAgents, setBrowserSessions } = createReactiveHostStore({
    projects: [project],
    workspaces: workspaces(workspace),
    agents: seedAgents,
    browserSessions: seedBrowsers,
    terminals,
  });
  const ui = createUiStore(null);
  chooseWorkbenchView(ui, "worktrees");
  const i18n = createI18n("zh-CN");
  const platform = webPlatform();
  const newAgent = vi.fn();
  const addWorkspace = vi.fn();

  function Harness() {
    const overlays = useOverlays();
    const api = createShellApi({
      ui,
      host: store,
      overlays,
      platform,
      dests: { workbench: { id: "workbench", tabs: { seed: () => [] } } } as never,
      t: (k, v) => translate(i18n, k, v),
      actions: () => ({
        createProject: vi.fn(),
        addWorkspace,
        newAgent,
        newTerminal: vi.fn(),
        newBrowser: vi.fn(),
      }),
    });
    return (
      <ShellContext.Provider value={api}>
        <div id="destination-sidebar">
          <WorkbenchSidebarTop />
          <div className="sbb" ref={onMount}>
            <WorkbenchSidebarBody />
          </div>
        </div>
      </ShellContext.Provider>
    );
  }

  const view = render(
    <I18nProvider i18n={i18n}>
      <UiContext.Provider value={ui}>
        <HostProvider store={store}>
          <OverlayProvider>
            <Harness />
            <OverlayLayer />
          </OverlayProvider>
        </HostProvider>
      </UiContext.Provider>
    </I18nProvider>,
  );

  const rootAgentIds = () =>
    [...view.container.querySelectorAll<HTMLElement>(".sb-agent-node > .row.agent")].map((el) =>
      el.dataset.node?.slice(2),
    );

  const liveSessionTabKeys = () =>
    [...view.container.querySelectorAll<HTMLElement>(".sb-sess-subgroup .row.sb-sess-row")].map((el) =>
      el.dataset.node?.replace(/^sessitem:/, ""),
    );

  return {
    ...view,
    ui,
    store,
    setAgents,
    setBrowserSessions,
    rootAgentIds,
    liveSessionTabKeys,
    newAgent,
    addWorkspace,
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("Workbench sidebar connectors", () => {
  it("prefetches once on real hover and on primary press, skipping scroll, swipes and row actions", () => {
    vi.useFakeTimers();
    const { container, store, unmount } = renderSidebar([makeAgent({ id: "a", title: "Review" })]);
    const row = container.querySelector<HTMLElement>(".row.agent")!;
    const list = container.querySelector<HTMLElement>(".sbb")!;
    const action = row.querySelector<HTMLElement>(".hov button")!;
    const move = (target = row, buttons = 0) => fireEvent.pointerMove(target, { pointerType: "mouse", buttons });
    const dwell = () =>
      act(() => {
        vi.advanceTimersByTime(100);
      });
    move();
    fireEvent.scroll(list);
    dwell();
    fireEvent.pointerOver(row, { pointerType: "mouse" });
    dwell();
    move(row, 1);
    dwell();
    move();
    fireEvent.pointerLeave(row);
    dwell();
    fireEvent.pointerDown(row, { pointerType: "touch", button: 0 });
    fireEvent.pointerCancel(row, { pointerType: "touch" });
    fireEvent.pointerDown(row, { pointerType: "mouse", button: 2 });
    move();
    move(action);
    fireEvent.pointerDown(action, { pointerType: "mouse", button: 0 });
    dwell();
    expect(store.loadConversation).not.toHaveBeenCalled();

    move();
    move();
    dwell();
    move();
    dwell();
    expect(store.loadConversation).toHaveBeenCalledTimes(1);
    expect(store.loadConversation).toHaveBeenCalledWith("a", { silent: true, prefetch: true, intent: "hover" });
    fireEvent.pointerLeave(row);
    move();
    fireEvent.pointerDown(row, { pointerType: "mouse", button: 0 });
    expect(store.loadConversation).toHaveBeenLastCalledWith("a", { silent: true, prefetch: true, intent: "commit" });
    dwell();
    move();
    unmount();
    dwell();
    expect(store.loadConversation).toHaveBeenCalledTimes(2);
  });

  it("keeps workspace rows stable on an unread update and refreshes the affected count and disclosure", () => {
    const agent = makeAgent({ id: "a", title: "Review" });
    const avatar = vi.spyOn(avatars, "WorkspaceAvatar");
    try {
      const { container, setAgents } = renderSidebar([agent], [], (root) => [
        root,
        { ...root, id: "w-2", name: "Two", path: "/other" },
      ]);
      const first = container.querySelector<HTMLElement>('[data-node="w:w-1"]')!;
      expect(first.querySelector(".ws-count")?.textContent).toBe("1");
      avatar.mockClear();
      act(() => setAgents([{ ...agent, unread: true }]));
      expect(avatar).not.toHaveBeenCalled();
      act(() => setAgents([agent, makeAgent({ id: "b", title: "Second" })]));
      expect(avatar.mock.calls.map(([props]) => props.workspace.id)).toEqual(["w-1"]);
      expect(first.querySelector(".ws-count")?.textContent).toBe("2");
      fireEvent.click(first.querySelector(".row-chev")!);
      expect(first.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(first.querySelector(".row-chev")!);
      expect(first.getAttribute("aria-expanded")).toBe("true");
    } finally {
      avatar.mockRestore();
    }
  });

  it("returns to the unfiltered project list position after a short search", () => {
    const { container, ui } = renderSidebar([makeAgent({ id: "a", title: "Review" })]);
    const list = container.querySelector<HTMLElement>(".sbb")!;
    list.scrollTop = 360;
    fireEvent.scroll(list);
    act(() => ui.getState().set(() => ({ filter: { workbench: "Review" } })));
    expect(list.scrollTop).toBe(0);
    fireEvent.scroll(list);
    act(() => ui.getState().set(() => ({ filter: { workbench: "" } })));
    expect(list.scrollTop).toBe(360);
  });

  it("starts each thread's rails at its own icon without continuing a trunk between roots", () => {
    const { container, ui } = renderSidebar([
      makeAgent({ id: "root", title: "First", updatedAt: 300 }),
      makeAgent({ id: "child", title: "Child", parentId: "root", updatedAt: 200 }),
      makeAgent({ id: "other", title: "Second", updatedAt: 100 }),
    ]);
    act(() => chooseWorkbenchView(ui, "threads"));
    fireEvent.click(container.querySelector('[data-node="a:root"] .row-chev')!);
    const child = container.querySelector('[data-node="a:child"]');
    expect(child?.querySelector('.elbow.end[data-g="2"]')).toBeTruthy();
    expect(child?.querySelector('.guide[data-g="1"]')).toBeNull();
  });

  it("continues the last visible column through deep agents and stops at the leaf", () => {
    const agents = Array.from({ length: 6 }, (_, i) =>
      makeAgent({ id: `child-${i}`, title: `Child ${i}`, parentId: i ? `child-${i - 1}` : null }),
    );
    const { container } = renderSidebar(agents);
    fireEvent.click(container.querySelector(".sb-proj-head [aria-label=更多操作]")!);
    fireEvent.click(screen.getByRole("menuitem", { name: "全部展开" }));
    const rows = [...container.querySelectorAll(".row.agent")];
    expect(rows).toHaveLength(6);
    expect(rows[3]?.querySelector('.guide.stem[data-g="6"]')).toBeTruthy();
    expect(rows[4]?.querySelectorAll('.guide.tail[data-g="6"]')).toHaveLength(1);
    expect(rows[4]?.querySelector(".guide.stem")).toBeNull();
    expect(rows[4]?.querySelector(".apath")).toBeNull();
    expect(rows[5]?.querySelector(".apath")?.textContent).toContain("Child 4");
    expect(rows[5]?.querySelector('.guide.up.end[data-g="6"]')).toBeTruthy();
    expect(rows[5]?.querySelector(".guide.tail")).toBeNull();
  });

  it("routes worktrees through visible parents and treats deeper rows as siblings at the indent limit", () => {
    const { container, ui } = renderSidebar([], [], (root) => {
      const git = {
        repoKey: "family",
        gitCommonDir: "/repo/.git",
        primaryPath: root.path,
        headCommit: "abc1234",
        detached: false,
      };
      return [
        { ...root, git },
        ...Array.from({ length: 4 }, (_, i) => ({
          ...root,
          git,
          id: `wt-${i}`,
          name: i % 2 ? `match-${i}` : `skip-${i}`,
          path: `/repo-${i}`,
          primary: false,
          worktree: true,
          originWorkspaceId: i ? `wt-${i - 1}` : root.id,
        })),
      ];
    });
    const rows = () => [...container.querySelectorAll<HTMLElement>(".row.ws")];
    expect(rows().map((row) => row.dataset.d)).toEqual(["1", "2", "3", "4", "4"]);
    expect(rows()[3]?.querySelector('.guide.tail[data-g="4"]')).toBeTruthy();
    expect(rows()[3]?.querySelector(".guide.stem")).toBeNull();
    expect(rows()[4]?.querySelector('.guide.up.end[data-g="4"]')).toBeTruthy();

    act(() => ui.getState().set((s) => ({ filter: { ...s.filter, workbench: "match-" } })));
    expect(rows().map((row) => row.dataset.d)).toEqual(["1", "2"]);
    expect(rows()[0]?.querySelector(".guide.up")).toBeNull();
    expect(rows()[0]?.querySelector('.guide.stem[data-g="2"]')).toBeTruthy();
    expect(rows()[1]?.querySelector('.guide.up.end[data-g="2"]')).toBeTruthy();
  });

  it("lights later worktree siblings through a nested branch and clears the path at the next family", () => {
    const { container } = renderSidebar(
      [
        makeAgent({ id: "a", title: "Review", workspaceId: "right" }),
        makeAgent({ id: "b", title: "Other", workspaceId: "other" }),
      ],
      [],
      (root) => {
        const git = {
          repoKey: "family",
          gitCommonDir: "/repo/.git",
          primaryPath: root.path,
          headCommit: "abc1234",
          detached: false,
        };
        const child = (id: string, parent: string) => ({
          ...root,
          id,
          name: id,
          git,
          primary: false,
          worktree: true,
          path: `/${id}`,
          originWorkspaceId: parent,
        });
        return [
          { ...root, git },
          child("left", root.id),
          child("nested", "left"),
          child("right", root.id),
          { ...root, id: "other", path: "/other" },
        ];
      },
    );
    const guide = (id: string) => container.querySelector(`[data-node="w:${id}"] .guide[data-g="2"][data-path]`);
    fireEvent.click(container.querySelector('[data-node="a:a"]')!);
    expect(guide("left")).toBeTruthy();
    expect(guide("nested")).toBeTruthy();
    expect(guide("right")).toBeTruthy();
    fireEvent.click(container.querySelector('[data-node="a:b"]')!);
    expect(guide("left")).toBeNull();
    expect(guide("nested")).toBeNull();
    expect(guide("right")).toBeNull();
    expect(container.querySelector('[data-node="w:nested"] .guide[data-g="2"]')).toBeTruthy();
  });

  it("keeps an unavailable workspace's notice connected to its remaining session", () => {
    const browser = makeBrowserSession({ id: "br-live", name: "Preview", ownerKind: "user", agentId: null });
    const { container } = renderSidebar([], [browser], (root) => [{ ...root, unavailable: "Offline" }]);
    expect(container.querySelector('.sb-inline-empty .guide.tail[data-g="2"]')).toBeTruthy();
    expect(container.querySelector('.sb-sess-group-row .guide.up.end[data-g="2"]')).toBeTruthy();
  });
});

describe("WorkbenchSidebarBody default sort & calm recent-activity refresh", () => {
  it("redraws only the changed row and keeps keyboard moves bound to the latest siblings", () => {
    const first = makeAgent({ id: "first", title: "First", createdAt: 3, pinned: true });
    const middle = makeAgent({ id: "middle", title: "Middle", createdAt: 2 });
    const last = makeAgent({ id: "last", title: "Last", createdAt: 1 });
    const mark = vi.spyOn(icons, "AgentMark");
    try {
      const { container, setAgents, rootAgentIds } = renderSidebar([first, middle, last]);
      const row = container.querySelector<HTMLElement>('[data-node="a:middle"]')!;
      mark.mockClear();
      const unread = { ...last, unread: true, state: "done" as const };
      act(() => setAgents([first, middle, unread]));
      expect(container.querySelector('[data-node="a:last"]')?.classList.contains("is-unread")).toBe(true);
      expect(mark.mock.calls.map(([props]) => props.agent)).toEqual([unread]);

      // Replacing the following sibling leaves the middle row in the same position.
      const replacement = makeAgent({ id: "replacement", title: "Replacement", createdAt: 1 });
      mark.mockClear();
      act(() => setAgents([first, middle, replacement]));
      expect(mark.mock.calls.map(([props]) => props.agent)).toEqual([replacement]);
      fireEvent.keyDown(row, { key: "ArrowDown", altKey: true });
      expect(rootAgentIds()).toEqual(["first", "replacement", "middle"]);
    } finally {
      mark.mockRestore();
    }
  });

  it("windows long branches without losing disclosures, titles, focus or the active ordering", () => {
    const agents = Array.from({ length: 64 }, (_, i) =>
      makeAgent({ id: String(i), title: `Task ${i}`, createdAt: 100 - i }),
    );
    agents.push(makeAgent({ id: "child", title: "Child", parentId: "62" }));
    const onMount = vi.fn((list: HTMLDivElement | null) => {
      if (!list) return;
      const rows = list.querySelectorAll(".row.agent");
      expect(rows.length).toBeLessThan(32);
      expect(list.querySelector("[data-tree-gap]")).toBeTruthy();
      expect(list.querySelector('[data-node="a:0"] .amark')).toBeTruthy();
      expect(list.querySelector('[data-node="a:62"] .row-chev')).toBeTruthy();
      const tail = list.querySelector<HTMLElement>('[data-node="a:63"]')!;
      expect(tail.querySelector(".amark")).toBeTruthy();
      expect(tail.getAttribute("aria-posinset")).toBe("64");
      expect(tail.getAttribute("aria-setsize")).toBe("64");
      expect(tail.getAttribute("aria-label")).toContain("Task 63");
      expect(tail.querySelector(".lbl .t")?.textContent).toBe("Task 63");
      tail.tabIndex = 0;
      tail.focus();
    });
    const { container, setAgents, rootAgentIds } = renderSidebar(agents, [], undefined, [], onMount);
    expect(onMount).toHaveBeenCalled();
    const tail = container.querySelector<HTMLElement>('[data-node="a:63"]')!;
    expect(tail.querySelector(".amark")).toBeTruthy();
    expect(tail.querySelector(".hov button")).toBeTruthy();
    expect(document.activeElement).toBe(tail);
    expect(tail.tabIndex).toBe(0);
    act(() => setAgents(agents.map((a) => (a.id === "63" ? { ...a, pinned: true } : a))));
    expect(rootAgentIds()[0]).toBe("63");
    expect(tail.getAttribute("aria-posinset")).toBe("1");
    expect(container.querySelector('[data-node="a:63"]')).toBe(tail);
    expect(document.activeElement).toBe(tail);
  });

  it("keeps unaffected sibling rows mounted and memoized when a late conversation is pinned", () => {
    const agents = Array.from({ length: 30 }, (_, i) =>
      makeAgent({ id: String(i), title: String(i), createdAt: 100 - i }),
    );
    const mark = vi.spyOn(icons, "AgentMark");
    try {
      const { setAgents, rootAgentIds } = renderSidebar(agents);
      mark.mockClear();
      act(() => setAgents(agents.map((a) => (a.id === "24" ? { ...a, pinned: true } : a))));
      expect(rootAgentIds()[0]).toBe("24");
      expect(mark.mock.calls.map(([props]) => props.agent)).toEqual([expect.objectContaining({ id: "24" })]);
    } finally {
      mark.mockRestore();
    }
  });

  it("opens a Threads draft on the project primary from another project, then follows the selected worktree", () => {
    const { container, ui, newAgent, addWorkspace } = renderSidebar([], [], (root) => [
      { ...root, id: "w-2", name: "Review", branch: "review", primary: false, worktree: true },
      { ...root, branch: "trunk" },
    ]);
    act(() => {
      chooseWorkbenchView(ui, "threads");
      ui.getState().set(() => ({ ws: "outside" }));
    });
    const plus = () => fireEvent.click(container.querySelector(".sb-project-create")!);
    plus();
    expect(newAgent).toHaveBeenCalledWith("w-1");
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(container.querySelector(".sb-inline-cta")!);
    expect(newAgent).toHaveBeenNthCalledWith(2, "w-1");

    act(() => ui.getState().set(() => ({ ws: "w-2" })));
    plus();
    expect(newAgent).toHaveBeenNthCalledWith(3, "w-2");
    expect(addWorkspace).not.toHaveBeenCalled();
  });

  it("uses the available project default even when a filter only shows an unavailable checkout", () => {
    const { container, ui, newAgent } = renderSidebar([], [], (root) => [
      { ...root, name: "offline", unavailable: "Missing folder" },
      { ...root, id: "archived", archived: true },
      { ...root, id: "w-2", name: "Review", primary: false, worktree: true },
    ]);
    act(() => {
      chooseWorkbenchView(ui, "threads");
      ui.getState().set(() => ({ filter: { workbench: "offline" } }));
    });
    fireEvent.click(container.querySelector(".sb-project-create")!);
    expect(newAgent).toHaveBeenCalledWith("w-2");
  });

  it("adds a workspace from the Worktrees project plus and uses Agent wording in empty directories", () => {
    const { container, newAgent, addWorkspace } = renderSidebar([]);
    fireEvent.click(container.querySelector(".sb-project-create")!);
    expect(newAgent).not.toHaveBeenCalled();
    expect(addWorkspace).toHaveBeenCalledWith("p-1");
    expect(screen.getByText("还没有 Agent")).toBeTruthy();
    fireEvent.click(screen.getByText("新建"));
    expect(newAgent).toHaveBeenCalledWith("w-1");
  });

  it("keeps distinct counts, creation targets, row styles and disclosures in each view", () => {
    const { container, ui, newAgent, addWorkspace } = renderSidebar(
      [
        makeAgent({ id: "root", title: "Review" }),
        makeAgent({ id: "child", title: "Subtask", parentId: "root" }),
        makeAgent({ id: "other", title: "Other" }),
        makeAgent({ id: "running", title: "Running agent", state: "running" }),
      ],
      [],
      (root) => [
        root,
        {
          ...root,
          id: "w-2",
          name: "Lab",
          path: "/lab",
          primary: false,
          worktree: true,
          branch: "lab",
          createdByAgentId: "root",
        },
      ],
    );
    const row = (node: string) => container.querySelector<HTMLElement>(`[data-node="${node}"]`)!;
    act(() => ui.getState().set(() => ({ ws: "w-1" })));
    expect(container.querySelector(".sb-create .act-t")?.textContent).toBe("新建 Agent");
    expect(row("p:p-1").querySelector(".ws-count")?.textContent).toBe("2");
    expect(row("a:running").classList.contains("sb-thread")).toBe(false);
    expect(row("a:running").querySelector(".sb-thread-time")).toBeNull();
    expect(row("a:root").getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(row("a:root").querySelector(".row-chev")!);
    fireEvent.click(row("p:p-1").querySelector('[aria-label="添加工作区"]')!);
    expect(addWorkspace).toHaveBeenCalledWith("p-1");
    fireEvent.click(row("w:w-2").querySelector('[aria-label="在「Lab」新建 Agent"]')!);
    expect(newAgent).toHaveBeenLastCalledWith("w-2");
    act(() => chooseWorkbenchView(ui, "threads"));
    expect(container.querySelector(".sb-create .act-t")?.textContent).toBe("开始新对话");
    expect(row("p:p-1").querySelector(".ws-count")?.textContent).toBe("3");
    expect(row("a:running").querySelector(".sb-thread-time")?.textContent).toBe("运行中");
    fireEvent.click(row("p:p-1").querySelector('[aria-label="开始新对话"]')!);
    expect(newAgent).toHaveBeenLastCalledWith("w-1");
    expect(row("a:root").getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(row("a:root").querySelector(".row-chev")!);
    act(() => chooseWorkbenchView(ui, "worktrees"));
    expect(row("a:root").getAttribute("aria-expanded")).toBe("false");
    act(() => chooseWorkbenchView(ui, "threads"));
    expect(row("a:root").getAttribute("aria-expanded")).toBe("true");
    act(() => ui.getState().set(() => ({ filter: { workbench: "Review" } })));
    expect(row("p:p-1").querySelector(".ws-count")?.textContent).toBe("1");
    act(() => chooseWorkbenchView(ui, "worktrees"));
    expect(row("p:p-1").querySelector(".ws-count")?.textContent).toBe("1");
  });

  it("keeps manual ranks and resets local to the chosen list, without crossing pinned boundaries", () => {
    const { container, ui, rootAgentIds } = renderSidebar(
      [
        makeAgent({ id: "pinned", title: "Pinned", pinned: true }),
        makeAgent({ id: "a", title: "A", updatedAt: 300 }),
        makeAgent({ id: "b", title: "B", updatedAt: 200 }),
        makeAgent({ id: "c", title: "C", workspaceId: "w-2", updatedAt: 100 }),
      ],
      [],
      (root) => [root, { ...root, id: "w-2", name: "Lab", path: "/lab", primary: false }],
    );
    const up = (id: string) =>
      fireEvent.keyDown(container.querySelector(`[data-node="a:${id}"]`)!, { key: "ArrowUp", altKey: true });
    act(() => chooseWorkbenchView(ui, "threads"));
    expect(rootAgentIds()).toEqual(["pinned", "a", "b", "c"]);
    up("a");
    expect(ui.getState().threadSort).toBe("recent");
    up("c");
    expect(ui.getState()).toMatchObject({ threadSort: "manual", wbSort: "created" });
    expect(rootAgentIds()).toEqual(["pinned", "a", "c", "b"]);
    act(() => chooseWorkbenchView(ui, "worktrees"));
    expect(rootAgentIds()).toEqual(["pinned", "a", "b", "c"]);
    up("b");
    expect(rootAgentIds()).toEqual(["pinned", "b", "a", "c"]);
    act(() => chooseWorkbenchView(ui, "threads"));
    expect(rootAgentIds()).toEqual(["pinned", "a", "c", "b"]);
    fireEvent.click(screen.getByRole("button", { name: "排序方式 · 手动排序" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "重置自定义顺序" }));
    expect(rootAgentIds()).toEqual(["pinned", "a", "b", "c"]);
    expect(ui.getState()).toMatchObject({ threadSort: "recent", wbSort: "manual" });
    act(() => chooseWorkbenchView(ui, "worktrees"));
    expect(rootAgentIds()).toEqual(["pinned", "b", "a", "c"]);
  });

  it("does not import a workspace's pinned order into Threads when reordering ordinary threads", () => {
    const { container, ui, rootAgentIds } = renderSidebar([
      makeAgent({ id: "older", title: "Older", pinned: true, createdAt: 10 }),
      makeAgent({ id: "newer", title: "Newer", pinned: true, createdAt: 20 }),
      makeAgent({ id: "a", title: "A" }),
      makeAgent({ id: "b", title: "B" }),
    ]);
    const up = (id: string) =>
      fireEvent.keyDown(container.querySelector(`[data-node="a:${id}"]`)!, { key: "ArrowUp", altKey: true });
    up("older");
    expect(rootAgentIds()).toEqual(["older", "newer", "a", "b"]);
    act(() => chooseWorkbenchView(ui, "threads"));
    up("b");
    expect(rootAgentIds()).toEqual(["newer", "older", "b", "a"]);
    act(() => chooseWorkbenchView(ui, "worktrees"));
    expect(rootAgentIds()).toEqual(["older", "newer", "a", "b"]);
  });

  it("defaults to creation time in Worktrees and offers all five sort choices", async () => {
    const { rootAgentIds } = renderSidebar([
      makeAgent({ id: "a-old-hot", title: "Old Hot", createdAt: 100, updatedAt: 9_000 }),
      makeAgent({ id: "a-mid", title: "Mid", createdAt: 200, updatedAt: 200 }),
      makeAgent({ id: "a-new-quiet", title: "New Quiet", createdAt: 300, updatedAt: 300 }),
    ]);

    const sortBtn = screen.getByRole("button", { name: "排序方式 · 创建时间" });
    expect(sortBtn).toBeTruthy();
    expect(rootAgentIds()).toEqual(["a-new-quiet", "a-mid", "a-old-hot"]);

    fireEvent.click(sortBtn);
    const radios = await screen.findAllByRole("menuitemradio");
    expect(radios.map((r) => r.textContent?.trim())).toEqual([
      "创建时间",
      "最近活跃",
      "待处理优先",
      "按名称",
      "手动排序",
    ]);
    expect(radios[0]?.getAttribute("aria-checked")).toBe("true");
  });

  it("holds recent-activity order steady across live updates, pauses while hovered, seeds new agents immediately, and flushes on demand or after throttle", async () => {
    vi.useFakeTimers();
    const initial = [
      makeAgent({ id: "a1", title: "Agent One", createdAt: 100, updatedAt: 5_000 }),
      makeAgent({ id: "a2", title: "Agent Two", createdAt: 200, updatedAt: 3_000 }),
      makeAgent({ id: "a3", title: "Agent Three", createdAt: 300, updatedAt: 1_000 }),
    ];
    const { container, setAgents, rootAgentIds } = renderSidebar(initial);

    fireEvent.click(screen.getByRole("button", { name: /排序方式/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "创建时间" }));
    expect(rootAgentIds()).toEqual(["a3", "a2", "a1"]);

    // Switch to "最近活跃" -> immediately sorts by latest updatedAt: a1, a2, a3
    const sortBtn = screen.getByRole("button", { name: /排序方式/ });
    fireEvent.click(sortBtn);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "最近活跃" }));
    expect(sortBtn.getAttribute("aria-label")).toBe("排序方式 · 最近活跃");
    expect(rootAgentIds()).toEqual(["a1", "a2", "a3"]);

    // Live activity bumps a3 ahead of a1 -> order stays calm during the throttle window
    act(() => {
      setAgents([
        makeAgent({ id: "a1", title: "Agent One", createdAt: 100, updatedAt: 5_000 }),
        makeAgent({ id: "a2", title: "Agent Two", createdAt: 200, updatedAt: 3_000 }),
        makeAgent({ id: "a3", title: "Agent Three", createdAt: 300, updatedAt: 8_000 }),
      ]);
    });
    expect(rootAgentIds()).toEqual(["a1", "a2", "a3"]);

    // Hovering over the sidebar pauses the automatic re-rank even past RECENT_SORT_REFRESH_MS
    const tree = container.querySelector(".sb-wb-tree") as HTMLElement;
    fireEvent.pointerEnter(tree);
    act(() => {
      vi.advanceTimersByTime(RECENT_SORT_REFRESH_MS + 5_000);
    });
    expect(rootAgentIds()).toEqual(["a1", "a2", "a3"]);

    // Brand-new agent created while in recent mode appears immediately at top
    act(() => {
      setAgents([
        makeAgent({ id: "a1", title: "Agent One", createdAt: 100, updatedAt: 5_000 }),
        makeAgent({ id: "a2", title: "Agent Two", createdAt: 200, updatedAt: 3_000 }),
        makeAgent({ id: "a3", title: "Agent Three", createdAt: 300, updatedAt: 8_000 }),
        makeAgent({ id: "a4", title: "Agent Four", createdAt: 400, updatedAt: 9_000 }),
      ]);
    });
    expect(rootAgentIds()).toEqual(["a4", "a1", "a2", "a3"]);

    // Leaving hover flushes the due reorder after RECENT_SORT_HOVER_RELEASE_MS
    fireEvent.pointerLeave(tree);
    act(() => {
      vi.advanceTimersByTime(RECENT_SORT_HOVER_RELEASE_MS - 1);
    });
    expect(rootAgentIds()).toEqual(["a4", "a1", "a2", "a3"]);
    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(rootAgentIds()).toEqual(["a4", "a3", "a1", "a2"]);

    // Re-selecting "最近活跃" flushes a subsequent update immediately on demand
    act(() => {
      setAgents([
        makeAgent({ id: "a1", title: "Agent One", createdAt: 100, updatedAt: 5_000 }),
        makeAgent({ id: "a2", title: "Agent Two", createdAt: 200, updatedAt: 12_000 }),
        makeAgent({ id: "a3", title: "Agent Three", createdAt: 300, updatedAt: 8_000 }),
        makeAgent({ id: "a4", title: "Agent Four", createdAt: 400, updatedAt: 9_000 }),
      ]);
    });
    expect(rootAgentIds()).toEqual(["a4", "a3", "a1", "a2"]);
    fireEvent.click(sortBtn);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "最近活跃" }));
    expect(rootAgentIds()).toEqual(["a2", "a4", "a3", "a1"]);
  });

  it("restores creation time when resetting manual order in Worktrees", async () => {
    const { ui, rootAgentIds } = renderSidebar([
      makeAgent({ id: "a1", title: "One", createdAt: 100, updatedAt: 5_000 }),
      makeAgent({ id: "a2", title: "Two", createdAt: 200, updatedAt: 1_000 }),
    ]);

    act(() => {
      ui.getState().set((s) => ({
        wbSort: "manual",
        prefs: { ...s.prefs, sidebarOrder: { ...s.prefs.sidebarOrder, agents: { "w:w-1": ["a1", "a2"] } } },
      }));
    });
    expect(rootAgentIds()).toEqual(["a1", "a2"]);

    const sortBtn = screen.getByRole("button", { name: "排序方式 · 手动排序" });
    fireEvent.click(sortBtn);
    fireEvent.click(await screen.findByRole("menuitem", { name: "重置自定义顺序" }));

    expect(ui.getState().wbSort).toBe("created");
    expect(rootAgentIds()).toEqual(["a2", "a1"]);
  });

  it.each([
    [0, "已退出 (0)"],
    [1, "已退出 (1)"],
    [null, "状态未知"],
  ] as const)("shows the actual install terminal exit %s instead of a live bootstrap", (exitCode, label) => {
    const { container } = renderSidebar([], [], undefined, [
      {
        id: "term-install",
        workspaceId: "w-1",
        title: "pnpm install",
        ownerKind: "system",
        purpose: "worktree-deps",
        running: false,
        exitCode,
      },
    ]);
    expect(container.querySelector(".sb-sess-group-row")?.textContent).toContain("独立会话");
    expect(container.querySelector(".sb-sess-row")?.textContent).toContain(label);
  });

  it("keeps Live sessions anchored with user sessions before agent sessions in ascending creation order across activity bursts", () => {
    const bUserOld = makeBrowserSession({
      id: "br-user-1",
      name: "Ramulus",
      ownerKind: "user",
      agentId: null,
      createdAt: 500,
      updatedAt: 500,
      lastActivityAt: 500,
      state: "ready",
    });
    const bOld = makeBrowserSession({
      id: "br-old",
      name: "accept-companion-ux",
      ownerKind: "agent",
      agentId: null,
      createdAt: 1_000,
      updatedAt: 1_000,
      lastActivityAt: 1_000,
      state: "ready",
    });
    const bMid = makeBrowserSession({
      id: "br-mid",
      name: "accept-agents-ui",
      ownerKind: "agent",
      agentId: null,
      createdAt: 2_000,
      updatedAt: 2_000,
      lastActivityAt: 2_000,
      state: "agent_acting",
    });
    const bNew = makeBrowserSession({
      id: "br-new",
      name: "lib-audit",
      ownerKind: "agent",
      agentId: null,
      createdAt: 3_000,
      updatedAt: 3_000,
      lastActivityAt: 3_000,
      state: "ready",
    });

    const { setBrowserSessions, liveSessionTabKeys } = renderSidebar(
      [makeAgent({ id: "a-1", title: "Agent One", createdAt: 100 })],
      [bNew, bMid, bOld, bUserOld],
    );

    expect(liveSessionTabKeys()).toEqual(["browser:br-user-1", "browser:br-old", "browser:br-mid", "browser:br-new"]);

    // Alternating bursts across concurrent sessions must never swap their sidebar positions
    act(() => {
      setBrowserSessions([
        { ...bUserOld, updatedAt: 550, lastActivityAt: 550 },
        { ...bOld, state: "agent_acting", updatedAt: 9_000, lastActivityAt: 9_000 },
        { ...bMid, state: "ready", updatedAt: 5_000, lastActivityAt: 5_000 },
        { ...bNew, state: "ready", updatedAt: 3_000, lastActivityAt: 3_000 },
      ]);
    });
    expect(liveSessionTabKeys()).toEqual(["browser:br-user-1", "browser:br-old", "browser:br-mid", "browser:br-new"]);

    act(() => {
      setBrowserSessions([
        { ...bUserOld, updatedAt: 550, lastActivityAt: 550 },
        { ...bOld, state: "ready", updatedAt: 9_000, lastActivityAt: 9_000 },
        { ...bMid, state: "agent_acting", updatedAt: 12_000, lastActivityAt: 12_000 },
        { ...bNew, state: "agent_acting", updatedAt: 11_000, lastActivityAt: 11_000 },
      ]);
    });
    expect(liveSessionTabKeys()).toEqual(["browser:br-user-1", "browser:br-old", "browser:br-mid", "browser:br-new"]);
  });

  it("distinguishes native briefs across pages without shortening user titles or accessible names", () => {
    const parent = makeAgent({ id: "parent", title: "Parent" });
    const intro = "请并行检查以下模块并分别报告。分工 ";
    const child = (id: string, title: string, createdAt: number, overrides: Partial<Agent> = {}) =>
      makeAgent({
        id,
        title,
        parentId: parent.id,
        createdAt,
        state: "done",
        nativeSubagent: { nativeId: id, ownerAgentId: parent.id },
        ...overrides,
      });
    const { container } = renderSidebar([
      parent,
      child("one", `${intro}#10。存储`, 1),
      child("renamed", `${intro}自定义`, 2, { titleSource: "user" }),
      child("dup1", "Identical assignment", 3),
      child("dup2", "Identical assignment", 4, { pinned: true }),
      child("single", "Short", 5),
      child("two", `${intro}#11。网络`, 6),
      child("delegated", `${intro}委派`, 7, { nativeSubagent: null }),
    ]);
    const row = (id: string) => container.querySelector(`[data-node="a:${id}"]`);
    const label = (id: string) => row(id)?.querySelector(".t")?.textContent;
    expect(label("one")).toBe("#10 存储");
    expect(row("one")?.getAttribute("aria-label")).toContain(intro);
    expect(label("renamed")).toBe(`${intro}自定义`);
    expect(label("dup1")).toBe("1 · Identical assignment");
    expect(label("dup2")).toBe("2 · Identical assignment");
    expect(label("single")).toBe("Short");
    expect(label("delegated")).toBe(`${intro}委派`);
    expect(row("two")).toBeNull();
    fireEvent.click(container.querySelector(".sb-subagent-pager")!);
    expect(label("one")).toBe("#10 存储");
    expect(label("two")).toBe("#11 网络");
  });

  it("pages native siblings in fives without hiding selected, actionable or delegated rows", () => {
    const parent = makeAgent({ id: "parent", title: "Parent" });
    const child = (id: string, createdAt: number, overrides: Partial<Agent> = {}) =>
      makeAgent({
        id,
        title: id,
        parentId: parent.id,
        nativeSubagent: { nativeId: id, ownerAgentId: parent.id },
        createdAt,
        state: "done",
        ...overrides,
      });
    const done = Array.from({ length: 11 }, (_, index) => child(`done-${index}`, index));
    const { container, setAgents } = renderSidebar([parent, ...done.slice(0, 5)]);
    const pager = () => container.querySelector<HTMLElement>(".sb-subagent-pager");
    const shown = () =>
      [...container.querySelectorAll<HTMLElement>(".row.agent.is-native-subagent")]
        .filter((row) => !row.closest("[inert]"))
        .map((row) => row.dataset.node);
    expect(shown()).toHaveLength(5);
    expect(pager()).toBeNull();
    act(() => setAgents([parent, ...done]));
    expect(shown()).toHaveLength(5);
    expect(pager()?.textContent).toBe("显示更多6");
    fireEvent.keyDown(pager()!, { key: "Enter" });
    expect(shown()).toHaveLength(10);
    expect(pager()?.textContent).toBe("显示更多1收起");
    fireEvent.click(pager()!.querySelector("button")!);
    expect(shown()).toHaveLength(5);
    fireEvent.click(pager()!);
    fireEvent.click(pager()!);
    expect(shown()).toEqual(done.map((agent) => `a:${agent.id}`));
    expect(pager()?.textContent).toBe("收起");
    fireEvent.click(container.querySelector('[data-node="a:done-9"]')!);
    fireEvent.click(pager()!);
    expect(shown()).toEqual(["a:done-0", "a:done-1", "a:done-2", "a:done-3", "a:done-4", "a:done-9"]);
    expect(container.querySelector('.row.agent[aria-current="true"]')?.getAttribute("data-node")).toBe("a:done-9");
    const priority = [
      child("running", 11, { state: "running" }),
      child("pending", 12, { state: "pending" }),
      child("question", 13, { attention: "question" }),
      child("failed", 14, { state: "failed" }),
      child("pinned", 15, { pinned: true }),
    ];
    act(() => setAgents([parent, ...done, ...priority, child("delegated", 16, { nativeSubagent: null })]));
    for (const agent of priority) expect(shown()).toContain(`a:${agent.id}`);
    expect(container.querySelector('[data-node="a:delegated"]')).toBeTruthy();
  });

  it("updates a collapsed session badge only when its summary changes", () => {
    const agent = makeAgent({ id: "a-1", title: "Review" });
    const browser = makeBrowserSession({ id: "b-1", name: "Preview" });
    const { container, setBrowserSessions } = renderSidebar([agent], [browser]);
    const row = container.querySelector(".row.agent")!;
    expect(row.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(row.querySelector(".row-chev")!);
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(row.querySelector(".sb-agent-sess-badge")?.textContent).toBe("1");
    const mark = vi.spyOn(icons, "AgentMark");
    try {
      act(() => setBrowserSessions([{ ...browser, title: "New page" }]));
      expect(mark).not.toHaveBeenCalled();
      act(() => setBrowserSessions([browser, { ...browser, id: "b-2" }]));
      expect(row.querySelector(".sb-agent-sess-badge")?.textContent).toBe("2");
    } finally {
      mark.mockRestore();
    }
  });

  it("keeps a manually closed branch closed when native work starts", () => {
    const parent = makeAgent({ id: "parent", title: "Parent" });
    const sub = makeAgent({
      id: "sub",
      title: "Sub",
      parentId: parent.id,
      nativeSubagent: { nativeId: "sub", ownerAgentId: parent.id },
      state: "done",
    });
    const { container, setAgents } = renderSidebar([parent, sub]);
    const row = container.querySelector('[data-node="a:parent"]')!;
    fireEvent.click(row.querySelector(".row-chev")!);
    act(() => setAgents([parent, sub, { ...sub, id: "new", state: "running" }]));
    expect(row.getAttribute("aria-expanded")).toBe("false");
  });

  it("orders subagents chronologically (dispatch order), keeps pinned Agents separated during drag, and appends new subagents in manual mode", () => {
    const parent = makeAgent({ id: "a-parent", title: "Parent", createdAt: 1_000 });
    const pinned = makeAgent({ id: "a-pin", title: "Pinned", pinned: true, createdAt: 500 });
    const other = makeAgent({ id: "a-other", title: "Other", createdAt: 800 });
    const sub1 = makeAgent({ id: "sub-1", title: "Core UX", parentId: "a-parent", createdAt: 1_100 });
    const sub2 = makeAgent({ id: "sub-2", title: "Capabilities", parentId: "a-parent", createdAt: 1_200 });
    const sub3 = makeAgent({ id: "sub-3", title: "Orchestration", parentId: "a-parent", createdAt: 1_300 });

    const { container, ui, setAgents } = renderSidebar([pinned, parent, other, sub3, sub1, sub2]);

    const rootIds = () =>
      [
        ...container.querySelectorAll<HTMLElement>(
          ".sb-ws-group > .sb-collapse > .sb-collapse-inner > .sb-flip > .sb-agent-node > .row.agent",
        ),
      ].map((el) => el.dataset.node?.slice(2));
    const subIds = () =>
      [...container.querySelectorAll<HTMLElement>('.row.agent[data-node^="a:sub-"]')].map((el) =>
        el.dataset.node?.slice(2),
      );

    // Roots: pinned first, then newest created first; Subagents: chronological dispatch order (ASC)
    expect(rootIds()).toEqual(["a-pin", "a-parent", "a-other"]);
    expect(subIds()).toEqual(["sub-1", "sub-2", "sub-3"]);

    // Keyboard Alt+ArrowUp on top unpinned agent ("a-parent") must NOT cross into the pinned bucket
    const parentRow = container.querySelector<HTMLElement>('.row.agent[data-node="a:a-parent"]') as HTMLElement;
    fireEvent.keyDown(parentRow, { key: "ArrowUp", altKey: true });
    expect(rootIds()).toEqual(["a-pin", "a-parent", "a-other"]);
    expect(ui.getState().wbSort).toBe("created");

    // Reordering unpinned siblings works cleanly while preserving pinned at slot 0
    const otherRow = container.querySelector<HTMLElement>('.row.agent[data-node="a:a-other"]') as HTMLElement;
    fireEvent.keyDown(otherRow, { key: "ArrowUp", altKey: true });
    expect(rootIds()).toEqual(["a-pin", "a-other", "a-parent"]);
    expect(ui.getState().wbSort).toBe("manual");

    // Brand-new unpinned root lands right below pinned (never above pinned); brand-new subagent appends at the end
    act(() => {
      setAgents([
        pinned,
        parent,
        other,
        makeAgent({ id: "a-brand-new", title: "Fresh", createdAt: 2_000 }),
        sub1,
        sub2,
        sub3,
        makeAgent({ id: "sub-4", title: "Final QA", parentId: "a-parent", createdAt: 1_400 }),
      ]);
    });
    expect(rootIds()).toEqual(["a-pin", "a-brand-new", "a-other", "a-parent"]);
    expect(subIds()).toEqual(["sub-1", "sub-2", "sub-3", "sub-4"]);
  });

  it("keeps same-millisecond created agents immutable across updatedAt changes and settles same-tier attention updates", () => {
    vi.useFakeTimers();
    const { container, setAgents, rootAgentIds } = renderSidebar([
      makeAgent({ id: "a-1", title: "Worker A", createdAt: 500, updatedAt: 1_000, state: "running" }),
      makeAgent({ id: "a-2", title: "Worker B", createdAt: 500, updatedAt: 2_000, state: "running" }),
    ]);

    fireEvent.click(screen.getByRole("button", { name: /排序方式/ }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "创建时间" }));
    // Created sort breaks same-ms ties by id (never volatile updatedAt)
    expect(rootAgentIds()).toEqual(["a-1", "a-2"]);
    act(() => {
      setAgents([
        makeAgent({ id: "a-1", title: "Worker A", createdAt: 500, updatedAt: 9_000, state: "running" }),
        makeAgent({ id: "a-2", title: "Worker B", createdAt: 500, updatedAt: 2_000, state: "running" }),
      ]);
    });
    expect(rootAgentIds()).toEqual(["a-1", "a-2"]);

    // Switch to "待处理优先" (attention): both running -> settled updatedAt puts a-1 (9_000) ahead of a-2 (2_000)
    const sortBtn = screen.getByRole("button", { name: /排序方式/ });
    fireEvent.click(sortBtn);
    fireEvent.click(screen.getByRole("menuitemradio", { name: "待处理优先" }));
    expect(rootAgentIds()).toEqual(["a-1", "a-2"]);

    // While hovered, a-2 overtaking a-1's updatedAt within the same attention tier does not jump under cursor
    const tree = container.querySelector(".sb-wb-tree") as HTMLElement;
    fireEvent.pointerEnter(tree);
    act(() => {
      setAgents([
        makeAgent({ id: "a-1", title: "Worker A", createdAt: 500, updatedAt: 9_000, state: "running" }),
        makeAgent({ id: "a-2", title: "Worker B", createdAt: 500, updatedAt: 15_000, state: "running" }),
      ]);
    });
    act(() => {
      vi.advanceTimersByTime(RECENT_SORT_REFRESH_MS + 5_000);
    });
    expect(rootAgentIds()).toEqual(["a-1", "a-2"]);

    // Leaving hover flushes cleanly after grace delay
    fireEvent.pointerLeave(tree);
    act(() => {
      vi.advanceTimersByTime(RECENT_SORT_HOVER_RELEASE_MS);
    });
    expect(rootAgentIds()).toEqual(["a-2", "a-1"]);
  });

  it("shows only level-1 Agents in status and text filters and suppresses the needs dot when only level-2/3 subagents need attention", () => {
    const { container, ui } = renderSidebar([
      makeAgent({ id: "l1-run", title: "Top Runner", state: "running", createdAt: 300 }),
      makeAgent({ id: "l1-done", title: "Top Done", state: "done", createdAt: 200 }),
      makeAgent({ id: "l1-idle", title: "Top Idle", state: "idle", createdAt: 100 }),
      makeAgent({
        id: "l2-needs",
        title: "Child Approval",
        parentId: "l1-run",
        state: "waiting",
        attention: "approval",
        createdAt: 310,
      }),
      makeAgent({
        id: "l2-run",
        title: "Child Runner",
        parentId: "l1-idle",
        state: "running",
        createdAt: 320,
      }),
      makeAgent({
        id: "l3-needs",
        title: "Grandchild Failure",
        parentId: "l2-run",
        state: "failed",
        attention: "failure",
        createdAt: 330,
      }),
      makeAgent({
        id: "l3-done",
        title: "Grandchild Done",
        parentId: "l2-needs",
        state: "done",
        createdAt: 340,
      }),
    ]);

    const visibleAgentIds = () =>
      [...container.querySelectorAll<HTMLElement>(".row.agent")].map((el) => el.dataset.node?.slice(2));

    fireEvent.click(container.querySelector(".sb-proj-head [aria-label=更多操作]")!);
    fireEvent.click(screen.getByRole("menuitem", { name: "全部展开" }));
    // Unfiltered view still renders the full level-1 -> level-2 -> level-3 tree.
    expect(visibleAgentIds()).toEqual(["l1-run", "l2-needs", "l3-done", "l1-done", "l1-idle", "l2-run", "l3-needs"]);

    // No level-1 Agent needs attention, so the "需要你" dot stays off despite level-2/3 attention.
    const needsBtn = screen.getByRole("button", { name: "需要你" });
    expect(needsBtn.querySelector(".sb-seg-dot")).toBeNull();

    // Status filter: "进行中" shows only level-1 running agent, hiding l2-run and all children.
    fireEvent.click(screen.getByRole("button", { name: "进行中" }));
    expect(visibleAgentIds()).toEqual(["l1-run"]);

    // Done includes idle and completed roots, while the completed grandchild stays hidden.
    fireEvent.click(screen.getByRole("button", { name: "已完成" }));
    expect(visibleAgentIds()).toEqual(["l1-done", "l1-idle"]);

    // Status filter: "需要你" shows empty state because only level-2/3 subagents need attention.
    fireEvent.click(needsBtn);
    expect(visibleAgentIds()).toEqual([]);

    // Text filter by workspace name shows only level-1 agents (no level-2/3 expansion or flattening).
    fireEvent.click(screen.getByRole("button", { name: "全部" }));
    act(() => ui.getState().set((s) => ({ filter: { ...s.filter, workbench: "ramulus" } })));
    expect(visibleAgentIds()).toEqual(["l1-run", "l1-done", "l1-idle"]);

    // Text filter matching only a level-2/3 title yields no rows.
    act(() => ui.getState().set((s) => ({ filter: { ...s.filter, workbench: "Grandchild" } })));
    expect(visibleAgentIds()).toEqual([]);

    // Clearing filter restores the full hierarchy cleanly.
    act(() => ui.getState().set((s) => ({ filter: { ...s.filter, workbench: "" } })));
    expect(visibleAgentIds()).toEqual(["l1-run", "l2-needs", "l3-done", "l1-done", "l1-idle", "l2-run", "l3-needs"]);
  });
});
