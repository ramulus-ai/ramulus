import { afterEach, describe, expect, it, vi } from "vitest";
import { windowReportChanged } from "../shell/desktop-windows.tsx";
import {
  DebouncedDraftWriter,
  editDraft,
  loadPersistedDrafts,
  loadPersistedDraftTokens,
  loadPersistedMaterials,
} from "./draft-store.ts";
import { composerOf, createUiStore, type UiState } from "./ui-store.ts";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("desktop draft reporting", () => {
  it.each(["constructor", "__proto__", "toString"])("distinguishes target %s from a missing entry", (target) => {
    const key = "fields";
    const writer = new DebouncedDraftWriter(key);
    const text = editDraft({}, target, "message");
    const tokens = { [target]: [{ kind: "file" as const, ref: "path", label: "file" }] };
    writer.schedule(text);
    expect(writer.flush()).toBe(true);
    writer.schedule(text, tokens);
    expect(writer.flush()).toBe(true);
    expect(loadPersistedDrafts(key)).toEqual(text);
    expect(loadPersistedDraftTokens(key)).toEqual(tokens);
    const fresh = new DebouncedDraftWriter(key);
    fresh.schedule({}, {});
    expect(fresh.flush()).toBe(true);
    expect(localStorage.getItem("fields.drafts")).toBeNull();
    expect(localStorage.getItem("fields.draftTokens")).toBeNull();
  });

  it.each(["first", 'field,"with\\escapes":\t🍊', "last"])(
    "re-encodes just %s on consecutive edits without changing the persisted JSON format",
    (target) => {
      const key = "large.drafts";
      let drafts: Record<string, string> = {
        first: "start",
        other: `A,"last":"fake","first":"not a key",${JSON.stringify(target)}`.repeat(2048),
        'field,"with\\escapes":\t🍊': "middle",
        last: "end",
      };
      localStorage.setItem(key, JSON.stringify(drafts));
      const writer = new DebouncedDraftWriter("large");
      drafts = editDraft(drafts, target, "prepare");
      writer.schedule(drafts);
      expect(writer.flush()).toBe(true);
      for (const text of ['before","other":"after', "\t\r\n🪵", "\ud800", "\\", "松".repeat(2048)]) {
        drafts = editDraft(drafts, target, text);
        const parse = vi.spyOn(JSON, "parse");
        const encode = vi.spyOn(JSON, "stringify");
        let ok: boolean;
        let parsedLarge = false;
        let encodedFields = 0;
        try {
          writer.schedule(drafts);
          ok = writer.flush();
          parsedLarge = parse.mock.calls.some(([input]) => input.length > 65536);
          encodedFields = encode.mock.calls.filter(([input]) => input === text).length;
          expect(encode.mock.calls.some(([input]) => typeof input === "object" && input?.other)).toBe(false);
        } finally {
          parse.mockRestore();
          encode.mockRestore();
        }
        expect(ok).toBe(true);
        expect(parsedLarge).toBe(false);
        expect(encodedFields).toBe(1);
        expect(localStorage.getItem(key)).toBe(JSON.stringify(drafts));
      }
      const { [target]: _removed, ...remaining } = drafts;
      writer.schedule(remaining);
      expect(writer.flush()).toBe(true);
      expect(loadPersistedDrafts("large")).toEqual(remaining);
    },
  );

  it("rejects a same-length replacement of the active field before a storage event arrives", () => {
    const writer = new DebouncedDraftWriter("large");
    const seed = { keep: "x".repeat(80_000), target: "A" };
    writer.schedule(seed);
    expect(writer.flush()).toBe(true);
    writer.schedule({ ...seed, target: "B" });
    expect(writer.flush()).toBe(true);
    const peer = { ...seed, target: "C" };
    localStorage.setItem("large.drafts", JSON.stringify(peer));
    writer.schedule({ ...seed, target: "D" });
    expect(writer.flush()).toBe(false);
    expect(loadPersistedDrafts("large")).toEqual(peer);
    writer.schedule({ ...peer, next: "new field" });
    expect(writer.flush()).toBe(true);
    expect(loadPersistedDrafts("large")).toEqual({ ...peer, next: "new field" });
  });

  it("retries a failed large edit from storage and preserves peer metadata and deletions", () => {
    const storage = localStorage;
    const seed = { keep: "x".repeat(80_000), target: "A", remove: "y" };
    storage.setItem("large.drafts", JSON.stringify(seed));
    const writer = new DebouncedDraftWriter("large");
    writer.schedule({ ...seed, target: "B" });
    expect(writer.flush()).toBe(true);
    writer.schedule({ ...seed, target: "C" });
    vi.stubGlobal("localStorage", {
      getItem: storage.getItem.bind(storage),
      setItem: () => {
        throw new DOMException("full", "QuotaExceededError");
      },
    });
    try {
      expect(writer.flush()).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(loadPersistedDrafts("large")).toEqual({ ...seed, target: "B" });
    const peer = { keep: seed.keep, target: "B" };
    storage.setItem("large.drafts", JSON.stringify(peer));
    expect(writer.flush()).toBe(true);
    expect(loadPersistedDrafts("large")).toEqual({ ...peer, target: "C" });
    const mention = { kind: "file", ref: "one", label: "one" };
    storage.setItem("large.draftTokens", JSON.stringify({ target: [mention] }));
    writer.schedule({ ...seed, target: "D" });
    expect(writer.flush()).toBe(false);
    expect(loadPersistedDrafts("large")).toEqual({ ...peer, target: "C" });
    expect(loadPersistedDraftTokens("large")).toEqual({ target: [mention] });
  });

  it("preserves same-size peer edits across 500 drafts before a storage event arrives", () => {
    const writer = new DebouncedDraftWriter("large");
    const seed = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`target-${i}`, "x".repeat(2048)]));
    writer.schedule(seed);
    expect(writer.flush()).toBe(true);
    const next = { ...seed, "target-49": "y".repeat(2048) };
    const storage = localStorage;
    const reads = vi.fn(storage.getItem.bind(storage));
    vi.stubGlobal("localStorage", {
      getItem: reads,
      setItem: storage.setItem.bind(storage),
      removeItem: storage.removeItem.bind(storage),
    });
    try {
      writer.schedule(next);
      expect(writer.flush()).toBe(true);
      // Reuse the verified bulk save. Still check the complete map before
      // replacing it and again after the write.
      expect(reads.mock.calls.filter(([k]) => k === "large.drafts")).toHaveLength(2);
    } finally {
      vi.unstubAllGlobals();
    }
    const peer = { ...next, "target-1": "z".repeat(2048) };
    localStorage.setItem("large.drafts", JSON.stringify(peer));
    writer.schedule({ ...next, "target-49": "updated" });
    expect(writer.flush()).toBe(true);
    expect(loadPersistedDrafts("large")).toEqual({ ...peer, "target-49": "updated" });
  });

  it("reuses the verified JSON across targets without enumerating a single-target edit run", () => {
    const writer = new DebouncedDraftWriter("switch");
    const seed = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`target-${i}`, "x".repeat(2048)]));
    const ownKeys = vi.fn(Reflect.ownKeys);
    const initial = new Proxy<Record<string, string>>(seed, { ownKeys });
    writer.schedule(initial);
    expect(writer.flush()).toBe(true);
    const first = editDraft(editDraft(initial, "target-0", "intermediate"), "target-0", 'new,"target-499":"fake"');
    ownKeys.mockClear();
    const parse = vi.spyOn(JSON, "parse");
    const encode = vi.spyOn(JSON, "stringify");
    const saved: boolean[] = [];
    let current = first;
    let fullMaps: boolean;
    try {
      for (const target of ["target-0", "target-499", "target-250", "target-0"]) {
        if (saved.length) current = editDraft(current, target, `${target} 雨\n`);
        writer.schedule(current);
        saved.push(writer.flush());
      }
      fullMaps =
        parse.mock.calls.some(([raw]) => raw.length > 65536) ||
        encode.mock.calls.some(([value]) => typeof value === "object" && value?.["target-1"]);
    } finally {
      parse.mockRestore();
      encode.mockRestore();
    }
    expect(saved).toEqual([true, true, true, true]);
    expect(ownKeys).not.toHaveBeenCalled();
    expect(fullMaps).toBe(false);
    expect(localStorage.getItem("switch.drafts")).toBe(JSON.stringify(current));
    expect(localStorage.length).toBe(1);

    const both = editDraft(editDraft(current, "target-0", ""), "target-499", "two targets");
    writer.schedule(both);
    expect(writer.flush()).toBe(true);
    const { "target-0": _removed, ...remaining } = both;
    expect(loadPersistedDrafts("switch")).toEqual(remaining);
  });

  it.each(["peer", ""])("does not treat a merged peer value (%s) as the editor's baseline on switch", (peer) => {
    const seed = { keep: "x".repeat(80_000), a: "original", b: "base" };
    localStorage.setItem("switch.drafts", JSON.stringify(seed));
    const local = new DebouncedDraftWriter("switch");
    const other = new DebouncedDraftWriter("switch");
    other.schedule(editDraft(seed, "b", peer));
    expect(other.flush()).toBe(true);
    const mine = editDraft(seed, "a", "edited");
    local.schedule(mine);
    expect(local.flush()).toBe(true);
    local.schedule(editDraft(mine, "b", "lost"));
    expect(local.flush()).toBe(false);
    expect(loadPersistedDrafts("switch")).toEqual({ keep: seed.keep, a: "edited", ...(peer ? { b: peer } : {}) });
  });

  it("reports ownership boundaries and layout changes without reporting 100 edits inside a target", () => {
    const state = createUiStore(null).getState();
    const target = "agent:one";
    const filled = { ...state, drafts: editDraft(state.drafts, target, "a") };
    expect(windowReportChanged(filled, state)).toBe(true);
    let previous = filled;
    for (let i = 0; i < 100; ++i) {
      const next = { ...previous, drafts: editDraft(previous.drafts, target, `${previous.drafts[target]}文`) };
      expect(windowReportChanged(next, previous)).toBe(false);
      previous = next;
    }
    expect(previous.drafts[target]).toBe(`a${"文".repeat(100)}`);
    expect(windowReportChanged({ ...previous, ws: "another" }, previous)).toBe(true);
    expect(windowReportChanged({ ...previous, drafts: editDraft(previous.drafts, target, "") }, previous)).toBe(true);
    expect(windowReportChanged({ ...previous, drafts: editDraft(previous.drafts, "agent:two", "x") }, previous)).toBe(
      true,
    );
    expect(windowReportChanged({ ...previous, drafts: { "agent:two": "x" } }, previous)).toBe(true);
  });

  it.each([true, false])(
    "flushes independent window drafts on pagehide without reviving a cleared legacy value (%s)",
    (wrapped) => {
      const state = { drafts: { one: "old", two: "keep" }, knownField: "retained" };
      localStorage.setItem("main", JSON.stringify(wrapped ? { version: 1, state } : state));
      const main = createUiStore("main");
      const other = createUiStore("auxiliary");
      try {
        expect(main.getState().drafts).toEqual(state.drafts);
        main.setState({ drafts: editDraft(main.getState().drafts, "one", "") });
        other.setState({ drafts: editDraft(other.getState().drafts, "one", "new") });
        window.dispatchEvent(new Event("pagehide"));
        expect(loadPersistedDrafts("main")).toEqual({ two: "keep" });
        expect(loadPersistedDrafts("auxiliary")).toEqual({ one: "new" });
      } finally {
        other.dispose();
        main.dispose();
      }
      const reopened = createUiStore("main");
      try {
        expect(reopened.getState().drafts).toEqual({ two: "keep" });
        expect(localStorage.getItem("main")).toContain("retained");
        reopened.setState({ drafts: {} });
        window.dispatchEvent(new Event("beforeunload"));
      } finally {
        reopened.dispose();
      }
      const empty = createUiStore("main");
      try {
        expect(empty.getState().drafts).toEqual({});
      } finally {
        empty.dispose();
      }
    },
  );

  it.each([
    { legacy: false, deleteFirst: false },
    { legacy: false, deleteFirst: true },
    { legacy: true, deleteFirst: false },
    { legacy: true, deleteFirst: true },
  ])(
    "merges separate edits across tabs sharing a key through pagehide ($legacy, $deleteFirst)",
    ({ legacy, deleteFirst }) => {
      const drafts = { one: "clear", two: "old" };
      if (legacy) localStorage.setItem("shared", JSON.stringify({ version: 1, state: { drafts } }));
      else localStorage.setItem("shared.drafts", JSON.stringify(drafts));
      const a = createUiStore("shared");
      const b = createUiStore("shared");
      try {
        a.setState({ drafts: editDraft(a.getState().drafts, "one", "") });
        b.setState({ drafts: editDraft(b.getState().drafts, "two", "new") });
        expect((deleteFirst ? a : b).flush?.()).toBe(true);
        window.dispatchEvent(new Event("pagehide"));
        expect(loadPersistedDrafts("shared")).toEqual({ two: "new" });
        // Each tab still has its own view. Another edit must not undo the remote change.
        a.setState({ drafts: editDraft(a.getState().drafts, "three", "third") });
        b.setState({ drafts: editDraft(b.getState().drafts, "four", "fourth") });
      } finally {
        b.dispose();
        a.dispose();
      }
      const reopened = createUiStore("shared");
      try {
        expect(reopened.getState().drafts).toEqual({ two: "new", three: "third", four: "fourth" });
      } finally {
        reopened.dispose();
      }
    },
  );

  it("keeps a same-target conflict pending without blocking unrelated edits", () => {
    localStorage.setItem("shared.drafts", JSON.stringify({ one: "base" }));
    const older = new DebouncedDraftWriter("shared");
    const newer = new DebouncedDraftWriter("shared");
    older.schedule({ one: "stale", two: "local" });
    newer.schedule({});
    expect(newer.flush()).toBe(true);
    expect(older.flush()).toBe(false);
    expect(loadPersistedDrafts("shared")).toEqual({ two: "local" });
    older.schedule({ one: "stale", two: "edited" });
    expect(older.flush()).toBe(false);
    expect(loadPersistedDrafts("shared")).toEqual({ two: "edited" });
    older.schedule({ two: "edited" });
    expect(older.flush()).toBe(true);
  });

  it("does not replay a rejected first edit when the winner clears the target before pagehide", () => {
    const local = createUiStore("shared");
    const peer = createUiStore("shared");
    try {
      local.setState({ drafts: { one: "待确认" } });
      peer.setState({ drafts: { one: "committed" } });
      expect(peer.flush?.()).toBe(true);
      expect(local.flush?.()).toBe(false);
      peer.setState({ drafts: {} });
      expect(peer.flush?.()).toBe(true);
      local.setState({ drafts: { one: "待确认", two: "independent" } });
      window.dispatchEvent(new Event("pagehide"));
      expect(loadPersistedDrafts("shared")).toEqual({ two: "independent" });
      const exit = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(exit);
      expect(exit.defaultPrevented).toBe(true);
      expect(local.getState().drafts.one).toBe("待确认");
      expect(localStorage.length).toBe(1);
      local.setState({ drafts: { two: "independent" } });
      expect(local.flush?.()).toBe(true);
      expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
    } finally {
      local.dispose();
      peer.dispose();
    }
  });

  it("remembers a concurrent edit and clear within one debounce interval only in the matching scope", () => {
    const local = createUiStore("shared");
    const separate = createUiStore("other");
    try {
      local.setState({ drafts: { one: "pending" } });
      separate.setState({ drafts: { one: "independent" } });
      const key = "shared.drafts";
      const value = JSON.stringify({ one: "peer" });
      window.dispatchEvent(
        new StorageEvent("storage", { key: "other.drafts", newValue: value, storageArea: sessionStorage }),
      );
      localStorage.setItem(key, value);
      window.dispatchEvent(new StorageEvent("storage", { key, newValue: value, storageArea: localStorage }));
      localStorage.removeItem(key);
      window.dispatchEvent(new StorageEvent("storage", { key, oldValue: value, storageArea: localStorage }));
      expect(local.flush?.()).toBe(false);
      expect(separate.flush?.()).toBe(true);
      expect(loadPersistedDrafts("shared")).toEqual({});
      expect(loadPersistedDrafts("other")).toEqual({ one: "independent" });
      local.setState({ drafts: {} });
      expect(local.flush?.()).toBe(true);
    } finally {
      local.dispose();
      separate.dispose();
    }
  });

  it("does not apply an old deletion after another tab replaces and restores the starting text", () => {
    const key = "shared.drafts";
    const original = JSON.stringify({ one: "original" });
    const replacement = JSON.stringify({ one: "other" });
    localStorage.setItem(key, original);
    const ui = createUiStore("shared");
    try {
      ui.setState({ drafts: {} });
      for (const value of [replacement, original]) {
        const oldValue = localStorage.getItem(key);
        localStorage.setItem(key, value);
        window.dispatchEvent(new StorageEvent("storage", { key, oldValue, newValue: value }));
      }
      expect(ui.flush?.()).toBe(false);
      expect(localStorage.getItem(key)).toBe(original);
      ui.setState({ drafts: { one: "original" } });
      expect(ui.flush?.()).toBe(true);
    } finally {
      ui.dispose();
    }
  });

  it("flushes pending text when hidden and releases the listener on disposal", () => {
    const ui = createUiStore("mobile");
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    try {
      ui.setState({ drafts: { one: "mobile" } });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(loadPersistedDrafts("mobile")).toEqual({ one: "mobile" });
      ui.dispose();
      hidden.mockClear();
      document.dispatchEvent(new Event("visibilitychange"));
      expect(hidden).not.toHaveBeenCalled();
    } finally {
      hidden.mockRestore();
      ui.dispose();
    }
  });

  it("requests native exit confirmation only while a draft write still fails and retries the same text", () => {
    const ui = createUiStore("quota");
    const storage = localStorage;
    try {
      ui.setState({ drafts: { one: "pending" } });
      vi.stubGlobal("localStorage", {
        getItem: storage.getItem.bind(storage),
        setItem: () => {
          throw new DOMException("full", "QuotaExceededError");
        },
      });
      const exit = new Event("beforeunload", { cancelable: true });
      window.dispatchEvent(exit);
      expect(exit.defaultPrevented).toBe(true);
      expect(ui.getState().drafts).toEqual({ one: "pending" });
      expect(storage.length).toBe(0);
      vi.unstubAllGlobals();
      expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
      expect(loadPersistedDrafts("quota")).toEqual({ one: "pending" });
    } finally {
      vi.unstubAllGlobals();
      ui.dispose();
    }
  });

  it("does not let a queued Web Lock retry a failed disposal into a later session", () => {
    vi.useFakeTimers();
    let grant: (() => void) | undefined;
    vi.stubGlobal("navigator", {
      locks: {
        request: async (_key: string, save: () => void) => {
          grant = save;
        },
      },
    });
    const ui = createUiStore("login");
    const storage = localStorage;
    ui.setState({ drafts: { one: "pending" } });
    vi.advanceTimersByTime(299);
    expect(grant).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(grant).toBeDefined();
    vi.stubGlobal("localStorage", {
      getItem: storage.getItem.bind(storage),
      setItem: () => {
        throw new DOMException("full", "QuotaExceededError");
      },
    });
    ui.dispose();
    vi.unstubAllGlobals();
    storage.clear();
    storage.setItem("login.drafts", JSON.stringify({ two: "new session" }));
    grant?.();
    ui.dispose();
    expect(ui.flush?.()).toBe(false);
    expect(loadPersistedDrafts("login")).toEqual({ two: "new session" });
  });

  it("rebases a layout write if the last embedded draft was cleared while saving", () => {
    const storage = localStorage;
    storage.setItem("legacy", JSON.stringify({ state: { drafts: { one: "old" } } }));
    const ui = createUiStore("legacy");
    try {
      ui.setState({ left: false });
      const getItem = vi.fn(storage.getItem.bind(storage)).mockImplementationOnce((key: string) => {
        const previous = storage.getItem(key);
        storage.setItem(key, JSON.stringify({ state: { ws: "other" } }));
        return previous;
      });
      vi.stubGlobal("localStorage", { getItem, setItem: storage.setItem.bind(storage) });
      expect(ui.flush?.()).toBe(true);
      expect(loadPersistedDrafts("legacy", true)).toEqual({});
      expect(JSON.parse(storage.getItem("legacy") ?? "{}").state).toMatchObject({ ws: "other", left: false });
    } finally {
      vi.unstubAllGlobals();
      ui.dispose();
    }
  });

  it("rechecks the embedded source when another window clears the last legacy draft", () => {
    const storage = localStorage;
    storage.setItem("legacy", JSON.stringify({ state: { drafts: { one: "old" } } }));
    const writer = new DebouncedDraftWriter("legacy", 300, true);
    writer.schedule({ one: "old", two: "local" });
    const getItem = (key: string) => {
      const value = storage.getItem(key);
      if (key === "legacy" && value?.includes("drafts")) storage.setItem(key, JSON.stringify({ state: {} }));
      return value;
    };
    vi.stubGlobal("localStorage", { getItem, setItem: storage.setItem.bind(storage) });
    expect(writer.flush()).toBe(true);
    expect(loadPersistedDrafts("legacy", true)).toEqual({ two: "local" });
  });

  it("does not acknowledge a deletion until the embedded copy is verifiably gone", () => {
    const storage = localStorage;
    storage.setItem("legacy", JSON.stringify({ drafts: { one: "old" } }));
    const writer = new DebouncedDraftWriter("legacy", 300, true);
    writer.schedule({});
    vi.stubGlobal("localStorage", { getItem: storage.getItem.bind(storage), setItem: () => {} });
    expect(writer.flush()).toBe(false);
    vi.unstubAllGlobals();
    expect(writer.flush()).toBe(true);
    expect(loadPersistedDrafts("legacy", true)).toEqual({});
  });

  it("clears the last embedded draft without needing space for a second copy", () => {
    const storage = localStorage;
    storage.setItem("legacy", JSON.stringify({ drafts: { one: "old" }, left: true }));
    const writer = new DebouncedDraftWriter("legacy", 300, true);
    writer.schedule({});
    vi.stubGlobal("localStorage", {
      getItem: storage.getItem.bind(storage),
      setItem(key: string, value: string) {
        if (key !== "legacy") throw new DOMException("full", "QuotaExceededError");
        storage.setItem(key, value);
      },
    });
    expect(writer.flush()).toBe(true);
    expect(storage.getItem("legacy")).toBe(JSON.stringify({ left: true }));
    expect(storage.getItem("legacy.drafts")).toBeNull();
  });

  it.each([
    { before: false, next: "" },
    { before: false, next: "edited" },
    { before: true, next: "" },
    { before: true, next: "edited" },
    { before: true, next: "dedicated" },
  ])("keeps edits after a verified write and failed retirement ($before, $next)", ({ before, next }) => {
    const storage = localStorage;
    const drafts = before ? { keep: "k", one: "embedded" } : { keep: "k" };
    storage.setItem("legacy", JSON.stringify({ state: { drafts, left: true } }));
    if (before) storage.setItem("legacy.drafts", JSON.stringify({ one: "dedicated" }));
    const writer = new DebouncedDraftWriter("legacy", 300, true);
    writer.schedule({ keep: "k", one: "first" });
    vi.stubGlobal("localStorage", {
      getItem: storage.getItem.bind(storage),
      setItem(key: string, value: string) {
        storage.setItem(key, value);
        // Another window saves its layout between the two storage writes.
        storage.setItem("legacy", JSON.stringify({ state: { drafts, left: false } }));
      },
    });
    expect(writer.flush()).toBe(false);
    vi.unstubAllGlobals();
    expect(loadPersistedDrafts("legacy")).toEqual({ keep: "k", one: "first" });
    writer.schedule(next ? { keep: "k", one: next } : { keep: "k" });
    expect(writer.flush()).toBe(true);
    expect(loadPersistedDrafts("legacy", true)).toEqual(next ? { keep: "k", one: next } : { keep: "k" });
    expect(JSON.parse(storage.getItem("legacy") ?? "{}").state).toEqual({ left: false });
  });

  it.each(["", "again", "newer"])("keeps a shadowed draft intact until retirement succeeds (%s)", (next) => {
    const storage = localStorage;
    storage.setItem("legacy", JSON.stringify({ drafts: { one: "older" } }));
    storage.setItem("legacy.drafts", JSON.stringify({ one: "newer" }));
    const writer = new DebouncedDraftWriter("legacy", 300, true);
    writer.schedule({});
    vi.stubGlobal("localStorage", {
      getItem: storage.getItem.bind(storage),
      removeItem: storage.removeItem.bind(storage),
      setItem() {
        throw new DOMException("full", "QuotaExceededError");
      },
    });
    expect(writer.flush()).toBe(false);
    vi.unstubAllGlobals();
    expect(loadPersistedDrafts("legacy", true)).toEqual({ one: "newer" });
    writer.schedule({ one: next });
    expect(writer.flush()).toBe(true);
    expect(loadPersistedDrafts("legacy", true)).toEqual(next ? { one: next } : {});
  });

  it.each(["", "peer"])("preserves another window's change between migration attempts (%s)", (next) => {
    const storage = localStorage;
    storage.setItem("legacy", JSON.stringify({ drafts: { keep: "k" } }));
    const writer = new DebouncedDraftWriter("legacy", 300, true);
    writer.schedule({ keep: "k", one: "first" });
    vi.stubGlobal("localStorage", {
      getItem: storage.getItem.bind(storage),
      setItem(key: string, value: string) {
        if (key !== "legacy") storage.setItem(key, value);
      },
    });
    expect(writer.flush()).toBe(false);
    vi.unstubAllGlobals();
    const peer = new DebouncedDraftWriter("legacy", 300, true);
    peer.schedule({ keep: "k", one: next });
    expect(peer.flush()).toBe(true);
    const expected = next ? { keep: "k", one: next } : { keep: "k" };
    expect(loadPersistedDrafts("legacy", true)).toEqual(expected);
    writer.flush();
    expect(loadPersistedDrafts("legacy", true)).toEqual(expected);
    writer.schedule({ keep: "k", one: "local edit", other: "saved" });
    expect(writer.flush()).toBe(false);
    expect(loadPersistedDrafts("legacy", true)).toEqual({ ...expected, other: "saved" });
  });

  it.each(["local", "peer"])("respects a %s clear during the migration write", (source) => {
    const storage = localStorage;
    storage.setItem("legacy", JSON.stringify({ drafts: { keep: "k" } }));
    const writer = new DebouncedDraftWriter("legacy", 300, true);
    writer.schedule({ keep: "k", one: "first" });
    let cleared = false;
    vi.stubGlobal("localStorage", {
      getItem: storage.getItem.bind(storage),
      removeItem: storage.removeItem.bind(storage),
      setItem(key: string, value: string) {
        storage.setItem(key, value);
        if (key !== "legacy.drafts" || cleared) return;
        cleared = true;
        const other = source === "peer" ? new DebouncedDraftWriter("legacy", 300, true) : writer;
        other.schedule({ keep: "k" });
        if (other !== writer) cleared = other.flush();
      },
    });
    expect(writer.flush()).toBe(false);
    vi.unstubAllGlobals();
    expect(cleared).toBe(true);
    expect(writer.flush()).toBe(source === "local");
    expect(loadPersistedDrafts("legacy", true)).toEqual({ keep: "k" });
  });

  it("rechecks an overlapping pagehide write before replacing the shared record", () => {
    const storage = localStorage;
    storage.setItem("race.drafts", JSON.stringify({ a: "old", b: "old" }));
    const writer = new DebouncedDraftWriter("race");
    writer.schedule({ a: "old", b: "edited" });
    vi.stubGlobal("localStorage", {
      getItem: vi.fn(storage.getItem.bind(storage)).mockImplementationOnce((key: string) => {
        const stale = storage.getItem(key);
        storage.setItem(key, JSON.stringify({ b: "old", c: "other" }));
        return stale;
      }),
      setItem: storage.setItem.bind(storage),
    });
    expect(writer.flush()).toBe(true);
    expect(loadPersistedDrafts("race")).toEqual({ b: "edited", c: "other" });
  });

  it("rebases a quota retry on a concurrent tab's successful deletion", () => {
    const storage = localStorage;
    storage.setItem("retry.drafts", JSON.stringify({ one: "clear", two: "old" }));
    const writer = new DebouncedDraftWriter("retry");
    writer.schedule({ one: "clear", two: "edited" });
    vi.stubGlobal("localStorage", {
      getItem: storage.getItem.bind(storage),
      setItem: () => {
        throw new DOMException("full", "QuotaExceededError");
      },
    });
    expect(writer.flush()).toBe(false);
    vi.unstubAllGlobals();
    storage.setItem("retry.drafts", JSON.stringify({ two: "old" }));
    expect(writer.flush()).toBe(true);
    expect(loadPersistedDrafts("retry")).toEqual({ two: "edited" });
  });

  it("keeps the embedded copy until a dedicated draft write can be verified and retried", () => {
    const storage = localStorage;
    const legacy = JSON.stringify({ version: 1, state: { drafts: { one: "old", two: "keep" }, other: "retained" } });
    storage.setItem("legacy", legacy);
    const writer = new DebouncedDraftWriter("legacy", 300, true);
    const write = vi.fn((key: string, value: string) => storage.setItem(key, value)).mockImplementationOnce(() => {});
    vi.stubGlobal("localStorage", {
      getItem: storage.getItem.bind(storage),
      removeItem: storage.removeItem.bind(storage),
      setItem: write,
    });
    writer.schedule({ two: "keep" });
    expect(writer.flush()).toBe(false);
    expect(storage.getItem("legacy")).toBe(legacy);
    expect(writer.flush()).toBe(true);
    expect(storage.getItem("legacy")).toBe(JSON.stringify({ version: 1, state: { other: "retained" } }));
    expect(loadPersistedDrafts("legacy")).toEqual({ two: "keep" });
    writer.schedule({});
    expect(writer.flush()).toBe(true);
    expect(storage.getItem("legacy.drafts")).toBeNull();
  });

  it("flushes a single edit among 500 legacy drafts and retains the pending snapshot across quota failure", () => {
    const writer = new DebouncedDraftWriter("fixture");
    const drafts = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`agent:${i}`, "a".repeat(2048)]));
    writer.schedule(drafts);
    expect(writer.flush()).toBe(true);
    const next = editDraft(drafts, "agent:250", "b".repeat(2048));
    // happy-dom binds the storage methods on the instance. Intercept the
    // actual write and keep the existing backing store for reads and retries.
    const storage = localStorage;
    const write = vi
      .fn((key: string, value: string) => storage.setItem(key, value))
      .mockImplementationOnce(() => {
        throw new DOMException("full", "QuotaExceededError");
      });
    vi.stubGlobal("localStorage", {
      getItem: storage.getItem.bind(storage),
      removeItem: storage.removeItem.bind(storage),
      setItem: write,
    });
    writer.schedule(next);
    expect(writer.flush()).toBe(false);
    expect(loadPersistedDrafts("fixture")).toEqual(drafts);
    expect(writer.flush()).toBe(true);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write.mock.calls[1]?.[0]).toBe("fixture.drafts");
    expect(loadPersistedDrafts("fixture")).toEqual(next);
    writer.schedule({});
    expect(writer.flush()).toBe(true);
    expect(loadPersistedDrafts("fixture")).toEqual({});
  });
});

