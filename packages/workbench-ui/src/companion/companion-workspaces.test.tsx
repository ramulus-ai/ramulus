// @vitest-environment happy-dom
// Unit & integration tests for Companion's right-sidebar Projects & Worktrees territory tab,
// in-panel Agents/Files/Changes drill-in, borrowed Companion Stage tabs,
// and CompanionComposer context ref bridging.
import { createHostStore } from "@ramulus/client";
import type { Agent, CompanionWorkerSession, CompanionWorkspaceGrant, Project, Workspace } from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { companionDestination } from "../destinations/companion.tsx";
import { createFixtureClient } from "../fixtures/index.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import { openRamulusUri } from "../model/ramulus-navigation.ts";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import { TAB_DRAG_TYPE } from "../shell/TreeRow.tsx";
import { createGroup } from "../state/layout.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { CompanionComposer } from "./CompanionComposer.tsx";
import { CompanionPanel } from "./CompanionPanel.tsx";
import { workerWorkspaceRef } from "./CompanionWorkerWorkspace.tsx";
import {
  addCompanionAttachedRef,
  clearCompanionAttachedRefs,
  deriveStageContextRef,
  useCompanionAttachedRefs,
} from "./companion-composer-refs.ts";
import { buildCompanionWorkspacesModel, resolveCompanionWorkspaceAccess } from "./companion-workspaces-model.ts";
import {
  companionIdOfTabKey,
  companionWorkspaceTarget,
  isBorrowedWorkbenchTabKey,
  isCompanionViewTabKey,
} from "./keys.ts";
import { useCompanionVoice } from "./use-companion.ts";

const disposers: (() => void)[] = [];

afterEach(() => {
  cleanup();
  localStorage.clear();
  clearCompanionAttachedRefs("companion-ramulus");
  while (disposers.length) disposers.pop()?.();
});

function makeProject(overrides: Partial<Project> & { id: string; name: string }): Project {
  return {
    personal: false,
    createdAt: 1000,
    ...overrides,
  };
}

function makeWorkspace(overrides: Partial<Workspace> & { id: string; projectId: string; name: string }): Workspace {
  return {
    hostId: "host-local",
    path: `/repo/${overrides.name}`,
    branch: "main",
    primary: true,
    worktree: false,
    role: null,
    archived: false,
    unavailable: null,
    createdAt: 1000,
    ...overrides,
  };
}

function makeAgent(overrides: Partial<Agent> & { id: string; workspaceId: string; title: string }): Agent {
  return {
    executor: "claude",
    model: "claude-sonnet",
    effort: null,
    state: "idle",
    attention: null,
    archived: false,
    pinned: false,
    unread: false,
    parentId: null,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  } as Agent;
}

