import type { PluginSupport } from "@ramulus/core";

const viewImport = 'import { Panel, Toggle, Meter, type Context } from "ramulus";';
function rankingView(label: string) {
  return [
    "",
    "export default async function Review(ctx: Context) {",
    '  const tests = ctx.flag("includeTests", false);',
    "  const { files } = await ctx.workspace.changes();",
    "  const rows = files",
    "    .filter(f => tests.value || !/\\.(test|spec)\\.[jt]sx?$/.test(f.path))",
    "    .flatMap(f => f.additions == null || f.deletions == null ? []",
    "      : [{ ...f, lines: f.additions + f.deletions }])",
    "    .sort((a, b) => b.lines - a.lines);",
    "  return <Panel title={meta.title}>",
    `    <Toggle label={${JSON.stringify(label)}} checked={tests.value} onChange={tests.set} />`,
    "    {rows.slice(0, 100).map(r => <Meter label={r.path} area={r.area} value={r.lines} max={rows[0].lines || 1} />)}",
    "  </Panel>;",
    "}",
    "",
  ].join("\n");
}

const reviewSteps = {
  modelReview: {
    read: "workspace.diff.read",
    step: "model.request",
    lines: [
      "  output: schema.object({ additions: schema.integer(), deletions: schema.integer() }),",
      "  async run(ctx) {",
      "    const { diff } = await ctx.workspace.diff();",
      '    const lines = diff.split("\\n");',
      '    const start = lines.findIndex(line => line.startsWith("@@"));',
      "    const changed = start < 0 ? [] : lines.slice(start + 1);",
      "    return {",
      '      additions: changed.filter(line => line.startsWith("+")).length,',
      '      deletions: changed.filter(line => line.startsWith("-")).length,',
      "    };",
      "  },",
    ],
  },
  stagedTest: {
    read: "workspace.files.read",
    step: "task.run",
    lines: [
      "  output: schema.object({ lines: schema.integer() }),",
      "  async run(ctx) {",
      "    const { text } = await ctx.workspace.file();",
      '    return { lines: text ? text.split("\\n").length - Number(text.endsWith("\\n")) : 0 };',
      "  },",
    ],
  },
  pullDraft: {
    read: "workspace.changes.read",
    step: "git.pr.draft",
    lines: [
      "  output: schema.object({ title: schema.string(), body: schema.string(), localChanges: schema.integer() }),",
      "  async run(ctx) {",
      "    const { files } = await ctx.workspace.changes();",
      '    return { title: meta.title, body: "", localChanges: files.length };',
      "  },",
    ],
  },
} as const;

export function supportsChangeReview(host: PluginSupport | null) {
  return (
    !!host?.entries.includes("script") &&
    host.features.includes("optional-steps") &&
    Object.values(reviewSteps).every(({ read }) => host.capabilities.includes(read))
  );
}

function reviewTemplate(starter: keyof typeof reviewSteps | "piReview" | "changeReview", name: string, panel?: string) {
  // The combined template never requires a connector. Standalone templates
  // keep their original action IDs and work on earlier Hosts.
  const combined = starter === "changeReview";
  const actions = combined
    ? [reviewSteps.modelReview, reviewSteps.stagedTest, reviewSteps.pullDraft]
    : [starter === "piReview" ? { ...reviewSteps.modelReview, step: "agent.delegate" } : reviewSteps[starter]];
  const capabilities = actions.flatMap(({ read, step }) => [read, step]);
  return [
    'import { defineAction, schema } from "ramulus";',
    ...(panel === undefined ? [] : [viewImport]),
    "",
    `export const meta = { title: ${name}, uses: ${JSON.stringify(capabilities)}${panel === undefined ? "" : ', viewUses: ["workspace.changes.read"]'} };`,
    ...(panel === undefined ? [] : [rankingView(panel)]),
    ...actions.flatMap(({ read, step, lines }) => {
      const id = step === "git.pr.draft" ? "draft" : combined && step === "task.run" ? "test" : "review";
      return [
        "",
        `export const ${id} = defineAction({`,
        `  id: "${id}",`,
        `  uses: ${JSON.stringify(combined ? [read] : [read, step])},`,
        ...(combined ? [`  optionalUses: ["${step}"],`] : []),
        "  input: schema.object({}),",
        ...lines,
        "});",
      ];
    }),
    "",
  ].join("\n");
}

