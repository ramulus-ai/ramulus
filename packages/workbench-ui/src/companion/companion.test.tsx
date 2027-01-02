// @vitest-environment happy-dom
// Comprehensive Companion v2.0 UI integration tests:
// CompanionAvatar SVG engine, Unified Marketplace (fuzzy search, categories, icons, preflight/conflict, install, export, drag-drop),
// Plans All/Workbench/Companion source filter, Companion list, right sidebar panel,
// Outbox & silent reconnect grace, CompanionStream virtualizer & published progress, and Settings registry boundaries.
import type { CompanionLocalDraft, CompanionOutboxItem } from "@ramulus/client";
import { CommandOutcomeUnknownError, cacheScopeKey, createHostStore, SILENT_RECONNECT_GRACE_MS } from "@ramulus/client";
import { COMPANION_ACCESSORIES, COMPANION_SPECIES } from "@ramulus/companion";
import {
  CompanionPublicMessage,
  type CompanionStreamPhase,
  type CompanionTurn,
  companionFsWorkspaceId,
  DEFAULT_COMPANION_APPEARANCE,
  DEFAULT_COMPANION_PERSONA,
} from "@ramulus/core";
import { createI18n, translate } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { companionDestination } from "../destinations/companion.tsx";
import { plansDestination } from "../destinations/plans.tsx";
import { createFixtureClient, createFixtureState, type FixtureClient } from "../fixtures/index.ts";
import { HostProvider, useHostTree } from "../host.tsx";
import { I18nProvider, type T } from "../i18n.tsx";
import { isSettingPageId, searchSettings } from "../settings/registry.ts";
import type { ShellApi } from "../shell/api.ts";
import { FormTierContext, ShellContext, TabVisibilityContext } from "../shell/context.ts";
import { buildDeviceEnvironment, DeviceEnvironmentContext } from "../shell/environment.ts";
import { primaryModifier } from "../shell/navigation.test-support.ts";
import { TAB_DRAG_TYPE } from "../shell/TreeRow.tsx";
import { createGroup } from "../state/layout.ts";
import { defaultShortcutPrefs, setShortcutChords } from "../state/shortcuts.ts";
import { createUiStore, UiContext, useUi } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { takePreloadLine } from "../workbench/model/file-sessions.ts";
import { mediaUrlPool } from "../workbench/rich/media-pool.ts";
import { compactActivity } from "./CompanionActivityLabel.tsx";
import { CompanionAvatar } from "./CompanionAvatar.tsx";
import { CompanionCapabilitiesView } from "./CompanionCapabilitiesView.tsx";
import { CompanionComposer } from "./CompanionComposer.tsx";
import { CompanionDelegationCard } from "./CompanionDelegationCard.tsx";
import { CompanionList } from "./CompanionList.tsx";
import { CompanionMattersView, matterBody } from "./CompanionMattersView.tsx";
import { CompanionPanel } from "./CompanionPanel.tsx";
import { CompanionPatBubble } from "./CompanionPatBubble.tsx";
import { CompanionSettingsView } from "./CompanionSettingsView.tsx";
import { CompanionStream } from "./CompanionStream.tsx";
import { CompanionTalkCapsule } from "./CompanionTalkCapsule.tsx";
import { CompanionTriggersView } from "./CompanionTriggersView.tsx";
import { CompanionTurnDetailView } from "./CompanionTurnDetailView.tsx";
import { CompanionWorkAvatar } from "./CompanionWorkAvatar.tsx";
import { CompanionWorkspaceMemoryView } from "./CompanionWorkspaceMemoryView.tsx";
import { editCompanionDraft } from "./companion-draft.ts";
import { nextDefault } from "./companion-lifecycle.tsx";
import { createTailMotion } from "./companion-tail-motion.ts";
import { normalizeCompanionTraceEntries } from "./companion-trace.ts";
import {
  companionOpening,
  companionProgressLabel,
  companionReplyKey,
  findCompanionMessageMatches,
} from "./companion-transcript.ts";
import {
  foregroundCompanionTurn,
  resolveCompanionDisplayStatus,
  resolveForegroundPhase,
  turnActionKey,
  workerDisplayStatus,
} from "./display-status.ts";
import { MobileCompanionHeader } from "./MobileCompanionHeader.tsx";
import {
  useCompanionActions,
  useCompanionPendingQuestions,
  useCompanionStream,
  useCompanionTurns,
  useCompanionVoice,
} from "./use-companion.ts";

const disposers: (() => void)[] = [];

afterEach(() => {
  cleanup();
  localStorage.clear();
  while (disposers.length) disposers.pop()?.();
});

function mountWithShell(
  renderBody: (ctx: {
    host: ReturnType<typeof createHostStore>;
    ui: ReturnType<typeof createUiStore>;
    api: ShellApi;
  }) => ReactNode,
  locale: "en" | "zh-CN" = "zh-CN",
  prepare?: (fixture: FixtureClient) => void,
) {
  const fixture = createFixtureClient({ latencyMs: 0, script: false });
  prepare?.(fixture);
  const host = createHostStore(fixture, { reconnectDelayMs: 50, treeCacheKey: null });
  host.start();
  const ui = createUiStore(null);
  ui.getState().set((s) => ({ prefs: { ...s.prefs, locale }, companionPreviewAccepted: true }));
  const i18n = createI18n(locale);
  const openTab = vi.fn();
  const setRtab = vi.fn();
  const setRight = vi.fn();
  const go = vi.fn();
  const openSettings = vi.fn();
  const openExternal = vi.fn();

  function Inner() {
    const overlays = useOverlays();
    const api = {
      host,
      ui,
      overlays,
      t: (key: never, values?: never) => translate(i18n, key, values),
      platform: { kind: "web", openExternal },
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
      openSettings,
      activeKey: () => "plans:overview",
      group: () => createGroup([]),
      dests: { workbench: {}, companion: companionDestination },
    } as unknown as ShellApi;
    return (
      <ShellContext.Provider value={api}>
        <FormTierContext.Provider value="wide">{renderBody({ host, ui, api })}</FormTierContext.Provider>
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

  return { ...utils, host, ui, fixture, go, openTab, openExternal, setRight, setRtab, openSettings };
}

describe("Companion memory", () => {
  const companionId = "companion-ramulus";

  it("does not fetch or count legacy proposals in Overview, while keeping permissions, questions and delegation", async () => {
    function Overview() {
      const count = companionDestination.right!.useCount!("overview");
      return (
        <>
          <output>{count}</output>
          <CompanionPanel tab="overview" />
        </>
      );
    }
    const ctx = mountWithShell(
      () => <Overview />,
      "en",
      (fixture) => {
        vi.spyOn(fixture.companion!, "memory");
        vi.spyOn(fixture.companion!, "permissions").mockResolvedValue([
          {
            requestId: "approval",
            companionId,
            turnId: "pt-ram-1",
            action: "Write file",
            detail: null,
            toolName: null,
            command: null,
            allowAlways: false,
            createdAt: 1,
          },
        ]);
      },
    );
    const needs = await screen.findByRole("region", { name: "Needs you" });
    await act(async () => {
      await ctx.host.loadCompanionMessages!(companionId);
    });
    await within(needs).findByText("审阅发布前中英文文档对齐");
    expect(within(needs).getByText(/w-renderer/)).toBeTruthy();
    expect(within(needs).getByText("Allow once")).toBeTruthy();
    expect(ctx.fixture.companion!.memory).not.toHaveBeenCalled();
    const before = ctx.container.querySelector("output")!.textContent;
    await act(async () => {
      const old = await ctx.host.loadCompanionHotMemory!(companionId);
      expect(old?.pendingConflicts).toHaveLength(1);
    });
    expect(ctx.container.querySelector("output")!.textContent).toBe(before);
    await within(needs).findByText("Tablet ARM64 E2E 超时排查");
    expect(within(needs).getByText("4 items need your attention")).toBeTruthy();
    expect(ctx.container.textContent).not.toMatch(/Memory needs confirmation|发布窗口规则存在冲突/);
    const link = screen.getByRole("button", { name: "Memory" });
    expect(link.textContent).toBe("Memory");
  });

  it("stages dropped and picked files locally, cancels without uploading and submits one reviewed message", async () => {
    const ctx = mountWithShell(() => <CompanionWorkspaceMemoryView />, "en");
    await screen.findByText("发布窗口约定");
    fireEvent.click(screen.getByText("More actions").closest("summary")!);
    const area = screen.getByRole("region", { name: "Send files to Companion" });
    const input = area.querySelector("input")!;
    const fileA = new File(["draft"], "report.txt", { type: "text/plain" });
    const fileB = new File(["private"], "notes.txt", { type: "text/plain" });
    const upload = vi.spyOn(ctx.fixture.companion!, "uploadAttachment");
    const outbox = vi.spyOn(ctx.host, "sendCompanionOutbox");
    const command = vi.spyOn(ctx.fixture, "command");
    const stage = () => {
      fireEvent.drop(area.querySelector(".companion-dropzone")!, { dataTransfer: { files: [fileA] } });
      fireEvent.change(input, { target: { files: [fileB] } });
    };
    stage();
    expect(area.textContent).toContain("Ramulus");
    expect(area.textContent).toContain("report.txt");
    expect(area.textContent).toContain("notes.txt");
    fireEvent.click(within(area).getByText("Cancel"));
    expect(area.textContent).not.toContain("notes.txt");
    expect(upload).not.toHaveBeenCalled();
    expect(outbox).not.toHaveBeenCalled();
    stage();
    const send = within(area).getByRole("button", { name: "Send" });
    fireEvent.click(send);
    fireEvent.click(send);
    await within(area).findByText("Files sent to Ramulus");
    expect(outbox).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls.map(([id, payload]) => [id, payload.name])).toEqual([
      [companionId, "report.txt"],
      [companionId, "notes.txt"],
    ]);
    const sends = command.mock.calls.filter(([type]) => type === "companion.send");
    expect(sends).toHaveLength(1);
    expect(sends[0]?.[1]).toMatchObject({
      companionId,
      mode: "steer",
      attachments: [{ name: "report.txt" }, { name: "notes.txt" }],
    });
  });

  it("keeps the full selection when it exceeds the limit or cannot enter the outbox", async () => {
    const ctx = mountWithShell(() => <CompanionWorkspaceMemoryView />, "en");
    await screen.findByText("发布窗口约定");
    fireEvent.click(screen.getByText("More actions").closest("summary")!);
    const area = screen.getByRole("region", { name: "Send files to Companion" });
    const upload = vi.spyOn(ctx.fixture.companion!, "uploadAttachment");
    const outbox = vi.spyOn(ctx.host, "sendCompanionOutbox").mockRejectedValueOnce(new Error("Offline"));
    const files = Array.from({ length: 17 }, (_, i) => new File(["draft"], `report-${i}.txt`));
    fireEvent.drop(within(area).getByRole("button", { name: "Choose file" }), { dataTransfer: { files } });
    const send = within(area).getByRole("button", { name: "Send" });
    expect(send.matches(":disabled")).toBe(true);
    expect(area.textContent).toContain("16 files");
    expect(area.textContent).toContain("report-16.txt");
    expect(outbox).not.toHaveBeenCalled();
    fireEvent.click(within(area).getByLabelText(/report-16\.txt/));
    fireEvent.click(send);
    await within(area).findByRole("status");
    expect(area.textContent).toContain("report-15.txt");
    expect(upload).not.toHaveBeenCalled();
    expect(outbox).toHaveBeenCalledTimes(1);
    fireEvent.click(within(area).getByText("Cancel"));
    expect(within(area).queryByRole("status")).toBeNull();
  });

  it("keeps a failed attachment batch together in the chat outbox and never sends a partial message", async () => {
    const ctx = mountWithShell(() => <CompanionWorkspaceMemoryView />, "en");
    await screen.findByText("发布窗口约定");
    fireEvent.click(screen.getByText("More actions").closest("summary")!);
    const area = screen.getByRole("region", { name: "Send files to Companion" });
    const command = vi.spyOn(ctx.fixture, "command");
    const client = ctx.fixture.companion!;
    const uploadFile = client.uploadAttachment.bind(client);
    const upload = vi
      .spyOn(client, "uploadAttachment")
      .mockImplementationOnce(uploadFile)
      .mockRejectedValueOnce(new Error("Upload failed"));
    const files = ["a.txt", "b.txt", "c.txt"].map((name) => new File(["x"], name));
    fireEvent.change(area.querySelector("input")!, { target: { files } });
    fireEvent.click(within(area).getByLabelText(/c\.txt/));
    fireEvent.click(within(area).getByText("Send"));
    await within(area).findByText("View in chat");
    expect(upload).toHaveBeenCalledTimes(2);
    expect(command.mock.calls.some(([type]) => type === "companion.send")).toBe(false);
    const item = ctx.host.getState().companionOutbox?.[companionId]?.[0];
    expect(item).toMatchObject({ status: "rejected", errorCode: "attachment_upload" });
    await act(async () => {
      await ctx.host.retryCompanionOutboxItem!(companionId, item!.commandId, { resubmitRejected: true });
    });
    expect(upload.mock.calls.map(([, payload]) => payload.name)).toEqual(["a.txt", "b.txt", "b.txt"]);
    expect(command.mock.calls.filter(([type]) => type === "companion.send")).toHaveLength(1);
  });

  const month = "memory/.archive/2026-11.md";
  const version = "sha256:0123456789abcdef01234567";
  const archiveText =
    "# Memory Archive (2026-11)\n\n## Voice\n_source: `memory/voice.md`_\n\nBe brief\n\n## Meeting\n_source: `memory/meeting.md`_\n\nFriday\nOlder budget\n";
  function memoryFixture(fixture: FixtureClient) {
    return vi.spyOn(fixture.companion!, "files").mockImplementation(async (_id, path = "") => {
      const text =
        path === month
          ? archiveText
          : path.endsWith("release-policy.md")
            ? `First line\nMonthly budget\n${"x".repeat(3000)}end marker`
            : "Other";
      return { kind: "file", path, file: { path, text, size: text.length, version, truncated: false } };
    });
  }

  it("searches second lines, long tails and individual archived notes together without a read per keystroke", async () => {
    const ctx = mountWithShell(() => <CompanionWorkspaceMemoryView />, "en", memoryFixture);
    await screen.findByText("发布窗口约定");
    const files = ctx.fixture.companion!.files;
    expect(files).not.toHaveBeenCalled();
    const search = (value: string) => fireEvent.change(screen.getByRole("searchbox"), { target: { value } });
    search("budget");
    await screen.findByText(/Monthly budget/);
    const archived = screen.getByRole("article", { name: "Meeting" });
    expect(archived.textContent).toContain("Older budget");
    expect(archived.textContent).not.toContain("_source");
    fireEvent.click(within(archived).getByRole("button", { name: "Open file" }));
    expect(takePreloadLine(companionFsWorkspaceId(companionId), month)?.line).toBe(12);
    expect(screen.queryByRole("article", { name: "Voice" })).toBeNull();
    expect(files).toHaveBeenCalledTimes(3);
    search("end marker");
    expect(screen.getByText(/end marker/).textContent!.length).toBeLessThan(140);
    search("absent");
    expect(screen.getByText(/No matches in current or archived/)).toBeTruthy();
    expect(files).toHaveBeenCalledTimes(3);
  });

  it("does not present incomplete searches as empty or let an unparsed archive be forgotten", async () => {
    const ctx = mountWithShell(
      () => <CompanionWorkspaceMemoryView />,
      "en",
      (fixture) => {
        memoryFixture(fixture).mockRejectedValue(new Error("Offline"));
      },
    );
    await screen.findByText("发布窗口约定");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "unavailable" } });
    await screen.findByText(/Results may be incomplete/);
    expect(screen.queryByText(/No matches/)).toBeNull();
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "" } });
    fireEvent.click(screen.getByText("Archived"));
    await screen.findByText(/Results may be incomplete/);
    expect(screen.queryByText("Forget")).toBeNull();
    expect(ctx.fixture.companion!.files).toHaveBeenCalled();
  });

  it("confirms only the selected archive entry and binds undo to its own receipt", async () => {
    const ctx = mountWithShell(() => <CompanionWorkspaceMemoryView />, "en", memoryFixture);
    await screen.findByText("发布窗口约定");
    fireEvent.click(screen.getByText("Archived"));
    const note = await screen.findByRole("article", { name: "Meeting" });
    expect(screen.getByRole("article", { name: "Voice" })).toBeTruthy();
    const command = vi.spyOn(ctx.host, "command").mockResolvedValueOnce({
      status: "accepted",
      commandId: "deleted",
      at: 2,
      error: null,
      result: { runId: "only-this-change" },
    });
    fireEvent.click(within(note).getByText("Forget"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Meeting");
    expect(dialog.textContent).toContain("Friday");
    expect(dialog.textContent).toContain("2 archived notes");
    expect(dialog.textContent).toContain("Version history");
    expect(command).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByText("Forget"));
    fireEvent.click(await screen.findByText("Undo"));
    expect(command.mock.calls[0]?.slice(0, 2)).toEqual([
      "companion.memory.delete",
      { companionId, relPath: `${month}#entry-1@${version}` },
    ]);
    const restore = await screen.findByRole("dialog", { name: "Restore the previous version?" });
    expect(restore.textContent).toContain(month);
    expect(restore.textContent).toContain("Only “Meeting”");
    expect(restore.textContent).toContain("Other notes stay as they are");
    fireEvent.click(within(restore).getByText("Restore"));
    await waitFor(() =>
      expect(command.mock.calls[1]?.slice(0, 2)).toEqual([
        "companion.memory.rollback",
        { companionId, runId: "only-this-change" },
      ]),
    );
  });

  it("explains single-note recovery in version history after the Undo toast is gone", async () => {
    mountWithShell(
      () => <CompanionWorkspaceMemoryView />,
      "en",
      (fixture) => {
        const client = fixture.companion!;
        const memory = client.memory.bind(client);
        vi.spyOn(client, "memory").mockImplementation(async (id) => {
          const data = await memory(id);
          return {
            ...data,
            recentRuns: data.recentRuns.map((run) => ({
              ...run,
              restoreScope: "archive_entry" as const,
              changedFiles: [month],
            })),
          };
        });
      },
    );
    const history = (await screen.findByText("Version history")).closest("details")!;
    fireEvent.click(history.querySelector("summary")!);
    expect(within(history).getByText("Forgot one archived note")).toBeTruthy();
    fireEvent.click(within(history).getByText("Restore"));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("Only the forgotten note");
    expect(dialog.textContent).toContain(month);
    expect(dialog.textContent).toContain("Other notes stay as they are");
  });

  it("shows active notes first, keeps legacy proposals out of history and restores an applied snapshot", async () => {
    const ctx = mountWithShell(
      () => <CompanionWorkspaceMemoryView />,
      "en",
      (fixture) => {
        vi.spyOn(fixture.companion!, "memory");
      },
    );
    const note = await screen.findByRole("article", { name: "发布窗口约定" });
    expect(note.textContent).toContain("周五晚间");
    expect(note.textContent).not.toMatch(/release-policy\.md|9×|\d+ B/);
    expect(ctx.container.textContent).not.toMatch(/发布窗口规则存在冲突|需确认后再覆盖|needs_confirmation|Hot memory/);
    expect(screen.queryByText(/Memory Archive/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Archived" }));
    expect(screen.getByText(/Memory Archive/)).toBeTruthy();
    expect(screen.queryByText("发布窗口约定")).toBeNull();
    expect(ctx.fixture.companion!.memory).toHaveBeenCalledTimes(1);
    const history = screen.getByText("Version history").closest("details")!;
    expect(history.open).toBe(false);
    fireEvent.click(history.querySelector("summary")!);
    const command = vi.spyOn(ctx.host, "command");
    fireEvent.click(within(history).getByText("Restore"));
    await screen.findByText("Restore the previous version?");
    expect(command).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("dialog")).getByText("Restore"));
    await waitFor(() => expect(screen.queryByText("Version history")).toBeNull());
    expect(command.mock.calls[0]?.slice(0, 2)).toEqual([
      "companion.memory.rollback",
      { companionId, runId: "mrun-ram-silent-1" },
    ]);
  });

  it("recovers after a failed read without listing empty core templates or credential previews", async () => {
    const ctx = mountWithShell(
      () => <CompanionWorkspaceMemoryView />,
      "en",
      (fixture) => {
        const client = fixture.companion!;
        const memory = client.memory.bind(client);
        vi.spyOn(client, "memory")
          .mockRejectedValueOnce(new Error("Failed to fetch"))
          .mockImplementationOnce(async (id) => {
            const data = await memory(id);
            const core = data.files.find((file) => file.tier === "hot")!;
            return {
              ...data,
              hotContent: "# Memory\n## Topics\n- [Example](memory/example.md) — Sample",
              files: [core],
            };
          })
          .mockImplementationOnce(async (id) => {
            const data = await memory(id);
            const note = data.files.find((file) => file.tier === "warm")!;
            return {
              ...data,
              files: [{ ...note, secretWarning: "redacted", title: "Private title", summary: "Private preview" }],
            };
          });
      },
    );
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await screen.findByText(/Try saying/);
    expect(screen.queryByRole("article")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByRole("article", { name: "This note may contain credentials" });
    expect(ctx.container.textContent).not.toMatch(/Private title|Private preview/);
    const read = vi.spyOn(ctx.fixture.companion!, "files");
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Private" } });
    await screen.findByText(/Results may be incomplete/);
    expect(ctx.container.textContent).not.toMatch(/Private title|Private preview|No matches/);
    expect(read).not.toHaveBeenCalled();
  });

  it("edits just the core preferences and leaves the topic index intact", async () => {
    const ctx = mountWithShell(() => <CompanionWorkspaceMemoryView />, "en");
    const note = await screen.findByRole("article", { name: "Core preferences" });
    expect(note.textContent).toContain("回复直接给结论");
    expect(note.textContent).not.toContain("release-policy.md");
    fireEvent.click(within(note).getByRole("button", { name: "Edit" }));
    const content = await screen.findByRole("textbox", { name: "Content" });
    expect((content as HTMLTextAreaElement).value).toContain("09:00");
    expect((content as HTMLTextAreaElement).value).not.toMatch(/##|\.md/);
    fireEvent.change(content, { target: { value: "- Brief replies" } });
    const command = vi.spyOn(ctx.host, "command");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Memory saved");
    expect(command.mock.calls[0]?.[1]).toMatchObject({
      relPath: "MEMORY.md",
      content: expect.stringMatching(/- Brief replies[\s\S]*memory\/release-policy\.md/),
    });
  });

  it("keeps edits in the dialog until the Host applies them, even after a legacy accepted proposal", async () => {
    const ctx = mountWithShell(() => <CompanionWorkspaceMemoryView />, "en");
    const note = await screen.findByRole("article", { name: "发布窗口约定" });
    fireEvent.click(within(note).getByRole("button", { name: "Edit" }));
    const content = await screen.findByRole("textbox", { name: "Content" });
    expect((content as HTMLTextAreaElement).value).toContain("周五晚间");
    fireEvent.change(screen.getByDisplayValue("发布窗口约定"), { target: { value: "Morning releases" } });
    fireEvent.change(content, { target: { value: "Prefer morning releases." } });
    const command = vi.spyOn(ctx.host, "command").mockResolvedValueOnce({
      commandId: "legacy",
      status: "accepted",
      result: { status: "needs_confirmation", runId: "legacy" },
      error: null,
      at: 1,
    });
    const save = screen.getByRole("button", { name: "Save" });
    fireEvent.click(save);
    expect((await screen.findByRole("alert")).textContent).toContain("wasn’t saved");
    expect(screen.queryByText("Memory saved")).toBeNull();
    expect(screen.getByDisplayValue("Prefer morning releases.")).toBe(content);
    fireEvent.click(save);
    await screen.findByText("Memory saved");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(within(note).getByText("Prefer morning releases.")).toBeTruthy();
    expect(command.mock.calls.map(([type]) => type)).toEqual(["companion.memory.write", "companion.memory.write"]);
    expect(command.mock.calls[1]?.[1]).toMatchObject({
      companionId,
      relPath: "memory/release-policy.md",
      title: "Morning releases",
      indexSummary: "Morning releases",
      pinned: true,
    });
  });

  it("cancels a late editor on tab switch and accepts an unchanged save without refetching", async () => {
    function MemoryTab() {
      const [hidden, setHidden] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setHidden(!hidden)}>
            Switch
          </button>
          <TabVisibilityContext.Provider value={hidden}>
            <CompanionWorkspaceMemoryView />
          </TabVisibilityContext.Provider>
        </>
      );
    }
    const ctx = mountWithShell(() => <MemoryTab />, "en");
    const note = await screen.findByRole("article", { name: "发布窗口约定" });
    const client = ctx.fixture.companion!;
    const file = await client.memoryFile(companionId, "memory/release-policy.md");
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const read = vi.spyOn(client, "memoryFile").mockImplementationOnce(async () => {
      await pending;
      return file;
    });
    const edit = within(note).getByRole("button", { name: "Edit" });
    fireEvent.click(edit);
    fireEvent.click(screen.getByText("Switch"));
    expect(read.mock.calls[0]?.[2]?.aborted).toBe(true);
    await act(async () => finish());
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByText("Switch"));
    await waitFor(() => expect(edit.hasAttribute("disabled")).toBe(false));
    fireEvent.click(edit);
    const save = await screen.findByRole("button", { name: "Save" });
    const memory = vi.spyOn(client, "memory");
    vi.spyOn(ctx.host, "command").mockResolvedValueOnce({
      commandId: "unchanged",
      status: "accepted",
      result: { status: "noop" },
      error: null,
      at: 1,
    });
    fireEvent.click(save);
    await screen.findByText("Memory saved");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(memory).not.toHaveBeenCalled();
  });

  it("shares a manual refresh with an arriving memory revision and reloads same-revision archive changes", async () => {
    let update!: () => void;
    let archive!: () => void;
    const edited = new Promise<void>((resolve) => {
      update = resolve;
    });
    const removed = new Promise<void>((resolve) => {
      archive = resolve;
    });
    const ctx = mountWithShell(
      () => <CompanionWorkspaceMemoryView />,
      "en",
      (fixture) => {
        vi.spyOn(fixture, "observe").mockImplementation(async function* (since, signal, open) {
          open?.();
          await edited;
          yield {
            type: "companion.memory.updated" as const,
            seq: since + 1,
            companionId,
            memoryRevision: "new",
            changedFiles: ["memory/release-policy.md"],
          };
          await removed;
          yield {
            type: "companion.memory.updated" as const,
            seq: since + 2,
            companionId,
            memoryRevision: "new",
            changedFiles: ["memory/.archive/2026-12.md"],
          };
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        });
      },
    );
    await screen.findByRole("article", { name: "发布窗口约定" });
    const current = ctx.host.getState().companionHotMemory![companionId]!.overview!;
    const next = { ...current, memoryRevision: "new" };
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const memory = vi
      .spyOn(ctx.fixture.companion!, "memory")
      .mockImplementationOnce(async () => {
        await pending;
        return next;
      })
      .mockResolvedValue({ ...next, files: next.files.filter((f) => f.tier !== "archive") });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    update();
    await waitFor(() => expect(ctx.host.getState().companionMemoryUpdates?.[companionId]?.archiveChanged).toBe(false));
    await act(async () => finish());
    expect(memory).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Archived" }));
    expect(screen.getByText(/Memory Archive/)).toBeTruthy();
    archive();
    await waitFor(() => expect(screen.queryByText(/Memory Archive/)).toBeNull());
    expect(memory).toHaveBeenCalledTimes(2);
  });

  it("localizes failed saves, keeps the draft and supports adding and forgetting one note", async () => {
    const ctx = mountWithShell(() => <CompanionWorkspaceMemoryView />, "zh-CN");
    await screen.findByText("发布窗口约定");
    fireEvent.click(screen.getByRole("button", { name: "添加记忆" }));
    const content = await screen.findByRole("textbox", { name: "内容" });
    const title = screen.getByRole("textbox", { name: "名称" });
    fireEvent.change(title, { target: { value: "发布窗口约定" } });
    fireEvent.change(content, { target: { value: "简短回答" } });
    const command = vi.spyOn(ctx.host, "command").mockResolvedValueOnce({
      commandId: "rejected",
      status: "rejected",
      result: null,
      error: { code: "secret_rejected", message: "raw warning" },
      at: 1,
    });
    const save = screen.getByRole("button", { name: "保存" });
    fireEvent.click(save);
    expect((await screen.findByRole("alert")).textContent).toContain("已有同名记忆");
    expect(command).not.toHaveBeenCalled();
    fireEvent.change(title, { target: { value: "写作偏好" } });
    fireEvent.click(save);
    await screen.findByText(/请移除密码/);
    expect(screen.getByDisplayValue("简短回答")).toBe(content);
    fireEvent.click(save);
    const note = await screen.findByRole("article", { name: "写作偏好" });
    expect(note.textContent).toContain("简短回答");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(within(note).getByText("遗忘"));
    await screen.findByText("忘记「写作偏好」？");
    expect(command.mock.calls).toHaveLength(2);
    fireEvent.click(within(screen.getByRole("dialog")).getByText("遗忘"));
    await waitFor(() => expect(screen.queryByRole("article", { name: "写作偏好" })).toBeNull());
    expect(screen.getByText("发布窗口约定")).toBeTruthy();
    expect(command.mock.calls[2]?.slice(0, 2)).toEqual([
      "companion.memory.delete",
      { companionId, relPath: "memory/写作偏好.md" },
    ]);
  });
});

it("localizes the default opening without replacing custom greetings or addressing renamed companions as Ramulus", () => {
  const { name, greeting, tone } = DEFAULT_COMPANION_PERSONA;
  expect(companionOpening("en", name, greeting, tone)).toEqual({
    greeting: "Hi, I'm Ramulus. Tell me what you'd like to do whenever you're ready.",
    tone: "Brief, warm",
  });
  expect(companionOpening("zh-TW", name, greeting, "Custom")).toMatchObject({ tone: "Custom" });
  expect(companionOpening("en", "Mimi", greeting, tone).greeting).toBeUndefined();
  expect(companionOpening("en", name, "你好呀", "亲切")).toEqual({ greeting: "你好呀", tone: "亲切" });
});

