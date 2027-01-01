// @vitest-environment happy-dom
import { createHostStore, FileConflictError, HostRequestError, type TeamConnection } from "@ramulus/client";
import type { TeamHostEntry, TeamSnapshot } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { pluginsDestination } from "../../destinations/plugins.tsx";
import { createFixtureClient } from "../../fixtures/index.ts";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import { webPlatform } from "../../platform.ts";
import type { ShellApi } from "../../shell/api.ts";
import { createShellApi } from "../../shell/api.ts";
import { ShellContext } from "../../shell/context.ts";
import { rtabOf } from "../../shell/InspectorTabs.tsx";
import { primaryModifier } from "../../shell/navigation.test-support.ts";
import { Palette } from "../../shell/Palette.tsx";
import { swipeStart } from "../../shell/swipe.ts";
import { createGroup } from "../../state/layout.ts";
import { createUiStore, UiContext } from "../../state/ui-store.ts";
import { OverlayProvider, useOverlays } from "../../ui/overlays.tsx";
import { createWorkbenchActions } from "../actions.tsx";
import { workbenchDest } from "../index.tsx";
import { consumeConversationJump } from "../model/conversation-jump.ts";
import { clearFileSession, setFileDraftByKey } from "../model/file-sessions.ts";
import { WorkbenchRight } from "../Right.tsx";
import { teamFileHandoff } from "./files.ts";
import { createTeamViewState, newTeamTab, teamDirectoryFor, teamTab } from "./sessions.ts";
import { TeamTab } from "./TeamTab.tsx";

function writeDraft(editor: HTMLElement, text: string) {
  fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: text }));
}

const active = teamTab("id", "w", "thread");
const draftKey = teamTab("id", "w");

afterEach(cleanup);
it("replaces only the team draft tab after the Host accepts the first message", async () => {
  const { connection, go, replaceKey } = renderWorkspace("one", "collaborate");
  go(draftKey);
  expect(screen.getByRole("heading").querySelector("b")?.textContent).toBe("Workspace");
  expect(screen.getByRole("textbox").closest(".newwrap .dock .composer")).toBeTruthy();
  expect(screen.getByRole("textbox").getAttribute("data-placeholder")).toBe("Message the shared Agent");
  expect(screen.getByRole("button", { name: "Send" }).querySelector(".send-l")?.textContent).toBe("Start");
  writeDraft(screen.getByRole("textbox"), "Start");
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() => expect(replaceKey).toHaveBeenCalledWith(draftKey, active));
  expect(connection.command).toHaveBeenCalledWith(
    { type: "agent.create", workspaceId: "w", text: "Start" },
    expect.any(String),
  );
});
function renderWorkspace(memberId: string, level: TeamSnapshot["level"], offline = false) {
  const view: TeamSnapshot = {
    protocol: "team.v1",
    memberId,
    level,
    authorityId: "auth",
    sharingRevision: 1,
    expiresAt: Date.now() + 60000,
    version: "1",
    workspaces: [
      { id: "w", name: "Workspace" },
      { id: "design", name: "Design" },
    ],
    members: [
      { memberId: "one", name: "Alex" },
      { memberId: "two", name: "Robin" },
    ],
    threads: [
      {
        threadId: "thread",
        workspaceId: "w",
        createdByMemberId: "one",
        createdAt: 1,
        turns: [
          {
            turnId: "turn",
            authorMemberId: "two",
            startedByMemberId: "two",
            text: "Review",
            reply: "",
            status: "running",
            at: 2,
            requests: [
              {
                kind: "permission",
                requestId: "request",
                title: "Check permissions",
                detail: null,
                options: [{ id: "once", kind: "allow_once", label: "Allow once" }],
              },
            ],
          },
        ],
      },
    ],
  };
  const result = { commandId: "command", threadId: "thread", turnId: "turn" };
  const connection: TeamConnection = {
    activeOrigin: undefined,
    connect: vi.fn(),
    workspaceChanges: vi.fn(),
    workspaceDiff: vi.fn(),
    writeFile: vi.fn(),
    fileReceipt: vi.fn(),
    readAttachment: vi.fn(),
    uploadAttachment: vi.fn(),
    workspaceFiles: vi.fn(),
    snapshot: vi.fn(),
    files: vi.fn(async (_id: string, path: string) =>
      path ? { text: "File contents", entries: [] } : { text: null, entries: [{ name: "notes.md", directory: false }] },
    ),
    command: vi.fn(async () => result),
    receipt: vi.fn(async () => result),
    close: vi.fn(),
  };
  const i18n = createI18n("en");
  const openTab = vi.fn();
  const replaceKey = vi.fn();
  const api = {
    ui: createUiStore(null),
    openTab,
    replaceKey,
    focusComposer: vi.fn(),
    t: i18n.t,
    platform: { kind: "web" },
    overlays: { toast: vi.fn(), menu: vi.fn() },
  } as unknown as ShellApi;
  const directory = teamDirectoryFor(api);
  const session = {
    view,
    connection,
    ...createTeamViewState(),
  };
  directory.store.setState(
    [
      {
        id: "id",
        team: "Team",
        scope: "list",
        host: { name: "Studio", hostId: "studio" } as TeamHostEntry,
        offline,
        session,
      },
    ],
    true,
  );
  const page = (key: string, files = false) => (
    <I18nProvider i18n={i18n}>
      <ShellContext.Provider value={api}>
        <UiContext.Provider value={api.ui}>
          <OverlayProvider>
            <TeamTab key={key} tabKey={key} />
          </OverlayProvider>
          {files && <WorkbenchRight activeKey={key} seat="dock" tab="files" />}
        </UiContext.Provider>
      </ShellContext.Provider>
    </I18nProvider>
  );
  const { rerender } = render(page(active));
  return {
    connection,
    api,
    openTab,
    replaceKey,
    session,
    go: (key: string, files = false) => {
      // The directory publishes new snapshot arrays on refresh.
      for (const thread of view.threads) thread.turns = [...thread.turns];
      rerender(page(key, files));
    },
  };
}

