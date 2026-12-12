import { createHostStore } from "@ramulus/client";
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/fixture-client.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { openAddWorkspaceDialog, openCreateProjectDialog, openMoveWorkspaceDialog } from "./CreationDialogs.tsx";

const i18n = createI18n("en");

async function makeHarness() {
  const fixture = createFixtureClient({ script: false, latencyMs: 0 });
  const host = createHostStore(fixture);
  host.start();
  await waitFor(() => expect(host.getState().projects.length).toBeGreaterThan(0));
  const ui = createUiStore(null);
  const newAgent = vi.fn();
  const addWorkspace = vi.fn();
  const setWs = vi.fn();
  const go = vi.fn();

  function Launcher({ onReady }: { onReady: (api: ShellApi) => void }) {
    const overlays = useOverlays();
    const api = {
      host,
      ui,
      overlays,
      t: (key: never, values?: never) => translate(i18n, key, values),
      platform: {
        kind: "web",
        pickFolder: vi.fn().mockResolvedValue("/Users/demo/new-app"),
      },
      actions: {
        newAgent,
        addWorkspace,
        createProject: vi.fn(),
        newTerminal: vi.fn(),
        newBrowser: vi.fn(),
      },
      setWs,
      go,
      openTab: vi.fn(),
      activeKey: () => null,
      dests: {},
    } as unknown as ShellApi;
    return (
      <button type="button" onClick={() => onReady(api)}>
        Trigger
      </button>
    );
  }

  return {
    fixture,
    host,
    ui,
    newAgent,
    addWorkspace,
    setWs,
    go,
    renderWith(action: (api: ShellApi) => void) {
      render(
        <I18nProvider i18n={i18n}>
          <HostProvider store={host}>
            <UiContext.Provider value={ui}>
              <OverlayProvider>
                <Launcher onReady={action} />
                <OverlayLayer />
              </OverlayProvider>
            </UiContext.Provider>
          </HostProvider>
        </I18nProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Trigger" }));
    },
    dispose() {
      host.stop();
      fixture.dispose();
    },
  };
}

afterEach(cleanup);

describe("Guided CreationDialogs", () => {
  it("guides CreateProjectDialog into a completion screen with a direct Add Workspace CTA", async () => {
    const h = await makeHarness();
    try {
      h.renderWith((api) => openCreateProjectDialog(api));

      const input = screen.getByLabelText("Name");
      fireEvent.change(input, { target: { value: "Design System" } });
      fireEvent.click(screen.getByRole("button", { name: "Create project" }));

      await waitFor(() => {
        expect(screen.getByText(/Created the empty project “Design System”/)).toBeTruthy();
      });

      fireEvent.click(screen.getByRole("button", { name: "Add Workspace" }));
      expect(h.addWorkspace).toHaveBeenCalledTimes(1);
    } finally {
      h.dispose();
    }
  });

  it("walks AddWorkspaceDialog through Step 1 (Folder) -> Step 2 (Project cards) -> Done (New Agent)", async () => {
    const h = await makeHarness();
    try {
      h.renderWith((api) => openAddWorkspaceDialog(api));

      expect(screen.getByText("Choose a folder")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Choose…" }));
      await waitFor(() => {
        expect((screen.getByLabelText("Folder path") as HTMLInputElement).value).toBe("/Users/demo/new-app");
      });
      // Live Workspace name preview appears once a folder path is chosen
      expect(screen.getByText("new-app")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      expect(screen.getByText("Assign a project and name")).toBeTruthy();
      expect(screen.getByRole("radiogroup", { name: "Project" })).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: "Add Workspace" }));
      await waitFor(() => {
        expect(screen.getByText("Workspace ready")).toBeTruthy();
      });

      fireEvent.click(screen.getByRole("button", { name: "New Agent" }));
      expect(h.newAgent).toHaveBeenCalledTimes(1);
    } finally {
      h.dispose();
    }
  });

  it("presents visual project radio-cards in MoveWorkspaceDialog and excludes personal projects", async () => {
    const h = await makeHarness();
    try {
      const state = h.host.getState();
      const ws = state.workspaces.find((w) => !w.archived && !w.role) ?? state.workspaces[0]!;
      const personalNames = state.projects.filter((p) => p.personal).map((p) => p.name);
      h.renderWith((api) => openMoveWorkspaceDialog(api, ws));

      expect(screen.getByText("Choose a destination project")).toBeTruthy();
      const radios = screen.getAllByRole("radio");
      expect(radios.length).toBeGreaterThan(0);
      expect(radios[0]?.getAttribute("aria-checked")).toBe("true");
      for (const pName of personalNames) {
        expect(screen.queryByRole("radio", { name: new RegExp(pName) })).toBeNull();
      }
    } finally {
      h.dispose();
    }
  });

  it("supports switching between local, scan, clone, and empty modes with dynamic copy and previews", async () => {
    const h = await makeHarness();
    try {
      const fsScan = vi.fn().mockResolvedValue({
        rootPath: "/Users/demo/umbrella",
        rootKind: "folder",
        rootBranch: null,
        rootGithub: null,
        rootAlreadyRegistered: false,
        truncated: false,
        scannedAt: 1000,
        entries: [
          {
            path: "/Users/demo/umbrella/api",
            relativePath: "api",
            name: "api",
            kind: "git-primary",
            branch: "main",
            github: { owner: "acme", repo: "api" },
            repoKey: "rk-api",
            alreadyRegistered: false,
            registeredWorkspaceId: null,
            registeredProjectId: null,
          },
          {
            path: "/Users/demo/umbrella/docs",
            relativePath: "docs",
            name: "docs",
            kind: "folder",
            branch: null,
            github: null,
            repoKey: null,
            alreadyRegistered: false,
            registeredWorkspaceId: null,
            registeredProjectId: null,
          },
        ],
      });
      h.fixture.fsScan = fsScan;
      h.fixture.githubRepos = vi.fn().mockResolvedValue({ available: false, reason: "gh_not_installed", repos: [] });

      h.renderWith((api) => openAddWorkspaceDialog(api));

      // Switch to Scan folder mode and run scan
      fireEvent.click(screen.getByRole("radio", { name: /Scan folder/i }));
      expect(screen.getByText("Scan a parent folder")).toBeTruthy();
      const scanInput = screen.getByLabelText("Parent folder");
      fireEvent.change(scanInput, { target: { value: "/Users/demo/umbrella" } });
      fireEvent.click(screen.getByRole("button", { name: "Scan" }));

      await waitFor(() => {
        expect(fsScan).toHaveBeenCalledWith("/Users/demo/umbrella", { maxDepth: 1 });
        expect(screen.getByText("api")).toBeTruthy();
        expect(screen.getByText("docs")).toBeTruthy();
        expect(screen.getByText("1 of 2 selected")).toBeTruthy();
      });

      // Toggle select all
      fireEvent.click(screen.getByRole("button", { name: "Select all" }));
      expect(screen.getByText("2 of 2 selected")).toBeTruthy();

      // Switch to Clone Git mode and verify dynamic heading + destination preview
      fireEvent.click(screen.getByRole("radio", { name: /Clone Git/i }));
      expect(screen.getByText("Clone a Git repository")).toBeTruthy();
      fireEvent.change(screen.getByLabelText("GitHub repo or Git URL"), { target: { value: "acme/web" } });
      fireEvent.change(screen.getByLabelText("Save inside folder"), { target: { value: "/Users/demo/dev" } });
      expect(screen.getByText("/Users/demo/dev/web")).toBeTruthy();

      // Advance to Step 2 and confirm mode-honest CTA
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      expect(screen.getByRole("button", { name: "Clone & add" })).toBeTruthy();

      // Go back via Change button and switch to New folder mode
      fireEvent.click(screen.getByRole("button", { name: "Change" }));
      fireEvent.click(screen.getByRole("radio", { name: /New folder/i }));
      expect(screen.getByText("Create a new folder")).toBeTruthy();
      fireEvent.change(screen.getByLabelText("Parent folder"), { target: { value: "/Users/demo/dev" } });
      fireEvent.change(screen.getByLabelText("Folder name"), { target: { value: "scratch" } });
      expect(screen.getByText("/Users/demo/dev/scratch")).toBeTruthy();
    } finally {
      h.dispose();
    }
  });

  it("stages multiple folders cleanly without leaving phantom duplicates in the single-path input", async () => {
    const h = await makeHarness();
    try {
      const pickFolders = vi.fn().mockResolvedValue(["/Users/demo/app-a", "/Users/demo/app-b"]);
      h.renderWith((api) => {
        api.platform.pickFolders = pickFolders;
        openAddWorkspaceDialog(api);
      });

      fireEvent.click(screen.getByRole("button", { name: "Pick multiple…" }));
      await waitFor(() => {
        expect(screen.getByText("app-a")).toBeTruthy();
        expect(screen.getByText("app-b")).toBeTruthy();
      });
      expect((screen.getByLabelText("Folder path") as HTMLInputElement).value).toBe("");

      // Remove first folder cleanly
      const removeBtns = screen.getAllByRole("button", { name: "Remove folder" });
      fireEvent.click(removeBtns[0]!);
      expect(screen.queryByText("app-a")).toBeNull();
      expect(screen.getByText("app-b")).toBeTruthy();
    } finally {
      h.dispose();
    }
  });
});
