import { createHostStore } from "@ramulus/client";
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { webPlatform } from "../../platform.ts";
import { chooseDestinationMenuItem } from "../../shell/navigation.test-support.ts";
import { Workbench } from "../../Workbench.tsx";

afterEach(() => {
  cleanup();
});

async function openLibrarySidebar() {
  chooseDestinationMenuItem(/^Library|^资料库/);
  return waitFor(
    () => {
      const el = document.getElementById("destination-sidebar");
      if (!el) throw new Error("expected #destination-sidebar");
      within(el).getByText(/Hooks|钩子/);
      return el;
    },
    { timeout: 15_000 },
  );
}

describe("Library one-click Bring in across Hooks, Inventory modal, Plugins, By-Agent, and Project Sync", () => {
  it("supports bulk Bring all in on Hooks via libraryNativeImportBatch and shows top-chrome Bring in pill opening Inventory bulk Bring all in", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const batchSpy = vi.spyOn(client, "libraryNativeImportBatch");
    const handOverSpy = vi.spyOn(client, "libraryNativeHandOver");
    const pluginInstallSpy = vi.spyOn(client, "libraryPluginsInstall");

    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      const sidebar = await openLibrarySidebar();

      // 1. Top-chrome "Bring in · N" pill is visible on Skills page
      const bringInPill = await waitFor(
        () => {
          const btn = document.querySelector<HTMLButtonElement>(".lib-bring-in-pill");
          if (!btn) throw new Error("expected .lib-bring-in-pill");
          return btn;
        },
        { timeout: 10_000 },
      );

      // 2. Navigate to Hooks section -> bulk Bring all in (2) button is enabled for Hooks
      fireEvent.click(within(sidebar).getByText(/Hooks|钩子/));
      const hooksBringAll = await waitFor(
        () => {
          const found = document.querySelectorAll<HTMLElement>(".lib-found-section");
          for (const sec of found) {
            if (sec.closest("[aria-hidden='true']")) continue;
            const btn = within(sec).queryByRole("button", { name: /\(2\)/ });
            if (btn) return btn;
          }
          throw new Error("expected Hooks bulk bring-in button (2)");
        },
        { timeout: 10_000 },
      );

      fireEvent.click(hooksBringAll);
      await waitFor(() => expect(batchSpy).toHaveBeenCalledTimes(1));
      expect(batchSpy.mock.calls[0]?.[0]?.every((i) => i.kind === "hook")).toBe(true);

      // 3. Click top-chrome Bring in pill -> opens NativeSyncModal on Inventory tab with Plugins filter & Bring all in button
      fireEvent.click(bringInPill);
      const dialog = await waitFor(
        () => {
          const el = document.querySelector<HTMLElement>(".dlg");
          if (!el) throw new Error("expected NativeSyncModal dialog");
          return el;
        },
        { timeout: 10_000 },
      );

      // Plugins filter pill appears inside Inventory
      await waitFor(() => {
        expect(within(dialog).getByRole("tab", { name: /Plugins|插件/ })).toBeTruthy();
      });

      // Click Inventory "Bring all in" primary CTA -> brings in skills (handOver), MCP/instr/profile (batch), and native plugins!
      const invBringAll = await waitFor(() => {
        const btn = dialog.querySelector<HTMLButtonElement>(".lib-tab-panel .lib-subhead .btn.primary");
        if (!btn) throw new Error("expected Inventory Bring all in primary button");
        return btn;
      });
      fireEvent.click(invBringAll);

      await waitFor(
        () => {
          expect(handOverSpy).toHaveBeenCalledTimes(1);
          expect(batchSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
          expect(pluginInstallSpy).toHaveBeenCalledTimes(2);
        },
        { timeout: 8_000 },
      );
    } finally {
      store.stop();
      client.dispose();
    }
  }, 15_000);

  it("supports 1-click Bring in on Native Plugins and Project's own assets", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const pluginInstallSpy = vi.spyOn(client, "libraryPluginsInstall");
    const projectImportSpy = vi.spyOn(client, "libraryProjectImportOwn");

    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      const sidebar = await openLibrarySidebar();

      // 1. Plugins page: shows native plugins with bulk Bring all in (2)
      fireEvent.click(within(sidebar).getByText(/Plugins|插件/));
      const pluginsBringAll = await waitFor(
        () => {
          const btns = [...document.querySelectorAll<HTMLButtonElement>(".lib-found-section .lib-soft-btn")];
          const match = btns.find((b) => /\(2\)/.test(b.textContent ?? "") && !b.closest("[aria-hidden='true']"));
          if (!match) throw new Error("expected Plugins Bring all in (2)");
          return match;
        },
        { timeout: 10_000 },
      );
      fireEvent.click(pluginsBringAll);
      await waitFor(() => expect(pluginInstallSpy).toHaveBeenCalledTimes(2));

      // 2. Instructions -> Files tab -> Project's own disclosure -> Bring all in
      fireEvent.click(within(sidebar).getByText(/Instructions|指令/));
      const filesTab = await waitFor(() => {
        const tabs = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
        const match = tabs.find((b) => /Files|文件/.test(b.textContent ?? "") && !b.closest("[aria-hidden='true']"));
        if (!match) throw new Error("expected Files sub-tab");
        return match;
      });
      fireEvent.click(filesTab);

      const ownSummary = await waitFor(
        () => {
          const triggers = [...document.querySelectorAll<HTMLElement>(".lib-project-card summary")];
          const match = triggers.find(
            (b) => /Project's own|项目自有资产/.test(b.textContent ?? "") && !b.closest("[aria-hidden='true']"),
          );
          if (!match) throw new Error("expected Project's own disclosure");
          return match;
        },
        { timeout: 10_000 },
      );
      fireEvent.click(ownSummary);

      const projBringAll = await waitFor(() => {
        const btns = [...document.querySelectorAll<HTMLButtonElement>(".lib-project-own-bar .lib-soft-btn")];
        const match = btns.find((b) => /\(3\)/.test(b.textContent ?? "") && !b.closest("[aria-hidden='true']"));
        if (!match) throw new Error("expected Project own Bring all in (3)");
        return match;
      });
      fireEvent.click(projBringAll);

      await waitFor(() => expect(projectImportSpy).toHaveBeenCalledTimes(1));
      expect(projectImportSpy.mock.calls[0]?.[1]?.scope).toBe("workspace");
      expect(projectImportSpy.mock.calls[0]?.[1]?.items.length).toBe(3);
    } finally {
      store.stop();
      client.dispose();
    }
  }, 15_000);
});
