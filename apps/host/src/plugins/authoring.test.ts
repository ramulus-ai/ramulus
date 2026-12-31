import { readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { pluginSampleChanges, rankChanges } from "@ramulus/core";
import { beforeAll, expect, it, vi } from "vitest";
import { digestOf } from "../application/plugins/build.ts";
import { bindScriptFrame, ScriptBudgetError } from "../application/plugins/scripts.ts";
import { observePluginChildren } from "../testing/plugin-children.ts";
import * as sandbox from "./darwin-sandbox.ts";
import { compilePlugin, type ScriptArtifact } from "./portable-builder.ts";
import { quickJsProgram } from "./quickjs-program.ts";
import { evaluatePluginSample } from "./quickjs-runner.ts";

// Exercise the SDK against fixed fixtures on CI platforms without a qualified
// OS launcher. This substitution is confined to this unit test module.
beforeAll(() => {
  if (process.platform === "darwin") return;
  const launcher = vi.spyOn(sandbox, "darwinPluginProcess").mockImplementation((args, files) => ({
    executable: process.execPath,
    args,
    cwd: dirname(files[0]!),
    env: {},
  }));
  return () => launcher.mockRestore();
});

const signal = new AbortController().signal;
const meta = 'export const meta={title:"Review",uses:["workspace.changes.read"]};';
const ranking = String.raw`import {Panel,Toggle,Meter,type Context} from "ramulus";
${meta}
export default async function Review(ctx:Context){
  const tests=ctx.flag("includeTests",false);
  const {files}=await ctx.workspace.changes();
  const rows=files.filter(f=>tests.value||!/\.(test|spec)\.[jt]sx?$/.test(f.path)).flatMap(f=>f.additions==null||f.deletions==null?[]:[{name:f.path,lines:f.additions+f.deletions}]).sort((a,b)=>b.lines-a.lines);
  return <Panel title={meta.title}>
    <Toggle label="Include tests" checked={tests.value} onChange={tests.set}/>
    {rows.map(r=><Meter label={r.name} value={r.lines}/>)}
  </Panel>
}`;
const count = `import {defineAction,schema} from "ramulus";
${meta}
export const count=defineAction({
  id:"count",input:schema.object({staged:schema.boolean()}),output:schema.object({total:schema.integer({min:0})}),uses:["workspace.changes.read"],
  async run(ctx,input){
    const {files}=await ctx.workspace.changes();
    return {total:files.filter(f=>!input.staged||f.area==="staged").length};
  }
});`;
async function build(files: Record<string, string>) {
  const result = await compilePlugin(new Map(Object.entries(files)), signal);
  if (!result.ok || !result.script) throw new Error(JSON.stringify(result));
  return result.script;
}
async function values(script: ScriptArtifact, includeTests: boolean) {
  const output = await evaluatePluginSample(script, "open", { includeTests }, signal);
  if (output.kind !== "view" || output.frame.root.kind !== "panel") throw new Error("Invalid view");
  return output.frame.root.children.flatMap((c) => (c.kind === "meter" ? [c.value] : []));
}

it("checks and runs a TSX view in QuickJS/Wasm and compares both settings to the shipped ranking", async () => {
  const script = await build({ "plugin.tsx": ranking });
  for (const includeTests of [false, true]) {
    const portable = rankChanges(pluginSampleChanges, includeTests);
    expect(await values(script, includeTests)).toEqual(portable.rows.map((r) => r.lines));
  }
  const limited = await build({ "plugin.tsx": ranking.replace("rows.map", "rows.slice(0,2).map") });
  expect(await values(limited, true)).toEqual([36, 29]);
  expect(limited.digest).not.toBe(script.digest);
}, 45000);

it("validates typed headless inputs and outputs, resolves the declared graph and rebuilds deterministically", async () => {
  const main = `import { size } from "./src/helper";\n${count.replace('files.filter(f=>!input.staged||f.area==="staged").length', "size(files,input.staged)")}`;
  const helper =
    'import type {Change} from "ramulus";export const size=(files:readonly Change[],staged:boolean)=>files.filter(f=>!staged||f.area==="staged").length;';
  const a = await build({ "plugin.ts": main, "src/helper.ts": helper });
  const b = await build({ "src/helper.ts": helper, "plugin.ts": main });
  expect(b.digest).toBe(a.digest);
  expect(b.lockDigest).toBe(a.lockDigest);
  for (const staged of [false, true]) {
    expect(await evaluatePluginSample(a, "count", { staged }, signal)).toEqual({
      kind: "result",
      value: { total: staged ? 2 : 4 },
    });
  }
  await expect(evaluatePluginSample(a, "count", { staged: "yes" }, signal)).rejects.toThrow("invalid_input");
}, 45000);

it("compiles the documented interactive sample page separately and keeps its fallback table usable", async () => {
  const guide = new URL("../../../../builtins/skills/ramulus-plugin/references/private-scripts.md", import.meta.url);
  const section = (await readFile(guide, "utf8"))
    .split(/^## /m)
    .find((part) => part.startsWith("Interactive sample pages"));
  const [plugin, page] = Array.from((section ?? "").matchAll(/^```tsx\r?\n(.*?)^```\r?$/gms), (match) => match[1]);
  if (!plugin || !page) throw Error("Expected plugin.tsx and page.tsx in Interactive sample pages");
  const script = await build({ "plugin.tsx": plugin, "page.tsx": page });
  expect(script.page).toContain("export default definePage");
  expect(script.page).toContain("Next");
  expect(script.modules.map(([name]) => name)).toEqual(["plugin.tsx"]);
  expect(JSON.stringify(script.modules)).not.toMatch(/definePage|Next/);

  const output = await evaluatePluginSample(script, "open", {}, signal);
  if (output.kind !== "view") throw Error("missing view");
  const { frame } = bindScriptFrame(output.frame.root, "frame", 1, 1, () => false, true);
  expect(frame.offlinePage).toBe(true);
  expect(frame.root).toMatchObject({
    kind: "panel",
    children: [
      {
        kind: "webView",
        program: "page.tsx",
        columns: ["Module", "Changes"],
        rows: [
          ["Client", 14],
          ["Host", 8],
        ],
      },
    ],
  });
}, 30000);

it("compiles a separate TSX report and authorizes only its proposed sibling action", async () => {
  const script = await build({
    "plugin.tsx": `import {Panel,defineAction,schema} from "ramulus";
      import {Summary} from "./report";
      export const meta={title:"Notes",uses:[]};
      export const format=defineAction({id:"format",uses:[],input:schema.string(),output:schema.string(),run(_,s){return s.trim()}});
      export default ()=><Panel title="Notes"><Summary /></Panel>`,
    "report.tsx": `import {WebView,Text,Badge,Meter,Notice} from "ramulus";
      const rows=[["Atlas",2],["Map",0]] as const;
      export const Summary=()=><WebView title="Summary" columns={["Name","Hits"]} rows={rows} chartColumn={1} actionId="format"
        renderDetail={([name,hits],index)=>hits===0?null:<>
          <Text text={name.toUpperCase()}/>
          {index===0 && <Badge tone="success" label="Top"/>}
          <Meter label="Coverage" value={hits*10} max={100}/>
          <Notice text="Check" tone="info"/>
        </>}/>`,
  });
  const output = await evaluatePluginSample(script, "open", {}, signal);
  if (output.kind !== "view") throw Error("missing view");
  const { root } = output.frame;
  expect(root).toMatchObject({
    children: [
      {
        kind: "webView",
        title: "Summary",
        chartColumn: 1,
        rows: [
          ["Atlas", 2],
          ["Map", 0],
        ],
        details: [
          [
            { kind: "text", text: "ATLAS" },
            { kind: "badge", label: "Top" },
            { kind: "meter", value: 20 },
            { kind: "notice", tone: "info" },
          ],
          [],
        ],
      },
    ],
  });
  expect(bindScriptFrame(root, "frame", 1, 1, (id, note) => id === "format" && !note).slots.size).toBe(0);
  expect(() => bindScriptFrame(root, "frame", 1, 1, () => false)).toThrow();
}, 30000);

it("renders an author TSX document in the guest without passing code or event slots to its page", async () => {
  const script = await build({
    "plugin.tsx": `import { Panel, defineAction, schema } from "ramulus";
     import { Report } from "./report";
     export const meta = {title:"Summary",uses:[]};
     export const format=defineAction({id:"format",uses:[],input:schema.string(),output:schema.string(),run(_,s){return s.trim()}});
     export default ()=><Panel title="Quality"><Report /></Panel>`,
    "report.tsx": `import { WebView, Panel, Badge, Meter, Text } from "ramulus";
     const rows=[["Search",9],["Sync",6]] as const;
     export const Report=()=><WebView title="Modules" actionId="format">
       {rows.map(([name,value])=><Panel key={name} title={name}>
         <Meter label="Passed" value={value} max={10}/>
         {value<8 && <Badge tone="warning" label="Review"/>}
         <Text text={name.toUpperCase()}/>
       </Panel>)}
     </WebView>`,
  });
  const output = await evaluatePluginSample(script, "open", {}, signal);
  if (output.kind !== "view") throw Error("missing view");
  const { root } = output.frame;
  expect(root).toMatchObject({
    children: [
      {
        kind: "webView",
        sections: [
          { title: "Search", children: [{ value: 9 }, { text: "SEARCH" }] },
          { title: "Sync", children: [{ value: 6 }, { label: "Review" }, { text: "SYNC" }] },
        ],
      },
    ],
  });
  expect(bindScriptFrame(root, "frame", 1, 1, (id) => id === "format").slots.size).toBe(0);
  expect(() => bindScriptFrame(root, "frame", 1, 1, () => false)).toThrow();
}, 30000);

it("compiles TSX graphics in a separate module for panels, grid sections and row details", async () => {
  const script = await build({
    "plugin.tsx": `import { Trend } from "./chart";
      import { Panel, WebView } from "ramulus";
      export const meta={title:"Activity",uses:[]};
      export default ()=><Panel title="Activity">
        <Trend name="Today"/>
        <Trend name="Yesterday"/>
        <WebView title="Overview" layout="grid">
          <Panel title="Week"><Trend name="Week" id="weekly"/></Panel>
        </WebView>
        <WebView title="Details" columns={["Range"]} rows={[["Month"]] as const}
          renderDetail={([name])=><Trend name={name}/>}/>
      </Panel>`,
    "chart.tsx": `const axis=<line key="axis" x1={1.5} y1={40} x2={239} y2={40} stroke="info" strokeWidth={2}/>;
      export function Trend({name,id}:{name:string;id?:string}){
        return <svg key={id} width={240} height={48} aria-label={name}>
          <>{axis}{[8,16].map(n=><rect key={String(n)} x={n} y={40-n} width={6} height={n} rx={2} fill="success"/>)}</>
          {name==="Today" && <circle cx={19} cy={24} r={2}/>}
        </svg>
      }`,
  });
  const output = await evaluatePluginSample(script, "open", {}, signal);
  if (output.kind !== "view") throw Error("missing view");
  const { root } = output.frame;
  if (root.kind !== "panel") throw Error("missing panel");
  const shapes = [
    { kind: "line", x1: 1.5, y1: 40, x2: 239, y2: 40, stroke: "info", strokeWidth: 2 },
    { kind: "rect", x: 8, y: 32, width: 6, height: 8, rx: 2, fill: "success" },
    { kind: "rect", x: 16, y: 24, width: 6, height: 16, rx: 2, fill: "success" },
  ];
  expect(root.children[0]).toEqual({
    kind: "svg",
    key: expect.any(String),
    width: 240,
    height: 48,
    "aria-label": "Today",
    shapes: [...shapes, { kind: "circle", cx: 19, cy: 24, r: 2 }],
  });
  expect(root.children[1]).toMatchObject({ kind: "svg", "aria-label": "Yesterday", shapes });
  expect(root.children[1]?.key).not.toBe(root.children[0]?.key);
  expect(root.children[2]).toMatchObject({
    kind: "webView",
    layout: "grid",
    sections: [{ children: [{ kind: "svg", key: "weekly", "aria-label": "Week", shapes }] }],
  });
  expect(root.children[3]).toMatchObject({ details: [[{ kind: "svg", "aria-label": "Month", shapes }]] });
  expect(bindScriptFrame(root, "frame", 1, 1, () => false).slots.size).toBe(0);
}, 30000);

it("rejects unsupported TSX graphics tags, attributes and arbitrary strings at the JSX factory", async () => {
  const source = (shape: string) => `import { Panel, type Context } from "ramulus";
    export const meta={title:"Activity",uses:[]};
    export default (ctx:Context)=>{
      const Tag="image" as any;
      const drawing=<svg width={40} height={40} aria-label="Activity">${shape}</svg>;
      return <Panel title="Activity">{drawing}</Panel>;
    }`;
  for (const bad of [
    '<image href="other"/>',
    "<circle cx={8} cy={8} r={4} onClick={()=>{}}/>",
    '<circle cx={8} cy={8} r={4} fill="url(#paint)"/>',
  ]) {
    expect(await compilePlugin(new Map([["plugin.tsx", source(bad)]]), signal)).toMatchObject({
      ok: false,
      diagnostic: { code: "type_error", file: "plugin.tsx" },
    });
  }
  const script = await build({
    "plugin.tsx": source(`{ctx.flag("tag",false).value
      ? <Tag/>
      : <circle cx={8} cy={8} r={4} {...({onClick:()=>{}} as any)}/>}`),
  });
  for (const tag of [true, false])
    await expect(evaluatePluginSample(script, "open", { tag }, signal)).rejects.toThrow("health_failed");
}, 45000);

it("rejects an interactive control returned from a page detail before issuing an event slot", async () => {
  const script = await build({
    "plugin.tsx": `import {WebView,Panel,Button} from "ramulus";
      export const meta={title:"Notes",uses:[]};
      export default ()=><Panel title="Notes">
        <WebView title="Summary" columns={["Name"]} rows={[["Atlas"]]}
          renderDetail={()=> <Button label="Run" onClick={()=>{}}/>}/>
      </Panel>`,
  });
  await expect(evaluatePluginSample(script, "open", {}, signal)).rejects.toThrow();
}, 30000);

it("projects local annotations and same-installation action links without scripting the editor", async () => {
  const source = `import {Annotation,ActionLink,Panel,defineAction,schema} from "ramulus";
    export const meta={title:"Notes",uses:[]};
    export const format=defineAction({id:"format",uses:[],input:schema.string(),output:schema.string(),run(_,s){return s.trim()}});
    export default ()=><Panel title="Notes">
      <Annotation label="Total" line={2} excerpt="return value" actionId="format"/>
      <ActionLink label="Start" actionId="format"/>
    </Panel>`;
  const script = await build({ "plugin.tsx": source });
  const output = await evaluatePluginSample(script, "open", {}, signal);
  if (output.kind !== "view") throw Error("missing view");
  const { root } = output.frame;
  expect(root).toMatchObject({
    children: [
      { kind: "annotation", line: 2, excerpt: "return value" },
      { kind: "actionLink", actionId: "format" },
    ],
  });
  expect(bindScriptFrame(root, "frame", 1, 1, (id) => id === "format").slots.size).toBe(0);
  expect(() => bindScriptFrame(root, "frame", 1, 1, (_, carriesNote) => !carriesNote)).toThrow();
  expect(() => bindScriptFrame(root, "frame", 1, 1, () => false)).toThrow();
}, 30000);

it("normalizes TSX fragments and conditional children without accepting untyped text or duplicate keys", async () => {
  const source = `import {Panel,Text,Stack,List,Toggle,type Context,type Child} from "ramulus";
    export const meta = {title:"Review", uses:[]};
    function Maybe({visible}:{visible:boolean}) {
      return visible ? <Text key="shown" text="Now visible"/> : null;
    }
    const Row = <T extends string,>({name}:{name:T}) => <Text text={name}/>;
    export default (ctx: Context) => {
      const details = ctx.flag("details", false);
      const rows:readonly Child[] = [null, undefined, false, [<Row name="Fixed"/>]];
      return <Panel title={meta.title}>
        <>
          <Toggle label="Details" checked={details.value} onChange={details.set}/>
          {details.value && <><Text key="extra" text="Extra"/><Maybe visible={details.value}/></>}
        </>
        <Maybe visible={false}/>
        <List>{rows}</List>
        <Stack/>
      </Panel>;
    };`;
  const script = await build({ "plugin.tsx": source });
  for (const details of [false, true]) {
    const sample = await evaluatePluginSample(script, "open", { details }, signal);
    expect(sample).toMatchObject({
      kind: "view",
      frame: {
        root: {
          kind: "panel",
          children: [
            { kind: "toggle", checked: details, event: "slot_0" },
            ...(details
              ? [
                  { kind: "text", text: "Extra" },
                  { kind: "text", text: "Now visible" },
                ]
              : []),
            { kind: "list", children: [{ kind: "text", text: "Fixed" }] },
            { kind: "stack", children: [] },
          ],
        },
      },
    });
  }
  for (const bad of ["{0 as any}", '{"raw text" as any}', '<Text key="extra" text="Duplicate"/>']) {
    const invalid = await build({ "plugin.tsx": source.replace("<Stack/>", bad) });
    await expect(evaluatePluginSample(invalid, "open", { details: true }, signal)).rejects.toThrow();
  }
}, 45000);

it("runs a TypeScript action with no ambient filesystem, network, process or evaluator", async () => {
  const source = count.replace(
    "const {files}=await ctx.workspace.changes();",
    `
    for (const key of ["process","require","fetch","WebSocket","XMLHttpRequest","Deno","Bun","WebAssembly","eval","Function","Date"]) {
      if(key in globalThis && Reflect.get(globalThis,key)!==undefined)throw Error();
    }
    const {files}=await ctx.workspace.changes();`,
  );
  const artifact = await build({ "plugin.ts": source });
  expect(await evaluatePluginSample(artifact, "count", { staged: false }, signal)).toEqual({
    kind: "result",
    value: { total: 4 },
  });
  const aborted = new AbortController();
  aborted.abort();
  await expect(evaluatePluginSample(artifact, "count", { staged: false }, aborted.signal)).rejects.toThrow();
}, 30000);

it("exposes only the operator-reviewed workspace snapshot to a portable action", async () => {
  const source = `import {defineAction,schema} from "ramulus";
    export const meta={title:"Batch read",uses:["workspace.files.read"]};
    export const inspect=defineAction({
      id:"inspect",uses:["workspace.files.read"],input:schema.object({}),
      output:schema.object({count:schema.integer(),path:schema.string(),text:schema.string()}),
      async run(ctx){
        const files=await ctx.workspace.files();
        const file=await ctx.workspace.file(files[0]?.path);
        return {count:files.length,path:file.path,text:file.text};
      }
    });`;
  const script = await build({ "plugin.ts": source });
  expect(await evaluatePluginSample(script, "inspect", {}, signal)).toEqual({
    kind: "result",
    value: { count: 1, path: "src/summary.ts", text: "export const total = 2;" },
  });
}, 30000);

it("exposes a bounded relative directory snapshot without filesystem primitives", async () => {
  const source = `import {defineAction,schema} from "ramulus";
    export const meta={title:"Tree",uses:["workspace.directory.read"]};
    export const inspect=defineAction({
      id:"inspect",uses:["workspace.directory.read"],input:schema.object({}),
      output:schema.object({count:schema.integer(),first:schema.string(),truncated:schema.boolean(),digest:schema.string()}),
      async run(ctx){
        const tree=await ctx.workspace.tree();
        if(tree.files.some(path=>path.startsWith("/")||path.includes("\\\\")))throw Error("absolute");
        return {count:tree.files.length,first:tree.files[0]??"",truncated:tree.truncated,digest:tree.digest};
      }
    });`;
  const script = await build({ "plugin.ts": source });
  expect(await evaluatePluginSample(script, "inspect", {}, signal)).toEqual({
    kind: "result",
    value: { count: 2, first: "src/index.ts", truncated: false, digest: "plugin-sample-tree-v1" },
  });
}, 30000);

it("does not allow a watched action to request side effects or selected file contents", async () => {
  for (const additional of [`"workspace.files.read"`, `"workspace.files.read","workspace.files.write"`]) {
    const uses = `["workspace.directory.read","workspace.files.watch",${additional}]`;
    const source = `import {defineAction,schema} from "ramulus";
      export const meta={title:"Tree",uses:${uses}};
      export const inspect=defineAction({
        id:"inspect",uses:${uses},input:schema.object({}),output:schema.integer(),
        async run(ctx){return (await ctx.workspace.tree()).files.length;}
      });`;
    expect(await compilePlugin(new Map([["plugin.ts", source]]), signal)).toMatchObject({ ok: false });
  }
}, 30000);

it("records a bounded workspace batch plan without writing during isolated execution", async () => {
  const source = `import {defineAction,schema} from "ramulus";
    export const meta={title:"Batch plan",uses:["workspace.files.read","workspace.files.write"]};
    export const plan=defineAction({
      id:"plan",uses:["workspace.files.read","workspace.files.write"],input:schema.object({}),
      output:schema.object({ok:schema.boolean()}),
      async run(ctx){
        const file=await ctx.workspace.file();
        ctx.workspace.plan([{type:"replace",path:file.path,text:file.text+"\\n",expectedVersion:file.version}]);
        return {ok:true};
      }
    });`;
  const script = await build({ "plugin.ts": source });
  const result = await evaluatePluginSample(script, "plan", {}, signal);
  expect(result).toMatchObject({
    kind: "result",
    value: { ok: true },
    workspacePlan: [
      {
        type: "replace",
        path: "src/summary.ts",
        text: "export const total = 2;\n",
        expectedVersion: expect.any(String),
      },
    ],
  });
}, 30000);

it("reports bounded progress without disclosing plugin text and stops a flood or large output", async () => {
  const events: unknown[] = [];
  const progress = (value: unknown) => events.push(value);
  const status = (times: number) =>
    count.replace(
      "const {files}=",
      `for(let i=0;i<${times};i++)ctx.progress({phase:"running",completed:1,total:2});const {files}=`,
    );
  const good = await build({ "plugin.ts": status(30) });
  await evaluatePluginSample(good, "count", { staged: false }, signal, progress);
  expect(events).toEqual([{ phase: "running", completed: 1, total: 2 }]);
  const flooded = await build({ "plugin.ts": status(65) });
  await expect(evaluatePluginSample(flooded, "count", { staged: true }, signal)).rejects.toBeInstanceOf(
    ScriptBudgetError,
  );
  const excessive = await build({ "plugin.tsx": ranking.replace("title={meta.title}", 'title={"x".repeat(300000)}') });
  const attempt = evaluatePluginSample(excessive, "open", {}, signal);
  await expect(attempt).rejects.toThrow("quota_exceeded");
  await expect(attempt).rejects.toBeInstanceOf(ScriptBudgetError);
  expect(await evaluatePluginSample(good, "count", { staged: true }, signal)).toMatchObject({ value: { total: 2 } });
}, 30000);

it.each(["abort", "terminate"] as const)(
  "waits for interpreter close on %s and distinguishes cancellation from shutdown",
  async (scenario) => {
    const script = await build({
      "plugin.ts": count.replace(
        "const {files}",
        'ctx.progress({phase:"running",completed:1,total:2});while(true){}const {files}',
      ),
    });
    const controller = new AbortController();
    const guests = observePluginChildren(quickJsProgram);
    try {
      const attempt = evaluatePluginSample(script, "count", { staged: false }, controller.signal, () => {
        if (scenario === "abort") controller.abort();
        else guests.spawned[0]?.kill("SIGTERM");
      });
      if (scenario === "abort") await expect(attempt).rejects.toMatchObject({ name: "AbortError" });
      else await expect(attempt).rejects.toThrow("interrupted");
      expect(guests.spawned).toHaveLength(1);
      expect(guests.closed.has(guests.spawned[0]!)).toBe(true);
    } finally {
      guests.stop();
    }
  },
  30000,
);

it("interrupts an unbounded job without exposing error content", async () => {
  const script = await build({ "plugin.ts": count.replace("const {files}", "while (true) {} const {files}") });
  await expect(evaluatePluginSample(script, "count", { staged: true }, signal)).rejects.toThrow(
    /runner_timeout|health_failed/,
  );
}, 35000);
it("checks source locations, blocked dependencies and hidden compiler inputs", async () => {
  for (const [source, code] of [
    [count.replace('total:files.filter(f=>!input.staged||f.area==="staged").length', "total:'wrong'"), "type_error"],
    [`import "node:fs";${count}`, "dependency_unsupported"],
    [`import "../helper";${count}`, "dependency_unsupported"],
    [`const use=(path:string)=>import(path);${count}`, "dependency_unsupported"],
  ] as const) {
    expect(await compilePlugin(new Map([["plugin.ts", source]]), signal)).toMatchObject({
      ok: false,
      diagnostic: { code, file: "plugin.ts", line: expect.any(Number) },
    });
  }
  expect(
    await compilePlugin(
      new Map([
        ["plugin.ts", count],
        ["ramulus.lock", "{}"],
      ]),
      signal,
    ),
  ).toMatchObject({ ok: false });
}, 45000);

it("resolves only exact pinned vendored modules offline and refuses altered locks and bytes", async () => {
  const module = "export function total<T>(values:readonly T[]){return values.length}";
  const lock = {
    format: 1,
    sdkMajor: 1,
    compiler: "6.0.3",
    target: "ES2022",
    packages: [
      {
        name: "@demo/count",
        version: "1.2.0",
        license: "MIT",
        source: "bundle",
        entry: "index.ts",
        files: [{ path: "index.ts", sha256: digestOf(module) }],
      },
    ],
  };
  const files = {
    "plugin.ts":
      `import {total} from "@demo/count";\ntype C=import("ramulus").Context;\n` +
      count.replace(
        'files.filter(f=>!input.staged||f.area==="staged").length',
        'total(files.filter(f=>!input.staged||f.area==="staged"))',
      ),
    "plugin.lock.json": JSON.stringify(lock),
    "vendor/@demo/count/index.ts": module,
  };
  const first = await build(files);
  expect(await evaluatePluginSample(first, "count", { staged: false }, signal)).toMatchObject({
    kind: "result",
    value: { total: 4 },
  });
  const rebuilt = await build(Object.fromEntries(Object.entries(files).reverse()));
  expect(rebuilt.digest).toBe(first.digest);
  expect(rebuilt.lockDigest).toBe(first.lockDigest);
  for (const patch of [
    { "vendor/@demo/count/index.ts": `${module} ` },
    { "plugin.lock.json": JSON.stringify({ ...lock, scripts: { install: "exit 0" } }) },
    { "plugin.lock.json": JSON.stringify({ ...lock, packages: [] }) },
    { "plugin.lock.json": JSON.stringify(lock).replace("1.2.0", "^1") },
    { "plugin.lock.json": JSON.stringify(lock).replace("6.0.3", "6.0.4") },
    { "plugin.ts": files["plugin.ts"].replace("@demo/count", "./vendor/@demo/count/index") },
    { "vendor/@demo/count/extra.js": "throw 1" },
  ]) {
    expect(await compilePlugin(new Map(Object.entries({ ...files, ...patch })), signal)).toMatchObject({ ok: false });
  }
}, 30000);
