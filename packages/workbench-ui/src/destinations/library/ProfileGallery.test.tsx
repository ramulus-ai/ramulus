import { createHostStore } from "@ramulus/client";
import type { NativeInventorySnapshot } from "@ramulus/core";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFixtureClient } from "../../fixtures/index.ts";
import { webPlatform } from "../../platform.ts";
import { chooseDestinationMenuItem } from "../../shell/navigation.test-support.ts";
import { Workbench } from "../../Workbench.tsx";

afterEach(() => {
  cleanup();
});

describe("Library counts, InYourAgents bulk action, and redesigned Profiles gallery", () => {
  it("keeps the phone's Library shortcuts and the full section menu in sync", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    const inventory = vi.spyOn(client, "libraryNativeInventory");
    const viewport = (width: number, height: number) => {
      Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true });
      Object.defineProperty(window, "innerHeight", { value: height, configurable: true, writable: true });
      window.dispatchEvent(new Event("resize"));
    };
    const { innerWidth, innerHeight } = window;
    try {
      viewport(390, 844);
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));
      fireEvent.click(screen.getByRole("button", { name: "更多" }));
      fireEvent.click(screen.getByRole("button", { name: /Library/ }));
      const toolbar = within(await screen.findByRole("navigation", { name: "资源库分类" }, { timeout: 10000 }));
      expect(toolbar.getByRole("button", { current: "page" }).textContent).toBe("技能");
      fireEvent.click(toolbar.getByRole("button", { name: "Hooks" }));
      expect(toolbar.getByRole("button", { current: "page" }).textContent).toBe("Hooks");
      expect(await screen.findByRole("heading", { name: "生命周期 Hooks" })).toBeTruthy();
      fireEvent.click(toolbar.getByRole("button", { name: "资源库分类" }));
      fireEvent.click(await screen.findByText("角色 Profiles"));
      expect(toolbar.getByRole("button", { current: "page" }).textContent).toBe("角色");
      expect(await screen.findByRole("heading", { name: "角色 Profiles" })).toBeTruthy();
      await waitFor(() => expect(inventory).toHaveBeenCalledTimes(1));
    } finally {
      cleanup();
      viewport(innerWidth, innerHeight);
      store.stop();
      client.dispose();
    }
  }, 15000);

  it("shows accurate non-zero Library sidebar counts for built-in Suites/Profiles/Skills and mixed In-your-agents bulk count", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });

    const mixedInventory: NativeInventorySnapshot = {
      scannedAt: Date.now(),
      items: [
        {
          executor: "shared-agents",
          kind: "skill",
          name: "cua-driver",
          path: "/home/.agents/skills/cua-driver",
          summary: "Drive GUI natively",
          managedByRamulus: false,
          libraryEntryId: null,
          homeOriginEligible: true,
        },
        {
          executor: "claude",
          kind: "skill",
          name: "agent-protocol-review",
          path: "/home/.claude/skills/agent-protocol-review",
          summary: "Review protocol boundaries",
          managedByRamulus: false,
          libraryEntryId: null,
        },
        {
          executor: "codex",
          kind: "skill",
          name: "computer-use",
          path: "/home/.codex/skills/computer-use",
          summary: "Control windows",
          managedByRamulus: false,
          libraryEntryId: null,
        },
      ],
      plugins: [],
    };

    const handOverSpy = vi.fn(async () => ({
      handedOver: [{ entryId: "lib-ho-1", name: "cua-driver", homeOrigin: "/home/.agents/skills/cua-driver" }],
      status: await client.libraryNativeStatus!(),
    }));
    const importSpy = vi.fn(async () => ({ entryId: "lib-imp-1" }));

    const inventory = vi.fn(async () => mixedInventory);
    client.libraryNativeInventory = inventory;
    client.libraryNativeHandOver = handOverSpy;
    client.libraryNativeImport = importSpy;

    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      chooseDestinationMenuItem(/^Library|^资料库/);

      const sidebar = await waitFor(
        () => {
          const el = document.getElementById("destination-sidebar");
          if (!el) throw new Error("expected #destination-sidebar");
          within(el).getByText("角色 Profiles");
          return el;
        },
        { timeout: 15_000 },
      );

      // Wait for Library Skills page & InYourAgentsSection to hydrate
      const foundSection = await waitFor(
        () => {
          const el = document.querySelector<HTMLElement>(".lib-found-section");
          if (!el) throw new Error("expected .lib-found-section");
          return el;
        },
        { timeout: 10_000 },
      );

      // Sidebar counts must reflect built-ins & discovered native items (not 0!)
      const suitesRow = within(sidebar).getByText("协作套件 Suites").closest<HTMLElement>(".row")!;
      const profilesRow = within(sidebar).getByText("角色 Profiles").closest<HTMLElement>(".row")!;
      const skillsRow = within(sidebar).getByText("技能 Skills").closest<HTMLElement>(".row")!;
      await waitFor(() => {
        expect(Number(suitesRow.querySelector(".ws-count")?.textContent)).toBeGreaterThan(0);
        expect(Number(profilesRow.querySelector(".ws-count")?.textContent)).toBeGreaterThan(0);
        expect(Number(skillsRow.querySelector(".ws-count")?.textContent)).toBeGreaterThanOrEqual(3);
      });

      // InYourAgents section badge shows 3 and bulk action button ALSO shows 3 (NOT 1!)
      expect(foundSection.querySelector(".orch-pill.num")?.textContent).toBe("3");
      expect(within(foundSection).getByRole("button", { name: /\(3\)/ })).toBeTruthy();
      expect(inventory).toHaveBeenCalledTimes(1);
      fireEvent.click(foundSection.querySelector(".lib-subhead .ibtn")!);
      await waitFor(() => expect(inventory).toHaveBeenCalledTimes(2));
      const search = document.querySelector<HTMLInputElement>(".lib-search-input")!;
      const disclosure = foundSection.querySelector(".lib-group-toggle")!;
      fireEvent.click(disclosure);
      expect(disclosure.getAttribute("aria-expanded")).toBe("false");
      fireEvent.change(search, { target: { value: "PROTOCOL" } });
      expect(disclosure.getAttribute("aria-expanded")).toBe("true");
      expect(within(foundSection).getByText("agent-protocol-review")).toBeTruthy();
      expect(within(foundSection).queryByText("cua-driver")).toBeNull();
      expect(foundSection.querySelector(".lib-subhead .lib-soft-btn")).toBeNull();
      expect(document.querySelector('.library-page [data-scene="search"]')).toBeNull();
      fireEvent.keyDown(search, { key: "Escape" });
      expect(search.value).toBe("");
      expect(disclosure.getAttribute("aria-expanded")).toBe("false");
      fireEvent.click(disclosure);
      fireEvent.change(search, { target: { value: "no-such-asset-7634" } });
      expect(document.querySelector(".lib-found-section")).toBeNull();
      expect(document.querySelector('.library-page [data-scene="search"]')).toBeTruthy();
      const clear = document.querySelector<HTMLButtonElement>(".lib-search-clear")!;
      clear.focus();
      fireEvent.click(clear);
      expect(document.activeElement).toBe(search);
      expect(document.querySelectorAll(".lib-found-rows > li")).toHaveLength(3);
      fireEvent.click(
        within(document.querySelector<HTMLElement>(".lib-found-section")!).getByRole("button", { name: /\(3\)/ }),
      );

      await waitFor(() => {
        expect(handOverSpy).toHaveBeenCalledTimes(1);
        expect(importSpy).toHaveBeenCalledTimes(2);
      });
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("renders Profiles as a clean card gallery with single-row archetype filters and slide-over ProfileDetailSheet", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      chooseDestinationMenuItem(/^Library|^资料库/);
      const sidebar = await waitFor(
        () => {
          const el = document.getElementById("destination-sidebar");
          if (!el) throw new Error("expected #destination-sidebar");
          within(el).getByText("角色 Profiles");
          return el;
        },
        { timeout: 15_000 },
      );
      fireEvent.click(within(sidebar).getByText("角色 Profiles"));

      // Gallery cards render (built-in catalog + custom) with zero heavy solid-primary CTA walls inside cards
      await waitFor(() => expect(document.querySelectorAll(".prof-card").length).toBeGreaterThan(3), {
        timeout: 10_000,
      });
      const cards = document.querySelectorAll<HTMLElement>(".prof-card");
      expect(document.querySelectorAll(".prof-card .btn.primary")).toHaveLength(0);
      expect(document.querySelectorAll(".prof-card .lib-soft-btn").length).toBe(cards.length);

      // Single-row archetype filter bar keeps Custom-only toggle outside role="tablist"
      const tablist = document.querySelector<HTMLElement>('.prof-filter-bar [role="tablist"]');
      expect(tablist).not.toBeNull();
      for (const child of [...tablist!.children]) {
        expect(child.getAttribute("role")).toBe("tab");
      }
      const filterTabs = document.querySelectorAll<HTMLButtonElement>(".prof-filter-pill");
      expect(filterTabs.length).toBeGreaterThan(1);
      const criticTab = document.querySelector<HTMLButtonElement>('.prof-filter-pill[data-archetype="critic"]');
      expect(criticTab).not.toBeNull();
      fireEvent.click(criticTab!);
      const filteredCards = document.querySelectorAll<HTMLElement>(".prof-card");
      expect(filteredCards.length).toBeGreaterThan(0);
      expect(filteredCards.length).toBeLessThan(cards.length);

      // Clicking a Profile card opens the Tier-4 ProfileDetailSheet with primary CTA
      const firstCardBody = filteredCards[0]!.querySelector<HTMLButtonElement>(".prof-card-body")!;
      fireEvent.click(firstCardBody);

      const sheet = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(".suite-detail-sheet");
        expect(el).not.toBeNull();
        return el!;
      });
      expect(sheet.querySelector(".btn.primary")).not.toBeNull();

      // Escape closes the sheet cleanly
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => expect(document.querySelector(".suite-detail-sheet")).toBeNull());
    } finally {
      store.stop();
      client.dispose();
    }
  });

  it("upgrades SuiteGallery craft, ARIA tablist/routing strip hygiene, and CapabilityRoutingPage live preview", async () => {
    const client = createFixtureClient({ script: false, latencyMs: 0 });
    const store = createHostStore(client, { reconnectDelayMs: 50 });
    try {
      render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
      await waitFor(() => expect(store.getState().connection).toBe("live"));

      chooseDestinationMenuItem(/^Library|^资料库/);
      const sidebar = await waitFor(
        () => {
          const el = document.getElementById("destination-sidebar");
          if (!el) throw new Error("expected #destination-sidebar");
          within(el).getByText("协作套件 Suites");
          return el;
        },
        { timeout: 15_000 },
      );
      fireEvent.click(within(sidebar).getByText("协作套件 Suites"));

      await waitFor(() => expect(document.querySelectorAll(".suite-card").length).toBeGreaterThan(0), {
        timeout: 10_000,
      });

      // Suite cards use soft secondary CTA + clickable card body, zero heavy solid-primary walls
      const suiteCards = document.querySelectorAll<HTMLElement>(".suite-card");
      expect(document.querySelectorAll(".suite-card .btn.primary")).toHaveLength(0);
      expect(document.querySelectorAll(".suite-card .lib-soft-btn").length).toBe(suiteCards.length);
      expect(document.querySelectorAll(".suite-card .suite-card-body").length).toBe(suiteCards.length);

      // CapabilityRoutingStrip dots container must NOT hide focusable buttons with aria-hidden="true"
      const dots = document.querySelector<HTMLElement>(".routing-strip-dots");
      expect(dots).not.toBeNull();
      expect(dots!.getAttribute("aria-hidden")).toBeNull();

      // Suite filter tablist contains only role="tab" buttons
      const suiteTablist = document.querySelector<HTMLElement>('.suite-gallery-wrap [role="tablist"]');
      expect(suiteTablist).not.toBeNull();
      for (const child of [...suiteTablist!.children]) {
        expect(child.getAttribute("role")).toBe("tab");
      }

      // Clicking clickable suite card body opens SuiteDetailSheet with localized aria-label
      const firstBody = suiteCards[0]!.querySelector<HTMLButtonElement>(".suite-card-body")!;
      fireEvent.click(firstBody);
      const sheet = await waitFor(() => {
        const el = document.querySelector<HTMLElement>(".suite-detail-sheet");
        expect(el).not.toBeNull();
        return el!;
      });
      expect(sheet.getAttribute("aria-label")).toBeTruthy();
      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => expect(document.querySelector(".suite-detail-sheet")).toBeNull());

      // Open Capability Routing tab and verify coordinator usage + Live Suite preview card
      const adjustBtn = document.querySelector<HTMLButtonElement>(".routing-strip .btn.xs")!;
      fireEvent.click(adjustBtn);
      await waitFor(() => {
        const plannerCard = document.querySelector<HTMLElement>('.routing-slot-card[data-archetype="planner"]');
        expect(plannerCard).not.toBeNull();
        expect(plannerCard!.textContent).toContain("coordinator");
        expect(document.querySelector(".routing-preview-card")).not.toBeNull();
      });
    } finally {
      store.stop();
      client.dispose();
    }
  });
});
