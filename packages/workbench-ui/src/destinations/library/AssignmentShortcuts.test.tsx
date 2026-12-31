import { type LibraryEntry, NativeSyncStatus } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "../../i18n.tsx";
import { OverlayLayer, OverlayProvider } from "../../ui/overlays.tsx";
import { ShortcutButtons, useAssignmentShortcuts } from "./AssignmentShortcuts.tsx";
import type { LibraryMutationCommand } from "./shared.tsx";
import type { LibraryAgent } from "./target-catalog.ts";

afterEach(cleanup);
const t = createI18n("en");
const catalog = new Map<string, LibraryAgent>(
  ["codex", "claude", "pi", "gone"].map((id) => [id, { id, logo: id, name: id, installed: id !== "gone" }]),
);
const status = NativeSyncStatus.parse({
  supportsAssignment: true,
  supportsBatchEdit: true,
  enabled: true,
  lastSyncedAt: null,
  backups: [],
  backupsDir: "",
  problems: [],
  executors: [],
});
const skill = (id: string): LibraryEntry => ({
  id,
  revision: 7,
  createdAt: 1,
  targets: [],
  resource: { kind: "skill", name: id, description: id, text: id },
});

function mount(
  rows: LibraryEntry[],
  options: { hidden?: number; agent?: string; fail?: number; legacy?: boolean } = {},
) {
  const changed = vi.fn();
  const review = vi.fn();
  const confirmCalls = vi.fn(async () => true);
  let writes = 0;
  const perform = vi.fn(
    async (command: LibraryMutationCommand, accepted?: (result: Record<string, string> | null) => void) => {
      if (++writes === options.fail) return false;
      accepted?.(command.type === "library.targetBatch" ? { updatedCount: String(command.entryIds.length) } : null);
      return true;
    },
  );
  function Controls() {
    const shortcuts = useAssignmentShortcuts({
      catalog,
      status: options.legacy ? null : status,
      sharedDir: false,
      workspaceId: "work",
      scope: "Workspace",
      mutation: { locked: false, pendingKeys: new Set<string>(), perform },
      confirmCalls,
      review,
      changed,
    });
    return (
      <ShortcutButtons
        actions={shortcuts.actions(rows, options.agent ? catalog.get(options.agent) : undefined, options.hidden)}
      />
    );
  }
  render(
    <I18nProvider i18n={t}>
      <OverlayProvider>
        <Controls />
        <OverlayLayer />
      </OverlayProvider>
    </I18nProvider>,
  );
  const click = (label = "Enable all") => fireEvent.click(screen.getByRole("button", { name: label }));
  return { perform, review, changed, confirmCalls, click };
}

it("assigns one filtered row in one guarded write without touching inherited or unsupported targets", async () => {
  const entry = skill("one");
  entry.targets = [{ executor: "codex", workspaceId: null, pinnedRevision: 3 }];
  const { click, perform, changed } = mount([entry]);
  click();
  await waitFor(() => expect(changed).toHaveBeenCalledOnce());
  expect(perform).toHaveBeenCalledOnce();
  expect(perform.mock.calls[0]?.[0]).toMatchObject({
    type: "library.assign",
    revision: 7,
    workspaceId: "work",
    entryId: "one",
    changes: [
      { executor: "claude", enabled: true },
      { executor: "pi", enabled: true },
    ],
  });
});

it("limits a confirmed agent-wide removal to the current workspace and assigned active rows", async () => {
  const entry = { ...skill("one"), targets: [{ executor: "codex", workspaceId: null }] };
  const { click, perform, changed } = mount([entry, skill("two"), { ...entry, id: "paused", disabled: true }], {
    agent: "codex",
  });
  click("Disable all");
  expect(perform).not.toHaveBeenCalled();
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Disable all" }));
  await waitFor(() => expect(changed).toHaveBeenCalledOnce());
  expect(perform).toHaveBeenCalledOnce();
  expect(perform.mock.calls[0]?.[0]).toMatchObject({
    type: "library.targetBatch",
    workspaceId: "work",
    executor: "codex",
    entryIds: ["one"],
    revisions: { one: 7 },
    enabled: false,
  });
});

it("stops on the first refusal and advances only the revisions from accepted writes", async () => {
  const { click, perform, changed } = mount(["a", "b", "c"].map(skill), { fail: 2 });
  click();
  await waitFor(() => expect(changed).toHaveBeenCalledOnce());
  expect(perform).toHaveBeenCalledTimes(2);
  expect(perform.mock.calls[0]?.[0]).toMatchObject({ revisions: { a: 7, b: 7, c: 7 } });
  expect(perform.mock.calls[1]?.[0]).toMatchObject({ revisions: { a: 8, b: 8, c: 8 } });
});

it.each([{ hidden: 1 }, { legacy: true }])("reviews hidden selections or older Hosts before writing %o", (options) => {
  const rows = [skill("one")];
  const { click, perform, review } = mount(rows, options);
  click();
  expect(perform).not.toHaveBeenCalled();
  expect(review).toHaveBeenCalledWith(rows, { action: "enable", targets: ["codex", "claude", "pi"] });
});
