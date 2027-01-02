import { expect, it } from "vitest";
import {
  PluginCommand,
  PluginFrame,
  type PluginInstallation,
  type PluginRun,
  remotePluginCommand,
  remotePluginFrame,
  remotePluginInstallation,
  remotePluginRun,
  storePluginCommand,
} from "../index.ts";

const panel: PluginInstallation = {
  workspaceId: "ws",
  installationId: "p-view",
  generation: 3,
  digest: "a".repeat(64),
  origin: "private",
  title: "Report",
  status: "active",
  view: "open",
  entry: "script",
  actions: ["open"],
};

it("keeps device sharing on the operator plane and limits paired calls to a parameterless panel", () => {
  const command = {
    type: "plugin.device.access",
    commandId: "command-1",
    workspaceId: "ws",
    installationId: panel.installationId,
    expectedGeneration: 3,
    digest: panel.digest,
    binding: "b".repeat(64),
    deviceId: "device-1",
    enabled: true,
  };
  expect(PluginCommand.parse(command)).toEqual(command);
  expect(PluginCommand.safeParse({ ...command, binding: undefined }).success).toBe(false);
  expect(storePluginCommand(command.type, command)).toBe(false);
  expect(remotePluginCommand(command.type, command)).toBe(false);
  const invoke = { workspaceId: "ws", installationId: "p-view", generation: 3, actionId: "open", input: {} };
  expect(remotePluginCommand("plugin.invoke", invoke)).toBe(true);
  expect(remotePluginCommand("plugin.invoke", { ...invoke, resourceRefs: [] })).toBe(true);
  expect(storePluginCommand("plugin.invoke", invoke)).toBe(false);
  for (const extra of [
    { workspaceId: "plugin-home" },
    { generation: 0 },
    { input: [] },
    { input: { text: "" } },
    { resourceRefs: ["file"] },
    { actionId: "write" },
    { force: true },
    { installationId: "builtin-changes-ranking" },
  ])
    expect(remotePluginCommand("plugin.invoke", { ...invoke, ...extra })).toBe(false);
  expect(remotePluginInstallation(panel, "ws")).toBe(true);
  expect(remotePluginInstallation({ ...panel, actions: ["open", "admin"] }, "ws")).toBe(false);
  expect(remotePluginInstallation({ ...panel, pinned: true }, "ws")).toBe(false);
  expect(remotePluginInstallation(panel, "other")).toBe(false);
});

it("projects inert data only, rejects unprojected nodes and binds the response to the run and generation", () => {
  const frame = PluginFrame.parse({
    protocol: 1,
    instance: "run-1",
    generation: 3,
    revision: 1,
    root: {
      kind: "panel",
      key: "root",
      title: "Report",
      children: [
        {
          kind: "stack",
          key: "top",
          children: [
            { kind: "text", key: "description", text: "Activity" },
            { kind: "toggle", key: "tests", event: "callback", label: "Tests", checked: false },
            { kind: "input", key: "field", event: "write", label: "Note", value: "private" },
            { kind: "actionLink", key: "action", actionId: "apply", label: "Apply" },
          ],
        },
        { kind: "webView", key: "table", title: "Changes", program: "page.tsx", columns: ["Lines"], rows: [[17]] },
      ],
    },
  });
  const projected = remotePluginFrame(frame)!;
  expect(JSON.stringify(projected)).toContain('"17"');
  expect(JSON.stringify(projected)).not.toMatch(/webView|page\.tsx|callback|private|actionId|event/);
  expect(remotePluginFrame({ ...frame, offlinePage: true })).toBeUndefined();
  const run: PluginRun = {
    workspaceId: "ws",
    runId: "run-1",
    installationId: panel.installationId,
    generation: 3,
    actionId: "open",
    mode: "read",
    status: "succeeded",
    frame: projected,
  };
  const accepts = (extra: Partial<PluginRun>) => remotePluginRun({ ...run, ...extra }, "ws", "run-1");
  expect(accepts({})).toBe(true);
  for (const extra of [
    { frame },
    { generation: 4 },
    { runId: "run-2" },
    { workspaceId: "other" },
    { actionId: "delete" },
    { result: "raw" },
    { frame: { ...projected, instance: "other" } },
  ])
    expect(accepts(extra)).toBe(false);
  expect(accepts({ diagnostic: { code: "type_error", retry: "none", file: "plugin.ts" } })).toBe(false);
});
