import { expect, it } from "vitest";
import { observePluginChildren } from "../testing/plugin-children.ts";
import { compilerProgram } from "./compile-worker.ts";
import { CompilerPool } from "./compiler-pool.ts";
import { compilePlugin, createPortableBuilder, readScriptArtifact } from "./portable-builder.ts";

it("builds a literal-only theme or provider into a read-only sample without running author code", async () => {
  const build = createPortableBuilder("quickjs-wasm-v1");
  const compile = (text: string) =>
    build(new Map([["plugin.ts", text]]), new AbortController().signal, { workspace: "w", owner: "o", draft: "s" });
  const theme = { light: { base: "#fdfdfd", accent: "#466595" }, dark: { base: "#1e2033", accent: "#aabbcc" } };
  const provider = { protocol: "openai", baseUrl: "https://ai.example.com/v1", models: ["example-01"] };
  try {
    for (const extension of [{ theme }, { provider }]) {
      const source = `import type { Meta } from "ramulus";
        const unused = () => { throw Error("not part of the preview"); };
        export const meta = ${JSON.stringify({ title: "Example", uses: [], ...extension })} satisfies Meta;`;
      const result = await compile(source);
      if (!result.ok) throw Error(JSON.stringify(result.diagnostic));
      expect(result.script.extensions).toMatchObject(extension);
      expect(result.script.summaryOnly).toBe(true);
      expect(result.script.actions).toMatchObject([{ id: "open", uses: [] }]);
      const sample = readScriptArtifact(result.program);
      expect(sample.views).toEqual(["open"]);
      expect(sample.modules[0]?.[1]).toContain('"kind":"panel"');
      expect(sample.modules[0]?.[1]).not.toContain("not part of the preview");
    }
    for (const bad of [
      { theme, tab: true },
      { theme, summaryOnly: true },
      { theme, uses: ["workspace.changes.read"] },
      { provider: { ...provider, headers: { test: "custom" } } },
      { theme: { ...theme, light: { ...theme.light, base: "url(image)" } } },
    ]) {
      expect((await compile(`export const meta = ${JSON.stringify({ title: "Bad", uses: [], ...bad })};`)).ok).toBe(
        false,
      );
    }
  } finally {
    build.close?.();
  }
}, 45000);

it("extracts static documentation for script and Host actions without calling authors or changing previews", async () => {
  const builder = createPortableBuilder("quickjs-wasm-v1");
  const entry = `import {defineAction,defineHost,schema,type Meta} from "ramulus";
    export const meta={title:"Numbers",description:"Check numbers.",uses:["host.full"]} satisfies Meta;
    const examples=[{input:3, description:"A small positive number."}] as const;
    export const check=defineAction({id:"check",description:"Check a positive integer.",examples,uses:[],
      input:schema.integer({min:1}),output:schema.boolean(),run(){throw Error("must never run")}});
    export const host=defineHost({tools:{lookup:{input:schema.string(),output:schema.string(),sample:"preview",
      description:"Look up a local key.",examples:[{input:"example"}]}}},()=>import("./host"));`;
  const compile = (source: string) =>
    builder(
      new Map([
        ["plugin.ts", source],
        ["host.ts", "export default async function make(){return {tools:{async lookup(){return Bun.version}}}}"],
      ]),
      new AbortController().signal,
      { workspace: "w", owner: "o", draft: "docs" },
    );
  try {
    const result = await compile(entry);
    if (!result.ok) throw Error(JSON.stringify(result.diagnostic));
    expect(result.script).toMatchObject({
      description: "Check numbers.",
      actionDocs: {
        check: {
          description: "Check a positive integer.",
          examples: [{ input: 3, description: "A small positive number." }],
        },
        lookup: { description: "Look up a local key.", examples: [{ input: "example" }] },
      },
    });
    expect(result.script.actions.find((action) => action.id === "lookup")?.examples).toEqual([
      { input: "", output: "preview" },
    ]);
    expect(readScriptArtifact(result.program).meta.description).toBe("Check numbers.");
    for (const bad of [
      entry.replace("input:3", "input:0"),
      entry.replace('input:"example"', "input:9"),
      entry.replace('"Check numbers."', 'String("dynamic")'),
      entry.replace('description:"Look up a local key."', 'description:" "'),
    ])
      expect((await compile(bad)).ok).toBe(false);
  } finally {
    builder.close?.();
  }
}, 30000);

