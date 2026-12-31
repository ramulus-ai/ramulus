import { afterEach, describe, expect, it, vi } from "vitest";
import { afterInitialPaint, attachRendererLifecycle } from "./lifecycle.ts";

function createFakeWindow() {
  const winOnce = new Map<string, (() => void)[]>();
  const wcListeners = new Map<string, ((...args: unknown[]) => void)[]>();
  const win = {
    webContents: {
      getURL: vi.fn(() => "about:blank"),
      on: vi.fn((event: string, listener: (...args: unknown[]) => void) => {
        const list = wcListeners.get(event) ?? [];
        list.push(listener);
        wcListeners.set(event, list);
      }),
    },
    isDestroyed: vi.fn(() => false),
    once: vi.fn((event: string, listener: () => void) => {
      const list = winOnce.get(event) ?? [];
      list.push(listener);
      winOnce.set(event, list);
    }),
    show: vi.fn(),
    loadURL: vi.fn(async () => {}),
    loadFile: vi.fn(async () => {}),
  };
  return {
    win,
    emitWindow(event: string) {
      const list = winOnce.get(event) ?? [];
      winOnce.delete(event);
      for (const fn of list) fn();
    },
    emitWebContents(event: string, ...args: unknown[]) {
      for (const fn of wcListeners.get(event) ?? []) fn(...args);
    },
  };
}

