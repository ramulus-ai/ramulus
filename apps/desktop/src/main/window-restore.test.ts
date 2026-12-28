import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { attachRendererLifecycle } from "./lifecycle.ts";
import { windowRestore } from "./window-restore.ts";
import { newRecord, type WindowRecord } from "./window-session.ts";

function renderer(onLoad: () => void) {
  let finish: (() => void) | undefined;
  return Object.assign(new EventEmitter(), {
    webContents: Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      isLoadingMainFrame: () => finish !== undefined,
      stop: vi.fn(), // Native cancellation is acknowledged separately.
    }),
    isFocused: vi.fn(() => false),
    isDestroyed: () => false,
    show: vi.fn(),
    loadFile: vi.fn(
      (_path: string) =>
        new Promise<void>((resolve) => {
          finish = resolve;
          onLoad();
        }),
    ),
    finish() {
      finish?.();
      finish = undefined;
    },
  });
}

function fixture(count: number, nativeLoads = false, { selectionMs = 0, revealFallbackMs = 0 } = {}) {
  vi.useFakeTimers();
  let selection = selectionMs ? new Promise<void>((resolve) => setTimeout(resolve, selectionMs)) : undefined;
  void selection?.then(() => {
    selection = undefined;
  });
  const records = Array.from({ length: count }, () => newRecord("workbench"));
  const created: { record: WindowRecord; background: boolean }[] = [];
  const windows: ReturnType<typeof renderer>[] = [];
  let peak = 0;
  const paused = vi.fn(() => false);
  const failed = vi.fn();
  const create = vi.fn((record: WindowRecord, background: boolean): ReturnType<typeof renderer> => {
    created.push({ record, background });
    const win = renderer(() => {
      peak = Math.max(peak, windows.filter((w) => w.webContents.isLoadingMainFrame()).length);
    });
    windows.push(win);
    if (nativeLoads) {
      win.on("closed", () => restore.closed(win));
      attachRendererLifecycle(win as never, {
        selection,
        requestReload: (load) => restore.recover(win, load),
        devUrl: null,
        rendererFile: "renderer.html",
        isQuitting: () => false,
        revealFallbackMs,
        log: { warn: vi.fn(), error: vi.fn() },
      }).load();
      win.webContents.on("render-process-gone", () => restore.release(win));
    }
    return win;
  });
  const restore = windowRestore({ create, failed, paused });
  return {
    restore,
    records,
    created,
    windows,
    peak: () => peak,
    create,
    failed,
    paused,
  };
}

afterEach(() => vi.useRealTimers());