it("keeps the newly created Companion's own chat while its catalog event is pending", async () => {
  const ctx = mountWithShell(() => null);
  await waitFor(() => expect(ctx.host.getState().companions?.length).toBeGreaterThan(0));
  const state = ctx.host.getState();
  expect(companionDestination.tabs?.seed(state, "just-created")).toEqual(["companion-talk:just-created"]);
  expect(companionDestination.tabs?.fill?.(state, "just-created")).toBe("companion-talk:just-created");
});

describe("Companion first reads", () => {
  function deferredEmptyList() {
    let finish!: () => void;
    const pending = new Promise<never[]>((resolve) => {
      finish = () => resolve([]);
    });
    return { pending, finish };
  }

  it("waits for the saved matter before opening its conversation", async () => {
    const { CompanionTalkView } = await import("./CompanionTalkView.tsx");
    const directory = deferredEmptyList();
    const { host, ui, fixture } = mountWithShell(
      () => <CompanionTalkView />,
      "en",
      (fixture) => {
        const api = fixture.companion!;
        const matters = api.matters.bind(api);
        vi.spyOn(api, "matters").mockImplementation(async (id) => {
          await directory.pending;
          return matters(id);
        });
      },
    );
    const messages = vi.spyOn(host, "loadCompanionMessages");
    act(() =>
      ui.getState().set(() => ({
        dest: "companion",
        companionView: "talk",
        companionTalkTargets: { "companion-ramulus": "release-readiness" },
      })),
    );
    await waitFor(() => expect(fixture.companion!.matters).toHaveBeenCalled());
    expect(screen.queryByText("This matter is unavailable right now.")).toBeNull();
    expect(messages).not.toHaveBeenCalled();
    await act(async () => directory.finish());
    await waitFor(() =>
      expect(messages).toHaveBeenCalledWith("companion-ramulus", expect.objectContaining({ matterId: "mat-release" })),
    );
    expect(messages).toHaveBeenCalledTimes(1);
  });

  it("shows one pending indicator in Overview and offers retry before declaring history empty", async () => {
    const work = deferredEmptyList();
    const { container } = mountWithShell(
      () => <CompanionPanel tab="overview" />,
      "en",
      (fixture) => {
        const client = fixture.companion!;
        vi.spyOn(client, "matters").mockReturnValue(work.pending);
        vi.spyOn(client, "delegations").mockReturnValue(work.pending);
        vi.spyOn(client, "workers").mockReturnValue(work.pending);
        vi.spyOn(client, "turns")
          .mockImplementationOnce(async () => {
            await work.pending;
            throw new Error("offline");
          })
          .mockResolvedValue([]);
      },
    );
    const history = within(await screen.findByRole("region", { name: "Turn history" }));
    expect(history.queryByText("No turns yet.")).toBeNull();
    expect(container.querySelectorAll(".surface-pending")).toHaveLength(1);
    await act(async () => work.finish());
    const retry = await history.findByRole("button", { name: "Retry" });
    expect(history.queryByText("No turns yet.")).toBeNull();
    fireEvent.click(retry);
    await history.findByText("No turns yet.");
    expect(history.queryByRole("alert")).toBeNull();
  });

  it("shares a pending reminder read across the sidebar and page and resolves history independently", async () => {
    const rules = deferredEmptyList();
    const runs = deferredEmptyList();
    const { fixture } = mountWithShell(
      () => (
        <>
          <CompanionPanel tab="memory" />
          <CompanionTriggersView />
        </>
      ),
      "en",
      (fixture) => {
        vi.spyOn(fixture.companion!, "triggers").mockReturnValue(rules.pending);
        vi.spyOn(fixture.companion!, "triggerRuns").mockReturnValue(runs.pending);
      },
    );
    await screen.findByText("Reminder history");
    expect(fixture.companion!.triggers).toHaveBeenCalledTimes(1);
    expect(fixture.companion!.triggerRuns).toHaveBeenCalledTimes(1);
    expect(screen.queryAllByText("No reminders yet")).toHaveLength(0);
    expect(screen.queryByText("All 0 reminders")).toBeNull();
    expect(screen.queryByText("No runs yet.")).toBeNull();
    await act(async () => rules.finish());
    await screen.findByText("All 0 reminders");
    expect(screen.getAllByText("No reminders yet")).toHaveLength(2);
    expect(screen.queryByText("No runs yet.")).toBeNull();
    await act(async () => runs.finish());
    await screen.findByText("No runs yet.");
  });

  it("clears a shared reminder error in the sidebar when the page successfully retries", async () => {
    const first = deferredEmptyList();
    const { container } = mountWithShell(
      () => (
        <>
          <CompanionPanel tab="memory" />
          <CompanionTriggersView />
        </>
      ),
      "en",
      (fixture) => {
        vi.spyOn(fixture.companion!, "triggers")
          .mockImplementationOnce(async () => {
            await first.pending;
            throw new Error("offline");
          })
          .mockResolvedValue([]);
      },
    );
    await screen.findByText("Reminder history");
    await act(async () => first.finish());
    await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(2));
    const header = within(container.querySelector<HTMLElement>(".companion-doc .companion-page-head")!);
    fireEvent.click(header.getByRole("button", { name: "Refresh" }));
    await screen.findByText("All 0 reminders");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("does not report zero artifacts on failure or discard a confirmed empty list during refresh", async () => {
    const first = deferredEmptyList();
    const next = deferredEmptyList();
    const { container, fixture } = mountWithShell(
      () => <CompanionPanel tab="files" />,
      "en",
      (fixture) => {
        vi.spyOn(fixture.companion!, "artifacts")
          .mockImplementationOnce(async () => {
            await first.pending;
            throw new Error("offline");
          })
          .mockResolvedValueOnce([])
          .mockReturnValue(next.pending);
      },
    );
    const tab = await screen.findByRole("button", { name: "Artifacts" });
    await waitFor(() => expect(fixture.companion!.artifacts).toHaveBeenCalled());
    fireEvent.click(tab);
    const pane = within(container.querySelector<HTMLElement>(".companion-artifacts-pane")!);
    expect(pane.queryByText("No artifacts yet")).toBeNull();
    expect(container.querySelector(".companion-artifacts-toolbar .num")?.textContent).toBe("");
    await act(async () => first.finish());
    const retry = await pane.findByRole("button", { name: "Retry" });
    expect(pane.queryByText("No artifacts yet")).toBeNull();
    fireEvent.click(retry);
    await pane.findByText("No artifacts yet");
    const refresh = pane.getByRole("button", { name: "Refresh" });
    await waitFor(() => expect(refresh.hasAttribute("disabled")).toBe(false));
    fireEvent.click(refresh);
    await waitFor(() => expect(fixture.companion!.artifacts).toHaveBeenCalledTimes(3));
    expect(pane.getByText("No artifacts yet")).toBeTruthy();
    await act(async () => next.finish());
  });
});

it("shares warm turn reads across Talk and Overview while retaining explicit refresh", async () => {
  function Reader({ id }: { id: string }) {
    const { refresh } = useCompanionTurns(id);
    return (
      <button type="button" onClick={() => void refresh()}>
        Refresh
      </button>
    );
  }
  function Pair() {
    const [id, setId] = useState("companion-owl");
    return (
      <>
        <button type="button" onClick={() => setId(id === "companion-owl" ? "companion-otter" : "companion-owl")}>
          Switch
        </button>
        <Reader id={id} />
        <Reader id={id} />
      </>
    );
  }
  const reads = vi.fn();
  const ctx = mountWithShell(
    () => <Pair />,
    "en",
    (fixture) => {
      const original = fixture.companion!.turns.bind(fixture.companion);
      fixture.companion!.turns = (id, options) => {
        reads(id);
        return original(id, options);
      };
    },
  );
  await waitFor(() => expect(ctx.host.getState().companionTurns?.["companion-owl"]).toBeDefined());
  fireEvent.click(screen.getByText("Switch"));
  await waitFor(() => expect(ctx.host.getState().companionTurns?.["companion-otter"]).toBeDefined());
  await act(async () => {
    fireEvent.click(screen.getByText("Switch"));
  });
  expect(reads.mock.calls).toEqual([["companion-owl"], ["companion-otter"]]);
  fireEvent.click(screen.getAllByText("Refresh")[0]!);
  await waitFor(() => expect(reads).toHaveBeenCalledTimes(3));
});

it("shows only Library entries in both capability lists and rolls back a rejected switch", async () => {
  const ctx = mountWithShell(
    () => (
      <>
        <CompanionCapabilitiesView />
        <CompanionPanel tab="capabilities" />
      </>
    ),
    "en",
    (fixture) => {
      vi.spyOn(fixture.companion!, "capabilities");
    },
  );
  const name = "release-checklist";
  const switches = () => screen.getAllByRole("switch", { name });
  const states = () => switches().map((s) => s.getAttribute("aria-checked"));
  await waitFor(() => expect(states()).toEqual(["true", "true"]));
  expect(ctx.fixture.companion!.capabilities).not.toHaveBeenCalled();
  expect(screen.queryByText("Built-in Skills")).toBeNull();
  expect(screen.queryByText("Default")).toBeNull();
  const command = vi.spyOn(ctx.fixture, "command").mockRejectedValueOnce(new Error("Save rejected"));
  fireEvent.click(switches()[1]!);
  expect(states()).toEqual(["false", "false"]);
  expect(switches().every((s) => s.hasAttribute("disabled"))).toBe(true);
  await screen.findByRole("alert");
  expect(states()).toEqual(["true", "true"]);
  expect(command).toHaveBeenCalledOnce();
  fireEvent.click(switches()[1]!);
  await waitFor(() => expect(ctx.ui.getState().companionSkillEdits).toEqual({}));
  expect(states()).toEqual(["false", "false"]);
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(switches()[0]!);
  await waitFor(() => expect(ctx.ui.getState().companionSkillEdits).toEqual({}));
  expect(states()).toEqual(["true", "true"]);
  expect(ctx.openTab).not.toHaveBeenCalled();
});

it("restores inherited Companion settings from the switch without a separate reset button", async () => {
  const ctx = mountWithShell(() => <CompanionCapabilitiesView />);
  const binding = () =>
    ctx.host
      .getState()
      .companionConfigs?.["companion-ramulus"]?.libraryBindings.find((item) => item.entryId === "lib-mcp-playwright");
  const control = await screen.findByRole("switch", { name: "playwright" });
  expect(control.getAttribute("aria-checked")).toBe("true");
  fireEvent.click(control);
  await waitFor(() => expect(binding()?.mode).toBe("disable"));
  expect(screen.queryByText("默认")).toBeNull();
  fireEvent.click(control);
  await waitFor(() => expect(binding()).toBeUndefined());
  expect(control.getAttribute("aria-checked")).toBe("true");
  expect(ctx.host.getState().companionConfigs?.["companion-ramulus"]?.libraryBindings).toContainEqual({
    entryId: "lib-skill-1",
    mode: "enable",
    pinnedRevision: null,
  });
});

it("flushes the latest text on page hide or conversation switch and cancels pending saves on clear", async () => {
  let stream!: ReturnType<typeof useCompanionStream>;
  let select!: (id: string) => void;
  function Reader() {
    const [id, setId] = useState("companion-ramulus");
    select = setId;
    stream = useCompanionStream(id, null, { includeDraft: false });
    return null;
  }
  const { host } = mountWithShell(() => <Reader />);
  await waitFor(() => expect(host.getState().connection).toBe("live"));
  const save = vi.spyOn(host, "saveCompanionDraft");
  await act(async () => {
    stream.setDraft("early");
    stream.setDraft("latest");
    window.dispatchEvent(new Event("pagehide"));
    stream.flushDraft();
  });
  expect(save).toHaveBeenCalledTimes(1);
  expect(save).toHaveBeenCalledWith("companion-ramulus", expect.objectContaining({ text: "latest" }));
  await act(async () => {
    stream.setDraft("old owner");
    select("companion-owl");
  });
  expect(save).toHaveBeenLastCalledWith("companion-ramulus", expect.objectContaining({ text: "old owner" }));
  await act(async () => {
    stream.setDraft("sent");
    await stream.clearDraft();
    window.dispatchEvent(new Event("pagehide"));
  });
  expect(save).toHaveBeenCalledTimes(2);
});

it("previews pinned and ordinary Desktop drafts only from the current window", async () => {
  let web!: ShellApi;
  let desktop!: ShellApi;
  const ctx = mountWithShell(
    ({ api }) => {
      web = api;
      desktop = {
        ...api,
        platform: { ...api.platform, desktop: { windows: { identity: { id: "second" } } } } as ShellApi["platform"],
      };
      return (
        <ShellContext.Provider value={desktop}>
          <CompanionList />
        </ShellContext.Provider>
      );
    },
    "en",
    (fixture) => {
      // An active task's status takes precedence over the pinned tile's subtitle.
      const snapshot = fixture.snapshot;
      fixture.snapshot = async (...args) => {
        const snap = await snapshot(...args);
        for (const c of snap.companions ?? []) {
          c.blockingCount = 0;
          c.activeWorkerCount = 0;
          c.activeDelegationCount = 0;
        }
        return snap;
      };
    },
  );
  await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));
  await act(async () => {
    await ctx.host.saveCompanionDraft?.("companion-ramulus", { text: "other window", mode: "queue", matterId: null });
  });
  expect(screen.queryByText("other window")).toBeNull();
  act(() =>
    ctx.ui.setState({
      drafts: { "companion-main:companion-ramulus": "pinned text", "companion-main:companion-owl": "ordinary text" },
    }),
  );
  expect(await screen.findByText("pinned text")).toBeTruthy();
  expect(screen.getByText("ordinary text")).toBeTruthy();
  await act(async () => editCompanionDraft(desktop, "companion-ramulus", (text) => `${text} and a reference`));
  expect(screen.getByText("pinned text and a reference")).toBeTruthy();
  expect(ctx.host.getState().companionDrafts?.["companion-ramulus"]?.text).toBe("other window");
  await act(async () => editCompanionDraft(web, "companion-ramulus", (text) => `${text} updated`));
  expect(ctx.host.getState().companionDrafts?.["companion-ramulus"]?.text).toBe("other window updated");
  expect(screen.getByText("pinned text and a reference")).toBeTruthy();
});

describe("Companion hidden subscriptions", () => {
  it("pauses derived Companion listeners while a keep-alive panel is hidden", async () => {
    let setHidden: ((value: boolean) => void) | null = null;
    function ProbeContent() {
      const { questions } = useCompanionPendingQuestions("companion-ramulus");
      return <output data-testid="pending-count">{questions.length}</output>;
    }
    function Probe() {
      const [hidden, updateHidden] = useState(true);
      setHidden = updateHidden;
      return (
        <TabVisibilityContext.Provider value={hidden}>
          <ProbeContent />
        </TabVisibilityContext.Provider>
      );
    }

    const { host } = mountWithShell(() => <Probe />);
    const subscribe = vi.spyOn(host, "subscribeCompanion");
    await waitFor(() => expect(screen.getByTestId("pending-count").textContent).toBe("0"));
    expect(subscribe).not.toHaveBeenCalled();

    act(() => setHidden?.(false));
    await waitFor(() => expect(subscribe).toHaveBeenCalledWith("companion-ramulus", expect.any(Function), false));
  });
});

describe("Companion matter handoff", () => {
  const companionId = "companion-ramulus";
  const title = "Q4 周报";
  const notes = "请把本周进展整理成一页提纲";
  const rejected = (code: string) => ({
    commandId: "rejected",
    status: "rejected" as const,
    at: 1,
    result: null,
    error: { code, message: "Internal Host detail" },
  });
  async function openNew(locale: "en" | "zh-CN" = "zh-CN") {
    const ctx = mountWithShell(() => <CompanionMattersView />, locale);
    await waitFor(() => expect(ctx.container.querySelector(".companion-matter-item")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: locale === "en" ? "New matter" : "新建事项" }));
    const dialog = await screen.findByRole("dialog");
    const fields = within(dialog);
    const instructions = fields.getByRole("textbox");
    fireEvent.change(instructions, { target: { value: notes } });
    fireEvent.click(fields.getByText(locale === "en" ? "More settings" : "更多设置"));
    const name = await fields.findByLabelText(locale === "en" ? "Name" : "名称");
    expect(name.getAttribute("placeholder")).toBe(notes);
    fireEvent.change(name, { target: { value: title } });
    const command = vi.spyOn(ctx.host, "command");
    return { ...ctx, dialog, fields, command };
  }

  it.each(["zh-CN", "en"] as const)(
    "saves only, leaves the slug to the Host and clears inline conflicts in %s",
    async (locale) => {
      const { fields, dialog, command, container } = await openNew(locale);
      const details = fields.getByText(locale === "en" ? "More settings" : "更多设置").closest("summary")!;
      fireEvent.click(details);
      await waitFor(() => expect(details.textContent).toContain(title));
      expect(fields.queryByLabelText(locale === "en" ? "Name" : "名称")).toBeNull();
      command.mockResolvedValueOnce(rejected("conflict"));
      const save = fields.getByRole("button", { name: locale === "en" ? "Save matter" : "保存事项" });
      fireEvent.click(save);
      const alert = await fields.findByRole("alert");
      expect(alert.textContent).toContain(locale === "en" ? "name is taken" : "名称已被占用");
      expect(document.body.textContent).not.toContain("Internal Host detail");
      const [instructions, name] = fields.getAllByRole("textbox");
      expect((instructions as HTMLTextAreaElement).value).toBe(notes);
      fireEvent.change(name!, { target: { value: "Q4 预算" } });
      fireEvent.click(save);
      await waitFor(() => expect(dialog.isConnected).toBe(false));
      const selected = () => container.querySelector('.companion-matter-item[aria-current="true"]');
      await waitFor(() => expect(selected()?.textContent).toContain("Q4 预算"));
      expect(selected()?.textContent).toContain(locale === "en" ? "Not started" : "未开始");
      expect(command.mock.calls.map(([type, input]) => [type, input])).toEqual([
        ["companion.matter.create", { companionId, title, notes }],
        ["companion.matter.create", { companionId, title: "Q4 预算", notes }],
      ]);
      expect(document.querySelector(".notice.err")).toBeNull();
    },
  );

  it("prefills saved instructions and starts work on the selected matter without creating another", async () => {
    const { fields, dialog, command, host, fixture } = await openNew();
    const client = fixture.companion!;
    const files = client.files.bind(client);
    let release!: () => void;
    const delay = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(client, "files").mockImplementationOnce(async (...args) => {
      await delay;
      return files(...args);
    });
    fireEvent.click(fields.getByRole("button", { name: "保存事项" }));
    await waitFor(() => expect(dialog.isConnected).toBe(false));
    const assign = await screen.findByRole<HTMLButtonElement>("button", { name: "交给伙伴处理" });
    expect(assign.disabled).toBe(true);
    await act(async () => release());
    await screen.findByText(notes);
    const matter = host.getState().companionMatters?.[companionId]?.find((m) => m.title === title);
    expect(matter?.matterId).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "交给伙伴处理" }));
    const work = within(await screen.findByRole("dialog"));
    expect((work.getByLabelText("事项说明") as HTMLTextAreaElement).value).toBe(notes);
    fireEvent.click(work.getByRole("button", { name: "交给伙伴处理" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(command.mock.calls.map(([type]) => type)).toEqual(["companion.matter.create", "companion.worker.start"]);
    expect(command.mock.calls[1]?.[1]).toEqual({ companionId, matterId: matter!.matterId, title, brief: notes });
  });

  it("keeps the saved matter and retries only its failed assignment", async () => {
    const { fields, dialog, command, host, container } = await openNew();
    command.mockImplementationOnce(command.getMockImplementation()!).mockResolvedValueOnce(rejected("slot_limit"));
    fireEvent.click(fields.getByRole("button", { name: "交给伙伴处理" }));
    const alert = await fields.findByRole("alert");
    expect(alert.textContent).toContain("事项已保存。后台任务已满");
    expect((fields.getByLabelText("事项说明") as HTMLTextAreaElement).value).toBe(notes);
    expect(fields.queryByRole("button", { name: "保存事项" })).toBeNull();
    const matter = host.getState().companionMatters?.[companionId]?.find((m) => m.title === title);
    expect(matter?.matterId).toBeTruthy();
    fireEvent.click(fields.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(dialog.isConnected).toBe(false));
    expect(command.mock.calls.map(([type]) => type)).toEqual([
      "companion.matter.create",
      "companion.worker.start",
      "companion.worker.start",
    ]);
    const input = { companionId, matterId: matter!.matterId, title, brief: notes };
    expect(command.mock.calls[1]?.[1]).toEqual(input);
    expect(command.mock.calls[2]?.[1]).toEqual(input);
    expect(command.mock.calls[1]?.[2]).not.toEqual(command.mock.calls[2]?.[2]);
    await waitFor(() =>
      expect(container.querySelector('.companion-matter-item[aria-current="true"]')?.textContent).toContain("运行中"),
    );
    expect(
      host.getState().companionWorkers?.[companionId]?.filter((w) => w.matterId === matter!.matterId),
    ).toHaveLength(1);
  });

  it("recovers a lost save or start receipt with the original command ID and payload", async () => {
    const { fields, command, dialog } = await openNew();
    fireEvent.click(fields.getByRole("button", { name: "不关联工作区" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /渲染器实验/ }));
    const lost = new CommandOutcomeUnknownError("lost", null);
    command
      .mockRejectedValueOnce(lost)
      .mockResolvedValueOnce({
        status: "accepted",
        commandId: "saved",
        result: { matterId: "original-matter" },
        at: 1,
        error: null,
      })
      .mockRejectedValueOnce(lost);
    fireEvent.click(fields.getByRole("button", { name: "交给伙伴处理" }));
    await fields.findByRole("alert");
    expect((fields.getByLabelText("名称") as HTMLInputElement).readOnly).toBe(true);
    fireEvent.click(fields.getByRole("button", { name: "重试" }));
    await fields.findByText(/事项已保存/);
    fireEvent.click(fields.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(dialog.isConnected).toBe(false));
    const [save, retrySave, start, retryStart] = command.mock.calls;
    expect(save).toEqual(["companion.matter.create", { companionId, title, notes }, expect.any(String)]);
    expect(retrySave).toEqual(save);
    expect(start).toEqual([
      "companion.worker.start",
      {
        companionId,
        matterId: "original-matter",
        title,
        brief: notes,
        workspaceRef: { workspaceId: "w-renderer", branch: "rebuild-desktop-renderer" },
      },
      expect.any(String),
    ]);
    expect(retryStart).toEqual(start);
    expect(start?.[2]).not.toBe(save?.[2]);
  });

  it("appends the next Work page on scroll, keeps resolved matters and avoids repeated reads", async () => {
    const template = createFixtureState().companionMatters[companionId]![0]!;
    const matters = Array.from({ length: 43 }, (_, i) => ({
      ...template,
      matterId: `matter-${i}`,
      slug: `matter-${i}`,
      title: `Entry ${i}`,
      status: i === 0 ? ("resolved" as const) : ("active" as const),
      updatedAt: i,
    }));
    const observers = new Map<Element, () => void>();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        private nodes = new Set<Element>();
        private callback: IntersectionObserverCallback;
        constructor(callback: IntersectionObserverCallback) {
          this.callback = callback;
        }
        observe(node: Element) {
          this.nodes.add(node);
          observers.set(node, () =>
            this.callback(
              [{ target: node, isIntersecting: true } as IntersectionObserverEntry],
              this as unknown as IntersectionObserver,
            ),
          );
        }
        unobserve(node: Element) {
          observers.delete(node);
        }
        disconnect() {
          for (const node of this.nodes) this.unobserve(node);
        }
      },
    );
    disposers.push(() => vi.unstubAllGlobals());
    const { fixture, container } = mountWithShell(
      () => <CompanionPanel tab="work" />,
      "en",
      (client) => {
        vi.spyOn(client.companion!, "matters").mockResolvedValue(matters);
        vi.spyOn(client.companion!, "workers").mockResolvedValue([]);
        vi.spyOn(client.companion!, "delegations").mockResolvedValue([]);
      },
    );
    const list = within(await screen.findByRole("list", { name: "Work" }));
    await list.findByText("Entry 42");
    expect(list.getAllByRole("listitem")).toHaveLength(20);
    expect(container.querySelector(".companion-sec-toggle")).toBeNull();
    expect(screen.queryByText("Entry 0")).toBeNull();
    const showMore = screen.getByRole("button", { name: "Show more" });
    const intersect = observers.get(showMore.parentElement!)!;
    act(() => {
      intersect();
      intersect();
    });
    expect(list.getAllByRole("listitem")).toHaveLength(40);
    fireEvent.click(showMore);
    const all = list.getAllByRole("listitem");
    expect(all).toHaveLength(43);
    expect(within(all[42]!).getByText("Resolved")).toBeTruthy();
    expect(within(all[42]!).queryByRole("button", { name: "Resolve matter" })).toBeNull();
    expect(showMore.isConnected).toBe(false);
    expect(fixture.companion!.matters).toHaveBeenCalledTimes(1);
  });

  it("reveals a standalone worker even when it is beyond the first Work page", async () => {
    const template = createFixtureState().companionWorkers[companionId]![0]!;
    const workers = Array.from({ length: 26 }, (_, i) => ({
      ...template,
      workerId: `worker-${i}`,
      matterId: null,
      title: `Job ${i}`,
      updatedAt: i,
    }));
    const { ui } = mountWithShell(
      () => <CompanionPanel tab="work" />,
      "en",
      (client) => {
        vi.spyOn(client.companion!, "matters").mockResolvedValue([]);
        vi.spyOn(client.companion!, "workers").mockResolvedValue(workers);
        vi.spyOn(client.companion!, "delegations").mockResolvedValue([]);
      },
    );
    await screen.findByText("Job 25");
    expect(screen.queryByText("Job 0")).toBeNull();
    act(() => ui.getState().set(() => ({ companionWorkerTarget: { companionId, workerId: "worker-0" } })));
    await waitFor(() => expect(ui.getState().companionWorkerTarget).toBeNull());
    expect(document.activeElement?.textContent).toContain("Job 0");
  });

  it("shows just one empty Work message after a failed task read recovers", async () => {
    mountWithShell(
      () => <CompanionPanel tab="work" />,
      "en",
      (client) => {
        vi.spyOn(client.companion!, "matters").mockResolvedValue([]);
        vi.spyOn(client.companion!, "workers").mockRejectedValueOnce(new Error("offline")).mockResolvedValue([]);
        vi.spyOn(client.companion!, "delegations").mockResolvedValue([]);
      },
    );
    const alert = await screen.findByRole("alert");
    expect(screen.queryByText("None yet")).toBeNull();
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("None yet")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("starts work from instructions alone and preserves the brief beyond the generated name", async () => {
    const { host } = mountWithShell(() => <CompanionPanel tab="work" />, "en");
    const command = vi.spyOn(host, "command");
    fireEvent.click(await screen.findByRole("button", { name: "New matter" }));
    const dialog = await screen.findByRole("dialog");
    const fields = within(dialog);
    const brief = "Summarize release notes\nHighlight the changes to chat.";
    fireEvent.change(fields.getByRole("textbox"), { target: { value: brief } });
    fireEvent.click(fields.getByRole("button", { name: "Assign to Companion" }));
    await waitFor(() => expect(dialog.isConnected).toBe(false));
    expect(command.mock.calls.map(([type, input]) => [type, input])).toEqual([
      ["companion.matter.create", { companionId, title: "Summarize release notes", notes: brief }],
      [
        "companion.worker.start",
        { companionId, title: "Summarize release notes", brief, matterId: expect.any(String) },
      ],
    ]);
  });

  it("opens the form from the Work panel in one click and keeps cancel free of side effects", async () => {
    const { host } = mountWithShell(() => <CompanionPanel tab="work" />, "en");
    const command = vi.spyOn(host, "command");
    expect(await screen.findByRole("button", { name: "New delegation" })).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: "New matter" }));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getByRole("textbox").getAttribute("aria-label")).toBe("Instructions");
    expect(dialog.queryByLabelText("Name")).toBeNull();
    expect(dialog.getByRole("button", { name: "Save matter" })).toBeTruthy();
    expect(dialog.getByRole("button", { name: "Assign to Companion" })).toBeTruthy();
    fireEvent.click(dialog.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(command).not.toHaveBeenCalled();
  });

  it("previews the three latest worker outcomes in Overview and moves finished work out of In progress", async () => {
    const workers = createFixtureState().companionWorkers[companionId]!;
    const running = workers.find((w) => w.status === "running")!;
    const done = workers.find((w) => w.status === "idle")!;
    const updatedAt = done.updatedAt;
    const { host, fixture, ui, setRtab } = mountWithShell(
      () => <CompanionPanel tab="overview" />,
      "en",
      (fixture) => {
        vi.spyOn(fixture.companion!, "workers").mockResolvedValue([
          { ...done, workerId: "old", title: "Older result", updatedAt: updatedAt - 1 },
          done,
          { ...done, workerId: "missing", title: "Missing report", reportSummary: null, updatedAt: updatedAt + 2 },
          {
            ...done,
            workerId: "failed",
            title: "Failed task",
            status: "failed",
            reportSummary: null,
            updatedAt: updatedAt + 1,
          },
          { ...done, workerId: "hidden", title: "Archived task", status: "archived", updatedAt: updatedAt + 3 },
          { ...done, workerId: "stopped", title: "Stopped task", status: "stopped", updatedAt: updatedAt + 4 },
          { ...running, workerId: "queued", title: "Waiting task", status: "queued" },
          running,
        ]);
      },
    );
    const recent = within(await screen.findByRole("region", { name: "Recent tasks" }));
    const active = within(screen.getByRole("region", { name: "In progress" }));
    expect(active.getByText(running.title)).toBeTruthy();
    expect(active.getByText("Waiting task")).toBeTruthy();
    expect(recent.getAllByRole("button").map((button) => button.textContent)).toEqual([
      expect.stringMatching(/Recent tasks\s*4\s*Work/),
      expect.stringMatching(/Missing report.*No final report/),
      expect.stringMatching(/Failed task.*Failed/),
      expect.stringContaining(done.title),
    ]);
    expect(recent.getByText(/· Completed/)).toBeTruthy();
    expect(fixture.companion!.workers).toHaveBeenCalledTimes(1);
    fireEvent.click(recent.getByText("Work"));
    expect(setRtab).toHaveBeenCalledWith("work");
    fireEvent.click(recent.getByText(done.title));
    expect(ui.getState().companionWorkerTarget).toEqual({
      companionId,
      matterId: done.matterId,
      workerId: done.workerId,
    });
    vi.mocked(fixture.companion!.workers).mockResolvedValue([
      { ...running, status: "idle", reportSummary: "Finished" },
    ]);
    await act(async () => {
      await host.loadCompanionWorkers!(companionId);
    });
    expect(screen.queryByRole("region", { name: "In progress" })).toBeNull();
    expect(recent.getByText(running.title)).toBeTruthy();
    expect(recent.queryByText(done.title)).toBeNull();
  });

  it("keeps private worker executions in full history without repeating their rows in Overview", async () => {
    const data = createFixtureState();
    const workerTurn: CompanionTurn = {
      ...data.companionTurns[companionId]![0]!,
      sourceKind: "internal_wake",
      publicDelivery: "silenced",
      silenceReason: "worker_private_execution",
    };
    const { container } = mountWithShell(
      () => <CompanionPanel tab="overview" />,
      "en",
      (fixture) => {
        vi.spyOn(fixture.companion!, "turns").mockResolvedValue([
          { ...workerTurn, turnId: "live-worker", status: "running", endedAt: null },
          { ...workerTurn, turnId: "past-worker", status: "completed" },
        ]);
      },
    );
    await screen.findByRole("region", { name: "Recent tasks" });
    const history = within(screen.getByRole("region", { name: "Turn history" }));
    await history.findByText("Last 7 days");
    expect(screen.queryByText("Background update")).toBeNull();
    fireEvent.click(history.getByText("Turn history"));
    expect(
      within(container.querySelector<HTMLElement>(".companion-page")!).getAllByText("Background update"),
    ).toHaveLength(2);
  });

  it("keeps background turns visible without duplicating them and opens recent delegation results in Overview", async () => {
    const state = createFixtureState();
    const task = state.companionDelegations[companionId]!.find((d) => d.status === "completed")!;
    const wake = state.companionTurns[companionId]![0]!;
    const { setRtab, container } = mountWithShell(
      () => <CompanionPanel tab="overview" />,
      "en",
      (fixture) => {
        const client = fixture.companion!;
        vi.spyOn(client, "workers").mockResolvedValue([]);
        vi.spyOn(client, "matters").mockResolvedValue([]);
        vi.spyOn(client, "permissions").mockResolvedValue([]);
        vi.spyOn(client, "turns").mockResolvedValue([
          { ...wake, sourceKind: "internal_wake", status: "running", endedAt: null },
        ]);
        vi.spyOn(client, "delegations")
          .mockRejectedValueOnce(new Error("offline"))
          .mockResolvedValue([
            {
              ...task,
              delegationId: "other",
              title: "Unrelated",
              fromCompanion: { ...task.fromCompanion, hostId: "other" },
            },
            {
              ...task,
              delegationId: "failed",
              title: "Broken link",
              fromCompanion: task.toCompanion,
              toCompanion: task.fromCompanion,
              status: "failed",
              resultSummary: "Connection lost",
              resultArtifacts: [],
            },
            task,
          ]);
      },
    );
    const failure = await screen.findByRole("alert");
    expect(screen.queryByText("All clear")).toBeNull();
    expect(screen.queryByRole("button", { name: /New (delegation|reminder|matter)/ })).toBeNull();
    fireEvent.click(within(failure).getByRole("button", { name: "Retry" }));
    const recent = within(await screen.findByRole("region", { name: "Delegations" }));
    expect(screen.queryByText("All clear")).toBeNull();
    expect(recent.queryByText("Unrelated")).toBeNull();
    expect(screen.getAllByText("Background update")).toHaveLength(1);
    expect(within(screen.getByRole("region", { name: "In progress" })).getByText("Background update")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Recent tasks" })).toBeNull();
    expect(recent.getByText("Outbound · Completed")).toBeTruthy();
    fireEvent.click(recent.getByText("Inbound · Failed"));
    expect(await screen.findByText("Connection lost")).toBeTruthy();
    expect(container.querySelector(".companion-del-reply-form")).toBeNull();
    fireEvent.click(container.querySelector(".companion-page-bar button")!);
    fireEvent.click(recent.getByText(task.title));
    expect(await screen.findByRole("button", { name: "scroll-bench.json" })).toBeTruthy();
    fireEvent.click(container.querySelector(".companion-page-bar button")!);
    fireEvent.click(recent.getByText("Work"));
    expect(setRtab).toHaveBeenCalledWith("work");
  });

  it("shows a lone blocked matter on cold Overview and clears it only after a successful resolution", async () => {
    const { host } = mountWithShell(
      () => <CompanionPanel tab="overview" />,
      "zh-CN",
      (fixture) => {
        const client = fixture.companion!;
        const matters = client.matters.bind(client);
        vi.spyOn(client, "matters")
          .mockRejectedValueOnce(new Error("offline"))
          .mockImplementation(async (id) => (await matters(id)).filter((m) => m.matterId === "mat-tablet"));
        vi.spyOn(client, "workers").mockResolvedValue([]);
        vi.spyOn(client, "delegations").mockResolvedValue([]);
        vi.spyOn(client, "turns").mockResolvedValue([]);
        vi.spyOn(client, "permissions").mockResolvedValue([]);
      },
    );
    const resolved = "已解决";
    const failure = await screen.findByRole("alert");
    expect(screen.queryByText(resolved)).toBeNull();
    fireEvent.click(within(failure).getByRole("button", { name: "重试" }));
    await screen.findByText("1 件事需要你处理");
    expect(screen.queryByText(resolved)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Tablet ARM64 E2E 超时排查.*受阻/ }));
    const resolve = await screen.findByRole("button", { name: "标记已解决" });
    const command = vi.spyOn(host, "command").mockResolvedValueOnce(rejected("forbidden"));
    fireEvent.click(resolve);
    const rejection = await screen.findByRole("alert");
    expect(rejection.textContent).not.toContain("Internal Host detail");
    expect(screen.queryByText(resolved)).toBeNull();
    fireEvent.click(resolve);
    expect(await screen.findByText(resolved)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("1 件事需要你处理")).toBeNull());
    expect(screen.queryByRole("button", { name: /Tablet ARM64 E2E 超时排查.*受阻/ })).toBeNull();
    expect(command).toHaveBeenLastCalledWith(
      "companion.matter.resolve",
      { companionId, matterId: "mat-tablet" },
      undefined,
    );
    expect(screen.queryByRole("button", { name: /新建事项|新建提醒|发起委派/ })).toBeNull();
    expect(screen.queryByRole("region", { name: "最近任务" })).toBeNull();
  });

  it("keeps a provisional recipient unconfirmed and requires a new choice if eligibility changes", async () => {
    const { host, fixture } = mountWithShell(() => <CompanionMattersView />);
    const open = await screen.findByRole("button", { name: "委派给其他伙伴" });
    const client = fixture.companion!;
    const list = await client.delegationTargets();
    let release!: (targets: typeof list) => void;
    const delay = new Promise<typeof list>((resolve) => {
      release = resolve;
    });
    const read = vi.spyOn(client, "delegationTargets").mockReturnValue(delay);
    const command = vi.spyOn(host, "command");
    fireEvent.click(open);
    const fields = within(await screen.findByRole("dialog"));
    fireEvent.click(await fields.findByRole("radio", { name: /Owl/ }));
    fireEvent.change(fields.getByLabelText("任务说明"), { target: { value: notes } });
    expect(fields.getByRole<HTMLButtonElement>("button", { name: /委派给Owl/ }).disabled).toBe(true);
    await act(async () =>
      release(list.map((c) => (c.companionId === "companion-owl" ? { ...c, eligible: false } : c))),
    );
    expect((await fields.findByRole("alert")).textContent).toContain("重新选择");
    expect(read).toHaveBeenCalledTimes(1);
    expect(fields.getByRole<HTMLButtonElement>("button", { name: "委派给其他伙伴" }).disabled).toBe(true);
    expect(fields.queryByRole("radio", { checked: true })).toBeNull();
    expect(command).not.toHaveBeenCalled();
    fireEvent.click(fields.getByRole("radio", { name: /Otter/ }));
    fireEvent.click(fields.getByRole("button", { name: /委派给Otter/ }));
    expect(command).toHaveBeenCalledWith(
      "companion.delegate.start",
      expect.objectContaining({
        fromCompanionId: companionId,
        matterId: "mat-release",
        brief: notes,
        toCompanion: { hostId: "local", dataEpoch: "epoch-fixture", companionId: "companion-otter" },
      }),
      expect.any(String),
    );
  });

  it("keeps the brief through failed and empty target reads and a revoked selection at submit", async () => {
    const { host, fixture } = mountWithShell(() => <CompanionMattersView />);
    const open = await screen.findByRole("button", { name: "委派给其他伙伴" });
    const client = fixture.companion!;
    const list = await client.delegationTargets();
    const read = vi
      .spyOn(client, "delegationTargets")
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(list)
      .mockResolvedValue(list.filter((c) => c.companionId !== "companion-owl"));
    const command = vi.spyOn(host, "command").mockResolvedValueOnce(rejected("invalid_state"));
    fireEvent.click(open);
    const fields = within(await screen.findByRole("dialog"));
    expect((await fields.findByRole("alert")).textContent).toContain("暂时无法确认");
    const brief = fields.getByLabelText<HTMLTextAreaElement>("任务说明");
    fireEvent.change(brief, { target: { value: notes } });
    fireEvent.click(fields.getByRole("button", { name: "重试" }));
    await fields.findByText("暂无可接收委派的伙伴。");
    expect(fields.queryByRole("radio")).toBeNull();
    fireEvent.click(fields.getByRole("button", { name: "重试" }));
    fireEvent.click(await fields.findByRole("radio", { name: /Owl/ }));
    fireEvent.click(fields.getByRole("button", { name: /委派给Owl/ }));
    expect((await fields.findByRole("alert")).textContent).toContain("重新选择");
    await waitFor(() => expect(fields.queryByRole("radio", { name: /Owl/ })).toBeNull());
    expect(brief.value).toBe(notes);
    expect(fields.queryByRole("radio", { checked: true })).toBeNull();
    expect(fields.getByRole<HTMLButtonElement>("button", { name: "委派给其他伙伴" }).disabled).toBe(true);
    expect(read).toHaveBeenCalledTimes(4);
    expect(command).toHaveBeenCalledTimes(1);
  });

  it.each(["matters", "work"])(
    "continues an idle standalone worker from %s and retains a rejected draft",
    async (view) => {
      const { host } = mountWithShell(() =>
        view === "work" ? <CompanionPanel tab="work" /> : <CompanionMattersView />,
      );
      const workerTitle = await screen.findByText("工作区 Diff 归纳");
      const row = workerTitle.closest<HTMLElement>(".companion-orow, .companion-linked-card")!;
      fireEvent.click(within(row).getByRole("button", { name: "补充要求" }));
      const input = await screen.findByRole<HTMLInputElement>("textbox", { name: "发送要求" });
      const send = within(input.form!).getByRole("button", { name: "发送" });
      const command = vi.spyOn(host, "command").mockResolvedValueOnce(rejected("slot_limit"));
      const text = "再加上风险提示";
      fireEvent.change(input, { target: { value: text } });
      fireEvent.click(send);
      expect((await screen.findByRole("alert")).textContent).toContain("后台任务已满");
      expect(input.value).toBe(text);
      fireEvent.click(send);
      await waitFor(() => expect(input.isConnected).toBe(false));
      expect(command.mock.calls.map(([type, payload]) => [type, payload])).toEqual([
        ["companion.worker.send", { companionId, workerId: "wrk-diff-digest", text }],
        ["companion.worker.send", { companionId, workerId: "wrk-diff-digest", text }],
      ]);
    },
  );
});

