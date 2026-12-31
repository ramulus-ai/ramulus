import type { PluginSupport } from "@ramulus/core";

const viewImport = (links = false) =>
  `import { Panel, Toggle, Meter, ${links ? "ActionLink, " : ""}type Context } from "ramulus";`;
type ReviewLinks = Record<"review" | "test" | "draft", string>;
function rankingView(label: string, links?: ReviewLinks, empty?: string) {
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
    ...(links
      ? (["review", "test", "draft"] as const).map(
          (id) => `    <ActionLink actionId="${id}" label={${JSON.stringify(links[id])}} />`,
        )
      : []),
    `    <Toggle label={${JSON.stringify(label)}} checked={tests.value} onChange={tests.set} />`,
    ...(empty ? [`    {rows.length === 0 && <Text text={${JSON.stringify(empty)}} />}`] : []),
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
  pushBranch: {
    read: "workspace.changes.read",
    step: "git.push",
    lines: [
      "  output: schema.object({ uncommittedFiles: schema.integer() }),",
      "  async run(ctx) {",
      "    const { files } = await ctx.workspace.changes();",
      "    return { uncommittedFiles: files.length };",
      "  },",
    ],
  },
} as const;
const changeReviewSteps = [reviewSteps.modelReview, reviewSteps.stagedTest, reviewSteps.pullDraft];

export function supportsChangeReview(host: PluginSupport | null) {
  return (
    !!host?.entries.includes("script") &&
    host.features.includes("optional-steps") &&
    changeReviewSteps.every(({ read }) => host.capabilities.includes(read))
  );
}

function reviewTemplate(
  starter: keyof typeof reviewSteps | "piReview" | "changeReview",
  name: string,
  panel?: { tests: string; links: ReviewLinks },
) {
  // The combined template never requires a connector. Standalone templates
  // keep their original action IDs and work on earlier Hosts.
  const combined = starter === "changeReview";
  const actions = combined
    ? changeReviewSteps
    : [starter === "piReview" ? { ...reviewSteps.modelReview, step: "agent.delegate" } : reviewSteps[starter]];
  const capabilities = actions.flatMap(({ read, step }) => [read, step]);
  return [
    'import { defineAction, schema } from "ramulus";',
    ...(panel === undefined ? [] : [viewImport(true)]),
    "",
    `export const meta = { title: ${name}, uses: ${JSON.stringify(capabilities)}${panel === undefined ? "" : ', viewUses: ["workspace.changes.read"]'} };`,
    ...(panel === undefined ? [] : [rankingView(panel.tests, panel.links)]),
    ...actions.flatMap(({ read, step, lines }) => {
      const id =
        step === "git.push"
          ? "push"
          : step === "git.pr.draft"
            ? "draft"
            : combined && step === "task.run"
              ? "test"
              : "review";
      const optional = combined || step === "git.push";
      return [
        "",
        `export const ${id} = defineAction({`,
        `  id: "${id}",`,
        `  uses: ${JSON.stringify(optional ? [read] : [read, step])},`,
        ...(optional ? [`  optionalUses: ["${step}"],`] : []),
        "  input: schema.object({}),",
        ...lines,
        "});",
      ];
    }),
    "",
  ].join("\n");
}

export type Starter =
  | "tabTemplate"
  | "themeTemplate"
  | "providerTemplate"
  | "dedupe"
  | "compareModules"
  | "coverageTrend"
  | "offlineReport"
  | "changeSections"
  | "ranking"
  | "changeCount"
  | "counter"
  | "finalLine"
  | "stagedTest"
  | "pullDraft"
  | "pushBranch"
  | "checkLayout"
  | "modelReview"
  | "piReview"
  | "changeReview";