it("keeps attribution visible without exposing write or approval controls to a reader", () => {
  const { api, openTab } = renderWorkspace("one", "read");
  expect(newTeamTab(api, active)).toBe(true);
  expect(newTeamTab(api, "agent:personal")).toBe(false);
  expect(openTab).not.toHaveBeenCalled();
  expect(screen.getByText(/Created by Alex/)).toBeTruthy();
  const user = screen.getByRole("article", { name: "Robin" });
  const byline = user.querySelector(".team-author");
  expect(byline?.querySelector(".eav")).toBeTruthy();
  expect(screen.getByText("Robin").closest(".team-author")).toBe(byline);
  expect(user.querySelector(".bubble")?.previousElementSibling).toBe(byline);
  expect(user.querySelector(".user-foot")?.textContent).not.toContain("Robin");
  const running = screen.getByRole("status", { name: "Running · Started by Robin" });
  expect(screen.getByRole("article", { name: "Agent" }).firstElementChild).toBe(running);
  expect(screen.queryByText("Agent")).toBeNull();
  expect(screen.queryByText("Started by Robin")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
});

it("allows back swipes on shared messages while reserving the composer for editing", () => {
  renderWorkspace("one", "collaborate");
  const message = screen.getByRole("article", { name: "Robin" });
  expect(swipeStart(message)).toBe("reading");
  expect(message.closest(".scroll")?.getAttribute("data-pin")).toBe("latest");
  expect(swipeStart(screen.getByRole("textbox"))).toBeNull();
  expect(screen.getByRole("textbox").closest(".scroll-stage")).toBeNull();
});

it("keeps the risk tier without claiming an unclassified approval will edit files", () => {
  const { session, go, api } = renderWorkspace("two", "collaborate");
  const request = session.view.threads[0]!.turns[0]!.requests[0]!;
  if (request.kind !== "permission") throw Error("expected approval");
  request.title = "读取发版说明";
  request.detail = "cat docs/guide.md";
  go(active);
  const card = document.querySelector(".approval-card");
  expect(card?.getAttribute("data-risk")).toBe("write");
  expect(card?.textContent).toContain(request.title);
  expect(card?.querySelector(".approval-risk-badge")?.textContent).toBe(api.t("approval.waitingDecision"));
  expect(card?.textContent).not.toContain(api.t("approval.guide.write"));
  expect(card?.querySelector(".approval-wait-pill")).toBeNull();

  request.title = "Edit files";
  go(active);
  expect(document.querySelector(".approval-risk-badge")?.textContent).toBe(api.t("approval.risk.write"));
  expect(document.querySelector(".approval-guide")?.textContent).toBe(api.t("approval.guide.write"));
});

it("only the initiator can answer for the selected turn", async () => {
  const { connection } = renderWorkspace("two", "collaborate");
  const waiting = screen.getByRole("status", { name: "Waiting for your approval · Started by Robin (you)" });
  expect(waiting.getAttribute("data-s")).toBe("waiting");
  const allow = screen.getByRole("button", { name: "Allow once" });
  expect(allow.closest(".approval-card")).toBeTruthy();
  expect(allow.closest(".approval-card")?.querySelectorAll("button.btn")).toHaveLength(1);
  fireEvent.click(allow);
  await waitFor(() =>
    expect(connection.command).toHaveBeenCalledWith(
      {
        type: "agent.answer",
        threadId: "thread",
        expectedTurnId: "turn",
        requestId: "request",
        answer: { kind: "permission", optionId: "once" },
      },
      expect.any(String),
    ),
  );
});

it("queues for a peer, preserving the draft until a lost receipt is recovered", async () => {
  const { connection } = renderWorkspace("one", "collaborate");
  expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Allow once" })).toBeNull();
  const command = vi.mocked(connection.command);
  command.mockRejectedValueOnce(new HostRequestError(503, "team_unknown", "team_unknown"));
  const input = screen.getByRole("textbox");
  writeDraft(input, "Next");
  fireEvent.click(screen.getByRole("button", { name: "Queue" }));
  const check = await screen.findByRole("button", { name: "Check receipt" });
  expect(input.textContent).toBe("Next");
  expect(input.getAttribute("aria-disabled")).toBe("true");
  expect(command).toHaveBeenCalledWith({ type: "agent.send", threadId: "thread", text: "Next" }, expect.any(String));
  fireEvent.click(check);
  await waitFor(() => expect(input.textContent).toBe(""));
  expect(input.getAttribute("aria-disabled")).toBe("false");
  expect(connection.receipt).toHaveBeenCalledWith(command.mock.calls[0]?.[1]);
  expect(command).toHaveBeenCalledTimes(1);
});

it("keeps a separate draft for new conversations while browsing a shared file", async () => {
  const { connection, go, openTab, api } = renderWorkspace("one", "collaborate");
  const draft = () => screen.getByRole("textbox");
  writeDraft(draft(), "In thread");
  expect(newTeamTab(api, active, "split")).toBe(true);
  expect(openTab).toHaveBeenCalledWith(draftKey, { dest: "workbench", paneId: "split" });
  go(draftKey);
  expect(draft().textContent).toBe("");
  writeDraft(draft(), "New draft");
  go(draftKey, true);
  fireEvent.click(await screen.findByRole("treeitem", { name: "notes.md" }));
  const [file, options] = openTab.mock.calls.at(-1) ?? [];
  expect(options).toEqual({ dest: "workbench", beside: true });
  expect(file).toMatch(/^team:id:w:~/);
  expect(file).not.toContain("notes.md");
  go(file);
  expect(screen.queryByRole("textbox")).toBeNull();
  await waitFor(() => expect(connection.files).toHaveBeenCalledWith("w", "notes.md", expect.anything()));
  go(draftKey);
  expect(draft().textContent).toBe("New draft");
  go(active);
  expect(draft().textContent).toBe("In thread");
  expect(connection.command).not.toHaveBeenCalled();
});

it("keeps IME composition and line breaks out of the send queue", async () => {
  const { connection } = renderWorkspace("one", "collaborate");
  const input = screen.getByRole("textbox");
  writeDraft(input, "Ready");
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
  fireEvent.keyDown(input, { key: "Enter", repeat: true });
  expect(connection.command).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(connection.command).toHaveBeenCalledTimes(1));
});

it("lets a disconnected member draft without sending or answering", () => {
  const { connection } = renderWorkspace("two", "collaborate", true);
  const input = screen.getByRole("textbox");
  writeDraft(input, "Draft");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(input.textContent).toBe("Draft");
  expect((screen.getByRole("button", { name: "Queue" }) as HTMLButtonElement).disabled).toBe(true);
  expect((screen.getByRole("button", { name: "Allow once" }) as HTMLButtonElement).disabled).toBe(true);
  expect(connection.command).not.toHaveBeenCalled();
});

it("restores the matching draft when switching workspaces and never reuses it in a different workspace", () => {
  const { connection, go } = renderWorkspace("one", "collaborate");
  const input = () => screen.getByRole("textbox");
  const design = teamTab("id", "design");
  writeDraft(input(), "Existing thread");
  go(design);
  expect(input().textContent).toBe("");
  writeDraft(input(), "Design draft");
  go(active);
  expect(input().textContent).toBe("Existing thread");
  go(design);
  expect(input().textContent).toBe("Design draft");
  expect(connection.command).not.toHaveBeenCalled();
});

