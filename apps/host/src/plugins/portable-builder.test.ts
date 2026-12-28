import { expect, it } from "vitest";
import { observePluginChildren } from "../testing/plugin-children.ts";
import { compilerProgram } from "./compile-worker.ts";
import { CompilerPool } from "./compiler-pool.ts";
import { compilePlugin, createPortableBuilder, readScriptArtifact } from "./portable-builder.ts";

it("permits a separately confirmed step without making the local action depend on that step", async () => {
  const build = createPortableBuilder("quickjs-wasm-v1");
  const steps = [
    ["workspace.files.read", "task.run"],
    ["workspace.diff.read", "model.request"],
    ["workspace.diff.read", "agent.delegate"],
    ["workspace.changes.read", "git.pr.draft"],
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
      '["task.run","agent.delegate"]',
      '["workspace.files.read"]',
      "[]",
      '["state.write"]',
    ]) {
      expect((await compile(source.replace('optionalUses:["task.run"]', `optionalUses:${invalid}`))).ok).toBe(false);
    }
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
    pool.close("w3");
    expect(pool.size).toBe(1);
  } finally {
    pool.close();
  }
  expect(pool.size).toBe(0);
}, 30000);