it("compiles numeric site and window samples without allowing live navigation or arbitrary queries", async () => {
  const build = createPortableBuilder("quickjs-wasm-v1");
  const source = `import {defineOperation} from "ramulus";
 export const meta = {title:"Layout",uses:["browser.session","computer.window"] as const};
 export const site=defineOperation({id:"site",opRef:"width",capability:"browser.session",sample:390});
 export const app=defineOperation({id:"app",opRef:"height",capability:"computer.window",sample:740});`;
  const compile = (text: string) =>
    build(new Map([["plugin.ts", text]]), new AbortController().signal, { workspace: "w", owner: "o", draft: "s" });
  try {
    const result = await compile(source);
    if (!result.ok || !result.script) throw Error(JSON.stringify(result));
    expect(result.script.actions.map(({ entries, effects, uses }) => [entries[0]?.kind, effects, uses])).toEqual([
      ["toolRef", ["native"], ["browser.session"]],
      ["toolRef", ["native"], ["computer.window"]],
    ]);
    for (const invalid of [
      source.replace("width", "navigate"),
      source.replace("740", "99999"),
      source.replace("390", "true"),
    ])
      expect((await compile(invalid)).ok).toBe(false);
  } finally {
    build.close?.();
  }
}, 30000);

it("infers registered connector outputs from isolated samples and keeps program checks boolean", async () => {
  const build = createPortableBuilder("quickjs-wasm-v1");
  const source = `import {defineOperation} from "ramulus";
    export const meta={title:"Service",uses:["connector.call"] as const};
    export const queue=defineOperation({id:"queue",opRef:"count",capability:"connector.call",sample:7});
    export const status=defineOperation({id:"status",opRef:"state",capability:"connector.call",sample:"running"});`;
  const compile = (text: string) =>
    build(new Map([["plugin.ts", text]]), new AbortController().signal, { workspace: "w", owner: "o", draft: "s" });
  try {
    const result = await compile(source);
    if (!result.ok || !result.script) throw Error(JSON.stringify(result));
    expect(result.script.actions.map((a) => [a.output.kind, a.examples[0]?.output])).toEqual([
      ["number", 7],
      ["string", "running"],
    ]);
    const internet = await compile(source.replaceAll("connector.call", "network.request"));
    if (!internet.ok || !internet.script) throw Error(JSON.stringify(internet));
    expect(internet.script.actions[0]).toMatchObject({
      uses: ["network.request"],
      effects: ["external"],
      entries: [{ kind: "toolRef", opRef: "count" }],
    });
    expect((await compile(source.replaceAll("connector.call", "tool.invoke"))).ok).toBe(false);
    expect((await compile(source.replace('sample:"running"', 'sample:"arbitrary text"'))).ok).toBe(false);
  } finally {
    build.close?.();
  }
}, 30000);

it("permits a separately confirmed step without making the local action depend on that step", async () => {
  const build = createPortableBuilder("quickjs-wasm-v1");
  const steps = [
    ["workspace.files.read", "task.run"],
    ["workspace.diff.read", "model.request"],
    ["workspace.diff.read", "agent.delegate"],
    ["workspace.changes.read", "git.pr.draft"],
    ["workspace.changes.read", "git.push"],
  ] as const;
  const source = `import {defineAction,schema} from "ramulus";
    export const meta={title:"Local first",uses:${JSON.stringify([...new Set(steps.flat())])}};
    ${steps
      .map(
        ([base, extra], i) => `export const run${i}=defineAction({
      id:"run${i}",uses:["${base}"],optionalUses:["${extra}"],
      input:schema.object({}),output:schema.integer(),run(){return 1;}
    });`,
      )
      .join("\n")}`;
  const compile = (s: string) =>
    build(new Map([["plugin.ts", s]]), new AbortController().signal, { workspace: "w", owner: "o", draft: "s" });
  try {
    const result = await compile(source);
    if (!result.ok || !result.script) throw Error(JSON.stringify(result));
    expect(result.script.actions.map((a) => [a.uses, a.optionalUses, a.entries[0]?.requires])).toEqual(
      steps.map(([base, extra]) => [[base], [extra], [base]]),
    );
    for (const invalid of [
      '["model.request"]',
      '["git.stage"]',
      '["git.push"]',
      '["task.run","agent.delegate"]',
      '["workspace.files.read"]',
      "[]",
      '["state.write"]',
    ]) {
      expect((await compile(source.replace('optionalUses:["task.run"]', `optionalUses:${invalid}`))).ok).toBe(false);
    }
    const direct = source.replace(
      'uses:["workspace.changes.read"],optionalUses:["git.push"]',
      'uses:["workspace.changes.read","git.push"]',
    );
    expect(direct).not.toBe(source);
    expect((await compile(direct)).ok).toBe(false);

    expect((await compile(source.replace(',"task.run"', ""))).ok).toBe(false);
  } finally {
    build.close?.();
  }
}, 35000);

