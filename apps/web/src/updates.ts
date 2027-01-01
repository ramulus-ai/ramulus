import type { HostedWebRelease, WebUpdateStatus, WebUpdates } from "@ramulus/workbench-ui";

// Earlier clients stored Later permanently. Preserve those choices as skips.
const SKIPPED_BUILD = "ramulus.web.deferredUpdate";
const PAUSED_BUILD = "ramulus.web.pausedUpdate";
const RESUME_CHECK_INTERVAL = 5 * 60 * 1000;
const RETRY_CHECK_INTERVAL = 60 * 1000;
const POLL_INTERVAL = 60 * 60 * 1000;
const RETRY_BACKOFF = [30_000, 120_000, 300_000] as const;
const READ_BUILD_TIMEOUT = 3_000;

interface BuildInfo {
  id: string;
  release: NonNullable<WebUpdateStatus["release"]>;
}

function isOnline(): boolean {
  return typeof navigator === "undefined" || navigator.onLine !== false;
}

function documentShellId(): string {
  return document.querySelector<HTMLMetaElement>('meta[name="ramulus-shell"]')?.content.trim() ?? "";
}

// Keep old, self-hosted and tagged builds working. Never accept a URL from an update.
function hostedRelease(value: unknown): HostedWebRelease | undefined {
  const entry = value as Partial<HostedWebRelease> | null;
  const sha = /^[a-f0-9]{40}$/;
  if (
    !entry ||
    typeof entry.version !== "string" ||
    !/^\d{4}\.\d{2}\.\d{2}\.[1-9]\d{0,5}$/.test(entry.version) ||
    typeof entry.revision !== "string" ||
    !sha.test(entry.revision) ||
    typeof entry.previous !== "string" ||
    !sha.test(entry.previous) ||
    !["quiet", "feature", "important"].includes(entry.level ?? "") ||
    !Array.isArray(entry.notes) ||
    entry.notes.length > 50 ||
    !entry.notes.every((note) =>
      [note?.en, note?.["zh-CN"]].every((s) => typeof s === "string" && s.trim() && s.length <= 160),
    )
  )
    return undefined;
  return entry as HostedWebRelease;
}

export function documentRelease(): HostedWebRelease | undefined {
  const content = document.querySelector<HTMLMetaElement>('meta[name="ramulus-web-release"]')?.content;
  if (!content) return undefined;
  try {
    return hostedRelease(JSON.parse(decodeURIComponent(content)));
  } catch {
    return undefined;
  }
}

// Ask the installed worker itself. The server may already be serving a newer release.
function readBuild(worker: ServiceWorker) {
  return new Promise<BuildInfo>((resolve) => {
    const channel = new MessageChannel();
    const timeout = setTimeout(() => finish(null), READ_BUILD_TIMEOUT);
    function finish(data: { id?: unknown; release?: Partial<NonNullable<WebUpdateStatus["release"]>> } | null) {
      clearTimeout(timeout);
      channel.port1.close();
      const release = data?.release;
      const hosted = hostedRelease(release?.hosted);
      resolve({
        id: typeof data?.id === "string" ? data.id : "",
        release: {
          version: typeof release?.version === "string" ? release.version : "",
          summary: typeof release?.summary === "string" ? release.summary.trim().slice(0, 160) : "",
          important: release?.important === true,
          ...(release?.channel === "stable" || release?.channel === "beta" || release?.channel === "nightly"
            ? { channel: release.channel }
            : {}),
          ...(release?.channel === "nightly" &&
          typeof release.revision === "string" &&
          /^[a-f0-9]{40}$/.test(release.revision)
            ? { revision: release.revision }
            : {}),
          ...(hosted && hosted.version === release?.version && (hosted.level === "important") === release.important
            ? { hosted }
            : {}),
        },
      });
    }
    channel.port1.onmessage = (event) => finish(event.data);
    try {
      worker.postMessage({ type: "ramulus:update-info" }, [channel.port2]);
    } catch {
      finish(null);
    }
  });
}

