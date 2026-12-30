import { describe, expect, it } from "vitest";
import { sharedWindowKey, windowStorageKey } from "../windows.ts";
import { createUiStore, extractSyncedPrefs } from "./ui-store.ts";
import { chooseWorkbenchView, workbenchView } from "./workbench-view.ts";

describe("workbench view choice", () => {
  it("starts with threads and saves explicit choices without changing the active workspace or layout", () => {
    const key = "test.ramulus.workbench.view";
    const ui = createUiStore(key);
    try {
      expect(ui.getState().prefs.workbenchView).toBeNull();
      expect(workbenchView(ui.getState())).toBe("threads");
      const { groups, comp, ws, sheet, left, rightSheet, dockPriority } = ui.getState();
      chooseWorkbenchView(ui, "worktrees");
      expect(workbenchView(ui.getState())).toBe("worktrees");
      expect(extractSyncedPrefs(ui.getState().prefs).data).not.toHaveProperty("workbenchView");
      expect(ui.getState()).toMatchObject({ ws, sheet, left, rightSheet, dockPriority });
      expect(ui.getState().groups).toBe(groups);
      expect(ui.getState().comp).toBe(comp);
      ui.dispose();
      const restored = createUiStore(key);
      try {
        expect(workbenchView(restored.getState())).toBe("worktrees");
        expect(restored.getState()).toMatchObject({ wbSort: "created", threadSort: "recent" });
        chooseWorkbenchView(restored, "threads");
        expect(restored.getState().prefs.workbenchView).toBe("threads");
      } finally {
        restored.dispose();
      }
      const persisted = JSON.parse(localStorage.getItem(key) ?? "{}");
      persisted.state.prefs.workbenchView = "unknown";
      persisted.state.prefs.mobileWorkbenchView = "unknown";
      persisted.state.threadSort = "unknown";
      persisted.state.wbSort = "unknown";
      localStorage.setItem(key, JSON.stringify(persisted));
      const invalid = createUiStore(key);
      try {
        expect(invalid.getState().prefs.workbenchView).toBeNull();
        expect(workbenchView(invalid.getState())).toBe("threads");
        expect(invalid.getState()).toMatchObject({ wbSort: "created", threadSort: "recent" });
      } finally {
        invalid.dispose();
      }
    } finally {
      ui.dispose();
      localStorage.removeItem(key);
    }
  });

  it.each(["threads", "worktrees"] as const)("preserves separate preferences when reopening %s", (view) => {
    const key = "test.ramulus.sidebar.shared";
    const state = {
      prefs: { workbenchView: view },
      wbSort: "manual",
      threadSort: "name",
      open: { "threads:a:one": true, "workbench:a:one": false, "threads:p:project": false },
    };
    localStorage.setItem(key, JSON.stringify({ state }));
    const ui = createUiStore(key);
    try {
      expect(ui.getState()).toMatchObject(state);
      chooseWorkbenchView(ui, view === "threads" ? "worktrees" : "threads");
      ui.getState().set(() => ({ wbSort: "attention" }));
      ui.dispose();
      const restored = createUiStore(key);
      expect(restored.getState()).toMatchObject({ wbSort: "attention", threadSort: "name", open: state.open });
      restored.dispose();
    } finally {
      ui.dispose();
      localStorage.removeItem(key);
    }
  });

  it.each(["recent", "name", "manual"])("splits the shared %s sort and saved Agent disclosures once", (sort) => {
    const key = "test.ramulus.sidebar.migrate";
    const open = { "workbench:a:one": false, "workbench:asess:one": true, "workbench:w:home": false };
    localStorage.setItem(key, JSON.stringify({ state: { wbSort: sort, open } }));
    const ui = createUiStore(key);
    try {
      expect(ui.getState()).toMatchObject({
        wbSort: sort === "recent" ? "created" : sort,
        threadSort: sort,
      });
      expect(ui.getState().open).toEqual({ ...open, "threads:a:one": false, "threads:asess:one": true });
      chooseWorkbenchView(ui, "worktrees");
      ui.flush?.();
      const restored = createUiStore(key);
      expect(restored.getState().open).toEqual(ui.getState().open);
      restored.getState().set(() => ({ wbSort: "recent", open }));
      restored.dispose();
      const next = createUiStore(key);
      expect(next.getState().open).toEqual(open);
      expect(next.getState()).toMatchObject({ wbSort: "recent", threadSort: sort });
      next.dispose();
    } finally {
      ui.dispose();
      localStorage.removeItem(key);
    }
  });

  it("shares the device choice across windows without syncing with the Host", () => {
    const main = windowStorageKey();
    const child = windowStorageKey("other");
    localStorage.setItem(main, JSON.stringify({ state: { prefs: { workbenchView: "worktrees" } } }));
    localStorage.setItem(sharedWindowKey, JSON.stringify({ state: { prefs: { locale: "en" } } }));
    const open = (key: string) => createUiStore(key, { desktopWindow: true });
    const notify = () =>
      window.dispatchEvent(
        new StorageEvent("storage", { key: sharedWindowKey, newValue: localStorage.getItem(sharedWindowKey) }),
      );
    const second = open(child);
    const first = open(main);
    try {
      expect(workbenchView(second.getState())).toBe("worktrees");
      expect(extractSyncedPrefs(first.getState().prefs).data).not.toHaveProperty("workbenchView");
      chooseWorkbenchView(first, "threads");
      first.flush?.();
      notify();
      expect(workbenchView(second.getState())).toBe("threads");
      expect(workbenchView(first.getState())).toBe("threads");
      chooseWorkbenchView(first, "worktrees");
      first.flush?.();
      notify();
      expect(workbenchView(second.getState())).toBe("worktrees");
      const restored = open(child);
      expect(workbenchView(restored.getState())).toBe("worktrees");
      restored.dispose();
    } finally {
      first.dispose();
      second.dispose();
      for (const key of [main, child, sharedWindowKey]) localStorage.removeItem(key);
    }
  });

  it("adopts the old phone choice once without applying the old phone default to a desktop", () => {
    const key = "test.ramulus.view.migrate";
    const legacy = JSON.stringify({ state: { prefs: { workbenchView: null, mobileWorkbenchView: "worktrees" } } });
    const width = window.innerWidth;
    const load = (w: number) => {
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: w });
      const ui = createUiStore(key);
      try {
        return workbenchView(ui.getState());
      } finally {
        ui.dispose();
      }
    };
    try {
      localStorage.setItem(key, legacy);
      expect(load(390)).toBe("worktrees");
      expect(load(1180)).toBe("worktrees");
      localStorage.setItem(key, legacy);
      expect(load(1440)).toBe("threads");
      expect(load(390)).toBe("threads");
      localStorage.setItem(
        key,
        JSON.stringify({ state: { prefs: { workbenchView: "worktrees", mobileWorkbenchView: "threads" } } }),
      );
      expect(load(1440)).toBe("worktrees");
      expect(load(390)).toBe("worktrees");
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
      localStorage.removeItem(key);
    }
  });
});
