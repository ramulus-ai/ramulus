import type { WebContents } from "electron";
import { pendingRendererLoad, queuedRendererLoad } from "./lifecycle.ts";
import type { WindowRecord } from "./window-session.ts";

const MAX_BACKGROUND = 2;
// A missing ready IPC may lift the primary gate, but a navigation still in
// progress occupies its slot. Only preempt a stalled load under contention.
const READY_DEADLINE_MS = 8_000;
const STALLED_LOAD_MS = 60_000;

interface RestoreWindow {
  webContents: Pick<WebContents, "isDestroyed" | "isLoadingMainFrame" | "stop">;
  isFocused(): boolean;
  once(event: "focus", listener: () => void): unknown;
  removeListener(event: "focus", listener: () => void): unknown;
}

export function windowRestore<T extends RestoreWindow>(options: {
  create: (record: WindowRecord, background: boolean) => T;
  failed: (record: WindowRecord) => void;
  paused: () => boolean;
}) {
  const pending = new Map<string, WindowRecord>();
  type Watch = { deadline?: ReturnType<typeof setTimeout>; check?(): void };
  const loading = new Map<T, Watch>();
  const deferred = new Map<T, () => void>();
  let primary: T | undefined;
  let lastProgress = 0;
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function schedule(delay = 0) {
    if ((!pending.size && !deferred.size) || timer !== undefined || primary || loading.size >= MAX_BACKGROUND) return;
    // Yield to the IPC response and to any explicit user actions.
    timer = setTimeout(pump, delay);
    timer.unref?.();
  }

  function forgetDeferred(win: T) {
    const resume = deferred.get(win);
    if (!resume) return;
    deferred.delete(win);
    win.removeListener("focus", resume);
  }

  function release(win: T) {
    forgetDeferred(win);
    const watch = loading.get(win);
    if (!watch) return;
    clearTimeout(watch.deadline);
    loading.delete(win);
    if (primary === win) primary = undefined;
    schedule();
  }

  function defer(win: T, load: () => void, stallAfter = STALLED_LOAD_MS) {
    // Reuse the same window and trusted entry point. Activating the window
    // explicitly takes priority over the remaining background queue.
    const available = !primary && !pending.size && !deferred.size && loading.size < MAX_BACKGROUND;
    const start = () => {
      load();
      waitForReady(win, stallAfter);
    };
    if (win.isFocused() || (available && !options.paused())) return start();
    const resume = () => {
      if (deferred.get(win) !== resume) return;
      forgetDeferred(win);
      start();
    };
    deferred.set(win, resume);
    win.once("focus", resume);
    for (const watch of loading.values()) {
      if (watch.deadline === undefined) watch.check?.();
    }
    schedule();
  }

  function waitForReady(win: T, stallAfter = STALLED_LOAD_MS) {
    let retry: (() => void) | undefined;
    const check = () => {
      if (primary === win) primary = undefined;
      const contents = win.webContents;
      if (contents.isDestroyed()) return release(win);
      if (!contents.isLoadingMainFrame()) {
        release(win);
        // A legitimately slow load must eventually get a long enough turn.
        if (retry) defer(win, retry, stallAfter + STALLED_LOAD_MS);
        return;
      }
      // A delayed crash recovery can arrive after the last window starts.
      // Keep its slot while the main frame loads, but park polling until needed.
      if (!pending.size && !deferred.size && !retry) {
        delete watch.deadline;
        return;
      }
      schedule();
      // A slow primary can use one slot indefinitely. If both slots stall,
      // stop an unfocused navigation before yielding its slot, then retry it
      // behind the waiting windows. A stop can settle asynchronously.
      if (
        !retry &&
        Date.now() - lastProgress >= stallAfter &&
        loading.size >= MAX_BACKGROUND &&
        !options.paused() &&
        !win.isFocused()
      ) {
        retry = pendingRendererLoad(win);
        if (retry) {
          lastProgress = Date.now();
          contents.stop();
        }
      }
      if (loading.has(win)) arm(500);
    };
    const watch: Watch = {};
    loading.set(win, watch);
    function arm(delay: number) {
      watch.deadline = setTimeout(check, delay);
      watch.deadline.unref?.();
    }
    // Reserve the slot immediately. Before navigation, an idle main frame
    // cannot distinguish a queued load from a finished one.
    const start = () => {
      if (loading.get(win) !== watch) return;
      lastProgress = Date.now();
      watch.check = check;
      arm(READY_DEADLINE_MS);
    };
    const queued = queuedRendererLoad(win);
    if (queued) void queued.then(start);
    else start();
  }

  function open(record: WindowRecord, background: boolean) {
    pending.delete(record.id);
    try {
      const win = options.create(record, background);
      if (background || pending.size || loading.size || deferred.size) waitForReady(win);
      return win;
    } catch {
      options.failed(record);
      return undefined;
    }
  }

  function pump() {
    clearTimeout(timer);
    timer = undefined;
    if (options.paused()) {
      schedule(250);
      return;
    }
    for (const record of pending.values()) {
      if (primary || loading.size >= MAX_BACKGROUND) break;
      open(record, true);
    }
    for (const resume of deferred.values()) {
      if (primary || loading.size >= MAX_BACKGROUND) break;
      resume();
    }
  }

  return {
    start(records: WindowRecord[]) {
      for (const record of records) pending.set(record.id, record);
      for (const record of pending.values()) {
        const win = open(record, false);
        if (win) {
          if (pending.size) primary = win;
          return win;
        }
      }
    },
    // A deep link during restoration of a float should use the existing
    // workbench and its saved tabs instead of opening a duplicate.
    takeWorkbench() {
      for (const record of pending.values()) {
        if (record.kind === "workbench") {
          const win = open(record, false);
          if (win) return win;
        }
      }
    },
    release(win: T) {
      // A clean renderer exit leaves the initial request queued. A crash
      // cancels that request before scheduling recovery.
      if (!queuedRendererLoad(win)) release(win);
    },
    recover(win: T, load: () => void) {
      if (cancelled || win.webContents.isDestroyed() || deferred.has(win)) return;
      // A dev retry can still own its slot. A crashed renderer released it
      // on process exit and must compete with the remaining background loads.
      if (loading.has(win)) load();
      else defer(win, load);
    },
    closed(win: T) {
      release(win);
      // Attach another window before the main process checks for last close.
      if (timer !== undefined) pump();
    },
    cancel() {
      cancelled = true;
      clearTimeout(timer);
      timer = undefined;
      pending.clear();
      for (const win of deferred.keys()) forgetDeferred(win);
      primary = undefined;
      for (const watch of loading.values()) clearTimeout(watch.deadline);
      loading.clear();
    },
  };
}