it("keeps the creator above the bubble and starts the answer with the same prose as a personal thread", () => {
  const { session, go } = renderWorkspace("two", "collaborate");
  const thread = session.view.threads[0]!;
  thread.createdByMemberId = "two";
  Object.assign(thread.turns[0]!, {
    status: "completed",
    reply: '**Ready** ![diagram](https://example.org/test.png) [notes](file:///tmp/file) <img src="preview.png">',
    requests: [],
  });
  go(active);
  const user = screen.getByRole("article", { name: "Robin (you)" });
  const reply = screen.getByRole("article", { name: "Agent" });
  const byline = user.querySelector(".team-author");
  expect(byline?.querySelector(".eav")).toBeTruthy();
  expect(screen.getByText("Creator").parentElement).toBe(byline);
  expect(screen.getByText("Robin (you)").parentElement).toBe(byline);
  expect(user.querySelector(".bubble")?.previousElementSibling).toBe(byline);
  const actions = user.querySelector(".user-foot .msg-acts");
  expect(actions?.querySelector("time")).toBeTruthy();
  expect(actions?.querySelector(".copy-btn")).toBeTruthy();
  expect(actions?.textContent).not.toMatch(/Creator|Robin/);
  fireEvent.click(screen.getByText("Review"));
  expect(user.getAttribute("data-acts")).toBe("open");
  expect(user.querySelector(".bubble")?.previousElementSibling).toBe(byline);
  fireEvent.click(screen.getByText("Review"));
  expect(user.hasAttribute("data-acts")).toBe(false);
  expect(user.querySelector(".bubble")?.previousElementSibling).toBe(byline);
  expect(reply.firstElementChild?.matches(".md.prose-a")).toBe(true);
  expect(reply.querySelector(".team-author, .bubble, [data-ic=agent]")).toBeNull();
  expect(screen.queryByText("Agent")).toBeNull();
  expect(reply.querySelector("strong")?.textContent).toBe("Ready");
  expect(reply.textContent).toContain("diagram notes");
  expect(reply.textContent).not.toContain("example.org");
  expect(reply.querySelector("img, a, .live, .turn-status")).toBeNull();
  expect(screen.getByRole("button", { name: "Copy answer" }).closest(".turn-foot")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
});

it("places live activity below the reply and keeps the initiator's stop action on the composer", async () => {
  const { session, connection, go } = renderWorkspace("one", "collaborate");
  Object.assign(session.view.threads[0]!.turns[0]!, { startedByMemberId: "one", reply: "Progress", requests: [] });
  go(active);
  expect(screen.getByText("Started by Alex (you)").closest(".team-author")).toBe(
    screen.getByText("Robin").parentElement,
  );
  const reply = screen.getByRole("article", { name: "Agent" });
  expect(reply.firstElementChild?.textContent?.trim()).toBe("Progress");
  const activity = screen.getByRole("status", { name: "Replying · Started by Alex (you)" });
  expect(activity.previousElementSibling).toBe(reply.firstElementChild);
  expect(activity.matches('.live[data-kind="replying"]')).toBe(true);
  expect(reply.querySelector(".team-author, .turn-foot")).toBeNull();
  const stop = screen.getByRole("button", { name: "Stop" });
  expect(stop.closest(".composer .cbar")).toBeTruthy();
  fireEvent.click(stop);
  await waitFor(() =>
    expect(connection.command).toHaveBeenCalledWith(
      { type: "agent.stop", threadId: "thread", expectedTurnId: "turn" },
      expect.any(String),
    ),
  );
});

it("keeps a partial answer while stopping and replaces activity with the final status", () => {
  const { session, go } = renderWorkspace("two", "collaborate");
  const turn = session.view.threads[0]!.turns[0]!;
  Object.assign(turn, { status: "stopping", reply: "Partial", requests: [] });
  go(active);
  const stopping = screen.getByRole("status", { name: "Stopping · Started by Robin (you)" });
  expect(stopping.previousElementSibling?.textContent?.trim()).toBe("Partial");
  expect(screen.queryByText("Replying")).toBeNull();
  turn.status = "interrupted";
  go(active);
  const reply = screen.getByRole("article", { name: "Agent" });
  expect(reply.querySelector(".live, .team-author")).toBeNull();
  expect(reply.querySelector(".turn-foot .turn-status")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Copy answer" })).toBeTruthy();
});

it("leaves failed and unknown outcomes visible and blocks an uncertain resend", () => {
  const { session, go } = renderWorkspace("one", "collaborate");
  const turn = session.view.threads[0]!.turns[0]!;
  turn.status = "failed";
  go(active);
  expect(screen.getByText("Failed").closest(".turn-status")).toBeTruthy();
  turn.status = "unknown";
  go(active);
  expect(screen.getByText(/Outcome unknown/)).toBeTruthy();
  expect(screen.queryByRole("textbox")).toBeNull();
});

it("keeps queue actions under the initiator's message and out of other members' controls", async () => {
  const { session, connection, go } = renderWorkspace("one", "collaborate");
  const thread = session.view.threads[0]!;
  const peer = thread.turns[0]!;
  Object.assign(peer, { status: "queued", requests: [] });
  thread.turns.push({ ...peer, turnId: "next", authorMemberId: "one", startedByMemberId: "one", text: "My draft" });
  go(active);
  expect(screen.getAllByText("Queued")).toHaveLength(2);
  expect(screen.queryByRole("article", { name: "Agent" })).toBeNull();
  expect(screen.getByRole("button", { name: "Withdraw" }).closest(".m.user")?.textContent).toContain("My draft");
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  const edit = screen.getByRole("textbox", { name: "Edit" });
  expect(edit.closest("form")?.previousElementSibling).toBe(screen.getByText("Alex (you)").parentElement);
  writeDraft(edit, "Updated");
  fireEvent.submit(edit.closest("form")!);
  await screen.findByRole("button", { name: "Edit" });
  expect(connection.command).toHaveBeenCalledWith(
    { type: "agent.followUp.edit", threadId: "thread", expectedTurnId: "next", text: "Updated" },
    expect.any(String),
  );
  fireEvent.click(screen.getByRole("button", { name: "Withdraw" }));
  await waitFor(() =>
    expect(connection.command).toHaveBeenCalledWith(
      { type: "agent.followUp.withdraw", threadId: "thread", expectedTurnId: "next" },
      expect.any(String),
    ),
  );
});

it("uses the same four inspector panels for all conversations", () => {
  const dest = workbenchDest();
  expect(dest.right?.tabs.map((tab) => tab.id)).toEqual(["files", "changes", "sessions", "tree"]);
  for (const tab of dest.right!.tabs) expect(rtabOf(dest, tab.id)).toBe(tab.id);
});

it("shares the editor menu and send shortcut without offering personal tools", () => {
  const { api, connection } = renderWorkspace("one", "collaborate");
  const popover = vi.fn();
  api.overlays.popover = popover;
  fireEvent.click(document.querySelector<HTMLButtonElement>(".cbar [data-composer-add]")!);
  const menu = popover.mock.calls[0]?.[1](() => {});
  expect(menu.props.attachments).toEqual([]);
  expect(menu.props.insert.map((item: { id: string }) => item.id)).toEqual([
    "mention",
    "expand",
    "code",
    "find",
    "audience",
  ]);
  expect(menu.props.tools).toBeUndefined();
  const editor = screen.getByRole("textbox");
  writeDraft(editor, "Next");
  const queue = screen.getByRole("button", { name: "Queue" });
  expect(queue.getAttribute("data-kbd")).toBe("↵");
  expect(queue.closest(".composer")).toBe(editor.closest(".composer"));
  expect(connection.command).not.toHaveBeenCalled();
});

it("uses the opening message while creating a shared thread and keeps a rejected draft private", async () => {
  const { api, connection, go, session, replaceKey } = renderWorkspace("one", "collaborate");
  let reject!: (error: Error) => void;
  vi.mocked(connection.command).mockReturnValueOnce(
    new Promise((_, fail) => {
      reject = fail;
    }),
  );
  const personal = api.ui.getState().drafts;
  go(draftKey);
  writeDraft(screen.getByRole("textbox"), "Review @docs/Guide.md");
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  const prompt = document.querySelector(".scroll-stage .col");
  expect(prompt?.textContent).toContain("Review");
  expect(prompt?.querySelector("a, [data-file-path]")).toBeNull();
  expect(session.drafts.getState()[draftKey]?.text).toBe("Review @docs/Guide.md");
  await act(async () => reject(new Error("rejected")));
  expect(document.querySelector(".scroll-stage")).toBeNull();
  expect(screen.getByRole("textbox").textContent).toContain("Review @docs/Guide.md");
  expect(replaceKey).not.toHaveBeenCalled();
  expect(api.ui.getState().drafts).toBe(personal);
});

it("leaves personal drafts, attachments and preferences intact when a shared send loses access", async () => {
  const { api, session, connection, go } = renderWorkspace("one", "collaborate");
  const target = "agent:thread";
  const ui = api.ui;
  act(() =>
    ui.getState().set(() => ({
      drafts: { [target]: "Private draft" },
      draftMaterials: {
        [target]: [{ kind: "snippet", id: "personal", name: "Private", content: "Private text", lineCount: 1 }],
      },
    })),
  );
  const before = ui.getState();
  let finish!: () => void;
  vi.mocked(connection.command).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ commandId: "queued", threadId: "thread", turnId: "next" });
      }),
  );
  const editor = screen.getByRole("textbox");
  expect(editor.textContent).toBe("");
  expect(document.querySelector(".draft-material")).toBeNull();
  writeDraft(editor, "Shared only");
  fireEvent.click(screen.getByRole("button", { name: "Queue" }));
  expect(connection.command).toHaveBeenCalledWith(
    { type: "agent.send", threadId: "thread", text: "Shared only" },
    expect.any(String),
  );
  go(draftKey);
  writeDraft(screen.getByRole("textbox"), "Another shared draft");
  const next = {
    ...session,
    ...createTeamViewState(),
    view: { ...session.view, sharingRevision: session.view.sharingRevision + 1 },
  };
  act(() => teamDirectoryFor(api).store.setState((rows) => rows.map((row) => ({ ...row, session: next })), true));
  await act(async () => finish());
  go(active);
  expect(screen.getByRole("textbox").textContent).toBe("");
  expect(next.drafts.getState()).toEqual({});
  for (const key of ["drafts", "draftTokens", "draftMaterials", "comp", "submissions", "prefs"] as const) {
    expect(ui.getState()[key]).toBe(before[key]);
  }
  expect(ui.getState().drafts[target]).toBe("Private draft");
  expect(ui.getState().draftMaterials[target]?.[0]).toMatchObject({ content: "Private text" });
});

