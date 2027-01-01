import { rankChanges } from "@ramulus/core";
import type { PluginScriptRuntime } from "../application/plugins/scripts.ts";
import { createDarwinScriptRuntime, supportsDarwinRuntime } from "../plugins/quickjs-runner.ts";

export function reviewSource(label: string, limit = 100) {
  return String.raw`import {Panel,Toggle,Meter,type Context} from "ramulus";
export const meta={title:"Ranking",uses:["workspace.changes.read"]};
export default async function Review(ctx: Context){
 const tests=ctx.flag("includeTests",false);
 const {files}=await ctx.workspace.changes();
 const rows=files.filter(f=>tests.value||!/\.(test|spec)\.[jt]sx?$/.test(f.path)).flatMap(f=>f.additions==null||f.deletions==null?[]:[{name:f.path,lines:f.additions+f.deletions}]).sort((a,b)=>b.lines-a.lines).slice(0,${limit});
 return <Panel title={meta.title}><Toggle label={${JSON.stringify(label)}} checked={tests.value} onChange={tests.set}/>{rows.map(r=><Meter label={r.name} value={r.lines}/>)}</Panel>
}`;
}

/** Use the native runner where available. Elsewhere provide a deterministic
 * view for Host session, storage and permission tests only. */
export function reviewRuntime(): PluginScriptRuntime {
  if (supportsDarwinRuntime()) return createDarwinScriptRuntime();
  return {
    runtime: "quickjs-wasm-v1",
    async execute({ files, flags, event, program }) {
      const includeTests = Boolean(event?.value ?? flags.includeTests);
      const limit = Number(/\.slice\(0,\s*(\d+)\)/.exec(program)?.[1] ?? 100);
      return {
        kind: "view",
        expected: "review",
        flags: { includeTests },
        root: {
          kind: "panel",
          title: "Ranking",
          key: "root",
          children: [
            { kind: "toggle", key: "includeTests", label: "Tests", checked: includeTests, event: "includeTests" },
            ...rankChanges(files, includeTests)
              .rows.slice(0, limit)
              .map(({ path, lines }, i) => ({ kind: "meter" as const, key: `row${i}`, label: path, value: lines })),
          ],
        },
      };
    },
  };
}
