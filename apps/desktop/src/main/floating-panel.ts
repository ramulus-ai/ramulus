import { app, type BrowserWindow } from "electron";

interface FloatingPanelOptions {
  platform: NodeJS.Platform;
  isQuitting: () => boolean;
  reveal: (win: BrowserWindow) => void;
  canDismiss?: () => boolean;
  onBlur?: () => void;
}

// Quick Entry and the tray are transient, but keep their renderers warm between visits.
export function bindFloatingPanel(win: BrowserWindow, options: FloatingPanelOptions) {
  let requested = false;
  let ready = false;
  let idle: ReturnType<typeof setTimeout> | undefined;

  function stopWatching() {
    if (!requested) return;
    requested = false;
    app.removeListener("browser-window-focus", onFocus);
    if (options.platform === "darwin") app.removeListener("did-resign-active", dismiss);
  }

  function hide() {
    if (!requested) return;
    // Native hide can synchronously cause another blur.
    stopWatching();
    if (win.isDestroyed()) return;
    win.hide();
    idle = setTimeout(() => {
      if (!requested && !win.isDestroyed() && !win.isVisible() && options.canDismiss?.() !== false) win.destroy();
    }, 5 * 60_000);
    idle.unref();
  }

  function dismiss() {
    if (!requested || options.canDismiss?.() === false) return;
    options.onBlur?.();
    hide();
  }

  function onFocus(_event: Electron.Event, focused: BrowserWindow) {
    // Closing the tray can briefly return focus to the Workbench while Quick
    // Entry loads. Ignore that handoff and stale focus notifications.
    if (ready && focused !== win && focused.isFocused()) dismiss();
  }

  function open() {
    clearTimeout(idle);
    if (!requested) {
      requested = true;
      // A shortcut or status item can open a window before it becomes key. In
      // that case focusing another window or leaving the app can skip its blur.
      app.on("browser-window-focus", onFocus);
      if (options.platform === "darwin") app.on("did-resign-active", dismiss);
    }
    if (ready || !win.webContents.isLoading?.()) {
      ready = true;
      options.reveal(win);
    }
  }

  function dispose() {
    stopWatching();
    clearTimeout(idle);
  }

  // Never queue a separate reveal per click. Dismissing during the first
  // load must also cancel the pending reveal.
  win.once("ready-to-show", () => {
    if (ready) return;
    ready = true;
    if (requested && !options.isQuitting()) options.reveal(win);
  });
  win.on("blur", dismiss);
  win.on("close", (event) => {
    if (options.isQuitting()) return;
    event.preventDefault();
    hide();
  });
  win.on("closed", dispose);

  return { open, hide, isOpen: () => requested, dispose };
}
