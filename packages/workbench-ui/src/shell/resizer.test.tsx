import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHostStore } from "@ramulus/client";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { createFixtureClient } from "../fixtures/index.ts";
import { webPlatform } from "../platform.ts";
import { Workbench } from "../Workbench.tsx";
import { computeSeats, getSidebarResizeBounds, RB_FLOOR, resolveSidebarResize, SB_FLOOR } from "./context.ts";

afterEach(() => {
  cleanup();
});

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
  window.dispatchEvent(new Event("resize"));
}

async function mountWorkbench(width = 1440, height = 900) {
  setViewport(width, height);
  const client = createFixtureClient({ script: false, latencyMs: 0 });
  const store = createHostStore(client, { reconnectDelayMs: 50 });
  render(<Workbench store={store} platform={webPlatform()} storageKey={null} synthetic />);
  await waitFor(() => expect(store.getState().connection).toBe("live"));
  const app = document.querySelector<HTMLElement>(".app");
  if (!app) throw new Error("Expected .app shell root");
  return {
    app,
    dispose: () => {
      store.stop();
      client.dispose();
    },
  };
}

describe("sidebar resizer placement, hit zone, and delta drag", () => {
  it("mounts docked sidebar resizers directly under .app outside overflow:hidden sidebars and unmounts them when unavailable", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const wb = await mountWorkbench(1440, 900);
    try {
      const { app } = wb;
      const leftResizer = app.querySelector<HTMLElement>('.resizer[data-side="left"]');
      expect(leftResizer).toBeTruthy();
      expect(leftResizer?.parentElement).toBe(app);
      expect(app.querySelector(".sb .resizer")).toBeNull();
      // Right sidebar starts closed on fresh desktop -> no right resizer yet.
      expect(app.querySelector('.resizer[data-side="right"]')).toBeNull();

      // Open right sidebar -> right resizer mounts directly under .app (not inside .rb).
      const toggleRight = app.querySelector<HTMLButtonElement>('.topbar [data-act="toggle-right"]');
      expect(toggleRight).toBeTruthy();
      fireEvent.click(toggleRight!);
      const rightResizer = app.querySelector<HTMLElement>('.resizer[data-side="right"]');
      expect(rightResizer).toBeTruthy();
      expect(rightResizer?.parentElement).toBe(app);
      expect(app.querySelector(".rb .resizer")).toBeNull();

      // Medium-sheet (820x1180) uses overlay drawers -> neither resizer is mounted.
      setViewport(820, 1180);
      await waitFor(() => expect(app.dataset.tier).toBe("medium-sheet"));
      expect(app.querySelector(".resizer")).toBeNull();

      // Mobile (390x844) -> neither resizer is mounted.
      setViewport(390, 844);
      await waitFor(() => expect(app.dataset.tier).toBe("mobile"));
      expect(app.querySelector(".resizer")).toBeNull();

      // Returning to wide (1440x900) restores both docked resizers directly under .app.
      setViewport(1440, 900);
      await waitFor(() => expect(app.dataset.tier).toBe("wide"));
      expect(app.querySelector('.resizer[data-side="left"]')?.parentElement).toBe(app);
      expect(app.querySelector('.resizer[data-side="right"]')?.parentElement).toBe(app);

      // Opening Settings hides underlying shell -> both resizers unmount cleanly.
      const avatar = app.querySelector<HTMLButtonElement>(".avatar");
      expect(avatar).toBeTruthy();
      fireEvent.click(avatar!);
      const settingsItem = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')).find((el) =>
        /设置|Settings/.test(el.textContent ?? ""),
      );
      expect(settingsItem).toBeTruthy();
      fireEvent.click(settingsItem!);
      await waitFor(() => expect(app.dataset.settings).toBe("on"));
      expect(app.querySelector(".resizer")).toBeNull();
    } finally {
      setViewport(prevW, prevH);
      wb.dispose();
    }
  });

  it("resizes left and right sidebars by pointer delta without an initial jump when grabbed off-center", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const wb = await mountWorkbench(1440, 900);
    try {
      const { app } = wb;
      const toggleRight = app.querySelector<HTMLButtonElement>('.topbar [data-act="toggle-right"]');
      fireEvent.click(toggleRight!);

      const leftResizer = app.querySelector<HTMLElement>('.resizer[data-side="left"]')!;
      const rightResizer = app.querySelector<HTMLElement>('.resizer[data-side="right"]')!;
      const initialLeft = Number(leftResizer.getAttribute("aria-valuenow"));
      const initialRight = Number(rightResizer.getAttribute("aria-valuenow"));

      // Grab left resizer 6px inside the stage side of the seam and drag +40px right.
      fireEvent.pointerDown(leftResizer, { pointerId: 1, pointerType: "mouse", button: 0, clientX: initialLeft + 6 });
      fireEvent.pointerMove(window, { pointerId: 1, pointerType: "mouse", clientX: initialLeft + 46 });
      fireEvent.pointerUp(window, { pointerId: 1, pointerType: "mouse", clientX: initialLeft + 46 });
      await waitFor(() => expect(Number(leftResizer.getAttribute("aria-valuenow"))).toBe(initialLeft + 40));

      // Grab right resizer in the middle of the 4px gap and drag -50px left (widens right sidebar by 50px).
      const gapCenter = 1440 - initialRight - 2;
      fireEvent.pointerDown(rightResizer, { pointerId: 2, pointerType: "mouse", button: 0, clientX: gapCenter });
      fireEvent.pointerMove(window, { pointerId: 2, pointerType: "mouse", clientX: gapCenter - 50 });
      fireEvent.pointerUp(window, { pointerId: 2, pointerType: "mouse", clientX: gapCenter - 50 });
      await waitFor(() => expect(Number(rightResizer.getAttribute("aria-valuenow"))).toBe(initialRight + 50));

      // Clamping still enforces floor on extreme inward drag.
      fireEvent.pointerDown(leftResizer, { pointerId: 3, pointerType: "mouse", button: 0, clientX: 340 });
      fireEvent.pointerMove(window, { pointerId: 3, pointerType: "mouse", clientX: 40 });
      fireEvent.pointerUp(window, { pointerId: 3, pointerType: "mouse", clientX: 40 });
      await waitFor(() => expect(Number(leftResizer.getAttribute("aria-valuenow"))).toBe(SB_FLOOR));

      fireEvent.pointerDown(rightResizer, { pointerId: 4, pointerType: "mouse", button: 0, clientX: 1080 });
      fireEvent.pointerMove(window, { pointerId: 4, pointerType: "mouse", clientX: 1420 });
      fireEvent.pointerUp(window, { pointerId: 4, pointerType: "mouse", clientX: 1420 });
      await waitFor(() => expect(Number(rightResizer.getAttribute("aria-valuenow"))).toBe(RB_FLOOR));

      // Keyboard arrows adjust width cleanly.
      fireEvent.keyDown(leftResizer, { key: "ArrowRight" });
      await waitFor(() => expect(Number(leftResizer.getAttribute("aria-valuenow"))).toBe(SB_FLOOR + 16));
      fireEvent.keyDown(rightResizer, { key: "ArrowLeft" });
      await waitFor(() => expect(Number(rightResizer.getAttribute("aria-valuenow"))).toBe(RB_FLOOR + 16));
    } finally {
      setViewport(prevW, prevH);
      wb.dispose();
    }
  });

  it("keeps grid-level unclipped resizer CSS geometry and coarse-pointer widening intact", () => {
    const stylesDir = resolve(import.meta.dirname, "../styles");
    const shellCss = readFileSync(resolve(stylesDir, "shell.css"), "utf8");
    const touchCss = readFileSync(resolve(stylesDir, "touch.css"), "utf8");

    expect(shellCss).toMatch(/\.resizer\s*\{[^}]*--resizer-hit-w:\s*16px;/);
    expect(shellCss).toMatch(/\.resizer\[data-side="left"\]\s*\{[^}]*justify-self:\s*start;/);
    expect(shellCss).toMatch(/\.resizer\[data-side="right"\]\s*\{[^}]*justify-self:\s*end;/);
    expect(shellCss).not.toMatch(/\.(?:sb|rb)\s+\.resizer\s*\{/);
    expect(touchCss).toMatch(/\.resizer\s*\{[^}]*--resizer-hit-w:\s*24px;/);
  });

  it("never snaps back when lostpointercapture or pointercancel fires mid-drag on left or right sidebar, and reverts only on Escape", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const wb = await mountWorkbench(1710, 1073);
    try {
      const { app } = wb;
      const toggleRight = app.querySelector<HTMLButtonElement>('.topbar [data-act="toggle-right"]');
      fireEvent.click(toggleRight!);

      const leftResizer = app.querySelector<HTMLElement>('.resizer[data-side="left"]')!;
      const rightResizer = app.querySelector<HTMLElement>('.resizer[data-side="right"]')!;
      const startLeft = Number(leftResizer.getAttribute("aria-valuenow"));
      const startRight = Number(rightResizer.getAttribute("aria-valuenow"));

      // 1. Left sidebar: premature lostpointercapture mid-drag MUST NOT cancel; window listeners finish the drag.
      fireEvent.pointerDown(leftResizer, { pointerId: 11, pointerType: "mouse", button: 0, clientX: startLeft });
      expect(app.dataset.sidebarResizing).toBe("true");
      fireEvent.pointerMove(window, { pointerId: 11, pointerType: "mouse", clientX: startLeft + 45 });
      leftResizer.dispatchEvent(new Event("lostpointercapture", { bubbles: true }));
      // Still actively tracking via capture-phase window listeners!
      expect(app.dataset.sidebarResizing).toBe("true");
      fireEvent.pointerMove(window, { pointerId: 11, pointerType: "mouse", clientX: startLeft + 90 });
      fireEvent.pointerUp(window, { pointerId: 11, pointerType: "mouse", clientX: startLeft + 90 });
      await waitFor(() => expect(Number(leftResizer.getAttribute("aria-valuenow"))).toBe(startLeft + 90));
      expect(app.dataset.sidebarResizing).toBeUndefined();
      expect(app.classList.contains("resizing")).toBe(false);

      // 2. Right sidebar: premature lostpointercapture right before pointerup MUST NOT snap back.
      const rightX = 1710 - startRight;
      fireEvent.pointerDown(rightResizer, { pointerId: 12, pointerType: "mouse", button: 0, clientX: rightX });
      fireEvent.pointerMove(window, { pointerId: 12, pointerType: "mouse", clientX: rightX - 75 });
      rightResizer.dispatchEvent(new Event("lostpointercapture", { bubbles: true }));
      fireEvent.pointerUp(window, { pointerId: 12, pointerType: "mouse", clientX: rightX - 75 });
      await waitFor(() => expect(Number(rightResizer.getAttribute("aria-valuenow"))).toBe(startRight + 75));

      // 3. Spurious pointercancel after dragging preserves the dragged width instead of bouncing back.
      const midLeft = Number(leftResizer.getAttribute("aria-valuenow"));
      fireEvent.pointerDown(leftResizer, { pointerId: 13, pointerType: "mouse", button: 0, clientX: midLeft });
      fireEvent.pointerMove(window, { pointerId: 13, pointerType: "mouse", clientX: midLeft + 30 });
      fireEvent.pointerCancel(window, { pointerId: 13, pointerType: "mouse", clientX: midLeft + 30 });
      await waitFor(() => expect(Number(leftResizer.getAttribute("aria-valuenow"))).toBe(midLeft + 30));

      // 4. Window blur mid-drag commits cleanly and clears resizing classes.
      const midRight = Number(rightResizer.getAttribute("aria-valuenow"));
      fireEvent.pointerDown(rightResizer, { pointerId: 14, pointerType: "mouse", button: 0, clientX: 1710 - midRight });
      fireEvent.pointerMove(window, { pointerId: 14, pointerType: "mouse", clientX: 1710 - midRight - 25 });
      window.dispatchEvent(new Event("blur"));
      await waitFor(() => expect(Number(rightResizer.getAttribute("aria-valuenow"))).toBe(midRight + 25));
      expect(app.dataset.sidebarResizing).toBeUndefined();

      // 5. Explicit Escape key during drag cancels cleanly and restores pre-drag width.
      const preEscLeft = Number(leftResizer.getAttribute("aria-valuenow"));
      fireEvent.pointerDown(leftResizer, { pointerId: 15, pointerType: "mouse", button: 0, clientX: preEscLeft });
      fireEvent.pointerMove(window, { pointerId: 15, pointerType: "mouse", clientX: preEscLeft + 80 });
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await waitFor(() => expect(Number(leftResizer.getAttribute("aria-valuenow"))).toBe(preEscLeft));
      expect(app.dataset.sidebarResizing).toBeUndefined();
    } finally {
      setViewport(prevW, prevH);
      wb.dispose();
    }
  });

  it("never leaks inline --rbw-target onto descendant panels after right sidebar drag", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const wb = await mountWorkbench(1440, 900);
    try {
      const { app } = wb;
      const toggleRight = app.querySelector<HTMLButtonElement>('.topbar [data-act="toggle-right"]');
      fireEvent.click(toggleRight!);

      const rightResizer = app.querySelector<HTMLElement>('.resizer[data-side="right"]')!;
      const initialRight = Number(rightResizer.getAttribute("aria-valuenow"));
      const startX = 1440 - initialRight;

      fireEvent.pointerDown(rightResizer, { pointerId: 21, pointerType: "mouse", button: 0, clientX: startX });
      fireEvent.pointerMove(window, { pointerId: 21, pointerType: "mouse", clientX: startX - 60 });
      fireEvent.pointerUp(window, { pointerId: 21, pointerType: "mouse", clientX: startX - 60 });
      await waitFor(() => expect(Number(rightResizer.getAttribute("aria-valuenow"))).toBe(initialRight + 60));

      for (const selector of [".hd-right-in", ".rb-in"]) {
        const panel = app.querySelector<HTMLElement>(selector);
        expect(panel?.style.getPropertyValue("--rbw-target")).toBe("");
        expect(panel?.style.getPropertyValue("--rbw-drag")).toBe("");
      }
      expect(app.style.getPropertyValue("--rbw-target")).toBe(`${initialRight + 60}px`);

      // Subsequent keyboard resize updates .app's --rbw-target with no stale inline override on descendants.
      fireEvent.keyDown(rightResizer, { key: "ArrowRight" });
      await waitFor(() => expect(app.style.getPropertyValue("--rbw-target")).toBe(`${initialRight + 44}px`));
    } finally {
      setViewport(prevW, prevH);
      wb.dispose();
    }
  });

  it("keeps drag bounds synchronized with computeSeats on medium-dock and tight dual-dock viewports without snap-back", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const wb = await mountWorkbench(1140, 900);
    try {
      const { app } = wb;
      const toggleRight = app.querySelector<HTMLButtonElement>('.topbar [data-act="toggle-right"]');
      fireEvent.click(toggleRight!);

      const leftResizer = app.querySelector<HTMLElement>('.resizer[data-side="left"]')!;
      const rightResizer = app.querySelector<HTMLElement>('.resizer[data-side="right"]')!;
      const maxLeft = Number(leftResizer.getAttribute("aria-valuemax"));
      const startLeft = Number(leftResizer.getAttribute("aria-valuenow"));

      // Drag left sidebar far past the viewport 40% cap -> clamps to exact dual-dock ceiling & yields right to RB_FLOOR.
      fireEvent.pointerDown(leftResizer, { pointerId: 31, pointerType: "mouse", button: 0, clientX: startLeft });
      fireEvent.pointerMove(window, { pointerId: 31, pointerType: "mouse", clientX: startLeft + 300 });
      fireEvent.pointerUp(window, { pointerId: 31, pointerType: "mouse", clientX: startLeft + 300 });

      await waitFor(() => {
        expect(Number(leftResizer.getAttribute("aria-valuenow"))).toBe(maxLeft);
        expect(app.style.getPropertyValue("--sbw-v")).toBe(`${maxLeft}px`);
        expect(Number(rightResizer.getAttribute("aria-valuenow"))).toBe(RB_FLOOR);
      });

      // Switch to medium-dock (900x900): right has dockPriority from opening it, so test right resizer first.
      setViewport(900, 900);
      await waitFor(() => expect(app.dataset.tier).toBe("medium-dock"));
      const medRight = app.querySelector<HTMLElement>('.resizer[data-side="right"]')!;
      const medRightMax = Number(medRight.getAttribute("aria-valuemax"));
      const medRightStart = Number(medRight.getAttribute("aria-valuenow"));
      fireEvent.pointerDown(medRight, { pointerId: 32, pointerType: "touch", button: 0, clientX: 900 - medRightStart });
      // Second concurrent touch finger must be ignored without canceling the active drag.
      fireEvent.pointerDown(medRight, {
        pointerId: 33,
        pointerType: "touch",
        button: 0,
        clientX: 900 - medRightStart - 10,
      });
      fireEvent.pointerMove(window, {
        pointerId: 32,
        pointerType: "touch",
        clientX: 900 - medRightStart - 220,
      });
      fireEvent.pointerUp(window, {
        pointerId: 32,
        pointerType: "touch",
        clientX: 900 - medRightStart - 220,
      });
      await waitFor(() => {
        expect(Number(medRight.getAttribute("aria-valuenow"))).toBe(medRightMax);
        expect(app.style.getPropertyValue("--rbw-v")).toBe(`${medRightMax}px`);
      });

      // Close right sidebar so left sidebar docks in medium-dock, then drag left past avail - STAGE_COMFORT.
      fireEvent.click(app.querySelector<HTMLButtonElement>('.topbar [data-act="toggle-right"]')!);
      await waitFor(() => expect(app.querySelector('.resizer[data-side="left"]')).toBeTruthy());
      const medLeft = app.querySelector<HTMLElement>('.resizer[data-side="left"]')!;
      const medLeftMax = Number(medLeft.getAttribute("aria-valuemax"));
      const medLeftStart = Number(medLeft.getAttribute("aria-valuenow"));
      fireEvent.pointerDown(medLeft, { pointerId: 34, pointerType: "touch", button: 0, clientX: medLeftStart });
      fireEvent.pointerMove(window, { pointerId: 34, pointerType: "touch", clientX: medLeftStart + 220 });
      fireEvent.pointerUp(window, { pointerId: 34, pointerType: "touch", clientX: medLeftStart + 220 });
      await waitFor(() => {
        expect(Number(medLeft.getAttribute("aria-valuenow"))).toBe(medLeftMax);
        expect(app.style.getPropertyValue("--sbw-v")).toBe(`${medLeftMax}px`);
      });
    } finally {
      setViewport(prevW, prevH);
      wb.dispose();
    }
  });

  it("uses the split width budget for the separator, keyboard and drag in medium-dock", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const wb = await mountWorkbench(1024, 640);
    try {
      const { app } = wb;
      const handle = app.querySelector<HTMLElement>('.resizer[data-side="left"]')!;
      const expected = app.dataset.rail === "on" ? "338" : "392";
      expect(handle.getAttribute("aria-valuemax")).toBe("410");
      fireEvent.click(app.querySelector('.stage .pane .tacts [data-act="split"]')!);
      await waitFor(() => expect(handle.getAttribute("aria-valuemax")).toBe(expected));
      fireEvent.keyDown(handle, { key: "End" });
      expect(handle.getAttribute("aria-valuenow")).toBe(expected);
      fireEvent.keyDown(handle, { key: "Home" });
      fireEvent.pointerDown(handle, { pointerId: 35, pointerType: "touch", button: 0, clientX: 232 });
      fireEvent.pointerMove(window, { pointerId: 35, pointerType: "touch", clientX: 500 });
      fireEvent.pointerUp(window, { pointerId: 35, pointerType: "touch", clientX: 500 });
      expect(app.style.getPropertyValue("--sbw-v")).toBe(`${expected}px`);
    } finally {
      setViewport(prevW, prevH);
      wb.dispose();
    }
  });

  it.each([false, true])("committed sidebar widths survive computeSeats across tiers and zooms (split=%s)", (split) => {
    const widths = [
      860,
      900,
      960,
      1024,
      1036,
      1040,
      1080,
      1140,
      1200,
      1280,
      1440,
      1710,
      1440 / 1.1,
      1440 / 1.25,
      1710 / 1.25,
    ];
    for (const w of widths) {
      for (const railVisible of [false, true]) {
        for (const bothOpen of [false, true]) {
          for (const side of ["left", "right"] as const) {
            const initialSbw = 420;
            const initialRbw = 420;
            const seatsBefore = computeSeats(w, 900, {
              split,
              sbw: initialSbw,
              rbw: initialRbw,
              left: bothOpen || side === "left",
              right: bothOpen || side === "right",
              railVisible,
              dockPriority: side,
              ...(w < 1040 && w >= 1032 ? { prevTier: "wide" as const } : {}),
            });
            const docked = side === "left" ? seatsBefore.leftDocked : seatsBefore.rightDocked;
            if (!docked) continue;
            const otherDocked = side === "left" ? seatsBefore.rightDocked : seatsBefore.leftDocked;
            const ctx = {
              split,
              viewportW: w,
              railVisible,
              otherDocked,
              currentWidth: side === "left" ? seatsBefore.leftW : seatsBefore.rightW,
              otherWidth: side === "left" ? seatsBefore.rightW : seatsBefore.leftW,
              otherPrefWidth: side === "left" ? initialRbw : initialSbw,
            };
            const bounds = getSidebarResizeBounds(side, ctx);
            expect(bounds.max).toBeGreaterThanOrEqual(bounds.min);
            if (w === 1024 && railVisible) expect(bounds.max).toBe(split ? 338 : 410);
            for (const desired of [100, bounds.min, Math.round((bounds.min + bounds.max) / 2), bounds.max, 900]) {
              const outcome = resolveSidebarResize(side, desired, ctx);
              const nextSbw = side === "left" ? outcome.width : (outcome.commitOtherWidth ?? initialSbw);
              const nextRbw = side === "right" ? outcome.width : (outcome.commitOtherWidth ?? initialRbw);
              const seatsAfter = computeSeats(w, 900, {
                split,
                sbw: nextSbw,
                rbw: nextRbw,
                left: bothOpen || side === "left",
                right: bothOpen || side === "right",
                railVisible,
                dockPriority: side,
                ...(w < 1040 && w >= 1032 ? { prevTier: "wide" as const } : {}),
              });
              if (side === "left") {
                expect(seatsAfter.leftW).toBe(outcome.width);
                if (otherDocked) expect(seatsAfter.rightW).toBe(outcome.otherWidth);
              } else {
                expect(seatsAfter.rightW).toBe(outcome.width);
                if (otherDocked) expect(seatsAfter.leftW).toBe(outcome.otherWidth);
              }
            }
          }
        }
      }
    }
  });

  it("keeps split-pane Divider dragging through premature lostpointercapture and reverts only on Escape", async () => {
    const prevW = window.innerWidth;
    const prevH = window.innerHeight;
    const wb = await mountWorkbench(1440, 900);
    try {
      const { app } = wb;
      await waitFor(() => expect(app.querySelectorAll(".stage .pane")).toHaveLength(1));
      const splitBtn = app.querySelector<HTMLButtonElement>('.stage .pane .tacts [data-act="split"]');
      expect(splitBtn).toBeTruthy();
      fireEvent.click(splitBtn!);
      await waitFor(() => expect(app.querySelectorAll(".stage .pane")).toHaveLength(2));

      const divider = app.querySelector<HTMLElement>(".stage .divider")!;
      const split = divider.parentElement as HTMLElement;
      expect(divider.getAttribute("aria-valuenow")).toBe("50");

      const makeRect = (left: number, top: number, width: number, height: number): DOMRect =>
        ({
          left,
          top,
          width,
          height,
          right: left + width,
          bottom: top + height,
          x: left,
          y: top,
          toJSON: () => ({}),
        }) as DOMRect;
      split.getBoundingClientRect = () => makeRect(0, 0, 1000, 800);
      divider.getBoundingClientRect = () => makeRect(497, 0, 6, 800);

      // Drag from 50% -> 62%, drop pointer capture mid-drag, continue to 68%, release -> commits 68%.
      fireEvent.pointerDown(divider, { pointerId: 51, pointerType: "mouse", button: 0, clientX: 500 });
      expect(app.classList.contains("resizing")).toBe(true);
      fireEvent.pointerMove(window, { pointerId: 51, pointerType: "mouse", clientX: 620 });
      divider.dispatchEvent(new Event("lostpointercapture", { bubbles: true }));
      expect(app.classList.contains("resizing")).toBe(true);
      fireEvent.pointerMove(window, { pointerId: 51, pointerType: "mouse", clientX: 680 });
      fireEvent.pointerUp(window, { pointerId: 51, pointerType: "mouse", clientX: 680 });

      await waitFor(() => expect(divider.getAttribute("aria-valuenow")).toBe("68"));
      expect(app.classList.contains("resizing")).toBe(false);

      // Explicit Escape during split drag cancels cleanly and restores 68%.
      fireEvent.pointerDown(divider, { pointerId: 52, pointerType: "mouse", button: 0, clientX: 680 });
      fireEvent.pointerMove(window, { pointerId: 52, pointerType: "mouse", clientX: 300 });
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await waitFor(() => expect(divider.getAttribute("aria-valuenow")).toBe("68"));
      expect(app.classList.contains("resizing")).toBe(false);
    } finally {
      setViewport(prevW, prevH);
      wb.dispose();
    }
  });
});