it("allows separate checks, state and PR actions in one project but rejects joint authority", async () => {
  const declarations = [
    { id: "check", uses: ["workspace.files.read", "task.run"] },
    { id: "draft", uses: ["workspace.changes.read", "git.pr.draft"] },
    { id: "counter", uses: ["state.read", "state.write"] },
    {
      id: "fix",
      uses: ["workspace.files.read", "workspace.diff.read", "workspace.patch.propose", "workspace.patch.apply"],
    },
    { id: "review", uses: ["workspace.diff.read", "model.request"] },
    { id: "delegate", uses: ["workspace.diff.read", "agent.delegate"] },
  ];
  const caps = [...new Set(declarations.flatMap((a) => a.uses))];
  const build = createPortableBuilder("quickjs-wasm-v1");
  const source = (items: typeof declarations) => `import {defineAction,schema} from "ramulus";
  export const meta={title:"Review",uses:${JSON.stringify(caps)},state:{total:0}};
  ${items.map(({ id, uses }) => `export const ${id}=defineAction({id:"${id}",uses:${JSON.stringify(uses)},input:schema.object({}),output:schema.boolean(),run(){return true}});`).join("\n")}`;
  const run = (items: typeof declarations) =>
    build(new Map([["plugin.ts", source(items)]]), new AbortController().signal, {
      workspace: "w",
      owner: "test",
      draft: "d",
    });
  try {
    const project = await run(declarations);
    expect(project).toMatchObject({ ok: true, script: { actions: declarations } });
    for (const pair of [
      [0, 1],
      [0, 2],
      [2, 3],
      [5, 0],
      [5, 2],
      [5, 4],
    ]) {
      const mixed = declarations.map(({ id, uses }, i) => ({
        id,
        uses: i === pair[0] ? [...new Set([...uses, ...declarations[pair[1]!]!.uses])] : uses,
      }));
      expect(await run(mixed)).toMatchObject({ ok: false });
    }
  } finally {
    build.close?.();
  }
}, 30000);

it("rejects alias collisions and references to absent or reserved fields", async () => {
  const compiler = createPortableBuilder("quickjs-wasm-v1");
  try {
    for (const stateKeys of [
      { b: "a" },
      { missing: "prior" },
      { a: "old", b: "old" },
      { a: "constructor" },
      { b: "prototype" },
    ]) {
      const source = `import {defineAction,schema} from "ramulus";
export const meta={title:"Counter",uses:["state.read"],state:{a:true,b:false},stateKeys:${JSON.stringify(stateKeys)}};
export const check=defineAction({id:"check",uses:["state.read"],input:schema.object({}),output:schema.boolean(),run(){return true}});`;
      expect(
        await compiler(new Map([["plugin.ts", source]]), new AbortController().signal, {
          workspace: "w",
          owner: "test",
          draft: "d",
        }),
      ).toMatchObject({ ok: false });
    }
  } finally {
    compiler.close?.();
  }
}, 30000);

const valid = `import {defineAction,schema} from "ramulus";
const caps=["workspace.changes.read"] as const;
export const meta={title:"Ranking",uses:caps};
export const count=defineAction({id:"count",uses:["workspace.changes.read"],input:schema.object({}),output:schema.integer(),async run(ctx){return (await ctx.workspace.changes()).files.length}});`;
const build = (source: string) => compilePlugin(new Map([["plugin.ts", source]]), new AbortController().signal);

