import { afterEach, expect, it, vi } from "vitest";
import { saveSharedDraft } from "./draft-handoff.ts";
import { DebouncedDraftWriter, editDraft } from "./draft-store.ts";

const key = "window.drafts.handoff";

// IndexedDB can already contain a completed receipt while a different
// renderer is still returning the previous localStorage value.
function receipts(token?: string, age = 0) {
  const close = vi.fn();
  const put = vi.fn();
  const read = vi.fn(() => ({ result: token ? { token, at: Date.now() - age } : undefined }));
  const request = {
    onsuccess: () => {},
    result: {
      close,
      transaction: () => {
        const tx = { objectStore: () => ({ get: read, put }), oncomplete: () => {} };
        void Promise.resolve().then(() => tx.oncomplete());
        return tx;
      },
    },
  };
  vi.stubGlobal("indexedDB", {
    open: () => {
      void Promise.resolve().then(() => request.onsuccess());
      return request;
    },
  });
  return { put, close, read };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it("skips locks and handoffs for undone edits and ignores an already queued save", async () => {
  vi.useFakeTimers();
  const { read, put } = receipts();
  let grant: (() => Promise<void>) | undefined;
  const request = vi.fn(async (_: string, save: () => Promise<void>) => {
    grant = save;
  });
  vi.stubGlobal("navigator", { locks: { request } });
  const seed = { one: "original" };
  localStorage.setItem("window.drafts", JSON.stringify(seed));
  const writer = new DebouncedDraftWriter("window", 300, false, seed);
  const notify = vi.fn();
  const unsubscribe = writer.observeSave(notify);
  const pending = editDraft(seed, "one", "pending");
  writer.schedule(pending);
  await vi.advanceTimersByTimeAsync(300);
  expect(request).toHaveBeenCalledOnce();
  writer.schedule(editDraft(pending, "one", "original"));
  await grant?.();
  await vi.advanceTimersByTimeAsync(300);
  expect(request).toHaveBeenCalledOnce();
  expect(read).not.toHaveBeenCalled();
  expect(put).not.toHaveBeenCalled();
  expect(localStorage.getItem("window.drafts")).toBe(JSON.stringify(seed));
  // A synchronous undo also succeeds when storage becomes inaccessible.
  vi.stubGlobal("localStorage", undefined);
  writer.schedule({ ...seed });
  expect(writer.flush()).toBe(true);
  expect(notify).not.toHaveBeenCalled();
  unsubscribe();
});

it("defers the merge until an earlier writer's independent edit has reached this window", async () => {
  vi.useFakeTimers();
  const { put, close, read } = receipts("other");
  let lock: Promise<unknown> | undefined;
  vi.stubGlobal("navigator", {
    locks: {
      request: (_: string, save: () => Promise<void>) => {
        lock = save();
        return lock;
      },
    },
  });
  const writer = new DebouncedDraftWriter("window");
  writer.schedule({ mine: "local draft" });
  await vi.advanceTimersByTimeAsync(300);
  expect(read).toHaveBeenCalledWith(key);
  expect(localStorage.getItem("window.drafts")).toBeNull();
  localStorage.setItem("window.drafts", JSON.stringify({ theirs: "peer draft" }));
  window.dispatchEvent(new StorageEvent("storage", { key: "window.drafts" }));
  expect(put).not.toHaveBeenCalled();
  localStorage.setItem(key, "other");
  window.dispatchEvent(new StorageEvent("storage", { key }));
  await lock;
  expect(JSON.parse(localStorage.getItem("window.drafts") ?? "{}")).toEqual({
    theirs: "peer draft",
    mine: "local draft",
  });
  expect(put).toHaveBeenCalledExactlyOnceWith({ token: localStorage.getItem(key), at: Date.now() }, key);
  expect(localStorage.getItem(key)).not.toBe("other");
  expect(close).toHaveBeenCalledOnce();
});

it("keeps an unconfirmed edit pending on timeout and releases the listener", async () => {
  vi.useFakeTimers();
  const { close, put } = receipts("later");
  const save = vi.fn(() => true);
  const task = saveSharedDraft(localStorage, key, save);
  await vi.advanceTimersByTimeAsync(2100);
  await task;
  localStorage.setItem(key, "later");
  window.dispatchEvent(new StorageEvent("storage", { key }));
  expect(save).not.toHaveBeenCalled();
  expect(put).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it("ignores expired receipts and never announces a failed or superseded save", async () => {
  const { close, put } = receipts("old", 3000);
  const save = vi.fn(() => false);
  await saveSharedDraft(localStorage, key, save);
  expect(save).toHaveBeenCalledOnce();
  expect(put).not.toHaveBeenCalled();
  expect(localStorage.getItem(key)).toBeNull();
  expect(close).toHaveBeenCalledOnce();
});

it("retains the original save when the browser denies the handoff database", async () => {
  vi.stubGlobal("indexedDB", {
    open: () => {
      throw new DOMException("unavailable", "SecurityError");
    },
  });
  const save = vi.fn(() => true);
  await saveSharedDraft(localStorage, key, save);
  expect(save).toHaveBeenCalledOnce();
  expect(localStorage.getItem(key)).toBeNull();
});

it("never repeats a completed write when the marker exceeds quota", async () => {
  const { close, put } = receipts();
  const save = vi.fn(() => true);
  const storage = {
    ...localStorage,
    setItem: () => {
      throw new DOMException("full", "QuotaExceededError");
    },
  };
  await saveSharedDraft(storage, key, save);
  expect(save).toHaveBeenCalledOnce();
  expect(put).not.toHaveBeenCalled();
  expect(close).toHaveBeenCalledOnce();
});

it("offers a coordinated retry after an unconfirmed handoff without losing the latest edit", async () => {
  vi.useFakeTimers();
  const { read } = receipts("pending");
  const request = vi.fn((_name: string, save: () => Promise<void>) => save());
  vi.stubGlobal("navigator", { locks: { request } });
  const writer = new DebouncedDraftWriter("window");
  const notify = vi.fn();
  const dispose = writer.observeSave(notify);
  writer.schedule({ one: "first" });
  await vi.advanceTimersByTimeAsync(2400);
  expect(notify.mock.calls).toEqual([["unconfirmed"]]);
  expect(localStorage.getItem("window.drafts")).toBeNull();
  writer.schedule({ one: "second" });
  localStorage.setItem(key, "pending");
  writer.retrySave();
  await vi.advanceTimersByTimeAsync(330);
  expect(read).toHaveBeenCalledTimes(2);
  expect(request).toHaveBeenCalledTimes(2);
  expect(notify.mock.calls).toEqual([["unconfirmed"], ["saved"]]);
  expect(localStorage.getItem("window.drafts")).toBe(JSON.stringify({ one: "second" }));
  dispose();
  writer.retrySave();
  await vi.advanceTimersByTimeAsync(330);
  expect(request).toHaveBeenCalledTimes(2);
});