describe("Companion note ownership", () => {
  it("keeps the body, including user dividers, and removes only the generated header", () => {
    const body = "# One\n\n---\n\nTwo\n";
    expect(matterBody(`---\nid: "1"\nslug: "a"\ntitle: "Original"\n---\n\n${body}`)).toBe(body);
    expect(matterBody(body)).toBe(body);
  });

  it("keeps an edit pinned across both kinds of navigation, without retargeting the talk draft", async () => {
    const { ui, host, container } = mountWithShell(() => <CompanionMattersView />);
    ui.getState().set(() => ({
      dest: "companion",
      companionView: "matters",
      companionTalkTargets: { "companion-ramulus": "release-readiness" },
    }));
    await waitFor(() => expect(host.getState().connection).toBe("live"));
    const edit = await screen.findByRole("button", { name: "编辑" }, { timeout: 5000 });
    const update = vi.spyOn(host, "command");
    fireEvent.click(edit);
    const area = () => container.querySelector<HTMLTextAreaElement>(".companion-note-editor textarea");
    const choices = () => container.querySelectorAll<HTMLButtonElement>(".companion-matter-item");
    expect(choices()[0]?.querySelector('.companion-work-avatar[data-status="active"] .companion-avatar')).toBeTruthy();
    expect(
      choices()[1]?.querySelector(
        '.companion-work-avatar[data-status="blocked"] .companion-avatar[data-state="waiting"]',
      ),
    ).toBeTruthy();
    fireEvent.change(area()!, { target: { value: "Only for A" } });
    fireEvent.click(choices()[0]!);
    expect(area()?.value).toBe("Only for A");
    fireEvent.click(choices()[1]!);
    expect(area()).toBeNull();
    expect(ui.getState().companionTalkTargets["companion-ramulus"]).toBe("release-readiness");
    expect(update).not.toHaveBeenCalledWith("companion.matter.update", expect.anything(), expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "已归档" }));
    expect(area()).toBeNull();
    await act(async () => ui.getState().set(() => ({ matterPreview: { "companion-ramulus": "release-readiness" } })));
    await waitFor(() => expect(area()?.value).toBe("Only for A"));
    await waitFor(() => expect(screen.getByRole("button", { name: "保存" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    await waitFor(() =>
      expect(container.querySelector(".companion-matter-md-box")?.textContent).toContain("Only for A"),
    );
    const writes = update.mock.calls.filter(([type]) => type === "companion.matter.update");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.[1]).toMatchObject({
      matterId: host.getState().companionMatters?.["companion-ramulus"]?.find((m) => m.slug === "release-readiness")
        ?.matterId,
      notes: "Only for A",
      expectedVersion: expect.any(String),
    });
  });
});

describe("Companion executor settings", () => {
  it("uses a Host pin for inherited roles without materializing a Companion override", async () => {
    const { host } = mountWithShell(
      () => <CompanionSettingsView />,
      "en",
      (fixture) => {
        const snapshot = fixture.snapshot;
        fixture.snapshot = async (...args) => {
          const snap = await snapshot(...args);
          snap.host.compatibility = {
            protocol: 1,
            minClientProtocol: 1,
            features: ["preferences-v1", "companion-model-pins-v1"],
          };
          return snap;
        };
      },
    );
    const worker = await screen.findByRole("group", { name: "New matters executor" });
    await within(worker).findByRole("button", { name: /GPT-5-Codex/ });
    await act(async () => {
      await host.client.patchPreferences?.({
        version: 1,
        updatedAt: 1,
        data: {
          composer: { executorDefaults: { codex: { model: "gpt-5", effort: "high", fast: false, updatedAt: 1 } } },
        },
      });
    });
    await waitFor(() => expect(worker.querySelector(".chip.model .mn")?.textContent).toBe("GPT-5"));
    expect(within(worker).queryByRole("button", { name: "Use defaults" })).toBeNull();
    expect(host.getState().companionConfigs?.["companion-ramulus"]?.workerExec.mode).toBe("inherit");
    await act(async () => {
      await host.client.patchPreferences?.({ version: 1, updatedAt: 2, data: { composer: { executorDefaults: {} } } });
    });
    await waitFor(() => expect(worker.querySelector(".chip.model .mn")?.textContent).toBe("GPT-5-Codex"));
  });

  it("saves a worker model independently and restores its inherited selection", async () => {
    const { host } = mountWithShell(() => <CompanionSettingsView />, "en");
    const worker = await screen.findByRole("group", { name: "New matters executor" });
    const model = await within(worker).findByRole("button", { name: /GPT-5-Codex/ });
    await waitFor(() => expect(model.matches(":disabled")).toBe(false));
    fireEvent.click(model);
    fireEvent.click(await screen.findByRole("button", { name: /^Switch model/ }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^GPT-5 gpt-5$/i }));
    const config = () => host.getState().companionConfigs?.["companion-ramulus"];
    await waitFor(() =>
      expect(config()?.workerExec).toMatchObject({ mode: "override", executor: "codex", model: "gpt-5" }),
    );
    expect(config()?.mainExec.mode).toBe("inherit");
    expect(host.getState().companionDefaults?.workerModel).toBeNull();
    fireEvent.keyDown(window, { key: "Escape" });
    const reset = within(worker).getByRole("button", { name: "Use defaults" });
    await waitFor(() => expect(reset.matches(":disabled")).toBe(false));
    fireEvent.click(reset);
    await waitFor(() =>
      expect(config()?.workerExec).toMatchObject({ mode: "inherit", executor: null, model: null, effort: null }),
    );
    expect(within(worker).getByRole("button", { name: /GPT-5-Codex/ })).toBeTruthy();
  });
});

describe("CompanionAvatar layered SVG engine", () => {
  it("renders animated head SVG for Ramulus by default and across all 17 animal species with colorways and accessories", () => {
    const { container, rerender } = render(
      <CompanionAvatar appearance={DEFAULT_COMPANION_APPEARANCE} state="idle" size={64} />,
    );
    expect(container.querySelector(".companion-avatar.is-svg")?.getAttribute("data-species")).toBe("ramulus");
    expect(container.querySelector("svg.companion-svg")).not.toBeNull();

    for (const species of COMPANION_SPECIES) {
      rerender(
        <CompanionAvatar
          appearance={{
            ...DEFAULT_COMPANION_APPEARANCE,
            speciesId: species.id,
            colorwayId: species.colorways[1]?.id ?? species.defaultColorwayId,
            accessoryId: COMPANION_ACCESSORIES[2]?.id ?? "tangerine",
          }}
          state="wave"
          size={80}
          glow
        />,
      );
      const svg = container.querySelector("svg.companion-svg");
      expect(svg).not.toBeNull();
      expect(container.querySelector(".companion-avatar.is-svg")?.getAttribute("data-species")).toBe(species.id);
    }
  });
});

it("reveals results once for the same live delegation, never on history or a failed handoff", () => {
  const task = createFixtureState().companionDelegations["companion-ramulus"]!.find((d) => d.status === "completed")!;
  const original = Element.prototype.animate;
  const animated: string[] = [];
  Element.prototype.animate = function () {
    if (this instanceof HTMLElement && this.closest(".companion-del-card")) animated.push(this.className);
    return { cancel: () => {}, finished: Promise.resolve() } as unknown as Animation;
  };
  try {
    function Card() {
      const [status, setStatus] = useState(task.status);
      return (
        <>
          {(["running", "failed", "completed"] as const).map((next) => (
            <button type="button" key={next} onClick={() => setStatus(next)}>
              {next}
            </button>
          ))}
          <CompanionDelegationCard
            currentCompanionId="companion-ramulus"
            delegation={status === "completed" ? task : { ...task, status, resultSummary: null, resultArtifacts: [] }}
          />
        </>
      );
    }
    mountWithShell(() => <Card />);
    const change = (label: string) => fireEvent.click(screen.getByRole("button", { name: label }));
    expect(animated).toEqual([]);
    change("running");
    change("failed");
    expect(animated).toEqual([]);
    change("running");
    change("completed");
    expect(animated.filter((name) => name === "companion-del-result")).toHaveLength(1);
    expect(animated.filter((name) => name === "companion-del-artifacts")).toHaveLength(1);
    expect(animated.some((name) => name.includes("companion-avatar"))).toBe(true);
  } finally {
    Element.prototype.animate = original;
  }
});

it("keeps the owner's portrait while each task follows its own state", () => {
  const companion = {
    companionId: "companion-owl",
    appearance: { ...DEFAULT_COMPANION_APPEARANCE, speciesId: "owl", colorwayId: "pinecone" },
  };
  const { container, rerender } = render(<CompanionWorkAvatar companion={companion} status="failed" />);
  const portrait = () => container.querySelector('.companion-avatar[data-species="owl"]');
  expect(portrait()?.getAttribute("data-state")).toBe("failed");
  rerender(<CompanionWorkAvatar companion={companion} status="unreported" />);
  expect(portrait()?.getAttribute("data-state")).toBe("waiting");
  expect(container.querySelector(".companion-work-done")).toBeNull();
  rerender(<CompanionWorkAvatar companion={companion} status="idle" />);
  expect(portrait()?.getAttribute("data-state")).toBe("idle");
  expect(container.querySelector(".companion-work-done")).toBeTruthy();
});

describe("Plans destination All / Workbench / Companion source filter", () => {
  it("renders Companion schedules and filters between All, Workbench, and Companion cleanly", async () => {
    // Load the lazy Plans module before mounting the source-filter interaction.
    await import("../destinations/plans-views.tsx");
    const SidebarBody = plansDestination.SidebarBody;
    const OverviewRender = plansDestination.tabs?.Render;
    if (!SidebarBody || !OverviewRender) throw new Error("Expected plansDestination views");

    const ctx = mountWithShell(
      () => (
        <div>
          <aside data-testid="plans-sidebar">
            <SidebarBody />
          </aside>
          <main data-testid="plans-main">
            <OverviewRender tabKey="plans:overview" paneId="p1" />
          </main>
        </div>
      ),
      "zh-CN",
    );

    await waitFor(() => expect(ctx.host.getState().schedules.length).toBeGreaterThanOrEqual(2));
    const main = screen.getByTestId("plans-main");
    await waitFor(() => expect(within(main).getByText("夜间主分支回归巡检")).toBeTruthy());
    expect(within(main).getByText("Ramulus 每日晨报简报")).toBeTruthy();

    // Filter to Companion only
    fireEvent.click(within(main).getByRole("button", { name: "伙伴" }));
    expect(ctx.ui.getState().plansSourceFilter).toBe("companion");
    expect(within(main).getByText("Ramulus 每日晨报简报")).toBeTruthy();
    expect(within(main).queryByText("夜间主分支回归巡检")).toBeNull();

    // Filter to Workbench only
    fireEvent.click(within(main).getByRole("button", { name: "工作台" }));
    expect(ctx.ui.getState().plansSourceFilter).toBe("workbench");
    expect(within(main).getByText("夜间主分支回归巡检")).toBeTruthy();
    expect(within(main).queryByText("Ramulus 每日晨报简报")).toBeNull();

    // Reset to All
    fireEvent.click(within(main).getByRole("button", { name: "全部" }));
    expect(within(main).getByText("夜间主分支回归巡检")).toBeTruthy();
    expect(within(main).getByText("Ramulus 每日晨报简报")).toBeTruthy();
  });
});