const pagePanel = `import {Panel, WebView as Report} from "ramulus";
  export const meta={title:"Guest only",uses:[]};
  export default ()=><Panel title={meta.title}>
    <Report title="Results" columns={["Count"]} rows={[[3]]} program="page.tsx"/>
  </Panel>;`;
const pageProgram = `import {definePage, type PageContext, Panel, Button, Toggle, Text} from "ramulus";
  // Author comment
  export default definePage(({columns,rows,locale}:PageContext)=>{
    let count=1;
    return ()=><Panel title={locale}>
      <Text text={columns[0]+String(rows[0][0])+count}/>
      <Button label="Increment" onClick={()=>{count++}}/>
      <Toggle label="Reset" checked={count===0} onChange={reset=>{if(reset)count=0}}/>
      <svg width={20} height={10} aria-label="Count"><circle cx={count} cy={5} r={2}/></svg>
    </Panel>;
  });
  //# sourceMappingURL=private.map`;

it("isolates the author page and binds the emitted module to the build digest", async () => {
  const build = createPortableBuilder("quickjs-wasm-v1");
  const scope = { workspace: "w", owner: "o", draft: "custom-page" };
  const run = async (page: string) => {
    const files = new Map([
      ["plugin.tsx", pagePanel],
      ["page.tsx", page],
      ["other.ts", 'export const value="Other module";'],
    ]);
    const result = await build(files, new AbortController().signal, scope);
    if (!result.ok || !result.script) throw Error(JSON.stringify(result));
    return { artifact: readScriptArtifact(result.program), digest: result.script.programDigest };
  };
  try {
    const { artifact, digest } = await run(`#!private.map\n${pageProgram}`);
    expect(artifact.page).toContain("export default definePage");
    expect(artifact.page).toContain("__view(Button");
    expect(artifact.page).toContain("onClick");
    expect(artifact.page).not.toMatch(
      /Guest only|Other module|Author comment|sourceMappingURL|private\.map|PageContext/,
    );
    expect(artifact.modules.map(([name]) => name)).toEqual(["plugin.tsx"]);
    expect(JSON.stringify(artifact.modules)).not.toContain("Increment");
    expect(artifact.imports).toEqual([["plugin.tsx", [["ramulus", "ramulus"]]]]);
    const edit = await run(`#!private.map\n${pageProgram.replace("Increment", "Advance")}`);
    expect(edit.digest).not.toBe(digest);
    expect(edit.artifact.page).toContain("Advance");
    expect(() => readScriptArtifact(JSON.stringify({ ...artifact, page: edit.artifact.page }))).toThrow(
      "digest_mismatch",
    );
  } finally {
    build.close?.();
  }
}, 30000);

it("requires an explicit literal WebView reference and keeps ordinary page.tsx files in the guest", async () => {
  const pool = new CompilerPool();
  const scope = { workspace: "w", owner: "o", draft: "page-reference" };
  const run = (entry: string, page?: string) => {
    const input = new Map([["plugin.tsx", entry]]);
    if (page) input.set("page.tsx", page);
    return compilePlugin(input, new AbortController().signal, { pool, scope });
  };
  try {
    const without = pagePanel.replace('program="page.tsx"', "");
    const ordinary = await run(`import "./page";\n${without}`, "export const helper=1;");
    if (!ordinary.ok) throw Error(JSON.stringify(ordinary));
    expect(ordinary.script.page).toBeUndefined();
    expect(ordinary.script.modules.map(([file]) => file)).toContain("page.tsx");
    expect(await run(pagePanel)).toMatchObject({ ok: false, diagnostic: { file: "page.tsx" } });
    for (const entry of [
      `import "./page";\n${pagePanel}`,
      pagePanel.replace('program="page.tsx"', 'program={"page.tsx"}'),
      pagePanel.replace('program="page.tsx"', '{...{program:"page.tsx" as const}}'),
      pagePanel.replace('program="page.tsx"', 'program="other.tsx"'),
      pagePanel.replace('columns={["Count"]} rows={[[3]]}', 'children={<Panel title="Group"/>}'),
    ])
      expect((await run(entry, pageProgram)).ok).toBe(false);
  } finally {
    pool.close();
  }
}, 30000);

