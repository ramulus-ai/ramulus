// Component tests for Spec destination, guided .dlg.wiz wizards, inline review comments,
// empty-workspace recovery, and source-anchor split jump.
import { createHostStore } from "@ramulus/client";
import { createI18n, translate } from "@ramulus/i18n";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../fixtures/fixture-client.ts";
import { HostProvider } from "../host.tsx";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { FormTierContext, ShellContext } from "../shell/context.ts";
import { createUiStore, UiContext } from "../state/ui-store.ts";
import { OverlayLayer, OverlayProvider, useOverlays } from "../ui/overlays.tsx";
import { useKnowledgeUi } from "./knowledge/store.ts";
import { specDestination } from "./spec.tsx";

const i18n = createI18n("en");

const disposers: (() => void)[] = [];
afterEach(() => {
  cleanup();
  while (disposers.length) disposers.pop()?.();
  useKnowledgeUi.setState({
    specScopeFilter: "all",
    specSourceId: null,
    specChangeId: null,
    specRelPath: null,
    specViewMode: "read",
    specWorkingCopyId: null,
    specActiveThreadId: null,
  });
});

async function mountSpecDestination(
  initialRightTab: string | null,
  fixture = createFixtureClient({ script: false, latencyMs: 0 }),
  mobile = false,
) {
  const host = createHostStore(fixture);
  host.start();
  disposers.push(() => {
    host.stop();
    fixture.dispose();
  });
  await waitFor(() => expect((host.getState().knowledgeSources ?? []).length).toBeGreaterThan(0));
  const ui = createUiStore(null);
  const openTab = vi.fn();
  const setRtab = vi.fn();
  const setRight = vi.fn();
  const go = vi.fn();

  const SidebarTop = specDestination.SidebarTop!;
  const SidebarBody = specDestination.SidebarBody!;
  const StageRender = specDestination.tabs!.Render;
  const RightRender = specDestination.right!.Render;

  function Inner({ rightTab }: { rightTab: string | null }) {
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
      activeKey: () => "spec:home",
      dests: {},
    } as unknown as ShellApi;

    return (
      <ShellContext.Provider value={api}>
        <FormTierContext.Provider value={mobile ? "mobile" : "wide"}>
          <div className="test-grid">
            <aside data-testid="sidebar">
              <SidebarTop />
              <SidebarBody />
            </aside>
            <main data-testid="stage">
              <StageRender tabKey="spec:home" paneId="p1" />
            </main>
            <aside data-testid="right">
              {rightTab && <RightRender tab={rightTab} activeKey="spec:home" seat="dock" />}
            </aside>
          </div>
          <OverlayLayer />
        </FormTierContext.Provider>
      </ShellContext.Provider>
    );
  }

  const tree = (rightTab: string | null) => (
    <I18nProvider i18n={i18n}>
      <HostProvider store={host}>
        <UiContext.Provider value={ui}>
          <OverlayProvider>
            <Inner rightTab={rightTab} />
          </OverlayProvider>
        </UiContext.Provider>
      </HostProvider>
    </I18nProvider>
  );
  const utils = render(tree(initialRightTab));

  await waitFor(() => expect(utils.container.querySelector(".stage-empty[aria-busy]")).toBeNull(), { timeout: 15_000 });
  return {
    ...utils,
    host,
    openTab,
    setRtab,
    setRight,
    go,
    showInspector: (tab: string | null) => utils.rerender(tree(tab)),
  };
}

const waitForKnowledge = (assertion: () => void) => waitFor(assertion, { timeout: 15_000 });

