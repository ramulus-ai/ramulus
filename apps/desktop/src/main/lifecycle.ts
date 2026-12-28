// Electron renderer lifecycle: load retries, crash recovery, preload errors, and dev console forwarding.
import type { BrowserWindow, Event, RenderProcessGoneDetails, WebContentsConsoleMessageEventParams } from "electron";

interface LifecycleLogger {
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export interface RendererLifecycleOptions {
  /** Shared across all windows. Resolves after selection, including bundled fallback. */
  selection?: Promise<void> | undefined;
  reveal?: () => void;
  requestReload?: (load: () => void) => void;
  devUrl: URL | null;
  rendererFile: string;
  isQuitting: () => boolean;
  log?: LifecycleLogger;
  retryDelaysMs?: readonly number[];
  maxCrashReloads?: number;
  crashWindowMs?: number;
  crashReloadDelayMs?: number;
  revealFallbackMs?: number;
}

export interface RendererLifecycleHandle {
  load(): void;
  dispose(): void;
}

const ERR_ABORTED = -3;
const DEFAULT_RETRY_DELAYS_MS = [250, 500, 1000, 1500, 2000] as const;
const DEFAULT_MAX_CRASH_RELOADS = 2;
const DEFAULT_CRASH_WINDOW_MS = 30_000;
const DEFAULT_CRASH_RELOAD_DELAY_MS = 200;
const DEFAULT_REVEAL_FALLBACK_MS = 4_000;

// A queued navigation waits for frontend selection. Its promise lets the
// restore scheduler start the ready deadline once we call loadFile/loadURL.
const queuedLoads = new WeakMap<object, Promise<void>>();

export function queuedRendererLoad(win: object) {
  return queuedLoads.get(win);
}

// A stalled first navigation may not have a committed URL to reload. Let
// restoration retry only the load owned by this window's lifecycle.
const pendingLoads = new WeakMap<object, () => void>();

export function pendingRendererLoad(win: object) {
  return pendingLoads.get(win);
}

function isAbortedLoadError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; errno?: unknown };
  return candidate.code === "ERR_ABORTED" || candidate.errno === ERR_ABORTED;
}

function isDevCspWarning(message: string): boolean {
  return message.includes("Electron Security Warning (Insecure Content-Security-Policy)");
}

function formatLocation(sourceId: string, lineNumber: number): string {
  if (!sourceId) return "";
  return lineNumber > 0 ? ` (${sourceId}:${lineNumber})` : ` (${sourceId})`;
}