describe("companion-workspaces-model", () => {
  it("resolves workspace grant > project grant > host default across all policies", () => {
    const ws = makeWorkspace({ id: "w-1", projectId: "p-1", name: "app" });
    const grants: CompanionWorkspaceGrant[] = [
      { scopeKind: "project", scopeId: "p-1", access: "read-only", grantedAt: 1, grantedBy: "op" },
      { scopeKind: "workspace", scopeId: "w-1", access: "workspace", grantedAt: 2, grantedBy: "op" },
    ];

    expect(resolveCompanionWorkspaceAccess(ws, grants, "deny_all")).toMatchObject({
      effective: "workspace",
      workspaceGrant: "workspace",
      projectGrant: "read-only",
      source: "workspace_grant",
    });

    expect(resolveCompanionWorkspaceAccess(ws, [grants[0]!], "deny_all")).toMatchObject({
      effective: "read-only",
      workspaceGrant: null,
      projectGrant: "read-only",
      source: "project_grant",
    });

    expect(resolveCompanionWorkspaceAccess(ws, [], "readonly_all")).toMatchObject({
      effective: "read-only",
      source: "default",
    });

    expect(resolveCompanionWorkspaceAccess(ws, [], "all_workspaces")).toMatchObject({
      effective: "workspace",
      source: "default",
    });

    expect(resolveCompanionWorkspaceAccess(ws, [], "deny_all")).toMatchObject({
      effective: "none",
      source: "default",
    });
  });

  it("groups workspaces by effective access, preserves worktree order, and excludes companion/archived/foreign workspaces", () => {
    const projects = [makeProject({ id: "p-main", name: "Ramulus" }), makeProject({ id: "p-side", name: "Sidecar" })];
    const workspaces = [
      makeWorkspace({
        id: "w-main",
        projectId: "p-main",
        name: "ramulus",
        branch: "main",
        primary: true,
        git: {
          gitCommonDir: "/repo/ramulus/.git",
          repoKey: "r1",
          primaryPath: "/repo/ramulus",
          headCommit: "abc",
          detached: false,
        },
      }),
      makeWorkspace({
        id: "w-wt",
        projectId: "p-main",
        name: "feat-companion",
        branch: "feat/companion",
        primary: false,
        worktree: true,
        originWorkspaceId: "w-main",
        git: {
          gitCommonDir: "/repo/ramulus/.git",
          repoKey: "r1",
          primaryPath: "/repo/ramulus",
          headCommit: "def",
          detached: false,
        },
      }),
      makeWorkspace({ id: "w-side", projectId: "p-side", name: "sidecar", branch: "main" }),
      makeWorkspace({ id: "w-companion", projectId: "p-main", name: "companion", role: "companion" }),
      makeWorkspace({ id: "w-arch", projectId: "p-main", name: "old", archived: true }),
      makeWorkspace({ id: "w-remote", hostId: "host-remote", projectId: "p-main", name: "remote-ws" }),
    ];
    const agents = [
      makeAgent({ id: "a-need", workspaceId: "w-main", title: "Fix auth", state: "waiting", attention: "approval" }),
      ...["w-companion", "w-arch", "w-remote"].map((workspaceId) =>
        makeAgent({ id: `a-${workspaceId}`, workspaceId, title: "Hidden", state: "waiting", attention: "approval" }),
      ),
      makeAgent({ id: "a-arch", workspaceId: "w-main", title: "Archived", archived: true, state: "waiting" }),
    ];
    const grants: CompanionWorkspaceGrant[] = [
      { scopeKind: "workspace", scopeId: "w-main", access: "workspace", grantedAt: 1, grantedBy: "op" },
      { scopeKind: "workspace", scopeId: "w-wt", access: "read-only", grantedAt: 1, grantedBy: "op" },
    ];

    const model = buildCompanionWorkspacesModel({
      companionHostId: "host-local",
      projects,
      workspaces,
      agents,
      grants,
      hostDefaults: { defaultWorkspacePolicy: "deny_all" },
    });

    expect(model.totalWorkspaces).toBe(3);
    expect(model.authorizedCount).toBe(2);
    expect(model.groups.map((g) => g.tier)).toEqual(["workspace", "read-only", "none"]);
    expect(model.groups[0]?.projects[0]?.workspaces[0]?.ws.id).toBe("w-main");
    expect(model.groups[1]?.projects[0]?.workspaces[0]?.ws.id).toBe("w-wt");
    expect(model.groups[2]?.projects[0]?.workspaces[0]?.ws.id).toBe("w-side");
    expect(model.groups.map((group) => group.workspaceCount)).toEqual([1, 1, 1]);
    expect([...model.agentIndex.byId.keys()]).toEqual(["a-need"]);
  });

  it("resolves a Worker by its Host-local reference within its exact Companion source", () => {
    const project = makeProject({ id: "p", name: "Project" });
    const home = makeWorkspace({ id: "one~work", projectId: project.id, name: "Main" });
    const worker = {
      workerId: "w",
      companionId: "one~pet",
      status: "running",
      workspaceRef: workerWorkspaceRef(home),
    } as CompanionWorkerSession;
    expect(worker.workspaceRef).toEqual({ workspaceId: "work", branch: "main" });
    const model = buildCompanionWorkspacesModel({
      companionHostId: "host-local",
      companionId: worker.companionId,
      projects: [project],
      agents: [],
      workspaces: [home, { ...home, id: "two~work" }, { ...home, id: "one~other" }],
      workers: [
        worker,
        { ...worker, companionId: "one~another" },
        { ...worker, status: "archived" },
        { ...worker, status: "stopped" },
        { ...worker, workspaceRef: null },
        { ...worker, workspaceRef: { workspaceId: "deleted", branch: "main", path: home.path } },
      ],
    });
    const entries = model.groups[0]!.projects[0]!.workspaces;
    expect(entries).toHaveLength(2);
    expect(entries.find((v) => v.ws.id === home.id)).toMatchObject({ agentCount: 0, workers: [worker] });
    expect(entries.find((v) => v.ws.id === "one~other")?.workers).toEqual([]);
  });

  it("projects Agent-created Worktrees into Companion counts and detail ownership", () => {
    const project = makeProject({ id: "p-main", name: "Ramulus" });
    const home = makeWorkspace({
      id: "w-main",
      projectId: project.id,
      name: "ramulus",
      primary: true,
      branch: "main",
      git: {
        gitCommonDir: "/repo/ramulus/.git",
        repoKey: "r1",
        primaryPath: "/repo/ramulus",
        headCommit: "abc",
        detached: false,
      },
    });
    const worktree = makeWorkspace({
      id: "w-wt",
      projectId: project.id,
      name: "fix-companion",
      primary: false,
      worktree: true,
      branch: "fix/companion",
      originWorkspaceId: home.id,
      createdByAgentId: "a-root",
      git: {
        gitCommonDir: "/repo/ramulus/.git",
        repoKey: "r1",
        primaryPath: "/repo/ramulus",
        headCommit: "def",
        detached: false,
      },
    });
    const root = makeAgent({
      id: "a-root",
      workspaceId: home.id,
      title: "Review Companion",
      state: "waiting",
      attention: "approval",
    });
    const child = makeAgent({
      id: "a-child",
      workspaceId: home.id,
      parentId: root.id,
      title: "Run checks",
      state: "running",
    });

    const model = buildCompanionWorkspacesModel({
      companionHostId: "host-local",
      projects: [project],
      workspaces: [home, worktree],
      agents: [root, child],
      hostDefaults: { defaultWorkspacePolicy: "readonly_all" },
    });
    const entries = model.groups.flatMap((group) => group.projects.flatMap((bucket) => bucket.workspaces));
    const entry = entries.find((item) => item.ws.id === worktree.id);

    expect(entry).toMatchObject({
      ws: worktree,
      agentCount: 1,
    });
    expect(model.agentIndex.roots.get(worktree.id)).toEqual([root]);
    expect(model.agentIndex.kids.get(root.id)).toEqual([child]);
    expect(entries.find((item) => item.ws.id === home.id)).toMatchObject({ agentCount: 0 });
    // The persisted Agent checkout remains the primary workspace. The
    // Companion display projection is what follows the Agent-created Worktree.
    expect(root.workspaceId).toBe(home.id);
  });

  it("classifies borrowed workbench keys vs Companion view keys cleanly", () => {
    expect(isBorrowedWorkbenchTabKey("agent:a-1")).toBe(true);
    expect(isBorrowedWorkbenchTabKey("diff:w-1:unstaged:src/a.ts")).toBe(true);
    expect(isBorrowedWorkbenchTabKey("file:w-1:src/a.ts")).toBe(true);
    expect(isBorrowedWorkbenchTabKey("file:companionfs_companion-ramulus:MEMORY.md")).toBe(false);
    expect(isBorrowedWorkbenchTabKey("companion-talk:companion-ramulus")).toBe(false);

    expect(isCompanionViewTabKey("companion-talk:companion-ramulus")).toBe(true);
    expect(isCompanionViewTabKey("companion-matters:companion-ramulus")).toBe(true);
    expect(isCompanionViewTabKey("agent:a-1")).toBe(false);
    expect(isCompanionViewTabKey("file:w-1:src/a.ts")).toBe(false);
  });

  it("derives stage context refs for borrowed file, diff, and agent tabs", async () => {
    const fixture = createFixtureClient({ latencyMs: 0, script: false });
    const host = createHostStore(fixture, { reconnectDelayMs: 50, treeCacheKey: null });
    host.start();
    disposers.push(() => {
      host.stop();
      fixture.dispose();
    });
    await waitFor(() => expect(host.getState().workspaces.length).toBeGreaterThan(0));
    const state = host.getState();
    const ws = state.workspaces.find((w) => !w.archived && w.role !== "companion");
    expect(ws).toBeTruthy();
    if (!ws) return;

    const fileCtx = deriveStageContextRef(`file:${ws.id}:src/app.ts`, state);
    expect(fileCtx?.ref).toEqual({ kind: "file", workspaceId: ws.id, path: "src/app.ts" });
    expect(fileCtx?.label).toBe("app.ts");

    const diffCtx = deriveStageContextRef(`diff:${ws.id}:unstaged:src/app.ts`, state);
    expect(diffCtx?.ref).toEqual({ kind: "diff", workspaceId: ws.id, path: "src/app.ts" });
    expect(diffCtx?.label).toBe("Diff · app.ts");

    expect(deriveStageContextRef("file:companionfs_companion-ramulus:MEMORY.md", state)).toBeNull();
  });
});

