import type { WebAppInstallation, WebAppInstallState } from "@ramulus/workbench-ui";

type InstallEvent = Event & {
  prompt(): Promise<{ outcome: "accepted" | "dismissed" }>;
};

export function createWebAppInstallation(win: Window): WebAppInstallation {
  const displayMode = win.matchMedia(
    "(display-mode: standalone), (display-mode: minimal-ui), (display-mode: window-controls-overlay)",
  );
  const navigator = win.navigator as Navigator & { standalone?: boolean };
  const listeners = new Set<() => void>();
  let deferred: InstallEvent | null = null;
  let installing = false;
  const isAppWindow = () => displayMode.matches || navigator.standalone === true;
  let installed = isAppWindow();

  const getState = (): WebAppInstallState => {
    if (installed) return "installed";
    if (!win.isSecureContext) return "insecure";
    if (installing) return "prompting";
    return deferred ? "ready" : "manual";
  };
  const publish = () => {
    for (const listener of listeners) listener();
  };
  win.addEventListener("beforeinstallprompt", (event) => {
    const candidate = event as InstallEvent;
    if (typeof candidate.prompt !== "function" || getState() === "installed") return;
    // Keep the browser's own entry available, while retaining its prompt for an in-app click.
    deferred = candidate;
    publish();
  });
  win.addEventListener("appinstalled", () => {
    deferred = null;
    installed = true;
    publish();
  });
  displayMode.addEventListener("change", () => {
    // Requesting full screen changes display-mode even within an installed app window.
    if (!installed && isAppWindow()) {
      installed = true;
      publish();
    }
  });

  return {
    getState,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async prompt() {
      if (!deferred || getState() !== "ready") return;
      const event = deferred;
      deferred = null;
      installing = true;
      publish();
      try {
        const result = await event.prompt();
        if (result?.outcome === "accepted") installed = true;
      } finally {
        installing = false;
        publish();
      }
    },
  };
}
