import type { Locale } from "@ramulus/i18n/runtime";
import type { DesktopShellPreferences, DesktopUpdateStatus } from "@ramulus/workbench-ui";
import { DESKTOP_MISC_COPY, normalizeDesktopLocale } from "./i18n.ts";

type UpdatePolicy = Pick<DesktopShellPreferences, "updateChannel" | "updateMode" | "updatePausedUntil">;

const HOUR = 60 * 60 * 1000;
const STARTUP_DELAY = 60_000;
const NORMAL_NOTICE_DELAY = 24 * HOUR;

export interface DesktopUpdateHistory {
  checkedAt?: number;
  ready?: { key: string; at: number };
  dismissed?: string;
}

export interface ElectronAutoUpdaterLike {
  channel?: string | null;
  allowPrerelease?: boolean;
  allowDowngrade?: boolean;
  autoDownload?: boolean;
  autoInstallOnAppQuit?: boolean;
  autoRunAppAfterInstall?: boolean;
  on(event: string, listener: (...args: unknown[]) => void): void;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

export interface DesktopUpdaterOptions {
  isPackaged: boolean;
  hasUpdateFeed?: boolean;
  currentVersion: string;
  initialPolicy?: UpdatePolicy;
  platform?: NodeJS.Platform;
  history?: DesktopUpdateHistory;
  saveHistory?: (history: DesktopUpdateHistory) => void;
  getLocale?: () => Locale;
  onStatusChange?: (status: DesktopUpdateStatus) => void;
  onBeforeInstall?: () => void;
  onInstallFailed?: () => void;
  loadAutoUpdater?: () => Promise<ElectronAutoUpdaterLike | null>;
}

async function loadAutoUpdater(): Promise<ElectronAutoUpdaterLike> {
  const { autoUpdater } = await import("electron-updater");
  return autoUpdater;
}

export function createDesktopUpdaterController(options: DesktopUpdaterOptions) {
  const copy = () => DESKTOP_MISC_COPY[normalizeDesktopLocale(options.getLocale?.())];
  const history = { ...options.history };
  const currentVersion = options.currentVersion || "0.0.0";
  const canUpdate = options.isPackaged && options.hasUpdateFeed !== false;
  const platform = options.platform ?? process.platform;
  let policy = options.initialPolicy ?? { updateChannel: "stable" };
  let state: DesktopUpdateStatus = {
    state: canUpdate ? "idle" : "unsupported",
    currentVersion,
    channel: policy.updateChannel,
    message: canUpdate ? null : options.isPackaged ? copy().updaterUnconfigured : copy().updaterUnpackaged,
  };
  let updater: ElectronAutoUpdaterLike | null = null;
  let updaterPromise: Promise<ElectronAutoUpdaterLike | null> | undefined;
  let work: Promise<DesktopUpdateStatus> | null = null;
  let checkingChannel: UpdatePolicy["updateChannel"] | undefined;
  let manualRequest = false;
  let installing = false;
  let startedAt: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const pausedUntil = () => policy.updatePausedUntil ?? 0;
  const mode = () => policy.updateMode ?? "auto";
  const autoInstall = () => mode() === "auto" && pausedUntil() <= Date.now();
  const candidateKey = () => `${state.channel}:${state.availableVersion}`;
  const noticeAt = () => {
    if (state.state !== "downloaded" || history.dismissed === `${candidateKey()}:${state.urgency}`) return Infinity;
    if (state.urgency === "important") return 0;
    if (mode() === "manual") return Infinity;
    return Math.max(pausedUntil(), (history.ready?.at ?? Date.now()) + NORMAL_NOTICE_DELAY);
  };

  function status(): DesktopUpdateStatus {
    return { ...state, shouldNotify: noticeAt() <= Date.now() };
  }

  function publish(): void {
    try {
      options.onStatusChange?.(status());
    } catch {
      // The renderer or tray can disappear while an update is running.
    }
    schedule();
  }

  function setStatus(nextState: DesktopUpdateStatus["state"], fields?: Partial<DesktopUpdateStatus>): void {
    state = { state: nextState, currentVersion, channel: policy.updateChannel, ...fields };
    publish();
  }

  function reportError(error: unknown): void {
    if (installing) {
      installing = false;
      options.onInstallFailed?.();
    }
    if (checkingChannel && checkingChannel !== policy.updateChannel) return;
    const code = error && typeof error === "object" && "code" in error ? error.code : null;
    if (code === "ERR_UPDATER_NO_PUBLISHED_VERSIONS" || code === "ERR_XML_MISSED_ELEMENT") {
      setStatus("not_available");
    } else {
      const message = (error instanceof Error ? error.message : copy().updaterCheckFailed).replace(/\s+/g, " ").trim();
      setStatus("error", { message: message.slice(0, 240) || copy().updaterCheckFailed });
    }
  }

  function nextCheck(): number {
    if (startedAt === undefined || mode() === "manual" || work || installing || state.state === "unsupported")
      return Infinity;
    const interval = (policy.updateChannel === "beta" ? 6 : 12) * HOUR;
    return Math.max(startedAt + STARTUP_DELAY, (history.checkedAt ?? 0) + interval, pausedUntil());
  }

  function schedule(): void {
    clearTimeout(timer);
    if (startedAt === undefined) return;
    const now = Date.now();
    const checkAt = nextCheck();
    const reminder = noticeAt();
    const at = Math.min(checkAt, reminder > now ? reminder : Infinity);
    if (!Number.isFinite(at)) return;
    timer = setTimeout(
      () => {
        if (nextCheck() <= Date.now()) void check(false);
        else setStatus(state.state, state);
      },
      Math.max(at - now, 0),
    );
    timer.unref();
  }

  function bind(autoUpdater: ElectronAutoUpdaterLike): ElectronAutoUpdaterLike {
    updater = autoUpdater;
    updater.autoDownload = false;
    // Read the current policy on quit. On macOS this also keeps downloads out of native staging until install.
    updater.autoInstallOnAppQuit = false;
    updater.on("update-available", (raw) => {
      const info = raw as { version?: string; releaseName?: string; ramulusSummary?: string } | null;
      if (checkingChannel !== policy.updateChannel || typeof info?.version !== "string") return;
      setStatus("available", {
        availableVersion: info.version,
        ...(typeof info.ramulusSummary === "string"
          ? { releaseSummary: info.ramulusSummary.trim().slice(0, 160) }
          : {}),
        urgency:
          typeof info.releaseName === "string" && info.releaseName.startsWith("[important] ") ? "important" : "normal",
      });
    });
    updater.on("download-progress", (raw) => {
      if (checkingChannel !== policy.updateChannel || !state.availableVersion) return;
      const percent = (raw as { percent?: number } | null)?.percent;
      if (typeof percent !== "number" || !Number.isFinite(percent)) return;
      const progressPercent = Math.max(0, Math.min(100, Math.round(percent)));
      if (state.state !== "downloading" || progressPercent !== state.progressPercent) {
        setStatus("downloading", { ...state, state: "downloading", progressPercent });
      }
    });
    updater.on("error", (error) => {
      // An in-flight check/download reports its rejection below. Native install errors arrive separately.
      if (!work || installing) reportError(error);
    });
    return updater;
  }

  async function check(manual = true): Promise<DesktopUpdateStatus> {
    if (!canUpdate) return status();
    if (work) {
      if (checkingChannel === policy.updateChannel) manualRequest ||= manual;
      else if (manual) {
        await work;
        return check();
      }
      return work;
    }
    if (installing) return status();
    manualRequest = manual;
    checkingChannel = policy.updateChannel;
    history.checkedAt = Date.now();
    options.saveHistory?.(history);

    work = (async () => {
      try {
        updaterPromise ??= (options.loadAutoUpdater ?? loadAutoUpdater)().then((loaded) => loaded && bind(loaded));
        const loaded = await updaterPromise;
        if (!loaded) {
          setStatus("unsupported", { message: copy().updaterUnconfigured });
          return status();
        }
        if (checkingChannel !== policy.updateChannel) return status();
        // GitHubProvider filters the release feed by channel before it reads a manifest.
        loaded.channel = policy.updateChannel === "beta" ? "beta" : "latest";
        loaded.allowPrerelease = policy.updateChannel === "beta";
        loaded.allowDowngrade = false;
        setStatus("checking");
        const result = await loaded.checkForUpdates();
        if (checkingChannel !== policy.updateChannel) return status();
        if (result === null) {
          setStatus("unsupported", { message: copy().updaterUnconfigured });
        } else if (state.state !== "available") {
          setStatus("not_available");
        } else if (manualRequest || (mode() !== "manual" && pausedUntil() <= Date.now())) {
          setStatus("downloading", { ...state, state: "downloading", progressPercent: 0 });
          await loaded.downloadUpdate();
          if (checkingChannel !== policy.updateChannel || !state.availableVersion) return status();
          const key = candidateKey();
          if (history.ready?.key !== key) {
            history.ready = { key, at: Date.now() };
            options.saveHistory?.(history);
          }
          setStatus("downloaded", { ...state, state: "downloaded", progressPercent: 100 });
        }
      } catch (error) {
        reportError(error);
      }
      return status();
    })().finally(() => {
      work = null;
      checkingChannel = undefined;
      manualRequest = false;
      schedule();
    });
    return work;
  }

  function install(relaunch: boolean): boolean {
    if (!updater || state.state !== "downloaded" || work || installing) return false;
    try {
      installing = true;
      updater.autoRunAppAfterInstall = relaunch;
      options.onBeforeInstall?.();
      updater.quitAndInstall(platform === "win32", relaunch);
      return installing;
    } catch (error) {
      reportError(error);
      return false;
    }
  }

  return {
    status,
    check: () => check(),
    start() {
      if (!canUpdate || startedAt !== undefined) return;
      startedAt = Date.now();
      schedule();
    },
    stop() {
      startedAt = undefined;
      clearTimeout(timer);
    },
    setPolicy(next: UpdatePolicy) {
      const channelChanged = next.updateChannel !== policy.updateChannel;
      policy = next;
      if (channelChanged && state.state !== "unsupported") setStatus("idle");
      else setStatus(state.state, { ...state, channel: next.updateChannel });
    },
    dismiss() {
      if (state.state !== "downloaded") return status();
      history.dismissed = `${candidateKey()}:${state.urgency}`;
      options.saveHistory?.(history);
      publish();
      return status();
    },
    install: () => install(true),
    installOnQuit(): boolean {
      return autoInstall() && install(false);
    },
  };
}
