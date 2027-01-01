import type { PluginSupport } from "@ramulus/core";
import { expect, it } from "vitest";
import {
  hasPluginCapability,
  type PluginActor,
  pluginChannelSupports,
  pluginSessionPolicy,
  pluginSupportForActor,
  requirePluginCapability,
} from "./context.ts";

const base: PluginActor = { id: "local-operator", kind: "operator", readOnly: false, session: "s" };

it("keeps native target selection local even when a caller otherwise has full access", () => {
  for (const cap of ["browser.session", "computer.window"] as const) {
    expect(requirePluginCapability(base, cap)).toBe(cap);
    for (const denied of [
      { ...base, channel: "web" as const },
      { ...base, readOnly: true },
      { ...base, browserSession: "paired" },
      { ...base, id: "agent:a", kind: "agent" as const, channel: "cli" as const },
      { ...base, delegated: [cap] },
      { ...base, upstream: ["other"], delegation: "delegated" },
      { ...base, deviceGrant: "paired" },
      { ...base, capabilities: [] },
    ])
      expect(hasPluginCapability(denied, cap)).toBe(false);
  }
});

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

const support: PluginSupport = {
  protocol: 1,
  hostApi: 1,
  sdkMajor: 1,
  sdkMinor: 2,
  views: [1],
  entries: ["builtin", "script", "host", "toolRef"],
  features: ["toggle", "private-directory", "personal-github", "model-review", "staged-test", "web-data-view"],
  capabilities: [
    "workspace.changes.read",
    "workspace.files.write",
    "host.full",
    "tool.invoke",
    "connector.call",
    "model.request",
    "task.run",
  ],
};
const agent: PluginActor = { ...base, id: "agent:one", kind: "agent" };

it("fails closed on an unknown or conflicting turn origin without losing paired builtin reads", () => {
  for (const actor of [
    agent,
    { ...agent, browserSession: "b", channel: "cli" as const },
    { ...base, browserSession: "b" },
    { ...base, id: "browser:b", channel: "cli" as const },
  ]) {
    expect(pluginSessionPolicy(actor).distributionId).toBe("unknown");
    expect(hasPluginCapability(actor, "workspace.changes.read")).toBe(false);
    expect(pluginSupportForActor(support, actor).entries).toEqual(["builtin"]);
  }
  const paired = { ...agent, channel: "cli" as const, deviceGrant: "g" };
  expect(requirePluginCapability(paired, "workspace.changes.read")).toBe("workspace.changes.read");
  expect(pluginSupportForActor(support, paired).capabilities).toEqual(["workspace.changes.read"]);
});

it("projects only what the origin and effective grants support without granting system trust", () => {
  const cli = { ...agent, channel: "cli" as const };
  expect(pluginSupportForActor(support, cli).entries).toContain("host");
  expect(hasPluginCapability(cli, "host.full")).toBe(false);
  expect(pluginSupportForActor(support, cli).features).not.toContain("personal-github");
  expect(pluginSupportForActor(support, base)).toEqual(support);
  for (const actor of [
    { ...base, id: "browser:b" },
    { ...agent, channel: "web" as const, browserSession: "b" },
  ]) {
    expect(pluginSupportForActor(support, actor)).toMatchObject({
      entries: ["builtin", "script"],
      capabilities: ["workspace.changes.read", "workspace.files.write", "model.request", "task.run"],
    });
  }
  for (const actor of [
    { ...cli, readOnly: true },
    { ...cli, delegated: ["workspace.changes.read" as const] },
  ]) {
    expect(pluginSupportForActor(support, actor)).toMatchObject({
      entries: ["builtin", "script"],
      capabilities: ["workspace.changes.read"],
      features: ["toggle", "web-data-view"],
    });
    expect(hasPluginCapability(actor, "workspace.changes.read")).toBe(true);
    for (const cap of ["workspace.files.write", "model.request", "state.write", "tool.invoke"] as const) {
      expect(hasPluginCapability(actor, cap)).toBe(false);
      expect(() => requirePluginCapability(actor, cap)).toThrow();
    }
  }
});
