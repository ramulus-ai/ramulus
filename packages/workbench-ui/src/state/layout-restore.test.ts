import { afterEach, describe, expect, it, vi } from "vitest";
import { activeKey, createGroup, openTab, panes, splitEmptyPane } from "./layout.ts";
import { createUiStore, groupOf } from "./ui-store.ts";

const key = "ramulus.test.restore-layout";
const scope = "workbench@demo";
const other = createGroup(["file:other:notes.md"]);
const saved = { kind: "pane", id: "saved", tabs: ["agent:a", "agent:b"], act: 1 };

it("restores the chat owned by a Companion group without moving borrowed tabs or drafts", () => {
  const owner = "companion@local~new";
  const drafts = { "companion-main:local~original": "private" };
  const state = { groups: { [owner]: createGroup(["companion-talk:local~original", "agent:a"]) }, drafts };
  localStorage.setItem(key, JSON.stringify({ state, version: 1 }));
  const store = createUiStore(key);
  try {
    expect(store.getState().groups[owner]).toEqual(createGroup(["companion-talk:local~new", "agent:a"]));
    expect(store.getState().drafts).toEqual(drafts);
  } finally {
    store.dispose();
  }
});

function restore(root: unknown, focus = "saved") {
  const state = {
    ws: "demo",
    sbw: 314,
    groups: { [scope]: { root, focus }, "workbench@other": other },
    drafts: { "new:demo:initial": "unfinished" },
  };
  localStorage.setItem(key, JSON.stringify({ state, version: 1 }));
  const store = createUiStore(key);
  try {
    const view = store.getState();
    expect(view.groups["workbench@other"]).toEqual(other);
    expect(view.drafts["new:demo:initial"]).toBe("unfinished");
    expect(view.sbw).toBe(314);
    return groupOf(view, scope, () => ["new:demo:initial"]);
  } finally {
    store.dispose();
  }
}

afterEach(() => localStorage.removeItem(key));

function savedPluginEdit() {
  const tab = "new:demo:one";
  const reference = {
    hostId: "host",
    dataEpoch: "epoch",
    workspaceId: "demo",
    draftId: "d1",
    revision: 2,
    sourceDigest: "a".repeat(64),
  };
  return { tab, address: "demo", title: "Draft", reference };
}

it("keeps a Nightly plugin tab without restoring its one-shot request, title or execution handles", () => {
  const tab = "plugin:demo:one:1:host:epoch";
  const state = {
    groups: { [scope]: createGroup([tab]) },
    pluginTabs: { [tab]: { title: "Old title", request: { generation: 1 } } },
  };
  localStorage.setItem(key, JSON.stringify({ state, version: 1 }));
  const store = createUiStore(key);
  try {
    expect(store.getState().groups[scope]).toEqual(createGroup([tab]));
    expect(store.getState().pluginTabs).toEqual({});
  } finally {
    store.dispose();
  }
});

it("keeps a plugin request only on the new conversation that started it", () => {
  const tab = "new:demo:one";
  const pluginCreation = { tab, address: "demo", hostId: "host", dataEpoch: "epoch" };
  const row = { workspaceId: "demo", pluginCreation };
  const comp = {
    [tab]: row,
    "new:demo:two": row,
    "new:other:one": { workspaceId: "other", pluginCreation: { ...pluginCreation, tab: "new:other:one" } },
    "agent:old": { ...row, pluginCreation: { ...pluginCreation, tab: "agent:old" } },
  };
  localStorage.setItem(key, JSON.stringify({ state: { comp }, version: 1 }));
  const store = createUiStore(key);
  try {
    const restored = store.getState().comp;
    expect(restored[tab]?.pluginCreation).toEqual(pluginCreation);
    for (const key of Object.keys(comp).slice(1)) expect(restored[key]?.pluginCreation).toBeUndefined();
  } finally {
    store.dispose();
  }
});

it("restores only validated plugin references in the original workspace and composer", () => {
  const edit = savedPluginEdit();
  const { tab, reference } = edit;
  const row = { workspaceId: "demo", pluginEdit: edit };
  const comp = {
    [tab]: row,
    "new:demo:two": row,
    "new:demo:bad": { ...row, pluginEdit: { ...edit, tab: "new:demo:bad", reference: { ...reference, revision: 0 } } },
    "new:other:id": { ...row, workspaceId: "other", pluginEdit: { ...edit, tab: "new:other:id" } },
  };
  localStorage.setItem(key, JSON.stringify({ state: { comp }, version: 1 }));
  const store = createUiStore(key);
  try {
    const restored = store.getState().comp;
    expect(restored[tab]?.pluginEdit).toEqual(edit);
    for (const key of Object.keys(comp).slice(1)) expect(restored[key]?.pluginEdit).toBeUndefined();
  } finally {
    store.dispose();
  }
});