it.each([1, 4, 8])("restores the recent target first and starts at most two of %i windows together", (count) => {
  const { restore, created, records, windows } = fixture(count);
  const primary = restore.start(records)!;
  expect(created).toEqual([{ record: records[0], background: false }]);
  vi.advanceTimersByTime(7000);
  expect(created).toHaveLength(1);
  restore.release(primary);
  vi.advanceTimersByTime(0);
  expect(created).toHaveLength(Math.min(3, count));
  for (let i = 1; i < count; i++) {
    expect(created[i]?.background).toBe(true);
    restore.release(windows[i]!);
    vi.advanceTimersByTime(2);
    expect(created.length).toBeLessThanOrEqual(i + 3);
  }
  expect(created.map(({ record }) => record)).toEqual(records);
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["loaded", "loading"])("starts the ready deadline after frontend selection (%s)", async (state) => {
  const { restore, records, windows, created, peak } = fixture(8, true, { selectionMs: 25_000 });
  const primary = restore.start(records)!;
  await vi.advanceTimersByTimeAsync(24_999);
  expect(created).toEqual([{ record: records[0], background: false }]);
  expect(primary.loadFile).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(primary.loadFile).toHaveBeenCalledExactlyOnceWith("renderer.html");
  // No ready IPC. A busy main frame still occupies one slot at the deadline.
  if (state === "loaded") primary.finish();
  vi.advanceTimersByTime(7_999);
  expect(windows).toHaveLength(1);
  vi.advanceTimersByTime(2);
  if (state === "loading") {
    expect(windows).toHaveLength(2);
    primary.finish();
    vi.advanceTimersByTime(500);
  }
  expect(windows).toHaveLength(3);
  for (let i = 1; i < records.length; i++) {
    const win = windows[i]!;
    win.finish();
    restore.release(win);
    vi.advanceTimersByTime(1);
  }
  expect(created.slice(1)).toEqual(records.slice(1).map((record) => ({ record, background: true })));
  expect(peak()).toBe(2);
  expect(vi.getTimerCount()).toBe(0);
});

it("keeps both slots reserved during frontend selection when a crashed window requests recovery", async () => {
  const { restore, records, windows, peak } = fixture(3, true, { selectionMs: 25_000, revealFallbackMs: 4_000 });
  const primary = restore.start(records)!;
  primary.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 11 });
  await vi.advanceTimersByTimeAsync(29_000);
  expect(primary.loadFile).not.toHaveBeenCalled();
  expect(primary.show).not.toHaveBeenCalled();
  expect(peak()).toBe(2);
  const next = windows[1]!;
  next.finish();
  restore.release(next);
  vi.advanceTimersByTime(1);
  expect(primary.loadFile).toHaveBeenCalledExactlyOnceWith("renderer.html");
  vi.advanceTimersByTime(4_000);
  expect(primary.show).toHaveBeenCalledTimes(1);
  expect(peak()).toBe(2);
  restore.cancel();
  expect(vi.getTimerCount()).toBe(0);
});

it("honors an explicit workbench and a primary close during frontend selection", async () => {
  const { restore, records, windows, created, peak } = fixture(4, true, { selectionMs: 25_000 });
  records[0] = { ...newRecord("float"), pinned: true };
  const primary = restore.start(records)!;
  const explicit = restore.takeWorkbench()!;
  explicit.webContents.emit("render-process-gone", {}, { reason: "clean-exit", exitCode: 0 });
  await vi.advanceTimersByTimeAsync(24_999);
  expect(created).toHaveLength(2);
  expect(created[1]).toEqual({ record: records[1], background: false });
  primary.emit("closed");
  expect(windows).toHaveLength(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(primary.loadFile).not.toHaveBeenCalled();
  expect(explicit.loadFile).toHaveBeenCalledTimes(1);
  expect(peak()).toBe(2);
  restore.cancel();
  expect(vi.getTimerCount()).toBe(0);
});

it("counts actual main-frame loads across repeated ready deadlines and drains without ready IPC", () => {
  const { restore, records, created, windows, peak } = fixture(8, true);
  const primary = restore.start(records)!;
  vi.advanceTimersByTime(7999);
  expect(created).toHaveLength(1);
  vi.advanceTimersByTime(24_000);
  expect(created).toHaveLength(2);
  expect(primary.webContents.isLoadingMainFrame()).toBe(true);
  for (let i = 1; i < records.length; i++) {
    windows[i]!.finish();
    vi.advanceTimersByTime(8500);
  }
  primary.finish();
  vi.advanceTimersByTime(1000);
  expect(created.map(({ record }) => record)).toEqual(records);
  expect(peak()).toBe(2);
  expect(primary.webContents.stop).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
});

function crashSecondary() {
  const state = fixture(4, true);
  const { restore, records, windows } = state;
  const primary = restore.start(records)!;
  primary.finish();
  restore.release(primary);
  vi.advanceTimersByTime(0);
  const crashed = windows[1]!;
  crashed.finish();
  crashed.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 11 });
  vi.advanceTimersByTime(199);
  expect(windows).toHaveLength(4);
  expect(crashed.loadFile).toHaveBeenCalledTimes(1);
  return { ...state, crashed };
}