export type SourceFormat = "TS" | "TSX";
export const starterFormats: Record<Starter, readonly SourceFormat[]> = {
  tabTemplate: ["TSX"],
  themeTemplate: ["TS"],
  providerTemplate: ["TS"],
  dedupe: ["TS"],
  compareModules: ["TSX"],
  coverageTrend: ["TSX"],
  offlineReport: ["TSX"],
  changeSections: ["TSX"],
  ranking: ["TSX"],
  changeCount: ["TS"],
  counter: ["TSX"],
  changeReview: ["TS", "TSX"],
  finalLine: ["TS"],
  stagedTest: ["TS"],
  pullDraft: ["TS"],
  pushBranch: ["TS"],
  checkLayout: ["TS"],
  modelReview: ["TS"],
  piReview: ["TS"],
};
function measurementUses(host: PluginSupport | null) {
  return (["browser.session", "computer.window"] as const).filter(
    (cap) => host?.entries.includes("toolRef") && host.capabilities.includes(cap),
  );
}
export function availableFormats(starter: Starter, host: PluginSupport | null) {
  if (!host?.entries.includes("script")) return [];
  if (starter === "tabTemplate" || starter === "themeTemplate" || starter === "providerTemplate") {
    if (!host.features.includes("workbench-extensions")) return [];
    if (starter === "tabTemplate" && !host.capabilities.includes("workspace.changes.read")) return [];
  }
  if (starter === "compareModules" && !host.features.includes("web-program")) return [];
  if (starter === "pushBranch" && !host.capabilities.includes("git.push")) return [];
  if (starter === "checkLayout" && !measurementUses(host).length) return [];
  if (starter === "coverageTrend" && !host.features.includes("web-graphics")) return [];
  if (starter === "offlineReport" && !host.features.includes("web-data-view")) return [];
  if (
    starter === "changeSections" &&
    (!host.features.includes("web-sections") || !host.capabilities.includes("workspace.changes.read"))
  )
    return [];
  return starterFormats[starter].filter(
    (format) =>
      format !== "TSX" ||
      starter !== "changeReview" ||
      (supportsChangeReview(host) && host.features.includes("view-uses")),
  );
}

/** The table in plugin.tsx is the only data source. Page state lives in the
 * render closure, so moving between rows keeps the user's detail preference. */
export function comparisonPageSource(labels: { coverage: string; next: string; values: string; empty: string }) {
  return [
    'import { definePage, Panel, Text, Button, Toggle } from "ramulus";',
    "",
    "export default definePage(({ rows }) => {",
    "  let index = 0;",
    "  let showValues = false;",
    "  return () => {",
    "    const row = rows[index];",
    `    if (!row) return <Panel title={${JSON.stringify(labels.empty)}} />;`,
    "    const scores = row.slice(1).map(Number);",
    "    const latest = scores[scores.length - 1] ?? 0;",
    '    const series = scores.join("% → ") + "%";',
    '    const tone = latest >= 90 ? "success" : latest < 70 ? "warning" : "info";',
    "    const step = 224 / Math.max(1, scores.length - 1);",
    "    const points = scores.map((n, i) => ({ x: 8 + i * step, y: 40 - n * 0.36 }));",
    '    return <Panel title={row[0] + " · " + latest + "%"}>',
    `      <svg width={240} height={44} aria-label={${JSON.stringify(labels.coverage)} + " · " + series}>`,
    "        {points.slice(1).map((p, i) => <line x1={points[i]!.x} y1={points[i]!.y}",
    "          x2={p.x} y2={p.y} stroke={tone} />)}",
    "        {points.map((p, i) => <circle cx={p.x} cy={p.y} r={i === points.length - 1 ? 4 : 2} fill={tone} />)}",
    "      </svg>",
    `      <Toggle label={${JSON.stringify(labels.values)}} checked={showValues}`,
    "        onChange={value => { showValues = value; }} />",
    "      {showValues && <Text text={series} />}",
    `      <Button label={${JSON.stringify(labels.next)}}`,
    "        onClick={() => { index = (index + 1) % rows.length; }} />",
    "    </Panel>;",
    "  };",
    "});",
    "",
  ].join("\n");
}

