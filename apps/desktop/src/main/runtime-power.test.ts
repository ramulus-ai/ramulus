import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  loadDesktopShellPreferences,
  mergeDesktopShellPreferences,
  saveDesktopShellPreferences,
} from "./preferences.ts";
import { createDesktopRuntimePowerController, type PowerSaveBlockerLike } from "./runtime-power.ts";

describe("Desktop Runtime Power Guard & keepAwakeMode preferences", () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  it("starts, switches, and stops Electron powerSaveBlocker cleanly across modes", () => {
    let nextId = 10;
    const active = new Map<number, "prevent-app-suspension" | "prevent-display-sleep">();
    const start = vi.fn((type: "prevent-app-suspension" | "prevent-display-sleep") => {
      const id = nextId++;
      active.set(id, type);
      return id;
    });
    const stop = vi.fn((id: number) => {
      active.delete(id);
    });
    const isStarted = vi.fn((id: number) => active.has(id));
    const blocker: PowerSaveBlockerLike = { start, stop, isStarted };

    const ctrl = createDesktopRuntimePowerController(blocker);
    expect(ctrl.mode).toBe("off");
    expect(ctrl.isActive()).toBe(false);

    // Enable prevent_sleep -> prevent-app-suspension
    expect(ctrl.setMode("prevent_sleep")).toBe("prevent_sleep");
    expect(start).toHaveBeenCalledWith("prevent-app-suspension");
    expect(ctrl.isActive()).toBe(true);

    // Idempotent re-apply does not restart
    expect(ctrl.setMode("prevent_sleep")).toBe("prevent_sleep");
    expect(start).toHaveBeenCalledTimes(1);

    // Switch to prevent_lock -> stops previous blocker and starts prevent-display-sleep
    expect(ctrl.setMode("prevent_lock")).toBe("prevent_lock");
    expect(stop).toHaveBeenCalledWith(10);
    expect(start).toHaveBeenLastCalledWith("prevent-display-sleep");
    expect(ctrl.isActive()).toBe(true);

    // Turn off -> stops active blocker
    expect(ctrl.setMode("off")).toBe("off");
    expect(stop).toHaveBeenCalledWith(11);
    expect(ctrl.isActive()).toBe(false);

    // Dispose after re-enabling
    ctrl.setMode("prevent_sleep");
    expect(ctrl.isActive()).toBe(true);
    ctrl.dispose();
    expect(ctrl.mode).toBe("off");
    expect(ctrl.isActive()).toBe(false);
  });

  it("persists and sanitizes keepAwakeMode in desktop preferences", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ramulus-desktop-power-prefs-"));
    dirs.push(dir);
    const initial = loadDesktopShellPreferences(dir);
    expect(initial.keepAwakeMode).toBe("off");

    const merged = mergeDesktopShellPreferences(initial, { keepAwakeMode: "prevent_sleep" }).prefs;
    expect(merged.keepAwakeMode).toBe("prevent_sleep");
    await saveDesktopShellPreferences(dir, merged);

    // Re-reading from disk retains persisted mode
    const loaded = loadDesktopShellPreferences(dir);
    expect(loaded.keepAwakeMode).toBe("prevent_sleep");

    // Unknown mode falls back safely
    const sanitized = mergeDesktopShellPreferences(loaded, { keepAwakeMode: "bogus" }).prefs;
    expect(sanitized.keepAwakeMode).toBe("prevent_sleep");

    const lockMode = mergeDesktopShellPreferences(loaded, { keepAwakeMode: "prevent_lock" }).prefs;
    expect(lockMode.keepAwakeMode).toBe("prevent_lock");
  });
});