function mountCompanionWorkspaces(locale: "en" | "zh-CN" = "en", extra?: ReactNode) {
  const fixture = createFixtureClient({ latencyMs: 0, script: false });
  const host = createHostStore(fixture, { reconnectDelayMs: 50, treeCacheKey: null });
  host.start();
  const ui = createUiStore(null);
  ui.getState().set((s) => ({ dest: "companion", prefs: { ...s.prefs, locale } }));
  const i18n = createI18n(locale);
  const openTab = vi.fn();
  const setRtab = vi.fn();
  const setRight = vi.fn();
  const go = vi.fn();
  const setWs = vi.fn();
  const focusComposer = vi.fn(() => true);

  function AttachedRefsProbe() {
    const refs = useCompanionAttachedRefs("companion-ramulus");
    return <output data-testid="attached-refs">{refs.map((r) => r.key).join(",")}</output>;
  }

  function Inner() {
    const overlays = useOverlays();
    const api = {
      host,
      ui,
      overlays,
      t: (key: never, values?: never) => translate(i18n, key, values),
      platform: { kind: "web" },
      actions: {
        newAgent: vi.fn(),
        addWorkspace: vi.fn(),
        createProject: vi.fn(),
        newTerminal: vi.fn(),
        newBrowser: vi.fn(),
      },
      go,
      openTab,
      setRtab,
      setRight,
      setWs,
      focusComposer,
      openSettings: vi.fn(),
      activeKey: () => "companion-talk:companion-ramulus",
      group: () => createGroup(["companion-talk:companion-ramulus"]),
      dests: { workbench: {}, companion: companionDestination },
    } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        <CompanionPanel tab="workspaces" activeKey="companion-talk:companion-ramulus" seat="dock" visible />
        <AttachedRefsProbe />
        {extra}
        <OverlayLayer />
      </ShellContext.Provider>
    );
  }

  const utils = render(
    <I18nProvider i18n={i18n}>
      <HostProvider store={host}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Inner />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>,
  );

  disposers.push(() => {
    utils.unmount();
    host.stop();
    fixture.dispose();
  });

  return { ...utils, host, ui, openTab, setRtab, setRight, go, focusComposer };
}