describe("Companion lifecycle", () => {
  const companionId = "companion-ramulus";

  async function lifecycleSettings() {
    const ctx = mountWithShell(
      () => <CompanionSettingsView companionRef={{ companionId, hostId: "local", dataEpoch: "epoch-fixture" }} />,
      "en",
    );
    fireEvent.click(await screen.findByRole("button", { name: "Lifecycle" }));
    await screen.findByRole("button", { name: "Pause Companion" });
    const [first] = await ctx.fixture.companion!.turns(companionId);
    const active: CompanionTurn = {
      ...first!,
      status: "running",
      originMessageId: "message-a",
      inputPreview: "Process report.txt",
    };
    const turns = vi.spyOn(ctx.fixture.companion!, "turns").mockResolvedValue([active]);
    const command = vi.spyOn(ctx.host, "command");
    return { ctx, active, turns, command };
  }

  it("pauses updates separately and keeps an idle pause to a single click", async () => {
    const { turns, command } = await lifecycleSettings();
    fireEvent.click(screen.getByRole("button", { name: "Pause updates" }));
    await screen.findByRole("button", { name: "Resume updates" });
    expect(command.mock.calls[0]?.slice(0, 2)).toEqual([
      "companion.configure",
      { companionId, patch: { quiet: true } },
    ]);
    turns.mockResolvedValue([]);
    const pause = screen.getByRole("button", { name: "Pause Companion" });
    await waitFor(() => expect(pause.hasAttribute("disabled")).toBe(false));
    fireEvent.click(pause);
    await screen.findByRole("button", { name: "Resume Companion" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(command.mock.calls.map(([type]) => type)).toEqual(["companion.configure", "companion.pause"]);
  });

  it("never offers an unrelated cancelled request after an idle pause", async () => {
    const { active, turns, command } = await lifecycleSettings();
    turns.mockResolvedValue([{ ...active, status: "cancelled" }]);
    fireEvent.click(screen.getByRole("button", { name: "Pause Companion" }));
    const resume = await screen.findByRole("button", { name: "Resume Companion" });
    await waitFor(() => expect(resume.matches(":disabled")).toBe(false));
    fireEvent.click(resume);
    await screen.findByText(/Resumed. Submit any interrupted/);
    expect(screen.queryByText("Continue")).toBeNull();
    expect(command.mock.calls.map(([type]) => type)).toEqual(["companion.pause", "companion.resume"]);
  });

  it("rejects a stale pause when a different request starts while the dialog is open", async () => {
    const { ctx, active, turns, command } = await lifecycleSettings();
    fireEvent.click(screen.getByRole("button", { name: "Pause Companion" }));
    const dialog = await screen.findByRole("dialog");
    turns.mockResolvedValue([{ ...active, turnId: "next", inputPreview: "Another request" }]);
    await act(async () => {
      await ctx.host.loadCompanionTurns!(companionId, 200);
    });
    fireEvent.click(within(dialog).getByText("Pause Companion"));
    await screen.findByText(/Things have changed/);
    expect(command).not.toHaveBeenCalled();
  });

  it("only predicts an eligible successor on this Host and epoch, preferring pinned companions", async () => {
    const { ctx } = await lifecycleSettings();
    const primary = ctx.host.getState().companions.find((item) => item.isPrimary)!;
    const pinned = { ...primary, companionId: "ours", pinned: true, isPrimary: false, updatedAt: 1 };
    const other = { ...pinned, companionId: "other", pinned: false, updatedAt: 2 };
    const excluded = [
      primary,
      { ...pinned, companionId: "remote", hostId: "elsewhere", updatedAt: 4 },
      { ...pinned, companionId: "stale", dataEpoch: "old", updatedAt: 5 },
      { ...pinned, companionId: "gone", status: "archived" as const, updatedAt: 6 },
    ];
    expect(nextDefault(primary, excluded)).toBeUndefined();
    expect(nextDefault(primary, [...excluded, other, pinned])).toBe(pinned);
  });

  it("leaves active work alone on cancel, then resumes without replaying until the original request is confirmed", async () => {
    const { active, turns, command } = await lifecycleSettings();
    const pause = screen.getByRole("button", { name: "Pause Companion" });
    fireEvent.click(pause);
    const dialog = await screen.findByRole("dialog", { name: "Pause Ramulus?" });
    expect(dialog.textContent).toContain("Process report.txt");
    expect(dialog.textContent).toContain("interrupts");
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(pause.hasAttribute("disabled")).toBe(false));
    expect(command).not.toHaveBeenCalled();
    fireEvent.click(pause);
    fireEvent.click(within(await screen.findByRole("dialog")).getByText("Pause Companion"));
    const resume = await screen.findByRole("button", { name: "Resume Companion" });
    turns.mockResolvedValue([{ ...active, status: "cancelled" }]);
    await waitFor(() => expect(resume.hasAttribute("disabled")).toBe(false));
    fireEvent.click(resume);
    fireEvent.click(await screen.findByText("Continue"));
    const retry = await screen.findByRole("dialog", { name: "Resubmit the last request?" });
    expect(retry.textContent).toContain("Process report.txt");
    expect(retry.textContent).toContain("attachments");
    expect(command.mock.calls.map(([type]) => type)).toEqual(["companion.pause", "companion.resume"]);
    command.mockResolvedValueOnce({ status: "accepted", commandId: "retry", at: 0, result: null, error: null });
    fireEvent.click(within(retry).getByText("Resubmit"));
    await waitFor(() =>
      expect(command.mock.calls[2]?.slice(0, 2)).toEqual([
        "companion.turn.retry",
        { companionId, turnId: active.turnId },
      ]),
    );
  });

  it("previews running, queued and background work and default succession before archiving, then allows restore", async () => {
    const { ctx, active, turns, command } = await lifecycleSettings();
    turns.mockResolvedValue([{ ...active, status: "queued", turnId: "queued", inputPreview: "Queued" }, active]);
    const archive = screen.getByRole("button", { name: "Archive" });
    fireEvent.click(archive);
    const dialog = await screen.findByRole("dialog", { name: "Archive Ramulus?" });
    expect(dialog.textContent).toContain("Process report.txt");
    expect(dialog.textContent).toContain("1 item is queued");
    expect(dialog.textContent).toContain("Queued request “Queued”");
    expect(dialog.textContent).toContain("background tasks");
    expect(dialog.textContent).toContain("Owl · 代码审阅");
    expect(dialog.textContent).toContain("Chats and files are kept");
    fireEvent.click(within(dialog).getByText("Cancel"));
    await waitFor(() => expect(archive.hasAttribute("disabled")).toBe(false));
    expect(command).not.toHaveBeenCalled();
    expect(ctx.host.getState().companionTurns?.[companionId]?.map((t) => t.status)).toEqual(["queued", "running"]);
    fireEvent.click(archive);
    const again = await screen.findByRole("dialog");
    fireEvent.click(within(again).getByText("Archive"));
    const restore = await screen.findByRole("button", { name: "Restore Companion" });
    expect(screen.queryByRole("button", { name: "Pause Companion" })).toBeNull();
    await waitFor(() => expect(restore.hasAttribute("disabled")).toBe(false));
    fireEvent.click(restore);
    await waitFor(() =>
      expect(command.mock.calls.map((row) => row.slice(0, 2))).toEqual([
        ["companion.archive", { companionId, archived: true }],
        ["companion.archive", { companionId, archived: false }],
      ]),
    );
  });

  it("explains private history loss and preserves a custom directory on cancel and on confirmed deletion", async () => {
    const ctx = mountWithShell(
      () => (
        <CompanionSettingsView
          companionRef={{ companionId: "companion-owl", hostId: "local", dataEpoch: "epoch-fixture" }}
        />
      ),
      "en",
    );
    fireEvent.click(await screen.findByRole("button", { name: "Lifecycle" }));
    const remove = await screen.findByRole("button", { name: "Delete" });
    const command = vi.spyOn(ctx.host, "command");
    fireEvent.click(remove);
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("memory recovery history");
    expect(dialog.textContent).toContain("custom folder");
    expect(dialog.textContent).toContain("~/Notes/OwlReviewer");
    expect(within(dialog).getByRole("button", { name: "Copy path" })).toBeTruthy();
    fireEvent.click(within(dialog).getByText("Cancel"));
    await waitFor(() => expect(remove.hasAttribute("disabled")).toBe(false));
    expect(command).not.toHaveBeenCalled();
    fireEvent.click(remove);
    fireEvent.click(within(await screen.findByRole("dialog")).getByText("Delete"));
    await waitFor(() =>
      expect(command.mock.calls[0]?.slice(0, 2)).toEqual([
        "companion.delete",
        { companionId: "companion-owl", deleteFiles: false },
      ]),
    );
  });
});

describe("Companion status, list, header, right sidebar panel & Settings search anchors", () => {
  it("keeps the foreground chat ahead of workers and new queue entries", () => {
    const active: CompanionTurn = {
      companionId: "one",
      turnId: "a",
      sourceKind: "chat",
      priority: "P0",
      status: "running",
      startedAt: 11,
      queuedAt: 10,
      endedAt: null,
      activeTool: "read",
      toolCount: 1,
      inputPreview: "",
      publicDelivery: null,
      silenceReason: null,
      nativeSessionId: null,
      executor: null,
      model: null,
      triggerId: null,
      triggerRunId: null,
      untrustedSource: false,
      grantCap: null,
      runtimeRevision: null,
      sessionResetReason: null,
      error: null,
      traceRelPath: null,
    };
    const worker: CompanionTurn = { ...active, turnId: "worker", sourceKind: "internal_wake", priority: "P3" };
    const queued: CompanionTurn = { ...active, turnId: "b", queuedAt: 20, status: "queued", startedAt: null };
    const queue = [{ ...queued, turnId: "c", queuedAt: 21 }, worker, queued];
    expect(foregroundCompanionTurn([...queue, active])).toBe(active);
    const answer = CompanionPublicMessage.parse({
      companionId: active.companionId,
      turnId: active.turnId,
      messageId: "reply-1",
      seq: 1,
      hostId: "local",
      role: "companion",
      intent: "answer",
      sourceKind: "chat",
      sourceLabel: null,
      matterId: null,
      text: "First result",
      createdAt: 12,
    });
    const second = { ...answer, messageId: "reply-2", seq: 2 };
    const question = { ...second, intent: "question" as const };
    expect(foregroundCompanionTurn([...queue, active], [answer, second])).toBe(active);
    expect(companionReplyKey(active.turnId, [answer])).toBe(answer.messageId);
    expect(companionReplyKey(active.turnId, [answer, second])).toBe(second.messageId);
    expect(foregroundCompanionTurn([...queue, active], [answer, question])).toBe(queued);
    expect(foregroundCompanionTurn([active], [question])).toBeNull();
    expect(foregroundCompanionTurn([active], [{ ...question, turnId: worker.turnId }])).toBe(active);
    expect(foregroundCompanionTurn([{ ...active, status: "cancelled" }], [answer])).toBeNull();
    expect(foregroundCompanionTurn(queue)).toBe(queued);
    expect(foregroundCompanionTurn([worker, { ...active, status: "completed" }])).toBeNull();
    const signal: CompanionStreamPhase = {
      type: "companion.phase",
      companionId: "one",
      turnId: "a",
      phase: "waiting",
      startedAt: 14,
    };
    expect(resolveForegroundPhase(active, signal)).toBe(signal);
    expect(resolveForegroundPhase(active, { ...signal, turnId: "worker" })).toMatchObject({
      turnId: "a",
      phase: "working",
    });
    expect(resolveForegroundPhase(active, { ...signal, phase: "queued" })).toMatchObject({
      turnId: "a",
      phase: "working",
    });
    expect(resolveForegroundPhase(queued, signal)).toMatchObject({ turnId: "b", phase: "queued" });
    expect(resolveForegroundPhase(null, signal)).toBeNull();
  });

  it("keeps short public updates intact and falls back to a complete phase for longer text", () => {
    expect(compactActivity("在整理两段光影", "思考中")).toBe("在整理两段光影");
    expect(compactActivity("正在阅读工作区的全部文件和说明", "执行中")).toBe("执行中");
    expect(compactActivity("Finding light", "Working")).toBe("Finding light");
    expect(compactActivity("Checking the last detail", "Working")).toBe("Working");
  });

  it("labels queued and running work as progress and keeps past messages inspectable", () => {
    for (const status of ["queued", "running"] as const) expect(turnActionKey(status)).toBe("companion.turn.progress");
    for (const status of ["completed", "failed", "cancelled", "unknown", undefined] as const) {
      expect(turnActionKey(status)).toBe("companion.turn.detail");
    }
  });

  it("reuses an existing progress tab when revisiting the same reply", () => {
    const key = "companion-turn:one|first";
    const group = createGroup(["companion-talk:one", key]);
    function History() {
      const { peekRun } = useCompanionActions();
      return (
        <>
          <button type="button" onClick={() => peekRun("first", "one")}>
            Revisit
          </button>
          <button type="button" onClick={() => peekRun("second", "one")}>
            Open another
          </button>
        </>
      );
    }
    const ctx = mountWithShell(({ api }) => {
      api.group = () => group;
      return <History />;
    });
    fireEvent.click(screen.getByText("Revisit"));
    expect(ctx.openTab).toHaveBeenLastCalledWith(key, { dest: "companion", beside: false });
    fireEvent.click(screen.getByText("Open another"));
    expect(ctx.openTab).toHaveBeenLastCalledWith("companion-turn:one|second", { dest: "companion", beside: true });
  });

  it("opens the current pane's conversation menu from the portrait and scopes details to the active turn", async () => {
    const search = vi.fn();
    function Talk() {
      const companion = useHostTree((s) => s.companions[0]);
      const [busy, setBusy] = useState(false);
      if (!companion) return null;
      return (
        <>
          <CompanionTalkCapsule
            companion={{ ...companion, blockingCount: 0, activeWorkerCount: 0, activeDelegationCount: 0 }}
            turns={[]}
            phase={
              busy
                ? {
                    type: "companion.phase",
                    phase: "thinking",
                    companionId: companion.companionId,
                    turnId: "turn-capsule",
                    startedAt: Date.now(),
                  }
                : null
            }
            hostState={{ connection: "live" }}
            quiet={false}
            pendingPermissions={0}
            onSearch={search}
          />
          <button type="button" onClick={() => setBusy(true)}>
            start
          </button>
        </>
      );
    }
    const ctx = mountWithShell(() => <Talk />);
    const capsule = await screen.findByRole("button", { name: /Ramulus/ });
    expect(capsule.getAttribute("aria-haspopup")).toBe("menu");
    expect(capsule.textContent).toContain("Ramulus");
    expect(capsule.querySelector<HTMLElement>(".companion-avatar")?.style.getPropertyValue("--pw")).toBe("28px");
    fireEvent.click(capsule.querySelector(".companion-avatar")!);
    const find = await screen.findByRole("menuitem", { name: "搜索对话" });
    expect(screen.queryByRole("menuitem", { name: /查看进度/ })).toBeNull();
    fireEvent.click(find);
    expect(search).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByText("start"));
    expect(capsule.querySelector('.companion-avatar[data-state="thinking"]')).toBeTruthy();
    fireEvent.click(capsule);
    fireEvent.click(await screen.findByRole("menuitem", { name: /查看进度/ }));
    expect(ctx.openTab).toHaveBeenCalledWith(expect.stringContaining("turn-capsule"), { dest: "companion" });
  });

  it("replaces the name with the public phase and keeps tool details out of the conversation", async () => {
    const backToInbox = vi.fn();
    const search = vi.fn();
    function Header() {
      const companion = useHostTree((s) => s.companions[0]);
      const voice = useCompanionVoice();
      const [busy, setBusy] = useState(true);
      if (!companion) return null;
      return (
        <>
          <button type="button" onClick={() => setBusy(false)}>
            finish
          </button>
          <MobileCompanionHeader
            turns={[]}
            companion={{ ...companion, blockingCount: 0, activeWorkerCount: 0, activeDelegationCount: 0 }}
            phase={
              busy
                ? {
                    type: "companion.phase",
                    companionId: companion.companionId,
                    turnId: "t",
                    phase: "thinking",
                    startedAt: Date.now(),
                    toolTitle: "A tool label",
                    detail: "Private detail",
                  }
                : null
            }
            hostState={{ connection: "live" }}
            pendingPermissions={0}
            quiet={false}
            voice={voice}
            messages={[]}
            onBack={backToInbox}
            onSearch={search}
          />
        </>
      );
    }
    const ctx = mountWithShell(() => <Header />);
    await waitFor(() =>
      expect(ctx.container.querySelector('.companion-mobile-identity [data-phase="thinking"]')).not.toBeNull(),
    );
    const pill = ctx.container.querySelector(".companion-mobile-identity")!;
    expect(pill.textContent).toBe("思考中");
    expect(ctx.container.textContent).not.toMatch(/Private detail|A tool label/);
    const portrait = ctx.container.querySelector<HTMLElement>(".companion-mobile-portrait .companion-avatar");
    expect(portrait?.style.getPropertyValue("--pw")).toBe("80px");
    const back = screen.getByRole("button", { name: "返回" });
    expect(back.querySelector('svg[data-ic="back"]')).toBeTruthy();
    expect(back.getAttribute("aria-haspopup")).toBeNull();
    fireEvent.click(back);
    expect(backToInbox).toHaveBeenCalledOnce();
    const inspector = screen.getByRole("button", { name: "工作区与详情" });
    expect(inspector.getAttribute("data-act")).toBe("toggle-right");
    expect(inspector.querySelector('svg[data-ic="panelR"]')).not.toBeNull();
    expect(inspector.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(inspector);
    expect(ctx.setRight).toHaveBeenCalledWith(true);
    act(() => ctx.ui.getState().set(() => ({ rightSheet: true })));
    expect(inspector.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(inspector);
    expect(ctx.setRight).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByText("finish"));
    expect(pill.textContent).toBe("Ramulus");
    fireEvent.click(pill);
    fireEvent.click(await screen.findByRole("menuitem", { name: "语音与朗读" }));
    expect(ctx.openSettings).toHaveBeenCalledWith("voice");
    expect(ctx.container.querySelector('.companion-mobile-portrait [data-state="celebrate"]')).toBeNull();
  });

  it("resolves one consistent status tone, announcement flag, and avatar pose across every Companion state", () => {
    const base = {
      companionId: "p1",
      hostId: "h1",
      dataEpoch: "e1",
      slug: "ramulus",
      name: "Ramulus",
      isPrimary: true,
      pinned: false,
      status: "active" as const,
      nativeSessionState: "dormant" as const,
      hasNativeSession: false,
      lastReadSeq: 0,
      appearance: DEFAULT_COMPANION_APPEARANCE,
      workspacePath: "~/.ramulus/companions/ramulus",
      isCustomDirectory: false,
      workspaceUnavailableReason: null,
      runtimeRevision: null,
      memoryRevision: null,
      activeWorkerCount: 0,
      activeDelegationCount: 0,
      unreadCount: 0,
      blockingCount: 0,
      latestActivityAt: null,
      latestMessage: null,
      updatedAt: 0,
    };

    expect(
      resolveCompanionDisplayStatus(base, {
        phase: {
          type: "companion.phase",
          companionId: base.companionId,
          turnId: "queued",
          phase: "queued",
          startedAt: 1,
        },
      }),
    ).toMatchObject({ labelKey: "companion.phase.queued", pose: "idle", live: false });
    expect(resolveCompanionDisplayStatus(base)).toMatchObject({ tone: "ready", announce: false, pose: "idle" });
    expect(resolveCompanionDisplayStatus(base, { quiet: true })).toMatchObject({
      tone: "ready",
      announce: false,
      pose: "sleeping",
    });
    for (const connection of ["connecting", "reconnecting"] as const) {
      expect(resolveCompanionDisplayStatus(base, { connection })).toMatchObject({
        tone: "muted",
        labelKey: "companion.host.reconnecting",
        pose: "idle",
      });
    }
    expect(
      resolveCompanionDisplayStatus(base, { connection: "reconnecting", silentReconnectGrace: true }),
    ).toMatchObject({
      announce: false,
    });
    expect(resolveCompanionDisplayStatus(base, { connection: "offline" })).toMatchObject({
      tone: "offline",
      announce: true,
      pose: "sleeping",
    });
    expect(resolveCompanionDisplayStatus({ ...base, status: "workspace_unavailable" })).toMatchObject({
      tone: "error",
      announce: true,
      pose: "failed",
    });
    expect(resolveCompanionDisplayStatus({ ...base, status: "paused" })).toMatchObject({
      tone: "attention",
      announce: true,
      pose: "sleeping",
    });
    expect(resolveCompanionDisplayStatus({ ...base, blockingCount: 2, activeWorkerCount: 1 })).toMatchObject({
      tone: "attention",
      announce: true,
      live: true,
      pose: "waiting",
    });
    expect(resolveCompanionDisplayStatus({ ...base, activeWorkerCount: 2 })).toMatchObject({
      tone: "working",
      announce: true,
      live: true,
      pose: "running",
      labelValues: { n: 2 },
    });
  });

  it("recovers a rejected inbox pin and keeps pinned search results unique", async () => {
    const ctx = mountWithShell(() => <CompanionList inbox />);
    const shelf = await screen.findByRole("list", { name: "已置顶" });
    expect(shelf.querySelectorAll(".companion-pin-item")).toHaveLength(1);
    const rowCount = () => ctx.container.querySelectorAll(".companion-row").length;
    expect(rowCount()).toBe(2);
    const command = vi.spyOn(ctx.host, "command").mockRejectedValueOnce(new Error("Pin rejected"));
    const pin = async () => {
      fireEvent.click(ctx.container.querySelector(".companion-row-touch-more")!);
      fireEvent.click(await screen.findByRole("menuitem", { name: "置顶伙伴" }));
    };
    await pin();
    expect(await screen.findByText("切换置顶失败")).toBeTruthy();
    expect(command).toHaveBeenCalledWith(
      "companion.configure",
      expect.objectContaining({ patch: { pinned: true } }),
      undefined,
    );
    expect(rowCount()).toBe(2);
    await pin();
    await waitFor(() => expect(shelf.querySelectorAll(".companion-pin-item")).toHaveLength(2));
    expect(rowCount()).toBe(1);
    const name = shelf.querySelectorAll(".companion-pin-name")[1]!.textContent;
    const search = screen.getByRole("textbox", { name: "搜索伙伴" });
    expect(search.closest(".sb-filter.lead")).toBeNull();
    fireEvent.change(search, { target: { value: name } });
    expect(screen.queryByRole("list", { name: "已置顶" })).toBeNull();
    expect(rowCount()).toBe(1);
    expect(ctx.container.querySelector(".companion-row-name")?.textContent).toBe(name);
    fireEvent.change(search, { target: { value: "nothing-matches" } });
    expect(screen.getByText("无匹配").getAttribute("role")).toBe("status");
    fireEvent.change(search, { target: { value: "" } });
    expect(ctx.container.querySelectorAll(".companion-pin-item")).toHaveLength(2);
    await waitFor(() => expect(ctx.host.getState().companions.find((c) => c.name === name)?.pinned).toBe(true));
    fireEvent.click(ctx.container.querySelectorAll(".companion-pin-act.is-more")[1]!);
    fireEvent.click(await screen.findByRole("menuitem", { name: "取消置顶" }));
    await waitFor(() => expect(rowCount()).toBe(2));
    expect(ctx.openTab).not.toHaveBeenCalled();
  });

  it("keeps the swipe action local to a conversation, including cancellation", async () => {
    const ctx = mountWithShell(() => <CompanionList inbox />);
    await screen.findByRole("list", { name: "已置顶" });
    const row = ctx.container.querySelector<HTMLElement>(".companion-list .swipe-row")!;
    const content = row.querySelector(".swipe-content")!;
    function swipe(id: number, cancel: boolean) {
      const p = { pointerId: id, pointerType: "touch", isPrimary: true, clientX: 235, clientY: 90 };
      fireEvent.pointerDown(content, p);
      fireEvent.pointerMove(content, { ...p, clientX: 163 });
      fireEvent[cancel ? "pointerCancel" : "pointerUp"](content, { ...p, clientX: 163 });
    }
    swipe(32, true);
    expect(row.dataset.swipeOpen).toBeUndefined();
    swipe(33, false);
    expect(row.dataset.swipeOpen).toBe("right");
    fireEvent.click(within(row).getByRole("button", { name: "置顶伙伴" }));
    await waitFor(() => expect(ctx.container.querySelectorAll(".companion-pin-item")).toHaveLength(2));
    expect(ctx.openTab).not.toHaveBeenCalled();
  });

  it.each(["only-A", undefined])(
    "keeps Talk ready and reuses the available tail when a trace opens (matter %s)",
    async (matter) => {
      const id = "companion-ramulus";
      const turn = createFixtureState().companionTurns[id]![0]!;
      function Split() {
        const stream = useCompanionStream(id, matter, { includeDraft: false });
        const [detail, show] = useState(false);
        return (
          <>
            <button type="button" onClick={() => show(true)}>
              Open trace
            </button>
            <output>{stream.status}</output>
            {detail && <CompanionTurnDetailView companionId={id} turn={{ ...turn, publicDelivery: "published" }} />}
          </>
        );
      }
      const ctx = mountWithShell(
        () => <Split />,
        "en",
        (fixture) => {
          vi.spyOn(fixture.companion!, "messages");
        },
      );
      await screen.findByText("ready");
      const active = () => ctx.host.getCompanionConversation?.(id);
      expect(active()?.matterId ?? undefined).toBe(matter);
      const messages = vi.mocked(ctx.fixture.companion!.messages);
      fireEvent.click(screen.getByRole("button", { name: "Open trace" }));
      await screen.findByRole("region", { name: "Execution trace" });
      if (matter) {
        await waitFor(() => expect(messages).toHaveBeenCalledTimes(2));
        await act(async () => {
          await messages.mock.results[1]!.value;
        });
      }
      expect(screen.getByText("ready")).toBeTruthy();
      expect(active()?.matterId ?? undefined).toBe(matter);
      expect(messages.mock.calls.map(([, query]) => query?.matterId)).toEqual(
        matter ? [matter, undefined] : [undefined],
      );
    },
  );

  it("lists Companions by Host with status and previews, switches Companions, renders Workbench-native Crumb/TopActions, and reuses Workbench FilesPanel in CompanionPanel", async () => {
    const Crumb = companionDestination.Crumb;
    const TopActions = companionDestination.TopActions;
    function Harness() {
      const tab = useUi((s) => s.rtab.companion ?? "activity");
      const companions = useHostTree((s) => s.companions);
      const selectedRef = useUi((s) => s.selectedCompanionRef);
      const active = companions.find((p) => p.companionId === selectedRef?.companionId) ?? companions[0] ?? null;
      const activeTabKey = active ? `companion-talk:${active.companionId}` : null;
      return (
        <div>
          <div className="sbb">
            <CompanionList />
          </div>
          <Crumb tabKey={activeTabKey} />
          {TopActions ? <TopActions tabKey={activeTabKey} /> : null}
          <CompanionPanel tab={tab} activeKey={activeTabKey} seat="dock" />
        </div>
      );
    }
    const ctx = mountWithShell(() => <Harness />, "zh-CN");

    await waitFor(() => expect(ctx.host.getState().companions.length).toBeGreaterThanOrEqual(3));

    // Pinned Companions render in the top portrait showcase; unpinned Companions render as Host rows with 1-click Pin & More triggers.
    const pinnedTile = await screen.findByRole("button", { name: /^Ramulus · 已置顶/ });
    expect(pinnedTile).toBeTruthy();
    expect(document.querySelector(".companion-pin-shelf")).not.toBeNull();
    const owlRow = await screen.findByRole("button", { name: "Owl · 代码审阅 · 处理中" });
    expect(owlRow.querySelector('.companion-avatar[data-state="running"][data-motion="calm"]')).not.toBeNull();
    expect(owlRow.querySelector(".companion-row-preview-text")?.textContent?.trim()).toBeTruthy();
    expect(screen.getByRole("button", { name: "Otter · 值守官" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Owl · 代码审阅 · 更多操作" }).length).toBeGreaterThanOrEqual(1);

    // 1-click pinning promotes any Companion into the top showcase; Primary Companion can also unpin freely.
    fireEvent.click(screen.getByRole("button", { name: "Owl · 代码审阅 · 置顶伙伴" }));
    await waitFor(() => expect(document.querySelectorAll(".companion-pin-item")).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Ramulus · 取消置顶" }));
    await waitFor(() => expect(document.querySelectorAll(".companion-pin-item")).toHaveLength(1));
    // Re-pin Ramulus and unpin Owl to verify round-trip stability
    fireEvent.click(screen.getByRole("button", { name: "Ramulus · 置顶伙伴" }));
    await waitFor(() => expect(document.querySelectorAll(".companion-pin-item")).toHaveLength(2));
    fireEvent.click(screen.getByRole("button", { name: "Owl · 代码审阅 · 取消置顶" }));
    await waitFor(() => expect(document.querySelectorAll(".companion-pin-item")).toHaveLength(1));

    // Switching Companions clears stale peeked turn IDs.
    const owlRowAgain = await screen.findByRole("button", { name: "Owl · 代码审阅 · 处理中" });
    const pinnedRamulus = await screen.findByRole("button", { name: /^Ramulus · 已置顶/ });
    const list = owlRowAgain.closest<HTMLElement>(".companion-list")!;
    const highlight = list.querySelector<HTMLElement>(".companion-selection")!;
    vi.spyOn(list, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 40, 280, 400));
    vi.spyOn(owlRowAgain.parentElement!, "getBoundingClientRect").mockReturnValue(new DOMRect(10, 240, 280, 56));
    vi.spyOn(pinnedRamulus.parentElement!, "getBoundingClientRect").mockReturnValue(new DOMRect(99, 90, 102, 118));
    ctx.ui.getState().set(() => ({ companionPeekRunId: "pt-ram-1" }));
    fireEvent.click(owlRowAgain);
    await waitFor(() => expect(ctx.ui.getState().selectedCompanionRef?.companionId).toBe("companion-owl"));
    expect(ctx.ui.getState().companionPeekRunId).toBeNull();
    expect(owlRowAgain.getAttribute("aria-current")).toBe("page");
    expect(highlight.dataset.ready).toBe("true");
    expect(highlight.dataset.pinned).toBeUndefined();
    expect(highlight.style.getPropertyValue("--ty")).toBe("200px");
    expect(highlight.style.getPropertyValue("--tw")).toBe("280px");
    expect(owlRowAgain.querySelector('[data-state="running"] .companion-puppet-rig')).not.toBeNull();
    fireEvent.click(pinnedRamulus);
    await waitFor(() => expect(ctx.ui.getState().selectedCompanionRef?.companionId).toBe("companion-ramulus"));
    expect(list.querySelector(".companion-selection")).toBe(highlight);
    expect(list.dataset.animated).toBe("true");
    expect(highlight.dataset.pinned).toBe("true");
    expect(highlight.style.getPropertyValue("--tx")).toBe("89px");
    expect(highlight.style.getPropertyValue("--th")).toBe("118px");
    expect(owlRowAgain.querySelector(".companion-puppet-rig")).toBeNull();
    const filter = within(list).getByRole("textbox");
    fireEvent.change(filter, { target: { value: "no-match" } });
    expect(highlight.dataset.ready).toBeUndefined();
    fireEvent.change(filter, { target: { value: "" } });

    // TopActions open Look Studio and Settings as real Companion Stage tabs.
    const studioBtn = screen.getAllByRole("button", { name: "形象工坊" })[0]!;
    fireEvent.click(studioBtn);
    expect(ctx.openTab).toHaveBeenCalledWith("companion-studio:companion-ramulus", { dest: "companion", beside: true });

    // Projects has a direct entry, while Memory stays under Overview.
    expect(companionDestination.right?.tabs.map((tab) => tab.id)).toEqual([
      "overview",
      "workspaces",
      "work",
      "files",
      "capabilities",
    ]);

    // Overview: Compact Companion header + Needs you leads (with live Delegation Handoff Card), then In progress with Workers.
    await screen.findByRole("region", { name: "需要你" });
    await screen.findByText("审阅发布前中英文文档对齐");
    expect(await screen.findByText("E2E 日志分诊")).toBeTruthy();

    // The flat Work list retains delegation attachments as draggable file targets.
    ctx.ui.getState().set((s) => ({ rtab: { ...s.rtab, companion: "work" } }));
    await screen.findByRole("list", { name: "事项与委派" });
    const attachment = await screen.findByRole("button", { name: "scroll-bench.json" });
    const transfer = new DataTransfer();
    fireEvent.dragStart(attachment, { dataTransfer: transfer });
    expect(transfer.getData(TAB_DRAG_TYPE)).toBe("file:companionfs_companion-ramulus:artifacts/scroll-bench.json");
    fireEvent.dragEnd(attachment);
    const report = await ctx.fixture.readFile("companionfs_companion-ramulus", "artifacts/scroll-bench.json");
    expect(JSON.parse(report.text ?? "{}")).toMatchObject({ messages: 1200 });

    // The Memory panel previews private notes without a storage meter or legacy confirmation prompts.
    ctx.ui.getState().set((s) => ({ rtab: { ...s.rtab, companion: "memory" } }));
    await screen.findByText("仅此伙伴私有");
    const memories = await screen.findByRole("region", { name: "记忆" });
    await within(memories).findByText("发布窗口约定");
    expect(memories.textContent).not.toMatch(/MEMORY\.md|记忆变动需确认|发布窗口规则存在冲突|9×/);

    // Files: reuses Workbench `<FilesPanel>` directly on virtual `companionfs_<companionId>` and opens files into Companion Stage tabs.
    const listFiles = vi.spyOn(ctx.fixture, "listFiles");
    await act(async () => {
      ctx.ui.getState().set((s) => ({ rtab: { ...s.rtab, companion: "files" } }));
    });
    const rootRead = listFiles.mock.calls.findIndex(
      ([id, path]) => id === "companionfs_companion-ramulus" && path === "",
    );
    expect(rootRead).toBeGreaterThanOrEqual(0);
    await act(async () => {
      await listFiles.mock.results[rootRead]!.value;
    });
    const files = within(screen.getByRole("tree"));
    expect(files.getByRole("treeitem", { name: "AGENTS.md" })).toBeTruthy();
    expect(files.getByRole("treeitem", { name: "SOUL.md" })).toBeTruthy();
    const filterInput = screen.getByLabelText("搜索工作区");
    // Search loads a separate file index. Wait for the actual read as for
    // the directory above, then inspect only this inspector's tree.
    const index = vi.spyOn(ctx.host, "workspaceFiles");
    fireEvent.change(filterInput, { target: { value: "SOUL" } });
    await waitFor(() => expect(index).toHaveBeenCalledWith("companionfs_companion-ramulus", false));
    await act(async () => {
      await index.mock.results[0]!.value;
    });
    expect(files.getByRole("treeitem", { name: "SOUL.md" })).toBeTruthy();
    expect(files.queryByRole("treeitem", { name: "AGENTS.md" })).toBeNull();
    fireEvent.change(filterInput, { target: { value: "" } });
    const agentsRow = await files.findByRole("treeitem", { name: "AGENTS.md" });
    fireEvent.click(agentsRow);
    expect(ctx.openTab).toHaveBeenCalledWith(
      "file:companionfs_companion-ramulus:AGENTS.md",
      expect.objectContaining({ dest: "companion" }),
    );

    // An older Host exposes Library switches without a separate Computer permission group.
    ctx.ui.getState().set((s) => ({ rtab: { ...s.rtab, companion: "capabilities" } }));
    expect(screen.queryByRole("switch", { name: /电脑操控/ })).toBeNull();
    expect(document.querySelector(".companion-computer-pane")).toBeNull();
    expect(screen.queryByText(/次\/分/)).toBeNull();

    await screen.findByRole("switch", { name: "playwright" });
    await screen.findByRole("button", { name: "能力" });
    expect(document.querySelector(".companion-capability-summary-hero")).toBeNull();
    expect(screen.queryByText("ramulus-companion-main")).toBeNull();
    expect(screen.queryByText("工作区访问权限")).toBeNull();
  });

  it("omits the redundant bottom New Companion button in the sidebar and allows deleting any Companion (including Default Companion) with auto-succession and 0-Companion empty state", async () => {
    const ctx = mountWithShell(
      () => (
        <div className="sbb">
          <CompanionList />
        </div>
      ),
      "zh-CN",
    );

    await waitFor(() => expect(ctx.host.getState().companions.length).toBeGreaterThanOrEqual(3));

    const filter = await screen.findByRole("textbox", { name: "筛选伙伴…" });
    expect(filter.closest(".sb-filter.lead")).toBeTruthy();

    // Sidebar list should not render the redundant bottom `+ 创建新伙伴` button (header `+` and Host section `+` already exist).
    expect(document.querySelector(".companion-list-add-btn")).toBeNull();
    expect(screen.queryByRole("button", { name: "创建新伙伴" })).toBeNull();

    // Default Companion (Ramulus) menu allows direct deletion without blocking.
    fireEvent.click(screen.getByRole("button", { name: "Ramulus · 更多操作" }));
    const defaultDeleteItem = await screen.findByRole("menuitem", { name: "删除" });
    expect(defaultDeleteItem.getAttribute("aria-disabled")).toBeNull();
    ctx.ui.getState().set((s) => ({
      selectedCompanionRef: { hostId: "local", dataEpoch: "epoch-fixture", companionId: "companion-ramulus" },
      groups: { ...s.groups, "companion@companion-ramulus": createGroup(["companion-talk:companion-ramulus"]) },
    }));
    fireEvent.click(defaultDeleteItem);

    // Confirmation dialog explains auto-transfer of Default Companion status and deletes on confirm.
    const defaultDialog = await screen.findByRole("dialog", { name: "删除「Ramulus」？" });
    expect(defaultDialog.textContent).toContain("「Owl · 代码审阅」将成为这台 Host 的默认伙伴");
    expect(defaultDialog.textContent).toContain("记忆恢复历史");
    expect(defaultDialog.textContent).toContain("仍保存在原文件夹");
    expect(defaultDialog.textContent).toContain(ctx.host.getState().companions.find((c) => c.isPrimary)!.workspacePath);
    const command = vi.spyOn(ctx.host, "command");
    fireEvent.click(within(defaultDialog).getByRole("button", { name: "删除" }));

    await waitFor(() =>
      expect(ctx.host.getState().companions.some((p) => p.companionId === "companion-ramulus")).toBe(false),
    );
    expect(ctx.host.getState().primaryCompanionId).toBe("companion-owl");
    expect(ctx.ui.getState().selectedCompanionRef?.companionId).toBe("companion-owl");
    expect(ctx.ui.getState().groups["companion@companion-ramulus"]).toBeUndefined();
    expect(await screen.findByText("已删除「Ramulus」")).toBeTruthy();
    expect(command.mock.calls[0]?.slice(0, 2)).toEqual([
      "companion.delete",
      { companionId: "companion-ramulus", deleteFiles: false },
    ]);

    // Delete remaining Companions down to 0 -> primaryCompanionId and selectedCompanionRef both clear cleanly.
    for (const remaining of [...ctx.host.getState().companions]) {
      const menuBtn = screen.getAllByRole("button", { name: `${remaining.name} · 更多操作` })[0]!;
      fireEvent.click(menuBtn);
      const delItem = await screen.findByRole("menuitem", { name: "删除" });
      fireEvent.click(delItem);
      const dlg = await screen.findByRole("dialog", { name: `删除「${remaining.name}」？` });
      fireEvent.click(within(dlg).getByRole("button", { name: "删除" }));
      await waitFor(() =>
        expect(ctx.host.getState().companions.some((p) => p.companionId === remaining.companionId)).toBe(false),
      );
    }
    expect(ctx.host.getState().companions).toEqual([]);
    expect(ctx.host.getState().primaryCompanionId).toBeNull();
    expect(ctx.ui.getState().selectedCompanionRef).toBeNull();
  });

  it("does not expose a redundant global Settings Companion tab or legacy set.companion.* search anchors", () => {
    const zhI18n = createI18n("zh-CN");
    const t: T = (key, values) => translate(zhI18n, key, values);
    const baseCtx = { t, isVirtualKb: false, isTouch: false, executors: [], shortcuts: defaultShortcutPrefs() };
    expect(isSettingPageId("companion")).toBe(false);
    const companionHits = searchSettings("companion", baseCtx);
    expect(companionHits.some((h) => h.target?.startsWith("set.companion."))).toBe(false);
    expect(companionHits.some((h) => h.target === "set.notify.section")).toBe(true);
    expect(companionHits.some((h) => h.target === "set.rail.section")).toBe(true);
  });
});

describe("CompanionStream virtualizer, published progress & Outbox / silent reconnect grace", () => {
  it("distinguishes a missing final report from a reported result without changing slot state", () => {
    expect(workerDisplayStatus({ status: "idle", reportSummary: null })).toBe("unreported");
    expect(workerDisplayStatus({ status: "idle", reportSummary: "Done" })).toBe("idle");
    expect(workerDisplayStatus({ status: "running", reportSummary: "Partial" })).toBe("running");
  });

  it("renders virtualized public rows, keeps each update and restarts the dots for its next reply, and displays Outbox & silent reconnect grace banner", async () => {
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    const origClientH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    const origOffsetH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
    const origScrollH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "scrollHeight");

    HTMLElement.prototype.getBoundingClientRect = function getRectMock() {
      return {
        width: 640,
        height: this.classList?.contains("companion-stream-scroll") ? 600 : 120,
        top: 0,
        left: 0,
        right: 640,
        bottom: 600,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      };
    };
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 600 });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 120 });
    Object.defineProperty(HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get() {
        return this.classList.contains("companion-msg-body") ? 720 : 600;
      },
    });

    const onReconcile = vi.fn().mockResolvedValue(undefined);
    const onRetry = vi.fn().mockResolvedValue(undefined);
    const onDismiss = vi.fn().mockResolvedValue(undefined);

    try {
      const baseMessages: CompanionPublicMessage[] = [
        {
          messageId: "pm-1",
          companionId: "companion-ramulus",
          hostId: "local",
          seq: 1,
          role: "user",
          intent: null,
          urgency: "normal",
          matterId: null,
          turnId: null,
          clientCommandId: null,
          sourceKind: "chat",
          sourceLabel: null,
          text: "Summarize today's CI checks",
          choices: [],
          artifacts: [],
          refs: [],
          execSummary: null,
          createdAt: Date.now() - 20_000,
        },
        {
          messageId: "pm-prog-1",
          companionId: "companion-ramulus",
          hostId: "local",
          seq: 2,
          role: "companion",
          intent: "progress",
          urgency: "normal",
          matterId: null,
          turnId: "pt-1",
          clientCommandId: null,
          sourceKind: "chat",
          sourceLabel: null,
          text: "Collected 14 test suites from CI runner",
          choices: [],
          artifacts: [],
          refs: [],
          execSummary: null,
          createdAt: Date.now() - 15_000,
        },
        {
          messageId: "pm-ans-1",
          companionId: "companion-ramulus",
          hostId: "local",
          seq: 3,
          role: "companion",
          intent: "answer",
          urgency: "normal",
          matterId: null,
          turnId: "pt-1",
          clientCommandId: null,
          sourceKind: "chat",
          sourceLabel: null,
          text: "All 14 suites passed cleanly.",
          choices: [],
          artifacts: [],
          refs: [{ kind: "file", workspaceId: "w-main", path: "README.md" }],
          execSummary: {
            durationMs: 420,
            toolCount: 2,
            workerCount: 0,
            delegationCount: 0,
            publicDelivery: "published",
          },
          createdAt: Date.now() - 10_000,
        },
      ];

      const outboxItems: CompanionOutboxItem[] = [
        {
          commandId: "cmd-outbox-1",
          companionId: "companion-ramulus",
          commandType: "companion.send",
          createdAt: Date.now() - 2_000,
          updatedAt: Date.now() - 1_000,
          payload: { text: "Queued follow-up check" },
          status: "unconfirmed",
          attemptCount: 2,
          errorCode: null,
          errorMessage: "Connection interrupted",
          receipt: null,
          reconciledAt: Date.now(),
          canExplicitRetry: true,
        },
      ];

      function StreamHarness() {
        const stream = useCompanionStream("companion-ramulus");
        const voice = useCompanionVoice();
        const summary = useHostTree((s) => s.companions.find((p) => p.companionId === "companion-ramulus") ?? null);
        const [showDisconnect, setShowDisconnect] = useState(false);
        const [step, setStep] = useState(0);
        const [reading, setReading] = useState(false);
        const companions = step === 0 ? stream.messages : baseMessages.slice(0, step);
        if (!summary) return null;
        return (
          <div>
            <button type="button" onClick={() => setShowDisconnect((v) => !v)}>
              trigger-reconnect-notice
            </button>
            <button type="button" onClick={() => setStep((current) => current + 1)}>
              advance-reply
            </button>
            <button type="button" onClick={() => setReading((v) => !v)}>
              switch-phase
            </button>
            <CompanionStream
              hostId="local"
              companion={summary}
              messages={companions}
              status="ready"
              error={null}
              hasOlder={false}
              hasNewer={false}
              loadingOlder={false}
              loadingNewer={false}
              loadOlder={stream.loadOlder}
              loadNewer={stream.loadNewer}
              reload={stream.reload}
              scrollAnchorSeq={null}
              setScrollAnchorSeq={stream.setScrollAnchorSeq}
              activity={step === 4 ? null : reading ? "reading_memory" : "thinking"}
              replyTurnId={step === 0 ? "previous" : "pt-1"}
              outbox={step === 0 ? outboxItems : []}
              disconnectNoticeVisible={showDisconnect}
              voice={voice}
              onAnswerChoice={stream.answerChoice}
              onReconcileOutbox={onReconcile}
              onRetryOutbox={onRetry}
              onDismissOutbox={onDismiss}
              onUsePrompt={() => {}}
            />
          </div>
        );
      }

      const ctx = mountWithShell(() => <StreamHarness />, "en");
      await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));

      // Progress uses the same virtualized message rows as the final reply.
      await waitFor(() => expect(document.querySelectorAll(".companion-vrow").length).toBeGreaterThanOrEqual(2));
      expect(document.querySelector(".companion-stream-wrap .jump.is-live")?.textContent).toBe(
        "Replying · jump to latest",
      );
      const feedback = document.querySelector(".companion-reply-status");
      expect(feedback?.querySelector(".companion-avatar")).toBeNull();
      expect(feedback?.querySelectorAll(".companion-typing-bubble .companion-stream-dots > span")).toHaveLength(3);
      expect(feedback?.closest(".companion-vrow")).toBeNull();
      expect(document.querySelector(".companion-milestones")).toBeNull();
      expect(document.querySelector(".companion-milestones-toggle")).toBeNull();
      await waitFor(() => expect(document.querySelector('[data-row-key="pm-ram-2"]')).toBeTruthy());
      const card = await screen.findByRole("group", { name: "E2E 日志分诊" });
      expect(card.querySelector('.companion-avatar[data-species="ramulus"][data-state="running"]')).toBeTruthy();
      expect(card.closest(".companion-vrow")?.getAttribute("data-row-key")).toBe("pm-ram-2");
      expect(document.querySelectorAll(".companion-worker-card")).toHaveLength(1);
      expect(card.textContent).not.toContain("超时日志");
      expect(card.textContent).not.toContain("滚动延迟样本");
      expect(within(card).getByRole("status").textContent).toBe("Running");
      fireEvent.click(within(card).getByRole("button", { name: /E2E 日志分诊/ }));
      expect(ctx.setRtab).toHaveBeenCalledWith("work");
      expect(ctx.ui.getState().companionWorkerTarget).toEqual({
        companionId: "companion-ramulus",
        workerId: "wrk-e2e-triage",
      });
      const command = vi.spyOn(ctx.host, "command");
      expect(within(card).queryByRole("button", { name: "Stop task" })).toBeNull();
      const more = within(card).getByRole("button", { name: "More actions" });
      fireEvent.click(more);
      const instruction = await screen.findByLabelText("Send instruction");
      expect(instruction.closest("form")?.textContent).toContain("Running in background");
      expect(instruction.closest("form")?.querySelector('.companion-avatar[data-state="running"]')).toBeTruthy();
      expect(document.activeElement).toBe(instruction);
      const submit = screen.getByRole("button", { name: "Send" });
      expect(submit.hasAttribute("disabled")).toBe(true);
      fireEvent.change(instruction, { target: { value: "  " } });
      expect(submit.hasAttribute("disabled")).toBe(true);
      fireEvent.change(instruction, { target: { value: "Check the last batch" } });
      fireEvent.keyDown(instruction, { key: "Enter", isComposing: true, keyCode: 229 });
      expect(command).not.toHaveBeenCalledWith("companion.worker.send", expect.anything(), expect.anything());
      fireEvent.keyDown(instruction, { key: "Enter" });
      await waitFor(() =>
        expect(command).toHaveBeenCalledWith(
          "companion.worker.send",
          {
            companionId: "companion-ramulus",
            workerId: "wrk-e2e-triage",
            text: "Check the last batch",
          },
          expect.any(String),
        ),
      );
      await waitFor(() => expect(instruction.isConnected).toBe(false));
      fireEvent.click(more);
      fireEvent.click(await screen.findByRole("button", { name: "Stop task" }));
      const stopped = await screen.findByText("Stopped");
      expect(
        stopped.closest(".companion-worker-card")?.querySelector('.companion-avatar[data-state="sleeping"]'),
      ).toBeTruthy();
      expect(stopped.closest(".companion-vrow")?.getAttribute("data-row-key")).toBe("pm-ram-2");
      expect(stopped.closest(".companion-worker-card")?.querySelector("button")).toBeNull();
      expect(command).toHaveBeenCalledWith(
        "companion.worker.stop",
        {
          companionId: "companion-ramulus",
          workerId: "wrk-e2e-triage",
        },
        undefined,
      );
      command.mockRestore();
      expect(document.querySelector('[data-row-key="pm-ram-3"]')).toBeTruthy();
      expect(screen.getByText(/已完成主工作区巡检|Workspace looks clean/)).toBeTruthy();
      for (const selector of [".companion-msg-user-bubble", ".companion-msg-body"]) {
        const message = document.querySelector(selector)!;
        const press = new PointerEvent("contextmenu", { bubbles: true, cancelable: true, pointerType: "touch" });
        expect(fireEvent(message, press)).toBe(true);
        expect(screen.queryByRole("menu")).toBeNull();
      }

      const nextProgress = { ...baseMessages[1]!, messageId: "next-progress", seq: 3, text: "Checking CI logs" };
      const milestones = [baseMessages[1]!, nextProgress];
      expect(findCompanionMessageMatches(milestones, "ci")).toEqual(["pm-prog-1", "next-progress"]);
      expect(companionReplyKey("pt-1", milestones)).toBe(nextProgress.messageId);
      expect(companionReplyKey("pt-1", [...milestones, { ...nextProgress, turnId: "bg", messageId: "wake" }])).toBe(
        nextProgress.messageId,
      );
      expect(companionReplyKey("pt-1", [{ ...nextProgress, text: "Replayed" }])).toBe(nextProgress.messageId);
      const question = { ...baseMessages[1]!, choices: [{ id: "pick", label: "Keep", chosen: false }], seq: 4 };
      const phase: CompanionStreamPhase = {
        type: "companion.phase",
        companionId: "companion-ramulus",
        turnId: "pt-1",
        phase: "thinking",
        startedAt: 1,
      };
      const progress = { ...baseMessages[1]!, text: "**Checking**\nreports" };
      const followUp = { ...baseMessages[0]!, turnId: "next", seq: 6 };
      expect(companionProgressLabel(phase, [baseMessages[1]!, progress, followUp])).toBe("Checking reports");
      expect(companionProgressLabel({ ...phase, phase: "queued" }, [progress])).toBe("");
      expect(companionProgressLabel({ ...phase, companionId: "other" }, [progress])).toBe("");
      expect(companionProgressLabel({ ...phase, turnId: "other" }, [progress])).toBe("");
      expect(companionProgressLabel({ ...phase, phase: "waiting" }, [progress])).toBe("");
      expect(companionProgressLabel(phase, [progress, question])).toBe("");
      expect(companionProgressLabel(phase, [progress, baseMessages[2]!, followUp])).toBe("");

      // Outbox card exposes Reconcile, Retry, and Dismiss actions
      expect(screen.getByText("Queued follow-up check")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Check receipt" }));
      expect(onReconcile).toHaveBeenCalledWith("cmd-outbox-1");
      fireEvent.click(screen.getByRole("button", { name: "Retry send" }));
      expect(onRetry).not.toHaveBeenCalled();
      const confirmation = await screen.findByRole("dialog");
      expect(confirmation.textContent).toContain("twice");
      fireEvent.click(within(confirmation).getByRole("button", { name: "Retry send" }));
      await waitFor(() => expect(onRetry).toHaveBeenCalledWith("cmd-outbox-1"));
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      expect(onDismiss).toHaveBeenCalledWith("cmd-outbox-1");

      const advance = screen.getByRole("button", { name: "advance-reply" });
      const switchPhase = screen.getByRole("button", { name: "switch-phase" });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const tick = (ms: number) =>
        act(() => {
          vi.advanceTimersByTime(ms);
        });
      fireEvent.click(advance);
      const initialDots = document.querySelector(".companion-typing-bubble")!;
      tick(1999);
      expect(initialDots.textContent).toBe("");
      expect(initialDots.querySelector(".shine")).toBeNull();
      tick(1);
      expect(initialDots.textContent).toBe("Thinking");
      const label = initialDots.querySelector(".companion-typing-label .shine");
      expect(label?.textContent).toBe("Thinking");
      expect(label?.childElementCount).toBe(0);
      fireEvent.click(switchPhase);
      tick(500);
      fireEvent.click(switchPhase);
      tick(1000);
      expect(initialDots.textContent).toBe("Thinking");
      fireEvent.click(switchPhase);
      tick(800);
      expect(initialDots.textContent).toBe("Reading memory");
      expect(label?.textContent).toBe("Reading memory");
      expect(document.querySelector(".companion-typing-bubble")).toBe(initialDots);
      fireEvent.click(advance);
      vi.useRealTimers();
      const progressRow = await screen.findByText(baseMessages[1]!.text);
      expect(progressRow.closest(".companion-msg-bubble")?.getAttribute("data-intent")).toBe("progress");
      const nextDots = document.querySelector(".companion-typing-bubble");
      expect(nextDots).not.toBe(initialDots);
      expect(nextDots?.querySelectorAll(".companion-stream-dots > span")).toHaveLength(3);
      expect(nextDots?.textContent).toBe("");
      expect(progressRow.compareDocumentPosition(nextDots!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      const body = progressRow.closest(".companion-msg-body")!;
      const fold = body.parentElement!.querySelector("button.user-fold-btn")!;
      expect(body.hasAttribute("data-progress-preview")).toBe(true);
      expect(fold.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(fold);
      expect(body.hasAttribute("data-progress-preview")).toBe(false);
      expect(fold.getAttribute("aria-expanded")).toBe("true");
      expect(body.textContent?.trim()).toBe(baseMessages[1]!.text);
      fireEvent.click(fold);
      expect(body.hasAttribute("data-progress-preview")).toBe(true);
      expect(document.querySelector(".companion-typing-bubble")).toBe(nextDots);

      // silent reconnect grace: hidden during brief disconnect, shown when disconnectNoticeVisible becomes true
      expect(screen.queryByText("Reconnecting to Host… showing cached messages")).toBeNull();
      expect(typeof ctx.host.getState().silentReconnectGrace).toBe("boolean");
      expect(
        document.querySelector(".companion-typing-row, .companion-phase-row, .companion-typing-cancel-btn"),
      ).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "trigger-reconnect-notice" }));
      expect(screen.getByText("Reconnecting to Host… showing cached messages")).toBeTruthy();
      expect(document.querySelector(".companion-reply-status")).toBeNull();
      expect(screen.getByText(baseMessages[1]!.text)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "trigger-reconnect-notice" }));
      expect(document.querySelector(".companion-reply-status")).toBeTruthy();
      const beforeAnswer = document.querySelector(".companion-typing-bubble");
      fireEvent.click(advance);
      expect(await screen.findByText(baseMessages[2]!.text)).toBeTruthy();
      expect(document.querySelector('[data-intent="answer"] .user-fold-btn')).toBeNull();
      expect(document.querySelector('[data-intent="answer"] [data-progress-preview]')).toBeNull();
      expect(screen.getAllByText(baseMessages[1]!.text)).toHaveLength(1);
      expect(document.querySelectorAll(".companion-typing-bubble .companion-stream-dots > span")).toHaveLength(3);
      expect(document.querySelector(".companion-typing-bubble")).not.toBe(beforeAnswer);
      expect(document.querySelector(".companion-typing-label")).toBeNull();
      fireEvent.click(advance);
      expect(document.querySelector(".companion-reply-status")).toBeNull();
    } finally {
      vi.useRealTimers();
      HTMLElement.prototype.getBoundingClientRect = origRect;
      if (origClientH) Object.defineProperty(HTMLElement.prototype, "clientHeight", origClientH);
      if (origOffsetH) Object.defineProperty(HTMLElement.prototype, "offsetHeight", origOffsetH);
      if (origScrollH) Object.defineProperty(HTMLElement.prototype, "scrollHeight", origScrollH);
      else Reflect.deleteProperty(HTMLElement.prototype, "scrollHeight");
    }
  });

  it("hands off plain text immediately, protects the next draft and restores unsubmitted text on error", async () => {
    const saved = vi.fn();
    let confirm!: () => void;
    const delayed = new Promise<void>((resolve) => {
      confirm = resolve;
    });
    const onSend = vi.fn(() => delayed);

    function CompanionComposerHarness() {
      const summary = useHostTree((s) => s.companions.find((p) => p.companionId === "companion-ramulus") ?? null);
      const companions = useHostTree((s) => s.companions);
      const voice = useCompanionVoice();
      const [draft, setDraftState] = useState<CompanionLocalDraft | null>(null);
      if (!summary) return null;
      return (
        <CompanionComposer
          companion={summary}
          companions={companions}
          matters={[]}
          activeMatter={null}
          draft={draft}
          setDraft={(text, opts) => {
            saved(text, opts);
            setDraftState({
              companionId: "companion-ramulus",
              text,
              matterId: opts?.matterId ?? null,
              mode: opts?.mode ?? "queue",
              updatedAt: Date.now(),
            });
          }}
          clearDraft={async () => setDraftState(null)}
          voice={voice}
          onClearMatter={() => {}}
          onSend={onSend}
        />
      );
    }

    const ctx = mountWithShell(() => <CompanionComposerHarness />, "zh-CN");
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));
    await waitFor(() => expect(document.querySelector(".composer .composer-editor")).not.toBeNull());

    const editor = document.querySelector<HTMLElement>(".composer .composer-editor")!;
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "帮我整理今天的待办事项" }));
    await waitFor(() => expect(editor.textContent).toBe("帮我整理今天的待办事项"));
    fireEvent.click(document.querySelector(".composer .send.morph")!);
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(editor.textContent).toBe(""));
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "下一条消息" }));
    expect(document.querySelector<HTMLButtonElement>(".composer .send.morph")?.disabled).toBe(false);
    confirm();
    await waitFor(() => expect(document.querySelector(".composer .send.morph .spin")).toBeNull());
    expect(editor.textContent).toBe("下一条消息");

    let fail!: (error: Error) => void;
    onSend.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          fail = reject;
        }),
    );
    fireEvent.click(document.querySelector(".composer .send.morph")!);
    await waitFor(() => expect(editor.textContent).toBe(""));
    fail(new Error("Outbox unavailable"));
    await waitFor(() => expect(editor.textContent).toBe("下一条消息"));
    expect(saved).toHaveBeenLastCalledWith("下一条消息", expect.objectContaining({ immediate: true }));
    expect(document.querySelector(".composer .blocked-note")).toBeTruthy();

    onSend.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          fail = reject;
        }),
    );
    fireEvent.click(document.querySelector(".composer .send.morph")!);
    await waitFor(() => expect(editor.textContent).toBe(""));
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "保留新草稿" }));
    fail(new Error("Still unavailable"));
    await waitFor(() => expect(document.querySelector(".composer .send.morph .spin")).toBeNull());
    expect(editor.textContent).toBe("保留新草稿");
    expect(saved.mock.calls.at(-1)?.[0]).toBe("保留新草稿");
  });

  it("keeps the phone empty state folded, then reveals Agent and model pickers after focus", async () => {
    const stop = vi.fn(async () => {});
    const send = vi.fn(async () => true);
    function PhoneComposer() {
      const companions = useHostTree((s) => s.companions);
      const voice = useCompanionVoice();
      const [turn, setTurn] = useState("a");
      if (!companions[0]) return null;
      return (
        <FormTierContext.Provider value="mobile">
          <button type="button" onClick={() => setTurn("b")}>
            next turn
          </button>
          <CompanionComposer
            companion={companions[0]}
            companions={companions}
            matters={[]}
            activeMatter={null}
            runningTurnId={turn}
            onStop={stop}
            onConfigureExec={async () => {}}
            onConfigurePermission={async () => {}}
            draft={null}
            setDraft={() => {}}
            clearDraft={async () => {}}
            voice={voice}
            onClearMatter={() => {}}
            onSend={send}
          />
        </FormTierContext.Provider>
      );
    }
    const ctx = mountWithShell(() => <PhoneComposer />);
    const add = await screen.findByRole("button", { name: "添加" });
    expect(ctx.container.querySelector(".companion-composer[data-compact=auto]")).toBeTruthy();
    expect(ctx.container.querySelector(".cbar-strip .chip.model")).toBeTruthy();
    expect(ctx.container.querySelector(".companion-agent-pick")).toBeNull();
    expect(ctx.container.querySelector(".companion-model-pick")).toBeNull();
    expect(ctx.container.querySelector(".companion-composer .perm-chip")).toBeNull();
    const editor = ctx.container.querySelector<HTMLElement>(".companion-composer .composer-editor")!;
    act(() => editor.focus());
    await waitFor(() =>
      expect(ctx.container.querySelector(".companion-composer")?.getAttribute("data-expanded")).toBe("true"),
    );
    const agent = ctx.container.querySelector<HTMLButtonElement>(".cbar-strip .companion-exec-chip")!;
    expect(agent.getAttribute("aria-haspopup")).toBe("menu");
    const model = ctx.container.querySelector<HTMLButtonElement>(".cbar-strip .companion-model-chip")!;
    expect(model.getAttribute("aria-haspopup")).toBe("dialog");
    expect(model.getAttribute("aria-label")).toBeTruthy();
    expect(model.querySelector(".mn")).toBeTruthy();
    const stopButton = ctx.container.querySelector<HTMLButtonElement>(".companion-composer .stopb")!;
    fireEvent.click(stopButton);
    expect(stopButton.disabled).toBe(true);
    fireEvent.click(screen.getByText("next turn"));
    expect(stopButton.disabled).toBe(false);
    expect(stop).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    fireEvent.click(model);
    await waitFor(() => expect(document.querySelector(".model-pop .mv-trigger")).toBeTruthy());
    expect(document.querySelector(".model-pop .mv-pin")).toBeTruthy();
    fireEvent.click(document.querySelector(".model-pop .mv-trigger")!);
    await waitFor(() => expect(document.querySelector('.model-pop .mv-row[aria-checked="true"]')).toBeTruthy());
    expect(document.querySelector(".model-pop .mv-search")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "使用 Agent 默认模型" })).toBeNull();
    expect(document.querySelector(".model-pop .mv-exec-count")).toBeTruthy();
    fireEvent.click(add);
    expect(await screen.findByRole("menuitem", { name: "选择执行器" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "执行权限" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "模型" }));
    await waitFor(() => expect(document.querySelector(".model-pop .mv-trigger")).toBeTruthy());
    expect(document.querySelector(".model-pop .mv-trigger-sub")?.textContent).not.toContain("原生");
  });

  it("keeps the tablet Companion toolbar in tall panes and folds it in short panes", async () => {
    function TabletComposer() {
      const companions = useHostTree((s) => s.companions);
      const voice = useCompanionVoice();
      const companion = companions[0];
      if (!companion) return null;
      return (
        <FormTierContext.Provider value="medium-sheet">
          <CompanionComposer
            companion={companion}
            companions={companions}
            matters={[]}
            activeMatter={null}
            onConfigureExec={async () => {}}
            onConfigurePermission={async () => {}}
            draft={null}
            setDraft={() => {}}
            clearDraft={async () => {}}
            voice={voice}
            onClearMatter={() => {}}
            onSend={async () => {}}
          />
        </FormTierContext.Provider>
      );
    }

    const ctx = mountWithShell(() => (
      <div className="app" data-tier="medium-sheet">
        <div className="pane-body">
          <TabletComposer />
        </div>
      </div>
    ));
    const composer = await waitFor(() => {
      const el = ctx.container.querySelector<HTMLElement>(".companion-composer");
      if (!el) throw new Error("Expected Companion composer");
      return el;
    });
    expect(composer.dataset.compact).toBe("off");
    expect(composer.dataset.companionCapsule).toBeUndefined();
    expect(composer.querySelector(".cbar")?.getAttribute("data-mobile")).toBeNull();
    expect(composer.querySelector(".composer-editor")).not.toBeNull();
    expect(composer.querySelector(".companion-exec-chip")).not.toBeNull();
    expect(composer.querySelector(".companion-model-chip")).not.toBeNull();
    const mention = composer.querySelector<HTMLElement>("[data-composer-mention]")!;
    vi.spyOn(mention, "getBoundingClientRect").mockReturnValue(new DOMRect(44, 0, 44, 44));
    vi.spyOn(mention.closest(".l")!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 180, 44));
    fireEvent.click(composer.querySelector("[data-composer-add]")!);
    expect(await screen.findByRole("menu")).toBeTruthy();
    expect(document.querySelector('[data-attach-act="mention"]')).toBeNull();
    expect(document.querySelector('[data-attach-act="tools"]')).toBeNull();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    const pane = composer.closest<HTMLElement>(".pane-body")!;
    const editor = composer.querySelector<HTMLElement>(".composer-editor")!;
    const model = composer.querySelector(".companion-model-chip");
    Object.defineProperty(composer, "clientWidth", { configurable: true, value: 650 });
    Object.defineProperty(pane, "clientHeight", { configurable: true, value: 523 });
    composer.closest<HTMLElement>(".app")!.dataset.tier = "medium-dock";
    await waitFor(() => expect(composer.dataset.compact).toBe("auto"));
    act(() => editor.focus());
    expect(composer.dataset.expanded).toBe("true");
    expect(composer.querySelector(".companion-model-chip")).toBe(model);
    act(() => editor.blur());
    await waitFor(() => expect(composer.dataset.expanded).toBeUndefined());
  });

  it("reuses Workbench ComposerEditor, ComposerTriggerPop, Exec/Model chips, and a single steer action while running", async () => {
    const onSend = vi.fn(async () => true);
    const onStop = vi.fn(async () => true);
    const onConfigureExec = vi.fn(async () => true);

    function Harness() {
      const summary = useHostTree((s) => s.companions.find((p) => p.companionId === "companion-ramulus") ?? null);
      const companions = useHostTree((s) => s.companions);
      const voice = useCompanionVoice();
      const [running, setRunning] = useState(false);
      if (!summary) return null;
      return (
        <div>
          <button type="button" onClick={() => setRunning((v) => !v)}>
            toggle-running
          </button>
          <CompanionComposer
            companion={summary}
            companions={companions}
            matters={[
              {
                matterId: "mat-release",
                companionId: summary.companionId,
                slug: "release-check",
                title: "发布巡检",
                status: "active",
                coordinationId: null,
                linkedWorkerIds: [],
                linkedAgentRefs: [],
                linkedDelegationIds: [],
                fileRelPath: "matters/release-check.md",
                createdAt: Date.now(),
                updatedAt: Date.now(),
              },
            ]}
            activeMatter={null}
            runningTurnId={running ? "active" : null}
            onStop={onStop}
            onConfigureExec={onConfigureExec}
            draft={null}
            setDraft={() => {}}
            clearDraft={async () => {}}
            voice={voice}
            onClearMatter={() => {}}
            onSend={onSend}
          />
        </div>
      );
    }

    const ctx = mountWithShell(() => <Harness />, "zh-CN");
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));
    await waitFor(() => expect(document.querySelector(".dock.companion-composer-dock .composer")).not.toBeNull());

    // Idle state: circular .send.morph (no always-visible queue/steer segmented toggle) + ExecChip + ModelChip
    expect(document.querySelector(".composer .send.morph")).not.toBeNull();
    expect(document.querySelector(".composer .send-split")).toBeNull();
    expect(document.querySelector(".composer .stopb")).toBeNull();
    expect(document.querySelector(".composer .chip.prof")).not.toBeNull();
    expect(document.querySelector(".composer .chip.model")).not.toBeNull();

    act(() => {
      ctx.ui.getState().set((state) => ({
        prefs: { ...state.prefs, shortcuts: setShortcutChords(state.prefs.shortcuts, "increase-effort", ["F8"]) },
      }));
    });
    expect(document.querySelector(".composer .chip.model")?.getAttribute("data-kbd")).toBe("F8 · ⌥⌘ArrowDown");
    const editor = document.querySelector<HTMLElement>(".composer .composer-editor")!;
    await act(async () => {
      fireEvent.keyDown(editor, { key: "F8" });
    });
    expect(onConfigureExec).toHaveBeenCalledWith(expect.objectContaining({ mode: "override", effort: "high" }));
    // A second press at the highest level is a no-op.
    fireEvent.keyDown(editor, { key: "F8" });
    expect(onConfigureExec).toHaveBeenCalledTimes(1);
    const down = new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true, ...primaryModifier() });
    // happy-dom treats every Alt press as AltGraph.
    vi.spyOn(down, "getModifierState").mockImplementation((name) => name === "Alt");
    await act(async () => {
      fireEvent(editor, down);
    });
    expect(onConfigureExec).toHaveBeenLastCalledWith(expect.objectContaining({ mode: "override", effort: "medium" }));

    // Clicking @ opens shared ComposerTriggerPop with Matters, Workspaces & sibling Companions
    fireEvent.click(document.querySelector(".composer .chip.mention-toggle")!);
    const pop = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".composer .pop.mention-pop.trigger-pop");
      if (!el) throw new Error("Expected shared ComposerTriggerPop");
      return el;
    });
    expect(within(pop).getByText("发布巡检")).toBeTruthy();

    // Selecting a Matter inserts an atomic inline token and sends structured CompanionMessageRef
    fireEvent.click(within(pop).getByText("发布巡检"));
    await waitFor(() => {
      expect(document.querySelector('.composer .inline-material[data-token-ref="matter:mat-release"]')).not.toBeNull();
    });
    fireEvent.click(document.querySelector(".composer .send.morph")!);
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend).toHaveBeenLastCalledWith(
      expect.objectContaining({
        mode: "steer",
        refs: [expect.objectContaining({ kind: "matter", matterId: "mat-release", slug: "release-check" })],
      }),
    );

    // Running state retains Stop until there is content to send.
    fireEvent.click(screen.getByRole("button", { name: "toggle-running" }));
    await waitFor(() => expect(document.querySelector(".composer .stopb")).not.toBeNull());
    expect(document.querySelector(".composer .send-split")).toBeNull();

    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "先聚焦移动端断点" }));
    await waitFor(() => expect(document.querySelector(".composer .send.morph")).toBeTruthy());
    expect(document.querySelector(".composer .send-split, .composer .send-alt")).toBeNull();
    fireEvent.keyDown(editor, { key: "Enter", ctrlKey: true, metaKey: true });
    await waitFor(() =>
      expect(onSend).toHaveBeenLastCalledWith(expect.objectContaining({ text: "先聚焦移动端断点", mode: "steer" })),
    );
    fireEvent.click(document.querySelector(".composer .stopb")!);
    await waitFor(() => expect(onStop).toHaveBeenCalledTimes(1));
  });

  it("defaults CompanionComposer to a resting capsule and keeps it single-line on focus", async () => {
    function CapsuleHarness() {
      const companions = useHostTree((s) => s.companions);
      const [companionIdx, setCompanionIdx] = useState(0);
      const [isEmpty, setIsEmpty] = useState(true);
      const companion = companions[companionIdx] ?? companions[0] ?? null;
      const voice = useCompanionVoice();
      if (!companion) return null;
      return (
        <div>
          <button type="button" onClick={() => setIsEmpty((v) => !v)}>
            toggle-empty
          </button>
          <button type="button" onClick={() => setCompanionIdx((i) => (i + 1) % Math.max(1, companions.length))}>
            switch-companion
          </button>
          <CompanionComposer
            companion={companion}
            companions={companions}
            matters={[
              {
                matterId: "mat-cap",
                companionId: companion.companionId,
                slug: "capsule-check",
                title: "胶囊形态巡检",
                status: "active",
                coordinationId: null,
                linkedWorkerIds: [],
                linkedAgentRefs: [],
                linkedDelegationIds: [],
                fileRelPath: "matters/capsule-check.md",
                createdAt: Date.now(),
                updatedAt: Date.now(),
              },
            ]}
            activeMatter={{
              matterId: "mat-cap",
              companionId: companion.companionId,
              slug: "capsule-check",
              title: "胶囊形态巡检",
              status: "active",
              coordinationId: null,
              linkedWorkerIds: [],
              linkedAgentRefs: [],
              linkedDelegationIds: [],
              fileRelPath: "matters/capsule-check.md",
              createdAt: Date.now(),
              updatedAt: Date.now(),
            }}
            stageContexts={[
              {
                key: "file:w-1:README.md",
                tabKey: "file:w-1:README.md",
                label: "README.md",
                icon: "file",
                ref: { kind: "file", workspaceId: "w-1", path: "README.md" },
              },
            ]}
            isEmpty={isEmpty}
            draft={{
              companionId: companion.companionId,
              text: "Unfocused draft stays capsule",
              matterId: "mat-cap",
              mode: "queue",
              updatedAt: 1000,
            }}
            setDraft={() => {}}
            clearDraft={async () => {}}
            voice={voice}
            onClearMatter={() => {}}
            onSend={async () => true}
          />
        </div>
      );
    }

    const ctx = mountWithShell(() => <CapsuleHarness />, "zh-CN");
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));
    const composer = await waitFor(() => {
      const el = document.querySelector<HTMLElement>(".composer.companion-composer");
      if (!el) throw new Error("Expected .composer.companion-composer");
      return el;
    });

    // Empty chat with activeMatter + passive stageContext + unfocused saved draft still defaults to capsule!
    expect(composer.dataset.companionCapsule).toBe("true");
    expect(composer.dataset.companionExpanded).toBeUndefined();
    expect(composer.dataset.empty).toBe("true");
    expect(composer.dataset.hasDraft).toBe("true");
    expect(composer.dataset.hasMaterials).toBeUndefined();
    expect(composer.querySelector(".composer-surface")).not.toBeNull();

    // Non-empty chat also defaults to capsule
    fireEvent.click(screen.getByRole("button", { name: "toggle-empty" }));
    await waitFor(() => expect(composer.dataset.empty).toBeUndefined());
    expect(composer.dataset.companionCapsule).toBe("true");
    expect(composer.dataset.companionExpanded).toBeUndefined();

    // Focusing the editor keeps the capsule resting. Content overflow is the
    // signal that promotes it into the multiline composer.
    const editor = composer.querySelector<HTMLElement>(".composer-editor")!;
    fireEvent.focusIn(editor);
    expect(composer.dataset.companionExpanded).toBeUndefined();

    // A line that exceeds the editor's real available width promotes the
    // composer. The measurement includes the space left after right-side
    // controls because it reads the editor's rendered clientWidth.
    const line = editor.querySelector<HTMLElement>("p")!;
    Object.defineProperties(line, {
      clientWidth: { configurable: true, value: 120 },
      scrollWidth: { configurable: true, value: 130 },
    });
    Object.defineProperties(editor, {
      clientHeight: { configurable: true, value: 30 },
      scrollHeight: { configurable: true, value: 30 },
    });
    expect(line.clientWidth).toBe(120);
    expect(line.scrollWidth).toBe(130);
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "This line needs another row" }));
    fireEvent.input(editor);
    await waitFor(() => expect(composer.dataset.companionExpanded).toBe("true"));

    // Clearing the draft releases the automatic promotion and returns to the
    // quiet resting capsule.
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "" }));
    await waitFor(() => expect(composer.dataset.companionExpanded).toBeUndefined());

    // Clicking Send directly on the resting capsule does not prematurely jolt/expand it
    const sendBtn = composer.querySelector<HTMLElement>(".send.morph")!;
    fireEvent.focusIn(sendBtn);
    expect(composer.dataset.companionExpanded).toBeUndefined();
  });
});