export function createWebUpdates(
  workers: ServiceWorkerContainer,
  reload: () => void,
  expectedDistribution?: "nightly",
) {
  const listeners = new Set<() => void>();
  const watchedWorkers = new WeakSet<ServiceWorker>();
  let registration: ServiceWorkerRegistration | undefined;
  let controller = workers.controller;
  let candidate: ServiceWorker | undefined;
  let state: WebUpdateStatus = { state: "idle" };
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let pollTimer: ReturnType<typeof setInterval> | undefined;
  let needsRetry = !isOnline();
  let lastCheck = needsRetry ? 0 : Date.now();
  let retryAttempt = 0;
  let canReload: (() => boolean) | undefined;
  let checkRequest = 0;
  let verifiedController: ServiceWorker | undefined;
  let disposed = false;

  function publish(next: WebUpdateStatus) {
    if (disposed) return;
    state = next;
    for (const listener of listeners) listener();
  }

  function clearRetry() {
    if (retryTimer !== undefined) {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    }
  }

  function clearRetryState() {
    needsRetry = false;
    retryAttempt = 0;
    clearRetry();
  }

  function scheduleRetry() {
    if (
      disposed ||
      !needsRetry ||
      retryTimer !== undefined ||
      retryAttempt >= RETRY_BACKOFF.length ||
      document.hidden ||
      !isOnline() ||
      state.state === "applying"
    ) {
      return;
    }
    const delay = RETRY_BACKOFF[retryAttempt++];
    retryTimer = setTimeout(() => {
      retryTimer = undefined;
      checkIfDue(0);
    }, delay);
  }

  function markFailed() {
    if (disposed) return;
    needsRetry = true;
    lastCheck = Date.now();
    scheduleRetry();
  }

  function matchesDistribution(channel?: "stable" | "beta" | "nightly"): boolean {
    return expectedDistribution === "nightly" ? channel === "nightly" : channel !== "nightly";
  }

  function present(worker: ServiceWorker, preloaded?: BuildInfo) {
    if (disposed || candidate === worker) return;
    candidate = worker;
    clearRetryState();
    clearTimeout(deadline);
    canReload = undefined;
    const commit = ({ id, release }: BuildInfo) => {
      if (disposed || candidate !== worker) return;
      if (!matchesDistribution(release.channel)) {
        candidate = undefined;
        clearRetryState();
        publish({ state: "checkFailed" });
        return;
      }
      let skipped = false;
      let paused = false;
      try {
        skipped = !!id && localStorage.getItem(SKIPPED_BUILD) === id;
      } catch {
        // A blocked local store must not prevent a one-tab pause.
      }
      try {
        paused = !!id && sessionStorage.getItem(PAUSED_BUILD) === id;
      } catch {
        // Later can still hide the reminder in memory.
      }
      publish({ state: "ready", release, buildId: id, deferred: paused || skipped, skipped });
    };
    if (preloaded) {
      commit(preloaded);
      return;
    }
    publish({ state: "checking" });
    void readBuild(worker).then(commit);
  }

  function inspect() {
    if (disposed) return;
    if (workers.controller && registration?.waiting) present(registration.waiting);
    else if (candidate?.state === "redundant") {
      candidate = undefined;
      canReload = undefined;
      clearTimeout(deadline);
      publish({ state: "idle" });
    }
  }

  // A restored page may miss both updatefound and controllerchange. Compare the document
  // with the running worker, never with a release fetched from the network.
  async function reconcileController(): Promise<boolean> {
    inspect();
    const previous = controller;
    const current = workers.controller;
    controller = current;
    if (!current || disposed) return true;
    if (current === candidate) {
      if (canReload) finishActivation();
      else if (state.state === "applyFailed") publish({ ...state, state: "ready" });
      return true;
    }
    const settled = () => registration?.waiting || current === candidate || current === verifiedController;
    if (settled()) return true;
    const shellId = documentShellId();
    const changed = previous && previous !== current;
    if (!shellId) {
      if (changed) present(current);
      return true;
    }
    // A manual check needs its own answer even if the initial read is still pending.
    const info = await readBuild(current);
    if (disposed || settled()) return true;
    if (workers.controller !== current) return false;
    if (!matchesDistribution(info.release.channel)) {
      present(current, info);
    } else if (info.id === shellId) verifiedController = current;
    else if (info.id || changed) present(current, info);
    else return false;
    return true;
  }

  function watchInstallation() {
    const worker = registration?.installing;
    if (worker && !watchedWorkers.has(worker)) {
      watchedWorkers.add(worker);
      let installed = worker.state === "installed" || worker.state === "activating" || worker.state === "activated";
      worker.addEventListener("statechange", () => {
        if (disposed) return;
        if (worker.state === "installed" || worker.state === "activating" || worker.state === "activated") {
          installed = true;
          clearRetryState();
        }
        inspect();
        if (worker.state === "redundant" && !installed) {
          markFailed();
        }
        if (candidate || state.state !== "checking") return;
        if (worker.state === "activated" || worker.state === "redundant") {
          clearTimeout(deadline);
          if (worker.state === "activated") {
            clearRetryState();
            lastCheck = Date.now();
            publish({ state: "current" });
          } else {
            publish({ state: "checkFailed" });
          }
        }
      });
    }
    inspect();
  }

  function check() {
    if (disposed || candidate || state.state === "checking") return;
    clearRetry();
    lastCheck = Date.now();
    const request = ++checkRequest;
    const pending = () => !disposed && !candidate && request === checkRequest && state.state === "checking";
    const fail = () => {
      if (!pending()) return;
      checkRequest++;
      clearTimeout(deadline);
      markFailed();
      publish({ state: "checkFailed" });
    };
    publish({ state: "checking" });
    deadline = setTimeout(fail, 30_000);
    const run = async () => {
      // register() can resolve before the browser's implicit update finishes.
      if (!registration) await register();
      if (!pending() || !registration) return;
      await registration.update();
      if (!pending()) return;
      watchInstallation();
      if (!pending() || registration.installing) return;
      const verified = await reconcileController();
      if (!verified) return fail();
      if (!pending() || registration.installing) return;
      clearTimeout(deadline);
      clearRetryState();
      lastCheck = Date.now();
      publish({ state: "current" });
    };
    void run().catch(fail);
  }

  function finishActivation() {
    clearTimeout(deadline);
    const allowed = canReload?.();
    canReload = undefined;
    if (allowed) reload();
    else publish({ ...state, state: "ready" });
  }

  const updates: WebUpdates = {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getState: () => state,
    check,
    defer(buildId = state.buildId) {
      if (disposed || !state.release || state.state === "applying" || state.skipped || state.buildId !== buildId)
        return false;
      try {
        if (buildId) sessionStorage.setItem(PAUSED_BUILD, buildId);
      } catch {
        // The in-memory state is sufficient for this tab.
      }
      publish({ ...state, deferred: true });
      return true;
    },
    skip(buildId) {
      if (disposed || !buildId || !state.release || state.state === "applying" || state.buildId !== buildId)
        return false;
      try {
        localStorage.setItem(SKIPPED_BUILD, buildId);
      } catch {
        return false;
      }
      publish({ ...state, deferred: true, skipped: true });
      return true;
    },
    apply(allowed) {
      if (disposed || !candidate || !state.release || state.state === "applying" || !allowed()) return;
      const requested = candidate;
      inspect();
      if (candidate !== requested) return;
      canReload = allowed;
      publish({ ...state, state: "applying" });
      if (workers.controller === candidate) {
        finishActivation();
        return;
      }
      const settle = () => {
        if (disposed || candidate !== requested || !canReload) return;
        // The browser can switch controllers while this tab is suspended and
        // deliver the timer before controllerchange. Recheck both identities.
        inspect();
        if (candidate !== requested) return;
        if (workers.controller === requested) {
          finishActivation();
          return;
        }
        canReload = undefined;
        publish({ ...state, state: "applyFailed" });
      };
      try {
        deadline = setTimeout(settle, 10_000);
        requested.postMessage({ type: "ramulus:activate-update" });
      } catch {
        clearTimeout(deadline);
        settle();
      }
    },
  };

  function checkIfDue(interval: number) {
    if (disposed || document.hidden || !isOnline() || state.state === "applying") return;
    const wait = needsRetry ? Math.min(interval, RETRY_CHECK_INTERVAL) : interval;
    if (Date.now() - lastCheck < wait) {
      if (needsRetry) scheduleRetry();
      return;
    }
    if (!candidate || !registration) {
      check();
      return;
    }
    // A deferred build can be superseded by an important fix. Keep it usable while checking.
    clearRetry();
    lastCheck = Date.now();
    void registration.update().then(() => {
      if (!disposed && !registration?.installing) clearRetryState();
    }, markFailed);
  }

  function onStorage(event: StorageEvent) {
    if (event.key === SKIPPED_BUILD && state.buildId && event.newValue === state.buildId && !state.skipped) {
      publish({ ...state, deferred: true, skipped: true });
    }
  }

  function resume() {
    if (document.hidden) return;
    if (registration) {
      watchInstallation();
      void reconcileController();
    }
    checkIfDue(RESUME_CHECK_INTERVAL);
  }

  function onPageShow(event: PageTransitionEvent) {
    if (event.persisted) resume();
  }

  function onOffline() {
    clearRetry();
    needsRetry = true;
    lastCheck = 0;
  }

  function onOnline() {
    retryAttempt = 0;
    // Keep the check due if the browser reconnects while this page is hidden.
    if (needsRetry) lastCheck = 0;
    checkIfDue(RESUME_CHECK_INTERVAL);
  }

  let registrationTask: Promise<void> | undefined;
  function register() {
    if (disposed) return Promise.resolve();
    // Install recovery hooks before the first registration attempt, which can itself fail offline.
    if (pollTimer === undefined) {
      document.addEventListener("visibilitychange", resume);
      window.addEventListener("pageshow", onPageShow);
      window.addEventListener("offline", onOffline);
      window.addEventListener("online", onOnline);
      window.addEventListener("storage", onStorage);
      workers.addEventListener("controllerchange", reconcileController);
      const interval = expectedDistribution === "nightly" ? 15 * 60_000 : POLL_INTERVAL;
      pollTimer = setInterval(() => checkIfDue(RESUME_CHECK_INTERVAL), interval);
    }
    registrationTask ??= workers
      .register("/sw.js", { scope: "/", updateViaCache: "none" })
      .then((reg) => {
        if (disposed) return;
        registration = reg;
        reg.addEventListener("updatefound", watchInstallation);
        watchInstallation();
        void reconcileController();
        if (!isOnline()) onOffline();
        else if (needsRetry) checkIfDue(0);
      })
      .catch((error) => {
        registrationTask = undefined;
        markFailed();
        throw error;
      });
    return registrationTask;
  }

  function dispose() {
    disposed = true;
    clearTimeout(deadline);
    clearInterval(pollTimer);
    clearRetry();
    registration?.removeEventListener("updatefound", watchInstallation);
    document.removeEventListener("visibilitychange", resume);
    window.removeEventListener("pageshow", onPageShow);
    window.removeEventListener("offline", onOffline);
    window.removeEventListener("online", onOnline);
    window.removeEventListener("storage", onStorage);
    workers.removeEventListener("controllerchange", reconcileController);
    listeners.clear();
  }

  return { updates, register, dispose };
}
