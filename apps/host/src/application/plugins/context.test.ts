import { expect, it } from "vitest";
import { hasPluginCapability, type PluginActor, pluginChannelSupports, requirePluginCapability } from "./context.ts";

const base: PluginActor = { id: "local-operator", kind: "operator", readOnly: false, session: "s" };

it("takes plugin bridge capabilities from the channel and both authenticated scopes", () => {
  expect(hasPluginCapability(base, "workspace.files.write")).toBe(true);
  expect(requirePluginCapability(base, "workspace.files.write")).toBe("workspace.files.write");
  expect(() =>
    requirePluginCapability({ ...base, capabilities: ["workspace.changes.read"] }, "workspace.files.write"),
  ).toThrow();
  expect(() =>
    requirePluginCapability(
      { ...base, capabilities: ["workspace.files.write"], delegated: ["workspace.changes.read"] },
      "workspace.files.write",
    ),
  ).toThrow();
  expect(() => requirePluginCapability({ ...base, session: "" }, "workspace.files.write")).toThrow();
  const webAgent: PluginActor = { ...base, id: "agent:one", kind: "agent", channel: "web" };
  expect(pluginChannelSupports(webAgent, "workspace.files.write")).toBe(true);
  expect(pluginChannelSupports(webAgent, "tool.invoke")).toBe(false);
  expect(hasPluginCapability(webAgent, "workspace.files.write")).toBe(true);
  expect(hasPluginCapability(webAgent, "tool.invoke")).toBe(false);
  expect(() => requirePluginCapability({ ...base, kind: "device" }, "workspace.files.write")).toThrow();
  const pairedAgent: PluginActor = { ...base, id: "agent:paired", kind: "agent", deviceGrant: "grant-1" };
  expect(pluginChannelSupports(pairedAgent, "workspace.changes.read")).toBe(true);
  expect(pluginChannelSupports(pairedAgent, "workspace.files.read")).toBe(false);
});
