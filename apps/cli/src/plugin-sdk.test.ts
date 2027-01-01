import type { PluginSupport } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { runCli } from "./cli.ts";
import { buildSdkCatalogue } from "./commands/plugin-sdk.ts";
import * as connection from "./framework/client.ts";

const minimalSupport = (overrides: Partial<PluginSupport> = {}): PluginSupport => ({
  protocol: 1,
  sdkMajor: 1,
  sdkMinor: 2,
  hostApi: 1,
  views: [1],
  entries: ["builtin"],
  features: [],
  capabilities: ["workspace.changes.read"],
  ...overrides,
});

it("projects author SDK entries against live Host support", () => {
  const catalogue = buildSdkCatalogue(minimalSupport());
  const tab = catalogue.items.find((item) => item.name === "example.tab");
  const project = catalogue.items.find((item) => item.name === "example.project");
  const changes = catalogue.items.find((item) => item.name === "ctx.workspace.changes");

  expect(tab).toMatchObject({
    available: false,
    missingEntries: ["script"],
    missingFeatures: ["workbench-extensions"],
  });
  expect(project).toMatchObject({
    available: false,
    missingEntries: ["script", "toolRef"],
    missingCapabilities: ["tool.invoke"],
  });
  expect(changes).toMatchObject({ available: false, missingEntries: ["script"], missingCapabilities: [] });
  expect(catalogue.items.every((item) => !item.available)).toBe(true);
  expect(catalogue.groups.find((group) => group.name === "example")?.count).toBeGreaterThan(3);
});

it("accepts a private script, tool reference and Workbench extension when advertised", () => {
  const catalogue = buildSdkCatalogue(
    minimalSupport({
      entries: ["builtin", "script", "toolRef", "host"],
      features: ["workbench-extensions"],
      capabilities: ["workspace.changes.read", "tool.invoke", "host.full"],
    }),
  );
  expect(catalogue.items.find((item) => item.name === "example.tab")?.available).toBe(true);
  expect(catalogue.items.find((item) => item.name === "example.project")?.available).toBe(true);
  expect(catalogue.items.find((item) => item.name === "defineHost")?.available).toBe(true);
});

it("distinguishes the tab declaration from its example and gates optional SDK features", () => {
  const catalogue = buildSdkCatalogue(
    minimalSupport({
      entries: ["builtin", "script", "toolRef"],
      features: ["workbench-extensions"],
      capabilities: ["connector.call", "state.read", "state.write"],
    }),
  );
  const entry = (name: string) => catalogue.items.find((item) => item.name === name);
  expect(entry("meta.tab")?.available).toBe(true);
  expect(entry("example.tab")?.missingCapabilities).toEqual(["workspace.changes.read"]);
  expect(entry("schema.string")?.available).toBe(true);
  expect(entry("ctx.state.read")?.missingFeatures).toEqual(["private-state"]);
  expect(entry("defineOperation")?.available).toBe(true);
  expect(entry("defineOperation")?.signature?.match(/export function defineOperation/g)).toHaveLength(2);
  expect(entry("example.project")?.available).toBe(false);
  expect(entry("example.action")?.missingFeatures).toEqual(["action-docs"]);
  expect(entry("SKILL.md")?.missingFeatures).toEqual(["action-guide"]);
  expect(entry("List")?.signature).toContain("List:View");
  expect(entry("Stack")?.signature).not.toContain("List:View");
  expect(entry("PageContext")?.missingFeatures).toEqual(["web-program"]);
});

it("serves SDK queries through the plugin CLI with live support", async () => {
  const close = vi.fn();
  const target = vi.spyOn(connection, "resolveSingleTarget").mockResolvedValue({
    label: "test",
    local: true,
    agentMode: false,
    client: {
      plugins: { capabilities: vi.fn().mockResolvedValue(minimalSupport({ entries: ["builtin", "script"] })) },
    } as unknown as connection.TargetConnection["client"],
    close,
  });
  try {
    const result = await runCli(["plugin", "sdk", "describe", "workspace.changes", "--json"], {});
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).data.item.name).toBe("ctx.workspace.changes");
    expect(JSON.parse(result.stdout).data.item.available).toBe(true);
    const search = await runCli(["plugin", "sdk", "search", "主题", "--json"], {});
    expect(JSON.parse(search.stdout).data.matches).toContainEqual(expect.objectContaining({ name: "meta.theme" }));
    const example = await runCli(["plugin", "sdk", "examples", "defineAction", "--json"], {});
    expect(JSON.parse(example.stdout).data.examples[0].example).toContain("examples:");
    for (const query of ["duplicate lines", "按行去重"]) {
      const found = await runCli(["plugin", "sdk", "examples", query, "--json"], {});
      expect(JSON.parse(found.stdout).data.examples[0].name).toBe("example.action");
    }
    expect(close).toHaveBeenCalledTimes(5);
  } finally {
    target.mockRestore();
  }
}, 120_000);
