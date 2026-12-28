import { afterEach, expect, it, vi } from "vitest";
import { BUCKET_ROOT, changeDraftLayout, draftBucket, isBucketKey } from "./draft-buckets.ts";
import { DebouncedDraftWriter, editDraft, loadPersistedDrafts, loadPersistedDraftTokens } from "./draft-store.ts";

const base = "isolated";
const key = `${base}.drafts`;
const seed = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`draft-${i}`, String(i).padStart(2048, "松")]));
const raw = JSON.stringify(seed);
const target = "draft-250";
const bucket = `${key}.v1.${draftBucket(target)}`;
const token = { kind: "file" as const, ref: "a", label: "a" };
const snapshot = () => loadPersistedDrafts(base);
function start() {
  localStorage.setItem(key, raw);
  expect(changeDraftLayout(localStorage, key, "buckets")).toBe(true);
  expect(localStorage.getItem(key)).toBe(BUCKET_ROOT);
}
function track(storage: Storage, custom?: (k: string, v: string) => void) {
  const getItem = vi.fn((k: string) => storage.getItem(k));
  const setItem = vi.fn(custom ?? ((k: string, v: string) => storage.setItem(k, v)));
  const probe = { getItem, setItem, removeItem: (k: string) => storage.removeItem(k) } as unknown as Storage;
  return { probe, getItem, setItem };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  localStorage.clear();
});

it("writes only one bucket for the first edit after reopening and restores the old layout on request", () => {
  start();
  const writer = new DebouncedDraftWriter(base);
  const text = editDraft(snapshot(), target, "draft");
  const { probe, getItem, setItem } = track(localStorage);
  vi.stubGlobal("localStorage", probe);
  writer.schedule(text);
  expect(writer.flush()).toBe(true);
  expect(setItem).toHaveBeenCalledTimes(1);
  expect(setItem.mock.calls[0]?.[0]).toBe(bucket);
  expect(setItem.mock.calls[0]?.[1].length).toBeLessThan(65536);
  expect(new Set(getItem.mock.calls.map(([k]) => k))).toEqual(
    new Set([key, bucket, `${base}.materials`, `${base}.draftTokens`]),
  );
  vi.unstubAllGlobals();
  expect(snapshot()).toEqual(text);
  expect(changeDraftLayout(localStorage, key, "buckets")).toBe(false);
  expect(changeDraftLayout(localStorage, key, "single")).toBe(true);
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual(text);
  expect(localStorage.length).toBe(1);
});

it("avoids reading an entire shared collection after an edit was undone", () => {
  localStorage.setItem(key, raw);
  const writer = new DebouncedDraftWriter(base);
  const { probe, getItem, setItem } = track(localStorage);
  vi.stubGlobal("localStorage", probe);
  writer.schedule(editDraft(seed, target, "undone"));
  writer.schedule({ ...seed });
  expect(writer.flush()).toBe(true);
  expect(getItem).not.toHaveBeenCalled();
  expect(setItem).not.toHaveBeenCalled();
});

it.each(["quota", "dropped", "race", "commit"])(
  "keeps the original until the staged values and source match (%s)",
  (failure) => {
    localStorage.setItem(key, raw);
    const peer = JSON.stringify({ ...seed, peer: "latest" });
    const { probe } = track(localStorage, (k, v) => {
      if (k === bucket) {
        if (failure === "quota") throw new DOMException("full", "QuotaExceededError");
        if (failure === "dropped") return;
        if (failure === "race") localStorage.setItem(key, peer);
      }
      if (failure === "commit" && k === key) return;
      localStorage.setItem(k, v);
    });
    const move = () => changeDraftLayout(probe, key, "buckets");
    if (failure === "quota") expect(move).toThrow("full");
    else expect(move()).toBe(false);
    expect(localStorage.getItem(key)).toBe(failure === "race" ? peer : raw);
    expect(localStorage.length).toBe(1);
    expect(changeDraftLayout(localStorage, key, "buckets")).toBe(true);
    expect(snapshot()).toEqual(JSON.parse(failure === "race" ? peer : raw));
  },
);

