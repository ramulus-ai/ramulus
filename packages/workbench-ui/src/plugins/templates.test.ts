import type { PluginSupport } from "@ramulus/core";
import { expect, it } from "vitest";
import { availableFormats, starterSource, supportsChangeReview } from "./templates.ts";

const labels = { tests: "tests", area: "area", add: "add" };
const host: PluginSupport = {
  protocol: 1,
  sdkMajor: 1,
  sdkMinor: 2,
  hostApi: 1,
  views: [1],
  features: ["optional-steps"],
  entries: ["script"],
  capabilities: ["workspace.diff.read", "workspace.files.read", "workspace.changes.read"],
};

it("requires three local reads and optional steps, even when all connectors are absent", () => {
  expect(supportsChangeReview(host)).toBe(true);
  expect(supportsChangeReview(null)).toBe(false);
  expect(supportsChangeReview({ ...host, entries: ["builtin"] })).toBe(false);
  expect(supportsChangeReview({ ...host, features: [] })).toBe(false);
  for (const cap of host.capabilities) {
    expect(supportsChangeReview({ ...host, capabilities: host.capabilities.filter((item) => item !== cap) })).toBe(
      false,
    );
  }
});

it.each(["TS"] as const)("offers independent %s review, test and pull actions with optional follow-ups", (format) => {
  const title = 'Review "today"\nShared';
  const src = starterSource("changeReview", format, title, labels);
  expect(src).toContain(JSON.stringify(title));
  const sections = src.split("defineAction({");
  expect(sections).toHaveLength(4);
  const steps = ["model.request", "task.run", "git.pr.draft"];
  for (const [i, id] of ["review", "test", "draft"].entries()) {
    expect(sections[0]).toContain(steps[i]);
    const action = sections[i + 1]!;
    expect(action).toContain(`id: "${id}"`);
    expect(action).toContain(`uses: ${JSON.stringify([host.capabilities[i]])}`);
    expect(action).toContain(`optionalUses: ${JSON.stringify([steps[i]])}`);
  }
  expect(src).not.toContain("agent.delegate");
});

it("offers the TSX ranking alongside the three local actions only on a Host that scopes views", () => {
  const current = { ...host, features: [...host.features, "view-uses"] };
  expect(availableFormats("changeReview", current)).toEqual(["TS", "TSX"]);
  expect(availableFormats("changeReview", host)).toEqual(["TS"]);
  expect(availableFormats("changeReview", null)).not.toContain("TSX");
  expect(availableFormats("ranking", host)).toContain("TSX");
  expect(availableFormats("counter", host)).toEqual(["TSX"]);
  const src = starterSource("changeReview", "TSX", 'Title "A"', labels);
  expect(src).toContain('viewUses: ["workspace.changes.read"]');
  expect(src).toContain("export default async function Review");
  expect(src).toContain('ctx.flag("includeTests", false)');
  expect(src.split("defineAction({")).toHaveLength(4);
});

it("keeps focused starters compatible with Hosts that lack optional steps", () => {
  for (const key of ["modelReview", "piReview", "stagedTest", "pullDraft"] as const) {
    const src = starterSource(key, "TS", "Example", labels);
    expect(src).not.toContain("optionalUses");
    expect(src.split("defineAction({")).toHaveLength(2);
    expect(src).toContain(key === "pullDraft" ? 'id: "draft"' : 'id: "review"');
  }
});

it("starts with one text action and offers only executable TypeScript templates", () => {
  const text = starterSource("dedupe", "TS", "Test", labels);
  expect(text).toContain("function transform(text: string)");
  expect(text).toContain("uses: []");
  expect(text).toContain("input: schema.string(), output: schema.string()");
  expect(availableFormats("dedupe", host)).toEqual(["TS"]);
  expect(availableFormats("ranking", host)).toEqual(["TSX"]);
  expect(availableFormats("dedupe", null)).toEqual([]);
  expect(starterSource("changeCount", "TS", "Count", labels)).toContain("staged: schema.boolean()");
});
