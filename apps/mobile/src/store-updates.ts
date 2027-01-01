import { App } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { RAMULUS_URLS } from "@ramulus/core";
import type { MobileUpdateStatus, MobileUpdates } from "@ramulus/workbench-ui";
import type { MobileUpdateOptions } from "./mobile-updates.ts";
import { installedVersion, releaseVersion, storeInfo } from "./update-version.ts";

/** The App Store, TestFlight and Play builds only hand off to a validated store listing. */
export function createStoreUpdates(options: MobileUpdateOptions) {
  const build = releaseVersion(options.buildVersion);
  const listeners = new Set<() => void>();
  let state: MobileUpdateStatus = {
    state: "idle",
    currentVersion: build?.version ?? "",
    channel: build?.channel ?? "stable",
  };
  let pending: Promise<MobileUpdateStatus> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let initial: ReturnType<typeof setTimeout> | undefined;
  let abort: AbortController | undefined;
  let links: string[] = [];
  let disposed = false,
    opening = false;
  let skipped: string | null = null,
    deferred: string | null = null;
  const skipKey = "ramulus.mobile.deferredUpdate";
  try {
    skipped = localStorage.getItem(skipKey);
  } catch {
    /* session only */
  }
  function set(next: MobileUpdateStatus) {
    if (!disposed) {
      state = next;
      for (const listener of listeners) listener();
    }
    return state;
  }
  async function inspect() {
    links = [];
    const ctrl = new AbortController();
    abort = ctrl;
    const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(10000)]);
    const timeout = new Promise<never>((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    );
    let identity = { currentVersion: state.currentVersion, channel: state.channel };
    set({ ...identity, state: "checking" });
    try {
      const native = await Promise.race([App.getInfo().catch(() => null), timeout]);
      const current = installedVersion(options, native?.version);
      if (disposed || options.nightly || !current || current.channel === "nightly") throw Error();
      identity = { currentVersion: current.version, channel: current.channel };
      const response = await fetch(RAMULUS_URLS.channelsManifest, {
        redirect: "error",
        cache: "no-store",
        credentials: "omit",
        signal,
      });
      if (!response.ok) throw Error();
      const info = storeInfo(await response.json(), options.platform, current.channel);
      const release = releaseVersion(info?.version);
      if (!info || !release) throw Error();
      const delta = release.parts.map((part, i) => part - (current.parts[i] ?? 0n)).find((d) => d !== 0n);
      if (!delta || delta < 0n) return set({ ...identity, state: "current", checkedAt: Date.now() });
      if (info.targets.length === 0) throw Error();
      const rollout = await Promise.race([
        options.checkRollout?.({
          component: options.platform,
          platform: options.platform,
          channel: current.channel,
          installed: current.version,
          version: release.version,
        }),
        timeout,
      ]);
      if (rollout === "hold" || disposed) return set({ ...identity, state: "current", checkedAt: Date.now() });
      links = info.targets.map((t) => t.url);
      return set({
        ...identity,
        state: "available",
        checkedAt: Date.now(),
        availableVersion: release.version,
        source: "store",
        releaseSummary: typeof info.summary === "string" ? info.summary.trim().slice(0, 160) : null,
        skipped: skipped === release.version,
        deferred: skipped === release.version || deferred === release.version,
      });
    } catch {
      return set({ ...identity, state: "error", checkedAt: Date.now() });
    } finally {
      abort = undefined;
    }
  }
  function check() {
    if (disposed || opening) return Promise.resolve(state);
    pending ??= inspect().finally(() => {
      pending = undefined;
    });
    return pending;
  }
  function resume() {
    if (disposed || document.hidden || navigator.onLine === false) return;
    if (state.state !== "error" && state.checkedAt && Date.now() - state.checkedAt < 300000) return;
    void check();
  }
  function openWebsite() {
    if (!disposed && state.state === "available" && links[0]) options.openExternal(links[0]);
  }
  return {
    getState: () => state,
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    check,
    defer() {
      if (state.state === "available") {
        deferred = state.availableVersion;
        set({ ...state, deferred: true });
      }
    },
    skip() {
      if (state.state !== "available") return;
      skipped = state.availableVersion;
      try {
        localStorage.setItem(skipKey, skipped);
      } catch {
        /* session only */
      }
      set({ ...state, skipped: true, deferred: true });
    },
    openWebsite,
    async openUpdate() {
      if (opening || disposed || state.state !== "available") return;
      const version = state.availableVersion;
      opening = true;
      try {
        const checked = await inspect();
        if (checked.state !== "available" || checked.availableVersion !== version || disposed) return;
        for (const url of links) {
          if (disposed) return;
          try {
            await Browser.open({ url });
            return;
          } catch {
            /* Try the next approved listing. */
          }
        }
        openWebsite();
      } finally {
        opening = false;
      }
    },
    start() {
      if (disposed || timer !== undefined) return;
      window.addEventListener("ramulus:app-resume", resume);
      window.addEventListener("online", resume);
      initial = setTimeout(resume, 1500);
      timer = setInterval(resume, 21600000);
    },
    dispose() {
      disposed = true;
      abort?.abort();
      clearInterval(timer);
      clearTimeout(initial);
      listeners.clear();
      links = [];
      window.removeEventListener("ramulus:app-resume", resume);
      window.removeEventListener("online", resume);
    },
  } satisfies MobileUpdates & { start(): void; dispose(): void };
}
