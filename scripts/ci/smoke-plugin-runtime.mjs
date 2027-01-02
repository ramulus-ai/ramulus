// Run with the staged Node. Resolve its sibling Bun using the same path as the
// Nightly Host and exercise the real compiler, guest and shared worker.
import assert from "node:assert/strict";
import { join } from "node:path";
import { prepareBun } from "../../apps/host/src/plugins/bun-runtime.ts";
import { createPortableBuilder } from "../../apps/host/src/plugins/portable-builder.ts";
import { qualifyScriptRuntime } from "../../apps/host/src/plugins/quickjs-runner.ts";

const root = process.argv[2];
// A warm Linux Host may exceed the guest's 192 MiB before fork/exec.
// Keep these pages resident throughout qualification and the real builds.
const hostPages = process.platform === "linux" ? Buffer.alloc(200 * 1024 * 1024, 1) : undefined;
const signal = AbortSignal.timeout(60000);
const scripts = await qualifyScriptRuntime(signal, (probe) => console.log("Checking", probe));
assert.ok(scripts, "Plugin runtime qualification failed");
const builder = createPortableBuilder(scripts.runtime);
const create = await prepareBun("nightly");
const runtime = create({ root: join(root, "workers"), workspace: () => root });
const source = `
  import {defineHost,schema} from "ramulus";
  export const meta={title:"Smoke",uses:["host.full"]} as const;
  export const host=defineHost({
    tools:{echo:{input:schema.string(),output:schema.string(),sample:"hello"}}
  },async()=>({tools:{echo(input){return input}}}));
`;
try {
  const built = await builder(new Map([["plugin.ts", source]]), signal);
  assert.ok(built.ok && built.script, JSON.stringify(built.diagnostic));
  const pids = [];
  for (const installation of ["first", "second"]) {
    const result = await runtime.execute({
      hostId: "ci",
      dataEpoch: "ci",
      operator: "local-operator",
      workspace: "test",
      installation,
      generation: 1,
      program: built.program,
      digest: built.digest,
      input: installation,
      action: built.script.actions[0],
      signal,
      check: () => signal.throwIfAborted(),
      dispatch: (stage, pid) => {
        if (stage === "invoking") pids.push(pid);
      },
    });
    assert.equal(result, installation);
  }
  assert.equal(pids.length, 2);
  assert.ok(pids[0] > 0 && pids[0] === pids[1]);
  if (hostPages) assert.equal(hostPages.at(-1), 1);
  console.log(`Verified TypeScript, QuickJS and shared Bun on ${process.platform}-${process.arch}`);
} finally {
  runtime.close();
  builder.close();
}
