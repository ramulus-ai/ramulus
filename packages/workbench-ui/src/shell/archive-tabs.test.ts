import { createHostStore, type HostDirectory, type HostSourceSummary } from "@ramulus/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient, FIXTURE_SHOWCASE_AGENT } from "../fixtures/index.ts";
import { createGroup, focusPane, openTab, splitWith } from "../state/layout.ts";
import { createUiStore, newId } from "../state/ui-store.ts";
import { draftKey, observeArchivedAgentTabs } from "./api.ts";
import { syncViewportNow } from "./context.ts";

const agentId = FIXTURE_SHOWCASE_AGENT;
const key = `agent:${agentId}`;

describe("Workbench tabs on Agent archive", () => {
  let client: ReturnType<typeof createFixtureClient>;
  let host: ReturnType<typeof createHostStore>;
  let ui: ReturnType<typeof createUiStore>;
  let unsubscribe: () => void;

  beforeEach(async () => {
    client = createFixtureClient({ script: false, latencyMs: 0 });
    host = createHostStore(client);
    ui = createUiStore(null);
    unsubscribe = observeArchivedAgentTabs(host, ui, (_state, workspace) => (workspace ? draftKey(workspace) : null));
    host.start();
    await vi.waitFor(() => expect(host.getState().connection).toBe("live"));
  });

  afterEach(() => {
    unsubscribe?.();
    host?.stop();
    client?.dispose();
  });

  it("closes all copies of archived conversations, including cascaded children, and collapses empty splits", async () => {
    const other = "agent:a-review";
    const split = splitWith(createGroup([key]), key, "right", "p1", newId, { keepSource: true });
    const workbench = focusPane(openTab(focusPane(split, "p1"), other), split.focus);
    const history = createGroup(["history:home"]);
    ui.setState({
      dest: "history",
      groups: { "workbench@w-main": workbench, "workbench@w-book": createGroup(["agent:a-zh"]), history },
    });

    const result = await host.command("agent.archiveBatch", { agentIds: [agentId, "unknown-agent"], archived: true });
    expect(result.status).toBe("accepted");
    expect(result.result?.blockedCount).toBe("1");
    await vi.waitFor(() => {
      const { groups, closed, dest } = ui.getState();
      expect(groups["workbench@w-main"]).toEqual(createGroup([other]));
      expect(groups["workbench@w-book"]?.root).toMatchObject({ tabs: [expect.stringMatching(/^new:w-book:/)] });
      expect(groups.history).toBe(history);
      expect(dest).toBe("history");
      expect(closed).toHaveLength(2);
      expect(closed).toContainEqual({ scope: "workbench@w-main", key });
      expect(closed).toContainEqual({ scope: "workbench@w-book", key: "agent:a-zh" });
    });
  });

  it("keeps tabs for rejected archives and when the setting is off", async () => {
    const open = createGroup([key]);
    ui.setState({ groups: { "workbench@w-main": open } });
    vi.spyOn(client, "command").mockResolvedValueOnce({
      commandId: "archive-rejected",
      status: "rejected",
      result: null,
      error: { code: "busy", message: "Archive blocked" },
      at: Date.now(),
    });

    const rejected = host.command("agent.archive", { agentId, archived: true }, "archive-rejected");
    expect(host.getState().agents.find((agent) => agent.id === agentId)?.archived).toBe(true);
    expect(ui.getState().groups["workbench@w-main"]).toBe(open);
    expect((await rejected).status).toBe("rejected");
    expect(host.getState().agents.find((agent) => agent.id === agentId)?.archived).toBe(false);
    expect(ui.getState().groups["workbench@w-main"]).toBe(open);

    ui.getState().set((s) => ({ prefs: { ...s.prefs, closeTabsOnArchive: false } }));
    expect((await host.command("agent.archive", { agentId, archived: true })).status).toBe("accepted");
    await vi.waitFor(() =>
      expect(host.getState().agents.find((agent) => agent.id === agentId)?.archivedAt).toBeTypeOf("number"),
    );
    expect(ui.getState().groups["workbench@w-main"]).toBe(open);

    ui.getState().set((s) => ({ prefs: { ...s.prefs, closeTabsOnArchive: true } }));
    expect((await host.command("agent.rename", { agentId, title: "Archived conversation" })).status).toBe("accepted");
    await vi.waitFor(() =>
      expect(host.getState().agents.find((agent) => agent.id === agentId)?.title).toBe("Archived conversation"),
    );
    expect(ui.getState().groups["workbench@w-main"]).toBe(open);
  });

  it("closes agent, file, diff, and wtdiff tabs belonging to a newly archived Workspace", async () => {
    const group = createGroup([
      "agent:a-ch3",
      "file:w-book:ch1.md",
      "diff:w-book:unstaged:ch1.md",
      "wtdiff:w-main|w-book",
      "agent:a-review",
    ]);
    ui.setState({ groups: { "workbench@w-main": group } });

    const res = await host.command("workspace.archive", { workspaceId: "w-book", archived: true });
    expect(res.status).toBe("accepted");
    await vi.waitFor(() => {
      const next = ui.getState().groups["workbench@w-main"];
      expect(next?.root).toMatchObject({ tabs: ["agent:a-review"] });
    });
  });

  it("on mobile returns smoothly to Hub without spawning a phantom new: tab when archiving the sole Detail agent", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    try {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });
      syncViewportNow();

      ui.setState({
        dest: "workbench",
        ws: "w-main",
        mobileTab: "workbench",
        mobileView: "detail",
        rightSheet: true,
        groups: { "workbench@w-main": createGroup([key]) },
      });

      const res = await host.command("agent.archive", { agentId, archived: true });
      expect(res.status).toBe("accepted");
      await vi.waitFor(() => {
        const st = ui.getState();
        // No phantom `new:` tab created on mobile!
        expect(st.groups["workbench@w-main"]?.root).toMatchObject({ tabs: [] });
        // Atomically returns to Mobile Hub with rightSheet closed.
        expect(st.mobileView).toBe("hub");
        expect(st.mobileTab).toBe("workbench");
        expect(st.rightSheet).toBe(false);
      });
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: prevW });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: prevH });
      syncViewportNow();
    }
  });

  it("on mobile stays in Detail on the remaining tab when archiving one of multiple open tabs", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    try {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: 844 });
      syncViewportNow();

      const other = "agent:a-review";
      ui.setState({
        dest: "workbench",
        ws: "w-main",
        mobileTab: "workbench",
        mobileView: "detail",
        groups: { "workbench@w-main": createGroup([key, other]) },
      });

      const res = await host.command("agent.archive", { agentId, archived: true });
      expect(res.status).toBe("accepted");
      await vi.waitFor(() => {
        const st = ui.getState();
        expect(st.groups["workbench@w-main"]?.root).toMatchObject({ tabs: [other], act: 0 });
        expect(st.mobileView).toBe("detail");
      });
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: prevW });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: prevH });
      syncViewportNow();
    }
  });

  it.each(["return", "deleted", "unpaired", "unreadable", "unauthorized", "archived"] as const)(
    "reconciles a draft only after its own readable Host refreshes (%s)",
    (outcome) => {
      unsubscribe();
      const initial = host.getState();
      const ws = initial.workspaces.find((w) => w.id === "w-book")!;
      const draft = "new:w-book:reconnect";
      const scope = "workbench@w-book";
      const group = createGroup([draft]);
      ui.setState({
        ws: ws.id,
        prefs: { ...ui.getState().prefs, closeTabsOnArchive: true },
        groups: { [scope]: group },
        drafts: { [draft]: "unsent" },
        newDraftStash: { [ws.id]: { text: "another draft", materials: [], savedAt: Date.now() } },
      });
      let source: HostSourceSummary | undefined = {
        key: "paired",
        reference: "original",
        name: "First",
        host: null,
        local: false,
        enabled: true,
        path: null,
        observations: [],
        observedAt: null,
        capabilities: ["read"],
        authorization: null,
        paths: [],
        mode: "auto",
        connection: "connecting",
        error: null,
      };
      let view = initial;
      let publish = () => {};
      const directory = { sourceForWorkspace: (id: string) => (id === ws.id ? source : undefined) } as HostDirectory;
      unsubscribe = observeArchivedAgentTabs(
        {
          ...host,
          directory,
          getState: () => view,
          subscribeTree: (listener) => {
            publish = listener;
            return () => {};
          },
        },
        ui,
        () => null,
      );
      view = { ...initial, workspaces: initial.workspaces.filter((w) => w.id !== ws.id) };
      publish();
      source = { ...source, connection: "reconnecting" };
      publish();
      expect(ui.getState().ws).toBe(ws.id);
      expect(ui.getState().groups[scope]).toBe(group);
      expect(ui.getState().drafts[draft]).toBe("unsent");
      expect(ui.getState().newDraftStash[ws.id]?.text).toBe("another draft");

      if (outcome === "unpaired") source = undefined;
      else if (outcome === "unreadable") source = { ...source, capabilities: [] };
      else source = { ...source, connection: outcome === "unauthorized" ? "unauthorized" : "live" };
      if (outcome === "return") view = initial;
      if (outcome === "archived") {
        view = {
          ...initial,
          workspaces: initial.workspaces.map((w) => (w.id === ws.id ? { ...w, archived: true } : w)),
        };
      }
      // A terminal connection update can reuse the same empty workspace array.
      publish();
      if (outcome === "return") {
        expect(ui.getState().groups[scope]).toBe(group);
        expect(ui.getState().drafts[draft]).toBe("unsent");
        expect(ui.getState().newDraftStash[ws.id]?.text).toBe("another draft");
      } else if (outcome === "archived") {
        expect(ui.getState().groups[scope]).not.toBe(group);
        expect(ui.getState().closed).toContainEqual({ scope, key: draft });
      } else {
        expect(ui.getState().groups[scope]).toBeUndefined();
        expect(ui.getState().ws).not.toBe(ws.id);
        expect(ui.getState().drafts[draft]).toBeUndefined();
        expect(ui.getState().newDraftStash[ws.id]).toBeUndefined();
      }
    },
  );

  it("closes project, workspace, context, and agent tabs and prunes dead groups, reopen stack, and drafts on permanent deletion", async () => {
    const bookProjectId = host.getState().workspaces.find((w) => w.id === "w-book")?.projectId ?? "";
    expect(bookProjectId).toBeTruthy();
    ui.getState().set((s) => ({
      ws: "w-book",
      prefs: { ...s.prefs, closeTabsOnArchive: false },
      open: {
        ...s.open,
        [`workbench:p:${bookProjectId}`]: true,
        "workbench:w:w-book": true,
        "workbench:w:w-main": true,
      },
      newDraftStash: {
        ...s.newDraftStash,
        "w-book": { text: "unsent draft", materials: [], savedAt: Date.now() },
      },
      comp: {
        ...s.comp,
        "mobile:create": { perm: null, executor: null, model: null, effort: null, workspaceId: "w-book" },
      },
      closed: [
        { scope: "workbench@w-main", key: `project:${bookProjectId}` },
        { scope: "workbench@w-book", key: "file:w-book:notes.md" },
        { scope: "workbench@w-main", key: "file:w-main:README.md" },
      ],
      groups: {
        "workbench@w-book": createGroup(["agent:a-ch3", "file:w-book:ch1.md"]),
        "workbench@w-main": createGroup([
          `project:${bookProjectId}`,
          "agent:a-ch3",
          "context:a-ch3",
          "context:w-book",
          "file:w-book:ch1.md",
          "new:w-book:d1",
          "agent:a-review",
        ]),
      },
    }));

    const res = await host.command("project.delete", { projectId: bookProjectId });
    expect(res.status).toBe("accepted");
    await vi.waitFor(() => {
      const st = ui.getState();
      expect(st.groups["workbench@w-book"]).toBeUndefined();
      expect(st.groups["workbench@w-main"]?.root).toMatchObject({ tabs: ["agent:a-review"] });
      expect(st.ws).not.toBe("w-book");
      expect(st.closed).toEqual([{ scope: "workbench@w-main", key: "file:w-main:README.md" }]);
      expect(st.newDraftStash["w-book"]).toBeUndefined();
      expect(st.open[`workbench:p:${bookProjectId}`]).toBeUndefined();
      expect(st.open["workbench:w:w-book"]).toBeUndefined();
      expect(st.open["workbench:w:w-main"]).toBe(true);
      expect(st.comp["mobile:create"]?.workspaceId).toBeNull();
    });
  });
});
