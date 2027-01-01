# Private operations and system tools

## Registered local operations

For a one-shot layout check, declare `browser.session` in `meta.uses` and use `defineOperation({id:"browser-width", capability:"browser.session", opRef:"width", sample:1280})`. Use `height` in its own action. Use `computer.window` only for a focused-window measurement on a Host that advertises it. The user selects the target in the local Library. Preview the sample only. Never choose a session, approve a measurement or infer a live result from a sample.

For `computer.window`, the user must already be observing the exact foreground window in this workspace on a qualified Mac. Focus must still match at confirmation. Never start an observation, switch focus or request control to make a measurement succeed.

For a public HTTPS field, require both `network.request` and an explicitly registered reference. Use `meta.uses: ["network.request"]` and `defineOperation({ id: "visibility", opRef: "repository", capability: "network.request", sample: false })`. Match the registered output type. Preview uses only the literal sample. The local operator must approve the exact GET and field for each run. Never supply a URL, credentials or a private payload. If address checks fail, keep local actions available and do not retry through another channel.

When the operator has registered a service check for this workspace, use its exact reference with `connector.call`. Ask for the reference and expected result type if they are missing. Never infer an endpoint, credential or permission from a workspace file. The Host shows the target for each confirmation and displays the result itself. Preview uses only the literal sample.

```ts
import { defineOperation } from "ramulus";

export const meta = { title: "Build queue", uses: ["connector.call"] } as const;
export const pending = defineOperation({
  id: "pending", opRef: "queue", capability: "connector.call", sample: 3,
});
```

Use a boolean sample for a HEAD check, or the matching finite number, boolean or allowed status name for a single JSON field. A standalone program requires `tool.invoke` and a boolean sample. Leave configuration, confirmation and execution to the local operator. The operation has no arguments or plugin callback. Changing a reference cannot grant system access.

## Trusted system tools

Use this pattern for a local Git revision tool. Keep the tool names, schemas and sample static. The factory runs in a shared Bun process only after the local operator trusts the version and requests a call. The process can access files, programs and the network as the Host account. Give each invocation its own cancellation signal and bound subprocess time and output.

```ts
import { defineHost, schema } from "ramulus";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

export const meta = { title: "Local Git revision", uses: ["host.full"] } as const;
export const host = defineHost({
  tools: {
    revision: {
      input: schema.object({}),
      output: schema.object({ commit: schema.string() }),
      sample: { commit: "ac97ef2" }
    }
  }
}, async ({ directory }, _options) => ({
  tools: {
    async revision(_input, ctx) {
      const { stdout } = await promisify(execFile)(
        "git", ["rev-parse", "--short", "HEAD"],
        { cwd: directory, signal: ctx.signal, timeout: 3000, maxBuffer: 4096 }
      );
      return { commit: stdout.trim() };
    }
  }
}));
```

For a mixed package, export the factory as the default of `host.ts` and reference it with `defineHost(description, () => import("./host"))` in the root. Keep system imports out of the isolated graph. After activation, use `plugin describe <installation> revision --json`. Only an eligible, separately authorized Agent can call `plugin invoke <installation> revision --generation <n> --input '{}' --json`. Inspect the run before reporting the commit. Never replay an unknown external outcome.