export function starterSource(
  starter: Starter,
  format: SourceFormat,
  title: string,
  labels: {
    tests: string;
    add: string;
    area: string;
    links: ReviewLinks;
    changes: { staged: string; unstaged: string; empty: string; files: string };
    report: { name: string; sample: string; coverage: string; compare: string; values: string };
  },
  host: PluginSupport | null = null,
) {
  if (!starterFormats[starter].includes(format)) throw Error("incompatible_contract");
  const name = JSON.stringify(title);
  if (starter === "themeTemplate" || starter === "providerTemplate" || starter === "tabTemplate") {
    if (!availableFormats(starter, host).length) throw Error("incompatible_contract");
    if (starter === "tabTemplate")
      return [
        'import { Panel, Toggle, Meter, Text, type Context } from "ramulus";',
        "",
        `export const meta = { title: ${name}, uses: ["workspace.changes.read"], tab: true };`,
        rankingView(labels.tests, undefined, labels.changes.empty),
      ].join("\n");
    return [
      'import type { Meta } from "ramulus";',
      "",
      "export const meta = {",
      `  title: ${name},`,
      "  uses: [],",
      ...(starter === "themeTemplate"
        ? [
            "  theme: {",
            '    light: { base: "#f4f8f4", accent: "#18765c", contrast: 55 },',
            '    dark: { base: "#162822", accent: "#77dcb9", contrast: 55 },',
            "  },",
          ]
        : [
            "  provider: {",
            '    protocol: "openai",',
            '    baseUrl: "https://models.example.com/v1",',
            '    models: ["example-model"],',
            "  },",
          ]),
      "} satisfies Meta;",
      "",
    ].join("\n");
  }
  if (starter === "compareModules") {
    if (!availableFormats(starter, host).length) throw Error("incompatible_contract");
    return [
      'import { Panel, WebView } from "ramulus";',
      "",
      `export const meta = { title: ${name}, uses: [] };`,
      "const rows = [",
      '  ["Editor", 48, 72, 88, 96],',
      '  ["Search", 82, 72, 79, 87],',
      '  ["Sync", 36, 63, 73, 68],',
      "] as const;",
      "",
      "export default () => <Panel title={meta.title}>",
      `  <WebView title={${JSON.stringify(labels.report.coverage)}} program="page.tsx"`,
      `    columns={[${JSON.stringify(labels.report.name)}, "#1", "#2", "#3", "#4"]}`,
      "    rows={rows} chartColumn={4} />",
      "</Panel>;",
      "",
    ].join("\n");
  }
  if (starter === "checkLayout") {
    const uses = measurementUses(host);
    if (!uses.length) throw Error("incompatible_contract");
    return [
      'import { defineOperation } from "ramulus";',
      "",
      `export const meta = { title: ${name}, uses: ${JSON.stringify(uses)} as const };`,
      ...uses.flatMap((capability) => {
        const kind = capability === "browser.session" ? "browser" : "window";
        return (["width", "height"] as const).flatMap((dimension) => [
          "",
          `export const ${kind}${dimension === "width" ? "Width" : "Height"} = defineOperation({`,
          `  id: "${kind}-${dimension}", capability: "${capability}",`,
          `  opRef: "${dimension}", sample: ${dimension === "width" ? 1280 : 720},`,
          "});",
        ]);
      }),
      "",
    ].join("\n");
  }
  if (starter === "changeSections") {
    const { staged, unstaged, empty, files } = labels.changes;
    return [
      'import { Panel, WebView, Text, type Context } from "ramulus";',
      "",
      `export const meta = { title: ${name}, uses: ["workspace.changes.read"] };`,
      `const areas = ${JSON.stringify({ staged, unstaged })} as const;`,
      "",
      "export default async function Changes(ctx: Context) {",
      "  const { files } = await ctx.workspace.changes();",
      "  return <Panel title={meta.title}>",
      `    <WebView title={${JSON.stringify(files)}}>`,
      '      {(["staged", "unstaged"] as const).map(area => {',
      "        const group = files.filter(f => f.area === area);",
      "        const visible = group.slice(0, 12);",
      '        const count = visible.length < group.length ? visible.length + " / " + group.length : group.length;',
      '        return <Panel key={area} title={areas[area] + " · " + count}>',
      `          {visible.length === 0 && <Text text={${JSON.stringify(empty)}} />}`,
      '          {visible.map(f => <Text text={f.status + "  " + f.path} />)}',
      "        </Panel>;",
      "      })}",
      "    </WebView>",
      "  </Panel>;",
      "}",
      "",
    ].join("\n");
  }
  if (starter === "coverageTrend")
    return [
      'import { Panel, WebView, Text, Toggle, type Context } from "ramulus";',
      "",
      `export const meta = { title: ${name}, uses: [] };`,
      "const modules = [",
      '  { name: "Editor", values: [48, 58, 52, 71, 78, 74, 88, 96] },',
      '  { name: "Search", values: [82, 77, 85, 72, 58, 66, 79, 87] },',
      '  { name: "Sync", values: [36, 51, 63, 56, 65, 78, 73, 68] },',
      '  { name: "Charts", values: [59, 74, 81, 68, 85, 93, 88, 94] },',
      "];",
      "",
      "export default function Trends(ctx: Context) {",
      '  const show = ctx.flag("showValues", false);',
      "  return <Panel title={meta.title}>",
      `    <Toggle label={${JSON.stringify(labels.report.values)}} checked={show.value} onChange={show.set} />`,
      `    <WebView title={${JSON.stringify(labels.report.compare)}} layout="grid">`,
      "      {modules.map(({ name, values }) => {",
      "        const last = values.length - 1;",
      "        const step = 224 / Math.max(1, last);",
      "        const points = values.map((n, i) => ({ x: 8 + i * step, y: 58 - n * 0.52 }));",
      '        const tone = values[last]! >= 90 ? "success" : values[last]! < 70 ? "warning" : "info";',
      '        const series = values.join("% → ") + "%";',
      '        const label = name + " · " + series;',
      '        return <Panel key={name} title={name + " · " + values[last] + "%"}>',
      "          <svg width={240} height={64} aria-label={label}>",
      "            {points.slice(1).map((p, i) => <line x1={points[i]!.x} y1={points[i]!.y}",
      "              x2={p.x} y2={p.y} stroke={tone} strokeWidth={2} />)}",
      "            {points.map((p, i) => <circle cx={p.x} cy={p.y} r={i === last ? 4 : 2} fill={tone} />)}",
      "          </svg>",
      "          {show.value && <Text text={series} />}",
      "        </Panel>;",
      "      })}",
      "    </WebView>",
      "  </Panel>;",
      "}",
      "",
    ].join("\n");
  if (starter === "offlineReport")
    return [
      'import { Panel, WebView, Badge, Text, Meter } from "ramulus";',
      "",
      `export const meta = { title: ${name}, uses: [] };`,
      "const modules = [",
      '  { name: "charts", score: 96, file: "charts/Legend.test.tsx" },',
      '  { name: "search", score: 87, file: "search/Filters.test.ts" },',
      '  { name: "sync", score: 68, file: "sync/History.test.ts" },',
      "];",
      "",
      "export default () => <Panel title={meta.title}>",
      `  <WebView title={${JSON.stringify(labels.report.sample)}} columns={[${JSON.stringify(labels.report.name)}, "%"]}`,
      "    rows={modules.map(m => [m.name, m.score] as const)} chartColumn={1}",
      "    renderDetail={(row, index) => <>",
      '      <Badge label={"#" + (index + 1)} tone={row[1] >= 90 ? "success" : "warning"} />',
      "      <Text text={modules[index]!.file} />",
      `      <Meter label={${JSON.stringify(labels.report.coverage)}} value={row[1]} max={100} />`,
      "    </>} />",
      "</Panel>;",
      "",
    ].join("\n");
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
    starter === "pushBranch" ||
    starter === "stagedTest"
  )
    return reviewTemplate(starter, name, format === "TSX" ? labels : undefined);
  if (starter === "finalLine") {
    const capabilities = ["workspace.files.read", "workspace.patch.propose", "workspace.patch.apply"];
    return [
      'import { defineAction, schema } from "ramulus";',
      "",
      `export const meta = { title: ${name}, uses: ${JSON.stringify([...capabilities, "git.stage"])} };`,
      "export const review = defineAction({",
      '  id: "review",',
      `  uses: ${JSON.stringify(capabilities)},`,
      '  optionalUses: ["git.stage"],',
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
      viewImport(),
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