it("ignores a late failure after retiring a shared draft", async () => {
  const { api, session, connection } = renderWorkspace("one", "collaborate");
  let fail!: (error: Error) => void;
  vi.mocked(connection.command).mockReturnValueOnce(
    new Promise((_, reject) => {
      fail = reject;
    }),
  );
  writeDraft(screen.getByRole("textbox"), "Do not restore");
  fireEvent.click(screen.getByRole("button", { name: "Queue" }));
  expect(session.drafts.getState()[active]?.busy).toBe(true);
  act(() => teamDirectoryFor(api).store.setState([], true));
  await act(async () => fail(new HostRequestError(500, "team_unknown", "unknown")));
  expect(session.drafts.getState()[active]?.unknown).toBeUndefined();
  expect(api.ui.getState().drafts).toEqual({});
});

it("collapses a long paste and sends its contents once without an upload or a personal draft", async () => {
  const { api, session, connection } = renderWorkspace("one", "collaborate");
  const code = Array.from({ length: 30 }, (_, i) => `const value_${i} = compute({ idx: ${i} });`).join("\n");
  const clipboardData = { files: [], items: [], getData: (type: string) => (type === "text/plain" ? code : "") };
  const paste = new Event("paste", { bubbles: true, cancelable: true });
  Object.defineProperty(paste, "clipboardData", { value: clipboardData });
  const personal = api.ui.getState().draftMaterials;
  fireEvent(screen.getByRole("textbox"), paste);
  await waitFor(() =>
    expect(session.drafts.getState()[active]?.materials?.[0]).toMatchObject({ kind: "snippet", content: code }),
  );
  expect(document.querySelector(".draft-material-chips")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Queue" }));
  await waitFor(() => expect(connection.command).toHaveBeenCalledTimes(1));
  const sent = vi.mocked(connection.command).mock.calls[0]?.[0];
  expect(sent?.type === "agent.send" && sent.text.split(code)).toHaveLength(2);
  expect(connection.uploadAttachment).not.toHaveBeenCalled();
  expect(api.ui.getState().draftMaterials).toBe(personal);
});

it("only offers granted changes through the common file picker and retries the same scoped read", async () => {
  const { api, connection, session, go } = renderWorkspace("one", "collaborate");
  session.view.capabilities = { tree: true, changes: true, gitDiff: false };
  vi.mocked(connection.workspaceChanges)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({
      branch: "main",
      files: [{ path: "docs/Guide.md", area: "staged", status: "M", additions: 3, deletions: 1 }],
    });
  vi.mocked(connection.workspaceFiles).mockResolvedValue({ files: [], limited: false });
  go(active);
  expect(connection.workspaceChanges).not.toHaveBeenCalled();
  fireEvent.click(document.querySelector("[data-composer-mention]")!);
  fireEvent.click(await screen.findByRole("tab", { name: api.t("composer.trigger.tab.hash") }));
  fireEvent.click(await screen.findByRole("button", { name: api.t("common.retry") }));
  fireEvent.click(await screen.findByRole("option"));
  expect(session.drafts.getState()[active]?.text.trim()).toBe("@docs/Guide.md");
  expect(connection.workspaceChanges).toHaveBeenCalledTimes(2);
  expect(connection.workspaceChanges).toHaveBeenLastCalledWith("w", expect.anything());
  expect(connection.workspaceDiff).not.toHaveBeenCalled();
  expect(connection.command).not.toHaveBeenCalled();
});

it("shares the recursive index between the file inspector and mentions without expanding a directory", async () => {
  const { api, connection, session, go, openTab } = renderWorkspace("one", "collaborate");
  session.view.capabilities = { tree: true, changes: true, gitDiff: false };
  vi.mocked(connection.workspaceFiles).mockResolvedValue({
    files: [{ kind: "file", name: "Guide.md", path: "docs/Guide.md", size: null }],
    limited: false,
  });
  vi.mocked(connection.workspaceChanges).mockResolvedValue({ branch: "main", files: [] });
  go(active, true);
  await screen.findByRole("treeitem", { name: "notes.md" });
  expect(connection.workspaceFiles).not.toHaveBeenCalled();
  const filter = screen.getByRole("textbox", { name: api.t("right.filesFilter") });
  fireEvent.change(filter, { target: { value: "guide" } });
  fireEvent.click(await screen.findByRole("treeitem", { name: "docs/Guide.md" }));
  const key = openTab.mock.calls.at(-1)?.[0];
  expect(key).toMatch(/^team:id:w:~/);
  expect(key).not.toContain("Guide");
  expect(session.paths.get(key)).toBe("docs/Guide.md");
  fireEvent.click(document.querySelector("[data-composer-mention]")!);
  fireEvent.click(await screen.findByRole("option"));
  expect(session.drafts.getState()[active]?.text.trim()).toBe("@docs/Guide.md");
  expect(connection.workspaceFiles).toHaveBeenCalledExactlyOnceWith("w", expect.anything());
  expect(connection.workspaceChanges).toHaveBeenCalledTimes(1);
  expect(connection.files).toHaveBeenCalledTimes(1);
});

it("sends only a choice still offered by the shared runner and keeps it out of other workspaces", async () => {
  const { connection, session, go } = renderWorkspace("one", "collaborate");
  const selection = { model: "review", effort: "high" };
  session.view.runtime = {
    executor: "codex",
    model: "normal",
    models: [{ id: "normal" }, { id: "review", efforts: ["high"] }],
  };
  act(() => session.selections.setState({ w: selection }));
  go(draftKey);
  expect(document.querySelector(".composer .chip.model")?.textContent).toContain("review");
  writeDraft(screen.getByRole("textbox"), "Check");
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() =>
    expect(connection.command).toHaveBeenCalledWith(
      { type: "agent.create", workspaceId: "w", text: "Check", selection },
      expect.any(String),
    ),
  );
  go(teamTab("id", "design"));
  expect(document.querySelector(".composer .chip.model")?.textContent).toContain("normal");
  session.view.runtime.models = [{ id: "normal" }];
  go(draftKey);
  writeDraft(screen.getByRole("textbox"), "Again");
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  await waitFor(() =>
    expect(connection.command).toHaveBeenLastCalledWith(
      { type: "agent.create", workspaceId: "w", text: "Again" },
      expect.any(String),
    ),
  );
});

it("offers loaded workspace files through the same picker without a second directory read", async () => {
  const { api, connection, go, session } = renderWorkspace("one", "collaborate");
  const files = vi.mocked(connection.files);
  files
    .mockResolvedValueOnce({ text: null, entries: [{ name: "docs", directory: true }] })
    .mockResolvedValueOnce({ text: null, entries: [{ name: "review notes.md", directory: false }] });
  expect(files).not.toHaveBeenCalled();
  go(active, true);
  fireEvent.click(await screen.findByRole("treeitem", { name: "docs" }));
  await screen.findByRole("treeitem", { name: "review notes.md" });
  const bar = document.querySelector(".composer .cbar")!;
  expect(bar.querySelector(".chip.prof")?.textContent).toContain("Studio");
  expect(bar.querySelector(".perm-chip")).toBeTruthy();
  fireEvent.click(bar.querySelector("[data-composer-mention]")!);
  const list = await screen.findByRole("listbox");
  const option = within(list).getByRole("option");
  expect(option.textContent).toContain("review notes.md");
  fireEvent.click(option);
  expect(session.drafts.getState()[active]?.text.trim()).toBe('@"docs/review notes.md"');
  expect(files).toHaveBeenCalledTimes(2);
  expect(api.ui.getState().drafts[active]).toBeUndefined();
  expect(session.paths.size).toBe(0);
  expect(connection.command).not.toHaveBeenCalled();
  go(teamTab("id", "design"));
  fireEvent.click(document.querySelector("[data-composer-mention]")!);
  await waitFor(() => expect(screen.getByRole("option").textContent).toContain("notes.md"));
  expect(screen.getByRole("option").textContent).not.toContain("review");
  expect(files).toHaveBeenLastCalledWith("design", "", expect.anything());
});