describe("Spec Workbench UI destination", () => {
  it("preserves unsaved edits across keyboard file switches without reusing the previous document", async () => {
    const { container } = await mountSpecDestination(null);
    const stage = within(screen.getByTestId("stage"));
    await waitForKnowledge(() =>
      expect(stage.getByText("Plain Markdown works immediately with zero ceremony.")).toBeTruthy(),
    );
    fireEvent.click(stage.getByRole("button", { name: "Edit" }));
    const proposal = stage.getByRole("tab", { name: /proposal\.md/ });
    const editor = () => stage.getByRole("textbox") as HTMLTextAreaElement;
    const original = editor().value;
    fireEvent.change(editor(), { target: { value: "draft A" } });
    fireEvent.keyDown(proposal, { key: "ArrowRight" });
    expect(editor().value).not.toBe("draft A");
    await waitForKnowledge(() => expect(editor().readOnly).toBe(false));
    const design = stage.getByRole("tab", { name: /design\.md/ });
    expect(design.getAttribute("aria-selected")).toBe("true");
    expect(proposal.querySelector(".unsaved")).toBeTruthy();
    fireEvent.change(editor(), { target: { value: "draft B" } });
    fireEvent.keyDown(design, { key: "Home" });
    expect(editor().value).toBe("draft A");
    expect(container.querySelectorAll(".kn-file-chip .unsaved")).toHaveLength(2);
    fireEvent.change(editor(), { target: { value: original } });
    expect(stage.queryByRole("button", { name: "Save" })).toBeNull();
    fireEvent.click(design);
    expect(editor().value).toBe("draft B");
  });

  it("opens the phone directory, filters, clears and dismisses it after picking a change", async () => {
    await mountSpecDestination(null, undefined, true);
    const trigger = await screen.findByRole("button", { name: /Sections.*Unified Spec/ });
    fireEvent.click(trigger);
    const directory = within(await screen.findByRole("dialog", { name: "Sections" }));
    const filter = directory.getByRole("textbox");
    fireEvent.change(filter, { target: { value: "missing-document" } });
    expect(directory.getByText(/Nothing matches/)).toBeTruthy();
    fireEvent.click(within(directory.getByRole("status")).getByRole("button"));
    expect((filter as HTMLInputElement).value).toBe("");
    fireEvent.click(directory.getByText("Offline Knowledge Cache"));
    await waitForKnowledge(() => expect(screen.queryByRole("dialog", { name: "Sections" })).toBeNull());
    expect(screen.getByRole("button", { name: /Sections.*Offline Knowledge Cache/ })).toBeTruthy();
  });

  it("offers retry for a failed change preview instead of reporting no changes", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const preview = vi
      .spyOn(fixture.knowledge!, "specArchivePreview")
      .mockRejectedValueOnce(new Error("Preview unavailable"));
    await mountSpecDestination(null, fixture);
    const stage = within(screen.getByTestId("stage"));
    await waitForKnowledge(() =>
      expect(stage.getByText("Plain Markdown works immediately with zero ceremony.")).toBeTruthy(),
    );
    fireEvent.click(stage.getByRole("button", { name: "Diff" }));
    const alert = await stage.findByRole("alert");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitForKnowledge(() => expect(preview).toHaveBeenCalledTimes(2));
    await waitForKnowledge(() => expect(stage.queryByRole("alert")).toBeNull());
  });

  it("loads Spec validation only in the Files inspector and reuses it across file switches and reopening", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const doc = vi.spyOn(fixture.knowledge!, "specDoc");
    const validate = vi.spyOn(fixture.knowledge!, "specValidate");
    const { showInspector } = await mountSpecDestination(null, fixture);
    await waitForKnowledge(() =>
      expect(screen.getByText("Plain Markdown works immediately with zero ceremony.")).toBeTruthy(),
    );
    expect(doc).toHaveBeenCalledTimes(1);
    expect(validate).toHaveBeenCalledTimes(0);
    showInspector("comments");
    expect(doc).toHaveBeenCalledTimes(1);
    expect(validate).toHaveBeenCalledTimes(0);
    fireEvent.click(screen.getByRole("tab", { name: /design\.md/i }));
    await waitForKnowledge(() =>
      expect(screen.getByText(/Please also mention that approval and archive stay human-only/i)).toBeTruthy(),
    );
    expect(doc).toHaveBeenCalledTimes(2);
    expect(validate).toHaveBeenCalledTimes(0);
    showInspector("files");
    await waitForKnowledge(() => expect(screen.getByText("open_comments")).toBeTruthy());
    expect(validate).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("tab", { name: /proposal\.md/i }));
    await waitForKnowledge(() =>
      expect(screen.getByText("Plain Markdown works immediately with zero ceremony.")).toBeTruthy(),
    );
    showInspector(null);
    showInspector("files");
    expect(doc).toHaveBeenCalledTimes(2);
    expect(validate).toHaveBeenCalledTimes(1);
  });

  it("renders Spec Global & Project sources, switches files, toggles tasks, opens .dlg.wiz wizards with zero naked <select>, and jumps code anchors", async () => {
    const { container, openTab } = await mountSpecDestination("comments");

    // Structured fixture change loads automatically with file strip
    await waitFor(() => expect(screen.getByRole("heading", { level: 1 }).textContent).toContain("Unified Spec"));
    expect(screen.getByRole("tab", { name: /proposal\.md/i })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /design\.md/i })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /tasks\.md/i })).toBeTruthy();

    // Switch to tasks.md and toggle an unchecked task
    fireEvent.click(screen.getByRole("tab", { name: /tasks\.md/i }));
    await waitFor(() => expect(screen.getByLabelText(/2\.1 Build responsive Workbench/i)).toBeTruthy());
    const checkbox = screen.getByLabelText(/2\.1 Build responsive Workbench/i) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(container.querySelectorAll(".kn-prose input[type=checkbox]")).toHaveLength(0);
    fireEvent.click(screen.getByText("2.1 Build responsive Workbench Spec surfaces"));
    await waitFor(() =>
      expect((screen.getByLabelText(/2\.1 Build responsive Workbench/i) as HTMLInputElement).checked).toBe(true),
    );

    // Switch to design.md and inspect inline review comments + click source anchor
    fireEvent.click(screen.getByRole("tab", { name: /design\.md/i }));
    await waitFor(() =>
      expect(screen.getByText(/Please also mention that approval and archive stay human-only/i)).toBeTruthy(),
    );
    const anchorLink = container.querySelector<HTMLElement>(
      "[data-kn-anchor-path='packages/client/src/projections.ts']",
    );
    expect(anchorLink).toBeTruthy();
    fireEvent.click(anchorLink!);
    expect(openTab).toHaveBeenCalled();

    // Open Add Spec Source wizard -> verify WizardOptionCard and zero naked <select>
    fireEvent.click(screen.getByLabelText("Add Spec source…"));
    await waitFor(() => expect(screen.getByText("Where should this Spec live?")).toBeTruthy());
    expect(document.querySelectorAll(".dlg select").length).toBe(0);
    expect(document.querySelectorAll('.dlg [role="radio"]').length).toBe(3);

    // Cancel and open Approve & Implement Dispatch Wizard -> verify zero naked <select>
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    // Edit mode renders cleanly without a redundant second .kn-editor-bar and surfaces Save in .kn-header when dirty
    const stage = screen.getByTestId("stage");
    fireEvent.click(within(stage).getByRole("button", { name: "Edit" }));
    const editor = await waitFor(() => {
      const ta = container.querySelector<HTMLTextAreaElement>(".kn-editor-ta");
      expect(ta).toBeTruthy();
      return ta!;
    });
    expect(container.querySelector(".kn-editor-bar")).toBeNull();
    expect(within(stage).queryByRole("button", { name: "Save" })).toBeNull();
    fireEvent.change(editor, { target: { value: `${editor.value}\n` } });
    expect(await within(stage).findByRole("button", { name: "Save" })).toBeTruthy();
    fireEvent.click(within(stage).getByRole("button", { name: "Read" }));

    fireEvent.click(screen.getByRole("button", { name: /Approve & Implement/i }));
    await waitFor(() => expect(screen.getByText("How should Agents implement this Spec?")).toBeTruthy());
    expect(document.querySelectorAll(".dlg select").length).toBe(0);
    expect(document.querySelectorAll('.dlg [role="radio"]').length).toBe(4);

    // Continue to Options step -> verify full Agent & Model picker works
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Agent" })).toBeTruthy());
    const agentTrigger = screen.getByRole("button", { name: "Agent" });
    fireEvent.click(agentTrigger);
    await waitFor(() => expect(document.querySelector(".agent-picker")).toBeTruthy());
    expect(document.querySelectorAll(".agent-picker .ap-row").length).toBeGreaterThanOrEqual(5);
  });

  it("shows actionable empty-workspace recovery with Add Workspace and Home space fallback instead of silently disabling Next", async () => {
    const fixture = createFixtureClient({ script: false, latencyMs: 0 });
    const origSnapshot = fixture.snapshot.bind(fixture);
    fixture.snapshot = async () => {
      const snap = await origSnapshot();
      // Keep only the system Home workspace (zero project workspaces)
      return {
        ...snap,
        workspaces: snap.workspaces.filter((w) => w.role === "home"),
        knowledgeSources: [],
        specChanges: [],
      };
    };
    const host = createHostStore(fixture);
    host.start();
    disposers.push(() => {
      host.stop();
      fixture.dispose();
    });
    await waitFor(() => expect(host.getState().workspaces.length).toBe(1));

    const ui = createUiStore(null);
    const addWorkspace = vi.fn();
    const StageRender = specDestination.tabs!.Render;

    function EmptyWorkspaceHarness() {
      const overlays = useOverlays();
      const api = {
        host,
        ui,
        overlays,
        t: (key: never, values?: never) => translate(i18n, key, values),
        platform: { kind: "web" },
        actions: {
          newAgent: vi.fn(),
          addWorkspace,
          createProject: vi.fn(),
          newTerminal: vi.fn(),
          newBrowser: vi.fn(),
        },
        go: vi.fn(),
        openTab: vi.fn(),
        setRtab: vi.fn(),
        setRight: vi.fn(),
        activeKey: () => "spec:home",
        dests: {},
      } as unknown as ShellApi;

      return (
        <ShellContext.Provider value={api}>
          <StageRender tabKey="spec:home" paneId="p1" />
          <OverlayLayer />
        </ShellContext.Provider>
      );
    }

    render(
      <I18nProvider i18n={i18n}>
        <HostProvider store={host}>
          <UiContext.Provider value={ui}>
            <OverlayProvider>
              <EmptyWorkspaceHarness />
            </OverlayProvider>
          </UiContext.Provider>
        </HostProvider>
      </I18nProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: /Add Spec source/i }));
    await waitFor(() => expect(screen.getByText("Where should this Spec live?")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
    await waitFor(() => expect(screen.getByText("No project workspace added yet")).toBeTruthy());

    // Submit is disabled until a workspace is added or Home space is chosen
    const dialog = screen.getByRole("dialog", { name: "Add Spec Source" });
    const submitBtn = within(dialog).getByRole("button", { name: "Add Spec Source" }) as HTMLButtonElement;
    expect(submitBtn.disabled).toBe(true);

    // Clicking Add Workspace invokes the shell Add Workspace action directly
    fireEvent.click(within(dialog).getByRole("button", { name: /Add Workspace/i }));
    expect(addWorkspace).toHaveBeenCalledTimes(1);

    // Choosing personal Home space fallback unblocks Create immediately
    fireEvent.click(within(dialog).getByRole("button", { name: /Use personal space/i }));
    await waitFor(() =>
      expect((within(dialog).getByRole("button", { name: "Add Spec Source" }) as HTMLButtonElement).disabled).toBe(
        false,
      ),
    );
  });
});