describe("Desktop renderer lifecycle", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("lets a slow packaged Windows window paint before starting desktop integrations once", async () => {
    vi.useFakeTimers();
    const { win, emitWindow } = createFakeWindow();
    const start = vi.fn();
    afterInitialPaint(win as never, true, start);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(start).not.toHaveBeenCalled();
    emitWindow("ready-to-show");
    await vi.advanceTimersByTimeAsync(5);
    expect(start).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(start).toHaveBeenCalledOnce();
  });

  it.each([true, false])("finishes a hidden launch without a paint event (Windows %s)", async (windows) => {
    vi.useFakeTimers();
    const { win, emitWindow } = createFakeWindow();
    const start = vi.fn();
    afterInitialPaint(win as never, windows, start);
    await vi.advanceTimersByTimeAsync(windows ? 15_000 : 1_500);
    expect(start).toHaveBeenCalledOnce();
    emitWindow("ready-to-show");
    await vi.advanceTimersByTimeAsync(5);
    expect(start).toHaveBeenCalledOnce();
  });

  it("retries one stalled Windows file navigation and asks before another load", async () => {
    vi.useFakeTimers();
    const { win, emitWindow } = createFakeWindow();
    win.loadFile.mockImplementation(() => new Promise<void>(() => {}));
    const offerStartupRetry = vi.fn(async () => true);
    const log = { warn: vi.fn(), error: vi.fn() };
    const handle = attachRendererLifecycle(win as never, {
      devUrl: null,
      rendererFile: "index.html",
      isQuitting: () => false,
      log,
      offerStartupRetry,
      startupTimeoutMs: 1000,
    });
    handle.load();
    await vi.advanceTimersByTimeAsync(1500);
    expect(win.loadFile).toHaveBeenCalledTimes(2);
    expect(offerStartupRetry).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(offerStartupRetry).toHaveBeenCalledTimes(1);
    expect(win.loadFile).toHaveBeenCalledTimes(3);
    emitWindow("closed");
    await vi.advanceTimersByTimeAsync(5000);
    expect(offerStartupRetry).toHaveBeenCalledTimes(1);
  });

  it("deduplicates a rejected load and failure event and leaves a late workbench intact", async () => {
    vi.useFakeTimers();
    const { win, emitWebContents } = createFakeWindow();
    const log = { warn: vi.fn(), error: vi.fn() };
    win.loadFile.mockRejectedValueOnce(new Error("failed"));
    const handle = attachRendererLifecycle(win as never, {
      devUrl: null,
      rendererFile: "index.html",
      isQuitting: () => false,
      log,
      startupTimeoutMs: 50,
    });
    handle.load();
    emitWebContents("did-fail-load", {}, -2, "failed", "file:///index.html", true);
    await vi.advanceTimersByTimeAsync(100);
    expect(log.warn).toHaveBeenCalledTimes(1);
    win.webContents.getURL.mockReturnValue("file:///index.html");
    emitWebContents("did-navigate", {}, "file:///index.html", -1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(win.loadFile).toHaveBeenCalledTimes(1);
    handle.dispose();
  });

  it("retries transient main-frame dev load failures and resets retries after finish", async () => {
    vi.useFakeTimers();
    const { win, emitWebContents } = createFakeWindow();
    const log = { warn: vi.fn(), error: vi.fn() };
    const devUrl = new URL("http://localhost:5173/");

    const handle = attachRendererLifecycle(win as never, {
      devUrl,
      rendererFile: "/out/renderer/index.html",
      isQuitting: () => false,
      log,
      retryDelaysMs: [100, 200],
      revealFallbackMs: 0,
    });

    win.loadURL.mockRejectedValueOnce(new Error("ERR_CONNECTION_REFUSED"));
    handle.load();
    expect(win.loadURL).toHaveBeenCalledTimes(1);

    // Subframe failure and ERR_ABORTED (-3) are ignored.
    emitWebContents("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", devUrl.href, false);
    emitWebContents("did-fail-load", {}, -3, "ERR_ABORTED", devUrl.href, true);
    expect(log.error).not.toHaveBeenCalled();

    // A main-frame failure can also reject the load promise. The recovery reports once.
    emitWebContents("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", devUrl.href, true);
    emitWebContents("did-finish-load");
    emitWebContents("did-navigate", {}, devUrl.href, -1);
    await vi.advanceTimersByTimeAsync(0);
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.error).not.toHaveBeenCalled();
    expect(win.show).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(win.loadURL).toHaveBeenCalledTimes(2);

    // A successful dev server response resets the retry counter.
    emitWebContents("did-navigate", {}, devUrl.href, 200);
    emitWebContents("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", devUrl.href, true);
    vi.advanceTimersByTime(100);
    expect(win.loadURL).toHaveBeenCalledTimes(3);

    // Exhausting retries reveals the window so failure is never stuck invisible.
    emitWebContents("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", devUrl.href, true);
    vi.advanceTimersByTime(200);
    expect(win.loadURL).toHaveBeenCalledTimes(4);
    emitWebContents("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", devUrl.href, true);
    expect(log.warn).toHaveBeenCalledTimes(2);
    expect(log.error).toHaveBeenCalledExactlyOnceWith(
      `[desktop:renderer] Failed to load ${devUrl.href} after 2 retries (-102: ERR_CONNECTION_REFUSED).`,
    );
    expect(win.show).toHaveBeenCalledTimes(1);

    handle.dispose();
  });

  it("reveals the window on preload errors and falls back if ready-to-show never fires", () => {
    vi.useFakeTimers();
    const { win, emitWebContents, emitWindow } = createFakeWindow();
    const log = { warn: vi.fn(), error: vi.fn() };

    const handle = attachRendererLifecycle(win as never, {
      devUrl: null,
      rendererFile: "/out/renderer/index.html",
      isQuitting: () => false,
      log,
      revealFallbackMs: 3000,
    });

    emitWebContents("preload-error", {}, "/out/preload/index.cjs", new Error("sandbox error"));
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(win.show).toHaveBeenCalledTimes(1);

    // Subsequent ready-to-show or fallback timer does not double-show.
    emitWindow("ready-to-show");
    vi.advanceTimersByTime(5000);
    expect(win.show).toHaveBeenCalledTimes(1);

    handle.dispose();
  });

  it("recovers from unexpected renderer crashes up to the crash budget", () => {
    vi.useFakeTimers();
    const { win, emitWebContents } = createFakeWindow();
    const log = { warn: vi.fn(), error: vi.fn() };
    const devUrl = new URL("http://localhost:5173/");

    const handle = attachRendererLifecycle(win as never, {
      devUrl,
      rendererFile: "/out/renderer/index.html",
      isQuitting: () => false,
      log,
      maxCrashReloads: 2,
      crashWindowMs: 30_000,
      crashReloadDelayMs: 50,
      revealFallbackMs: 0,
    });

    // Clean exits are ignored.
    emitWebContents("render-process-gone", {}, { reason: "clean-exit", exitCode: 0 });
    vi.advanceTimersByTime(100);
    expect(win.loadURL).not.toHaveBeenCalled();

    // First two crashes auto-reload.
    emitWebContents("render-process-gone", {}, { reason: "crashed", exitCode: 11 });
    vi.advanceTimersByTime(50);
    expect(win.loadURL).toHaveBeenCalledTimes(1);

    emitWebContents("render-process-gone", {}, { reason: "oom", exitCode: 137 });
    vi.advanceTimersByTime(50);
    expect(win.loadURL).toHaveBeenCalledTimes(2);

    // Third crash within window pauses auto-reload and reveals window.
    emitWebContents("render-process-gone", {}, { reason: "crashed", exitCode: 11 });
    vi.advanceTimersByTime(50);
    expect(win.loadURL).toHaveBeenCalledTimes(2);
    expect(win.show).toHaveBeenCalledTimes(1);

    handle.dispose();
  });

  it("forwards dev renderer console errors and warnings while filtering the Electron dev CSP banner", () => {
    const { win, emitWebContents } = createFakeWindow();
    const log = { warn: vi.fn(), error: vi.fn() };

    const handle = attachRendererLifecycle(win as never, {
      devUrl: new URL("http://localhost:5173/"),
      rendererFile: "/out/renderer/index.html",
      isQuitting: () => false,
      log,
      revealFallbackMs: 0,
    });

    emitWebContents("console-message", {
      level: "info",
      message: "[vite] connected.",
      sourceId: "http://localhost:5173/@vite/client",
      lineNumber: 827,
    });
    emitWebContents("console-message", {
      level: "warning",
      message: "Electron Security Warning (Insecure Content-Security-Policy) ...",
      sourceId: "node:electron/js2c/sandbox_bundle",
      lineNumber: 2,
    });
    emitWebContents("console-message", {
      level: "warning",
      message: "Missing export in module",
      sourceId: "http://localhost:5173/main.ts",
      lineNumber: 12,
    });
    emitWebContents("console-message", {
      level: "error",
      message: "SyntaxError: export not found",
      sourceId: "http://localhost:5173/bootstrap.ts",
      lineNumber: 4,
    });

    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      "[desktop:renderer:warn] Missing export in module (http://localhost:5173/main.ts:12)",
    );
    expect(log.error).toHaveBeenCalledExactlyOnceWith(
      "[desktop:renderer:error] SyntaxError: export not found (http://localhost:5173/bootstrap.ts:4)",
    );

    handle.dispose();
  });

  it("does not forward renderer console messages or retry loads after window closes", () => {
    vi.useFakeTimers();
    const { win, emitWebContents, emitWindow } = createFakeWindow();
    const log = { warn: vi.fn(), error: vi.fn() };

    attachRendererLifecycle(win as never, {
      devUrl: new URL("http://localhost:5173/"),
      rendererFile: "/out/renderer/index.html",
      isQuitting: () => false,
      log,
      retryDelaysMs: [100],
      revealFallbackMs: 200,
    });

    emitWebContents("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", "http://localhost:5173/", true);
    emitWindow("closed");
    vi.advanceTimersByTime(500);
    expect(win.loadURL).not.toHaveBeenCalled();
    expect(win.show).not.toHaveBeenCalled();
  });
});