function composedDrafts(entries: Record<string, string>): Pick<UiState, "drafts" | "draftTokens" | "draftMaterials"> {
  const rows = Object.entries(entries);
  return {
    drafts: Object.fromEntries(rows.map(([key, id]) => [key, `@${id} draft`])),
    draftTokens: Object.fromEntries(rows.map(([key, id]) => [key, [{ kind: "file" as const, ref: id, label: id }]])),
    draftMaterials: Object.fromEntries(
      rows.map(([key, id]) => [key, [{ kind: "snippet" as const, id, name: id, content: id, lineCount: 1 }]]),
    ),
  };
}

function storedContent() {
  return {
    drafts: loadPersistedDrafts("shared", true),
    draftTokens: loadPersistedDraftTokens("shared"),
    draftMaterials: loadPersistedMaterials("shared"),
  };
}

describe("shared draft content", () => {
  it("merges account choices by target and keeps conflicting edits local after switching targets", () => {
    const defaults = composerOf(createUiStore(null).getState(), "x");
    const original = { ...defaults, reviewedDefault: "original" };
    localStorage.setItem("shared", JSON.stringify({ state: { comp: { x: original, y: original } }, version: 1 }));
    const a = createUiStore("shared");
    const b = createUiStore("shared");
    const accountChoice = {
      executor: "codex",
      hostKey: "host",
      scope: "workspace",
      target: { kind: "isolated_profile" as const, profileId: "profile-x" },
    };
    try {
      a.setState({ drafts: { x: "first" }, comp: { ...a.getState().comp, x: { ...defaults, accountChoice } } });
      b.setState({ drafts: { y: "second" }, comp: { ...b.getState().comp, y: { ...defaults, reviewedDefault: "y" } } });
      expect(a.flush?.()).toBe(true);
      expect(b.flush?.()).toBe(true);
      // Only the account changes on X. A stale text-only edit must still conflict.
      const stale = createUiStore("shared");
      try {
        expect(stale.getState().comp.x?.accountChoice).toEqual(accountChoice);
        expect(stale.getState().comp.y?.reviewedDefault).toBe("y");
        a.setState({ comp: { ...a.getState().comp, x: { ...defaults, reviewedDefault: "new" } } });
        expect(a.flush?.()).toBe(true);
        const status = vi.fn();
        stale.observeDraftSave?.(status);
        const encode = vi.spyOn(JSON, "stringify");
        try {
          stale.setState({ drafts: { x: "unsaved", y: "independent" } });
          expect(stale.flush?.()).toBe(false);
          expect(encode.mock.calls.some(([row]) => row?.state?.comp)).toBe(false);
        } finally {
          encode.mockRestore();
        }
        stale.setState({ left: false });
        expect(stale.flush?.()).toBe(false);
        expect(status).toHaveBeenCalledWith("conflict");
        expect(stale.getState().comp.x?.accountChoice).toEqual(accountChoice);
        expect(stale.getState().drafts.x).toBe("unsaved");
      } finally {
        stale.dispose();
      }
      const reopened = createUiStore("shared");
      try {
        expect(reopened.getState().drafts).toEqual({ x: "first", y: "independent" });
        expect(reopened.getState().comp.x?.reviewedDefault).toBe("new");
        expect(reopened.getState().comp.y?.reviewedDefault).toBe("y");
      } finally {
        reopened.dispose();
      }
    } finally {
      a.dispose();
      b.dispose();
    }
  });

  it("verifies the submission before clearing a hidden draft and retries a dropped window write", () => {
    const storage = localStorage;
    storage.setItem("mobile.drafts", JSON.stringify({ one: "send this" }));
    const ui = createUiStore("mobile");
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const command = {
      type: "agent.send" as const,
      commandId: "cmd-1",
      agentId: "one",
      text: "send this",
      mentions: [],
      mode: "queue" as const,
    };
    try {
      ui.setState({ drafts: {}, submissions: { one: { command, sending: true, rawDraft: command.text } } });
      const removeItem = vi.fn(storage.removeItem.bind(storage));
      vi.stubGlobal("localStorage", { getItem: storage.getItem.bind(storage), setItem: () => {}, removeItem });
      document.dispatchEvent(new Event("visibilitychange"));
      expect(removeItem).not.toHaveBeenCalled();
      expect(loadPersistedDrafts("mobile")).toEqual({ one: command.text });
      expect(ui.getState().submissions.one?.command).toEqual(command);
      vi.unstubAllGlobals();
      document.dispatchEvent(new Event("visibilitychange"));
      const reopened = createUiStore("mobile");
      try {
        expect(reopened.getState().drafts).toEqual({});
        expect(reopened.getState().submissions.one).toMatchObject({ command, sending: false, rawDraft: command.text });
      } finally {
        reopened.dispose();
      }
    } finally {
      vi.unstubAllGlobals();
      hidden.mockRestore();
      ui.dispose();
    }
  });

  it.each(["draftTokens", "materials"])(
    "reuses verified metadata while typing but checks an unannounced same-size peer change to %s",
    (suffix) => {
      const seed = composedDrafts({ a: "base", other: "x".repeat(80_000) });
      const storage = localStorage;
      storage.setItem("shared.drafts", JSON.stringify(seed.drafts));
      storage.setItem("shared.draftTokens", JSON.stringify(seed.draftTokens));
      storage.setItem("shared.materials", JSON.stringify(seed.draftMaterials));
      const writer = new DebouncedDraftWriter("shared");
      const first = editDraft(seed.drafts, "a", "first");
      writer.schedule(first);
      expect(writer.flush()).toBe(true);
      const next = editDraft(first, "a", "second");
      const parse = vi.spyOn(JSON, "parse");
      const getItem = vi.fn(storage.getItem.bind(storage));
      vi.stubGlobal("localStorage", { getItem, setItem: storage.setItem.bind(storage) });
      try {
        writer.schedule(next);
        expect(writer.flush()).toBe(true);
        expect(parse.mock.calls.some(([raw]) => raw.length > 65536)).toBe(false);
        for (const key of ["shared.drafts", "shared.draftTokens", "shared.materials"]) {
          expect(getItem.mock.calls.filter(([k]) => k === key)).toHaveLength(2);
        }
      } finally {
        parse.mockRestore();
        vi.unstubAllGlobals();
      }
      const peer = composedDrafts({ a: "peer", other: "x".repeat(80_000) });
      const value = JSON.stringify(suffix === "materials" ? peer.draftMaterials : peer.draftTokens);
      storage.setItem(`shared.${suffix}`, value);
      writer.schedule(editDraft(next, "a", "must stay pending"));
      expect(writer.flush()).toBe(false);
      expect(storage.getItem("shared.drafts")).toBe(JSON.stringify(next));
      expect(storage.getItem(`shared.${suffix}`)).toBe(value);
    },
  );

  it("merges additions and deletions by target without restoring another window's cleared metadata", () => {
    const first = createUiStore("shared");
    const second = createUiStore("shared");
    try {
      first.setState(composedDrafts({ a: "first" }));
      second.setState(composedDrafts({ b: "second" }));
      expect(first.flush?.()).toBe(true);
      window.dispatchEvent(new Event("pagehide"));
      const both = createUiStore("shared");
      try {
        expect(both.getState()).toMatchObject(composedDrafts({ a: "first", b: "second" }));
        first.setState(composedDrafts({}));
        expect(first.flush?.()).toBe(true);
        both.setState(composedDrafts({ a: "first", b: "updated" }));
        expect(both.flush?.()).toBe(true);
        expect(storedContent()).toEqual(composedDrafts({ b: "updated" }));
      } finally {
        both.dispose();
      }
    } finally {
      first.dispose();
      second.dispose();
    }
  });

  it.each(["drafts", "draftTokens", "draftMaterials"] as const)(
    "rejects the entire stale target when only the peer's %s changed and saves independent edits",
    (part) => {
      const seed = createUiStore("shared");
      const original = composedDrafts({ a: "base" });
      seed.setState(original);
      seed.dispose();
      const peer = createUiStore("shared");
      const local = createUiStore("shared");
      try {
        const winner = { ...original, [part]: composedDrafts({ a: "peer" })[part] };
        peer.setState(winner);
        local.setState(composedDrafts({ a: "stale", b: "other" }));
        expect(peer.flush?.()).toBe(true);
        expect(local.flush?.()).toBe(false);
        expect(local.getState().drafts.a).toBe(composedDrafts({ a: "stale" }).drafts.a);
        const exit = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(exit);
        expect(exit.defaultPrevented).toBe(true);
        const saved = storedContent();
        const other = composedDrafts({ b: "other" });
        for (const key of ["drafts", "draftTokens", "draftMaterials"] as const) {
          expect(saved[key]).toEqual({ ...winner[key], ...other[key] });
        }
        local.setState(composedDrafts({ a: "base", b: "other" }));
        expect(local.flush?.()).toBe(true);
      } finally {
        local.dispose();
        peer.dispose();
      }
    },
  );

  it.each([
    ["drafts", "draftTokens"],
    ["drafts", "draftMaterials"],
    ["draftTokens", "drafts"],
    ["draftMaterials", "drafts"],
  ] as const)("does not combine a local %s edit with another window's %s edit", (localPart, peerPart) => {
    const initial = composedDrafts({ a: "base" });
    const seed = createUiStore("shared");
    seed.setState(initial);
    seed.dispose();
    const peer = createUiStore("shared");
    const local = createUiStore("shared");
    try {
      const winner = { ...initial, [peerPart]: composedDrafts({ a: "peer" })[peerPart] };
      const pending = { ...initial, [localPart]: composedDrafts({ a: "local" })[localPart] };
      peer.setState(winner);
      local.setState(pending);
      expect(peer.flush?.()).toBe(true);
      expect(local.flush?.()).toBe(false);
      expect(local.getState()).toMatchObject(pending);
      expect(storedContent()).toEqual(winner);
      local.setState(winner);
      expect(local.flush?.()).toBe(true);
    } finally {
      local.dispose();
      peer.dispose();
    }
  });

  it.each(["draftTokens", "materials"])("rejects stale text after a peer changes and clears %s", (suffix) => {
    const local = createUiStore("shared");
    try {
      local.setState({ drafts: { a: "pending" } });
      const key = `shared.${suffix}`;
      const peer = composedDrafts({ a: "peer" });
      const value = JSON.stringify(suffix === "draftTokens" ? peer.draftTokens : peer.draftMaterials);
      window.dispatchEvent(new StorageEvent("storage", { key, newValue: value }));
      window.dispatchEvent(new StorageEvent("storage", { key, oldValue: value }));
      expect(local.flush?.()).toBe(false);
      expect(loadPersistedDrafts("shared")).toEqual({});
      local.setState({ drafts: {} });
      expect(local.flush?.()).toBe(true);
    } finally {
      local.dispose();
    }
  });

  it("rebases an overlapping flush that merged our first metadata write into its unrelated target", () => {
    const storage = localStorage;
    const local = createUiStore("shared");
    const peer = createUiStore("shared");
    try {
      local.setState(composedDrafts({ a: "local" }));
      peer.setState(composedDrafts({ b: "peer" }));
      let other: boolean | undefined;
      let interrupted = false;
      vi.stubGlobal("localStorage", {
        getItem: storage.getItem.bind(storage),
        removeItem: storage.removeItem.bind(storage),
        setItem(key: string, value: string) {
          storage.setItem(key, value);
          if (key !== "shared.draftTokens" || interrupted) return;
          interrupted = true;
          other = peer.flush?.();
        },
      });
      expect(local.flush?.()).toBe(true);
      expect(other).toBe(true);
      expect(storedContent()).toEqual(composedDrafts({ a: "local", b: "peer" }));
    } finally {
      vi.unstubAllGlobals();
      local.dispose();
      peer.dispose();
    }
  });

  it("compares restored attachments and runtime mentions in their persistent form", () => {
    const original = createUiStore("shared");
    const mentions = (["terminal", "browser", "computer"] as const).map((kind) => ({
      kind,
      ref: `ramulus://${kind}/one`,
      label: kind,
    }));
    const text = mentions.map((m) => m.ref).join(" ");
    original.setState({
      drafts: { a: text },
      draftTokens: { a: mentions },
      draftMaterials: {
        a: [
          {
            id: "image",
            kind: "image",
            name: "photo.png",
            mime: "image/png",
            size: 32,
            status: "uploading",
            localUrl: "blob:temporary",
            lqip: "preview",
            blobKey: "stored",
          },
        ],
      },
    });
    original.dispose();
    const local = createUiStore("shared");
    try {
      expect(local.getState().draftTokens.a).toEqual(mentions);
      expect(local.getState().draftMaterials.a?.[0]).toMatchObject({ status: "error", localUrl: "preview" });
      local.setState({ drafts: { a: `${text} edited` } });
      expect(local.flush?.()).toBe(true);
      expect(storedContent().drafts.a).toBe(`${text} edited`);
      expect(localStorage.getItem("shared.materials")).not.toContain("blob:temporary");
    } finally {
      local.dispose();
    }
  });

  it("restores the complete draft after a silently dropped attachment deletion and retries the clear", () => {
    const storage = localStorage;
    const local = createUiStore("shared");
    try {
      const original = composedDrafts({ a: "original" });
      local.setState(original);
      expect(local.flush?.()).toBe(true);
      local.setState(composedDrafts({}));
      vi.stubGlobal("localStorage", {
        getItem: storage.getItem.bind(storage),
        setItem: storage.setItem.bind(storage),
        removeItem(key: string) {
          if (key !== "shared.materials") storage.removeItem(key);
        },
      });
      expect(local.flush?.()).toBe(false);
      vi.unstubAllGlobals();
      expect(storedContent()).toEqual(original);
      expect(local.flush?.()).toBe(true);
      expect(storedContent()).toEqual(composedDrafts({}));
    } finally {
      vi.unstubAllGlobals();
      local.dispose();
    }
  });

  it.each(["throw", "drop"])("rolls back partial metadata and retries all three records on a %s", (failure) => {
    const storage = localStorage;
    const local = createUiStore("shared");
    try {
      const original = composedDrafts({ a: "original" });
      local.setState(original);
      expect(local.flush?.()).toBe(true);
      const next = composedDrafts({ a: "replacement" });
      local.setState(next);
      vi.stubGlobal("localStorage", {
        getItem: storage.getItem.bind(storage),
        setItem(key: string, value: string) {
          if (key !== "shared.drafts") return storage.setItem(key, value);
          if (failure === "throw") throw new DOMException("full", "QuotaExceededError");
        },
      });
      expect(local.flush?.()).toBe(false);
      vi.unstubAllGlobals();
      expect(storedContent()).toEqual(original);
      expect(local.flush?.()).toBe(true);
      expect(storedContent()).toEqual(next);
    } finally {
      vi.unstubAllGlobals();
      local.dispose();
    }
  });
});

