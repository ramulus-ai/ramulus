import { expect, it } from "vitest";
import { createUiStore } from "../state/ui-store.ts";
import { tabInsertionAt } from "./tab-strip.ts";

it("keeps the tab row limit across reloads and falls back for missing or invalid saved values", () => {
  const key = "test.tab-strip.rows";
  for (const tabRows of [undefined, 0, 4, "3", 1, 2, 3]) {
    localStorage.setItem(key, JSON.stringify({ state: { prefs: { tabRows } }, version: 1 }));
    const ui = createUiStore(key);
    expect(ui.getState().prefs.tabRows).toBe(tabRows === 1 || tabRows === 3 ? tabRows : 2);
    ui.dispose();
  }
  localStorage.removeItem(key);
});

it("places drops on the pointed row, including trailing space, while scrolled and zoomed", () => {
  const strip = document.createElement("div");
  Object.defineProperty(strip, "offsetWidth", { value: 200 });
  strip.getBoundingClientRect = () => new DOMRect(10, 20, 400, 100);
  strip.scrollTop = 30;
  for (let index = 0; index < 5; index++) {
    const tab = document.createElement("div");
    tab.className = "tab";
    tab.dataset.key = String(index);
    Object.defineProperties(tab, {
      offsetLeft: { value: (index % 2) * 90 },
      offsetTop: { value: Math.floor(index / 2) * 30 },
      offsetWidth: { value: 85 },
    });
    strip.append(tab);
  }
  expect(tabInsertionAt(strip, 25, 25)).toEqual({ at: 2, before: "2", caretX: 0, caretY: 30 });
  expect(tabInsertionAt(strip, 400, 25)).toEqual({ at: 4, before: "4", caretX: 173, caretY: 30 });
  expect(tabInsertionAt(strip, 400, 95)).toEqual({ at: 5, before: undefined, caretX: 83, caretY: 60 });
});