it("keeps the page outside the Bun module graph and its ambient types", async () => {
  const pool = new CompilerPool();
  const scope = { workspace: "w", owner: "o", draft: "page-split" };
  const entry = `import {defineHost,schema} from "ramulus";
    ${pagePanel.replace("uses:[]", 'uses:["host.full"],viewUses:[]')}
    export const host=defineHost({tools:{revision:{input:schema.string(),output:schema.string(),sample:"v"}}},()=>import("./host"));`;
  const factory = "export default async function make(){return {tools:{async revision(){return Bun.version}}}}";
  const run = (host: string, page: string) =>
    compilePlugin(
      new Map([
        ["plugin.tsx", entry],
        ["host.ts", host],
        ["page.tsx", page],
      ]),
      new AbortController().signal,
      { pool, scope },
    );
  try {
    const mixed = await run(factory, pageProgram);
    if (!mixed.ok) throw Error(JSON.stringify(mixed));
    expect(mixed.script.page).not.toContain("Bun");
    expect(mixed.script.host?.modules).toHaveLength(1);
    expect(await run(`import "./page";\n${factory}`, pageProgram)).toMatchObject({
      ok: false,
      diagnostic: { code: "dependency_unsupported", file: "page.tsx" },
    });
    expect(await run(factory, pageProgram.replace("title={locale}", "title={Bun.version}"))).toMatchObject({
      ok: false,
      diagnostic: { code: "type_error", file: "page.tsx" },
    });
  } finally {
    pool.close();
  }
}, 30000);

it("rejects additional runtime imports, invalid factories, mutable rows and oversized UTF-8 page programs", async () => {
  const pool = new CompilerPool();
  const scope = { workspace: "w", owner: "o", draft: "page-boundary" };
  const run = (page: string) =>
    compilePlugin(
      new Map([
        ["plugin.tsx", pagePanel],
        ["page.tsx", page],
        ["helper.ts", 'export const name="helper";'],
      ]),
      new AbortController().signal,
      { pool, scope },
    );
  try {
    for (const page of [
      `import {name} from "./helper";\n${pageProgram}`,
      `import * as sdk from "ramulus";\n${pageProgram}`,
      `import {Input} from "ramulus";\n${pageProgram}`,
      `export * from "./helper";\n${pageProgram}`,
      `void import("./helper");\n${pageProgram}`,
      pageProgram.replace("export default", "const factory="),
      pageProgram.replace("definePage(({", "(({"),
      pageProgram.replace("let count=1;", "rows[0][0]=1;let count=1;"),
      pageProgram.replace("let count=1;", "columns.push(locale);let count=1;"),
    ])
      expect(await run(page)).toMatchObject({ ok: false, diagnostic: { file: "page.tsx" } });
    expect(await run(pageProgram.replace("Increment", "界".repeat(22000)))).toMatchObject({
      ok: false,
      diagnostic: { code: "quota_exceeded", file: "page.tsx" },
    });
  } finally {
    pool.close();
  }
}, 45000);

