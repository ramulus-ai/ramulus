import type { PluginSupport } from "@ramulus/core";
import { expect, it } from "vitest";
import { availableFormats, comparisonPageSource, starterSource, supportsChangeReview } from "./templates.ts";

const labels = {
  tests: "tests",
  area: "area",
  add: "add",
  changes: { staged: "Staged", unstaged: "Unstaged", empty: "No files", files: "Changed files" },
  report: {
    name: "Name",
    sample: "Sample data",
    coverage: "Test coverage",
    compare: "Compare modules",
    values: "Show all values",
  },
  links: { review: "Review", test: "Test", draft: 'Prepare "PR"' },
};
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

it("offers workbench contributions only on compatible Hosts and never templates a credential", () => {
  const current = { ...host, features: ["workbench-extensions"] };
  for (const key of ["tabTemplate", "themeTemplate", "providerTemplate"] as const) {
    const format = key === "tabTemplate" ? "TSX" : "TS";
    expect(availableFormats(key, host)).toEqual([]);
    expect(availableFormats(key, current)).toEqual([format]);
    const source = starterSource(key, format, 'Example "A"', labels, current);
    expect(source).toContain(JSON.stringify('Example "A"'));
    expect(source).not.toMatch(/apiKey|authorization|host\.full|fetch\(/i);
    expect(source).toContain(key === "tabTemplate" ? "tab: true" : "uses: []");
    if (key === "tabTemplate") expect(source).toContain('rows.length === 0 && <Text text={"No files"}');
  }
});

it("offers the section starter only for capable Hosts with changes access", () => {
  const current = { ...host, features: ["web-sections"] };
  expect(availableFormats("changeSections", host)).toEqual([]);
  expect(availableFormats("changeSections", { ...current, capabilities: [] })).toEqual([]);
  expect(availableFormats("changeSections", current)).toEqual(["TSX"]);
  const source = starterSource("changeSections", "TSX", 'Review "A"', labels, current);
  expect(source).toContain("ctx.workspace.changes()");
  expect(source).toContain("group.slice(0, 12)");
  expect(source).toContain('<WebView title={"Changed files"}>');
  expect(source).toContain("No files");
});

it("generates independent read-once width and height operations for supported local targets", () => {
  const local: PluginSupport = {
    ...host,
    entries: ["script", "toolRef"],
    capabilities: ["browser.session", "computer.window"],
  };
  expect(availableFormats("checkLayout", host)).toEqual([]);
  expect(availableFormats("checkLayout", local)).toEqual(["TS"]);
  expect(() => starterSource("checkLayout", "TS", "Layout", labels, host)).toThrow();
  const source = starterSource("checkLayout", "TS", "Layout", labels, local);
  expect(source).toContain('uses: ["browser.session","computer.window"]');
  expect(source.match(/defineOperation\(/g)).toHaveLength(4);
  expect(source).toContain('opRef: "width", sample: 1280');
  expect(source).toContain('opRef: "height", sample: 720');
  expect(source).not.toMatch(/network|screenshot|navigate|targetId|handle/);
  for (const selected of local.capabilities) {
    const single = starterSource("checkLayout", "TS", "Layout", labels, { ...local, capabilities: [selected] });
    expect(single).toContain(selected);
    expect(single.match(/defineOperation\(/g)).toHaveLength(2);
    expect(single).not.toContain(selected === "browser.session" ? "computer.window" : "browser.session");
  }
});

it("offers the coverage grid only for TSX on a graphics-capable script Host", () => {
  const current = { ...host, features: ["web-graphics"], capabilities: [] };
  expect(availableFormats("coverageTrend", { ...host, features: ["web-data-view", "web-sections"] })).toEqual([]);
  expect(availableFormats("coverageTrend", { ...current, entries: ["builtin"] })).toEqual([]);
  expect(availableFormats("coverageTrend", current)).toEqual(["TSX"]);
  expect(() => starterSource("coverageTrend", "TS", "Coverage", labels, current)).toThrow("incompatible_contract");
  const source = starterSource("coverageTrend", "TSX", 'Coverage "A"', labels, current);
  expect(source).toContain(JSON.stringify('Coverage "A"'));
  expect(source).toContain("uses: []");
  expect(source).toContain('<WebView title={"Compare modules"} layout="grid">');
  expect(source).toContain('<Toggle label={"Show all values"}');
  expect(source).toContain("show.value && <Text text={series}");
  expect(source).toContain('values.join("% → ")');
  expect(source).toContain("<line ");
  expect(source).toContain("<circle ");
  expect(source).not.toMatch(/workspace\.|https?:|fetch\(/);
});

it("pairs a static TSX table with an independent page that cycles through the same series", () => {
  const current = { ...host, features: ["web-program"], capabilities: [] };
  expect(availableFormats("compareModules", { ...host, features: ["web-data-view"] })).toEqual([]);
  expect(availableFormats("compareModules", { ...current, entries: ["builtin"] })).toEqual([]);
  expect(availableFormats("compareModules", current)).toEqual(["TSX"]);
  expect(() => starterSource("compareModules", "TSX", "Review", labels, host)).toThrow("incompatible_contract");
  const entry = starterSource("compareModules", "TSX", 'Compare "A"', labels, current);
  expect(entry).toContain(JSON.stringify('Compare "A"'));
  expect(entry).toContain('program="page.tsx"');
  expect(entry).toContain("uses: []");
  expect(entry).toContain("rows={rows} chartColumn={4}");
  const next = 'Next "module"';
  const page = comparisonPageSource({ ...labels.report, next, empty: "No rows" });
  expect(page).toContain(JSON.stringify(next));
  expect(page).toContain("index = (index + 1) % rows.length");
  expect(page).toContain("showValues = value");
  expect(page).toContain("showValues && <Text");
  expect(page).not.toMatch(/Editor|Search|Sync|workspace\.|fetch\(|https?:/);
});

it("offers the offline report only for TSX on a page-capable script Host", () => {
  const current = { ...host, features: ["web-data-view"], capabilities: [] };
  expect(availableFormats("offlineReport", host)).toEqual([]);
  expect(availableFormats("offlineReport", { ...current, entries: ["builtin"] })).toEqual([]);
  expect(availableFormats("offlineReport", current)).toEqual(["TSX"]);
  expect(() => starterSource("offlineReport", "TS", "Report", labels)).toThrow("incompatible_contract");
  const source = starterSource("offlineReport", "TSX", 'Report "A"', labels);
  expect(source).toContain(JSON.stringify('Report "A"'));
  expect(source).toContain("uses: []");
  expect(source).toContain("renderDetail={(row, index)");
  expect(source).toContain("chartColumn={1}");
  expect(source).toContain("sync/History.test.ts");
});

it("offers staging only as a separately approved follow-up to the newline fix", () => {
  const source = starterSource("finalLine", "TS", "Newline", labels);
  expect(source).toContain('optionalUses: ["git.stage"]');
  expect(source).toContain('uses: ["workspace.files.read","workspace.patch.propose","workspace.patch.apply"],');
  expect(source).not.toContain("git.push");
});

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
  expect(src).not.toContain("git.push");
});

it("keeps push optional on one local changes action, separate from staging and PRs", () => {
  expect(availableFormats("pushBranch", host)).toEqual([]);
  expect(availableFormats("pushBranch", { ...host, capabilities: [...host.capabilities, "git.push"] })).toEqual(["TS"]);
  const src = starterSource("pushBranch", "TS", "Publish", labels);
  expect(src).toContain('uses: ["workspace.changes.read","git.push"]');
  expect(src).toContain('id: "push"');
  expect(src).toContain('uses: ["workspace.changes.read"],');
  expect(src).toContain('optionalUses: ["git.push"]');
  expect(src).toContain("await ctx.workspace.changes()");
  expect(src).not.toMatch(/git\.pr\.draft|git\.stage|ctx\.git|request\(/);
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
  for (const [action, label] of Object.entries(labels.links))
    expect(src).toContain(`<ActionLink actionId="${action}" label={${JSON.stringify(label)}} />`);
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
