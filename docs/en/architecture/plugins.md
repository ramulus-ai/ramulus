[简体中文](../../zh-CN/architecture/plugins.md) · [Architecture](../../../ARCHITECTURE.md) · [Host extensions](host-extensions.md) · [Plugin distribution and review](../engineering/plugin-distribution.md)

# TypeScript plugins for Ramulus

**Experimental in Nightly.** Open Plugins at the end of the desktop or tablet navigation, or under More on phones. [Eligible Desktop and standalone Hosts](../engineering/plugin-distribution.md#nightly-experiment) enable TypeScript authoring by default after isolation checks pass. Other Nightly Hosts provide the built-in change ranking. Stable, Beta and store builds omit this destination. Native Agent plugins remain separate in Library.

**Start locally.** Ask an Agent for a tool or write one TypeScript file. Use TSX for a panel. The Host builds a private draft, shows a sample and keeps the last working preview through errors. Installation binds a reviewed revision and action set to the selected Host. The built-in change ranking works even when the Host cannot run third-party code.

[Plugins](../../../packages/workbench-ui/src/destinations/plugins.tsx) shows one catalog per Host. Select a Host when several are connected. There is no workspace sidebar or picker. Library links here and still manages native Agent plugin bundles. Drafts, versions, enablement and sync settings follow the owner across workspaces on that Host. The Host filters the catalog by caller and distribution channel.

Reads, effects, private data, system trust and Agent grants belong to the execution workspace. Changing the active generation retires old grants in every workspace. Only the workspace confirming a trusted Bun update can retain system trust. Safe mode pauses third-party execution across the Host.

The [source distribution guide](../engineering/plugin-distribution.md) covers the separate community repository, pinned author links, private directories and optional personal GitHub sync. Reading source never grants access. A qualified Host runs ordinary actions in QuickJS/Wasm. Full system access requires separate [local trust](#trusted-host-tools). Check the channel matrix before enabling either executor in a product build.

### Paired read-only panels

In the [direct Android Nightly APK](../engineering/plugin-distribution.md#nightly-experiment), open **More → Plugins**. The built-in ranking remains available alongside panels shared with this device in the current workspace. The local operator enables a device under **Share with devices** in the installation details. Only paired devices with current read access to that workspace appear. A browser session, Agent or delegated turn cannot issue this grant. A device’s Agents do not inherit the panel.

The Host checks the installed private QuickJS panel’s `open` action. It must accept `{}`, have only read effects, use at most `workspace.changes.read` and request no optional capabilities. Only this action is shared. The device receives no other actions, extension metadata, source, private state or run history. The [Host projection](../../../packages/core/src/plugins/remote-views.ts) keeps text, notices, badges, meters, tables and layout nodes. A panel cannot send input, open another action or load a page on the phone.

The [device decision](../../../apps/host/src/application/plugins/service.ts) binds the grant to the Host and its data epoch, workspace, installation ID, generation, digest, action and safe mode revision. Turning off the device switch withdraws access. An update, rollback to a new generation, safe mode cycle or new pairing needs a new decision. The Workbench releases the active view on access changes and clears the result on disconnect. Reopen it after the catalog refreshes. An older peer without panel support keeps the built-in ranking where available.

### Workbench extensions

With `workbench-extensions`, choose a tab, theme or provider template in Plugins. Each adds literal fields to the same [TypeScript entry](../../../packages/core/src/plugins/author-sdk.ts). The Host validates the fields, binds them to the reviewed program digest and returns active contributions to eligible operator clients that request `extensions=1`. Installation alone does not open a tab, apply a palette or contact a model service.

- `meta.tab: true` exposes the default TSX view in a workspace tab. Opening it again focuses that tab. Restoring a layout does not replay the action.
- `meta.theme` supplies light and dark palettes with `base`, `accent` and optional `contrast`. Appearance keeps the selection separate from personal themes. Disabling the plugin or losing its Host restores the previous palette.
- `meta.provider` names an HTTPS service and an OpenAI-compatible, Anthropic or Gemini protocol. The user checks the destination before adding a dedicated account in Vault. With `--plugin-connectors=providers`, the Host advertises `provider-reviews` and filters discovered models by the optional list. Each review checks the live installation, approved account and selected content. A changed address, changed protocol or new installation requires a new binding. Native Agent settings stay independent.

A standalone theme or provider needs only `meta` with `uses: []`. The Host generates a read-only summary for preview. See the [authoring guide](../../../builtins/skills/ramulus-plugin/references/workbench-extensions.md) for an example.

### Agent discovery and reuse

Companion Main uses the same plugin commands as workspace Agents. The catalog stays Host-wide. A workspace identifies the execution context, and Main can resume its drafts in later turns. Select a workspace from **+ → Plugins** in chat to follow builds and review proposals. A local operator can grant an individual action to a named Companion, including a reviewed Bun tool on an eligible Host. Installation, trust and grants always require operator approval.

The Host intersects live turn, role, workspace and distribution permissions. Workers have read-only access to their assigned workspace. Untrusted triage runs under a separate read-only identity. Memory review and cross-Host Delegate turns cannot access plugins. Companion private roots never act as plugin workspaces. Work sent or queued to a workspace Agent depends on the original live turn and cannot use the user's private drafts or tool grants.

A workspace Agent can discover the actions visible to its current session with `plugin tools --json`, inspect the full input, output, effects and capability declaration with `plugin describe`, and read an optional root `SKILL.md` with `plugin guide`. The guide is untrusted reference data bound to the installed generation and digest. It is never a permission source, system prompt or automatic instruction. The Agent must reuse the returned generation-bound `plugin.invoke` command, while the Host rechecks authorization, digest and workspace at execution time.

In `plugin describe --json`, author guidance and examples appear as `data.description` and `data.examples` alongside the action schema. Use `plugin inspect` to read the result while the view is active. After a restart, a completed text action can still report `succeeded` with `stale_frame` and no result text. Match the run ID to its receipt and report that the output expired. Do not replay the command.

Before creating a new plugin, the Agent should search existing actions, private drafts and `plugin sdk`, then inspect the project `AGENTS.md`, README, package manifests, native scripts, tests and public adapters. Reuse stable types, schemas, Host ports and pure functions through a thin adapter. Use `defineAction` for pure computation, `defineOperation` for an exact Host-registered browser, connector or tool operation, and `defineHost` only when the user explicitly needs local system access. Each reused action keeps its own capability, generation and workspace checks. Plugin metadata, guides and examples must not contain credentials, private project files, build output or hidden Agent instructions.

### Authoring and recovery

A paired browser can upload source and preview a checkpoint on the same origin. Finishing an Agent turn leaves its synthetic draft controls available to the operator until the preview or browser session expires. Logging out stops pending work and drops display caches and unused approvals for that session. If a second browser leaves during an interaction with an Agent’s sample, its pending callback stops and the original preview remains usable. A second operator can install the same community release on the same Host. The Host keeps installation generations, pins and retained data separate. Existing installations keep their original ID for their owner. Pairing again creates a new authority and does not recover the previous browser’s grants.

A remote Agent on a paired Host can use the built-in ranking only while the destination authorizes that workspace and the source of the turn. The Host checks `dispatch` for a paired assignment and `operate` for a direct device instruction. When both contribute to one turn, losing either permission ends access.

The [editor](../../../packages/workbench-ui/src/plugins/PluginDrafts.tsx) and the compiler share a [virtual SDK](../../../packages/core/src/plugins/author-sdk.ts). Compose actions with `defineAction` or return built-in components from a TSX function. Save one file or a complete directory. The editor offers completions, syntax highlighting, plain text fallback and navigation to a diagnostic. A checkpoint carries a base revision and file digests. A concurrent edit can become a separate draft.

For a text tool such as removing duplicate lines, the [trial card](../../../packages/workbench-ui/src/plugins/TextTrial.tsx) starts with a synthetic example. Typing pauses the calculation during IME composition and combines edits over 220 ms. A stale result cannot replace newer text. Copy the result or keep an eligible personal action in one step. Undo removes its entry and preserves the draft.

Reuse the installed action from the command palette or editor selection. Review a remote transfer before sending text. Replace only if the file and selection are unchanged. One editor undo restores both. When the Host reports an update, rollback, disablement, removal or quarantine, the old result immediately loses permission to replace text, even while the catalog is refreshing. Reopen the tool to try a new version. The Workbench never forwards the selection to that version automatically. Other installations of the same tool remain available. A change in permissions, runtime or data requirements can disable the action without clearing the draft.

In the editor, press the configured save shortcut (by default ⌘S on macOS or Ctrl+S elsewhere). On a Host with `draft-watch`, this saves the current text and keeps the cursor in place. Finish composing text before saving. While **Saving…** is visible, you can keep typing. **Unsaved changes** after the response means the next save will include those edits. The preview is labelled with the last successful revision. The save button also closes the editor on success.

The [draft service](../../../apps/host/src/application/plugins/drafts.ts) retains the last 30 revisions and protects the current preview, installed revision, active previews and live approvals during collection. A failed build leaves the previous frame usable. After a restart, resume the synthetic sample explicitly. Only a successful build may replace the preview. Restoring earlier text creates a fresh checkpoint. Installation remains an independent decision.

A Host that advertises `optional-steps` can run a local action without its follow-up adapter. List every permission in `meta.uses`, the required permissions in `uses` and one separate step in `optionalUses`. Installation review distinguishes the optional step. `describe` reports the steps available to the current operator. Each still needs a fresh approval. Choosing a staged source alone runs just the local computation. Choose **Review test** to include a test target.

| Required permissions | Optional step |
| --- | --- |
| `workspace.files.read` | `task.run` with a selected test |
| `workspace.diff.read` | `model.request` or `agent.delegate` |
| `workspace.changes.read` | `git.pr.draft` or `git.push` in separate actions |
| `workspace.files.read`, `workspace.patch.propose`, `workspace.patch.apply` | `git.stage` after a confirmed single-file edit |

Choose **Review changes** in **My drafts** on a script Host that supports optional steps and all three reads. The [TypeScript template](../../../packages/workbench-ui/src/plugins/templates.ts) starts with three sample actions. `review` counts added and removed lines in a staged diff, `test` counts lines in a selected staged file and `draft` counts changed files and suggests a title. Enable only the actions you need. A separate confirmation covers each model request, isolated test or draft pull request. An absent connector leaves the local counts available. The focused templates retain their original requirements on earlier Hosts.

On a Host with `view-uses`, select TSX for the same three actions plus a change ranking. The template sets `meta.viewUses` to `["workspace.changes.read"]`. Approving just `open` grants the panel access to change metadata. File contents, diffs and follow-up actions need their own selection. A view may declare an empty array or a subset of `meta.uses`. Omitting `viewUses` keeps the original behavior of using the full list. Tests, model requests, delegation and draft pull requests must be separate named actions.

[Built-in panel controls](../../../packages/workbench-ui/src/plugins/PanelLinks.tsx) separate follow-up actions from the view. `ActionLink` opens a named action from the same installation. `Annotation` adds a local note beside a plain-text excerpt. Only an isolated script with string input, string output and no permissions can accept a note. Opening it fills in the note alone. Run sends the reviewed input to the selected Host. Closing the panel discards unsaved notes. A draft or a panel installed alone cannot start its siblings. Clients without these controls can display plain text.

When a draft fails, choose **Go to line** beside the source location. The Workbench opens that revision and file, preserving local edits. A read-only conversation shows the line in context. Save or discard outstanding changes before jumping to another file. Displayed guidance covers syntax, types, dependencies, permissions and preview limits. The Host keeps the last working preview and the installed version separate.

With `tsx-children`, use fragments and conditional children inside a panel, for example `{expanded && <><Text text={name} /><Meter label={name} value={total} /></>}`. A component may return `null`. Render text through `Text`, and compare counts explicitly with `count > 0`. A numeric zero is an invalid child. Keep one `Panel` at the root and assign distinct sibling keys after expanding fragments. For older script Hosts, use an array of components and explicit groups.

The compiler accepts `satisfies Meta`, shared input and output schemas, shorthand fields backed by earlier constants in the same file and default arrow components. For an import such as `./count.js`, an exact JS file wins. When it is absent, a single matching `.ts` or `.tsx` file is allowed. Two matches need an explicit extension. The compiler records the resolved graph in the lock. Rebuild changes to the toolchain as a new revision and review the new digest.

For an isolated test, choose **Review test**, select the test file and check the source. After the local result appears, review the exact test snapshot and allow a single run. A compilation problem or a missing dependency leaves the local result intact. A failed assertion requires a test that actually ran. An open result follows workspace change notifications and rechecks the snapshot on focus or refresh. A changed snapshot requires a fresh selection and confirmation.

On the qualified Host, a private script can declare boolean and safe integer defaults in `meta.state` and use `ctx.state.read` and `ctx.state.write`. Samples use disposable values. Real writes compare all keys read in a transaction. A stale action cannot overwrite a newer value. Uninstall removes grants. Users can keep or erase settings, review retained bytes and delete them later. Reinstalling over retained data requires a fresh choice to restore or discard. Missing approval, a stale generation or an incompatible saved schema stops activation. No automatic conversion of saved types is available.

After an uninstall that keeps data, open the original draft from the saved data entry in **Installed**. Review and approve the selected actions again. A matching name or source digest cannot grant a new import access to an existing installation’s data. The Host checks both removal orders in one transaction per command. Keep the original draft while data is retained. If the draft has already been deleted, disable the installation to keep the data, or export what you need before uninstalling and explicitly deleting the data.

An operator can give an action a staged text file or its diff using `ctx.workspace.file()` and `ctx.workspace.diff()`. A review may include up to 32 explicitly selected paths. `ctx.workspace.files()` returns only that Host-read and rechecked snapshot, and `file(path?)` or `diff(path?)` can address one member by path. The review binds one input, every path and every version for 60 seconds. `ctx.workspace.propose(after)` still creates a single-file suggestion anchored to the first selected file. A separately declared and confirmed write expires after five minutes. It requires the working copy to match the selected staged bytes, at most 64 KiB per text and at most 200 lines across the original and replacement. The Host rechecks the lease, every selected file and the index before execution. This step leaves the index intact. After an interrupted write, inspect the recorded outcome.

The **Final newline** template demonstrates an optional `git.stage` step on a private named action. The operator can review the same change for staging within five minutes in the original session. The [Host](../../../apps/host/src/plugins/staged-file.ts) verifies the worktree bytes and file identity, index, branch and HEAD again. The index update preserves unrelated staged changes. Declining it keeps the worktree edit. A batch, Agent or view cannot authorize this step. The plugin cannot commit or push.

On a Host with `web-data-view`, the **Test coverage** template uses `WebView` with `renderDetail(row, index)`. The isolated runtime computes up to eight read-only text, notice, badge or meter elements per original row. Only the checked frame reaches the offline viewer. Filtering matches details and sorting preserves original row identities. Losing the viewer restores the built-in table and details. A suggested action always opens a separate empty form.

With `web-sections`, place 1–16 titled `Panel` children inside `WebView`. Give each panel 1–32 `Text`, `Badge`, `Notice` or `Meter` children. The **Changes by stage** template uses TSX to group files and displays up to 12 entries per group with a count. Functions, conditionals and `map` run in the isolated guest. The offline page receives checked sample values without keys. Private results stay in built-in panels. A lost connection restores these panels and allows another attempt.

A private headless action may declare exactly `workspace.files.read` and `task.run`. The [Host](../../../apps/host/src/application/plugins/tasks.ts) offers one additional decision after the selected source is reviewed. Stage an adjacent `name.test.ts` that imports `./name` and exports `test(): boolean | Promise<boolean>`. With `staged-modules` the operator can choose a JS or TS source and matching `.test` or `.spec` file, plus up to four same-directory JS or TS helpers. The test must import the source directly. Each helper must be reachable through the selected modules. The operator reviews the entire set. The plugin receives the source alone. The Host checks every path, version and content digest before and after execution and when the result is refreshed. The fixed adapter compiles an in-memory copy and runs it with no project config, shell, network or secrets. It gives the operation 55 seconds including checks. A boolean maps to exit status 0 or 1. No user code is run during target discovery. Other test frameworks, commands, and unrelated imports are unavailable. A stale, cancelled or interrupted test cannot certify new changes.

A headless project may group independent actions. Put the union in `meta.uses`. The Host validates every action separately, runs it in a new guest and shows its grants before activation. For instance, enable only review and leave testing and publishing disabled. The default view inherits the full declaration and cannot combine these privileges.

A private headless action with exactly `workspace.diff.read` and `model.request` can offer [model review](../../../apps/host/src/application/plugins/model-review.ts). The operator selects 1–200 lines from one staged diff and writes an instruction. Together they must fit in 8 KiB. Review the exact text, account and route before sending. The Host verifies the local Magpie gateway, route and file again. A local gateway can forward the request to a provider. The one-minute approval allows a single request with up to 1,024 output tokens, no tools and no conversation history. This is a token limit, not a price guarantee. Only the operator can see the response. After a lost response, check the run. Never resend automatically.

Provider discovery and model review use a stricter network boundary than general Host connectors. Remote providers must use HTTPS. Before discovery or sending, the Host resolves every A and AAAA record and rejects loopback, link-local, RFC1918, CGNAT, documentation, multicast, reserved addresses, and internal-only names such as `.local`, `.internal`, and `.lan`. It then binds the connection to one of the checked addresses while retaining the original hostname for TLS SNI. Provider requests do not follow redirects. A private enterprise provider must be exposed through a Host-managed fixed egress or loopback gateway and registered by enterprise policy. A plugin account cannot widen this boundary through a custom URL.

For a local pre-send step, install a pure string-to-string action from the same version alongside the review action. Select it for this review. It receives only the selected lines in a fresh isolated process. It has one CPU second and a three-second overall deadline. A failure stops the review by default. If you explicitly allow skipping, check the warning and original text before confirming. Approval covers the exact resulting message. Changing the file or account invalidates it. Native Agents retain control of their own traffic.

For asynchronous I/O on a qualified local Host, opt in with `--plugin-connectors=bun,magpie` or use `pnpm accept:env up --plugin-scripts bun,magpie` in an isolated test environment. Mark a non-streaming, string-to-string `defineHost` tool in the same installation with `onRequest: true`. Keep its factory in `host.ts`. The picker offers it only after version trust. The Host issues a 60-second approval showing the exact lines and system account. Only `plugin.model.process` can consume it. The Host checks the selected model account and its revision again before handing any lines to Bun. If the account changes, refresh the selection and approve a new request. Refreshing never runs a hook or sends a message. The tool has one second and receives the lines alone. The trusted process can independently read files and use the network.

The Host binds the result to one review, subject, generation, trust group, line range, instruction, route and account. The model receives nothing until the user approves the final message. An invalid optional result may show the original with a warning. Loss of authority or an uncertain system effect stops the flow. Inspect the run before starting another. No hooks are attached to a native Agent's independent requests.

The operator may also select a trusted `onResponse` tool for the complete reply and a separate `onUsage` tool for status and token counts. Both start off. The final approval binds both choices. The reply tool takes and returns a string. The operator can inspect the original during this session. An invalid result leaves the original visible and skips later callbacks. The usage tool receives only `{status: "completed", inputTokens?, outputTokens}` and acknowledges with `true`. A missing count report or four busy deliveries on the Host means no new delivery. A restart never replays an uncertain call. These limits govern arguments. Trusted code retains the system account’s access.

For a rename from `total` to `visits`, declare `state: { visits: 0 }` and `stateKeys: { visits: "total" }` in `meta`. Keep this mapping in later releases. Review the names before activation. A compatible restore keeps the latest writes and hides additional keys from older code. Saved and preserved keys share the 64-key limit. To replace an integer `progress` with a flag under the same name, use `state: { progress: false }, stateKeys: { progress: "done" }`. Each version retains its own value. Other unchanged keys continue from the latest write. The Host rejects conflicting types for the same storage key. A review lists hidden and newly accessible fields. Concurrent writes invalidate the review. Automatic recovery never reopens a retired key.

Use [source transfer](../../../packages/core/src/plugins/source-bundle.ts) to move a complete revision. Review the files and bundled dependencies for confidential text first. The digest covers sorted paths and content hashes. It cannot authenticate a publisher. Import creates an untrusted draft, without state or grants. The target Host validates and rebuilds it locally.

The [new branch connector](../../../apps/host/src/plugins/github-push.ts) is available only to the local operator on a qualified Host with GitHub enabled. Declare `optionalUses: ["git.push"]` on a separate action. The plugin reads local changes. The operator chooses the GitHub account and base, reviews one unsigned commit directly above that base and confirms creation of a new branch with the current local branch name. The Host checks the account and repository, commit, message, patch and exact Git objects again. A competing branch creation prevents the update. An uncertain response permits only a read-only check against the original branch and commit. Staging, creating a commit and opening a pull request remain independent decisions.

The [GitHub draft connector](../../../apps/host/src/plugins/github-drafts.ts) is optional. A headless action with `workspace.changes.read` and `git.pr.draft` may suggest a title and body. The operator selects a GitHub account in the Host vault and a base branch. Comparing shares the account, repository and branch names with GitHub. It checks already-pushed commits on the same repository with at most 32 commits, 32 changed source files and 64 KiB of diff. The Host displays the account, visibility, revisions, changes and exact message with its recovery marker. It checks again before a single confirmed POST. No automatic stage, push, merge or retry is available.

If the response is lost, use lookup on the same repository and branches. After a restart, open the installed action again and use lookup. A matching result reconciles the original run. An unresolved outcome blocks another creation, including from another checkout on this Host. A branch can move between verification and GitHub processing the request. A mismatch stays uncertain. Local trials, samples and the plugin guest never use the account. The Host records dispatch before sending. After a restart, proof that dispatch never started permits a new review. A missing mark or a dispatched request requires lookup. Only one matching draft can reconcile the effect.

For a self-managed source Host, run `pnpm --filter @ramulus/host plugins:doctor`. It checks the platform, launcher identity, execution restrictions, pinned TypeScript compiler and a complete guest execution. The JSON report shows the first failing stage and adapter availability. It never opens the Host database. To start with private scripts in a dedicated Host home, use `pnpm --filter @ramulus/host start:private`. Connectors default to off. Both commands accept `--plugin-connectors=github,providers,bun` or a subset as the first option. Choose `magpie` in place of `providers` for local model review. Pi review additionally needs `pi`, Magpie and the separate macOS review sandbox. Availability checks do not authorize requests or validate accounts. A missing connector disables only its dependent actions. Stop this instance and start the ordinary Host to withdraw script execution.

Run `pnpm accept:env up --name plugin-check --plugin-scripts local` for an isolated [source Host](../../../apps/host/src/private-plugins.ts) with no optional connectors. Use standalone Node 24.22.2 on a [pinned platform](../../../apps/host/src/plugins/node-release.ts). Each execution uses a fresh child with a pinned QuickJS/Wasm guest, 64 MiB linear-memory ceiling, 40 MiB guest heap limit, interrupt budget and ten-second watchdog. Peak RSS checks cannot enforce an OS memory ceiling. Use `pnpm accept:env down --name plugin-check` to stop the environment.

Nightly Desktop targets macOS ARM64 and x64, Windows x64 and glibc Linux x64. The standalone Nightly Host also targets glibc Linux ARM64. Electron manages the Desktop Host and compatible Host patches. They use the app’s `host/plugin-runtime/` executables. Standalone Nightly uses its own copies. Both load TypeScript and QuickJS/Wasm on demand. System tools use the pinned Bun beside Node. Neither package downloads or substitutes a local Bun. If Bun alone fails verification, isolated actions remain available. The opt-in [private standalone build](../engineering/plugin-distribution.md#local-standalone-host) and [local Mac preview](../engineering/plugin-distribution.md#local-mac-app) remain specific to macOS ARM64.

On first use, the Host verifies the [Node launcher](../../../apps/host/src/plugins/plugin-node.ts), [probes restrictions](../../../apps/host/src/plugins/script-launcher.ts) and runs a fixed SDK sample. macOS checks the upstream signature and independently probes OS restrictions on file metadata, child creation and loopback listeners. On Windows and Linux it verifies the pinned digest, clears the worker environment and checks Node permissions and allowed modules. These checks alone do not isolate sockets. Untrusted code runs in QuickJS/Wasm. No draft or user credential enters the probe. A failed probe leaves the built-in ranking available. The acceptance harness reports failure when scripts were requested. Each compiler child limits V8 old space to 384 MiB and checks peak RSS against 512 MiB before admitting results. Exceeding the measured limit discards the result and retires that worker.

## Trusted Host tools

A self-managed source Host on a supported target can opt into `host.full`. Check `pnpm --filter @ramulus/host plugins:bun` for the pinned version, source, sizes, digest, account and cache state. Use `plugins:bun --download` to fetch the fixed release or `plugins:bun --import=/absolute/path` for its ZIP or extracted binary. The [installer](../../../apps/host/src/plugins/bun-install.ts) verifies the archive before extraction, checks the binary digest and verifies the signing team on macOS before atomic replacement. A failed download leaves an existing copy intact.

Use `plugins:doctor --plugin-connectors=bun` for a read-only check and `start:private --plugin-connectors=bun` to opt in. Startup uses the verified cache or seeds an absent cache from the matching `~/.bun/bin/`. It never downloads automatically. Repair a damaged cache by explicitly importing the pinned release again. An unavailable Bun leaves ordinary sandboxed actions alone.

Declare `defineHost` tools with input, output and a static sample. Keep system imports in the separate Host module for a mixed plugin. No author factory runs during preview. Review the entire version, runtime, system account and group before trusting it. Choose local Agents for each named tool. Granting one tool leaves the rest of the version private unless separately shared. Managed services remain under operator control. A new tool version needs fresh trust. Code can use the running account’s files, network and programs. A shared process provides no protection against hostile members or other code running as that account.

The [runtime](../../../apps/host/src/plugins/bun-runtime.ts) starts once per active trust group, registers each installation once per generation and retires idle processes. During replacement it prepares one candidate, commits the installation, routes new calls to that process and drains old calls. A failed candidate leaves the live route intact. Revocation stops the group. Check the original receipt before repeating an operation with an unknown outcome.

A denied import leaves the other tools running if no code went to Bun. If Bun explicitly reports that the import or factory failed in the active group, the Host retires the worker and suspends that approval. Check for effects before trusting this version again. Select any Agents again and start a new run explicitly. An ordinary tool error affects its own call. An unexplained process exit has no automatic attribution.

Use `ctx.progress(completed, total)` for bounded progress. A tool with `stream: "text"` yields strings, one with `stream: "items"` yields elements of its declared array. The Host validates ordered fragments with a 64 KiB frame limit and 256 KiB credit window. The Workbench receives progress and a validated final value. Plugins share neither a persistent process guarantee nor an automatic retry of side effects.

With `service: true`, use `schema.object({})` as input, omit streaming and keep the handler alive until completion or cancellation. Release listeners and timers in a `finally` block on `ctx.signal`. A local operator starts the service for 5, 15 or 60 minutes. A workspace can run two services. Replacement prepares the candidate first, waits for the old handlers to stop and restores eligible services after commit with their original deadlines. An explicit stop wins over an in-flight update. Failed cleanup blocks the handoff. Verify external state before starting again.

The [operator CLI](../../../apps/cli/README.md) can start a service for 60–3600 seconds. Only a live operator description returns the supervisor’s worker PID and most recent dispatch or progress time. The timestamp excludes shared process heartbeats. Stop and recovery require the exact run ID. Never signal the PID to stop an individual service.

If the Host restarts or loses the worker pipe, the durable run stays `outcome_unknown`. The description includes its `serviceIssueRunId` and the Workbench offers **Acknowledge and continue** after the operator checks the old process and exclusive resources. `plugin.service.reconcile` binds the current generation, digest, system-access binding and original run ID. It records an acknowledgement and clears the restart guard while preserving the unknown result. It never replays the service or claims that an external effect did not happen. Stale bindings, active leases and non-operator callers remain rejected. This guard belongs to the workspace, installation and service. It survives upgrades and eviction from recent activity. A minimal receipt allows the operator to acknowledge the original run even when its history is missing. Use the current generation for that decision.

Share an eligible pure action or a read-only change summary with selected local Agents in the same workspace. A grant covers one action and installed version. System tools have a separate version grant. An Agent cannot start services, grant access or confirm a registered operation.

### Measure an existing target

Choose **Check layout** in My drafts or write a single TypeScript operation. A preview shows 1280 without touching a browser.

```ts
import { defineOperation } from "ramulus";

export const meta = { title: "Viewport", uses: ["browser.session"] as const };
export const width = defineOperation({
  id: "browser-width",
  capability: "browser.session",
  opRef: "width",
  sample: 1280,
});
```

After installation, the local operator chooses a ready, user-owned HTTP(S) session in this workspace. Only the origin and the session ID appear in the picker. The Host reads the chosen CSS viewport dimension once, under the original attachment and document identity. Selecting `height` requires a separate action. For a focused window use `computer.window` only on a Host that advertises it. Changes of target, takeover, emergency stop and expiry invalidate previous choices.

The picker returns at most 16 options for 30 seconds. Only the chosen numeric result enters run history. A measurement grants no navigation, account, content, image or input access. Paired browsers, Agents and store builds cannot run this operation.

For macOS window measurements the Host needs an existing user-owned observation in this workspace and a connected daemon with synchronized privacy rules. Selection and dispatch both verify the foreground window, PID and window ID. Switching focus to the confirmation UI can invalidate the choice. A secure field, a control lease or a takeover also blocks the read.

### Registered local checks

Use `defineOperation({ id: "check", opRef: "ready", capability: "connector.call", sample: false })` with `meta.uses: ["connector.call"]`. The only input is an empty object. Preview returns the sample. A qualified source Host can provide the following registry without Bun.

```json
{
  "operations": [
    {
      "id": "ready",
      "kind": "health",
      "directory": "/absolute/workspace",
      "url": "http://127.0.0.1:8000/ready"
    }
  ]
}
```

Store a private JSON file outside the workspace and supply `--plugin-operations=/absolute/operations.json` after any connector and directory options to `plugins:doctor` or `start:private`. Use canonical absolute paths. Register up to 32 targets. A health check issues one HEAD to the specified private IPv4 address over HTTPS. Loopback also permits HTTP. Only 2xx passes. No redirects, request body, credentials, query or response text are available.

To show the pending count from `{"queue":{"pending":42}}`, use `defineOperation({ id: "pending", opRef: "queue", capability: "connector.call", sample: 3 })` with the same `meta.uses` and register the following target.

```json
{
  "operations": [{
    "directory": "/absolute/workspace",
    "id": "queue",
    "kind": "json",
    "url": "http://127.0.0.1:8000/summary",
    "field": ["queue", "pending"],
    "output": "number"
  }]
}
```

Preview displays 3 locally. After confirmation the Host sends one GET under the same address restrictions. It accepts a complete HTTP 200 response with uncompressed UTF-8 `application/json`, up to 8 KiB of headers and 64 KiB of body within ten seconds. Use one to eight object keys in `field`. Arrays, duplicate keys and sensitive field names are rejected. Set `output` to `"number"`, `"boolean"` or up to 16 distinct labels such as `["running","idle"]`. Match the sample type to the output. Only the selected finite number, boolean or approved label reaches the local result view. The script receives no response body or callback.

For a public service, use `network.request` in both `meta.uses` and `defineOperation`. Check that the Host advertises it first. A local operator can register this example in the same file.

```json
{
  "operations": [{
    "directory": "/absolute/workspace",
    "id": "repository",
    "kind": "json",
    "network": "public",
    "url": "https://api.github.com/repos/ramulus-ai/community-plugins",
    "field": ["private"],
    "output": "boolean"
  }]
}
```

Use `defineOperation({ id: "visibility", opRef: "repository", capability: "network.request", sample: false })`. Each run requires local confirmation of the exact GET and field. Only a canonical HTTPS name on port 443 and a fixed path are allowed. Omit credentials, parameters, fragments and redirects. The Host checks every resolved address, connects to one verified address and validates TLS for the original host. A private or reserved answer blocks the request. The same response limits apply. The result stays in the local review and does not enter plugin code. Keep internal services under `connector.call` with a separate registration.

For a standalone executable, use `tool.invoke` and replace the health entry's `kind` and `url` with `"kind": "program"`, the absolute `program` path, its lowercase `sha256` and a fixed `args` array. Use a signed, non-quarantined macOS executable of at most 32 MiB outside every registered workspace. Script wrappers are rejected. The Host runs a private copy of the verified image. Use a standalone program that does not depend on adjacent resources or leave background processes. A zero exit code passes. The program runs as the Host account with an empty environment, no shell interpolation and a ten-second timeout. Review all arguments, the program's dependencies and the working directory. Never include secrets. The account can access data outside the workspace.

Only the local operator can confirm each run. Reviews expire in two minutes. The Host checks the original registry, workspace identity and program digest before dispatch. Edit or remove the registry to prevent subsequent launches. Restart with the reviewed file to apply a new configuration. Check any in-flight effects separately. Missing registration leaves independent actions available.

An update can keep an action name while changing its target. Always check the program and arguments in the new review. An approval from the previous version cannot launch the updated action. macOS can terminate an executable when run from a private copy even if its signature is valid. If the process is interrupted after dispatch and there is no exit status, the Host records `outcome_unknown`. Inspect the actual effect before approving another run. Reopening a receipt never relaunches the program.

### Concurrent calls and interrupted runs

The [Host scheduler](../../../apps/host/src/application/plugins/script-scheduler.ts) runs up to four script operations at once. Calls by the same principal to the same installation, generation and mode wait for each other, including calls to different actions. Each fresh action reads the latest committed state. An event from an older frame still has to match its original revision. The next eligible request can use a free slot while another installation is busy. Waiting uses the original deadline. A cancelled or revoked request leaves the queue without starting the interpreter.

A Host restart interrupts unfinished script calls. Check the original receipt and run before starting a new call. The Host keeps committed state and never replays pending writes on startup. An interrupted draft keeps its last successful preview and supports retrying the saved revision. A shutdown signal during script execution does not count toward package quarantine.

### Read-only actions after an automatic run

An operator using the [local CLI](../../../apps/cli/README.md) can subscribe an action to successful automatic runs of an existing workspace Plan. The Host owns the trigger. It invokes the approved action independently after the scheduled turn commits. Installation and the Agent’s prompt cannot enable delivery. The scheduled Agent cannot inspect the result.

The first supported actions are the built-in change ranking and private non-interactive script actions on a qualified Host. Input fields accept booleans, safe integers and the three change-area values. The action must require only `workspace.changes.read` with no optional steps. A background run ignores interactive preferences, has no view callbacks and can read change metadata only. external effects, general Hook triggers, and paired or store sessions remain unavailable. The current contract does not let a plugin register its own `automation.target`.

The operator approves a particular Plan revision and workspace, action, input, installation digest and generation, time limit and run budget. The Host verifies the grant again before dispatch and when results arrive. The last occurrence and charge commit with the plugin run. If the Host exits after the Plan succeeds and before dispatch, recovery skips that delivery. A receipt never restarts the subscription. The operator can check the last run ID even after the session result expires.

### Rebuilding a private draft

Multi-file projects use one root entry named `plugin.ts` or `plugin.tsx`. The [lock reader](../../../apps/host/src/plugins/dependencies.ts) accepts `plugin.lock.json` with `format=1`, `sdkMajor=1`, `compiler="6.0.3"`, `target="ES2022"` and up to 64 `packages`. Each entry supplies `name`, an exact `version`, an accepted `license`, `source="bundle"`, `entry` and `files[{path,sha256}]` relative to `vendor/<name>/`. Include every dependency file in the draft. The current 32-file, 256 KiB per file and 2 MiB total draft limits include these sources. No registry, lifecycle hook or project configuration participates. Successful script results share a 4 MiB, 128-entry Host cache keyed by toolchain, owner, workspace, draft and sorted source digests.

## Two design goals

| Goal | Proposed commitment | Boundary |
| --- | --- | --- |
| Broad capability | A single TypeScript project can contribute actions, views, automations and integrations. A user can connect a separately trusted local tool for system access. | The Host retains authority over data, effects and recovery. Arbitrary machine access carries the trust of the operating system account that runs the tool. |
| Broad distribution | A portable view works with components already shipped in the client. One release can include optional entries for more capable clients. | Each channel admits a specific set of features. Some entries may only be available on a self-managed Host. Review applies to the actual experience, including remote functionality. |

**Recommendation.** Use TypeScript for authoring and a versioned data protocol for portable views. A plugin can have a much richer implementation than the UI its least capable client can display. Require an alternative way to finish each essential task claimed for that client. A text summary may replace a chart. It cannot replace a required interactive editor.

### A demanding example

Consider a plugin that reviews a patch, runs the project's tests and opens a pull request. A single project can expose these independently testable actions.

| Action | Full experience | When a dependency is missing |
| --- | --- | --- |
| Review | The Host reads the selected diff. With consent it passes the selected text to an Agent. A portable view shows findings. A rich editor can add inline annotations. | Without the editor, show file and line references. Without permission to share with the model, offer local statistics and mark the review unavailable. |
| Test | Execute the approved test target in an isolated copy of the exact revision. Stream bounded progress. | Without isolation, show the last result and its revision. Never treat a cached result as a successful current run. |
| Submit | Show the final diff, destination, account and visibility. Bind confirmation to this revision. The Host records the effect and receipt. | If the patch changes, ask again. If the channel cannot present the required decision, keep a private draft and disable submission. |

This plugin can run headlessly through the CLI where authorized, or offer review on a phone without an embedded terminal. The catalog should list the available actions per target. An internal Ramulus feature should use the same public action and view contracts as the community example.

## Authoring and live preview

Operators on a Host advertising `plugin-activity-hints-v1` can opt into a single boolean comment on their existing event stream. No event ID, draft or author identifier travels with it. After the first Agent draft, the [activity card](../../../packages/workbench-ui/src/plugins/PluginActivityCard.tsx) requests its authorized projection. A live session with no hint after three seconds uses the older read path. The [attempt history](../../../apps/host/src/application/plugins/build-history.ts) preserves real transitions through cancellation, retries and reconnects. A human retry uses the same synthetic controls only while the author session is still live.

When the SDK requests per-action availability, a missing execution adapter pauses the affected actions. A renderer can request fewer view nodes. A meter can become labeled text. Missing required controls suspend that view. A frame with a mismatched instance or generation leaves a diagnostic and no interactive payload.

For a change ranking with an interactive filter, start with `review.tsx`. A headless action needs just a `.ts` file. The existing [ACP plugin SDK](../../../scripts/npm/developer/plugin-sdk/README.md) continues to serve external text Agents.

```tsx
import { Panel, Toggle, Meter, type Context } from "ramulus";

export const meta = {
  title: "Change ranking",
  uses: ["workspace.changes.read"]
};

export default async function Review(ctx: Context) {
  const tests = ctx.flag("includeTests", false);
  const { files } = await ctx.workspace.changes();
  const rows = files
    .filter(f => tests.value || !/\.(test|spec)\.[jt]sx?$/.test(f.path))
    .flatMap(f => f.additions == null || f.deletions == null
      ? []
      : [{ name: f.path, lines: f.additions + f.deletions }])
    .sort((a, b) => b.lines - a.lines);

  return (
    <Panel title={meta.title}>
      <Toggle label="Include tests" checked={tests.value} onChange={tests.set} />
      {rows.slice(0, 100).map(r => <Meter label={r.name} value={r.lines} max={rows[0].lines || 1} />)}
    </Panel>
  );
}
```

This example ranks [change records](../../../packages/core/src/events.ts) with known counts. The same path can appear in both staging areas. A production view should identify each row by path and area, disclose omitted counts, handle an empty result and localize its labels. Reading stats gives no permission to read file bodies or stage a file.

1. **Start a draft.** Ask the Agent for the smallest working tool in this workspace. Provide synthetic examples. Keep transcripts, credentials, local paths and screenshots out of source.
2. **Show actual progress.** Ask the Agent to deliver the smallest visible revision first, then data, interactions and tests. Accept explicit checkpoints or coalesced saves in a dedicated draft directory. A single final write gives only one revision. Show observed edits, validation and tool results. For an action without UI, show example inputs, outputs and proposed effects. Users can stop, change direction, inspect the diff or restore a checkpoint.
   The Workbench may show a bounded three-phase draft indicator for checking, building and sampling. It is durable across reconnects, uses a monotonic ordinal for the current build, and never invents a percentage when the Host has no measurable work count. The draft list and the selected draft card use the same projection.
3. **Keep a working preview.** Persist draft revision and last valid preview separately from installed and published versions. Reject stale edits against a base revision. Bind each build to a revision, discard late builds and keep the previous frame until the next one renders. Show a short local error to the author and return structured file, line, code and repair hints to the Agent. A failed first build gets a recoverable empty state.
4. **Try, then enable.** Start with sample data and simulated writes. A real read requires the relevant grant. Show the exact package, target Host and actions before installation. Confirm the execution workspace and requested effects separately. Installing, enabling background work and publishing are separate decisions. Editing a published package creates a private candidate.

Use one built-in Skill and the [existing CLI and Client SDK path](skill-cli-system.md) for discovery, validation, preview, proposal and invocation. A proposed `plugin describe` would return action schemas and availability for this caller. The command palette, CLI and Agent invoke the same action by stable ID. A guide grants no permissions. Preserve operator-only [bundle management](../../../apps/host/src/server.ts), Native Sync and Hook approvals. Continue to support user-selected MCP connections independently.

## What TypeScript can express

| Author needs | Execution and compatibility |
| --- | --- |
| Commands, calculations, Agent tools | Typed inputs and serializable outputs. Allow ordinary functions, generics, async work, cancellation and bounded progress events. A headless action needs no view. |
| Lists, forms, menus, panels, previews, charts | TSX functions compose SDK components. The JSX runtime produces typed nodes. Hooks tied to a browser DOM or a particular React renderer require an adapter. |
| Multiple modules and npm dependencies | Resolve relative modules and audited pure JS dependencies at build time. Pin the toolchain and transitive graph. Ban install scripts and runtime downloads. Report unsupported built-ins, unresolved dynamic imports and native add-ons before installation. |
| Canvas, React DOM, custom styles and rich editors | Offer an optional isolated Web view on eligible builds. Give it a separate origin, no main-window bridge, restricted resources and validated messages. Provide a portable companion view or declare the limitation. |
| Background execution and external systems | Invoke an approved action through Plans, Hooks or a connector. Keep schedules, accounts and approvals outside the distributable package. |
| Node, Python, native libraries or unrestricted system tools | A person may register a separate trusted program on a supported Host. Expose only the selected operations to plugins. A community update cannot provision, replace or silently switch to this program. |

The compiler reads literal metadata without evaluating author code. It checks entry points, capabilities, schemas, dependencies and file digests. Each action has one implementation. The Host validates requests, results and events. The compiler loads on demand.

## Portable interaction

The owning Host runs compiled logic in an isolated runtime. The Workbench obtains the authorized view through the Client SDK. Its built-in components render the result. For the toggle above, the runtime retains the callback. A client might receive this node and later submit this event.

```json
{
  "node": { "kind": "toggle", "checked": false, "event": "e7" },
  "input": { "instance": "p1", "revision": 3, "event": "e7", "value": true }
}
```

The event ID identifies a handler. Authenticate the caller independently and bind the handler to its Host, Workspace, principal, instance and revision. Check the input type and current authorization before invoking it. Re-render on reconnect to recreate handlers. Reject a stale click with a refreshed view. Never replay a write against a different handler.

- **Local interaction.** Keep focus, selection, typing, dragging, scrolling and animation in the client. Send committed values or bounded changes. Reuse authorized SDK projections and update only affected nodes. Avoid a Host round trip on every keystroke.
- **Remote and offline.** Scope snapshots to Host ID, data epoch, authorization context, Workspace, plugin and revision. Drop sensitive caches on logout, revocation or scope change. On a sequence gap, request a fresh authorized snapshot. During a disconnect preserve local drafts and eligible read-only content with its timestamp. Suspend operations requiring the Host.
- **Compatibility.** Check the action against the Host, the client’s available components and its distribution channel. Use text for an optional chart. Disable a view if the client cannot represent a required input, confirmation or result. Keep local rendering failures scoped to that client.

## Powerful actions under Host authority

Compute the effective scope **on every call** from the intersection of channel eligibility, Host policy, current caller rights, the declared capabilities, approved resources and any narrower task limits. Do this again inside delegated actions and immediately before an external effect. Do not trust a client-supplied channel string to grant privileges. A full-access Agent cannot hand its session token to a plugin. Existing [Agent access rules](../../../apps/host/src/application/agents/access.ts), peer Host limits, Companion privacy, pinned mode and human-only operations still apply.

| Requested outcome | Narrow capability | Escalation or refusal |
| --- | --- | --- |
| Edit code, run tests, open a PR | Read selected paths, generate a patch, run an approved task in an isolated copy, then show the diff and destination | Confirm writes outside the approved output scope and remote mutations. Treat repository build scripts as executable code. |
| Summarize work and file an issue | Permit selected records, model, account, repository, outbound fields and cost budget | Reading private history and creating public issues do not jointly authorize exporting that history. Review the exact outbound content. |
| Coordinate Agents and recurring jobs | Limit children, scope, time, spending and triggers. Attribute work to the initiating principal and approved schedule | Treat instructions from plugins and external data as untrusted input. Keep approval of execution policy with the operator. |
| Drive a site or desktop window | Request a bounded browser session or exact-window lease through existing services | Keep login, takeover, emergency stop and resumption under existing human controls. No device-wide bridge. |
| Remember preferences and results | Separate per-plugin, per-Workspace state with quotas and explicit export or deletion | Keep credentials in the Host vault. Ask before sharing state across accounts or Hosts. |

Show who will receive what data and what will change. Allow a remembered approval only within the exact permitted scope and channel. A changed publisher, new destination, executable behavior, broader access or new background effect triggers review. Revoke outstanding handles when access expires. Denying an optional capability should leave the rest usable.

**Untrusted execution is a prerequisite for public code.** Require a tested isolation boundary for both build and execution, with no ambient filesystem, network, process environment or shell. Use a broker for validated operations, restrict outbound destinations and redirects, and bound CPU, memory, output, event rate, child processes and wall time. Apply the same controls to dependencies. A child process helps contain crashes. Neither [Node VM](https://nodejs.org/download/release/v24.22.2/docs/api/vm.html) nor [Node permissions](https://nodejs.org/download/release/v24.22.2/docs/api/permissions.html) alone provides malicious-code isolation. Where isolation is unavailable, offer reviewed data-only entries built from bounded operations. Never promote an untrusted plugin to local trust to make it work.

## Upgrade without interrupting work

[Library installations](../../../apps/host/src/application/library/plugin-installations.ts) preflight the entire bundle, store immutable skill content, and switch generation records with their delivery intents in the Host transaction. Updating a contribution retains its entry identity, explicit targets and disabled state. A pending or conflicting filesystem delivery remains visible and is reconciled on restart. The first upgrade imports the legacy registry without deleting it.

1. **Prepare.** Import existing identities, paths, disable flags, targets, pins and origins without rewriting user files. Match contributions by stable ID. Ask about ambiguous collisions. Keep settings, editable overrides and approvals separate from immutable version directories. Preserve the old bytes as well as the old metadata.
2. **Validate.** Serialize activation per installation. Verify the immutable candidate and dependency closure, check policy and permissions, migrate a copy of private state, then run bounded side-effect-free health checks. Quarantine broken candidates by digest. Only accept the expected previous generation.
3. **Switch.** After staging complete files, commit the active pointer, generation, Library revisions, event and command receipt in one Host transaction. Rebuild derived indexes and reconcile file delivery after commit. A failed Native Sync has its own status. Any Host schema bump follows the existing [forward migration and backup path](../../../apps/host/src/storage/migrations.ts).
4. **Drain.** New requests use the new generation. Only eligible read-only calls in the updating workspace may finish within their deadline. Fence event subscriptions so only one generation may produce an effect. Dispose handlers, processes and timers. Retain the current native turn's tool definitions. [Agent session refresh](../../../apps/host/src/application/agents/runtime.ts) can happen on the next turn where supported, otherwise report that a new session is needed.
5. **Recover.** After a failed trial or interrupted startup, select a compatible, healthy, still-authorized version and matching state. Retain writes made since activation or suspend recovery for reconciliation. If none qualifies, pause only this plugin, keep its draft and offer repair or removal. Keep core startup, navigation and disable controls available. Reclaim unreferenced versions only after checking pins, readers and recovery needs.

The [private catalog](../../../apps/host/src/application/plugins/catalog.ts) checks active plans and referenced script bytes on startup without running a guest. It can restore one verified compatible version with the current permissions and state. It pauses a pinned or incompatible installation with damaged content. A failed external read or a busy Host does not count against the plugin. An operator with access to the original draft can open it from the installation details. The Host checks access again on open. A retry rebuilds from the saved revision and requires the original dependencies and content digest. Review the result and explicitly enable a paused installation.

A rollback cannot undo a push, message or remote job. Use the original command ID, authority and payload for [receipt recovery](../../../apps/host/README.md). Preserve an unknown outcome until resolved. Regenerate a candidate from redacted diagnostics without automatically retrying the effect.

### Routing, recovery and local history

On an unrestricted build, request the [change routes](../../../packages/workbench-ui/src/plugins/change-routes.ts) for an installed version. A file, current diff or structured conversation result supplies an explicit selection. A missing or invalid selection cannot expand to the whole workspace. A staged file review still needs its own confirmation. A panel pin follows the installation and action across compatible updates on this device. A new installation with the same name has a different identity. Opening a panel starts a run. Collapsing it, replacing it or closing its dialog releases the view. The last successful draft preview has an independent lifetime.

The operator can inspect ten recent calls in Details. A confirmed local run can have an unknown remote result. Check that outcome before taking further action. The [diagnostic file](../../../packages/workbench-ui/src/plugins/diagnostics.ts) excludes identities, timestamps, paths, answers and approvals. Settings require an explicit choice. The client reads the current state again and compares the entire file before saving. A rollback shows every field that will change name, disappear or become visible. A change to the reviewed state invalidates the decision.

The Host keeps local run metadata for 30 days after the last update. An indexed pass checks up to 128 records per transaction. It protects live views, the current draft preview, outstanding jobs and unconfirmed external effects. Command receipts and effect records have independent recovery duties. Upgrades from schema 35 start a full retention window for existing runs and leave missing provenance blank.

### Saved data and backups

A confirmed deletion removes values, view preferences and links to recent runs for that installation in every workspace on the Host. Audit and effect receipts have their own retention rules. Portable settings backups omit plugin state. Rolling SQLite upgrade backups can contain older values. The Host can prune eligible backups seven days after a successful upgrade, subject to integrity checks. Copies under your control have their own lifetime.

Keep the latest `plugin-deletions-v1/` directory beside `host.db` during recovery. The [journal](../../../apps/host/src/storage/plugin-erasures.ts) binds a scope digest to the Host ID, installation and erasure scope. The Host catalog address covers all workspaces. Before a deletion or uninstall the Host flushes a pending version and random tag. The same SQLite transaction records the tag and applies the selected change. Commit promotes the marker and rollback discards a new intent. On restart a matching pending tag completes the operation. An older database receives the newer committed deletion before use. Post-deletion writes at the current version survive.

Uninstalling removes the installation across the Host and records its generation and a digest of the operator. The operator can keep private data or delete it across the Host. An older installation stays removed after [recovery](../../../apps/host/src/application/plugins/removal.ts). The Host retires previous grants, approvals, pins and recent run links. A backup taken before the first activation can contain an unused approval. That approval also expires. Review the actions again to reinstall and choose whether to reuse any remaining settings. A later uninstall that keeps data cannot bring back values from before the last deletion. Values written after the backup cannot be recovered from it.

An unresolved intent or damaged record locks the affected data and reports `plugin_deletion_uncertain`. Preserve the database and markers together. To finish an interrupted deletion or uninstall, confirm the same choice again. Never replace the current markers with an older copy. Restoring the entire data directory to a time before the deletion, losing the journal or copying a backup to another Host can defeat replay. External backups and third-party data must be managed separately.

## Implementation and evidence

| Work area | Starting point and required change | Exit test |
| --- | --- | --- |
| Reliable installation | Host Library, Skill Store and SQLite need staging, stable identity, activation records and recovery | Disable a targeted bundle, upgrade it, then fail a later copy at 501 extra files. Reopen after each cut point. Verify ID, targeting, old bytes and history survive. |
| Portable delivery | [Core](../../../packages/core/src/model.ts) owns schemas and negotiation. [Client SDK](../../../packages/client/src/host-client.ts) owns transport and projections. [Workbench](../../../packages/workbench-ui/src/shell/Palette.tsx) owns slots and rendering. | Build the same change ranking as an internal feature and as a plugin. Use an Agent, command palette and phone. Check refusal, missing capabilities, old clients, reconnect and interrupted edits. |
| Extensible runtime | Keep trusted [Host registrations](../../../packages/extensions/src/index.ts) separate. Add a Host action broker, isolated runner and scoped storage. Add draft and invocation operations to CLI and a built-in Skill. | Demonstrate patch review, bounded tests and a confirmed external action. Reject a stale callback, denied export, unauthorized child and duplicate trigger. Stop a stuck runner without losing the Host. |
| Public distribution | Follow the [distribution guide](../engineering/plugin-distribution.md). | Check independent contributors, fixed commits, explicit updates, stale snapshots and removed listings. |

A standalone study with synthetic files verified the TSX → data → callback path, preserving the toggle across recompilation. The ranking showed 2, then 4, then 2 rows. A separate file watcher kept the last valid view through incomplete saves. Both used local fixtures. They establish feasibility only. Host integration, third-party isolation, native delivery and store approval remain open.

Measure first usable preview, save-to-visible latency, Host request count, cold and warm startup, reconnect and resource use across repeated updates. An initial target for small local edits on an already connected client is P95 under 1 second. Report measured results separately from targets. Use the [verification guide](../engineering/verification.md) for product acceptance.

## Open questions

- Which isolation backend can enforce the proposed limits on every supported Host OS, and which targets must remain data-only?
- Which actions and component versions form the first public SDK, and how long should old versions receive compatibility support? Test at least the current and preceding released combinations before removing a contract.
- Which private state migrations can safely accept writes from both versions during the rollback window?