describe("Companion mode UX overhaul regressions", () => {
  it("coalesces fragmented trace deltas, pairs tool calls, aggregates tokens, filters semantically, and gates Raw JSON behind toggle", async () => {
    const normalized = normalizeCompanionTraceEntries([
      { ts: 1000, type: "reasoning.delta", key: "r1", delta: "Checking " },
      { ts: 1010, type: "reasoning.delta", key: "r1", delta: "workspace files." },
      {
        ts: 1020,
        type: "tool.started",
        callId: "c1",
        toolKind: "read",
        title: "Read SOUL.md",
        input: { path: "SOUL.md" },
      },
      { ts: 1250, type: "tool.done", callId: "c1", status: "ok", output: "# Soul notes" },
      { ts: 1300, type: "text.delta", key: "t1", delta: "Everything looks " },
      { ts: 1320, type: "text.delta", key: "t1", delta: "healthy." },
      { ts: 1330, type: "text.done", key: "t1", text: "Everything looks healthy." },
      { ts: 1340, type: "error", code: "warn", message: "Non-fatal cache notice" },
      { ts: 1350, type: "usage", inputTokens: 420, outputTokens: 180, cachedTokens: 100, costUsd: 0.0024 },
    ]);

    expect(normalized.steps.map((s) => s.kind)).toEqual(["thinking", "tool", "reply", "error"]);
    const toolStep = normalized.steps[1];
    expect(toolStep?.kind).toBe("tool");
    if (toolStep?.kind === "tool") {
      expect(toolStep.durationMs).toBe(230);
      expect(toolStep.title).toBe("Read SOUL.md");
      expect(toolStep.outputText).toContain("# Soul notes");
    }
    expect(normalized.usage?.inputTokens).toBe(420);
    expect(normalized.usage?.outputTokens).toBe(180);

    // Semantic trace cleanup: `cat <abs>/SOUL.md` becomes a readable `read` tool entry with clean relative title;
    // `"$RAMULUS_CLI_BIN" ...` collapses into `ramulus ...`.
    const { buildCompanionTurnThreadEntries } = await import("./companion-trace.ts");
    const semanticNorm = normalizeCompanionTraceEntries([
      {
        ts: 1000,
        type: "tool.started",
        callId: "c-cat",
        toolKind: "execute",
        title: "cat /Users/dev/.ramulus/companions/shiba/SOUL.md",
      },
      { ts: 1200, type: "tool.done", callId: "c-cat", status: "completed", output: "# Shiba" },
      {
        ts: 1300,
        type: "tool.started",
        callId: "c-cli",
        name: "bash",
        input: { command: '"$RAMULUS_CLI_BIN" companion status --json' },
      },
      { ts: 1600, type: "tool.done", callId: "c-cli", status: "completed", output: "{}" },
    ]);
    const built = buildCompanionTurnThreadEntries({
      turn: {
        turnId: "turn-sem",
        companionId: "companion-shiba",
        priority: "P0",
        sourceKind: "chat",
        triggerId: null,
        triggerRunId: null,
        untrustedSource: false,
        grantCap: null,
        status: "completed",
        publicDelivery: "published",
        silenceReason: null,
        executor: "codex",
        model: null,
        nativeSessionId: null,
        sessionResetReason: null,
        runtimeRevision: null,
        memoryRevision: null,
        inputPreview: "hello",
        traceRelPath: null,
        toolCount: 2,
        error: null,
        queuedAt: 900,
        startedAt: 950,
        endedAt: 1700,
      },
      steps: semanticNorm.steps,
      usage: semanticNorm.usage,
      companionWorkspacePath: "/Users/dev/.ramulus/companions/shiba",
    });
    const toolEntries = built.flatMap((e) =>
      e.k === "tool" ? [e.item] : e.k === "process" ? e.steps.flatMap((s) => (s.k === "tool" ? [s.item] : [])) : [],
    );
    expect(toolEntries[0]?.toolKind).toBe("read");
    expect(toolEntries[0]?.title).toBe("SOUL.md");
    expect(toolEntries[0]?.locations?.[0]?.path).toBe("SOUL.md");
    expect(toolEntries[1]?.title).toBe("ramulus companion status --json");

    let releasePage!: () => void;
    const nextPage = new Promise<void>((resolve) => {
      releasePage = resolve;
    });
    // Mount CompanionTurnDetailView against fixture client (turn-1)
    const ctx = mountWithShell(
      () => (
        <CompanionTurnDetailView
          companionId="companion-ramulus"
          turn={{
            turnId: "turn-1",
            companionId: "companion-ramulus",
            priority: "P0",
            sourceKind: "chat",
            triggerId: null,
            triggerRunId: null,
            untrustedSource: false,
            grantCap: null,
            status: "completed",
            publicDelivery: "published",
            silenceReason: null,
            executor: "claude",
            model: "claude-sonnet-4-6",
            nativeSessionId: null,
            sessionResetReason: null,
            runtimeRevision: null,
            memoryRevision: null,
            inputPreview: "请巡检发布前文档对齐情况",
            traceRelPath: null,
            toolCount: 2,
            error: null,
            queuedAt: Date.now() - 4000,
            startedAt: Date.now() - 3900,
            endedAt: Date.now() - 1200,
          }}
        />
      ),
      "en",
      (fixture) => {
        const client = fixture.companion!;
        const read = client.turnTrace.bind(client);
        vi.spyOn(client, "turnTrace").mockImplementation(async (id, turn, options) => {
          const page = await read(id, turn, options);
          if (options?.offset) await nextPage;
          return { ...page, hasMore: !options?.offset };
        });
      },
    );
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));
    const streamRegion = await screen.findByRole("region", { name: "Execution trace" });
    expect(streamRegion.classList.contains("conv")).toBe(true);
    await waitFor(() => {
      expect(streamRegion.querySelector(".m.user")).not.toBeNull();
      expect(streamRegion.querySelector(".tool-wrap, .act-line, .m.prose")).not.toBeNull();
    });

    const more = await screen.findByRole("button", { name: "Load more trace entries" });
    fireEvent.click(more);
    await waitFor(() => expect(more.querySelector(".loading-dots")).toBeTruthy());
    expect(streamRegion.querySelector(".m.user")).not.toBeNull();
    expect(document.querySelector(".surface-pending")).toBeNull();
    expect(screen.getByRole("button", { name: "Refresh" }).querySelector(".spin")).toBeNull();
    await act(async () => releasePage());
    await waitFor(() => expect(screen.queryByRole("button", { name: "Load more trace entries" })).toBeNull());

    const details = screen.getByRole("button", { name: "Technical details" });
    expect(details.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(details);
    expect(document.querySelector(".companion-turn-inline-meta")?.getAttribute("data-open")).toBe("true");
    fireEvent.click(details);
    expect(document.querySelector(".companion-turn-inline-meta")?.getAttribute("data-open")).toBe("false");

    // Raw JSON is off by default
    expect(screen.queryByRole("region", { name: "Raw JSON" })).toBeNull();

    // Filtering to Tools focuses strictly on tool activity (hiding user prompt & prose replies)
    fireEvent.click(screen.getByRole("button", { name: /^Tools/ }));
    await waitFor(() => {
      expect(streamRegion.querySelector(".m.user")).toBeNull();
      expect(streamRegion.querySelector(".m.prose")).toBeNull();
      expect(streamRegion.querySelector(".tool-wrap, .act-line")).not.toBeNull();
    });

    expect(screen.getByRole("button", { name: "Filter · Tools" })).toBeTruthy();

    // Toggling Raw JSON reveals raw events cleanly
    fireEvent.click(screen.getByRole("button", { name: /Raw JSON/ }));
    expect(await screen.findByRole("region", { name: "Raw JSON" })).toBeTruthy();
  });

  it("hides settled Accepted outbox duplicates and restricts Received receipt to the trailing unanswered user turn", async () => {
    const origRect = HTMLElement.prototype.getBoundingClientRect;
    const origClientH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
    const origOffsetH = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
    HTMLElement.prototype.getBoundingClientRect = () => ({
      width: 640,
      height: 480,
      top: 0,
      left: 0,
      bottom: 480,
      right: 640,
      x: 0,
      y: 0,
      toJSON: () => {},
    });
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 480 });
    Object.defineProperty(HTMLElement.prototype, "offsetHeight", { configurable: true, get: () => 64 });

    try {
      const messages: CompanionPublicMessage[] = [
        {
          messageId: "m-user-1",
          companionId: "companion-ramulus",
          hostId: "local",
          seq: 1,
          role: "user",
          intent: "answer",
          urgency: "normal",
          matterId: null,
          turnId: "t-1",
          clientCommandId: "cmd-hello-1",
          sourceKind: "chat",
          sourceLabel: null,
          text: "hello",
          choices: [],
          artifacts: [],
          refs: [],
          execSummary: null,
          createdAt: Date.now() - 86_400_000,
        },
        {
          messageId: "m-companion-1",
          companionId: "companion-ramulus",
          hostId: "local",
          seq: 2,
          role: "companion",
          intent: "answer",
          urgency: "normal",
          matterId: null,
          turnId: "t-1",
          clientCommandId: null,
          sourceKind: "chat",
          sourceLabel: null,
          text: "汪！我是小柴，今天有什么想一起搞定的？",
          choices: [],
          artifacts: [],
          refs: [],
          execSummary: null,
          createdAt: Date.now() - 86_399_000,
        },
      ];
      const staleAcceptedOutbox: CompanionOutboxItem[] = [
        {
          commandId: "cmd-hello-1",
          companionId: "companion-ramulus",
          commandType: "companion.send",
          payload: { text: "hello", mode: "queue" },
          status: "accepted",
          attemptCount: 1,
          errorCode: null,
          errorMessage: null,
          createdAt: Date.now() - 86_400_000,
          updatedAt: Date.now() - 86_400_000,
          receipt: {
            commandId: "cmd-hello-1",
            status: "accepted",
            result: { messageId: "m-user-1" },
            error: null,
            at: 1,
          },
          reconciledAt: null,
          canExplicitRetry: false,
        },
        {
          commandId: "cmd-pending-2",
          companionId: "companion-ramulus",
          commandType: "companion.send",
          payload: { text: "> [reply:m-companion-1|Ramulus] Quoted answer\n\nstill sending now", mode: "queue" },
          status: "sending",
          attemptCount: 1,
          errorCode: null,
          errorMessage: null,
          createdAt: Date.now(),
          updatedAt: Date.now(),
          receipt: null,
          reconciledAt: null,
          canExplicitRetry: false,
        },
      ];

      const echo: CompanionPublicMessage = {
        ...messages[0]!,
        messageId: "m-user-2",
        seq: 3,
        turnId: "t-2",
        clientCommandId: "cmd-pending-2",
        createdAt: Date.now(),
        text: String(staleAcceptedOutbox[1]!.payload.text),
      };
      const confirmed = [...messages, echo];
      function Harness() {
        const [received, setReceived] = useState(false);
        const summary = useHostTree((s) => s.companions.find((p) => p.companionId === "companion-ramulus") ?? null);
        const stream = useCompanionStream("companion-ramulus");
        const voice = useCompanionVoice();
        if (!summary) return null;
        return (
          <>
            <button type="button" onClick={() => setReceived(true)}>
              echo
            </button>
            <CompanionStream
              hostId="local"
              companion={summary}
              messages={received ? confirmed : messages}
              activity={received ? "thinking" : null}
              replyTurnId={received ? "t-2" : null}
              status="ready"
              error={null}
              hasOlder={false}
              hasNewer={false}
              loadingOlder={false}
              loadingNewer={false}
              loadOlder={stream.loadOlder}
              loadNewer={stream.loadNewer}
              reload={stream.reload}
              scrollAnchorSeq={null}
              setScrollAnchorSeq={stream.setScrollAnchorSeq}
              outbox={staleAcceptedOutbox}
              disconnectNoticeVisible={false}
              voice={voice}
              onAnswerChoice={stream.answerChoice}
              onReconcileOutbox={stream.reconcileOutbox}
              onRetryOutbox={stream.retryOutbox}
              onDismissOutbox={stream.dismissOutbox}
              onUsePrompt={() => {}}
            />
          </>
        );
      }

      const ctx = mountWithShell(() => <Harness />, "en");
      await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));
      await waitFor(() => expect(screen.getByText("汪！我是小柴，今天有什么想一起搞定的？")).toBeTruthy());

      // Stale "Accepted" duplicate for "hello" MUST be pruned; only ONE "hello" appears, and no dangling "Received"
      expect(screen.getAllByText("hello")).toHaveLength(1);
      expect(screen.queryByText("Received")).toBeNull();
      expect(document.querySelector(".companion-outbox-card")).toBeNull();
      expect(document.querySelector(".companion-msg-delivered.is-outbox")).toBeNull();

      // Active sending outbox renders as a unified right-aligned user bubble
      expect(screen.getByText("still sending now")).toBeTruthy();
      const pending = document.querySelector<HTMLElement>(".companion-msg.is-user.companion-outbox-entry")!;
      expect(within(pending).getByRole("button", { name: /Ramulus.*Quoted answer/ })).toBeTruthy();
      expect(within(pending).getByRole("status", { name: "Sending…" })).toBeTruthy();
      expect(pending.textContent).not.toContain("[reply:");

      // The message event can arrive before the receipt. The echo takes over in one commit.
      fireEvent.click(screen.getByRole("button", { name: "echo" }));
      expect(screen.getAllByText("still sending now")).toHaveLength(1);
      expect(screen.getAllByText("Quoted answer")).toHaveLength(1);
      expect(document.querySelector(".companion-outbox-entry")).toBeNull();
      expect(document.querySelector(".companion-reply-status")).toBeNull();
      await waitFor(() => expect(document.querySelector(".companion-reply-status")).toBeTruthy());
    } finally {
      HTMLElement.prototype.getBoundingClientRect = origRect;
      if (origClientH) Object.defineProperty(HTMLElement.prototype, "clientHeight", origClientH);
      if (origOffsetH) Object.defineProperty(HTMLElement.prototype, "offsetHeight", origOffsetH);
    }
  });

  it("shows reminder names from the local projection without exposing dispatch prompts or loading rules", async () => {
    const id = "companion-ramulus";
    const data = createFixtureState();
    const rule = data.companionTriggers[id]![0]!;
    const turn = data.companionTurns[id]![0]!;
    const inputPreview = "Trigger 'Calendar reminder' (daily, channel=schedule) fired. Internal prompt";
    const { host, fixture } = mountWithShell(
      () => <CompanionPanel tab="overview" />,
      "en",
      (client) => {
        vi.spyOn(client.companion!, "triggers");
        vi.spyOn(client.companion!, "turns").mockResolvedValue([
          { ...turn, sourceKind: "schedule", triggerId: rule.triggerId, inputPreview, status: "failed" },
          { ...turn, turnId: "other", inputPreview: "Check the calendar" },
        ]);
      },
    );
    const history = within(await screen.findByRole("region", { name: "Turn history" }));
    expect(await history.findByText("Schedule")).toBeTruthy();
    expect(history.getByText("Check the calendar")).toBeTruthy();
    expect(history.getByText(/Failed/)).toBeTruthy();
    expect(history.queryByText(/Internal prompt/)).toBeNull();
    expect(fixture.companion!.triggers).not.toHaveBeenCalled();
    await act(async () => {
      await host.loadCompanionTriggers?.(id);
    });
    expect(history.getByText(rule.title)).toBeTruthy();
    expect(fixture.companion!.triggers).toHaveBeenCalledTimes(1);
    fireEvent.click(history.getByText("Turn history"));
    expect(screen.getByRole("button", { name: new RegExp(rule.title) })).toBeTruthy();
    expect(screen.queryByText(/Internal prompt/)).toBeNull();
  });

  it("keeps the overview scroller while inspecting recent turns and releases the detail on Back", async () => {
    const { container } = mountWithShell(() => <CompanionPanel tab="overview" />, "en");
    const history = await waitFor(() => {
      const link = container.querySelector<HTMLButtonElement>(".companion-turns-card .companion-panel-card-link");
      expect(link).toBeTruthy();
      return link!;
    });
    const overview = history.closest<HTMLElement>(".companion-activity")!;
    overview.scrollTop = 120;
    fireEvent.click(history);
    expect(overview.closest("[inert]")).not.toBeNull();
    fireEvent.click(container.querySelector(".companion-page-bar button")!);
    expect(container.querySelector(".companion-page")).toBeNull();
    expect(container.querySelector(".companion-activity")).toBe(overview);
    expect(overview.closest("[inert]")).toBeNull();
    expect(overview.scrollTop).toBe(120);
  });

  it("keeps pat text through exit and cancels dismissal when the portrait is tapped again", () => {
    vi.useFakeTimers();
    try {
      const { rerender, container } = render(<CompanionPatBubble line="First" />);
      const bubble = screen.getByRole("status");
      rerender(<CompanionPatBubble line={null} />);
      expect(bubble.dataset.state).toBe("closing");
      expect(bubble.textContent).toBe("First");
      expect(screen.queryByRole("status")).toBeNull();
      rerender(<CompanionPatBubble line="Second" />);
      act(() => vi.advanceTimersByTime(300));
      expect(screen.getByRole("status")).toBe(bubble);
      expect(bubble.textContent).toBe("Second");
      rerender(<CompanionPatBubble line={null} />);
      act(() => vi.advanceTimersByTime(300));
      expect(container.childElementCount).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the Companion tools in More when a narrow inspector folds the shortcuts", async () => {
    const { container, openTab } = mountWithShell(() => <CompanionPanel tab="overview" />, "en");
    const more = await screen.findByRole("button", { name: "More actions" });
    container.querySelector<HTMLElement>(".companion-hero-shortcuts")!.style.display = "none";
    fireEvent.click(more);
    expect(await screen.findByRole("menuitem", { name: "Settings" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "Look studio" }));
    expect(openTab).toHaveBeenCalledWith("companion-studio:companion-ramulus", { dest: "companion", beside: true });
  });

  it("dismisses the Companion menu when the dock hides without unmounting Overview", async () => {
    function Dock() {
      const [visible, setVisible] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setVisible(false)}>
            Hide dock
          </button>
          <CompanionPanel tab="overview" visible={visible} />
        </>
      );
    }
    mountWithShell(() => <Dock />, "en");
    const more = await screen.findByRole("button", { name: "More actions" });
    fireEvent.click(more);
    expect(await screen.findByRole("menuitem", { name: "Delete" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Look studio" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Hide dock" }));
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    expect(more.isConnected).toBe(true);
  });

  it("confirms deletion of the selected Companion from Overview and keeps the workspace files", async () => {
    const { host, container } = mountWithShell(() => <CompanionPanel tab="overview" />, "en");
    await waitFor(() => expect(container.querySelector(".companion-hero-compact-acts")).toBeTruthy());
    const header = within(container.querySelector<HTMLElement>(".companion-hero-compact-acts")!);
    const command = vi.spyOn(host, "command");
    expect(header.queryByRole("button", { name: "Pause Companion" })).toBeNull();
    expect(header.queryByRole("button", { name: "Delete" })).toBeNull();
    const remove = async () => {
      fireEvent.click(header.getByRole("button", { name: "More actions" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    };
    await remove();
    const dialog = await screen.findByRole("dialog", { name: /Delete.*Ramulus/ });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(command).not.toHaveBeenCalled();

    await remove();
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(command.mock.calls[0]?.slice(0, 2)).toEqual([
        "companion.delete",
        { companionId: "companion-ramulus", deleteFiles: false },
      ]),
    );
  });

  it("renders CompanionPanel (compact header, zero 2x2 Bento, live Delegation card, inline Recent Turns) and redesigned CompanionSettingsView with tone presets, standing rules, Library bindings, and Host Defaults switches", async () => {
    const ctx = mountWithShell(() => <CompanionPanel tab="overview" />, "en");
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));

    // Compact Companion Header + ZERO 2x2 Bento tiles + Recent Turns card
    expect(document.querySelector(".companion-hero-card.is-compact")).not.toBeNull();
    expect(document.querySelectorAll(".companion-bento-tile")).toHaveLength(0);
    expect(document.querySelector(".companion-turns-card")).not.toBeNull();

    cleanup();

    // Hold the configuration behind a retry so a fast edit cannot be overwritten by initial hydration.
    let releaseConfig!: () => void;
    const pending = new Promise<void>((resolve) => {
      releaseConfig = resolve;
    });
    const settingsCtx = mountWithShell(
      () => <CompanionSettingsView />,
      "en",
      (fixture) => {
        const companion = fixture.companion!;
        const get = companion.get.bind(companion);
        vi.spyOn(companion, "get")
          .mockRejectedValueOnce(new Error("Companion config interrupted"))
          .mockImplementationOnce(async (...args) => {
            await pending;
            return get(...args);
          });
      },
    );
    await waitFor(() => expect(settingsCtx.host.getState().connection).toBe("live"));
    const configError = await screen.findByRole("alert");
    expect(configError.textContent).toContain("Companion config interrupted");
    expect(document.querySelector(".companion-cfg-preset-chip")).toBeNull();
    fireEvent.click(within(configError).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(document.querySelector(".companion-cfg-preset-chip")).toBeNull();
    releaseConfig();
    await waitFor(() => expect(document.querySelector(".companion-cfg-hero")).not.toBeNull());

    // Streamlined Companion Settings: grouped tabs, one session reset row, and no Projects & Worktrees controls
    expect(document.querySelectorAll(".companion-cfg-nav-pill")).toHaveLength(0);
    expect(screen.getAllByRole("button", { name: "Reset session" })).toHaveLength(1);
    expect(screen.queryByText("Workspace access")).toBeNull();
    expect(screen.queryByRole("button", { name: "Allow all workspaces" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Projects & Worktrees" })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Capabilities" }).length).toBeGreaterThanOrEqual(1);

    // Reuses shared PermissionModeCards radio group (read-only / ask / auto / full)
    const permGroup = screen.getByRole("radiogroup", { name: "Default permission mode" });
    expect(within(permGroup).getAllByRole("radio")).toHaveLength(4);

    // Clicking a Tone preset activates dirty Save state
    const presetChip = document.querySelector<HTMLButtonElement>(".companion-cfg-preset-chip");
    if (!presetChip) throw new Error("Expected tone preset chip");
    fireEvent.click(presetChip);
    expect(screen.getByText("Unsaved changes")).toBeTruthy();

    // Adding a Standing Rule appends a new interactive rule row
    const beforeRules = document.querySelectorAll(".companion-rule-item").length;
    const ruleInput = screen.getByPlaceholderText("One clear rule to follow across conversations.");
    fireEvent.change(ruleInput, { target: { value: "Prefer concrete examples" } });
    fireEvent.click(screen.getByRole("button", { name: "Add a rule" }));
    expect(document.querySelectorAll(".companion-rule-item")).toHaveLength(beforeRules + 1);

    // Switch to Host Defaults tab: default executors and shared permission mode cards
    fireEvent.click(screen.getAllByRole("button", { name: "Host defaults" })[0]!);
    await waitFor(() => {
      const hostPermGroup = screen.getByRole("radiogroup", { name: "Default permission mode" });
      expect(within(hostPermGroup).getAllByRole("radio")).toHaveLength(4);
    });
    expect(screen.queryByText("Default workspace access")).toBeNull();
    expect(screen.queryByRole("button", { name: "All workspaces" })).toBeNull();
    expect(screen.queryByRole("button", { name: "5 min" })).toBeNull();
  });

  it("keeps permission approval cards separate from the streamlined Companion composer", async () => {
    const onConfigPerm = vi.fn().mockResolvedValue(undefined);
    const onAnswerPerm = vi.fn().mockResolvedValue(undefined);
    const { CompanionPermissionCard } = await import("./CompanionPermissionCard.tsx");
    const { CompanionComposer } = await import("./CompanionComposer.tsx");

    function Harness() {
      const companions = useHostTree((s) => s.companions);
      const companion = companions[0];
      const companionDefaults = useHostTree((s) => s.companionDefaults);
      const voice = useCompanionVoice();
      if (!companion) return null;
      return (
        <div>
          <CompanionPermissionCard
            permission={{
              requestId: "req-1",
              companionId: companion.companionId,
              turnId: "turn-1",
              action: "Run pnpm test",
              toolName: "shell",
              command: "pnpm test",
              detail: "Execute test runner",
              allowAlways: true,
              createdAt: Date.now(),
            }}
            onAnswer={onAnswerPerm}
          />
          <CompanionComposer
            companion={companion}
            companions={companions}
            matters={[]}
            activeMatter={null}
            hostDefaults={companionDefaults}
            draft={null}
            setDraft={() => {}}
            clearDraft={async () => {}}
            voice={voice}
            onConfigurePermission={onConfigPerm}
            onClearMatter={() => {}}
            onSend={async () => {}}
          />
        </div>
      );
    }

    const ctx = mountWithShell(() => <Harness />, "zh-CN");
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));

    // Shared ApprovalRequestCard renders unified `.card.ask.approval-card` with Disclosure technical detail
    const card = document.querySelector<HTMLElement>(".card.ask.approval-card");
    expect(card).not.toBeNull();
    expect(card?.querySelector("details.approval-tech")).not.toBeNull();
    fireEvent.click(within(card!).getByRole("button", { name: "仅允许本次" }));
    await waitFor(() => expect(onAnswerPerm).toHaveBeenCalledWith("turn-1", "req-1", "allow"));

    // A one-time approval never changes the composer's permission setting.
    expect(onConfigPerm).not.toHaveBeenCalled();
  });

  it("offers a retry for a slow first config read and keeps the unsent draft", async () => {
    const { CompanionTalkView } = await import("./CompanionTalkView.tsx");
    let release!: () => void;
    const firstRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.useFakeTimers();
    try {
      const ctx = mountWithShell(
        () => <CompanionTalkView />,
        "en",
        (fixture) => {
          const api = fixture.companion!;
          vi.spyOn(api, "messages").mockResolvedValue({
            messages: [],
            oldestSeq: null,
            newestSeq: null,
            hasMore: false,
            hasNewer: false,
          });
          vi.spyOn(api, "permissions").mockResolvedValue([]);
          vi.spyOn(api, "turns").mockResolvedValue([]);
          vi.spyOn(api, "get").mockImplementationOnce(async () => {
            await firstRead;
            throw new Error("Stale config failure");
          });
        },
      );
      const advance = (ms: number) =>
        act(async () => {
          await vi.advanceTimersByTimeAsync(ms);
        });
      await advance(100);
      await advance(100);
      const notice = () => ctx.container.querySelector(".companion-notice");
      const editor = ctx.container.querySelector<HTMLElement>(".composer-editor")!;
      const send = () => ctx.container.querySelector<HTMLButtonElement>(".composer .send.morph")!;
      expect(notice()).toBeNull();
      expect(ctx.container.querySelector(".companion-composer-notices progress")?.getAttribute("aria-label")).toContain(
        "Loading",
      );
      fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "test" }));
      expect(send().disabled).toBe(true);
      await advance(SILENT_RECONNECT_GRACE_MS);
      expect(notice()?.textContent).toContain("Waiting for the Host");
      fireEvent.click(within(notice() as HTMLElement).getByRole("button", { name: "Retry" }));
      expect(notice()).toBeNull();
      release();
      await advance(100);
      expect(ctx.fixture.companion!.get).toHaveBeenCalledTimes(2);
      expect(notice()).toBeNull();
      expect(editor.textContent).toBe("test");
      expect(send().disabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays in Companion history on phone focus and follows the new message on send", async () => {
    const { CompanionTalkView } = await import("./CompanionTalkView.tsx");
    const ctx = mountWithShell(() => (
      <FormTierContext.Provider value="mobile">
        <CompanionTalkView />
      </FormTierContext.Provider>
    ));
    await waitFor(() => {
      const companionId = ctx.host.getState().companions[0]?.companionId;
      expect(companionId && ctx.host.getState().companionConversations?.[companionId]?.messages.length).toBeGreaterThan(
        0,
      );
    });
    expect(ctx.container.querySelector(".companion-composer[data-compact=auto]")).toBeTruthy();
    const scroll = ctx.container.querySelector<HTMLElement>(".companion-stream-scroll")!;
    const editor = ctx.container.querySelector<HTMLElement>(".composer-editor")!;
    Object.defineProperties(scroll, {
      clientHeight: { configurable: true, value: 500 },
      scrollHeight: { configurable: true, value: 1800 },
    });
    await waitFor(() => {
      scroll.scrollTop = 900;
      fireEvent.scroll(scroll);
      expect(scroll.dataset.pin).toBe("reading");
    });
    act(() => editor.focus());
    await waitFor(() => expect(editor.closest(".composer")?.getAttribute("data-expanded")).toBe("true"));
    expect(scroll.dataset.pin).toBe("reading");
    expect(scroll.scrollTop).toBe(900);
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "接着检查" }));
    await waitFor(() => expect(editor.textContent).toBe("接着检查"));
    fireEvent.click(ctx.container.querySelector(".composer .send.morph")!);
    await waitFor(() => expect(scroll.dataset.pin).toBe("latest"));
    expect(scroll.scrollTop).toBeGreaterThanOrEqual(1300);
  });

  it("keeps a live loopback Companion usable when the device loses Internet access", async () => {
    const { CompanionTalkView } = await import("./CompanionTalkView.tsx");
    const { host, container } = mountWithShell(
      () => <CompanionTalkView />,
      "zh-CN",
      (fixture) => {
        Object.defineProperty(fixture, "baseUrl", { value: "http://127.0.0.1:4317" });
      },
    );
    await waitFor(() => expect(container.querySelector(".companion-talk-stage")).toBeTruthy());
    await waitFor(() => expect(host.getState().connection).toBe("live"));
    const original = Object.getOwnPropertyDescriptor(navigator, "onLine");
    try {
      Object.defineProperty(navigator, "onLine", { value: false, configurable: true });
      fireEvent(window, new Event("offline"));
      expect(host.getState().connection).toBe("live");
      expect(container.querySelector(".companion-offline-banner")).toBeNull();
    } finally {
      if (original) Object.defineProperty(navigator, "onLine", original);
      else Reflect.deleteProperty(navigator, "onLine");
      fireEvent(window, new Event("online"));
    }
  });

  it("keeps the Companion reading position through focus and draft edits, then follows a submitted message", async () => {
    const { CompanionTalkView } = await import("./CompanionTalkView.tsx");
    const { host } = mountWithShell(() => <CompanionTalkView />);
    await waitFor(() => expect(host.getState().companionConversations?.["companion-ramulus"]?.status).toBe("ready"));
    const scroll = document.querySelector<HTMLElement>(".companion-stream-host .companion-stream-scroll")!;
    const editor = document.querySelector<HTMLElement>(".companion-composer .composer-editor")!;
    const jump = document.querySelector<HTMLButtonElement>(".companion-stream-wrap .jump-target")!;
    let top = 800;
    Object.defineProperties(scroll, {
      clientHeight: { value: 400 },
      scrollHeight: { value: 1200 },
      scrollTop: {
        get: () => top,
        set: (value: number) => {
          top = Math.min(value, 800);
        },
      },
    });
    fireEvent.scroll(scroll);
    top = 445;
    fireEvent.scroll(scroll);
    expect(scroll.dataset.pin).toBe("reading");
    expect(jump.disabled).toBe(false);
    expect(jump.textContent).toBe("回到底部");
    act(() => editor.focus());
    fireEvent(editor, new CustomEvent("ramulus:set-value", { detail: "Follow up about that earlier answer" }));
    await waitFor(() =>
      expect(document.querySelector(".companion-composer")?.getAttribute("data-companion-expanded")).toBeNull(),
    );
    expect(fireEvent.pointerDown(jump)).toBe(false);
    expect(document.activeElement).toBe(editor);
    expect(scroll.scrollTop).toBe(445);
    expect(scroll.dataset.pin).toBe("reading");
    fireEvent.click(document.querySelector<HTMLButtonElement>(".companion-composer .send.morph")!);
    await waitFor(() => expect(scroll.dataset.pin).toBe("latest"));
    expect(scroll.scrollTop).toBe(800);
    expect(jump.disabled).toBe(true);

    // The reply may arrive within the programmatic scroll guard. A small
    // manual upward move still takes precedence over the next commit.
    top = 790;
    fireEvent.scroll(scroll);
    expect(scroll.dataset.pin).toBe("reading");
    fireEvent.click(jump);
    expect(scroll.scrollTop).toBe(800);
    expect(scroll.dataset.pin).toBe("latest");
  });

  it("ingests a file dropped inside the composer only once as it bubbles to the stage", async () => {
    const { CompanionTalkView } = await import("./CompanionTalkView.tsx");
    const { host, container } = mountWithShell(() => <CompanionTalkView />);
    await waitFor(() => expect(host.getState().companionConversations?.["companion-ramulus"]?.status).toBe("ready"));
    const upload = vi.spyOn(host.client.companion!, "uploadAttachment");
    const file = new File(["sample"], "notes.txt", { type: "text/plain" });
    fireEvent.drop(container.querySelector(".companion-composer")!, {
      dataTransfer: { files: [file], types: ["Files"] },
    });
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
  });

  it("omits the floating top-right search/export toolbar in CompanionTalkView while preserving Cmd+F search", async () => {
    const { CompanionTalkView } = await import("./CompanionTalkView.tsx");
    const ctx = mountWithShell(() => (
      <>
        <CompanionTalkView />
        <TabVisibilityContext.Provider value={true}>
          <CompanionTalkView />
        </TabVisibilityContext.Provider>
      </>
    ));

    await waitFor(() => expect(ctx.host.getState().companions.length).toBeGreaterThan(0));
    await waitFor(() => {
      const companionId = ctx.host.getState().companions[0]?.companionId;
      expect(
        companionId && (ctx.host.getState().companionConversations?.[companionId]?.messages.length ?? 0),
      ).toBeGreaterThan(0);
    });

    expect(document.querySelector(".companion-talk-stage")).not.toBeNull();
    expect(document.querySelector(".companion-talk-tools-float")).toBeNull();
    expect(document.querySelector(".companion-talk-tools-pill")).toBeNull();
    expect(document.querySelector(".companion-talk-tool-btn")).toBeNull();

    // Keyboard Cmd+F still opens the in-conversation search bar cleanly.
    fireEvent.keyDown(window, { key: "f", ...primaryModifier() });
    await waitFor(() => expect(document.querySelectorAll(".companion-search-bar")).toHaveLength(1));
    const input = screen.getByRole("searchbox");
    await waitFor(() => expect(document.activeElement).toBe(input));
    fireEvent.change(input, { target: { value: "Ramulus" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input.closest("[inert]")).not.toBeNull();
    fireEvent.keyDown(window, { key: "f", ...primaryModifier() });
    expect(screen.getByRole("searchbox")).toBe(input);
    expect((input as HTMLInputElement).value).toBe("");
    expect(input.closest("[inert]")).toBeNull();
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => expect(document.querySelector(".companion-search-bar")).toBeNull());
  });

  it("places turn footer on the published Companion reply instead of pre-tool commentary, prevents duplicate tool-arg previews, and handles multi-step usage & keyless deltas", async () => {
    const { buildCompanionTurnThreadEntries } = await import("./companion-trace.ts");
    const { toolInputPreview } = await import("../workbench/model/entries.ts");

    // Replay the exact Codex dual-plane trace sequence: pre-tool narration -> 4 shell calls -> empty text.done -> 5 usage snapshots.
    const rawTrace: Record<string, unknown>[] = [
      { ts: 1000, type: "text.delta", key: "msg_1", delta: "I'm checking the companion's reply " },
      {
        ts: 1020,
        type: "text.done",
        key: "msg_1",
        text: "I'm checking the companion's reply and publishing instructions.",
      },
      {
        ts: 1100,
        type: "tool.started",
        callId: "c1",
        toolKind: "execute",
        title:
          "/bin/zsh -lc 'cat /Users/dev/.ramulus/companions/companion-apii/.agents/skills/ramulus-companion-main/SKILL.md && cat SOUL.md'",
      },
      { ts: 1300, type: "tool.done", callId: "c1", status: "completed", exitCode: 0, output: "# Skill" },
      { ts: 1310, type: "usage", inputTokens: 26443, outputTokens: 254, cacheReadTokens: 24000, costUsd: null },
      { ts: 1400, type: "reasoning.delta", key: "rs_1", delta: "**Checking operation context**" },
      { ts: 1450, type: "reasoning.done", key: "rs_1", text: "**Checking operation context**" },
      {
        ts: 1500,
        type: "tool.started",
        callId: "c2",
        toolKind: "execute",
        title: "/bin/zsh -lc '\"$RAMULUS_CLI_BIN\" companion turn context --json'",
      },
      { ts: 1700, type: "tool.done", callId: "c2", status: "completed", exitCode: 0, output: '{"ok":true}' },
      { ts: 1710, type: "usage", scope: "context", inputTokens: 27657, outputTokens: 0 },
      {
        ts: 1800,
        type: "tool.started",
        callId: "c3",
        toolKind: "execute",
        title:
          "/bin/zsh -lc 'cat /Users/dev/.ramulus/companions/companion-apii/.agents/skills/ramulus-companion-main/references/publication-and-turns.md'",
      },
      { ts: 2100, type: "tool.done", callId: "c3", status: "completed", exitCode: 0, output: "# Pub" },
      {
        ts: 2200,
        type: "tool.started",
        callId: "c4",
        toolKind: "execute",
        title: '/bin/zsh -lc \'"$RAMULUS_CLI_BIN" companion publish --id hello-1 --intent answer "汪！我是小柴"\'',
      },
      {
        ts: 2500,
        type: "tool.done",
        callId: "c4",
        status: "completed",
        exitCode: 0,
        output: "Published answer (cmsg-1)",
      },
      { ts: 2600, type: "text.done", key: "msg_2", text: "" },
      { ts: 2610, type: "usage", inputTokens: 29578, outputTokens: 442, cacheReadTokens: 28000, costUsd: null },
      { ts: 2620, type: "turn.done", status: "completed", message: null },
    ];

    const norm = normalizeCompanionTraceEntries(rawTrace);
    // Latest non-context usage wins (no 5x prompt summation, context-only ignored once turn/both arrives).
    expect(norm.usage).toEqual({
      inputTokens: 29578,
      outputTokens: 442,
      cachedTokens: 28000,
      costUsd: null,
    });

    const baseTurn = {
      turnId: "cturn-oiwwxx",
      companionId: "companion-apii",
      priority: "P0" as const,
      sourceKind: "chat" as const,
      triggerId: null,
      triggerRunId: null,
      untrustedSource: false,
      grantCap: "standard" as const,
      status: "completed" as const,
      publicDelivery: "published" as const,
      silenceReason: null,
      executor: "codex" as const,
      model: null,
      nativeSessionId: null,
      sessionResetReason: null,
      runtimeRevision: null,
      memoryRevision: null,
      inputPreview: "hello",
      traceRelPath: null,
      toolCount: 4,
      error: null,
      queuedAt: 900,
      startedAt: 950,
      endedAt: 2620,
    };

    // 1. Without publishedMessages: pre-tool commentary MUST NOT carry the turn footer above tools.
    const withoutPub = buildCompanionTurnThreadEntries({
      turn: baseTurn,
      steps: norm.steps,
      usage: norm.usage,
      companionWorkspacePath: "/Users/dev/.ramulus/companions/companion-apii",
    });
    const preToolProse = withoutPub.find((e) => e.k === "prose");
    expect(preToolProse?.k).toBe("prose");
    if (preToolProse?.k === "prose") {
      expect(preToolProse.foot).toBeNull();
    }

    // 2. Every shell tool call avoids duplicating the raw command into `toolInputPreview`.
    const toolItems = withoutPub.flatMap((e) =>
      e.k === "tool" ? [e.item] : e.k === "process" ? e.steps.flatMap((s) => (s.k === "tool" ? [s.item] : [])) : [],
    );
    expect(toolItems).toHaveLength(4);
    for (const tool of toolItems) {
      expect(toolInputPreview(tool), `expected no duplicated arg preview for ${tool.title}`).toBeNull();
    }
    expect(toolItems[2]?.toolKind).toBe("read");
    expect(toolItems[2]?.title).toBe(".agents/skills/ramulus-companion-main/references/publication-and-turns.md");

    // 3. With publishedMessages: published Companion reply appears AFTER all tools and carries the closing foot + cached usage.
    const pubMsg: CompanionPublicMessage = {
      messageId: "cmsg-1",
      companionId: "companion-apii",
      hostId: "local",
      seq: 2,
      role: "companion",
      intent: "answer",
      urgency: "normal",
      matterId: null,
      turnId: "cturn-oiwwxx",
      clientCommandId: null,
      sourceKind: "chat",
      sourceLabel: null,
      text: "汪！我是小柴，今天有什么想一起搞定的？交给我就好！",
      choices: [],
      artifacts: [],
      refs: [],
      execSummary: null,
      createdAt: 2550,
    };
    const echo = rawTrace.map((e) => (e.type === "text.done" && e.key === "msg_2" ? { ...e, text: pubMsg.text } : e));
    const reconciled = normalizeCompanionTraceEntries(echo, baseTurn, [pubMsg]);
    expect(reconciled.counts.replies).toBe(2); // earlier narration and the published answer
    expect(reconciled.steps.filter((s) => s.text === pubMsg.text).map((s) => s.id)).toEqual(["pub:cmsg-1"]);
    expect(echo.some((e) => e.type === "text.done" && e.text === pubMsg.text)).toBe(true);
    const other = { ...pubMsg, messageId: "cmsg-other" };
    expect(normalizeCompanionTraceEntries(echo, baseTurn, [other]).counts.replies).toBe(3);
    expect(normalizeCompanionTraceEntries(echo, baseTurn, [{ ...other, seq: 1 }, pubMsg]).counts.replies).toBe(3);
    expect(
      normalizeCompanionTraceEntries(echo, { ...baseTurn, publicDelivery: "fallback_published" }, [pubMsg]).counts
        .replies,
    ).toBe(2);
    const filtered = buildCompanionTurnThreadEntries({
      turn: baseTurn,
      steps: reconciled.steps,
      filterKind: "replies",
      query: pubMsg.text,
    });
    expect(filtered).toHaveLength(1);
    const withPub = buildCompanionTurnThreadEntries({
      turn: baseTurn,
      steps: normalizeCompanionTraceEntries(rawTrace, baseTurn, [pubMsg]).steps,
      usage: norm.usage,
      companionWorkspacePath: "/Users/dev/.ramulus/companions/companion-apii",
    });
    const lastEntry = withPub.at(-1);
    expect(lastEntry?.k).toBe("prose");
    if (lastEntry?.k === "prose") {
      expect(lastEntry.item.text).toContain("汪！我是小柴");
      expect(lastEntry.foot?.usage?.inputTokens).toBe(29578);
      expect(lastEntry.foot?.usage?.cacheReadTokens).toBe(28000);
    }
    const firstProse = withPub.find((e) => e.k === "prose");
    if (firstProse?.k === "prose") {
      expect(firstProse.foot).toBeNull();
    }

    // 4. Keyless deltas across tool boundaries must produce separate reply steps rather than coalescing backwards.
    const keyless = normalizeCompanionTraceEntries([
      { ts: 100, type: "text.delta", delta: "Before tool" },
      { ts: 200, type: "tool.started", callId: "tk1", toolKind: "execute", title: "echo hi" },
      { ts: 300, type: "tool.done", callId: "tk1", status: "completed", exitCode: 0, output: "hi" },
      { ts: 400, type: "text.delta", delta: "After tool" },
    ]);
    expect(keyless.steps.map((s) => s.kind)).toEqual(["reply", "tool", "reply"]);
    expect(keyless.steps[0]?.text).toBe("Before tool");
    expect(keyless.steps[2]?.text).toBe("After tool");

    // 5. Non-/Users workspace paths containing "/home/" must relativize cleanly instead of corrupting mid-path with "~/".
    const extWsNorm = normalizeCompanionTraceEntries([
      {
        ts: 100,
        type: "tool.started",
        callId: "ext1",
        toolKind: "execute",
        title:
          "/bin/zsh -lc 'cat /Volumes/Data/dev/home/companions/ramulus/.agents/skills/ramulus-companion-main/SKILL.md && cat SOUL.md'",
      },
      { ts: 200, type: "tool.done", callId: "ext1", status: "completed", exitCode: 0, output: "ok" },
    ]);
    const extEntries = buildCompanionTurnThreadEntries({
      turn: baseTurn,
      steps: extWsNorm.steps,
      companionWorkspacePath: "/Volumes/Data/dev/home/companions/ramulus",
    });
    const extTools = extEntries.flatMap((e) =>
      e.k === "tool" ? [e.item] : e.k === "process" ? e.steps.flatMap((s) => (s.k === "tool" ? [s.item] : [])) : [],
    );
    expect(extTools[0]?.title).toBe("cat .agents/skills/ramulus-companion-main/SKILL.md && cat SOUL.md");
  });
});