it("requires an explicit, valid subset for a panel alongside privileged actions", async () => {
  const build = createPortableBuilder("quickjs-wasm-v1");
  const src = `import {Panel, type Context, defineAction, schema} from "ramulus";
    export const meta={title:"Review",uses:["workspace.changes.read","workspace.files.read","task.run"],viewUses:["workspace.changes.read"]};
    export default (ctx:Context) => <Panel title="Review" />;
    const input=schema.object({});
    const output=schema.boolean();
    export const run=defineAction({id:"test",uses:["workspace.files.read"],optionalUses:["task.run"],input,output,run(){return true}});`;
  const scope = { workspace: "w", owner: "o", draft: "views" };
  const run = (source: string, extra: Record<string, string> = {}) =>
    build(new Map(Object.entries({ "plugin.tsx": source, ...extra })), new AbortController().signal, scope);
  try {
    expect(await run(src)).toMatchObject({
      ok: true,
      script: {
        actions: [
          {
            id: "open",
            uses: ["workspace.changes.read"],
            effects: ["read"],
            entries: [{ requires: ["workspace.changes.read"] }],
          },
          { id: "test", uses: ["workspace.files.read"], optionalUses: ["task.run"] },
        ],
      },
    });
    const field = 'viewUses:["workspace.changes.read"]';
    for (const invalid of [
      src.replace(field, ""),
      src.replace(field, 'viewUses:["workspace.files.read","task.run"]'),
      src.replace(field, 'viewUses:["workspace.diff.read"]'),
      src.replace(field, 'viewUses:["workspace.changes.read","workspace.changes.read"]'),
      src.replace(field, 'viewUses:(()=>["workspace.changes.read"])()'),
      src.replace('export default (ctx:Context) => <Panel title="Review" />;', ""),
      src.replace('"task.run"],viewUses', '"task.run","model.request"],viewUses'),
      src.replace("const input=", "let input="),
      src.replace("schema.object({})", "(()=>schema.object({}))()"),
    ])
      expect((await run(invalid)).ok).toBe(false);
    const typed = `import {title} from "./title.js";\n${src.replace('title="Review"', "title={title}")}`;
    const files = { "title.ts": 'export const title="Review";', "title.tsx": 'export const title="Other";' };
    expect(await run(typed, files)).toMatchObject({
      ok: false,
      diagnostic: { code: "dependency_unsupported", line: 1 },
    });
    expect((await run(typed, { ...files, "title.js": 'export const title="JS";' })).ok).toBe(true);
  } finally {
    build.close?.();
  }
}, 45000);

it("keeps each action scoped and refuses to execute without a qualified runtime", async () => {
  const compiler = createPortableBuilder("quickjs-wasm-v1");
  const plain = createPortableBuilder();
  const body =
    valid.replace(
      "uses:caps",
      'uses:["workspace.changes.read","workspace.files.read","task.run","workspace.diff.read","model.request"]',
    ) +
    `
  export const test=defineAction({id:"test",uses:["workspace.files.read"],optionalUses:["task.run"],
    input:schema.object({}),output:schema.integer(),async run(ctx){return (await ctx.workspace.file()).text.length}});
  export const review=defineAction({id:"review",uses:["workspace.diff.read"],optionalUses:["model.request"],
    input:schema.object({}),output:schema.integer(),async run(ctx){return (await ctx.workspace.diff()).diff.length}});`;
  const scope = { workspace: "w", owner: "o", draft: "dual" };
  const signal = new AbortController().signal;
  const files = (source = body) => new Map([["plugin.ts", source]]);
  try {
    expect(await plain(files(), signal, scope)).toMatchObject({
      ok: false,
      diagnostic: { code: "isolation_unavailable" },
    });
    const privateOnly = await compiler(files(), signal, scope);
    expect(privateOnly).toMatchObject({
      ok: true,
      script: {
        actions: [
          { id: "count", uses: ["workspace.changes.read"] },
          { id: "test", uses: ["workspace.files.read"], optionalUses: ["task.run"] },
          { id: "review", uses: ["workspace.diff.read"], optionalUses: ["model.request"] },
        ],
      },
    });
    if (!privateOnly.ok || !privateOnly.script) throw Error("missing_program");
    expect(readScriptArtifact(privateOnly.program)).not.toHaveProperty("recipe");
    expect(privateOnly).not.toHaveProperty("recipe");
    expect(await compiler(files(), signal, scope)).toEqual(privateOnly);
    for (const invalid of [
      body.replace('"workspace.changes.read","workspace.files.read"', '"workspace.files.read"'),
      body.replace('"task.run","workspace.diff.read"', '"task.run","agent.delegate","workspace.diff.read"'),
      body.replace('optionalUses:["task.run"]', 'optionalUses:["model.request"]'),
      `${body}\nexport default function Main(){return 1}`,
    ]) {
      expect(await compiler(files(invalid), signal, scope)).toMatchObject({ ok: false });
    }
  } finally {
    compiler.close?.();
    plain.close?.();
  }
}, 30000);