it("loads only the granted root on demand and retries a failed mention read", async () => {
  const { connection } = renderWorkspace("one", "collaborate");
  vi.mocked(connection.files).mockRejectedValueOnce(new Error());
  fireEvent.click(document.querySelector("[data-composer-mention]")!);
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  expect((await screen.findByRole("option")).textContent).toContain("notes.md");
  expect(connection.files).toHaveBeenCalledTimes(2);
  expect(connection.files).toHaveBeenLastCalledWith("w", "", expect.anything());
});

it("cancels stale listings and keeps expanded paths out of personal workspace state", async () => {
  const { session, connection, go, api } = renderWorkspace("one", "collaborate");
  const files = vi.mocked(connection.files);
  const before = api.ui.getState().open;
  let finish: ((listing: Awaited<ReturnType<TeamConnection["files"]>>) => void) | undefined;
  files
    .mockResolvedValueOnce({ text: null, entries: [{ name: "private-dir", directory: true }] })
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
  go(active, true);
  fireEvent.click(await screen.findByRole("treeitem", { name: "private-dir" }));
  await waitFor(() => expect(files).toHaveBeenCalledTimes(2));
  const signal = files.mock.calls[1]?.[2];
  expect(api.ui.getState().open).toBe(before);
  expect(screen.queryByRole("button", { name: "New file" })).toBeNull();
  const directory = teamDirectoryFor(api);
  // The directory publishes a new snapshot and drops grant-local state.
  act(() => {
    directory.store.setState(
      (rows) =>
        rows.map((row) => ({
          ...row,
          session: {
            connection,
            view: { ...session.view, sharingRevision: session.view.sharingRevision + 1 },
            ...createTeamViewState(),
          },
        })),
      true,
    );
  });
  await screen.findByRole("treeitem", { name: "notes.md" });
  expect(signal?.aborted).toBe(true);
  await act(async () => finish?.({ text: null, entries: [{ name: "stale", directory: false }] }));
  expect(screen.queryByText("private-dir")).toBeNull();
  expect(screen.queryByText("stale")).toBeNull();
  expect(api.ui.getState().open).toBe(before);
});

it("retries a failed directory listing and shows an empty directory without write actions", async () => {
  const { connection, go } = renderWorkspace("one", "read");
  const files = vi.mocked(connection.files);
  files.mockRejectedValueOnce(new Error()).mockResolvedValueOnce({ text: null, entries: [] });
  go(active, true);
  fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
  expect(await screen.findByText("This directory is empty")).toBeTruthy();
  expect(files).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("button", { name: "New file" })).toBeNull();
});

it("uses the standard keyboard, file menu and split gestures without exposing shared paths to personal tabs", async () => {
  const { api, connection, go, openTab, session } = renderWorkspace("one", "read");
  go(active, true);
  const row = await screen.findByRole("treeitem", { name: "notes.md" });
  expect(row.tabIndex).toBe(0);
  fireEvent.pointerEnter(row, { pointerType: "mouse" });
  fireEvent.pointerDown(row, { button: 0 });
  fireEvent.contextMenu(row);
  const items = vi.mocked(api.overlays.menu).mock.calls.at(-1)?.[1];
  expect(items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ label: "Copy relative path" }),
      expect.objectContaining({ label: "Open" }),
    ]),
  );
  expect(items?.some((item) => item.label === "Add to chat" || item.label === "Delete")).toBe(false);
  expect(session.paths.size).toBe(0);
  const setData = vi.fn();
  fireEvent.dragStart(row, { dataTransfer: { setData } });
  const ref = setData.mock.calls[0]?.[1];
  expect(ref).toMatch(/^team:id:w:~/);
  expect(setData.mock.calls).toEqual([["application/x-ramulus-tab", ref]]);
  expect(ref).not.toContain("notes.md");
  fireEvent.keyDown(row, { key: "Enter", ctrlKey: true });
  expect(openTab).toHaveBeenCalledWith(ref, { dest: "workbench", beside: { force: true } });
  go(ref, true);
  expect(screen.getByRole("treeitem", { name: "notes.md" }).getAttribute("aria-selected")).toBe("true");
  await waitFor(() => expect(connection.files).toHaveBeenCalledWith("w", "notes.md", expect.anything()));
  expect(connection.files).toHaveBeenCalledTimes(2);
  expect(connection.command).not.toHaveBeenCalled();
});

it("filters only visible team entries and retains the expanded tree through refresh", async () => {
  const { connection, go, openTab } = renderWorkspace("one", "read");
  const files = vi.mocked(connection.files);
  files.mockImplementation(async (_workspace, path) => ({
    text: null,
    entries: path
      ? [{ name: "Guide.md", directory: false }]
      : [
          { name: "docs", directory: true },
          { name: "src", directory: true },
          { name: "README.md", directory: false },
        ],
  }));
  go(active, true);
  const filter = screen.getByRole("textbox", { name: "Filter visible files" });
  await screen.findByRole("treeitem", { name: "docs" });
  const card = document.querySelector(".rb-wb .rctx");
  expect(card?.querySelector(".rctx-top b")?.textContent).toBe("Workspace");
  expect(card?.querySelector(".rctx-path-text")?.textContent).toBe("Team / Studio");
  expect(card?.querySelector("button")).toBeNull();
  expect(filter.closest(".rb-pane-stack .rb-pane")).toBeTruthy();
  expect(screen.queryByRole("button", { name: "New file" })).toBeNull();
  fireEvent.change(filter, { target: { value: "guide" } });
  expect(screen.getByText("No matching files")).toBeTruthy();
  expect(files).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(filter, { key: "Escape" });
  expect((filter as HTMLInputElement).value).toBe("");
  fireEvent.click(screen.getByRole("treeitem", { name: "docs" }));
  await screen.findByRole("treeitem", { name: "Guide.md" });
  fireEvent.change(filter, { target: { value: "GUIDE" } });
  expect(screen.getByRole("treeitem", { name: "docs/Guide.md" }).querySelector("mark")?.textContent).toBe("Guide");
  fireEvent.keyDown(filter, { key: "Enter" });
  expect(openTab).toHaveBeenCalledTimes(1);
  fireEvent.keyDown(filter, { key: "Escape" });
  expect(files).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(files).toHaveBeenCalledTimes(4));
  expect(files.mock.calls.map(([, path]) => path)).toEqual(["", "docs", "", "docs"]);
  expect(screen.getByRole("treeitem", { name: "docs" }).getAttribute("aria-expanded")).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
  expect(screen.queryByRole("treeitem", { name: "Guide.md" })).toBeNull();
  expect(connection.command).not.toHaveBeenCalled();
});

it("uses workbench code and table cards without activating links, remote media or embed previews", () => {
  const { session, go } = renderWorkspace("two", "collaborate");
  Object.assign(session.view.threads[0]!.turns[0]!, {
    status: "completed",
    requests: [],
    reply: [
      "~~~ts",
      "const title = 'Done'",
      "~~~",
      "",
      "| Part | State |",
      "| --- | --- |",
      "| [notes](file:///private) | ![done](https://img.example/status.png) |",
      "",
      "~~~html",
      "<iframe src='https://example.test'></iframe>",
      "~~~",
      "",
      "::genui{id=private}",
    ].join("\n"),
  });
  go(active);
  const reply = screen.getByRole("article", { name: "Agent" });
  expect(reply.querySelectorAll(".md-block .rich-code")).toHaveLength(2);
  expect(reply.querySelector(".md-block table")?.textContent).toContain("notes");
  expect(reply.querySelector("a, img, iframe, [data-file-path], [data-ramulus-href]")).toBeNull();
});