it("keeps the conversation draft without restoring its private plugin attachment on mobile builds", async () => {
  const pluginEdit = savedPluginEdit();
  const tab = pluginEdit.tab;
  const comp = { [tab]: { workspaceId: "demo", pluginEdit } };
  localStorage.setItem(key, JSON.stringify({ state: { comp, drafts: { [tab]: "My edits" } }, version: 1 }));
  vi.resetModules();
  vi.stubGlobal("__RAMULUS_STORE_BUILD__", true);
  try {
    const mobile = await import("./ui-store.ts");
    const store = mobile.createUiStore(key);
    try {
      expect(store.getState().comp[tab]?.workspaceId).toBe("demo");
      expect(store.getState().comp[tab]?.pluginEdit).toBeUndefined();
      expect(store.getState().drafts[tab]).toBe("My edits");
    } finally {
      store.dispose();
    }
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});

it("restores ordinary drafts without Nightly plugin navigation or shortcuts in a regular build", async () => {
  const pluginEdit = savedPluginEdit();
  const { tab } = pluginEdit;
  const comp = { [tab]: { workspaceId: "demo", pluginEdit } };
  const plugin = "plugin:demo:one:1:host:epoch";
  const state = {
    dest: "plugins",
    comp,
    drafts: { [tab]: "My edits" },
    groups: { [scope]: createGroup([plugin, tab]) },
    closed: [{ key: plugin, scope }],
  };
  localStorage.setItem(key, JSON.stringify({ state, version: 1 }));
  vi.resetModules();
  vi.doMock("../plugins/channel.ts", () => ({ pluginPreview: false, storeBuild: false }));
  try {
    const ui = await import("./ui-store.ts");
    const shortcuts = await import("./shortcuts.ts");
    const store = ui.createUiStore(key);
    try {
      const restored = store.getState();
      expect(restored.dest).toBe("workbench");
      expect(restored.groups[scope]).toEqual(createGroup([tab]));
      expect(restored.closed).toEqual([]);
      expect(restored.comp[tab]?.pluginEdit).toBeUndefined();
      expect(restored.drafts[tab]).toBe("My edits");
      expect(ui.DESTS).not.toContain("plugins");
      expect(ui.sanitizeRailPrefs({ order: ["plugins", "history"] }).order).not.toContain("plugins");
      expect(ui.detectRailPreset(ui.applyRailPreset("focused"))).toBe("focused");
      expect(shortcuts.SHORTCUTS.some((def) => def.id === "go-plugins")).toBe(false);
      const prefs = shortcuts.sanitizeShortcutPrefs({ bindings: { "go-plugins": ["⌘8"] } });
      expect(prefs.bindings["go-plugins"]).toBeUndefined();
    } finally {
      store.dispose();
    }
  } finally {
    vi.doUnmock("../plugins/channel.ts");
    vi.resetModules();
  }
});

describe("diff layout", () => {
  it.each([
    [null, "unified"],
    [{}, "unified"],
    [{ diffLayout: "unknown" }, "unified"],
    [{ diffLayout: "split" }, "split"],
    [{ diffLayout: "unified" }, "unified"],
  ] as const)("restores editor preferences %j with layout %s", (editor, expected) => {
    if (editor) localStorage.setItem(key, JSON.stringify({ prefs: { editor } }));
    const store = createUiStore(key);
    try {
      expect(store.getState().prefs.editor.diffLayout).toBe(expected);
    } finally {
      store.dispose();
    }
  });
});

describe("saved window groups", () => {
  it.each([null, { kind: "split", a: null, b: null }, { kind: "pane", tabs: 42 }, { kind: "unknown" }])(
    "seeds only the unrecoverable workspace for %j",
    (root) => {
      expect(activeKey(restore(root))).toBe("new:demo:initial");
    },
  );

  it("collapses a damaged branch and keeps the surviving pane and selected tab", () => {
    const root = { kind: "split", a: null, b: { kind: "split", a: saved, b: {} } };
    const group = restore(root, "gone");
    expect(group).toEqual({ root: saved, focus: "saved" });
    expect(activeKey(group)).toBe("agent:b");
  });

  it("repairs duplicate IDs, invalid geometry and malformed tabs without losing the selected tab", () => {
    const a = { ...saved, tabs: [null, "agent:b", 7, "agent:c"] };
    const b = { ...saved, tabs: ["agent:d"], act: 80 };
    const group = restore({ kind: "split", dir: "bad", ratio: -2, a, b });
    expect(group.root).toMatchObject({ kind: "split", dir: "row", ratio: 0.5 });
    expect(panes(group.root).map((pane) => [pane.tabs, pane.act])).toEqual([
      [["agent:b", "agent:c"], 0],
      [["agent:d"], 0],
    ]);
    expect(new Set(panes(group.root).map((pane) => pane.id)).size).toBe(2);
    expect(activeKey(group)).toBe("agent:b");
  });

  it("preserves a valid manual split and its empty focused pane across a subsequent save", () => {
    const split = splitEmptyPane(createGroup(["agent:a"]), "p1", "down", (prefix) => `${prefix}2`);
    const restored = restore(split.root, split.focus);
    expect(restored).toEqual(split);
    const store = createUiStore(key);
    const next = openTab(restored, "agent:next");
    store.setState({ groups: { ...store.getState().groups, [scope]: next } });
    store.dispose();
    const reloaded = createUiStore(key);
    expect(reloaded.getState().groups[scope]).toEqual(next);
    reloaded.dispose();
  });

  it("keeps a shallow sibling when a corrupt split chain exceeds the safe traversal depth", () => {
    let root: unknown = null;
    for (let i = 0; i < 500; i++) root = { kind: "split", a: root, b: null };
    expect(restore({ kind: "split", a: root, b: saved }).root).toEqual(saved);
  });

  it("ignores invalid closed tabs and retired scopes in unwrapped storage", () => {
    const tab = { scope, key: "agent:a" };
    localStorage.setItem(key, JSON.stringify({ groups: { goals: other, wiki: other }, closed: [{}, null, tab] }));
    const store = createUiStore(key);
    try {
      expect(store.getState().closed).toEqual([tab]);
      expect(store.getState().groups).toEqual({});
    } finally {
      store.dispose();
    }
  });
});
