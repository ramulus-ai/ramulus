# Qualified private scripts

- Read `plugin capabilities`. Isolated actions require a qualified script runtime. Preserve the draft when it is unavailable. Never switch to a system tool to bypass a restriction.
- With `tsx-children`, use fragments and conditional groups under one `Panel`. A missing child can be `null`, `undefined` or `false`. Use `count > 0 && <Text text={label} />` to avoid a numeric child. Keep sibling keys distinct after flattening. On older Hosts use explicit arrays of elements.
- With `web-data-view`, import `WebView` from `ramulus` in TSX. Use `<WebView title="Activity" columns={["Module", "Changes"]} rows={[["Client", 14]]} chartColumn={1} />` inside a Panel. Use at most four pages per frame and 100 equal-width rows of text or numbers with up to 16 columns. The optional zero-based chart column needs nonnegative numbers. The operator can open an offline sortable page for a current sample on secure Web. Other contexts use a built-in table. The optional `actionId` can only propose a blank form for a same-package action. Use `renderDetail={(row, index) => <Text text={String(row[0])} />}` for an optional detail. The guest computes it once per original row. Use at most eight Text, Badge, Notice or Meter elements per row within the frame budget. The page receives validated values only. Never pass scripts, URLs, event handlers or private data to the page. Without this feature use a Table directly.