it("charges delayed crash recovery against both loading windows even after the last record opens", () => {
  const { restore, windows, crashed, peak } = crashSecondary();
  vi.advanceTimersByTime(1);
  expect(crashed.listenerCount("focus")).toBe(1);
  vi.advanceTimersByTime(8_500);
  expect(crashed.loadFile).toHaveBeenCalledTimes(1);
  windows[2]!.finish();
  restore.release(windows[2]!);
  vi.advanceTimersByTime(1);
  expect(crashed.loadFile).toHaveBeenCalledTimes(2);
  expect(crashed.loadFile).toHaveBeenLastCalledWith("renderer.html");
  expect(crashed.listenerCount("focus")).toBe(0);
  expect(peak()).toBe(2);
  restore.cancel();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(["focus", "close", "cancel"])("handles %s while a crash reload is waiting for a slot", (action) => {
  const { restore, windows, crashed } = crashSecondary();
  vi.advanceTimersByTime(1);
  if (action === "close") crashed.emit("closed");
  if (action === "cancel") restore.cancel();
  crashed.emit("focus");
  expect(crashed.loadFile).toHaveBeenCalledTimes(action === "focus" ? 2 : 1);
  expect(crashed.listenerCount("focus")).toBe(0);
  restore.release(windows[2]!);
  restore.release(windows[3]!);
  vi.advanceTimersByTime(250);
  expect(crashed.loadFile).toHaveBeenCalledTimes(action === "focus" ? 2 : 1);
  restore.cancel();
  expect(vi.getTimerCount()).toBe(0);
});

it("rechecks parked main frames when a later crash needs a slot", () => {
  const { restore, records, windows, peak } = fixture(3, true);
  const primary = restore.start(records)!;
  primary.finish();
  restore.release(primary);
  vi.advanceTimersByTime(8_001);
  expect(vi.getTimerCount()).toBe(0);
  primary.webContents.emit("render-process-gone", {}, { reason: "crashed", exitCode: 11 });
  vi.advanceTimersByTime(200);
  expect(primary.loadFile).toHaveBeenCalledTimes(1);
  windows[2]!.finish();
  vi.advanceTimersByTime(501);
  expect(primary.loadFile).toHaveBeenCalledTimes(2);
  expect(peak()).toBe(2);
  restore.cancel();
});

it("lets an explicit workbench bypass two slow restores without admitting another background load", () => {
  const { restore, records, created, windows } = fixture(5, true);
  for (let i = 0; i < 3; i++) records[i] = newRecord("float");
  const primary = restore.start(records)!;
  primary.finish();
  restore.release(primary);
  vi.advanceTimersByTime(24_000);
  expect(windows).toHaveLength(3);
  const explicit = restore.takeWorkbench()!;
  expect(created[3]).toEqual({ record: records[3], background: false });
  explicit.finish();
  restore.release(explicit);
  vi.advanceTimersByTime(1000);
  expect(windows).toHaveLength(4);
  restore.closed(windows[1]!);
  expect(created[4]).toEqual({ record: records[4], background: true });
  restore.cancel();
  expect(vi.getTimerCount()).toBe(0);
});

it("waits for a stalled navigation to stop before recycling its slot and retries the same window", () => {
  const { restore, records, windows, peak } = fixture(4, true);
  const primary = restore.start(records)!;
  primary.isFocused.mockReturnValue(true);
  vi.advanceTimersByTime(70_000);
  const slow = windows[1]!;
  expect(primary.webContents.stop).not.toHaveBeenCalled();
  expect(slow.webContents.stop).toHaveBeenCalledTimes(1);
  expect(windows).toHaveLength(2);
  slow.finish();
  vi.advanceTimersByTime(501);
  expect(windows).toHaveLength(3);
  expect(slow.loadFile).toHaveBeenCalledTimes(1);
  for (const index of [2, 3]) {
    const win = windows[index]!;
    win.finish();
    restore.release(win);
    vi.advanceTimersByTime(1);
  }
  expect(windows).toHaveLength(4);
  expect(slow.loadFile).toHaveBeenCalledTimes(2);
  expect(slow.loadFile).toHaveBeenLastCalledWith("renderer.html");
  expect(slow.listenerCount("focus")).toBe(0);
  expect(peak()).toBe(2);
  restore.cancel();
  expect(vi.getTimerCount()).toBe(0);
});

it("gives retried slow windows a longer turn so the same timeout cannot starve them", () => {
  const { restore, records, windows, peak } = fixture(3, true);
  restore.start(records)!.isFocused.mockReturnValue(true);
  for (const index of [1, 2]) {
    vi.advanceTimersByTime(70_000);
    const slow = windows[index]!;
    expect(slow.webContents.stop).toHaveBeenCalledTimes(1);
    slow.finish();
    vi.advanceTimersByTime(501);
  }
  const first = windows[1]!;
  expect(first.loadFile).toHaveBeenCalledTimes(2);
  vi.advanceTimersByTime(70_000);
  expect(first.webContents.stop).toHaveBeenCalledTimes(1);
  first.finish();
  restore.release(first);
  vi.advanceTimersByTime(1);
  expect(windows[2]!.loadFile).toHaveBeenCalledTimes(2);
  expect(peak()).toBe(2);
  restore.cancel();
});

it("activates a deferred window immediately and detaches deferred work on close or shutdown", () => {
  for (const action of ["focus", "close", "cancel"]) {
    const { restore, records, windows } = fixture(5, true);
    const primary = restore.start(records)!;
    primary.isFocused.mockReturnValue(true);
    vi.advanceTimersByTime(70_000);
    const slow = windows[1]!;
    slow.finish();
    vi.advanceTimersByTime(501);
    expect(slow.listenerCount("focus")).toBe(1);
    if (action === "close") restore.closed(slow);
    if (action === "cancel") restore.cancel();
    slow.emit("focus");
    expect(slow.loadFile).toHaveBeenCalledTimes(action === "focus" ? 2 : 1);
    expect(slow.listenerCount("focus")).toBe(0);
    restore.cancel();
    expect(vi.getTimerCount()).toBe(0);
  }
});

it("advances hidden or slow renderers, skips failed opens and stops when quitting", () => {
  const { restore, created, records, create, failed, paused } = fixture(8);
  restore.start(records);
  paused.mockReturnValue(true);
  vi.advanceTimersByTime(8200);
  expect(created).toHaveLength(1);
  paused.mockReturnValue(false);
  create.mockImplementationOnce(() => {
    throw Error("OS refused");
  });
  vi.advanceTimersByTime(400);
  expect(failed).toHaveBeenCalledWith(records[1]);
  expect(created.map(({ record }) => record)).toEqual([records[0], records[2], records[3]]);
  vi.advanceTimersByTime(8100);
  expect(created).toHaveLength(5);
  restore.cancel();
  vi.runAllTimers();
  expect(created).toHaveLength(5);
});

it("claims an explicit workbench only once during a float launch and drains after a crash or close", () => {
  const { restore, created, records, windows } = fixture(4);
  records[0] = { ...newRecord("float"), pinned: true };
  const primary = restore.start(records)!;
  const explicit = restore.takeWorkbench()!;
  expect(explicit).toBe(windows[1]);
  expect(created[1]?.record).toBe(records[1]);
  expect(created[1]?.background).toBe(false);
  restore.release(primary);
  restore.release(primary);
  vi.advanceTimersByTime(1);
  expect(created).toHaveLength(3);
  restore.closed(explicit);
  expect(created.map(({ record }) => record)).toEqual(records);
  restore.cancel();
});

it("attaches a successor during the primary close event before the last-window check", () => {
  const { restore, created, records } = fixture(4);
  restore.closed(restore.start(records)!);
  expect(created).toHaveLength(3);
  restore.cancel();
  expect(vi.getTimerCount()).toBe(0);
});
