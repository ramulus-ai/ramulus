import { expect, it } from "vitest";
import {
  PluginVersionChanges,
  pluginActionChanges,
  pluginDependencyChanges,
  pluginInstalledAccess,
} from "./changes.ts";
import type { PluginAction, PluginCapability } from "./manifest.ts";

const action = (
  id: string,
  uses: PluginCapability[] = [],
  optionalUses: PluginCapability[] = [],
  entry: Partial<PluginAction["entries"][number]> = {},
): PluginAction => ({
  id,
  uses,
  optionalUses,
  input: { kind: "string" },
  output: { kind: "string" },
  effects: [],
  examples: [],
  slots: [],
  entries: [
    {
      id: "tool",
      kind: "script",
      requires: uses,
      path: "plugin.ts",
      export: id,
      ...entry,
    } as PluginAction["entries"][number],
  ],
});

it("describes the exact installed actions in order without exposing unselected capabilities", () => {
  const installed = [
    action("read", ["workspace.changes.read"], ["state.read"]),
    action("hidden", ["host.full"]),
    action("format"),
  ];
  expect(pluginInstalledAccess(["format", "read"], installed)).toEqual([
    { id: "format", required: [], optional: [] },
    { id: "read", required: ["workspace.changes.read"], optional: ["state.read"] },
  ]);
  expect(pluginInstalledAccess(["format", "missing"], installed)).toBeUndefined();
  for (const optionalUses of [null, ["unknown.capability"]]) {
    expect(pluginInstalledAccess(["format"], [{ ...action("format"), optionalUses } as PluginAction])).toBeUndefined();
  }
});

it("reports changes to individual actions even when the package still asks for the same permissions", () => {
  const read = "workspace.changes.read";
  const changed = pluginActionChanges(
    [action("open", [read]), action("inspect", [], ["task.run"]), action("gone")],
    [action("open"), action("inspect", ["task.run", read]), action("new")],
  );
  const value = PluginVersionChanges.parse({ hasBaseline: true, actions: changed, dependencies: [] });
  expect(value.actions).toEqual([
    { id: "open", before: { required: [read], optional: [] }, after: { required: [], optional: [] } },
    {
      id: "inspect",
      before: { required: [], optional: ["task.run"] },
      after: { required: ["task.run", read], optional: [] },
    },
    { id: "new", after: { required: [], optional: [] } },
    { id: "gone", before: { required: [], optional: [] } },
  ]);
  expect(pluginActionChanges([action("check", ["task.run", read])], [action("check", [read, "task.run"])])).toEqual([]);
});

it("identifies changed operation references, service and request hooks without carrying user data", () => {
  const op = (opRef: string) => action("health", ["connector.call"], [], { kind: "toolRef", opRef });
  const tool = action("tool", ["host.full"], [], { kind: "host", onResponse: true });
  const changed = pluginActionChanges(
    [op("status"), tool],
    [op("probe"), action("tool", ["host.full"], [], { kind: "host", service: true })],
  );
  expect(changed).toMatchObject([
    { id: "health", before: { operation: "status" }, after: { operation: "probe" } },
    { id: "tool", before: { hook: "onResponse" }, after: { service: true } },
  ]);
  expect(
    PluginVersionChanges.safeParse({ hasBaseline: true, actions: [{ id: "tool" }], dependencies: [] }).success,
  ).toBe(false);
});

it("shows same-version dependency edits, additions and removals in name order", () => {
  const entry = { name: "utils", version: "1.2.0", license: "MIT", digest: "a".repeat(64) } as const;
  const next = { ...entry, digest: "b".repeat(64) };
  const added = { ...entry, name: "new" };
  const removed = { ...entry, name: "old" };
  const left = { ...entry, name: "keep" };
  const dependencies = pluginDependencyChanges([entry, removed, left], [left, added, next]);
  expect(PluginVersionChanges.parse({ hasBaseline: true, actions: [], dependencies }).dependencies).toEqual([
    { after: added },
    { before: removed },
    { before: entry, after: next },
  ]);
  expect(
    PluginVersionChanges.safeParse({
      hasBaseline: true,
      actions: [],
      dependencies: [{ before: added, after: removed }],
    }).success,
  ).toBe(false);
});