- With `web-program`, use [Interactive sample pages](#interactive-sample-pages) for local controls on direct secure Web/H5. The default view owns the table. Only the explicit program reference connects that table to the page.
- With `web-sections`, use `<WebView title="Review"><Panel title="Staged"><Text text="Two files" /></Panel></WebView>` under the root panel. Supply 1–16 titled panels with 1–32 Text, Badge, Notice or Meter items each. Use TSX functions and `map` in the guest. Keep empty groups readable. Choose sections or table properties per page. Only sample values enter the interactive page. Real data stays in built-in panels. Without this feature use regular panels.
- With `web-graphics`, use `<WebView title="Trends" layout="grid">` for side-by-side Panel sections. Draw inside a Panel or row detail with `<svg width={100} height={40} aria-label="Passed 8 of 10"><rect x={0} y={8} width={80} height={24} rx={4} fill="success" /></svg>`. Use only numeric line, rect and circle geometry. Set line stroke or shape fill to neutral, info, success, warning or danger. Include meaningful values in the text alternative. Count every shape against 128 per drawing and 512 nodes per frame. Use Meter or Text without graphics support. Submitting a free-text Input keeps that sample and hot updates using its state inline.
- With `view-uses`, set `meta.viewUses` to the default panel's exact subset of `meta.uses`. Use `[]` for a panel with no private input. A ranking panel alongside named test or model actions needs only `viewUses: ["workspace.changes.read"]`. Without this feature keep the panel separate. Omitting `viewUses` gives a default view the entire declaration. Keep optional steps on named actions.
- For a follow-up in the same TSX plugin use `<ActionLink label="Test" actionId="check" />`. For local notes use `<Annotation key="subtotal" label="cart.ts" line={21} excerpt="return subtotal" actionId="format" />`. Omit the destination for copy-only notes. Only a zero-permission string-to-string script can accept a note. Opening a destination requires it to be enabled. The operator reviews the input and chooses Run. Never pass handlers, handles, URLs or arguments. Keep the panel useful when installed alone.
- On a Host advertising `optional-steps`, a named action can compute a useful local result even without an adapter. Use `uses: ["workspace.files.read"], optionalUses: ["task.run"]` for a staged read followed by an optional test. For a staged diff use `workspace.diff.read` with either `model.request` or `agent.delegate`. For a draft PR use `workspace.changes.read` with `git.pr.draft`. List both permissions in `meta.uses`. Declare only one optional step per action. Check `availableOptional` on the action description. Each step requires separate human review. Never imply the step ran because the local result succeeded.
- List all capabilities in static `meta.uses` and required permissions in each named action’s `uses`. With `workspace.files.read` or `workspace.diff.read`, use `await ctx.workspace.files()` for the operator’s selection of up to 32 staged files. Use `file(path?)` and `diff(path?)` only for members of that set. The Host supplies the paths and rechecks every version. Keep paths, handles, private contents and approvals out of chat.
- For a multi-file edit, require `workspace.files.read` and `workspace.files.write` on a named action. Call `ctx.workspace.plan(operations)` once with 1–64 ordered create, replace, rename or delete operations relative to the folder the human will review. Bind changes to existing files with `expectedVersion: file.version`. Skip empty plans. This proposes changes only. The human reviews the exact root and diff in the Workbench. A partial or unknown outcome requires checking the actual files before proceeding.
- To refresh a directory summary while it is visible, declare `workspace.directory.read` and `workspace.files.watch` on a named action. Only `workspace.changes.read` can be added. Read `await ctx.workspace.tree()` on each run. The operator can turn on live updates after the first successful run. No permanent watcher, raw event or file contents are exposed to the action.
- `ctx.workspace.propose(after)` requires file read and `workspace.patch.propose`. The optional `workspace.patch.apply` allows a separate human decision on the exact before/after pair, up to 200 lines combined. The Host only replaces an unchanged worktree file. Applying the edit leaves the index unchanged. For a requested follow-up on a Host offering `git.stage`, use a private named action with `uses: ["workspace.files.read", "workspace.patch.propose", "workspace.patch.apply"]` and `optionalUses: ["git.stage"]`. Include all four in `meta.uses`. The operator can separately review staging the exact file within five minutes. A guest, an Agent or a batch cannot approve it. No commit or push follows. A suggested edit or an accepted command does not establish that a write succeeded.
- For counters and settings declare `meta.state` with at most 64 boolean or safe-integer defaults. Request `state.read` and add `state.write` for mutations. Use `ctx.state.read(key)` and `ctx.state.write(key,value)` inside an action or an event handler. Keep render functions read-only. Private settings are separate from one-use file grants. Sample edits stay in memory.
- On a Host advertising `stable-state-keys`, preserve an existing stored counter `total` when renaming the field to `visits` by keeping `state: { visits: 0 }, stateKeys: { visits: "total" }` in `meta`. Explain the mapping to the user. To replace an integer field with a flag, use a distinct new storage key and explain that the prior value stays available to the earlier version. Never reuse an existing key for different data. Leave field visibility and migration decisions to the operator.
- For a delegated review, require both `pi-review` and `agent.delegate`. Declare exactly `workspace.diff.read` and `agent.delegate` on a separate headless action. Use `ctx.workspace.diff()` for local counts. The operator selects lines, instructions, account and model. A single tool-free Pi turn may run after confirmation. Do not generate a shell launch, read the answer or fall back to another recipient.
- On a Host advertising `model-review`, use exactly `workspace.diff.read` and `model.request` on a headless action. Summarize the selected staged diff locally. The user chooses the excerpt, instruction, account and model and approves one outbound request. The Host may offer a verified local Magpie gateway or supported configured Provider accounts. Never change the Host scope or choose a recipient for the user. The isolated action does not receive the reply. If delivery is uncertain, inspect the run without repeating it.
- Prefer a pure, zero-capability text action for processing a review excerpt. If the user specifically needs asynchronous system I/O and has chosen a trusted mixed package, set `onRequest: true` on a non-streaming `defineHost` tool with `schema.string()` input and output. Keep the factory in `host.ts`. The local operator selects this tool, sees the exact lines and account, authorizes one run, then reviews the result before separately sending to the model. The one-second hook receives only those lines. Full system trust still allows arbitrary file and network access. Never trigger an approval for the user, promise automatic redaction, retry an uncertain effect or intercept a native Agent's traffic.
- If explicitly requested, add a separate object-to-boolean `onEvent: true` tool with `schema.object({ receivedBytes: schema.integer(), updates: schema.integer() })` to receive coalesced SSE progress metadata. It never receives text fragments. A separate string-to-string `onResponse: true` tool processes one validated reply. A distinct `onUsage: true` tool takes `schema.object({ status: schema.string(), inputTokens: schema.optional(schema.integer()), outputTokens: schema.integer() })` and returns `schema.boolean()`. Use one stage per tool without streams or service leases. All require version trust and explicit operator selection. Keep the original available for comparison. Treat counts and progress as best effort. Never retry a missing acknowledgment or claim that system access is restricted to callback arguments.
- With `private-source-bundle` the operator can export one private revision or import a verified file in My drafts. Explain that source can contain private text. Never import or export on the operator’s behalf. A new draft carries no grants or saved values.
- On a Host advertising `staged-test`, declare exactly `workspace.files.read` and `task.run` on a private headless action. Read the approved staged source. The user can separately review and run its staged sibling `name.test.ts` in the Workbench. With `staged-modules` the operator can also choose a JS or TS source, a matching `.test` or `.spec` JS or TS file, and up to four explicitly selected JS or TS helpers from that folder. The test must import the source directly and export `test(): boolean | Promise<boolean>`. Every selected helper must be reachable from the test. Do not select a command, read the test through the plugin, claim success from a sample, or approve on the user’s behalf.
- For a project with multiple headless actions, list the union in `meta.uses` and request only the capabilities each action needs in its own `uses`. Keep tests, edits, settings and drafting in separate actions. Suggest only the actions the user requested for installation.
- For a requested new GitHub branch, define a separate named action with `uses: ["workspace.changes.read"]` and `optionalUses: ["git.push"]`. Include both in `meta.uses`. The local result can summarize uncommitted files. Only the local operator on a Host with `github-push` may review the account, destination, one existing unsigned commit based directly on the selected remote base, and the full diff. Never push as the Agent, chain the step from staging, infer approval from a PR or retry an unknown result. Direct the operator to check the original branch.

- On a Host advertising `github-draft`, a private headless action with exactly `workspace.changes.read` and `git.pr.draft` can suggest `{ title, body }`. Keep the suggestion free of secrets and private snippets. Only the operator can select a GitHub account, compare already-pushed commits against a remote base, review the final content and create the draft. A sample or a read-only trial never contacts GitHub. If the outcome is uncertain, use the Workbench lookup on the original target. Do not resubmit or substitute a shell command.
- For an optional step before a model review, offer a pure string-to-string `defineAction` with `uses: []` in the same package. The operator installs both actions, selects a transform for this request and reviews its exact result. Only selected lines enter the transform. Do not treat a failed transform as permission to send the original.
- Save checkpoints for meaningful intermediate states. An invalid checkpoint leaves the last working frame visible. Preserve the user’s chosen actions, flags and approved revision. Keep real source data, keys and private results out of examples, logs and community submissions.

## Interactive sample pages

Start with the two files below. Adapt both to the user's request. Keep the fallback table useful when the client can only display built-in views. A named `defineAction` on its own produces an action result. Use a default view for the interactive entry.

In `plugin.tsx`, export the panel and supply the rows.

```tsx
import { Panel, WebView } from "ramulus";

export const meta = { title: "Module activity", uses: [] };
export default () => (
  <Panel title={meta.title}>
    <WebView title="Changes" program="page.tsx"
      columns={["Module", "Changes"]} rows={[["Client", 14], ["Host", 8]]} />
  </Panel>
);
```

In `page.tsx`, import named components and `definePage` only from `"ramulus"`. The page receives sample rows, columns and locale. Keep handlers synchronous and local. This example uses two fixed rows. For variable data, handle an empty list before indexing it.

```tsx
import { Button, Panel, Text, definePage } from "ramulus";

export default definePage(({ columns, rows }) => {
  let index = 0;
  return () => (
    <Panel title={String(rows[index][0])}>
      <Text text={columns[1] + " · " + rows[index][1]} />
      <Button label="Next" onClick={() => { index = (index + 1) % rows.length; }} />
    </Panel>
  );
});
```

Keep the compiled page within 64 KiB. No network, DOM, free text or Host APIs are available. Never import the page from the entry or a tool. Save both sources in one checkpoint, pairing each file with its package path.

```sh
"$RAMULUS_CLI_BIN" plugin draft checkpoint <draft> --base-revision <base> \
  --file plugin.tsx --path plugin.tsx --file page.tsx --path page.tsx --json
"$RAMULUS_CLI_BIN" plugin check <draft> --revision <new-revision> --json
"$RAMULUS_CLI_BIN" plugin inspect <runId> --json
```

Wait for `ready` with the new `previewRevision` and `previewAction: "open"`. Inspect that sample's `runId` for a `webView` node with `program: "page.tsx"`. If you see only JSON output or an unlinked table, repair the default export and program reference on the same draft. Report the observed preview. Leave live clicks and installation to the operator.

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
