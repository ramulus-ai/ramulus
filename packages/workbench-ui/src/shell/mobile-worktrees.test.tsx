import { createHostStore, type TeamConnection } from "@ramulus/client";
import type { TeamHostEntry } from "@ramulus/core";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { webPlatform } from "../platform.ts";
import * as uiStore from "../state/ui-store.ts";
import { Workbench } from "../Workbench.tsx";
import { createTeamViewState, teamDirectoryFor } from "../workbench/teams/sessions.ts";
import * as mobileShell from "./lazy-mobile-shell.tsx";

const original = [window.innerWidth, window.innerHeight] as const;
function resize(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
  window.dispatchEvent(new Event("resize"));
}
beforeEach(() => resize(390, 844));
afterEach(() => {
  cleanup();
  resize(...original);
});

const el = (selector: string) => document.querySelector<HTMLElement>(selector);
const group = '.mob-tree-group[data-workspace="w-renderer"]';
const linked = '.mob-agent-card[data-mobile-agent-id="a-review"]';
const ids = () =>
  [...document.querySelectorAll<HTMLElement>(".mob-agent-card")].map((row) => row.dataset.mobileAgentId).sort();
async function choose(name: RegExp) {
  fireEvent.click(el(".mob-hub .wb-view-menu")!);
  const option = await screen.findByRole("menuitemradio", { name });
  expect(option.closest(".is-sheet")).toBeTruthy();
  fireEvent.click(option);
}