it("searches authorized messages locally with the same shortcuts and highlights as personal threads", () => {
  const { session, go, connection } = renderWorkspace("one", "read");
  const turn = session.view.threads[0]!.turns[0]!;
  Object.assign(turn, { status: "completed", reply: "Second review", requests: [] });
  go(active);
  const row = screen.getByRole("article", { name: "Robin" });
  fireEvent.keyDown(row, { key: "f", code: "KeyF", ...primaryModifier() });
  const input = screen.getByRole("textbox", { name: "Find in chat" });
  fireEvent.change(input, { target: { value: "review" } });
  expect(row.dataset.findHit).toBe("active");
  const response = screen.getByRole("article", { name: "Agent" });
  expect(response.dataset.findHit).toBe("match");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(response.dataset.findHit).toBe("active");
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
  expect(row.dataset.findHit).toBe("active");
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.queryByRole("search")).toBeNull();
  expect(row.dataset.findHit).toBeUndefined();
  expect(connection.snapshot).not.toHaveBeenCalled();
  expect(connection.command).not.toHaveBeenCalled();
});

it("finds unmounted replies in a long shared thread without loading personal history", () => {
  const { session, go, connection } = renderWorkspace("one", "read");
  const thread = session.view.threads[0]!;
  const first = thread.turns[0]!;
  thread.turns = Array.from({ length: 100 }, (_, index) => ({
    ...first,
    turnId: String(index),
    status: "completed",
    requests: [],
    reply: `Answer ${index}`,
  }));
  go(active);
  const list = document.querySelector(".team-conv .thread-vlist")!;
  expect(list).toBeTruthy();
  expect(list.querySelectorAll(".m").length).toBeLessThan(200);
  expect(list.querySelector('[data-find-entry="reply:50"]')).toBeNull();
  fireEvent.keyDown(list, { key: "f", code: "KeyF", ...primaryModifier() });
  fireEvent.change(screen.getByRole("textbox", { name: "Find in chat" }), { target: { value: "Answer 50" } });
  expect(document.querySelector(".conv-findbar-count")?.textContent).toBe("1 / 1");
  expect(connection.snapshot).not.toHaveBeenCalled();
  expect(connection.command).not.toHaveBeenCalled();
});

it("shares editor expansion, write and preview modes without enabling private links or persisting drafts", () => {
  const { api, session, connection } = renderWorkspace("one", "collaborate");
  const input = screen.getByRole("textbox");
  const value = "**Review**\n\n[link](file:///private)\n![image](https://example.org/asset.png)";
  writeDraft(input, value);
  const composer = input.closest(".composer")!;
  expect(composer.getAttribute("data-target")).toBe(active);
  fireEvent.click(screen.getByRole("button", { name: "Expand editor" }));
  expect(composer.classList.contains("is-tall")).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Preview" }));
  expect(composer.querySelector(".composer-preview-pane strong")?.textContent).toBe("Review");
  expect(composer.querySelector(".composer-preview-pane :is(a,img,iframe,[data-file-path])")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Write" }));
  expect(composer.querySelector(".composer-preview-pane")).toBeNull();
  expect(session.drafts.getState()[active]?.text).toBe(value);
  expect(api.ui.getState().drafts[active]).toBeUndefined();
  expect(connection.command).not.toHaveBeenCalled();
});

it("uses the shared raw toggle for rich user messages without activating team destinations", () => {
  const { session, go } = renderWorkspace("one", "read");
  const text = "**Check** [file](file:///private) ![image](https://example.org/asset.png)";
  session.view.threads[0]!.turns[0]!.text = text;
  go(active);
  const row = screen.getByRole("article", { name: "Robin" });
  expect(row.querySelector(".bubble strong")?.textContent).toBe("Check");
  expect(row.querySelector("a,img,iframe,[data-file-path],[data-ramulus-href]")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "View raw" }));
  expect(row.querySelector(".bubble")?.textContent).toBe(text);
  fireEvent.click(screen.getByRole("button", { name: "View formatted" }));
  expect(row.querySelector(".bubble strong")?.textContent).toBe("Check");
  expect(row.querySelector("a,img,iframe")).toBeNull();
});

it.each(["read", "collaborate"] as const)(
  "opens the same message menu without exposing personal actions to %s members",
  (level) => {
    const { session, go, api, connection } = renderWorkspace("one", level);
    Object.assign(session.view.threads[0]!.turns[0]!, {
      status: "completed",
      requests: [],
      reply: "Line one\nLine two",
    });
    go(active);
    const menu = vi.mocked(api.overlays.menu);
    const user = screen.getByRole("article", { name: "Robin" });
    const answer = screen.getByRole("article", { name: "Agent" });
    for (const row of [user, answer]) {
      fireEvent.click(within(row).getByRole("button", { name: "More actions" }));
      const items = menu.mock.calls.at(-1)![1];
      expect(items.map((item) => item.label)).toEqual(
        level === "read" ? ["Copy message", "Find in chat"] : ["Copy message", "Quote in reply", "Find in chat"],
      );
    }
    if (level === "collaborate") {
      writeDraft(screen.getByRole("textbox"), "Draft");
      act(() => {
        menu.mock.calls
          .at(-1)![1]
          .find((item) => item.label === "Quote in reply")!
          .run?.();
      });
      expect(session.drafts.getState()[active]?.text).toBe("Draft\n\n> Line one\n> Line two\n\n");
      expect(api.ui.getState().drafts[active]).toBeUndefined();
    } else expect(screen.queryByRole("textbox")).toBeNull();
    expect(connection.command).not.toHaveBeenCalled();
  },
);

it("offers to restore a withdrawal only after its receipt, preserving a later draft", async () => {
  const { api, session, connection, go } = renderWorkspace("two", "collaborate");
  Object.assign(session.view.threads[0]!.turns[0]!, { status: "queued", requests: [] });
  go(active);
  vi.mocked(connection.command).mockRejectedValueOnce(new HostRequestError(503, "team_unknown", "team_unknown"));
  fireEvent.click(screen.getByRole("button", { name: "Withdraw" }));
  const recover = await screen.findByRole("button", { name: "Check receipt" });
  expect(api.overlays.toast).not.toHaveBeenCalled();
  fireEvent.click(recover);
  await waitFor(() => expect(api.overlays.toast).toHaveBeenCalledTimes(1));
  const [message, options] = vi.mocked(api.overlays.toast).mock.calls[0]!;
  expect(message).toBe("Queued message withdrawn");
  expect(options?.action?.label).toBe("Put back in input");
  writeDraft(screen.getByRole("textbox"), "Later draft");
  act(() => {
    options?.action?.run();
  });
  expect(session.drafts.getState()[active]?.text).toBe("Later draft\nReview");
  expect(api.ui.getState().drafts[active]).toBeUndefined();
  expect(connection.command).toHaveBeenCalledTimes(1);
  expect(connection.receipt).toHaveBeenCalledWith(vi.mocked(connection.command).mock.calls[0]![1]);
});

it("ignores stale restoration actions after a team disconnect", async () => {
  const { api, session, go } = renderWorkspace("two", "collaborate");
  Object.assign(session.view.threads[0]!.turns[0]!, { status: "queued", requests: [] });
  go(active);
  fireEvent.click(screen.getByRole("button", { name: "Withdraw" }));
  await waitFor(() => expect(api.overlays.toast).toHaveBeenCalledTimes(1));
  const restore = vi.mocked(api.overlays.toast).mock.calls[0]![1]?.action;
  expect(restore).toBeTruthy();
  act(() => teamDirectoryFor(api).disconnect("id"));
  act(() => {
    restore?.run();
  });
  expect(session.drafts.getState()[active]?.text).toBe("");
  expect(api.ui.getState().drafts[active]).toBeUndefined();
});

