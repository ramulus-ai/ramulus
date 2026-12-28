import { dirname } from "node:path";
import { pluginSampleChanges, rankChanges } from "@ramulus/core";
import { beforeAll, expect, it, vi } from "vitest";
import { digestOf } from "../application/plugins/build.ts";
import { ScriptBudgetError } from "../application/plugins/scripts.ts";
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