export type Starter =
  | "dedupe"
  | "ranking"
  | "changeCount"
  | "counter"
  | "finalLine"
  | "stagedTest"
  | "pullDraft"
  | "modelReview"
  | "piReview"
  | "changeReview";
export type SourceFormat = "TS" | "TSX";
export const starterFormats: Record<Starter, readonly SourceFormat[]> = {
  dedupe: ["TS"],
  ranking: ["TSX"],
  changeCount: ["TS"],
  counter: ["TSX"],
  changeReview: ["TS", "TSX"],
  finalLine: ["TS"],
  stagedTest: ["TS"],
  pullDraft: ["TS"],
  modelReview: ["TS"],
  piReview: ["TS"],
};
export function availableFormats(starter: Starter, host: PluginSupport | null) {
  if (!host?.entries.includes("script")) return [];
  return starterFormats[starter].filter(
    (format) =>
      format !== "TSX" ||
      starter !== "changeReview" ||
      (supportsChangeReview(host) && host.features.includes("view-uses")),
  );
}

export function starterSource(
  starter: Starter,
  format: SourceFormat,
  title: string,
  labels: { tests: string; add: string; area: string },
) {
  if (!starterFormats[starter].includes(format)) throw Error("incompatible_contract");
  const name = JSON.stringify(title);
  if (starter === "dedupe")
    return [
      'import { defineAction, schema } from "ramulus";',
      "",
      "function transform(text: string) {",
      '  return [...new Set(text.split(/\\r?\\n/))].join("\\n");',
      "}",
      "",
      `export const meta = { title: ${name}, uses: [] };`,
      "export const dedupe = defineAction({",
      '  id: "dedupe", input: schema.string(), output: schema.string(), uses: [],',
      "  run(_ctx, text) { return transform(text); }",
      "});",
      "",
    ].join("\n");
  if (starter === "counter")
    return [
      'import { Button, Panel, Text, type Context } from "ramulus";',
      "",
      `export const meta = { title: ${name}, uses: ["state.read", "state.write"], state: { total: 0 } };`,
      "",
      "export default function Counter(ctx: Context) {",
      '  const total = Number(ctx.state.read("total"));',
      "  return <Panel title={meta.title}>",
      "    <Text text={String(total)} />",
      `    <Button label={${JSON.stringify(labels.add)}} onClick={() => ctx.state.write("total", total + 1)} />`,
      "  </Panel>;",
      "}",
      "",
    ].join("\n");
  if (
    starter === "changeReview" ||
    starter === "modelReview" ||
    starter === "piReview" ||
    starter === "pullDraft" ||
    starter === "stagedTest"
  )
    return reviewTemplate(starter, name, format === "TSX" ? labels.tests : undefined);
  if (starter === "finalLine") {
    const capabilities = '["workspace.files.read", "workspace.patch.propose", "workspace.patch.apply"]';
    return [
      'import { defineAction, schema } from "ramulus";',
      "",
      `export const meta = { title: ${name}, uses: ${capabilities} };`,
      "export const review = defineAction({",
      '  id: "review",',
      `  uses: ${capabilities},`,
      "  input: schema.object({}),",
      "  output: schema.object({ changed: schema.boolean() }),",
      "  async run(ctx) {",
      "    const { text } = await ctx.workspace.file();",
      '    const changed = text.length > 0 && !text.endsWith("\\n");',
      '    if (changed) ctx.workspace.propose(text + (text.includes("\\r\\n") ? "\\r\\n" : "\\n"));',
      "    return { changed };",
      "  },",
      "});",
      "",
    ].join("\n");
  }
  if (format === "TSX")
    return [
      viewImport,
      "",
      `export const meta = { title: ${name}, uses: ["workspace.changes.read"] };`,
      rankingView(labels.tests),
    ].join("\n");
  return [
    'import { defineAction, schema } from "ramulus";',
    "",
    `export const meta = { title: ${name}, uses: ["workspace.changes.read"] };`,
    "export const count = defineAction({",
    '  id: "count",',
    "  input: schema.object({ staged: schema.boolean() }),",
    "  output: schema.object({ total: schema.integer({ min: 0 }) }),",
    '  uses: ["workspace.changes.read"],',
    "  async run(ctx, input) {",
    "    const { files } = await ctx.workspace.changes();",
    '    return { total: files.filter(f => !input.staged || f.area === "staged").length };',
    "  }",
    "});",
    "",
  ].join("\n");
}