describe("Companion inspector workspace navigation", () => {
  it("gives Projects its own tab while keeping Memory under Overview", () => {
    expect(companionDestination.right?.tabs.map((tab) => tab.id)).toEqual([
      "overview",
      "workspaces",
      "work",
      "files",
      "capabilities",
    ]);
  });

  it("renders Projects & Worktrees, drills into Agents/Files/Changes, opens Agents in Companion Stage, and attaches refs", async () => {
    const ctx = mountCompanionWorkspaces("en");
    const getProjectsRegion = () =>
      screen.getAllByRole("region", { name: "Projects" }).find((node) => node.classList.contains("companion-ws-group"));

    // Wait for fixture snapshot & Companion config hydration
    await screen.findAllByRole("region", { name: "Projects" });
    const projectsRegion = getProjectsRegion();
    expect(projectsRegion).toBeTruthy();
    if (!projectsRegion) return;
    expect(screen.queryByText("Read-only")).toBeNull();
    expect(screen.queryByText("Read & write")).toBeNull();
    expect(screen.queryByText("Not authorized")).toBeNull();

    // Find a workspace row inside the single Projects & Worktrees group and click to drill in
    const firstWsRowBtn = projectsRegion.querySelector<HTMLElement>(".companion-ws-row");
    expect(firstWsRowBtn).toBeTruthy();
    fireEvent.click(firstWsRowBtn!);

    // Drill-in should show exactly 3 subtabs: Agents, Files, Changes (no Terminals/Browsers)
    const subtabsGroup = await screen.findByRole("group", { name: "Projects" });
    const subtabButtons = within(subtabsGroup).getAllByRole("button");
    expect(subtabButtons.map((b) => b.textContent?.replace(/\d+$/u, "").trim())).toEqual([
      "Agents",
      "Files",
      "Changes",
    ]);

    // Click Mention in chat on the drilled-in workspace header -> attaches structured ref & opens Companion talk
    const mentionBtn = screen.getByRole("button", { name: "Mention in chat" });
    fireEvent.click(mentionBtn);
    await waitFor(() => {
      expect(screen.getByTestId("attached-refs").textContent).toContain("file:");
    });
    expect(ctx.openTab).toHaveBeenCalledWith("companion-talk:companion-ramulus", { dest: "companion" });

    // If an Agent exists in the drilled-in workspace, clicking it opens in Companion Stage (beside: true), not Workbench
    const agentMainBtn = document.querySelector<HTMLButtonElement>(
      ".companion-ws-agents-pane .companion-ws-agent-main",
    );
    if (agentMainBtn) {
      ctx.openTab.mockClear();
      fireEvent.click(agentMainBtn);
      expect(ctx.openTab).toHaveBeenCalledWith(
        expect.stringMatching(/^agent:/),
        expect.objectContaining({ dest: "companion", beside: true }),
      );
    }

    // Back button returns cleanly to Territory Overview
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(getProjectsRegion()).toBeTruthy());
    expect(ctx.setRtab).not.toHaveBeenCalledWith("overview");
    expect(screen.queryByRole("button", { name: "Back" })).toBeNull();
  });

  it("keeps expanded and collapsed branches free of duplicate Agent alerts", async () => {
    mountCompanionWorkspaces();
    const tree = await screen.findByRole("tree", { name: "Projects" });
    const project = tree.querySelector<HTMLElement>('[data-node="project:p-ramulus"]')!;
    const worktree = tree.querySelector<HTMLElement>('[data-node$="|w-renderer"]')!;
    expect(screen.queryByText("Needs attention")).toBeNull();
    expect(worktree.querySelector(".ws-count")).toBeTruthy();
    expect(worktree.getAttribute("aria-label")).toBe("渲染器实验");
    expect(tree.querySelector(".companion-ws-sig, .ws-count.is-att")).toBeNull();
    const title = project.getAttribute("aria-label");
    fireEvent.keyDown(project, { key: "ArrowLeft" });
    expect(project.getAttribute("aria-expanded")).toBe("false");
    expect(project.getAttribute("aria-label")).toBe(title);
    expect(project.querySelector(".companion-ws-sig")).toBeNull();
  });

  it("keeps parents, filters matching descendants, and restores the tree after inspecting a workspace", async () => {
    const ctx = mountCompanionWorkspaces();
    const tree = await screen.findByRole("tree", { name: "Projects" });
    const row = (key: string) => tree.querySelector<HTMLElement>(`[data-node="${key}"]`)!;
    const main = "companion-workspace:companion-ramulus|w-main";
    const child = "companion-workspace:companion-ramulus|w-renderer";
    expect(row(child).querySelector(".elbow")).toBeTruthy();
    fireEvent.keyDown(row(main), { key: "ArrowLeft" });
    expect(row(main).getAttribute("aria-expanded")).toBe("false");
    const filter = screen.getByRole("textbox");
    fireEvent.change(filter, { target: { value: "rebuild-desktop-renderer" } });
    expect(row("project:p-ramulus")).toBeTruthy();
    expect(row("project:p-personal")).toBeNull();
    expect(row(main)).toBeTruthy();
    fireEvent.click(row(child));
    await screen.findByRole("group", { name: "Projects" });
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.getByRole("textbox")).toBe(filter));
    fireEvent.change(filter, { target: { value: "" } });
    expect(row(main).getAttribute("aria-expanded")).toBe("false");
    expect(ctx.openTab).not.toHaveBeenCalled();
  });

  it("searches linked Workers, drags their matter, and reveals a task without retargeting the chat", async () => {
    const { ui, openTab } = mountCompanionWorkspaces();
    const tree = await screen.findByRole("tree", { name: "Projects" });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "E2E 日志分诊" } });
    await within(tree).findByRole("treeitem", { name: /E2E 日志分诊.*Running.*Read-only ref/ });
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "发布巡检与视觉验收" } });
    const row = await within(tree).findByRole("treeitem", { name: /E2E 日志分诊.*发布巡检与视觉验收/ });
    expect(tree.querySelector('[data-node$="|w-renderer"]')).toBeTruthy();
    expect(tree.querySelector('[data-node="project:p-personal"]')).toBeNull();
    const dataTransfer = new DataTransfer();
    fireEvent.dragStart(row, { dataTransfer });
    expect(dataTransfer.getData(TAB_DRAG_TYPE)).toBe("companion-matter:companion-ramulus|mat-release|wrk-e2e-triage");
    fireEvent.dragEnd(row);
    expect(ui.getState().companionWorkerTarget).toBeNull();
    expect(openTab).not.toHaveBeenCalled();
    fireEvent.click(row);
    expect(openTab).toHaveBeenCalledWith("companion-matters:companion-ramulus", { dest: "companion", beside: true });
    expect(ui.getState().matterPreview["companion-ramulus"]).toBe("mat-release");
    expect(ui.getState().companionTalkTargets["companion-ramulus"]).toBeUndefined();
    expect(ui.getState().companionWorkerTarget).toEqual({
      companionId: "companion-ramulus",
      matterId: "mat-release",
      workerId: "wrk-e2e-triage",
    });
  });

  it("keeps the full task action name and Worktree context behind the compact shortcut", async () => {
    mountCompanionWorkspaces();
    const tree = await screen.findByRole("tree", { name: "Projects" });
    fireEvent.click(tree.querySelector('[data-node$="|w-renderer"]')!);
    const task = await screen.findByRole("button", { name: "New background task" });
    expect(task.textContent).toBe("New task");
    fireEvent.click(task);
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByRole("button", { name: /渲染器实验.*rebuild-desktop-renderer/ })).toBeTruthy();
  });

  it("preselects a Worktree, lets the operator change it, then projects only the confirmed Worker", async () => {
    const { host } = mountCompanionWorkspaces();
    const tree = await screen.findByRole("tree", { name: "Projects" });
    const worktree = tree.querySelector<HTMLElement>('[data-node$="|w-renderer"]')!;
    const command = vi.spyOn(host, "command");
    fireEvent.click(within(worktree).getByRole("button", { name: "More actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "New background task" }));
    const dialog = await screen.findByRole("dialog");
    const fields = within(dialog);
    expect(fields.queryByRole("button", { name: "Save matter" })).toBeNull();
    fireEvent.click(fields.getByRole("button", { name: /渲染器实验.*rebuild-desktop-renderer/ }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /主检出/ }));
    fireEvent.change(fields.getByLabelText("Name"), { target: { value: "Check changes" } });
    fireEvent.click(fields.getByRole("button", { name: "Assign to Companion" }));
    await waitFor(() => expect(dialog.isConnected).toBe(false));
    expect(command.mock.calls[1]?.[1]).toMatchObject({
      companionId: "companion-ramulus",
      workspaceRef: { workspaceId: "w-main", branch: "main" },
    });
    await within(tree).findByRole("treeitem", { name: /Check changes.*Running/ });
    fireEvent.click(tree.querySelector('[data-node$="|w-main"]')!);
    await screen.findByRole("button", { name: /Check changes.*Running/ });
    expect(screen.queryByRole("button", { name: /E2E 日志分诊/ })).toBeNull();
  });

  it("opens a new Workbench Agent draft for the chosen Worktree beside the Companion", async () => {
    const { openTab } = mountCompanionWorkspaces();
    const tree = await screen.findByRole("tree", { name: "Projects" });
    const worktree = tree.querySelector<HTMLElement>('[data-node$="|w-renderer"]')!;
    fireEvent.click(within(worktree).getByRole("button", { name: "More actions" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "New Agent" }));
    expect(openTab).toHaveBeenCalledWith(expect.stringMatching(/^new:w-renderer:/), {
      dest: "companion",
      beside: true,
    });
  });

  it("exposes real tab keys on draggable projects, workspaces and Agents without opening anything on drag start", async () => {
    const { openTab } = mountCompanionWorkspaces();
    const tree = await screen.findByRole("tree", { name: "Projects" });
    const workspaceKey = "companion-workspace:companion-ramulus|w-main";
    expect(companionWorkspaceTarget(workspaceKey)).toEqual({ companionId: "companion-ramulus", workspaceId: "w-main" });
    expect(companionIdOfTabKey(workspaceKey)).toBe("companion-ramulus");
    for (const key of ["project:p-ramulus", workspaceKey, "agent:a-wiki"]) {
      const item = tree.querySelector<HTMLElement>(`[data-node="${key}"]`)!;
      expect(item.getAttribute("draggable")).toBe("true");
      const dataTransfer = new DataTransfer();
      fireEvent.dragStart(item, { dataTransfer });
      expect(dataTransfer.getData(TAB_DRAG_TYPE)).toBe(key);
      fireEvent.dragEnd(item);
    }
    expect(openTab).not.toHaveBeenCalled();
    fireEvent.click(tree.querySelector('[data-node="agent:a-wiki"]')!);
    expect(openTab).toHaveBeenCalledWith("agent:a-wiki", { dest: "companion", beside: true });
  });

  it("keeps openRamulusUri navigation inside Companion Stage when currently in dest === 'companion'", async () => {
    const fixture = createFixtureClient({ latencyMs: 0, script: false });
    const host = createHostStore(fixture, { reconnectDelayMs: 50, treeCacheKey: null });
    host.start();
    disposers.push(() => {
      host.stop();
      fixture.dispose();
    });
    await waitFor(() => expect(host.getState().agents.length).toBeGreaterThan(0));
    const state = host.getState();
    const agent = state.agents.find((a) => !a.archived);
    const ws = state.workspaces.find((w) => !w.archived && w.role !== "companion");
    expect(agent && ws).toBeTruthy();
    if (!agent || !ws) return;

    const openTab = vi.fn();
    const fakeApi = {
      host,
      openTab,
      go: vi.fn(),
      ui: { getState: () => ({ dest: "companion", selectedCompanionRef: null, set: vi.fn() }) },
      actions: { newAgent: vi.fn() },
      openSettings: vi.fn(),
      setRight: vi.fn(),
      setRtab: vi.fn(),
    } as unknown as ShellApi;

    expect(openRamulusUri(fakeApi, `ramulus://agent/${agent.id}`)).toBe(true);
    expect(openTab).toHaveBeenCalledWith(
      `agent:${agent.id}`,
      expect.objectContaining({ dest: "companion", beside: true }),
    );

    openTab.mockClear();
    expect(openRamulusUri(fakeApi, `ramulus://file/${ws.id}/src/index.ts`)).toBe(true);
    expect(openTab).toHaveBeenCalledWith(
      `file:${ws.id}:src/index.ts`,
      expect.objectContaining({ dest: "companion", beside: true }),
    );
  });

  it("shows the full workspace context without attachment controls or access tiers", async () => {
    mountCompanionWorkspaces("en");
    const projectsRegion = (await screen.findAllByRole("region", { name: "Projects" })).find((node) =>
      node.classList.contains("companion-ws-group"),
    );
    expect(projectsRegion).toBeTruthy();
    if (!projectsRegion) return;
    expect(projectsRegion.querySelector(".companion-ws-bind-btn")).toBeNull();
    expect(projectsRegion.querySelector(".companion-ws-access-pill")).toBeNull();
    expect(projectsRegion.querySelectorAll(".companion-ws-row")).not.toHaveLength(0);
  });

  it.each(["attach", "remove", "ignore"])("only sends side-pane references on explicit consent (%s)", async (mode) => {
    const onSend = vi.fn().mockResolvedValue(undefined);

    function ComposerHarness() {
      const voice = useCompanionVoice();
      const companion = {
        companionId: "companion-ramulus",
        name: "Ramulus",
        status: "active",
        hostId: "host-local",
      } as unknown as Parameters<typeof CompanionComposer>[0]["companion"];
      return (
        <CompanionComposer
          companion={companion}
          companions={[companion]}
          matters={[]}
          activeMatter={null}
          config={null}
          voice={voice}
          draft={{
            companionId: "companion-ramulus",
            text: "Please review this",
            matterId: null,
            mode: "queue",
            updatedAt: 1000,
          }}
          setDraft={vi.fn()}
          clearDraft={vi.fn()}
          onClearMatter={vi.fn()}
          stageContexts={[
            {
              key: "diff:w-1:src/app.ts",
              tabKey: "diff:w-1:unstaged:src/app.ts",
              label: "Diff · app.ts",
              icon: "branch",
              ref: { kind: "diff", workspaceId: "w-1", path: "src/app.ts" },
            },
          ]}
          onSend={onSend}
        />
      );
    }

    addCompanionAttachedRef("companion-ramulus", {
      ref: { kind: "agent", hostId: "host-local", agentId: "a-42", workspaceId: "w-1", title: "Fix auth" },
      label: "Fix auth",
      icon: "agent",
    });

    mountCompanionWorkspaces("en", <ComposerHarness />);

    const suggestion = await screen.findByText("Attach");
    if (mode !== "ignore") fireEvent.click(suggestion);
    if (mode === "remove") {
      const attached = screen.getByText("Diff · app.ts").closest(".companion-attached-ref-chip");
      const remove = attached?.querySelector("button");
      if (!remove) throw Error("Expected a removable explicit reference");
      fireEvent.click(remove);
      expect(await screen.findByText("Attach")).toBeTruthy();
    }
    expect(await screen.findByText("Diff · app.ts")).toBeTruthy();
    expect(await screen.findByText("Fix auth")).toBeTruthy();

    const sendBtn = screen.getByRole("button", { name: "Send" });
    fireEvent.click(sendBtn);

    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Please review this",
        refs: [
          { kind: "agent", hostId: "host-local", agentId: "a-42", workspaceId: "w-1", title: "Fix auth" },
          ...(mode === "attach" ? [{ kind: "diff", workspaceId: "w-1", path: "src/app.ts" }] : []),
        ],
      }),
    );

    // Attached refs are cleared after send
    await waitFor(() => {
      expect(screen.getByTestId("attached-refs").textContent).toBe("");
    });
  });
});