it("replaces abandoned staging keys and keeps buckets authoritative during rollback failure", () => {
  localStorage.setItem(bucket, JSON.stringify({ [target]: "abandoned" }));
  start();
  expect(snapshot()).toEqual(seed);
  const { probe } = track(localStorage, () => {
    throw new Error("quota");
  });
  expect(() => changeDraftLayout(probe, key, "single")).toThrow("quota");
  expect(snapshot()).toEqual(seed);
  expect(changeDraftLayout(localStorage, key, "single")).toBe(true);
  expect(snapshot()).toEqual(seed);
});

it("merges edits sharing a bucket, keeps special keys, and refuses a stale deletion after a peer change", () => {
  start();
  const neighbor = Object.keys(seed).find((k) => k !== target && draftBucket(k) === draftBucket(target))!;
  expect(neighbor).toBeTruthy();
  const a = new DebouncedDraftWriter(base);
  const b = new DebouncedDraftWriter(base);
  const text = editDraft(seed, target, "winner");
  a.schedule(text);
  expect(a.flush()).toBe(true);
  const other = editDraft(editDraft(editDraft(seed, neighbor, "neighbor"), "__proto__", "reserved"), target, "");
  b.schedule(other);
  expect(b.flush()).toBe(false);
  expect(snapshot()).toEqual({ ...other, [target]: "winner" });
  a.schedule(editDraft(text, target, ""));
  expect(a.flush()).toBe(true);
  expect(b.flush()).toBe(true);
  expect(snapshot()[target]).toBeUndefined();
  const empty = new DebouncedDraftWriter(base);
  empty.schedule({});
  expect(empty.flush()).toBe(true);
  expect(snapshot()).toEqual({});
  expect(changeDraftLayout(localStorage, key, "single")).toBe(true);
  expect(snapshot()).toEqual({});
  expect(localStorage.length).toBe(1);
});

it("rolls back metadata and earlier buckets on partial failure and retries the same content", () => {
  start();
  const writer = new DebouncedDraftWriter(base);
  const text = editDraft(editDraft(seed, "first", "first"), target, "last");
  const tokens = { [target]: [token] };
  let writes = 0;
  const storage = localStorage;
  const { probe } = track(storage, (k, v) => {
    if (isBucketKey(key, k) && ++writes === 2) throw new Error("quota");
    storage.setItem(k, v);
  });
  vi.stubGlobal("localStorage", probe);
  writer.schedule(text, tokens);
  expect(writer.flush()).toBe(false);
  expect(snapshot()).toEqual(seed);
  expect(loadPersistedDraftTokens(base)).toEqual({});
  expect(writer.flush()).toBe(true);
  expect(snapshot()).toEqual(text);
  expect(loadPersistedDraftTokens(base)).toEqual(tokens);
});

it("ignores unchanged staging events while remembering a peer edit followed by a clear", () => {
  localStorage.setItem(key, raw);
  const writer = new DebouncedDraftWriter(base);
  writer.schedule(editDraft(seed, target, "local"));
  expect(changeDraftLayout(localStorage, key, "buckets")).toBe(true);
  const value = localStorage.getItem(bucket);
  writer.observeStorageChange(new StorageEvent("storage", { key: bucket, newValue: value }));
  writer.observeStorageChange(new StorageEvent("storage", { key, oldValue: raw, newValue: BUCKET_ROOT }));
  expect(writer.flush()).toBe(true);
  const k = `${key}.v1.${draftBucket("missing")}`;
  const peer = JSON.stringify({ missing: "peer" });
  writer.schedule({ ...snapshot(), missing: "stale" });
  writer.observeStorageChange(new StorageEvent("storage", { key: k, newValue: peer }));
  writer.observeStorageChange(new StorageEvent("storage", { key: k, oldValue: peer }));
  expect(writer.flush()).toBe(false);
  expect(snapshot().missing).toBeUndefined();
});

it("leaves the default and small collections in their compatible layout", () => {
  localStorage.setItem(key, '{"a":"test"}');
  expect(changeDraftLayout(localStorage, key, "buckets")).toBe(false);
  const writer = new DebouncedDraftWriter(base);
  writer.schedule(seed);
  expect(writer.flush()).toBe(true);
  expect(localStorage.getItem(key)).toBe(raw);
  expect(isBucketKey(key, `${key}.v1.001`)).toBe(false);
  expect(isBucketKey(key, `${key}.v1.64`)).toBe(false);
});