export function attachRendererLifecycle(
  win: Pick<BrowserWindow, "webContents" | "isDestroyed" | "once" | "show" | "loadURL" | "loadFile">,
  options: RendererLifecycleOptions,
): RendererLifecycleHandle {
  const {
    devUrl,
    rendererFile,
    isQuitting,
    log = console,
    retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
    maxCrashReloads = DEFAULT_MAX_CRASH_RELOADS,
    crashWindowMs = DEFAULT_CRASH_WINDOW_MS,
    crashReloadDelayMs = DEFAULT_CRASH_RELOAD_DELAY_MS,
    revealFallbackMs = DEFAULT_REVEAL_FALLBACK_MS,
  } = options;

  let disposed = false;
  let shown = false;
  let loadRetries = 0;
  let loadAttempt: { failed: boolean } | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let crashTimer: ReturnType<typeof setTimeout> | undefined;
  let revealTimer: ReturnType<typeof setTimeout> | undefined;
  const crashTimestamps: number[] = [];

  function active(): boolean {
    return !disposed && !isQuitting() && !win.isDestroyed();
  }

  function clearTimers(): void {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    if (crashTimer !== undefined) {
      clearTimeout(crashTimer);
      crashTimer = undefined;
    }
    if (revealTimer !== undefined) {
      clearTimeout(revealTimer);
      revealTimer = undefined;
    }
  }

  let selecting: Promise<void> | undefined;
  let revealOnLoad = !!options.selection;
  function showWindow(): void {
    if (selecting || shown || !active()) return;
    shown = true;
    if (revealTimer !== undefined) {
      clearTimeout(revealTimer);
      revealTimer = undefined;
    }
    if (options.reveal) options.reveal();
    else if (typeof win.show === "function") win.show();
  }

  function load(): void {
    if (!active()) return;
    if (selecting) {
      queuedLoads.set(win, selecting);
      return;
    }
    // Crash recovery can still be waiting for a slot after selection.
    if (revealOnLoad) {
      revealOnLoad = false;
      watchReveal();
    }
    const attempt = { failed: false };
    loadAttempt = attempt;
    const pending = devUrl ? win.loadURL(devUrl.href) : win.loadFile(rendererFile);
    pendingLoads.set(win, () => {
      if (attempt.failed || (loadAttempt && loadAttempt !== attempt) || retryTimer || crashTimer) return;
      load();
    });
    void Promise.resolve(pending)
      .catch((error: unknown) => {
        // Electron can report the same navigation through did-fail-load and this promise.
        if (!active() || attempt.failed || isAbortedLoadError(error)) return;
        log.error("[desktop:renderer] Load promise rejected:", error);
      })
      .finally(() => {
        if (loadAttempt === attempt) {
          loadAttempt = undefined;
          pendingLoads.delete(win);
        }
      });
  }

  function dispose(): void {
    disposed = true;
    queuedLoads.delete(win);
    pendingLoads.delete(win);
    clearTimers();
  }

  function requestReload(): void {
    if (!active()) return;
    if (options.requestReload) options.requestReload(load);
    else load();
  }

  win.once("closed", dispose);

  function watchReveal() {
    win.once("ready-to-show", showWindow);
    if (revealFallbackMs <= 0) return;
    revealTimer = setTimeout(() => {
      revealTimer = undefined;
      showWindow();
    }, revealFallbackMs);
    revealTimer.unref?.();
  }
  if (options.selection) {
    // The native window can be constructed while the worker runs. A deadline,
    // late restore or renderer retry must not reveal an empty or mixed page.
    selecting = options.selection.then(() => {
      if (!active()) return;
      selecting = undefined;
      if (queuedLoads.delete(win)) load();
    });
  } else watchReveal();

  win.webContents.on("did-navigate", (_event: Event, _url: string, httpResponseCode: number) => {
    // Chromium can finish loading its own error page after a failed dev navigation.
    if (httpResponseCode <= 0) return;
    loadRetries = 0;
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  });

  win.webContents.on(
    "did-fail-load",
    (_event: Event, errorCode: number, errorDescription: string, validatedURL: string, isMainFrame: boolean) => {
      if (!active() || !isMainFrame || errorCode === ERR_ABORTED || crashTimer !== undefined) return;
      if (loadAttempt) loadAttempt.failed = true;
      const location = validatedURL || (devUrl ? devUrl.href : rendererFile);
      const reason = `${errorCode}: ${errorDescription}`;
      if (devUrl && loadRetries < retryDelaysMs.length) {
        if (loadRetries === 0) log.warn(`[desktop:renderer] Waiting for the dev server at ${location} (${reason}).`);
        const delayMs = retryDelaysMs[loadRetries++] ?? 1000;
        if (retryTimer !== undefined) clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          requestReload();
        }, delayMs);
        retryTimer.unref?.();
        return;
      }
      const retries = loadRetries ? ` after ${loadRetries} retries` : "";
      log.error(`[desktop:renderer] Failed to load ${location}${retries} (${reason}).`);
      showWindow();
    },
  );

  win.webContents.on("preload-error", (_event: Event, preloadPath: string, error: Error) => {
    if (!active()) return;
    log.error(`[desktop:preload] Failed to execute ${preloadPath}:`, error);
    showWindow();
  });

  win.webContents.on("render-process-gone", (_event: Event, details: RenderProcessGoneDetails) => {
    if (!active() || details.reason === "clean-exit") return;
    // The crash releases this window's restore slot. Only its scheduled
    // recovery may request navigation again, even if selection is still pending.
    queuedLoads.delete(win);
    // A pending dev-server retry belongs to the renderer that just exited.
    clearTimeout(retryTimer);
    retryTimer = undefined;
    clearTimeout(crashTimer);
    crashTimer = undefined;
    log.error(
      `[desktop:renderer] Process exited unexpectedly (reason=${details.reason}, exitCode=${details.exitCode})`,
    );
    const now = Date.now();
    while (crashTimestamps.length > 0 && now - (crashTimestamps[0] ?? 0) > crashWindowMs) {
      crashTimestamps.shift();
    }
    if (crashTimestamps.length >= maxCrashReloads) {
      log.error("[desktop:renderer] Automatic reload paused after repeated crashes.");
      showWindow();
      return;
    }
    crashTimestamps.push(now);
    crashTimer = setTimeout(() => {
      crashTimer = undefined;
      requestReload();
    }, crashReloadDelayMs);
    crashTimer.unref?.();
  });

  if (devUrl) {
    win.webContents.on("console-message", (details: Event<WebContentsConsoleMessageEventParams>) => {
      if (!active()) return;
      const level = details.level;
      const message = details.message;
      if (typeof message !== "string" || !message) return;
      if (level === "warning" && isDevCspWarning(message)) return;
      const loc = formatLocation(details.sourceId ?? "", details.lineNumber ?? 0);
      if (level === "error") {
        log.error(`[desktop:renderer:error] ${message}${loc}`);
      } else if (level === "warning") {
        log.warn(`[desktop:renderer:warn] ${message}${loc}`);
      }
    });
  }

  return { load, dispose };
}