it("deduplicates unsaved draft notices, retries after quota recovery and keeps late retry actions inert", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("navigator", {});
  const storage = localStorage;
  const ui = createUiStore("pending");
  const notify = vi.fn();
  const unsubscribe = ui.observeDraftSave?.(notify);
  const retry = ui.retryDraftSave;
  try {
    vi.stubGlobal("localStorage", {
      getItem: storage.getItem.bind(storage),
      setItem() {
        throw new DOMException("full", "QuotaExceededError");
      },
    });
    for (const text of ["one", "last"]) {
      ui.setState({ drafts: { a: text } });
      await vi.advanceTimersByTimeAsync(350);
    }
    expect(notify.mock.calls).toEqual([["unconfirmed"]]);
    retry?.();
    await vi.advanceTimersByTimeAsync(350);
    expect(notify.mock.calls).toEqual([["unconfirmed"], ["unconfirmed"]]);
    vi.unstubAllGlobals();
    vi.stubGlobal("navigator", {});
    retry?.();
    await vi.advanceTimersByTimeAsync(350);
    expect(notify).toHaveBeenLastCalledWith("saved");
    expect(loadPersistedDrafts("pending")).toEqual({ a: "last" });
    storage.setItem("pending.drafts", JSON.stringify({ a: "peer" }));
    ui.setState({ drafts: { a: "mine" } });
    await vi.advanceTimersByTimeAsync(350);
    expect(notify).toHaveBeenLastCalledWith("conflict");
    retry?.();
    await vi.advanceTimersByTimeAsync(350);
    expect(loadPersistedDrafts("pending")).toEqual({ a: "peer" });
    expect(ui.getState().drafts).toEqual({ a: "mine" });
    expect(notify).toHaveBeenCalledTimes(4);
  } finally {
    unsubscribe?.();
    ui.dispose();
  }
  retry?.();
  expect(vi.getTimerCount()).toBe(0);
});