it("recalls only this member's sent prompts and leaves later edits alone", () => {
  const { session, go, connection } = renderWorkspace("one", "collaborate");
  const thread = session.view.threads[0]!;
  const first = thread.turns[0]!;
  thread.turns = [
    {
      ...first,
      turnId: "sent",
      authorMemberId: "one",
      startedByMemberId: "one",
      text: "My message",
      status: "completed",
      requests: [],
    },
    first,
    {
      ...first,
      turnId: "queued",
      authorMemberId: "one",
      startedByMemberId: "one",
      text: "Not sent",
      status: "queued",
      requests: [],
    },
  ];
  go(active);
  const input = screen.getByRole("textbox");
  const up = () => fireEvent.keyDown(input, { key: "ArrowUp", code: "ArrowUp" });
  up();
  expect(input.textContent).toBe("My message");
  up();
  expect(input.textContent).toBe("My message");
  fireEvent.keyDown(input, { key: "ArrowDown", code: "ArrowDown" });
  expect(input.textContent).toBe("");
  writeDraft(input, "In progress");
  up();
  expect(input.textContent).toBe("In progress");
  expect(connection.command).not.toHaveBeenCalled();
});

it("adds a file and selected lines to the originating shared draft without sending or writing personal state", async () => {
  const { api, connection, session, go, openTab } = renderWorkspace("one", "collaborate");
  go(active, true);
  writeDraft(document.querySelector<HTMLElement>(".composer-editor")!, "Review");
  const file = await screen.findByRole("treeitem", { name: "notes.md" });
  fireEvent.contextMenu(file);
  const items = vi.mocked(api.overlays.menu).mock.calls.at(-1)?.[1];
  const action = items?.find((item) => item.label === "Add to chat");
  expect(action?.run).toBeTypeOf("function");
  act(() => action?.run?.());
  expect(session.drafts.getState()[active]?.text.trim()).toBe("Review @notes.md");
  fireEvent.click(file);
  const key = openTab.mock.calls.at(-1)?.[0];
  go(key);
  const send = teamFileHandoff(api, key, session);
  act(() => send?.("notes.md", { fromLine: 3, toLine: 4, text: "First\nSecond" }));
  expect(openTab).toHaveBeenLastCalledWith(active, { dest: "workbench" });
  expect(session.drafts.getState()[active]?.text).toContain("@notes.md:3-4\n\n> First\n> Second");
  expect(api.ui.getState().drafts[active]).toBeUndefined();
  expect(connection.command).not.toHaveBeenCalled();
  const previous = session.drafts.getState();
  act(() => teamDirectoryFor(api).disconnect("id"));
  act(() => action?.run?.());
  expect(session.drafts.getState()).toBe(previous);
});

it("keeps references from drag and drop inside their original workspace and grant", () => {
  const { session, connection, api } = renderWorkspace("one", "collaborate");
  const input = screen.getByRole("textbox");
  const drop = (key: string) =>
    fireEvent.drop(input, {
      dataTransfer: {
        types: ["application/x-ramulus-tab", "text/plain"],
        getData: (t: string) => (t === "application/x-ramulus-tab" ? key : "private"),
      },
    });
  const ref = teamTab("id", "w", "~ref");
  const other = teamTab("id", "design", "~other");
  session.paths.set(ref, "my notes.md");
  session.paths.set(other, "private.md");
  drop(other);
  drop("file:w:private.md");
  drop(teamTab("id", "w", "~stale"));
  expect(input.textContent).toBe("");
  drop(ref);
  expect(session.drafts.getState()[active]?.text.trim()).toBe('@"my notes.md"');
  expect(api.ui.getState().drafts[active]).toBeUndefined();
  expect(connection.command).not.toHaveBeenCalled();
});

it("renders shared Markdown with source controls but no active links, remote media or save", async () => {
  const { session, connection, go, api } = renderWorkspace("one", "read");
  const file = teamTab("id", "w", "~doc");
  session.paths.set(file, "guide.md");
  vi.mocked(connection.files).mockResolvedValueOnce({
    text: "# Check the guide\n\n[External](https://example.org) ![icon](https://example.org/icon.png)",
    entries: [],
  });
  go(file);
  const heading = await screen.findByText("Check the guide");
  expect(heading.closest(".file-preview .preview-document .doc-content-body")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: api.t("preview.find") }));
  expect(document.querySelector(".doc-viewer .preview-search-box input")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: api.t("file.actions") }));
  const labels = vi
    .mocked(api.overlays.menu)
    .mock.calls.at(-1)?.[1]
    .map((item) => item.label);
  expect(labels).toContain(api.t("file.reload"));
  expect(labels).toContain(api.t("file.copyContent"));
  expect(labels).not.toContain(api.t("file.save"));
  expect(labels).not.toContain(api.t("sel.addToChat"));
  expect(screen.getByRole("button", { name: "Source" })).toBeTruthy();
  expect(document.querySelector(".preview-document a[href],.preview-document img[src],.fv-save")).toBeNull();
  go(active);
  go(file);
  expect(screen.getByText("Check the guide")).toBeTruthy();
  expect(connection.files).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: api.t("file.actions") }));
  const reload = vi
    .mocked(api.overlays.menu)
    .mock.calls.at(-1)?.[1]
    .find((item) => item.label === api.t("file.reload"));
  vi.mocked(connection.files).mockResolvedValueOnce({ text: "# Revised guide", entries: [] });
  act(() => reload?.run?.());
  expect(await screen.findByText("Revised guide")).toBeTruthy();
  expect(connection.files).toHaveBeenCalledTimes(2);
  act(() => teamDirectoryFor(api).disconnect("id"));
  expect(screen.queryByText("Revised guide")).toBeNull();
});

it("searches granted messages and files from the palette without querying personal history or files", async () => {
  const { session, api, connection } = renderWorkspace("one", "collaborate");
  cleanup();
  session.view.threads[0]!.turns[0]!.reply = "Release checklist";
  const { ui } = api;
  const i18n = createI18n("en");
  const base = createFixtureClient({ script: false, latencyMs: 0 });
  const search = vi.fn();
  const store = createHostStore({
    ...base,
    history: { sessions: vi.fn(), search, exportSession: vi.fn(), status: vi.fn(), reindex: vi.fn() },
  });
  const open = vi.fn();
  let focus = active;
  function Harness({ mode }: { mode: "command" | "file" }) {
    const overlays = useOverlays();
    const dest = workbenchDest();
    const shell = createShellApi({
      host: store,
      ui,
      overlays,
      platform: webPlatform(),
      dests: {
        workbench: dest,
        computer: dest,
        history: dest,
        plans: dest,
        spec: dest,
        library: dest,
        magpie: dest,
        plugins: pluginsDestination,
        companion: dest,
      },
      t: api.t,
      actions: createWorkbenchActions,
    });
    return (
      <ShellContext.Provider value={{ ...shell, activeKey: () => focus, openTab: open }}>
        <Palette mode={mode} />
      </ShellContext.Provider>
    );
  }
  const page = (mode: "file" | "command") => (
    <I18nProvider i18n={i18n}>
      <UiContext.Provider value={ui}>
        <HostProvider store={store}>
          <OverlayProvider>
            <Harness key={mode} mode={mode} />
          </OverlayProvider>
        </HostProvider>
      </UiContext.Provider>
    </I18nProvider>
  );
  const { rerender } = render(page("command"));
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "checklist" } });
  fireEvent.click(await screen.findByText("Release checklist"));
  expect(open).toHaveBeenCalledWith(active, { dest: "workbench" });
  expect(consumeConversationJump(active)?.query).toBe("checklist");
  focus = "agent:personal";
  act(() => ui.getState().set(() => ({ palettePaneId: "other" })));
  expect((screen.getByRole("combobox") as HTMLInputElement).value).toBe("");
  focus = active;
  act(() => ui.getState().set(() => ({ palettePaneId: null })));
  rerender(page("file"));
  fireEvent.click(await screen.findByText("notes.md"));
  const ref = open.mock.calls.at(-1)?.[0];
  expect(ref).toMatch(/^team:id:w:~/);
  expect(session.paths.get(ref)).toBe("notes.md");
  expect(connection.files).toHaveBeenCalledTimes(1);
  expect(search).not.toHaveBeenCalled();
  act(() => teamDirectoryFor(api).disconnect("id"));
  expect(screen.queryByText("notes.md")).toBeNull();
});

