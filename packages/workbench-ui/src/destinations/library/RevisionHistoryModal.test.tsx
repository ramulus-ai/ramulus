import { createResourceCache, type HostStore } from "@ramulus/client";
import type { LibraryEntry } from "@ramulus/core";
import { createI18n } from "@ramulus/i18n";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ContextType } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { HostProvider } from "../../host.tsx";
import { I18nProvider } from "../../i18n.tsx";
import { ShellContext } from "../../shell/context.ts";
import { RevisionHistoryModal } from "./RevisionHistoryModal.tsx";

afterEach(cleanup);

function mount() {
  const entry: LibraryEntry = {
    id: "guide",
    revision: 3,
    createdAt: 1,
    targets: ["codex", "claude", "pi"].map((executor) => ({ workspaceId: "work", executor, pinnedRevision: 1 })),
    resource: { kind: "instruction", name: "guide", text: "Write", order: 1 },
  };
  const libraryRevisions = vi.fn(async () => [3, 1].map((revision) => ({ revision, resource: entry.resource })));
  const command = vi.fn(async () => ({ status: "accepted", result: { updatedCount: "1" } }));
  const close = vi.fn();
  const state = { connection: "live", library: [entry] };
  const listeners = new Set<() => void>();
  const store = {
    client: { libraryRevisions },
    command,
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    resources: createResourceCache(),
  } as unknown as HostStore;
  const shell = { overlays: { toast: vi.fn() } } as unknown as ContextType<typeof ShellContext>;
  render(
    <HostProvider store={store}>
      <I18nProvider i18n={createI18n("en")}>
        <ShellContext.Provider value={shell}>
          <RevisionHistoryModal entry={entry} scopeWorkspaceId="work" close={close} />
        </ShellContext.Provider>
      </I18nProvider>
    </HostProvider>,
  );
  return {
    command,
    close,
    libraryRevisions,
    advance() {
      act(() => {
        state.library = [{ ...entry, revision: 4 }];
        for (const listener of listeners) listener();
      });
    },
  };
}

it("advances the reviewed revision only for committed target changes", async () => {
  const { command, close } = mount();
  command.mockResolvedValueOnce({ status: "accepted", result: { updatedCount: "0" } });
  fireEvent.click(await screen.findByRole("button", { name: /Unpin/ }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(command).toHaveBeenCalledTimes(3);
  for (const [index, revision] of [3, 3, 4].entries()) {
    expect(command).toHaveBeenNthCalledWith(
      index + 1,
      "library.target",
      expect.objectContaining({
        revision,
        target: expect.objectContaining({ workspaceId: "work", pinnedRevision: 0 }),
      }),
      expect.any(String),
    );
  }
});

it("retires stale controls when the Host advances the reviewed entry", async () => {
  const { command, libraryRevisions, advance } = mount();
  await screen.findByRole("button", { name: /Unpin/ });
  advance();
  expect(screen.getByRole("alert").textContent).toContain("selection changed");
  expect(screen.queryByRole("button", { name: /Unpin/ })).toBeNull();
  expect(command).not.toHaveBeenCalled();
  expect(libraryRevisions).toHaveBeenCalledOnce();
  libraryRevisions.mockResolvedValueOnce(
    [4, 3, 1].map((revision) => ({
      revision,
      resource: { kind: "instruction", name: "guide", text: "Write", order: 1 },
    })),
  );
  fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
  await screen.findByRole("option", { name: /v4.*Current/ });
  expect(libraryRevisions).toHaveBeenCalledTimes(2);
  expect(command).not.toHaveBeenCalled();
});
