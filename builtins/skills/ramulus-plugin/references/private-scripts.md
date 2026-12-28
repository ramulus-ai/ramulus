# Qualified private scripts

- Read `plugin capabilities`. Isolated actions require a qualified script runtime. Preserve the draft when it is unavailable. Never switch to a system tool to bypass a restriction.
- With `tsx-children`, use fragments and conditional groups under one `Panel`. A missing child can be `null`, `undefined` or `false`. Use `count > 0 && <Text text={label} />` to avoid a numeric child. Keep sibling keys distinct after flattening. On older Hosts use explicit arrays of elements.
- With `view-uses`, set `meta.viewUses` to the default panel's exact subset of `meta.uses`. Use `[]` for a panel with no private input. A ranking panel alongside named test or model actions needs only `viewUses: ["workspace.changes.read"]`. Without this feature keep the panel separate. Omitting `viewUses` gives a default view the entire declaration. Keep optional steps on named actions.
- On a Host advertising `optional-steps`, a named action can compute a useful local result even without an adapter. Use `uses: ["workspace.files.read"], optionalUses: ["task.run"]` for a staged read followed by an optional test. For a staged diff use `workspace.diff.read` with either `model.request` or `agent.delegate`. For a draft PR use `workspace.changes.read` with `git.pr.draft`. List both permissions in `meta.uses`. Declare only one optional step per action. Check `availableOptional` on the action description. Each step requires separate human review. Never imply the step ran because the local result succeeded.
- List the permissions in static `meta.uses` and required permissions in each named action’s `uses`. With `workspace.files.read` or `workspace.diff.read`, use `await ctx.workspace.file()` or `await ctx.workspace.diff()` for one operator-selected staged source. The Host supplies the path. Do not accept paths, approvals or handles from chat. Each returned field is limited to 64 KiB.
- `ctx.workspace.propose(after)` requires file read and `workspace.patch.propose`. The optional `workspace.patch.apply` allows a separate human decision on the exact before/after pair, up to 200 lines combined. The Host only replaces an unchanged worktree file. The index stays unchanged. A suggested edit or an accepted command does not establish that a write succeeded.
- For counters and settings declare `meta.state` with at most 64 boolean or safe-integer defaults. Request `state.read` and add `state.write` for mutations. Use `ctx.state.read(key)` and `ctx.state.write(key,value)` inside an action or an event handler. Keep render functions read-only. Private settings are separate from one-use file grants. Sample edits stay in memory.
- On a Host advertising `stable-state-keys`, preserve an existing stored counter `total` when renaming the field to `visits` by keeping `state: { visits: 0 }, stateKeys: { visits: "total" }` in `meta`. Explain the mapping to the user. To replace an integer field with a flag, use a distinct new storage key and explain that the prior value stays available to the earlier version. Never reuse an existing key for different data. Leave field visibility and migration decisions to the operator.
- For a delegated review, require both `pi-review` and `agent.delegate`. Declare exactly `workspace.diff.read` and `agent.delegate` on a separate headless action. Use `ctx.workspace.diff()` for local counts. The operator selects lines, instructions, account and model. A single tool-free Pi turn may run after confirmation. Do not generate a shell launch, read the answer or fall back to another recipient.
- On a Host advertising `model-review`, use exactly `workspace.diff.read` and `model.request` on a headless action. Summarize the selected staged diff locally. The user chooses the excerpt, instruction, account and model and approves one outbound request. The plugin never receives the reply. If delivery is uncertain, inspect the run without repeating it.
- With `private-source-bundle` the operator can export one private revision or import a verified file in My drafts. Explain that source can contain private text. Never import or export on the operator’s behalf. A new draft carries no grants or saved values.
- On a Host advertising `staged-test`, declare exactly `workspace.files.read` and `task.run` on a private headless action. Read the approved staged source. The user can separately review and run its staged sibling `name.test.ts` in the Workbench. With `staged-modules` the operator can also choose a JS or TS source, a matching `.test` or `.spec` JS or TS file, and up to four explicitly selected JS or TS helpers from that folder. The test must import the source directly and export `test(): boolean | Promise<boolean>`. Every selected helper must be reachable from the test. Do not select a command, read the test through the plugin, claim success from a sample, or approve on the user’s behalf.
- For a project with multiple headless actions, list the union in `meta.uses` and request only the capabilities each action needs in its own `uses`. Keep tests, edits, settings and drafting in separate actions. Suggest only the actions the user requested for installation.
- On a Host advertising `github-draft`, a private headless action with exactly `workspace.changes.read` and `git.pr.draft` can suggest `{ title, body }`. Keep the suggestion free of secrets and private snippets. Only the operator can select a GitHub account, compare already-pushed commits against a remote base, review the final content and create the draft. A sample or a read-only trial never contacts GitHub. If the outcome is uncertain, use the Workbench lookup on the original target. Do not resubmit or substitute a shell command.
- For an optional step before a model review, offer a pure string-to-string `defineAction` with `uses: []` in the same package. The operator installs both actions, selects a transform for this request and reviews its exact result. Only selected lines enter the transform. Do not treat a failed transform as permission to send the original.
- Save checkpoints for meaningful intermediate states. An invalid checkpoint leaves the last working frame visible. Preserve the user’s chosen actions, flags and approved revision. Keep real source data, keys and private results out of examples, logs and community submissions.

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