describe("phone Workbench presentation", () => {
  it("keeps a single launch mark while the pending Hub covers the Stage and releases it on resize", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    // The test setup preloads the mobile module. Suspend its Hub slot for this first visit.
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const hub = vi.spyOn(mobileShell, "LazyMobileHubOverlay").mockImplementation(() => {
      throw pending;
    });
    const mark = ".app > .surface-pending .surface-pending-mark";
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(document.querySelectorAll(mark)).toHaveLength(1));
      const stage = el(".stage");
      expect(stage).toBeTruthy();
      act(() => resize(820, 1180));
      await waitFor(() => expect(el(mark)).toBeNull());
      expect(el(".stage")).toBe(stage);
      act(() => resize(390, 844));
      await waitFor(() => expect(el(mark)).toBeTruthy());
      hub.mockRestore();
      await act(async () => finish());
      await waitFor(() => expect(el(linked)).toBeTruthy());
      expect(el(mark)).toBeNull();
    } finally {
      hub.mockRestore();
      store.stop();
      client.dispose();
    }
  });

  it("keeps read access and the selected thread across both Workbench views, phone and desktop", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    const ui = uiStore.createUiStore(null);
    const create = vi.spyOn(uiStore, "createUiStore").mockReturnValue(ui);
    const directory = teamDirectoryFor({ ui });
    directory.store.setState(
      [
        {
          id: "binding",
          scope: "account",
          team: "Design",
          host: { name: "Studio", hostId: "studio" } as TeamHostEntry,
          session: {
            ...createTeamViewState(),
            connection: { files: vi.fn(async () => ({ text: null, entries: [] })) } as unknown as TeamConnection,
            view: {
              protocol: "team.v1",
              memberId: "member",
              level: "read",
              authorityId: "auth",
              sharingRevision: 1,
              expiresAt: Date.now() + 60000,
              version: "1",
              members: [{ memberId: "member", name: "Alex" }],
              workspaces: [{ id: "shared", name: "Documents" }],
              threads: [
                {
                  workspaceId: "shared",
                  threadId: "one",
                  createdByMemberId: "member",
                  createdAt: 1,
                  turns: [
                    {
                      turnId: "t",
                      authorMemberId: "member",
                      startedByMemberId: "member",
                      text: "Review notes",
                      reply: "Ready",
                      at: 2,
                      status: "completed",
                      requests: [],
                    },
                  ],
                },
              ],
            },
          },
        },
      ],
      true,
    );
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      const row = '[data-tab-key="team:binding:shared:one"] .mob-agent-main';
      await waitFor(() => expect(el(`.mob-card-list ${row}`)?.textContent).toContain("Review notes"));
      expect(el(row)?.textContent).toContain("Design · Studio · Documents");
      expect(el(row)?.closest("[data-mobile-agent-id]")).toBeNull();
      const count = () => Number(el('.mob-chip[aria-selected="true"] .num')?.textContent);
      await waitFor(() => expect(el(linked)).toBeTruthy());
      const total = count();
      const previous = directory.store.getState();
      act(() => directory.store.setState([], true));
      await waitFor(() => expect(count()).toBe(total - 1));
      act(() => directory.store.setState(previous, true));
      await choose(/^工作树 按项目和工作树查找对话$/);
      const project = '.mob-tree-project[aria-label="Design · Studio"]';
      await waitFor(() => expect(el(`${project} ${row}`)).toBeTruthy());
      expect(el(`${project} [data-act="new-in-worktree"]`)).toBeNull();
      const heading = el(`${project} .mob-tree-label`)!;
      fireEvent.click(heading);
      expect(heading.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(heading);
      expect(heading.getAttribute("aria-expanded")).toBe("true");
      fireEvent.click(el(row)!);
      await waitFor(() => expect(el(".team-conv")?.textContent).toContain("Ready"));
      expect(el(".team-conv .composer")).toBeNull();
      expect(el('.app[data-mob-top-floating="true"] .mob-top[data-mode="detail"] .mob-conv-nav')).toBeTruthy();
      const title = await screen.findByRole("button", { name: /^切换标签，当前 Review notes/ });
      expect(title.textContent).toContain("只读 · Design · Studio · Documents");
      fireEvent.click(title);
      await waitFor(() => expect(el(".mob-tab-row.is-cur .mob-tab-title")?.textContent).toContain("Review notes"));
      expect(el(".mob-tab-row.is-cur .mob-tab-sub")?.textContent).toContain("只读 · Design · Studio · Documents");
      fireEvent.keyDown(document, { key: "Escape" });
      act(() => resize(1440, 900));
      const workspace = '.sb-wb-tree .row.ws[data-node="team:binding:shared:"]';
      const thread = '.sb-wb-tree .row.agent[data-node="team:binding:shared:one"]';
      await waitFor(() => expect(el(workspace)).toBeTruthy());
      expect(el(thread)?.getAttribute("aria-current")).toBe("true");
      expect(el(workspace)?.closest(".sb-proj-group")?.querySelector(".sb-project-create")).toBeNull();
      expect(el('[data-act="crumb-project"]')?.textContent).toContain("Design · Studio");
      expect(el('[data-act="crumb-ws"]')?.textContent).toContain("Documents");
      expect(el(".crumb .cur")?.textContent).toContain("Review notes");
      act(() => ui.getState().set((s) => ({ right: true, rtab: { ...s.rtab, workbench: "changes" } })));
      const tabs = '.rtab-track[data-inspector="workbench"]';
      await waitFor(() => expect(el(tabs)).toBeTruthy());
      const controls = document.querySelectorAll<HTMLButtonElement>(`${tabs} [data-act="rtab"]`);
      expect(controls).toHaveLength(4);
      expect(Array.from(controls).every((control) => !control.disabled)).toBe(true);
      expect(controls[1]?.getAttribute("aria-pressed")).toBe("true");
      expect(await screen.findByText("更新共享 Host 后可查看 Git 变更。")).toBeTruthy();
      fireEvent.click(controls[2]!);
      await waitFor(() => expect(el(".sess-panel")?.textContent).toContain("Studio"));
      fireEvent.click(controls[3]!);
      await waitFor(() => expect(el(".struct-scroll")?.textContent).toContain("Review notes"));
      fireEvent.click(controls[0]!);
      expect(ui.getState().rtab.workbench).toBe("files");
      const session = directory.store.getState()[0]!.session!;
      const changes = vi.fn().mockResolvedValue({
        branch: "launch",
        files: [{ path: "Guide.md", status: "M", area: "unstaged", additions: 1, deletions: 1, untracked: false }],
      });
      const diff = vi.fn();
      session.connection.workspaceChanges = changes;
      session.connection.workspaceDiff = diff;
      const turn = session.view.threads[0]!.turns[0]!;
      turn.children = [{ id: "check", parent: null, title: "Check spelling", status: "completed" }];
      turn.status = "running";
      session.view.capabilities = { tree: true, changes: true, gitDiff: false };
      session.view.runtime = { executor: "codex", model: "normal", models: [{ id: "normal" }] };
      act(() =>
        directory.store.setState((sources) => sources.map((source) => ({ ...source, session: { ...session } })), true),
      );
      fireEvent.click(controls[2]!);
      await waitFor(() => expect(el(".sess-panel .sess-item")?.textContent).toContain("Review notes"));
      expect(el(".sess-panel")?.textContent).toContain("codex");
      fireEvent.click(controls[3]!);
      await waitFor(() => expect(el(".struct-scroll")?.textContent).toContain("Check spelling"));
      const prompt = el('.team-conv [data-find-entry="user:t"]')!;
      const jump = vi.spyOn(prompt, "scrollIntoView");
      fireEvent.click(el(".struct-tree .struct-row:last-child")!);
      await waitFor(() => expect(jump).toHaveBeenCalledWith(expect.objectContaining({ block: "start" })));
      jump.mockRestore();
      fireEvent.click(controls[1]!);
      await waitFor(() => expect(el(".cfile")?.textContent).toContain("Guide.md"));
      expect(changes).toHaveBeenCalledExactlyOnceWith("shared", expect.anything());
      expect(el(".commit-box")).toBeNull();
      fireEvent.click(el(".cfile")!);
      await waitFor(() =>
        expect(session.connection.files).toHaveBeenCalledWith("shared", "Guide.md", expect.anything()),
      );
      expect(diff).not.toHaveBeenCalled();
      fireEvent.click(el(thread)!);
      await waitFor(() => expect(el(thread)?.getAttribute("aria-current")).toBe("true"));
      el(workspace)?.focus();
      fireEvent.keyDown(el(workspace)!, { key: "ArrowDown" });
      expect(document.activeElement).toBe(el(thread));
      fireEvent.keyDown(el(thread)!, { key: "Enter" });
      fireEvent.click(el(".sb-proj-head .wb-view-menu")!);
      fireEvent.click(await screen.findByRole("menuitemradio", { name: /^对话 从最近的对话接着聊$/ }));
      await waitFor(() => expect(el(thread)?.classList.contains("sb-thread")).toBe(true));
      expect(el(workspace)).toBeNull();
      expect(el(thread)?.getAttribute("aria-current")).toBe("true");
      expect(el(".sb-create .act-primary")?.hasAttribute("disabled")).toBe(true);
      fireEvent.contextMenu(el(thread)!, { button: 2, clientX: 180, clientY: 250 });
      const menu = await screen.findByRole("menu");
      expect(menu.textContent).toContain("在旁边的窗组打开");
      expect(menu.textContent).not.toMatch(/归档|新建对话|删除/);
      fireEvent.keyDown(document, { key: "Escape" });
      act(() => ui.getState().set((s) => ({ filter: { ...s.filter, workbench: "unrelated" } })));
      await waitFor(() => expect(el(thread)).toBeNull());
      act(() => ui.getState().set((s) => ({ filter: { ...s.filter, workbench: "alex" } })));
      await waitFor(() => expect(el(thread)?.textContent).toContain("Review notes"));
      expect(store.getState().agents.some((agent) => agent.id.startsWith("team:"))).toBe(false);
    } finally {
      cleanup();
      create.mockRestore();
      directory.dispose();
      store.stop();
      client.dispose();
    }
  });

  it("offers recovery when the mobile shell chunk fails after the first commit", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const top = vi.spyOn(mobileShell, "LazyMobileTopBar").mockImplementation(() => {
      throw new TypeError("Failed to fetch dynamically imported module: /assets/mobile.js");
    });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      const alert = await screen.findByRole("alert");
      expect(alert.querySelectorAll("button")).toHaveLength(2);
      top.mockRestore();
      fireEvent.click(screen.getByRole("button", { name: "重试" }));
      await waitFor(() => expect(el(linked)).toBeTruthy());
      expect(screen.queryByRole("alert")).toBeNull();
    } finally {
      top.mockRestore();
      log.mockRestore();
      store.stop();
      client.dispose();
    }
  });

  it("regroups the same conversations and retains folds, filters, swipe controls and the new-thread target", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(el(linked)).toBeTruthy());
      expect(el(".wb-view-menu")?.dataset.view).toBe("threads");
      fireEvent.click(el(".mob-sort-trigger")!);
      fireEvent.click(await screen.findByRole("menuitemradio", { name: "手动排序" }));
      const originalIds = ids();
      expect(originalIds).toContain("a-review");
      expect(el(".mob-ws-rail")).toBeTruthy();
      expect(el(`${linked} .mob-ws-cap > .ell`)?.textContent).toBe("Ramulus · rebuild-desktop-renderer");
      expect(el('[data-mobile-agent-id="a-wiki"] .mob-ws-cap')?.textContent).toContain("main");
      await choose(/^工作树 按项目和工作树查找对话$/);
      expect(el(".mob-sort-trigger")?.textContent).toBe("创建时间");
      expect(el(`${group} [data-act="new-in-worktree"]`)?.getAttribute("aria-label")).toContain("新建 Agent");
      expect(ids()).toEqual(originalIds);
      expect(el(".mob-ws-rail")).toBeNull();
      expect(el(`${group} ${linked} .mob-ws-cap`)).toBeNull();
      expect(el(`${group} ${linked}`)?.closest(".swipe-row")).toBeTruthy();
      const toggle = el(`${group} .mob-tree-label`)!;
      fireEvent.click(toggle);
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      await waitFor(() => expect(el(linked)).toBeNull());
      await choose(/^对话/);
      expect(ids()).toEqual(originalIds);
      await choose(/^工作树/);
      expect(el(`${group} .mob-tree-label`)?.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(el(".mob-chip:nth-child(2)")!);
      await waitFor(() => expect(el(`${group} ${linked}`)).toBeTruthy());
      expect(el(`${group} .mob-tree-label`)?.getAttribute("aria-expanded")).toBe("true");
      const filtered = ids();
      expect(filtered.length).toBeLessThan(originalIds.length);
      await choose(/^对话/);
      expect(el(".mob-sort-trigger")?.textContent).toBe("手动排序");
      expect(el(".mob-chip:nth-child(2)")?.getAttribute("aria-selected")).toBe("true");
      expect(ids()).toEqual(filtered);
      fireEvent.click(el(".mob-chip:first-child")!);
      await choose(/^工作树/);
      expect(el(`${group} .mob-tree-label`)?.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(el(`${group} [data-act="new-in-worktree"]`)!);
      await waitFor(() => expect(el(".app")?.dataset.mobileTab).toBe("create"));
      expect(el(".mob-top .mob-scope-pill")?.textContent).toContain("渲染器实验");
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("opens the child's actions once and keeps the worktree expanded on a hold", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(el(linked)).toBeTruthy());
      const child = el('.mob-subagent-row[data-mobile-agent-id="a-cite"]')!;
      fireEvent.pointerDown(child, { pointerType: "mouse", button: 2 });
      fireEvent.contextMenu(child, { button: 2 });
      const menu = await screen.findByRole("menu");
      expect(menu.textContent).toContain("a-cite");
      expect(menu.textContent).not.toContain("a-wiki");
      expect(child.dataset.contextMenuOpen).toBe("true");
      fireEvent.click(el(".pop-rsheet-host .rsheet-scrim")!);
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      await choose(/^工作树/);
      const label = el(`${group} .mob-tree-label`)!;
      const press = { pointerId: 7, pointerType: "touch", clientX: 80, clientY: 220 };
      vi.useFakeTimers();
      fireEvent.pointerDown(label, press);
      act(() => vi.advanceTimersByTime(150));
      expect(label.dataset.pressing).toBe("true");
      fireEvent.pointerMove(label, { ...press, clientY: 255 });
      act(() => vi.advanceTimersByTime(450));
      expect(label.dataset.pressing).toBeUndefined();
      expect(screen.queryByRole("menu")).toBeNull();
      fireEvent.pointerUp(label, press);
      fireEvent.pointerDown(label, press);
      act(() => vi.advanceTimersByTime(450));
      const sheet = el(".pop-rsheet-host")!;
      expect(sheet.textContent).toContain("w-renderer");
      fireEvent.contextMenu(label);
      fireEvent.pointerUp(label, press);
      fireEvent.click(label, { detail: 1 });
      expect(el(".pop-rsheet-host")).toBe(sheet);
      expect(label.getAttribute("aria-expanded")).toBe("true");
      expect(el(".app")?.dataset.mobileView).toBe("hub");
    } finally {
      vi.useRealTimers();
      store.stop();
      client.dispose();
    }
  });

  it("returns to the chosen worktree after opening a conversation running in the primary checkout", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client);
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(el(linked)).toBeTruthy());
      await choose(/^工作树/);
      fireEvent.click(el(".mob-scope-pill")!);
      const scope = await screen.findByRole("button", { name: /^渲染器实验/, pressed: false });
      fireEvent.click(scope);
      await waitFor(() => expect(el(".mob-ws-ctx")?.textContent).toContain("渲染器实验"));
      expect(el(".mob-worktrees")).toBeNull();
      const list = el(".mob-hub-scroll")!;
      list.scrollTop = 86;
      const before = ids();
      expect(before).toContain("a-review");
      fireEvent.click(el(`${linked} .mob-agent-main`)!);
      await waitFor(() => expect(el(".app")?.dataset.mobileView).toBe("detail"));
      fireEvent.click(el(".mob-back")!);
      await waitFor(() => expect(el(".mob-scope-pill")?.textContent).toContain("渲染器实验"));
      expect(ids()).toEqual(before);
      expect(el(".mob-hub-scroll")).toBe(list);
      expect(list.scrollTop).toBe(86);
      expect(el(".wb-view-menu")?.dataset.view).toBe("worktrees");
    } finally {
      store.stop();
      client.dispose();
    }
  });
});