it("uses the pane's standard New chat and Open file actions, including keyboard hints", () => {
  const { api, session } = renderWorkspace("one", "collaborate");
  api.group = () => createGroup([active], "shared");
  api.openPalette = vi.fn();
  api.actions = createWorkbenchActions(api);
  const spy = vi.spyOn(api.actions, "newAgent");
  const menu = () => workbenchDest().tabs?.newTabItems?.(api, "shared") ?? [];
  const items = menu();
  expect(items.map((item) => item.label)).toEqual([api.t("wb.newAgent"), api.t("wb.openFile")]);
  expect(items.every((item) => item.kbd)).toBe(true);
  items[0]?.run?.();
  expect(spy).toHaveBeenCalledWith(undefined, { paneId: "shared" });
  expect(api.openTab).toHaveBeenCalledWith(draftKey, { dest: "workbench", paneId: "shared" });
  items[1]?.run?.();
  expect(api.openPalette).toHaveBeenCalledWith("file", { paneId: "shared" });
  session.view.level = "read";
  expect(menu().map((item) => item.label)).toEqual([api.t("wb.openFile")]);
});

it("keeps the request summary visible when the Host supplies no permitted answers", () => {
  const { session, go, api } = renderWorkspace("two", "collaborate");
  const request = session.view.threads[0]!.turns[0]!.requests[0]!;
  if (request.kind !== "permission") throw Error("expected approval");
  request.options = [];
  go(active);
  const card = document.querySelector(".approval-card");
  expect(card?.textContent).toContain("Check permissions");
  expect(card?.textContent).toContain(api.t("team.blocked"));
  expect(card?.querySelector("button.btn")).toBeNull();
});

it("shares one text read across panes and drops it on a new grant", async () => {
  const { api, connection, session } = renderWorkspace("one", "read");
  cleanup();
  const file = teamTab("id", "w", "~same");
  session.paths.set(file, "guide.md");
  vi.mocked(connection.files)
    .mockResolvedValueOnce({ text: "# First grant", entries: [] })
    .mockResolvedValueOnce({ text: "# Next grant", entries: [] });
  render(
    <I18nProvider i18n={createI18n("en")}>
      <ShellContext.Provider value={api}>
        <UiContext.Provider value={api.ui}>
          <TeamTab tabKey={file} />
          <TeamTab tabKey={file} />
        </UiContext.Provider>
      </ShellContext.Provider>
    </I18nProvider>,
  );
  await waitFor(() => expect(screen.getAllByText("First grant")).toHaveLength(2));
  expect(connection.files).toHaveBeenCalledTimes(1);
  const next = {
    ...session,
    ...createTeamViewState(),
    view: { ...session.view, sharingRevision: session.view.sharingRevision + 1 },
  };
  next.paths.set(file, "guide.md");
  act(() => teamDirectoryFor(api).store.setState((rows) => rows.map((row) => ({ ...row, session: next })), true));
  expect(screen.queryByText("First grant")).toBeNull();
  await waitFor(() => expect(screen.getAllByText("Next grant")).toHaveLength(2));
  expect(connection.files).toHaveBeenCalledTimes(2);
});

it("keeps team editor conflicts in the original tab and overwrites only the reviewed version", async () => {
  const { session, connection, go, api } = renderWorkspace("one", "collaborate");
  session.view.capabilities = { tree: true, changes: true, gitDiff: false, fileWrite: true };
  const key = teamTab("id", "w", "~notes");
  session.paths.set(key, "notes.md");
  vi.mocked(connection.files).mockResolvedValue({ text: "first", size: 5, version: "v1", entries: [] });
  const disk = { path: "notes.md", truncated: false, text: "another", size: 7, version: "v2" };
  vi.mocked(connection.writeFile)
    .mockRejectedValueOnce(new FileConflictError("conflict", disk))
    .mockResolvedValue({ ...disk, text: "draft", size: 5, version: "v3" });
  try {
    go(key);
    await waitFor(() => expect(document.querySelector(".file-preview .preview-mode")).toBeTruthy());
    act(() => setFileDraftByKey(key, "draft"));
    go(active);
    go(key);
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));
    expect(connection.writeFile).toHaveBeenCalledWith("w", "notes.md", "draft", { expectedVersion: "v1" });
    fireEvent.click(await screen.findByRole("button", { name: "Overwrite disk" }));
    await waitFor(() =>
      expect(connection.writeFile).toHaveBeenLastCalledWith("w", "notes.md", "draft", { expectedVersion: "v2" }),
    );
    await waitFor(() => expect(api.overlays.toast).toHaveBeenCalled());
    expect(session.resources.peek(`file:${key}`)?.data).toMatchObject({ text: "draft", version: "v3" });
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  } finally {
    act(() => clearFileSession(key));
  }
});

it("closes the portal for an open image when access to the shared conversation ends", async () => {
  const { session, api } = renderWorkspace("one", "collaborate");
  act(() =>
    session.drafts.setState({
      [active]: {
        text: "",
        materials: [
          {
            id: "draft-image",
            kind: "image",
            name: "mock.png",
            size: 1,
            mime: "image/png",
            localUrl: "data:image/png;base64,iVBORw0KGgo=",
            status: "ready",
          },
        ],
      },
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "mock.png" }));
  await waitFor(() => expect(document.querySelector(".img-lb-close")).toBeTruthy(), { timeout: 5000 });
  act(() => teamDirectoryFor(api).disconnect("id"));
  expect(document.querySelector(".img-lb-close")).toBeNull();
  expect(document.querySelector(".team-conv")).toBeNull();
});

it("uses composer uploads, keeps an attachment across tabs and sends only the signed reference", async () => {
  const { session, connection, go } = renderWorkspace("one", "collaborate");
  expect(document.querySelector(".rm-file-input")).toBeNull();
  session.view.capabilities = { tree: true, changes: true, gitDiff: false, attachments: true };
  const ref = {
    kind: "file" as const,
    id: "att",
    name: "review.txt",
    size: 5,
    mime: "text/plain",
    sha256: "0".repeat(64),
  };
  vi.mocked(connection.uploadAttachment).mockResolvedValue(ref);
  go(active);
  const file = new File(["hello"], ref.name, { type: ref.mime });
  const composer = screen.getByRole("textbox").closest(".composer")!;
  fireEvent.drop(composer, { dataTransfer: { types: ["Files"], files: [file], getData: () => "" } });
  await waitFor(() => expect(document.querySelector('.draft-material[data-status="ready"]')).toBeTruthy());
  expect(connection.uploadAttachment).toHaveBeenCalledWith(
    "w",
    expect.objectContaining({ name: ref.name, data: file }),
    expect.anything(),
  );
  go(draftKey);
  expect(screen.queryByText(ref.name)).toBeNull();
  go(active);
  expect(screen.getByText(ref.name)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Queue" }));
  await waitFor(() =>
    expect(connection.command).toHaveBeenCalledWith(
      { type: "agent.send", threadId: "thread", text: "", attachmentIds: [ref.id] },
      expect.any(String),
    ),
  );
  expect(session.drafts.getState()[active]?.materials).toBeUndefined();
  expect(session.uploads.size).toBe(0);
  session.view.threads[0]!.turns[0]!.attachments = [ref];
  go(active);
  expect(document.querySelector(".message-material-chips")?.textContent).toContain(ref.name);
});