it("retires the compiler before returning a result over its process memory budget", async () => {
  expect(() => new CompilerPool(513)).toThrow("quota_exceeded");
  const pool = new CompilerPool(1);
  try {
    const result = await compilePlugin(new Map([["plugin.ts", valid]]), new AbortController().signal, {
      pool,
      scope: { workspace: "w", owner: "a", draft: "x" },
    });
    expect(result).toMatchObject({ ok: false, diagnostic: { code: "quota_exceeded" } });
    expect(pool.size).toBe(0);
  } finally {
    pool.close();
  }
}, 15000);

it("rejects legacy and ambiguous entries without silently selecting another runtime", async () => {
  for (const path of ["recipe.json", "plugin.js", "main.js"]) {
    expect(await compilePlugin(new Map([[path, valid]]), new AbortController().signal)).toMatchObject({ ok: false });
  }
  expect((await build(`${valid}\nexport const portable = defineRecipe({});`)).ok).toBe(false);
  const first = await build(valid);
  expect(first.ok).toBe(true);
  expect(await build(valid)).toEqual(first);
}, 20000);

it.each([
  [valid.slice(0, -4), "type_error"],
  [valid.replace("uses:caps", "uses:compute()"), "incompatible_contract"],
  [valid.replace("uses:caps", "uses:[]"), "permission_denied"],
  [valid.replace("uses:caps", "uses:caps,uses:[]"), "incompatible_contract"],
  [valid.replace('"ramulus"', '"node:fs"'), "dependency_unsupported"],
  [`${valid}\nthrow new Error("must never run");`, "incompatible_contract"],
])(
  "rejects invalid static source %# without evaluating it",
  async (source, code) => {
    expect(await build(source)).toMatchObject({ ok: false, diagnostic: { file: "plugin.ts", code } });
  },
  12000,
);

it.each(["cancel", "terminate"] as const)(
  "retires a busy compiler on %s before admitting replacement work",
  async (scenario) => {
    const builders = observePluginChildren(compilerProgram);
    const pool = new CompilerPool();
    const scope = { workspace: "w", owner: "author", draft: "d" };
    const controller = new AbortController();
    const run = (signal: AbortSignal) => compilePlugin(new Map([["plugin.ts", valid]]), signal, { pool, scope });
    try {
      const pending = run(controller.signal);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(builders.spawned).toHaveLength(1);
      const worker = builders.spawned[0]!;
      if (scenario === "cancel") {
        controller.abort();
        await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      } else {
        worker.kill("SIGTERM");
        expect(await pending).toEqual({ ok: false, diagnostic: { code: "interrupted", retry: "refresh" } });
      }
      expect(builders.closed.has(worker)).toBe(true);
      expect(pool.size).toBe(0);
      expect(await run(new AbortController().signal)).toMatchObject({ ok: true });
      expect(builders.spawned).toHaveLength(2);
    } finally {
      builders.stop();
      pool.close();
    }
  },
  15000,
);

it("keeps compiler processes private and bounded, recovers after cancellation and never inherits the last source", async () => {
  const pool = new CompilerPool();
  const scope = { workspace: "w", owner: "author", draft: "d" };
  const run = (source: string, workspace = "w", signal = new AbortController().signal) =>
    compilePlugin(new Map([["plugin.ts", source]]), signal, { pool, scope: { ...scope, workspace } });
  try {
    const before = await run(valid);
    expect(before.ok).toBe(true);
    expect(pool.size).toBe(1);
    expect(await run(valid.slice(0, -4))).toMatchObject({ ok: false, diagnostic: { code: "type_error" } });
    expect(await run(valid)).toEqual(before);
    expect(await run(valid, "w2")).toEqual(before);
    expect(pool.size).toBe(2);
    expect(await run(valid, "w3")).toEqual(before);
    expect(pool.size).toBe(2);
    const cancel = new AbortController();
    const flight = run(valid, "w3", cancel.signal);
    cancel.abort();
    await expect(flight).rejects.toMatchObject({ name: "AbortError" });
    expect(pool.size).toBe(1);
    expect(await run(valid, "w3")).toEqual(before);
    pool.clear("w3");
    expect(pool.size).toBe(1);
    pool.clear();
    expect(pool.size).toBe(0);
    expect(await run(valid)).toEqual(before);
  } finally {
    pool.close();
  }
  expect(pool.size).toBe(0);
  expect(await run(valid)).toMatchObject({ ok: false, diagnostic: { code: "interrupted" } });
}, 30000);
