import type { PluginInstallation } from "@ramulus/core";
import { expect, it } from "vitest";
import { changeRoutes, changeScope, panelIdentity, samePluginInstallation } from "./change-routes.ts";

const item: PluginInstallation = {
  origin: "private",
  status: "active",
  title: "Changes by line count",
  generation: 1,
  digest: "0".repeat(64),
  installationId: "custom",
  actions: ["open"],
  workspaceId: "w",
  changeSlots: ["selection", "conversation.result", "workspace.panel"],
};
const options = { operator: true, paused: false, store: false };
const scope = changeScope("selection", ["src/a.ts", "src/a.ts"])!;
const turn = changeScope("conversation.result", ["src/a.ts"])!;
const panel = changeScope("workspace.panel")!;
const builtin: PluginInstallation = {
  ...item,
  origin: "builtin",
  title: "plugins.ranking",
  installationId: "builtin-changes-ranking",
  actions: ["open", "count"],
};
it("never widens an empty, oversized or external file selection into a whole-workspace invocation", () => {
  expect(scope).toEqual({ slot: "selection", paths: ["src/a.ts"] });
  expect(changeScope("workspace.panel", ["x"])).toBeNull();
  for (const paths of [
    undefined,
    [],
    [""],
    ["x", "../y"],
    ["/tmp/x"],
    ["X:/x"],
    ["a\u202eb"],
    ["a\\b"],
    Array.from({ length: 1001 }, (_, i) => String(i)),
    Array.from({ length: 60 }, (_, i) => "a".repeat(3000) + i),
  ]) {
    expect(changeScope("conversation.result", paths)).toBeNull();
  }
});
it("uses declared slots and installation IDs, never a matching title or a different workspace", () => {
  for (const context of [scope, turn, panel]) {
    expect(changeRoutes(item, "w", context, options)).toEqual([{ scope: context, action: "open", review: false }]);
    expect(changeRoutes(item, "elsewhere", context, options)).toEqual([]);
    expect(changeRoutes({ ...item, status: "removed" }, "w", context, options)).toEqual([]);
    expect(changeRoutes({ ...item, changeSlots: [] }, "w", context, options)).toEqual([]);
    expect(changeRoutes(item, "w", context, { ...options, store: true })).toEqual([]);
    expect(changeRoutes(item, "w", context, { ...options, paused: true })).toEqual([]);
    expect(changeRoutes(builtin, "w", context, { ...options, store: true, paused: true })).toHaveLength(1);
  }
  const { changeSlots: _, ...legacy } = item;
  expect(changeRoutes(legacy, "w", scope, options)).toEqual([]);
});
it("closes an active selection when the installation is replaced or loses its identity", () => {
  const selected = { ...item, installedGeneration: 1 };
  expect(samePluginInstallation(selected, { ...selected, generation: 2 })).toBe(true);
  expect(samePluginInstallation(selected, { ...selected, installedGeneration: 3, generation: 3 })).toBe(false);
  expect(samePluginInstallation(selected, item)).toBe(false);
  expect(samePluginInstallation(item, { ...item })).toBe(true);
  for (const other of [
    builtin,
    { ...selected, workspaceId: "other" },
    { ...selected, installationId: "copy" },
    { ...selected, origin: "builtin" as const },
  ])
    expect(samePluginInstallation(selected, other)).toBe(false);
});
it("retains a pin across upgrades but never applies it to a new installation, action or origin", () => {
  const initial = { ...item, installedGeneration: 1 };
  expect(panelIdentity(item)).toBeNull();
  expect(panelIdentity(initial)).toBeTruthy();
  expect(panelIdentity({ ...initial, generation: 2 })).toBe(panelIdentity(initial));
  expect(panelIdentity({ ...initial, generation: 3, installedGeneration: 3 })).not.toBe(panelIdentity(initial));
  expect(panelIdentity({ ...initial, actions: ["count"] })).not.toBe(panelIdentity(initial));
  expect(panelIdentity({ ...initial, origin: "builtin" })).not.toBe(panelIdentity(initial));
});
it("keeps staged actions behind file review even in a mixed bundle, never in a conversation", () => {
  const script: PluginInstallation = {
    ...item,
    entry: "script",
    view: "open",
    actions: ["open", "test", "draft"],
    selectionActions: ["test", "removed"],
  };
  expect(changeRoutes(script, "w", scope, options)).toMatchObject([
    { action: "open", review: false },
    { action: "test", review: true },
  ]);
  expect(changeRoutes(script, "w", scope, { ...options, operator: false })).toMatchObject([
    { action: "open", review: false },
  ]);
  expect(changeRoutes({ ...script, unavailableActions: ["test"] }, "w", scope, options)).toMatchObject([
    { action: "open", review: false },
  ]);
  expect(changeRoutes({ ...script, unavailableActions: ["open"] }, "w", scope, options)).toMatchObject([
    { action: "test", review: true },
  ]);
  expect(changeRoutes({ ...script, unavailableActions: ["open"] }, "w", panel, options)).toEqual([]);
  expect(changeRoutes(script, "w", turn, options)).toMatchObject([{ action: "open", review: false }]);
  expect(changeRoutes({ ...script, selectionActions: ["open"] }, "w", scope, options)).toMatchObject([
    { action: "open", review: true },
  ]);
});
