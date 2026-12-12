// @vitest-environment happy-dom
import { createHostStore } from "@ramulus/client";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { livePetDestination, petDestination } from "../destinations/pet.tsx";
import { createFixtureClient } from "../fixtures/index.ts";
import { webPlatform } from "../platform.ts";
import { Workbench } from "../Workbench.tsx";
import { PET_COMING_SOON } from "./PetComingSoon.tsx";

afterEach(() => cleanup());

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
  window.dispatchEvent(new Event("resize"));
}

describe("Pet frontend Coming Soon gate", () => {
  it("gates petDestination as a single Coming Soon surface while preserving livePetDestination", () => {
    expect(PET_COMING_SOON).toBe(true);
    expect(petDestination.Single).toBeDefined();
    expect(petDestination.tabs).toBeUndefined();
    expect(petDestination.SidebarBody).toBeUndefined();
    expect(petDestination.right).toBeUndefined();
    expect(livePetDestination.tabs).toBeDefined();
    expect(livePetDestination.SidebarBody).toBeDefined();
    expect(livePetDestination.right).toBeDefined();
  });

  it("shows the Coming Soon gate on desktop, tags Pet in the destination menu, and returns cleanly to Workbench", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });

    try {
      setViewport(1440, 900);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      // Destination menu marks Pet with a Coming Soon badge.
      const switcher = document.querySelector<HTMLButtonElement>('[data-act="dest-switcher"]');
      expect(switcher).toBeTruthy();
      fireEvent.click(switcher as HTMLButtonElement);
      const menu = await screen.findByRole("menu");
      const petItem = within(menu).getByRole("menuitem", { name: /Pet/ });
      expect(petItem.textContent).toContain("即将推出");

      // Navigating to Pet lands on the Coming Soon stage instead of the live Pet workspace.
      fireEvent.click(petItem);
      const gate = await waitFor(() => {
        const el = document.querySelector<HTMLElement>('[data-pet-coming-soon="true"]');
        expect(el).toBeTruthy();
        return el as HTMLElement;
      });
      expect(gate.textContent).toContain("Pet 即将推出");
      expect(document.querySelector(".pet-talk-stage")).toBeNull();
      expect(document.querySelector('[data-act="toggle-right"]')).toBeNull();

      // Primary action returns directly to Workbench.
      const backBtn = within(gate).getByRole("button", { name: "返回工作台" });
      fireEvent.click(backBtn);
      await waitFor(() =>
        expect(document.querySelector('[data-stage-active="true"] [data-pet-coming-soon="true"]')).toBeNull(),
      );
      expect(document.querySelector('[data-act="dest-switcher"]')?.textContent).toContain("Ramulus");
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });

  it("shows the Coming Soon gate on phone without multi-pet switcher or inspector triggers", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });

    try {
      setViewport(390, 844);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      fireEvent.click(screen.getByRole("button", { name: "Pet" }));
      const gate = await waitFor(() => {
        const el = document.querySelector<HTMLElement>('[data-pet-coming-soon="true"]');
        expect(el).toBeTruthy();
        return el as HTMLElement;
      });
      expect(gate.textContent).toContain("Pet 即将推出");
      expect(document.querySelector(".mob-top [data-act='toggle-right']")).toBeNull();
      expect(document.querySelector(".pet-talk-stage")).toBeNull();

      // Primary button returns to Workbench Hub on phone.
      fireEvent.click(within(gate).getByRole("button", { name: "返回工作台" }));
      await waitFor(() => {
        expect(document.querySelector<HTMLElement>(".app")?.dataset.mobileTab).toBe("workbench");
      });
    } finally {
      setViewport(prevW, prevH);
      store.stop();
      client.dispose();
    }
  });
});
