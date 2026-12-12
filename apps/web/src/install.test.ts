import { describe, expect, it, vi } from "vitest";
import { createWebAppInstallation } from "./install.ts";

function browser({ secure = true, standalone = false } = {}): Window {
  const displayMode = Object.assign(new EventTarget(), { matches: standalone });
  return Object.assign(new EventTarget(), {
    isSecureContext: secure,
    navigator: {},
    matchMedia: () => displayMode,
  }) as unknown as Window;
}

describe("Workbench web app installation", () => {
  it("offers one browser prompt after the event and exposes manual installation after dismissal", async () => {
    const win = browser();
    const app = createWebAppInstallation(win);
    const observed: string[] = [];
    const stop = app.subscribe(() => observed.push(app.getState()));
    const prompt = vi.fn().mockResolvedValue({ outcome: "dismissed" });
    expect(app.getState()).toBe("manual");
    win.dispatchEvent(Object.assign(new Event("beforeinstallprompt"), { prompt }));
    await app.prompt();
    await app.prompt();
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(observed).toEqual(["ready", "prompting", "manual"]);
    win.dispatchEvent(new Event("appinstalled"));
    expect(app.getState()).toBe("installed");
    stop();
  });

  it("keeps the prompt unavailable on HTTP and in an installed window", async () => {
    const prompt = vi.fn();
    for (const [win, state] of [
      [browser({ secure: false }), "insecure"],
      [browser({ standalone: true }), "installed"],
    ] as const) {
      const app = createWebAppInstallation(win);
      win.dispatchEvent(Object.assign(new Event("beforeinstallprompt"), { prompt }));
      expect(app.getState()).toBe(state);
      await app.prompt();
    }
    expect(prompt).not.toHaveBeenCalled();
  });

  it("keeps an installed window recognized when fullscreen changes its display mode", () => {
    const win = browser({ standalone: true });
    const app = createWebAppInstallation(win);
    const displayMode = win.matchMedia("(display-mode: standalone)");
    Object.assign(displayMode, { matches: false });
    displayMode.dispatchEvent(new Event("change"));
    expect(app.getState()).toBe("installed");
  });
});