describe("CompanionStream live updates", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function makeCompanionMessage(seq: number, text: string): CompanionPublicMessage {
    return {
      messageId: `cmsg-${seq}`,
      companionId: "companion-ramulus",
      hostId: "local",
      seq,
      role: "companion",
      intent: "answer",
      urgency: "normal",
      matterId: null,
      turnId: `cturn-${seq}`,
      clientCommandId: null,
      sourceKind: "chat",
      sourceLabel: null,
      text,
      choices: [],
      artifacts: [],
      refs: [],
      execSummary: null,
      createdAt: 1_700_000_000_000 + seq * 1_000,
    };
  }

  function liveStream() {
    const onMarkRead = vi.fn(async () => {});
    let pushNextMessage!: (msg: CompanionPublicMessage) => void;
    let replaceMessages!: (messages: CompanionPublicMessage[]) => void;

    function Harness({ typing = false }: { typing?: boolean }) {
      const summary = useHostTree((s) => s.companions.find((p) => p.companionId === "companion-ramulus") ?? null);
      const stream = useCompanionStream("companion-ramulus");
      const voice = useCompanionVoice();
      const [msgs, setMsgs] = useState<CompanionPublicMessage[]>(() => [
        makeCompanionMessage(1, "First reply"),
        makeCompanionMessage(2, "Second unread reply"),
      ]);
      pushNextMessage = (msg) => setMsgs((prev) => [...prev.filter((m) => m.messageId !== msg.messageId), msg]);
      replaceMessages = setMsgs;
      if (!summary) return null;
      return (
        <CompanionStream
          hostId="local"
          companion={{ ...summary, lastReadSeq: 1 }}
          messages={msgs}
          activity={typing ? "thinking" : null}
          status="ready"
          error={null}
          hasOlder={false}
          hasNewer={false}
          loadingOlder={false}
          loadingNewer={false}
          loadOlder={stream.loadOlder}
          loadNewer={stream.loadNewer}
          reload={stream.reload}
          scrollAnchorSeq={null}
          setScrollAnchorSeq={stream.setScrollAnchorSeq}
          outbox={[]}
          disconnectNoticeVisible={false}
          voice={voice}
          onAnswerChoice={stream.answerChoice}
          onMarkRead={onMarkRead}
          onReconcileOutbox={stream.reconcileOutbox}
          onRetryOutbox={stream.retryOutbox}
          onDismissOutbox={stream.dismissOutbox}
          onUsePrompt={() => {}}
        />
      );
    }

    return {
      Harness,
      onMarkRead,
      pushNextMessage: (msg: CompanionPublicMessage) => pushNextMessage(msg),
      replaceMessages: (messages: CompanionPublicMessage[]) => replaceMessages(messages),
    };
  }

  it("keeps trigger and task metadata out of the transcript without stripping body text or alerts", async () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    const { Harness, replaceMessages } = liveStream();
    const { container, host } = mountWithShell(() => <Harness />, "en");
    await waitFor(() => expect(container.querySelector(".companion-stream-inner")).toBeTruthy());
    const user: CompanionPublicMessage = {
      ...makeCompanionMessage(1, "Keep trig-missing in my message"),
      role: "user",
      intent: null,
    };
    const digest: CompanionPublicMessage = {
      ...makeCompanionMessage(2, "Morning notes"),
      sourceKind: "trigger",
      sourceLabel: "trig-morning-brief",
      intent: "digest",
    };
    const reply: CompanionPublicMessage = {
      ...makeCompanionMessage(3, "The garden is ready"),
      sourceKind: "trigger",
      sourceLabel: "trig-missing",
    };
    const alert: CompanionPublicMessage = {
      ...makeCompanionMessage(4, "> [reply:cmsg-3|Garden] The garden is ready\n\nPlease confirm"),
      sourceKind: "schedule",
      sourceLabel: "Private task name",
      intent: "alert",
      urgency: "urgent",
      choices: [{ id: "water", label: "Water now", chosen: false }],
    };
    act(() => replaceMessages([user, digest, reply, alert]));
    const stream = container.querySelector<HTMLElement>(".companion-stream-inner")!;
    expect(stream.textContent).not.toContain(digest.sourceLabel);
    await act(async () => {
      await host.loadCompanionTriggers?.(digest.companionId);
    });
    const rule = host
      .getState()
      .companionTriggers?.[digest.companionId]?.find((t) => t.triggerId === digest.sourceLabel);
    expect(rule).toBeDefined();
    expect(stream.textContent).not.toContain(rule!.title);
    expect(stream.textContent).not.toContain("Private task name");
    expect(stream.textContent).not.toContain("Digest");
    expect(stream.querySelector(".companion-msg-overline")).toBeNull();
    expect(stream.querySelector(".companion-msg-user-bubble")?.textContent).toContain(user.text);
    expect(stream.querySelector(".companion-msg.is-companion")?.textContent).toContain(digest.text);
    expect(stream.querySelectorAll(".companion-msg.is-companion")).toHaveLength(3);
    expect(stream.textContent?.match(/trig-missing/g)).toHaveLength(1);
    const warning = within(stream).getByRole("article", { name: "Alert" });
    expect(warning.querySelector(".companion-msg-quote-chip")?.textContent).toContain(reply.text);
    expect(warning.querySelector('[data-urgency="urgent"]')?.textContent).toContain("Please confirm");
    expect(within(warning).getByRole("button", { name: "Water now" })).toBeTruthy();
    expect(warning.querySelector(".companion-msg-trace-btn")).toBeTruthy();
  });

  it("keeps a keyboard menu on touch phones without mounting hidden desktop shortcuts", async () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    const { Harness, replaceMessages } = liveStream();
    const phone = buildDeviceEnvironment("mobile", "web", {
      primaryPointer: "coarse",
      canHover: false,
      lastInput: "touch",
      keyboardMode: "virtual",
    });
    const { container } = mountWithShell(
      () => (
        <FormTierContext.Provider value="mobile">
          <DeviceEnvironmentContext.Provider value={phone}>
            <Harness />
          </DeviceEnvironmentContext.Provider>
        </FormTierContext.Provider>
      ),
      "en",
    );
    await waitFor(() => expect(container.querySelector(".companion-stream-inner")).toBeTruthy());
    const user = { ...makeCompanionMessage(1, "Question"), role: "user" as const, intent: null };
    act(() => replaceMessages([user, makeCompanionMessage(2, "Answer")]));
    const toggles = container.querySelectorAll<HTMLButtonElement>(".companion-msg-more");
    expect(toggles).toHaveLength(2);
    expect(
      container.querySelector(".companion-msg-icon-btn:not(.companion-msg-more), .companion-msg-trace-btn"),
    ).toBeNull();
    const toggle = toggles[1]!;
    toggle.focus();
    fireEvent.click(toggle, { detail: 0 });
    const copy = await screen.findByRole("menuitem", { name: "Copy" });
    fireEvent.keyDown(copy, { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(toggle));
  });

  it("renders separated replacements in a batch that edits or appends the tail", async () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    const { Harness, replaceMessages } = liveStream();
    const { container } = mountWithShell(() => <Harness />, "en");
    await waitFor(() => expect(container.querySelector(".companion-stream-inner")).toBeTruthy());
    const middle = makeCompanionMessage(2, "Stable middle");
    const tail = makeCompanionMessage(3, "Updated tail");
    act(() => replaceMessages([makeCompanionMessage(1, "Original head"), middle, makeCompanionMessage(3, "Tail")]));
    expect(container.textContent).toContain("Original head");
    act(() => replaceMessages([makeCompanionMessage(1, "Revised head"), middle, tail]));
    expect(container.textContent).toContain("Revised head");
    expect(container.textContent).toContain("Updated tail");
    act(() =>
      replaceMessages([makeCompanionMessage(1, "Final head"), middle, tail, makeCompanionMessage(4, "New tail")]),
    );
    expect(container.textContent).toContain("Final head");
    expect(container.textContent).toContain("New tail");
  });

  function mediaFile(name: string, sizeBytes = 128) {
    return {
      artifactId: `cart-${name}`,
      companionId: "companion-ramulus",
      messageId: "cmsg-3",
      turnId: "cturn-3",
      name,
      sizeBytes,
      mime: "application/octet-stream",
      sourceRelPath: null,
      immutableRelPath: `artifacts/${name}`,
      sha256: "0".repeat(64),
      createdAt: 1_700_000_000_000,
    };
  }

  it("places local media once at its own link, retaining prose, code, other files and download actions", async () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    const { Harness, pushNextMessage } = liveStream();
    const { container } = mountWithShell(() => <Harness />, "en");
    await waitFor(() => expect(container.querySelector(".companion-stream-inner")).toBeTruthy());
    const msg = makeCompanionMessage(
      3,
      [
        "See [report](artifact:report.pdf) and [movie](artifact:clip.mp4).",
        "[Watch](ramulus://artifact/clip.mp4)",
        "Between",
        "![cover](artifact:my%20cover.png)",
        "After",
        "",
        "```text",
        "[example](artifact:workflow.mmd)",
        "```",
      ].join("\n"),
    );
    msg.artifacts = ["clip.mp4", "my cover.png", "report.pdf", "workflow.mmd"].map((name) => mediaFile(name));
    act(() => pushNextMessage(msg));
    const bubble = container.querySelector(".companion-inline-card")?.closest(".companion-msg-bubble");
    expect(bubble).toBeTruthy();
    expect(bubble?.querySelectorAll('[data-kind="video"].companion-inline-card')).toHaveLength(1);
    expect(bubble?.querySelectorAll(".companion-artifact-media")).toHaveLength(1);
    expect(bubble?.querySelectorAll(".companion-inline-card[data-kind=mermaid]")).toHaveLength(1);
    expect(bubble?.textContent).toMatch(/movie.*clip\.mp4.*Between.*After.*example.*workflow\.mmd/s);
    expect(bubble?.querySelector('[aria-label="Download clip.mp4"]')).toBeTruthy();
    expect(bubble?.querySelector(".companion-artifact-file[data-kind=pdf]")).toBeNull();
    expect(container.querySelector(".companion-artifact-file[data-kind=pdf]")).toBeTruthy();
  });

  it("replaces a partial pooled image before exposing the original in the stream", async () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    const { Harness, pushNextMessage } = liveStream();
    const full = new Blob(["complete"]);
    const load = vi.fn().mockResolvedValue(full);
    const { container, host } = mountWithShell(
      () => <Harness />,
      "en",
      (client) => {
        if (client.companion) client.companion.artifact = load;
      },
    );
    await waitFor(() => expect(container.querySelector(".companion-stream-inner")).toBeTruthy());
    const file = mediaFile("recovered.png", full.size);
    const scope = host.scopeForResource?.(file.companionId);
    const key = `companion-art:${file.companionId}:${file.artifactId}:full`;
    const partial = mediaUrlPool.acquire(scope ? cacheScopeKey(scope) : "anon", key, new Blob(["part"]));
    try {
      // Happy DOM never intersects the inline media frame. Use the visible fallback.
      vi.stubGlobal("IntersectionObserver", undefined);
      const msg = makeCompanionMessage(3, "Result");
      msg.artifacts = [file];
      act(() => pushNextMessage(msg));
      const image = await screen.findByAltText(file.name);
      expect(load).toHaveBeenCalledWith(
        file.companionId,
        file.artifactId,
        expect.objectContaining({ expectedSize: full.size, variant: "full" }),
      );
      expect(mediaUrlPool.leasedBlob(image.getAttribute("src") ?? "")).toBe(full);
      expect(mediaUrlPool.leasedBlob(partial)).toBeDefined();
    } finally {
      vi.unstubAllGlobals();
      mediaUrlPool.release(partial);
    }
  });

  it("defers large movies until play and keeps the original file accessible on failure", async () => {
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    const { Harness, pushNextMessage } = liveStream();
    const load = vi.fn().mockRejectedValue(new Error("offline"));
    const { container } = mountWithShell(
      () => <Harness />,
      "en",
      (client) => {
        if (client.companion) client.companion.artifact = load;
      },
    );
    await waitFor(() => expect(container.querySelector(".companion-stream-inner")).toBeTruthy());
    const msg = makeCompanionMessage(3, "[Other](ramulus://artifact/clip.mp4?companion=other)");
    msg.artifacts = [mediaFile("clip.mp4", 40 * 1024 * 1024), mediaFile("large.mmd", 90_000)];
    act(() => pushNextMessage(msg));
    expect(load).not.toHaveBeenCalled();
    expect(container.querySelector(".companion-inline-card[data-kind=mermaid]")).toBeNull();
    expect(container.querySelector(".companion-msg-bubble a")?.textContent).toContain("Other");
    fireEvent.click(screen.getByRole("button", { name: "Play clip.mp4" }));
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(load).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Download clip.mp4" })).toBeTruthy();
    fireEvent.click(retry);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  });

  it("keeps the velocity of interrupted line growth and settles without overshoot at either refresh rate", () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    let tick!: FrameRequestCallback;
    const schedule = vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      tick = cb;
      return 1;
    });
    const inner = document.createElement("div");
    for (const step of [1000 / 60, 1000 / 120]) {
      const motion = createTailMotion();
      motion.move(inner, 20);
      now += 32;
      tick(now);
      const moving = motion.offset;
      const count = schedule.mock.calls.length;
      motion.move(inner, 12);
      expect(schedule).toHaveBeenCalledTimes(count);
      expect(motion.offset).toBeCloseTo(moving + 12);
      // A new ease from rest would barely move during the next millisecond.
      now += 1;
      tick(now);
      expect(moving + 12 - motion.offset).toBeGreaterThan(0.2);
      for (let i = 0; i < 40 && motion.offset; i++) {
        const previous = motion.offset;
        now += step;
        tick(now);
        expect(motion.offset).toBeLessThan(previous);
        expect(motion.offset).toBeGreaterThanOrEqual(0);
      }
      expect(motion.offset).toBe(0);
      expect(inner.style.translate).toBe("");
      motion.move(inner, -52);
      now += 32;
      tick(now);
      expect(motion.offset).toBeLessThan(0);
      motion.move(inner, 25);
      for (let i = 0; i < 40 && motion.offset; i++) {
        const previous = motion.offset;
        now += step;
        tick(now);
        expect(Math.abs(motion.offset)).toBeLessThan(Math.abs(previous));
        expect(motion.offset * previous).toBeGreaterThanOrEqual(0);
      }
      expect(motion.offset).toBe(0);
      motion.move(inner, 400);
      expect(motion.offset).toBe(36);
      motion.cancel();
      expect(inner.style.translate).toBe("");
    }
  });

  it("fits a full photo into a growing reply and leaves the caption, dots and history in order", () => {
    let now = 100;
    let tick!: FrameRequestCallback;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      tick = cb;
      return 1;
    });
    const viewport = document.createElement("div");
    viewport.innerHTML = `
      <div style="--motion-surface:180ms">
        <div>
          <div class="companion-vrow" style="padding-bottom:7px"></div>
          <div class="companion-vrow" style="padding-top:7px">
            <article class="companion-msg is-companion">Photo<div class="companion-artifacts-grid"></div></article>
          </div>
        </div>
        <div class="companion-reply-status" style="top:26px"></div>
      </div>`;
    const inner = viewport.firstElementChild as HTMLElement;
    const list = inner.firstElementChild as HTMLElement;
    const previous = list.firstElementChild as HTMLElement;
    const incoming = list.lastElementChild as HTMLElement;
    const photo = incoming.firstElementChild as HTMLElement;
    Object.defineProperty(viewport, "clientHeight", { value: 760 });
    Object.defineProperty(photo, "offsetHeight", { value: 340 });
    document.body.append(viewport);
    const motion = createTailMotion();
    try {
      motion.move(inner, 344, incoming, list);
      const shift = () => Number.parseFloat(previous.style.translate.split(" ")[1] ?? "0");
      expect(Number(photo.style.scale)).toBeCloseTo(0.25);
      expect(shift()).toBeCloseTo(263);
      expect(motion.offsetFor(list)).toBe(36);
      expect(inner.lastElementChild?.getAttribute("style")).toContain("-26px");
      let travel = motion.offset + shift();
      for (let i = 1; i <= 11; i++) {
        now += 1000 / 60;
        tick(now);
        const current = motion.offset + shift();
        expect(current).toBeLessThan(travel);
        expect(travel - current).toBeLessThan(45);
        travel = current;
      }
      expect(travel).toBe(0);
      expect(photo.style.scale).toBe("");
      expect(photo.style.transformOrigin).toBe("");
      motion.move(inner, -170, null, list, true);
      expect(motion.offset).toBe(-170);
      now += 90;
      tick(now);
      expect(motion.offset).toBeCloseTo(-85);
      motion.move(inner, 190, null, list, true);
      expect(shift() + motion.offset).toBeCloseTo(105);
      motion.cancel();
      expect([previous.style.translate, photo.style.scale, inner.style.translate]).toEqual(["", "", ""]);
    } finally {
      motion.cancel();
      viewport.remove();
    }
  });

  it("uses only the available gap above a new bubble and releases prior virtual rows on interruption", () => {
    const inner = document.createElement("div");
    const previous = document.createElement("div");
    const incoming = document.createElement("div");
    previous.className = "companion-vrow";
    incoming.className = "companion-outbox-entry";
    previous.style.paddingBottom = incoming.style.paddingTop = "10px";
    inner.append(previous, incoming);
    document.body.append(inner);
    const motion = createTailMotion();
    try {
      motion.move(inner, 56, incoming);
      expect(motion.offset).toBe(36);
      expect(previous.style.translate).toBe("0 14px");
      expect(incoming.style.translate).toBe("");
      motion.cancel();
      expect(previous.style.translate).toBe("");
      previous.style.paddingBottom = incoming.style.paddingTop = "2px";
      motion.move(inner, 56, incoming);
      expect(previous.style.translate).toBe("");
    } finally {
      motion.cancel();
      inner.remove();
    }
  });

  it("retargets the gaps around a follow-up in one frame without translating every virtual row", () => {
    const inner = document.createElement("div");
    inner.innerHTML =
      '<div><div class="companion-vrow" style="padding-bottom:10px"></div></div><div class="companion-outbox-entry" style="padding:10px 0"></div><div class="companion-reply-status" style="margin-top:10px;top:26px"></div>';
    const list = inner.firstElementChild as HTMLElement;
    const pending = list.nextElementSibling as HTMLElement;
    const dots = inner.lastElementChild as HTMLElement;
    document.body.append(inner);
    const motion = createTailMotion();
    try {
      motion.move(inner, 64, pending, list);
      expect(motion.offsetFor(list)).toBe(64);
      expect(list.style.translate).toBe("0 28px");
      expect(list.firstElementChild?.getAttribute("style")).not.toContain("translate");
      expect(pending.style.translate).toBe("0 14px");
      expect(dots.style.translate).toBe("0 -26px");
      motion.move(inner, 52, dots, list);
      expect(motion.offsetFor(list)).toBe(50);
      expect(pending.style.translate).toBe("0 14px");
    } finally {
      motion.cancel();
      inner.remove();
    }
    expect([list, pending, dots].map((node) => node.style.translate)).toEqual(["", "", ""]);
  });

  it("shares vertical travel with the dots only when the full follow-up entrance fits beside them", () => {
    const inner = document.createElement("div");
    inner.innerHTML = `
      <div class="companion-vrow" style="padding-bottom:2px"></div>
      <div class="companion-outbox-entry" style="padding:2px 0 7px">
        <div class="companion-msg-row"><div class="companion-msg-user-bubble"></div></div>
      </div>
      <div class="companion-reply-status" style="margin-top:10px;top:26px">
        <div class="companion-typing-bubble"></div>
      </div>`;
    const entry = inner.querySelector<HTMLElement>(".companion-outbox-entry")!;
    const row = entry.firstElementChild!;
    const bubble = row.firstElementChild!;
    const dots = inner.lastElementChild!.firstElementChild!;
    Object.defineProperty(row, "clientWidth", { value: 420, configurable: true });
    Object.defineProperty(bubble, "offsetHeight", { value: 36 });
    Object.defineProperty(dots, "offsetHeight", { value: 38 });
    Object.defineProperty(dots, "offsetWidth", { value: 100 });
    Object.defineProperty(bubble, "offsetWidth", { value: 120, configurable: true });
    document.body.append(inner);
    const motion = createTailMotion();
    try {
      motion.move(inner, 76, entry);
      expect(entry.style.translate).toBe("0 40px");
      motion.cancel();
      // On a touch phone display: contents flattens the row and removes the footer.
      Object.defineProperty(entry, "clientWidth", { value: 360 });
      Object.defineProperty(row, "clientWidth", { value: 0 });
      motion.move(inner, 76, entry);
      expect(entry.style.translate).toBe("0 40px");
      motion.cancel();
      Object.defineProperty(bubble, "offsetWidth", { value: 280 });
      motion.move(inner, 76, entry);
      expect(entry.style.translate).toBe("0 11px");
    } finally {
      motion.cancel();
      inner.remove();
    }
  });

  it("eases both edges of a typing status even when scrollTop has already been clamped", async () => {
    const { Harness } = liveStream();
    let toggle!: (next: boolean) => void;
    function Chat() {
      const [typing, setTyping] = useState(false);
      toggle = setTyping;
      return <Harness typing={typing} />;
    }
    const { container } = mountWithShell(() => <Chat />, "en");
    await waitFor(() => expect(container.querySelector(".companion-stream-inner")).toBeTruthy());
    const scroll = container.querySelector<HTMLElement>(".companion-stream-scroll")!;
    const inner = container.querySelector<HTMLElement>(".companion-stream-inner")!;
    let height = 1200;
    Object.defineProperties(scroll, {
      clientHeight: { value: 400 },
      scrollHeight: { get: () => height },
      scrollTop: { value: 800, writable: true },
    });
    fireEvent.scroll(scroll);
    height += 52;
    act(() => toggle(true));
    expect(scroll.scrollTop).toBe(852);
    expect(inner.style.translate).toBe("0 36px");
    height -= 52;
    scroll.scrollTop = 800;
    act(() => toggle(false));
    expect(scroll.scrollTop).toBe(800);
    expect(inner.style.translate).toMatch(/^0 -/);
    fireEvent.wheel(scroll, { deltaY: -15 });
    expect(inner.style.translate).toBe("");
    expect(scroll.dataset.pin).toBe("reading");
    expect(scroll.scrollTop).toBe(800);
  });

  it("reattaches a kept transcript after layout and preserves a reader's position across interruptions", async () => {
    const { Harness, pushNextMessage } = liveStream();
    let hide!: (next: boolean) => void;
    function Panel() {
      const [hidden, setHidden] = useState(false);
      hide = setHidden;
      return (
        <TabVisibilityContext.Provider value={hidden}>
          <Harness />
        </TabVisibilityContext.Provider>
      );
    }

    const { container } = mountWithShell(() => <Panel />, "en");
    await waitFor(() => expect(container.querySelector(".companion-stream-inner")).toBeTruthy());
    const scroll = container.querySelector<HTMLElement>(".companion-stream-scroll")!;
    const width = vi.fn(() => 600);
    Object.defineProperties(scroll, {
      clientWidth: { get: width },
      clientHeight: { value: 400 },
      scrollHeight: { value: 1200 },
      scrollTop: { value: 500, writable: true },
    });
    fireEvent.wheel(scroll, { deltaY: -15 });
    expect(scroll.dataset.pin).toBe("reading");
    const original = globalThis.ResizeObserver;
    const callbacks = new Set<() => void>();
    globalThis.ResizeObserver = class extends original {
      notify: () => void;
      constructor(cb: ResizeObserverCallback) {
        super(cb);
        this.notify = () => cb([], this);
        callbacks.add(this.notify);
      }
      override disconnect() {
        callbacks.delete(this.notify);
        super.disconnect();
      }
    };
    try {
      act(() => hide(true));
      act(() => pushNextMessage(makeCompanionMessage(3, "While away")));
      width.mockClear();
      act(() => hide(false));
      act(() => hide(true));
      act(() => hide(false));
      expect(width).not.toHaveBeenCalled();
      act(() => {
        for (const notify of [...callbacks]) notify();
      });
      expect(width).toHaveBeenCalled();
      expect(scroll.scrollTop).toBe(500);
      expect(scroll.dataset.pin).toBe("reading");
    } finally {
      globalThis.ResizeObserver = original;
    }
  });

  it("measures streaming edits on a resize, keeping insertions pinned synchronously", async () => {
    const { Harness, pushNextMessage } = liveStream();
    const original = globalThis.ResizeObserver;
    let resize!: () => void;
    globalThis.ResizeObserver = class extends original {
      private notify: () => void;
      constructor(cb: ResizeObserverCallback) {
        super(cb);
        this.notify = () => cb([], this);
      }
      override observe(element: Element) {
        if (element.classList.contains("companion-stream-inner")) resize = this.notify;
        super.observe(element);
      }
    };
    try {
      const { container } = mountWithShell(() => <Harness />, "en");
      await waitFor(() => expect(resize).toBeDefined());
      const scroll = container.querySelector<HTMLElement>(".companion-stream-scroll")!;
      let height = 1200;
      const measure = vi.fn(() => height);
      Object.defineProperties(scroll, {
        clientHeight: { value: 400 },
        scrollHeight: { get: measure },
        scrollTop: { value: 800, writable: true },
      });
      act(() => resize());
      measure.mockClear();
      act(() => pushNextMessage(makeCompanionMessage(2, "Same line")));
      expect(measure).not.toHaveBeenCalled();
      height += 25;
      act(() => pushNextMessage(makeCompanionMessage(2, "Same line\nWrapped")));
      act(() => resize());
      expect(scroll.scrollTop).toBe(825);
      expect(container.querySelector<HTMLElement>(".companion-stream-inner")?.style.translate).toBe("0 25px");
      height += 56;
      act(() => pushNextMessage(makeCompanionMessage(3, "New reply")));
      expect(scroll.scrollTop).toBe(881);
    } finally {
      globalThis.ResizeObserver = original;
    }
  });

  it("excludes a virtual spacer correction when an existing row gains a new reply", async () => {
    let height = 4200;
    let spacer = 3600;
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(() => height);
    vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset.rowKey === "cmsg-2" ? spacer : 0;
    });
    const { Harness, pushNextMessage } = liveStream();
    const { container } = mountWithShell(() => <Harness />, "en");
    await waitFor(() => expect(container.querySelector('[data-row-key="cmsg-2"]')).toBeTruthy());
    const scroll = container.querySelector<HTMLElement>(".companion-stream-scroll")!;
    const inner = container.querySelector<HTMLElement>(".companion-stream-inner")!;
    const row = inner.querySelector<HTMLElement>('[data-row-key="cmsg-2"]')!;
    expect(row.parentElement?.style.position).toBe("relative");
    expect(scroll.scrollTop).toBe(3800);
    spacer -= 2222;
    height += 25 - 2222;
    scroll.scrollTop = height - 400;
    act(() => pushNextMessage(makeCompanionMessage(3, "New line")));
    expect(row.isConnected).toBe(true);
    expect(scroll.dataset.pin).toBe("latest");
    expect(scroll.scrollTop).toBe(1603);
    expect(inner.style.translate).toBe("0 25px");
  });

  it("keeps a shrinking virtual tail pinned but releases an upward scroll of the same size", async () => {
    const { Harness, pushNextMessage } = liveStream();
    const { container } = mountWithShell(() => <Harness />, "en");
    await waitFor(() => expect(container.querySelector(".companion-stream-inner")).toBeTruthy());
    await waitFor(() => expect(container.querySelector(".companion-vrow")).toBeTruthy());
    const scroll = container.querySelector<HTMLElement>(".companion-stream-scroll")!;
    let height = 1200;
    Object.defineProperties(scroll, {
      clientHeight: { value: 400 },
      scrollHeight: { get: () => height },
      scrollTop: { value: 800, writable: true },
    });
    fireEvent.scroll(scroll);
    height += 50;
    act(() => pushNextMessage(makeCompanionMessage(2, "New reply")));
    expect(scroll.scrollTop).toBe(850);

    // A shorter measured range clamps the scroll offset before ResizeObserver.
    height -= 60;
    scroll.scrollTop = 780;
    fireEvent.scroll(scroll);
    expect(scroll.dataset.pin).toBe("latest");
    expect(scroll.scrollTop).toBe(790);

    scroll.scrollTop = 780;
    fireEvent.scroll(scroll);
    expect(scroll.dataset.pin).toBe("reading");
    height += 50;
    act(() => pushNextMessage(makeCompanionMessage(3, "Another reply")));
    expect(scroll.scrollTop).toBe(780);
  });

  it("keeps the latest message pinned through a viewport reflow until a reading gesture", async () => {
    const { Harness, pushNextMessage } = liveStream();
    const { container } = mountWithShell(() => <Harness />, "en");
    await waitFor(() => expect(container.querySelector(".companion-stream-inner")).toBeTruthy());
    const scroll = container.querySelector<HTMLElement>(".companion-stream-scroll")!;
    Object.defineProperties(scroll, {
      clientWidth: { value: 390, writable: true },
      clientHeight: { value: 780, writable: true },
      scrollHeight: { value: 5120, writable: true },
      scrollTop: { value: 4340, writable: true },
    });
    act(() => pushNextMessage(makeCompanionMessage(2, "A long reply")));
    // The browser clamps the phone offset as the wider pane reflows. A
    // subsequent measurement has already moved the bottom by another 255px.
    Object.assign(scroll, { clientWidth: 798, clientHeight: 951, scrollHeight: 4080, scrollTop: 2874 });
    fireEvent.scroll(scroll);
    expect(scroll.dataset.pin).toBe("latest");
    expect(scroll.scrollTop).toBe(3129);
    fireEvent.wheel(scroll, { deltaY: -255 });
    scroll.scrollTop = 2874;
    fireEvent.scroll(scroll);
    expect(scroll.dataset.pin).toBe("reading");
    expect(scroll.scrollTop).toBe(2874);
  });

  it("eases only live growth, cancels on scroll and skips reduced motion", async () => {
    const { Harness, pushNextMessage } = liveStream();
    const { container } = mountWithShell(() => <Harness />, "en");
    await waitFor(() => expect(container.querySelector(".companion-stream-inner")).toBeTruthy());
    const scroll = container.querySelector<HTMLElement>(".companion-stream-scroll")!;
    const inner = container.querySelector<HTMLElement>(".companion-stream-inner")!;
    let height = 1200;

    Object.defineProperties(scroll, {
      clientHeight: { value: 400 },
      scrollHeight: { get: () => height },
      scrollTop: { value: 800, writable: true },
    });
    fireEvent.scroll(scroll);
    const update = (text: string) => act(() => pushNextMessage(makeCompanionMessage(2, text)));
    // The browser may clamp the offset while a multiline composer folds.
    scroll.scrollTop = 720;
    height += 25;
    update("A longer second line");
    expect(scroll.scrollTop).toBe(825);
    expect(inner.style.translate).toBe("0 25px");
    update("A longer second line");
    expect(inner.style.translate).toBe("0 25px");
    height += 25;
    update("New final line");
    const offset = Number.parseFloat(inner.style.translate.split(" ")[1]!);
    expect(offset).toBeGreaterThanOrEqual(25);
    expect(offset).toBeLessThanOrEqual(36);
    expect(scroll.scrollTop).toBe(850);
    fireEvent.wheel(scroll, { deltaY: -15 });
    expect(inner.style.translate).toBe("");
    expect(scroll.scrollTop).toBeCloseTo(850 - offset);
    scroll.scrollTop = 795;
    fireEvent.scroll(scroll);
    height += 25;
    update("While reading");
    expect(scroll.scrollTop).toBe(795);
    scroll.scrollTop = 875;
    fireEvent.scroll(scroll);
    const query = window.matchMedia.bind(window);
    vi.spyOn(window, "matchMedia").mockImplementation((s) =>
      s.includes("reduced-motion") ? ({ ...query(s), matches: true } as MediaQueryList) : query(s),
    );
    height += 25;
    update("Reduced motion");
    expect(scroll.scrollTop).toBe(900);
    expect(inner.style.translate).toBe("");
  });
  it("suppresses onMarkRead while window is unfocused or hidden and fires immediately upon focus/visibility recovery", async () => {
    let focused = false;
    let visibility: DocumentVisibilityState = "visible";
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);

    const { Harness, onMarkRead, pushNextMessage } = liveStream();
    const ctx = mountWithShell(() => <Harness />, "en");
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));
    await waitFor(() => expect(ctx.host.getState().companions.length).toBeGreaterThan(0));
    await act(async () => {
      await Promise.resolve();
    });

    // Unfocused window suppresses onMarkRead
    expect(onMarkRead).not.toHaveBeenCalled();

    // Regaining window focus fires onMarkRead(2) immediately
    act(() => {
      focused = true;
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(onMarkRead).toHaveBeenCalledTimes(1));
    expect(onMarkRead).toHaveBeenLastCalledWith(2);

    // Hiding document suppresses onMarkRead for new messages until visible again
    act(() => {
      visibility = "hidden";
      document.dispatchEvent(new Event("visibilitychange"));
    });
    act(() => {
      pushNextMessage(makeCompanionMessage(3, "Arrived while hidden"));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(onMarkRead).toHaveBeenCalledTimes(1);

    act(() => {
      visibility = "visible";
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await waitFor(() => expect(onMarkRead).toHaveBeenCalledTimes(2));
    expect(onMarkRead).toHaveBeenLastCalledWith(3);
  });

  it("suppresses onMarkRead while Settings or Onboarding overlay is open and fires immediately on close", async () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");

    const { Harness, onMarkRead, pushNextMessage } = liveStream();
    let seededSettings = false;
    const ctx = mountWithShell(({ ui }) => {
      if (!seededSettings) {
        seededSettings = true;
        ui.getState().set(() => ({ settings: "general" }));
      }
      return <Harness />;
    }, "en");
    await waitFor(() => expect(ctx.host.getState().connection).toBe("live"));
    await waitFor(() => expect(ctx.host.getState().companions.length).toBeGreaterThan(0));
    await act(async () => {
      await Promise.resolve();
    });
    expect(onMarkRead).not.toHaveBeenCalled();

    // Close Settings -> onMarkRead(2) fires immediately
    act(() => {
      ctx.ui.getState().set(() => ({ settings: null }));
    });
    await waitFor(() => expect(onMarkRead).toHaveBeenCalledTimes(1));
    expect(onMarkRead).toHaveBeenLastCalledWith(2);

    // Open Onboarding -> new message does NOT auto-markRead until Onboarding closes
    act(() => {
      ctx.ui.getState().set(() => ({ onboarding: true }));
    });
    act(() => {
      pushNextMessage(makeCompanionMessage(3, "Unread during onboarding"));
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(onMarkRead).toHaveBeenCalledTimes(1);

    act(() => {
      ctx.ui.getState().set(() => ({ onboarding: false }));
    });
    await waitFor(() => expect(onMarkRead).toHaveBeenCalledTimes(2));
    expect(onMarkRead).toHaveBeenLastCalledWith(3);
  });
});
