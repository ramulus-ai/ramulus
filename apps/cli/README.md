# @ramulus/cli

[简体中文](README.zh-CN.md)

[Team preview](../../docs/en/architecture/team-protocol.md) · `host team status` and `host team configure` control local sharing. Use `host team register` to enroll and `host team refresh` to update the device’s Host list. A registered device can use `host team snapshot`, `files`, `command` and `receipt` with explicit team and Host IDs.

## Manage settings, Library resources and conversations

Run `ramulus settings list --search wallpaper` for discovery, `ramulus settings targets --json` for connected windows and `ramulus settings describe appearance.backdrop --target <id>` for available choices. A window ID expires on disconnect. A Workbench Agent uses `current` for its originating turn. A CLI-created turn has no implicit window. Use a matching Host and Workbench with the `settings-v1` feature.

Search the settings directory for a utility or one of its aliases. For example, `ramulus settings list --search ripgrep` locates `system.rg`. Use `ramulus settings doctor` to check rg and jq. The selected Host determines which tools can be installed from Settings.

```sh
ramulus settings get appearance.mode appearance.backdrop browser.defaultZoom --target <id> --json
ramulus settings set appearance.mode=dark appearance.backdrop=botanical appearance.glass.dark=65 --target <id> --dry-run --json
ramulus settings set appearance.mode=dark appearance.backdrop=botanical appearance.glass.dark=65 --target <id> --if-version <version> --json
ramulus settings undo <commandId> --target <id>
ramulus settings reset appearance.glass.dark --target <id>
ramulus settings wallpaper set --file ./forest.jpg --target <id>
ramulus settings manage --input '{"kind":"shortcuts"}' --target <id>
ramulus schema settings manage --json
```

In **Sync & data → CLI and Agent access to settings**, a user can turn off local access or select one paired Host with `operate`. Pairing alone grants no window access. A remote selection lasts for this window, leaves the sync Host unchanged, and prompts here before each write. Remote requests support ordinary Agent-readable preferences and reviewed photos. Browser data, system and management operations stay local. Run the operator CLI on the selected Host.

| Connection | What to expect |
| --- | --- |
| Matching CLI, Host and Workbench | `settings list --target <id> --json` includes allowed current values and their compare tokens. Keep ordinary, browser and desktop edits in separate batches. |
| Older Host or Workbench without `settings-v1` | The command is unavailable or the window is absent. Update the missing component before retrying. |
| Reload, permission loss or Host restore | List targets again, check consent and preview against the new state. Never redirect a pending change to another window. |
| Agent outside the initiating turn | Use the original Workbench conversation. A background task cannot select another window. |

`settings get` reads each requested store once and preserves key order. A single store returns `data.version` as before. Mixed reads report versions and sync details under `data.groups` by store (`preferences`, `browser`, `desktop`). The stores can change independently. A failed group fails the entire read. Preview and apply writes separately for each store.

Device settings may affect other windows that share local storage. Window settings preserve the other windows' active values. A custom photo remains on the receiving device. Agents can only reference an image attached to this turn. The Host stages an operator file in memory for one transfer for up to a minute. Photo replacement and removal have no CLI undo.

Preview ordinary changes before committing. Distinguish `stored` from `effective` and check the scope on each row. A portable setting follows the user's sync policy. If sharing is active, an operator must explicitly allow it with `--allow-sync`. An Agent waits for confirmation in the originating window. Switching the backdrop to `none` preserves the photo. An operator can use `wallpaper clear` to remove it. Ordinary preference undo is limited to the last reversible change by the same actor in that connection, for five minutes. Previewing a reset shows the product default.

Use `settings manage` with typed JSON to select a preset, manage personal themes, set navigation order, edit shortcut bindings, open a specific settings item or review a preference import. A destination marked `workbench` requires the user to complete the action there. Use `settings backup export --secret-stdin --out <file>` for an encrypted Host backup. Provide the passphrase through standard input. Never include it in a command line.

```sh
ramulus library show <entryId> --json
ramulus library target <entryId> --workspace <workspaceId> --executor codex --pin 0 --if-revision 3 --dry-run
ramulus schema library target-batch --json
ramulus library target-batch --input '{"entries":[{"entryId":"lib-a","revision":3}],"workspaceId":"w-demo","executor":"codex","enabled":true}' --dry-run
ramulus library assign <entryId> --workspace <workspaceId> --input '[{"executor":"codex","enabled":true}]' --if-revision 3 --dry-run
ramulus library remove <entryId> --if-revision 3 --dry-run
ramulus library storage --json
ramulus library update <entryId> --input ./patch.json --if-revision <revision> --dry-run
ramulus library revisions <entryId>
ramulus library restore <entryId> --revision <old> --if-revision <current> --dry-run
ramulus library effective --workspace <workspaceId> --executor codex --compare-agent <agentId>
ramulus agent config <agentId> --explain --json
ramulus agent configure <agentId> --fast off --dry-run
ramulus agent configure <agentId> --fast off --if-version <version>
ramulus agent resolve --workspace <workspaceId> --executor codex
ramulus agent workspace-defaults --workspace <workspaceId> --profile reviewer --dry-run
ramulus executors models codex
```

Review IDs, revisions and scope. Commit the same input without `--dry-run` and supply a unique `--command-id`. Removal by name requires a unique match. Use an ID with `--if-revision`. Assignment and removal batches accept up to 200 entries. After an uncertain result, check `receipt get <commandId> --json` and retry only with the original request and ID. Reconcile current state if the receipt has expired.

Ordinary enable preserves pins. Use `--pin 0` to follow the latest revision and workspace `--inherit` to restore the global default. Use matching Host and CLI versions for these semantics and optional revision checks on `pause` and `resume`. In an Agent session compare the adopted revision with `library effective --workspace current --compare-agent current --json`. Only the local operator can inspect `library storage`. Archives outside current history can still support recovery.

If the original window loses a read or preview, the CLI reports `workbench_unavailable` (exit 4). Reconnect that window and review the values again. If a submitted change loses its acknowledgement (exit 6), use `receipt get <commandId> --json` to check the original command before retrying. For a combined plan, check each step separately.

Use `agent defaults forget --scope executor --executor codex --dry-run` to review learned choices across workspaces. This preserves explicit pins. Commit with `--if-version <revision>` after review.

Use `agent resolve --surface` to check one launch. `workbench` includes workspace defaults. `cli` reflects explicit CLI creation. For `delegate`, `graph`, `handoff` and `fork`, pass `--from-agent` to account for a visible source conversation. A fork requires a source. Add `--profile`, `--suite` and `--permission-mode` where supported. `plans` uses the scheduling preference. `plan-cli` exposes the safe CLI fallback. `import` defers the model to native history. Operator-only `companion` and `companion-worker` describe Host defaults without accessing a private conversation. For dependency-sensitive routing inspect the complete graph preview as well.

For a combined change, inspect `ramulus schema settings plan --json`. Supply `window` with a target and key/value items, `assignment` with a workspace, executor, entry IDs and enable flag, or `session` with an Agent ID and effort or Fast.

1. Run `ramulus settings plan --input request.json --json`. A successful preview reports `not_started` for each step in `data.steps`.
2. Check the targets in `data.plan.request` and the affected entries in `data.impact`. An Agent editing its own conversation can take `session.agentId` from `RAMULUS_AGENT_ID`. Review both sync effects when applicable. A `data.windowPreview.sync` value of `local_only` keeps preferences local. A `data.nativeSync` value of `false` means Library Native Sync is off.
3. Save only `data.plan` as `reviewed.json` and run `ramulus settings apply-plan --input reviewed.json --json`. Each group of up to 200 assignments has its own receipt. Reusing the reviewed file checks prior receipts before applying outstanding steps. Stop at a rejected or unresolved receipt.

For a larger operation, use `resources` in place of `assignment`. A plan accepts up to 2,000 entry IDs, splits them into groups of 200 and shows the affected names, target counts and revisions before applying. For example, `{"resources":{"action":"edit","entryIds":["lib-one","lib-two"],"change":{"kind":"group","value":"Design"}}}` changes grouping. Only an operator can edit bulk metadata. For removal use `action: "remove"` and omit `change`. A removal applies to the resource across its targets. Hooks require separate review.

Search visible entries with `library list --search <text>`. Run `library references <entryId>` to see declared dependencies, reverse references and assignment targets. References resolve by resource kind and name within the visible catalog. Use `library metadata <entryId> --input '{"group":"Design","note":null}' --if-revision <revision> --dry-run` to preview moving an entry and clearing its note. The `offHere` and `localOnly` flags require an operator.

Use one resource patch per update. For batches, inspect `schema library target-batch` and limit each request to 200 distinct entries. Keep each receipt. A target can pin a specific revision with `--pin` or follow the latest with `--pin 0`. The scoped preview excludes native file contents. Check `pinnedRevision`, `revision`, `head` and `adoptedRevision` independently. The comparison describes the session snapshot. Earlier sessions without a revision map report `unknown`. A Native Sync timestamp records a managed write. Runtime loading requires independent evidence.

Session configuration preserves unspecified fields. Use `default` for model, effort, role, Suite or built-in selection to clear the corresponding override. Check the returned effect flags for changes that wait for the next turn. An operator can preview Host defaults with `agent defaults set --scope executor --executor codex --model <id> --dry-run`, then pass the reviewed revision via `--if-version`. Account bindings, credentials, pools, software changes and global Library policy use their own operator commands. On exit 6 query the original receipt before considering another attempt.

### Review client and Host actions

`settings list` and `settings describe` link related management actions under `operations`. A single item can include both an Agent action and an operator action. Check each action before calling `settings manage`. Operators supply `--target <id>` and Agents use their current authorized window.

`settings actions [kind] --json` returns each action's input schema and operator boundary. Use `settings controls --group keys --target <id>` to inspect effective chords, overrides, conflicts and defaults. Use `settings controls --group agent` for the current Host's executor IDs. A `keys:<id>` or `agent:<id>` can also be passed as the item to the `open` action.

| Goal | Command or input for `settings manage --target <id> --input` |
| --- | --- |
| Software updates | Use `{"kind":"updates","action":"status"}` first. The separate `check`, `download` and `install` actions require local confirmation. Check the installed version after restarting. |
| Desktop startup, shortcut, update channel | `settings list --target <id> --group desktop`. Review registration in the receiving app. |
| Theme library | `{"kind":"theme-create","palette":"iris","name":"Winter"}`. Use `theme-export` for a share code and `theme-replace` to replace an existing theme while preserving its ID. |
| Keyboard and sidebar | `{"kind":"terminal-keys"}` lists permitted actions. Use `allow: null` for defaults. Use `{"kind":"sidebar","collection":"projects"}` for the current project order. Workspace collections require a project ID as `parent`. Conversation groups use `w:<workspaceId>` or `a:<parentId>`. |
| Sign-in | `{"kind":"account-status"}` reads the window's session state. `{"kind":"sign-in"}` opens the user sign-in dialog after confirmation. Check `account-status` again after completing or cancelling it. |
| Browser notifications | `{"kind":"push-enable"}` requests local permission and verifies the browser subscription. `{"kind":"push-test"}` asks you to confirm the recipient list. The result counts dispatched notifications. Check delivery on the devices separately. |
| Access | Read `sessions`, `identities`, `subscriptions`, `email` or `shares`. Use a window-local reference to request `revoke-session`, `unsubscribe` or `delete-share`. Current-session sign-out remains in the app. |
| Sync | `{"kind":"sync"}` checks the preferences anchor. `cloud-sync` reviews categories and direction. Nightly requires a successful pull before enabling uploads. Review `cloud-run` and `cloud-resolve` separately. For sharing, confirm in the window and supply `--allow-sync`. |
| System access | `{"kind":"permissions"}` reads current grants. The `permission`, `install-web`, `open` and `link` actions can return `persistence: handoff`. Complete the native step, then inspect `followUp`. |

A profile or account change invalidates previous references. Use `agent queue list <id>` before queue edits. The default view omits message text. `agent config <id> --explain` shows pending executor switches and adopted Library versions. `executors models` reports freshness when the Host supplies it. Use `executors diagnose <id>`, `executors references <id> --kind profile|credential|pool`, `executors login-status <sessionId>` or `executors login-cancel <sessionId>` for operator troubleshooting.

### Review account changes

Use `executors bindings resolve --workspace <workspaceId> --executor codex` to see the effective binding and the next inherited source. For a conversation use `agent identity`. `executors bindings set --input <file>`, `executors bindings remove <id>`, `executors pools update <id> --input <file>` and `executors pools remove <id>` accept `--dry-run`. Review affected workspaces, conversations, leases and fallback bindings. Replace `--dry-run` with `--if-version <version>` on the same request. A new review is required after a conflict. Legacy direct commands remain available.

To remove a pool with `policy`, run `executors pools remove <id> --dry-run`, then replace `--dry-run` with `--if-version <version>`. Direct removal returns `409 pool_changed`. For `executors pools create --input <file>`, adding `--command-id account-c-<uuid>` requires `accountLifecycle.poolCreateReceipt` on the selected executor. Creation without an explicit ID remains compatible with older Hosts.

A concurrent edit can return a `command_conflict` with a field comparison. A value may have changed even when the setting remains enabled. Check the current binding, run a new `--dry-run` without the old version or command ID, then confirm only the intended change. If the outcome is unknown, recover the original receipt before starting another edit.

For these four reviewed writes, you can supply `--command-id account-c-<uuid>` or `--command-id c-<uuid>` together with `--if-version`. Keep the same ID, input and version when recovering an uncertain result. The CLI returns the command ID and checks the original receipt if the response is lost. An older Host that cannot provide a protocol 1 preview must be upgraded before review.

For a direct `bindings set` that would replace an existing value, pass the original `updatedAt` from `executors bindings` as `expectedRevision` in the input. Use explicit `null` to create a binding in an empty scope, including after a removal. Without a revision, the Host permits first creation and edits that preserve all saved values. A conflict requires a fresh read and review.

For a native browser or device login, `executors login-start <executor> --method <methodId> [--profile <id>] --json` returns a tracking ID. Use `executors login <executor> --resume <sessionId>` in a private terminal to continue the same interaction. Keep URLs and codes private. Use `login-status` or `login-cancel` with that ID for a redacted state. If the first response is lost, use `executors login-status --executor <id> [--profile <id>]` to recover the pending session ID without starting a new login. A null result only means no pending session was found. Recheck the account after a Host restart.

### Review native Library writes

- Run `library global list` and `library global read <executor>` on the intended Host. For a file replacement use `library global write <executor> --file <path> --dry-run`. For the managed block use `library global block <executor> --dry-run`. Apply the identical request with `--if-version <version>` in place of `--dry-run`. A change to either the file or the reviewed block invalidates approval.
- For a project, use `library files block <workspace> --executor codex --file AGENTS.md --dry-run` and pass the reviewed version on commit. The Host checks its native file policy. Use `library assets` to locate commands, rules and missing exported variable references. `schema library asset` describes single-item edits.
- Inspect a Hook with `library show` before enabling its target. Supply the exact reviewed `--if-revision`. Restore an old script to a new revision before approving it. Never enable a Hook by guessing the current revision.
- Use `library package probe`, `package export`, `package import`, `plugin probe`, `skill preview`, `native import-batch` and `project import` for explicit source operations. For MCP use `library mcp market`, `project mcp-preview`, `mcp preinstall`, `mcp authorize` and `mcp cancel <entryId> --flow-id <flowId>`. A connector key is accepted only via `library connector key --input -`. Keep sign-in URLs private.

### Check identity, plugin updates and recovery

The following commands require the operator. Pass the Host's exact version back on a reviewed write.

```sh
ramulus library consumers <entryId> --json
ramulus library plugin update <name> --dry-run --json
ramulus library plugin update <name> --if-version <version> --json
ramulus library mcp tools <entryId> --json
ramulus library mcp tools <entryId> --input '{"disable":["example"]}' --dry-run --json
ramulus agent identity <agentId> --json
ramulus agent account <agentId> --member <memberId> --dry-run --json
ramulus agent account <agentId> --member <memberId> --if-version <version> --json
ramulus settings import-chats --source claude --workspace <workspaceId> --file ./chats.json --dry-run
ramulus settings backup restore --file ./backup --secret-stdin --dry-run --json
```

- `library consumers` separates session captures from Companion bindings and eligible schedules. A disabled schedule can have an assignment. A deleted entry can still have recorded consumers. In an Agent session use the scoped `library effective` comparison.
- Preview installation with `library plugin import <source> --names <name> --dry-run`. For `on`, `off`, `update` and `rm`, check affected targets, local edits and Hook approvals. Older installations may lack a file baseline. Preserve local work before opting into `--replace-local` on a reviewed update or removal. A change to the files, source or targets requires a new review.
- Use `library mcp on <id> --here` or `--global` to resume just one scope. Without flags, `on` still clears both pauses. `off` defaults to global pause. Use `off --here` for this machine alone. A pending connector login keeps the previous assignments until authorization succeeds.
- Preview connector assignments with `library connector connect --input '{"targets":[],"companionTarget":"none"}' --dry-run`. Omitting targets selects Host defaults. An empty array adds no executor targets and keeps existing assignments. To replace only global targets, include `replaceGlobalTargets:true` and an explicit list of global targets. Companion assignment defaults to `host_shared`. Use `companion_scoped` with `companionId` for one Companion or `none` to skip binding. Omit `--dry-run` to start authorization. Use `library connector key --input -` for an API key supplied in private JSON on stdin.
- Check `library connector status` first. Use `library connector refresh gmail slack` for a new check. Reauthorize on `needs_auth`. A pending reconnect cannot be verified from the old account's status. Match the flow ID and entry ID. `library connector disconnect` keeps the disabled entry. Add `--remove-entry` only to remove it.
- Apply a tool selection with `--if-revision <revision>` in place of `--dry-run`. The local policy and cached inventory are separate. An unknown inventory stays unknown until an explicit `library mcp check <entryId>`. For either `library mcp` or `library connector` use `login-status <entryId> --flow-id <id>` or `cancel <entryId> --flow-id <id>`. Keep the authorization URL in the operator's session and sign in again if the server changes.
- `agent identity` reports the configured source, inheritance and current lease without acquiring a lease. Preview inheritance with `agent configure <agentId> --account-input default --dry-run`. Check the lease after switching. An exhausted pool requires recovery or another authorized selection.
- `agent config --explain` shows the saved preference in `stored.effort`. When available, `observedTurn.effortDelivery` distinguishes the request (`requested`), the adapter setting (`sent`) and its native readback (`reported`). Check `update` for subsequent steps. Only `observedTurn.model.effort` conveys a native turn observation. A missing observation leaves the inference level unconfirmed.
- For `executors switch-account` and `executors logout`, [review the login location](#switch-or-sign-out-of-a-native-account) before writing. A pinned account must match the active identity.
- Import preview parses the file without creating sessions. For a backup, provide the passphrase on stdin to verify the archive and inspect the affected data. Without the passphrase only the file size and mode are available. Replace `--dry-run` with `--if-version <version>` and supply the same archive, mode and passphrase to restore. Verify the resulting data before repeating an interrupted restore.

## Plugins

The top-level `plugin` commands are experimental in Nightly, development and private preview builds. Use `ramulus-nightly plugin list` with a Nightly Host. The selected Host determines which actions are available. Stable and Beta keep `library plugin` for managing native Agent bundles.

A Host has one catalog across workspaces, filtered by caller. Operators can run `ramulus plugin list` and manage drafts without an active workspace. `--workspace <id>` sets the execution context for reads, effects and grants. It does not create a second installation. Native Agent packages use `ramulus library plugin`.

In Companion Main, find the authorized project with `workspace list --json`, then run `plugin tools --workspace <id> --json`. Reads can infer a single available workspace from the Host snapshot. Writes and invocations require an explicit ID. Workers may inspect only the `workspaceRef.workspaceId` shown by `companion worker status <workerId> --json`. The private Companion directory is never a default target.

To connect to the running [Mac plugin preview](../../docs/en/engineering/plugin-distribution.md#local-mac-app) from another terminal, set `RAMULUS_HOME` to the preview’s absolute data directory and `RAMULUS_HOST_PORT=15323` for that command. This targets the preview without transferring ownership to another Host.

Use `ramulus plugin tools --workspace <id>` to discover Agent-callable actions with generation-bound command payloads, or `ramulus plugin list --workspace <id>` to list the installations visible to this caller on the Host. Run `ramulus plugin describe <installation> <action> --workspace <id>` before invoking an action with `--generation` and `--input`. For example, `ramulus plugin invoke builtin-changes-ranking count --generation 1 --input '{"staged":true}' --workspace <id>` counts staged paths on a fresh installation. Follow the returned run ID with `ramulus plugin inspect <run> --workspace <id>`. After disabling or restoring a version, read the generation again. A `not_found` response can also mean that the current session has no access. Check the workspace and available actions. Keep the original command ID to recover an unknown outcome.

Agents can query the authoring SDK from the same Host with `ramulus plugin sdk`. Use `ramulus plugin sdk search tab` to find a Workbench tab or workspace method, `ramulus plugin sdk describe workspace.changes` for its exact signature and required capability, and `ramulus plugin sdk examples project` for a safe wrapper around an operation already registered on the Host. Each result includes live entry, feature and capability availability. Discovery explains what can be authored and does not grant execution permission. Add `--json` when an Agent needs the stable machine envelope.

Run `ramulus library plugin update <name> --dry-run --json` and inspect `data.changes`. Pass the returned `data.version` to the same command with `--if-version <version>` in place of `--dry-run`. Use `rm` for removal. Add `--replace-local` only to confirm losing the local edits listed in that review. If a version conflicts, request another preview. A changed Hook package needs fresh approval even if its command did not change. An applied result with `data.delivery` means Skill files still need to sync. Check the files for local edits and write permissions before the next Host restart. Keep the receipt for removals because the plugin will no longer be listed.

`ramulus library plugin list` reports a recovered version, a package paused for repair or an outstanding delivery. Use `library plugin update <name>` with the original source to repair a paused bundle. Check local edits before syncing, then enable the repaired package explicitly.

Use `plugin draft create --title <title>`, then `plugin draft checkpoint <draft> --base-revision 0 --file - --path plugin.ts` to send UTF-8 source on stdin. Repeat `--file` and the matching `--path` for a multi-file save. Specify the workspace ID for Agent writes and runtime operations. `plugin check <draft>` reports the actual build phase and the latest successful revision. Use `plugin preview <draft> --revision <n> --sample` before `plugin propose <draft> --revision <n> --action <id>`. The CLI binds the proposal to that exact ready revision. To pin the build explicitly, supply `--digest` with its `previewDigest`. An operator confirms the exact build in the Workbench. An interrupted write is reconciled with `receipt get <command-id>`.

Use a single TS or TSX file or a directory rooted at `plugin.ts` or `plugin.tsx`. The whole revision can contain up to 32 files, 256 KiB each and 2 MiB total. A checkpoint updates the draft. Installation, system trust and Agent access are separate decisions.

If a package contains both isolated actions or a view and an inline system tool factory, `plugin check` points to that factory. Export it as the default function of `host.ts` and load it with `() => import("./host")`. JSON callers receive `incompatible_contract` with the optional `split_host` hint. A system-only package can keep its factory inline.

For a successful text preview that meets the low-risk quick-keep rules, an operator can use `plugin keep <draft> --revision <n> --digest <sha256> --action <id> --run <runId> --confirm`. For a reviewed package with one or more actions, `plugin install <draft> --revision <n> --digest <sha256> --action <id> --confirm` creates the proposal, rechecks its exact scope, prepares the installation and activates it. The response includes the proposal and preparation command IDs. If a later response is lost, recover that command receipt before taking another action.

For a registered operation, run `plugin describe <installation> <action> --workspace <id> --json` locally. Review the directory, program and fixed arguments or network destination in `operation`. To approve that exact target once, use the returned `next` arguments for `plugin operation run <installation> <action> --generation <n> --digest <sha256> --handle <handle> --workspace <id> --confirm --wait`. Only the local operator can confirm. A ticket expires after two minutes. Review again after expiry or a target change. If the result is unknown, check the original command receipt before taking further action.

Review the version, runtime and permissions with `ramulus --host local plugin describe <installation> <action> --workspace <id> --json`. Copy `data.systemAccess.binding` from that review into `ramulus --host local plugin host trust <installation> <action> --workspace <id> --binding <binding> --confirm`. Repeat `--agent <agent-id>` for the complete list of local Agents allowed to call this action. Omitting it clears this action’s list. Other actions retain their grants. Services accept no Agents. To revoke trust and all Agent grants for this version in the workspace, review again and use the fresh binding with `--revoke --confirm`. A change to the version, runtime group or grants invalidates the previous binding.

Give `--confirm` exactly once. For a change to saved data or trusted system access that requires an additional review, `plugin install` stops before preparation and returns `review_required`. Review the draft in Workbench Plugins. If a local write returns exit code 6, use the suggested receipt command on the original Host before retrying.

Only a local operator can manage a trusted service. Use `plugin describe <installation> <service> --workspace <id>` to check the current version and access. Add `--workspace <id>` to the commands below. A start receipt identifies the run. Read its current state, Bun PID and last activity with `describe`. Confirm shutdown with `plugin inspect <run>`. If delivery is uncertain, recover the original receipt first.

```sh
ramulus plugin service start <installation> <service> --generation <n> --seconds 300 --workspace <id> --confirm
ramulus plugin service stop <installation> <service> --generation <n> --run <run> --workspace <id> --confirm
```

When a service has an unknown outcome, confirm the old process stopped and check its resources. Run `plugin service reconcile <installation> <service> --generation <n> --run <serviceIssueRunId> --workspace <id> --confirm` to clear the restart guard. The recorded outcome stays unknown. After an update, pass the current generation and the original unresolved run ID from the service description.

On a local Host advertising `draft-watch`, run `plugin draft watch <draft> --base-revision <n> --workspace <id> --path plugin.tsx --path src/limit.ts --seconds 300 --json`. Use 1–32 explicit JS, TS, TSX or JSON package paths. The command creates a private folder under the local CLI home and copies only the selected saved files. The first JSON line on stderr reports `directory`. Edit there. Each saved event reports the accepted revision and command ID. Stdout carries the final envelope. Stop with Ctrl+C or wait 1–1800 seconds (default 300). Keep any unsaved edits when resolving conflicts. The private folder stays on disk until you remove it. Missing files never imply deletion. Use an explicit checkpoint to delete. On systems without safe file opening, older Hosts and remote targets use explicit checkpoints.

The watcher checks the complete source manifest, Host identity and data epoch before uploading and again on commit. A replacement during a read gets at most three rescans. A deadline waits for the active checkpoint and scans once more. Interrupting during upload preserves unsaved files. An uncertain command still needs its original receipt.

Use `plugin draft history <draft> --json` for the last five build attempts, newest first. Each attempt records the observed stages, Host times and any checkpoint counts. Retrying a revision adds an attempt. An empty list means no recorded builds. If the Host lacks history support, use `plugin check <draft>`.

Find earlier work with `plugin draft list`. Use `plugin draft revision <draft> --revision <n>` to see the file map. Add `--path plugin.ts` to read just that saved source. Use `plugin draft fork <draft> --revision <n> --title <title>` before editing an older version. The new draft has its own ID and requires separate approval.

As the operator, run `plugin draft fork <installation> --installed --title <title>` to copy the source of the current installation. Use either `--installed` or `--revision`. No source is copied if the installation changed or its original source is inaccessible.

With `private-source-bundle`, an operator can transfer a saved revision offline. Choose a new private path. A source ZIP preserves relative paths and its filename can suggest a title. To preserve the exact draft title, use `example.json` for both commands. Only JSON accepts `--file -` on import.

Import the original uncompressed Ramulus source ZIP directly. Set `--digest` to the full `data.sourceDigest` returned by the export. Both commands require `--confirm`.

```sh
ramulus plugin draft export <draft> --revision <n> --workspace <id> --confirm --file example.zip --json
ramulus plugin draft import --file example.zip --digest <sourceDigest> --workspace <id> --confirm
```

The import creates revision 1 of a new draft. Review its sample and approve installation separately. To bring back edited files, select the source file or folder in the Workbench. Export publishes nothing. Check for private content and confirm redistribution rights before sharing.

To prepare a Git patch without a local fork, use a ready draft and choose the published community snapshot. Only the operator can export it. The first command creates a new entry. The second updates an existing ID, keeping the original attribution and license.

```sh
ramulus plugin draft export <draft> --revision <n> --workspace <id> --confirm \
  --community sample --summary "Count staged files" --attribution "Example Team" \
  --license MIT --published --file new.patch --json
ramulus plugin draft export <draft> --revision <n> --workspace <id> --confirm \
  --community sample --update --published --file update.patch --json
```

`--published` reads the public catalog at the indexed commit and, for an update, the selected source. The draft stays private. Check `data.baseCommit`, changed files and `data.systemAccess` before applying the patch to a clean fork. Disclose full system access in your PR. If the ID is taken, choose another or review the existing entry before updating it. When offline, replace `--published` with `--catalog ./community-plugins/catalog.json`. The two flags are mutually exclusive. Use a new output path. If the draft, catalog or fork changes, review again and regenerate the patch.

For a new community contribution, start with a ready local draft whose preview matches the saved revision. The following operator command saves a submission ZIP for a fork. It includes catalog data and cannot be imported as a draft. It leaves the selected catalog unchanged and contacts no publication service.

```sh
ramulus plugin draft export <draft> --revision <n> --workspace <id> --confirm \
  --file sample.zip --community sample --summary "Count staged files" \
  --attribution "Example Team" --license MIT --catalog ./community-plugins/catalog.json
```

Use the license and attribution that apply to your code. With `--catalog`, extract into that same fork after checking it has not changed. Duplicate IDs are rejected. Without it, merge the single entry from `catalog.entry.json` into the existing `catalog.json` and leave the fragment out of your PR. Review all files and rights before sharing. [Contribution guide](../../docs/en/engineering/plugin-distribution.md#community-contributions-and-updates).

To update an existing community plugin, start from a clean fork and a ready local author draft. Use the existing ID. The CLI reads its credit from the catalog and compares the draft with the matching file or directory under `plugins/`. It writes a new patch outside the checkout and lists the affected paths.

```sh
ramulus plugin draft export <draft> --revision <n> --confirm \
  --community sample --update --catalog ./community-plugins/catalog.json --file sample.patch
git -C community-plugins apply --check ../sample.patch
git -C community-plugins apply ../sample.patch
git -C community-plugins status --short
```

Review added files as well as edits and removals. Keep both the ID and credit stable. If the source has moved, regenerate the patch from the current checkout. No code is pushed or executed.

Source import and export require the operator. Use the [GitHub contribution workflow](../../docs/en/engineering/plugin-distribution.md) to share a reviewed copy. To call a `host.full` tool, first review its exact installation and generation on the Host. A native Agent needs its own grant.

Use the returned `next` arguments for discovery and follow-up. `plugin invoke … --wait` observes the admitted run for up to 30 seconds. On timeout or disconnect, use `plugin inspect <runId>` for the same run. Do not submit another invocation to collect a result. An operator can share eligible ordinary actions separately with local Agents. Service starts and registered checks require the local Workbench.

Check `plugin capabilities` and the action’s `slots` first. On a qualified Host a private script can require the operator to choose a staged file or authorize private settings. An Agent can exercise the synthetic example and request a proposal. Leave file selection, write approval and the operator’s private values in the Workbench. Run metadata after restart may have a terminal `patchStatus` even when the private frame has expired.

### Review community plugins and keep private backups

Local drafts work without GitHub. Run these optional commands as the local operator on a Host that offers the feature. If the CLI defaults to a peer, append `--host local` to each command. No workspace is needed.

```sh
ramulus plugin community list
ramulus plugin community list --refresh
ramulus plugin community review change-note
ramulus plugin community import <handle> --digest <sourceDigest> --confirm
```

`list` reads the local index. `--refresh` checks the separate community repository on GitHub. Review can fetch the selected source. For offline use, add `--bundled` to both list and review on a Host with bundled sources. Check the author, license, permissions and files before using the time-limited import command from the review. Import creates a private draft and starts an isolated preview with sample data. Installation requires separate approval.

For `change-note`, run `ramulus plugin check <draft> --json` after import. Wait for `ready` and check that `previewRevision` matches `revision`. Read the sample with `ramulus plugin inspect <runId> --workspace plugin-home`. If you approve it, run `ramulus plugin install <draft> --revision <revision> --action note --digest <previewDigest> --confirm`. Import checks the source digest. Installation checks the preview digest for that revision. If the Host requires a separate review of saved data or system access, open the draft in Workbench Plugins. For runs invoked in a project, inspect them with that workspace ID.

A Host restart keeps the saved revision and run status. The sample output lives only in the session. If the old run has no output, use `ramulus plugin preview <draft> --revision <revision> --sample --action note` and inspect the new run ID. This step uses sample data and leaves the installation unchanged.

To check updates, run `ramulus plugin community updates`. It lists your own linked drafts against the local index. Add `--refresh` to check GitHub. Only `ramulus plugin community compare <draft>` may download the selected update. Review the changed files, action permissions and source commit. Use the exact command it prints before it expires.

- `community apply` saves a new draft revision and starts a sample preview. The installed version stays active until you approve an upgrade.
- If the update would overwrite an edit or fails to compile during review, use the printed `community import` command to keep a separate draft. If the draft changes, compare again. A withdrawn entry leaves your copies intact.

For private backups, sign in to GitHub CLI on the Host. Bind an existing private repository you own, or use `ramulus plugin sync create <owner> --confirm` to create a private `ramulus-plugins` repository. Binding uploads nothing. Repository collaborators can read any source you upload. The `repos` command prints the selected account and commands for that page. If the complete first page has no dedicated repository, it also shows how to create one. Use absolute paths for any `GH_CONFIG_DIR` or `XDG_CONFIG_HOME` set on the Host.

```sh
ramulus plugin sync repos
ramulus plugin sync bind <owner/repo> --confirm
ramulus plugin sync status
ramulus plugin sync review <draft>
ramulus plugin sync apply <handle> --binding <binding-id> --confirm
```

`status` reads only the Host. Review up to eight drafts together. Check the account, branch, paths and changes before applying the review within two minutes. If the copies conflict, both stay intact. To recover a copy on another Host, bind the same private repository there and run `ramulus plugin sync history`. Follow the printed `sync restore <plugin> <commit>` command to preview, then confirm with the new `sync apply` command. Restore creates a separate draft without installing it.

Use `ramulus plugin sync stop <draft> --binding <binding-id> --confirm` for one draft or `ramulus plugin sync disconnect --binding <binding-id> --confirm` for the whole Host. Both keep local and remote copies. If a write returns exit code 6, check `ramulus receipt get <command-id> --json` and the repository history before writing again.

### Run an action after a Plan succeeds

Check for `schedule-success-v1` with `plugin capabilities` on the local Host. Choose an enabled Plan in the same workspace. In this example, `PLAN` and `WS` are its IDs. The review prints the complete approval command. Check its trigger, version, input, run limit, deadline and any subscription it would replace. Use the returned handle and request digest within two minutes. The list supplies the authorization and latest plugin run IDs.

```sh
ramulus plugin automation review "$PLAN" builtin-changes-ranking count --workspace "$WS" --input '{"staged":true}' --runs 3 --hours 24
ramulus plugin automation approve "$HANDLE" --workspace "$WS" --digest "$REQUEST_DIGEST" --confirm
ramulus plugin automation list --workspace "$WS"
ramulus plugin inspect "$RUN" --workspace "$WS"
ramulus plugin automation revoke "$AUTHORIZATION" --workspace "$WS"
```

The operator can approve one action per Plan, for 1–24 runs and 1–168 hours. An automatic success can start it once. Manual runs and occurrences scheduled before approval do not count. The subscription pauses on a Host restart or a change to the Plan or plugin generation. Review again to resume. Removing the Plan or uninstalling the plugin removes the subscription. Revocation leaves the Plan intact. These four commands are unavailable to Agents.

## Run after successful local turns

On a local Host with `turn-end-v1`, set `AGENT` to the intended top-level Agent ID. Review the exact plugin version, input, run limit and expiry. A new approval replaces that Agent’s previous subscription. Only successful local interactive turns started after approval qualify. The action reads workspace change metadata and receives no conversation content. A restart pauses the subscription.

```sh
ramulus plugin hook review "$AGENT" builtin-changes-ranking count --workspace "$WS" --input '{"staged":true}' --runs 2 --hours 1
ramulus plugin hook approve "$HANDLE" --workspace "$WS" --digest "$REQUEST_DIGEST" --confirm
ramulus plugin hook list --workspace "$WS"
ramulus plugin hook revoke "$AUTHORIZATION" --workspace "$WS"
```

Optionally add `--hook <entry>` during review to require an enabled Library turn-end hook already adopted by this Agent. Changing that entry pauses the action. The plugin cannot start a native command through this option.

## Create and expand Worktrees

Use `ramulus worktree create <branch> --json` for an ordinary full checkout, even from a sparse source. Choose an existing ref with `--from <ref>` or check out an existing branch with `--existing-branch`. For example, `--from origin/main` uses the locally available remote-tracking ref. Creation keeps the project’s usual bootstrap policy.

### Experimental Worktree tools

Each option applies only to the requested operation. Ordinary creation and listing skip remote refresh, scope planning, readiness assessment and dependency preparation. To explicitly refresh the default base, use `--from-default` on a new branch without `--from`. A failed branch read or fetch stops creation.

Run `ramulus worktree readiness [workspaceId] --json` for a local assessment. Choose `--file <path>` for one tracked file or repeat `--package <importer>` for pnpm projects. Use `--refresh` to also query GitHub and check the merge against the locally available base. This does not fetch branches, change the checkout, install dependencies or run tests.

Read each `data.readiness` entry independently. `minimumUsable` checks source availability, `complete` measures tracked coverage at HEAD and `searchable` indicates whether local search is sufficient. `developmentReady` highlights setup blockers and `prReady` checks local changes, the saved base and the committed diff. An exit code of zero means the assessment ran. Each entry includes a reason `code` and a `status` of `ready`, `partial`, `blocked`, `needs_check` or `unknown`. A pending test, review or CI check still needs independent verification.

Preview a large checkout with `ramulus worktree sparse plan <workspaceId> --package @example/web --path scripts --from main --json`. For a directory-only preview, use `--path src/api` alone with the chosen ref. Review `data.commit` and `data.paths`. To use that exact revision, run `ramulus worktree create <branch> --workspace <workspaceId> --from <data.commit> --sparse-package @example/web --sparse-path scripts --no-bootstrap --json`. On creation, `--path` sets the destination. Repeat `--sparse-package` or `--sparse-path` to extend the selection.

With `--new-worktree`, `worktree transfer`, `agent delegate` and `agent handoff` also accept the sparse selectors and `--no-bootstrap`. Set the Git revision with `--from` for transfer and `--base-ref` for delegation or handoff. On the two Agent commands, `--from` identifies the source Agent.

Use `worktree sparse inspect` to read the current scope and `worktree sparse add --package <name>` to expand it. `worktree sparse set --path <dir>` replaces the directory list. Repeat the flag for every directory to keep. `worktree sparse set --full` restores the full checkout.

#### Recover a missing file or package

To explicitly prepare a pnpm project, select the package that imports the dependency. For example, if `apps/web` imports `@example/ui`, run the following command.

```sh
ramulus worktree ensure --package apps/web --prepare --json
```

The CLI adds missing package directories and prepares dependencies offline at the checked revision. When `data.ready` is true, run the original test or build. Otherwise inspect `data.reason` or `data.issues` and preserve local changes. The default target is `RAMULUS_WORKSPACE_ID` even after changing directories. From the parent chat, pass the new Workspace ID after `ensure`.

Package results include the resolved importer directories in `data.targets` and the observed checkout mode in `data.checkoutMode` (`full` or `sparse`). A sparse checkout can be ready for a package check while local search misses other packages. For skipped files, supplement local search with `git --no-lazy-fetch grep --cached -nIF -e "$QUERY" --` from the root. Give local edits and deletions precedence over index matches.

For sources only, omit `--prepare`. For one file, use `ramulus worktree ensure [workspaceId] --file <path> --json`. A tracked regular file already on disk succeeds in a full or sparse checkout. Only a verified exclusion adds the parent directory. Local deletions stay untouched. Neither source-only form installs dependencies. `data.addedPaths` lists new directories.

`data.readyFor` is `source` after a successful file or source-only check, `package_check` after successful preparation and `null` when blocked. Package source checks verify directories and manifests. Run the actual checks to verify development and PR requirements.

With `--prepare`, an explicit `--command-id <id>` identifies preparation. If expansion is needed, it uses `<id>-expand` and has its own receipt. A combined result includes `data.expansionCommandId` when expansion occurred. If preparation fails after expansion, keep `error.detail.expansionReceipt`. On `worktree_verification_incomplete`, recheck the file or links using the accepted receipt in `error.detail`. On exit 6, run `ramulus receipt get <command-id> --json` with `error.commandId` before retrying.

To check one missing file, run `ramulus worktree sparse inspect <workspaceId> --file <path> --json`. For `excluded`, review `data.directory` and use `ramulus worktree sparse add <workspaceId> --file <path> --from <data.commit> --json`. Use a repository-relative path and the full commit. Repeat the original test after the file appears.

#### Prepare pnpm dependencies

The read-only command `ramulus worktree deps check [workspaceId] --package @example/web --json` reports inputs and local links. It cannot verify third-party packages.

For a package already in scope, authorized Agents can also run `ramulus worktree deps prepare [workspaceId] --package @example/web [--from <full-commit>] --json`. Use `--from` to require a specific commit or omit it to pin the current one. Both commands use the same offline preparation.

Only a fresh install runs pnpm, offline from the local store with a frozen lockfile and scripts disabled. For an existing isolated pnpm 10 installation, the same command can restore missing symlinks for direct workspace and third-party dependencies. Repair requires a matching installed lockfile and verifies all paths and targets on disk first. It preserves files and links without starting pnpm or a terminal, accessing the network or running scripts.

Read the JSON even on exit 0. If `data.status` is `review_required`, inspect `data.reason` and preserve existing modules. `data.preparation` is `reused` if checks passed without changes or `prepared` after a verified install or repair. Only a successful repair includes `data.repairedLinks`, the number of links restored. After either success, rerun the importing package’s test or build. On exit 6, recover the original receipt before retrying.

Only an operator can start a regular install with `ramulus worktree deps install <workspaceId> --package @example/web --from <full-commit> [--offline] [--ignore-scripts] --json`. Review `data.install.command` from the check first. The install may download packages and run scripts. It leaves bootstrap trust unchanged. Use `ramulus terminal wait <terminalId> --exit --json` to verify `data.exited` is true and `data.exitCode` is zero, then recheck links and run the package test.

### Check the PR target

`ramulus git pr status [workspaceId] --json` reports the suggested GitHub branch in `data.defaultBaseBranch`. A checkout from `origin/main` targets `main`. A local parent branch keeps its name. If the checkout revision identifies no unique branch, the default and Compare link are null. Supply `--base <branch>` to `ramulus git pr create` in that case. Otherwise the command returns `git_pr_base_required` before pushing. Verify the committed diff, local edits, CI and reviews separately.

`git pr status --refresh` refreshes the repository list of up to 100 PRs. If `data.pr` is null and `data.ghMessage` is set, the result is inconclusive. Only the experimental `worktree readiness --refresh` requests a separate branch lookup with commit IDs.

## Continue a session

Run `ramulus agent compact [agentId] [--instructions <text>]` to compact context. The target defaults to `RAMULUS_AGENT_ID`. A running Agent receives a queued receipt. To continue after compaction, queue one next step with `ramulus agent send <agentId> --mode queue --text "<next step>"`, check both receipts and end the current turn. An idle Agent compacts immediately. To continue in a new session, use `ramulus agent handoff --workspace <workspaceId> --summary "<goal and next step>"` without `--target`.

## Start with a summary

```sh
ramulus status
ramulus worktree ps --since 1d
ramulus agent list --workspace current --limit 5
ramulus agent delegate --help --full
```

`worktree ps` shows up to ten worktrees in one repository on the selected Host. The time filter uses workspace creation and unarchived Agent updates, retaining active work and pending attention. Use `--workspace branch:main` with `agent list` or `worktree ps` for a unique match. Choose a remote workspace explicitly.

Use text for quick checks and `--full` for details. Scripts keep the original `--json` result by default. Commands advertising `summaryVersion: 2` support `--json --output-version 2` or the process variable `RAMULUS_CLI_OUTPUT_VERSION=2`. Check for `viewVersion: 2` before consuming a summary. Check `total`, `truncated` and `omittedAttention` on summary lists. Use `--full --json` for all fields and the original list scope when no limit was specified. Files, patches and exports retain their original format.

Keep the original command ID after a write. Never repeat a write to change its output format. See [following a task](../../docs/site/en/guides/orchestration.md) for the different IDs.

Use `ramulus worktree link <workspaceId> --agent <agentId>` to associate a session with another checkout of the same project and repository. Use `ramulus worktree link <workspaceId> --clear` to remove the link. The session keeps its working directory.

### Compatibility notes

Use `ramulus commands agent --json` to check available views. In a bound session, `ramulus agent delegate "Review the changes" --permission-mode read-only --wait` inherits the workspace and parent. Pass `--executor` when there is no parent. If a Suite requires a role, include `--profile`. Inline waiting requires a version that advertises it. For scripts, `--output-version 1` overrides a process-wide summary preference. Use `-q` for IDs on supported lists. Check the scope before using those IDs in a pipeline.

In a bound Agent session, asynchronous `agent delegate` and `assignment apply` request follow-up on reports and local blocking questions. Use `--no-wake` for cards only, or `--wait` to read results inline without requesting another turn. A later `assignment wait` leaves that choice unchanged. For a busy parent, progress stays queued while final reports, blockers and questions prefer native steering.

When you send to your own worker, `agent send` without a mode prefers native steering while the worker is running. Use `--mode queue` to wait for the next turn or `--mode steer` to require steering during a turn. Self sends and ordinary sends default to the queue. Older Hosts may ignore these preferences. `agent reply` records the answer and tries to reach the local worker. A `followUpId` identifies the saved entry. Check `agent queue list <agentId>` and `agent read <agentId>` before resending anything with uncertain delivery.

For same-Host launches, omit `--permission-mode` on `agent create` or `agent delegate`, or omit both `permissionMode` and `permission` on an `assignment apply` node, to use the target workspace’s saved defaults. The Cautious, Smooth daily and Full autopilot presets start at `ask`, `auto` and `full` respectively. Explicit `auto` remains a choice. Caller limits, read-only roles, Host policy and native support still apply. An outstanding Full access confirmation reduces an implicit request to `ask` or a supported lower mode. Cross-Host delegation retains its capped `auto` fallback.

Older CLIs that send `auto` explicitly keep that behavior. Older Hosts can reject an omitted creation mode or default delegated and batch work to `auto`. Specify a supported mode for mixed versions. The CLI does not retry a rejection with a different mode.

Unknown options now fail with exit code 2. Use `library target --global` to request a global change outside a bound workspace. Give `agent reports` one ID per invocation or use a coordination filter. Read `skills get <name>` for the entry alone, `--ref <file.md>` for a specific reference or `--full` for the complete guide.

`ramulus context` and `ramulus agent context` show the current delegation depth. Use `ramulus graph tree --full` for the full tree. Its `--depth` option limits only the layers shown in that query.

Run `ramulus host status --json` to observe the local service. For a safe zero-interruption restart while Agents are active, run `ramulus host restart --when-idle` (or `--cancel-deferred` to cancel). For an immediate reviewed service change, run `ramulus host review <start|stop|restart>` and inspect the target. Confirm it with `ramulus host apply <review-id>`. Query progress or recover a lost acknowledgement with `ramulus host original <review-id> --json`.

These commands use the local product home's supervisor. They can inspect a separately started Host and change only an instance the supervisor owns. Explicit stop keeps automatic Desktop startup suppressed across application restarts.

The Ramulus CLI uses the Client SDK for Host operations.

| Command from the repository    | Result                                                                           |
| ------------------------------ | -------------------------------------------------------------------------------- |
| `pnpm ramulus status [--json]` | Show the selected Host and its authorized data. JSON includes the workspace IDs. |
| `pnpm ramulus agents`          | List executors and their readiness on the selected Host.                         |
| `pnpm ramulus projects`        | Show the selected Host's Project, Workspace and Agent tree.                      |
| `pnpm ramulus extensions`      | Show the selected Host's registered extensions and readiness.                    |
| `pnpm ramulus host pair`       | Create Web/H5 links, skipping failed Tailscale HTTPS routes.                 |
| `pnpm ramulus voice status`    | Show the Host's speech provider, active model, and vocabulary count.              |
| `pnpm ramulus voice terms`     | List or maintain the Host speech vocabulary.                                    |

For the local Host, set `RAMULUS_HOST_URL` to its loopback HTTP or HTTPS origin when using a custom port. Set `RAMULUS_HOME` (`~/.ramulus` by default) to the same home as the Host so the CLI can read its local token.

Nightly builds use the separate `ramulus-nightly` command, the `~/.ramulus-nightly` product home, its own `spaces/` directory and loopback port `24784`. Set `RAMULUS_HOME` to the same product home when invoking the Host and CLI so they share the local token and service state. The installed Computer command is `ramulus-computer-nightly`; its bundled executable remains `ramulus-computer`. Stable and Beta continue to use `ramulus` and `4317` and install `ramulus-computer`.

## Cloud dictation

Run `ramulus voice status` to check the selected provider. In operator mode, `ramulus voice cloud test` sends 400 ms of silence to the configured provider using the key in the Host vault. Use `--preset` to choose a configured service for this probe. A successful connection still requires a separate check with speech to confirm transcription.

## Voice vocabulary

Use `ramulus voice terms` to inspect the vocabulary used by the selected Host. Add, remove, clear, or restore terms with `ramulus voice terms add <term> [--alias <list>] [--pronunciation <text>]`, `ramulus voice terms remove <term>`, `ramulus voice terms clear`, and `ramulus voice terms reset`. Repeat `--alias` or separate misheard phrases with commas. For example, `ramulus voice terms add WebSocket --alias "web sock" --alias "web sockets"` maps both phrases to `WebSocket`. These commands are operator-only. Pinned Agent Mode cannot read or modify Host voice settings. The vocabulary is consumed by Host speech recognition and normalization before the transcript is delivered to an Agent.

## Scheduled Plans

Use `ramulus plan forecast --workspace <id> --cadence daily --hour 9 --timezone Asia/Singapore` to preview the next three runs. The supported cadences are `hourly`, `daily`, `weekdays` and `weekly`. Use `ramulus plan run <id>` to trigger an enabled Plan immediately.

For a new Agent, `ramulus plan create` defaults to the first supported permission mode in the order `auto`, `ask`, `read-only`. Use `--permission-mode` to choose an explicit mode. Full access always requires an explicit choice. A Plan targeting an existing Agent uses that Agent's settings.

## Companion avatars

Use `ramulus companion avatar catalog` for species, colors and accessories. `avatar create look.rmcompanion --source picture.jpg` builds a local pack with subject isolation by default. Select `--frame blend` for soft edges. Use `--species otter` instead of a source for a native character. `avatar generate candidates --source look.rmcompanion` makes four local versions in a new directory. Use `avatar inspect <file> --json` to validate one without contacting a Host. Run `avatar create --help` for pupil, subject, framing and motion options.

On the owning Host, an operator or writable Companion Main turn can run `avatar optimize --frame blend --no-apply` to preview a metadata change. Replace `--no-apply` with `--backup before.rmcompanion` to save a fresh backup and apply. Verify with `avatar inspect --json`, and restore with `avatar import before.rmcompanion`. Operators can pass `--companion <id>` to target a specific Companion. The import command with `--no-apply` still uploads custom assets.

## Connect to another Host

Upgrade the CLI and target Host together for `ramulus cloud hosts`, `ramulus cloud mesh` and `ramulus cloud logout`. These commands read the binding revision before acting. If the Host lacks a revision or the binding changed, upgrade as needed and review `ramulus cloud status` before running the command again. `ramulus cloud logout --keep-remote` preserves the remote session. After interrupted peer pairing, inspect `ramulus cloud mesh --sync --json` results. A pending operation checks its original grant on the next explicit sync. A confirmed unissued operation ends without a second request. Preserve the Host's connection records through rollback.

`ramulus host capacity` shows the active count and any queued work. `ramulus host recommend` reports estimated scheduling headroom. The Host uses these estimates to rank candidates and can dispatch more tasks even when headroom reaches zero. Scripts can read the numeric fields with `--json`.

For a paired Host, pass an absolute path in the target system’s format. For example, `ramulus workspace locate 'D:\Work Trees\demo' --host studio` sends the Windows path unchanged from a macOS or Linux CLI. This also works for UNC shares. Relative paths still resolve from the local CLI working directory.

Desktop and the operator CLI use the paired connections owned by the local Host service. A Host paired in Desktop is available in `ramulus host list`. Use its alias or Host ID with `--host`.

1. On the Host machine, run `ramulus host invite` with exactly one access scope flag. Use `--full-access` for all workspaces and Host files, `--all-workspaces` for all current and future workspaces, or repeat `--workspace <id>` for specific workspaces. Pass `--capability` for each allowed action. The `register` capability requires `--full-access`. Repeat `--dispatch-workspace <id>` to allow delegated Agent runs in specific workspaces within the grant, with the `run` capability. Pass `--relay` to allow the Host's configured Relay.
2. Send the invitation to the receiving device through a private channel. On that device, run `ramulus host add studio --invite-stdin < invitation.txt`. You can also pipe it from a trusted secret manager. Pass `--name <device-name>` to identify this device in the Host's authorization list.
3. The pairing preview includes the short fingerprint shown in the Workbench and the full SHA-256 fingerprint. Review the Host identity and public key fingerprint, workspaces, permissions and connection paths. Confirm with `ramulus host add --confirm <review-id>`. If confirmation is interrupted, repeat it with the same review ID. Use `ramulus host list` to recover the original review details and ID.
4. Run `ramulus host use studio` to select the paired Host for subsequent commands. The default route policy tries LAN, Tailscale and Relay in order where authorized. To choose a specific route, use `ramulus host use studio --route <lan|tailscale|relay>`. Use `--route auto` to restore automatic selection. Pass `--host local` or `--host studio` to override selection for one command, or run `ramulus host use local` to restore the default.

`ramulus host list [--json]` shows saved connections and pending reviews on this device. `ramulus host forget studio` removes the local record and returns the default selection to the local Host if needed. To end the device's Host authorization, run `ramulus host devices [--json]` on the original Host machine, then `ramulus host revoke <grant-id>`. Device authorization and local service commands always operate on the local Host.

The local Host stores the original pairing request and completed credentials in its encrypted vault. The CLI keeps only its default Host ID in its local preferences. Use `ramulus host device-permissions <id> --capability <cap>` on the issuing Host to update the capability list, or `--clear-dispatch` to remove Agent dispatch from the existing grant. Invite output contains a one-time secret. [Host device access](../host/README.md#device-access)

For a paired Host authorized for Agent delegation, create a local coordinator with `ramulus agent create --profile coordinator --allow-peer <host-id>` and the usual workspace, executor and prompt. The Agent can use `ramulus agent delegate --target-host <host-id> --workspace <workspace-id>` with its task objective and title.

On the computer running the Host, use `ramulus host devices --json` to find the paired device. `ramulus host device-permissions <id> --host-maintenance on` enables [Web maintenance](../../docs/en/architecture/host-continuity.md#web-host-maintenance) for a full-scope administrator. Use `off` to remove it. The flag alone preserves the existing capabilities. Update older Hosts locally before using this option.

## Computer input

Run `ramulus computer targets --json`, verify the app and window ID, then use `ramulus computer session open <targetId> --lifecycle task --isolation background_only --json`. Use the returned ID for inspection, handoff and cleanup. A missing target is an error, not permission to use the primary screen.

Operators and paired devices with `computer.control` acquire control for one target with `ramulus computer control take <target> --json`. Pass the returned `sessionId` and `id` to raw input commands, for example `ramulus computer type <sessionId> --lease-id <id> --text "Hello"`. Release control with `ramulus computer control release <sessionId> --lease-id <id>`. Agents can continue to use raw input commands without a lease ID, with acquisition subject to their Host grant.

Linux background input depends on the target application's supported input route. Use `ramulus terminal` for shell commands when a terminal emulator refuses background GUI input.

In Standard Live Act, the bound Agent can run `ramulus computer live plan <sessionId> --input <file|-> --json` with [one to eight steps](../../builtins/skills/ramulus-computer-live/references/cli-reference.md#standard-live-act-plans). Supply the current `liveRunId`, a unique `planId`, `observedFrameSeq` and `expectedGeometryEpoch`. Inline JSON is also supported. Inspect `data.results`, `data.stopped` and `data.verificationPending` before continuing. On exit 6, keep the original plan and check the shared target. Live input has no durable command ID for `receipt get`. Never replay uncertain steps.

## Screen recording

On macOS, check `ramulus computer status --json` for `data.capabilities.targetedRecording`. Choose the exact ID from `ramulus computer targets --json` or use an existing session. Targets include `primary`, `display:<id>` for another connected display, and `window:<id>`.

```sh
ramulus computer record start display:2 --fps 60 --quality high --output /path/to/demo.mp4 --json
ramulus computer record stop <sessionId> --json
```

Replace `display:2` with the selected ID and stop with the start result's `data.sessionId`. Use the stop result's `data.path` for the finalized video. Defaults are 30 FPS, `standard` quality and `h264`. Try `--fps 120 --quality high --codec hevc` for a high-refresh source with HEVC playback support. Check `data.video.averageFps` for measured cadence. Static content generates fewer frames.

## Manage Agent software, accounts and Host Vault

Use `--host local` with the loopback `Ramulus-Host` operator token for account, vault and Agent software management. On a paired remote Host, these management operations require the `admin` device capability. Listing installed Agent software also accepts `read`. The Host maps legacy `manage_auth` and `manage_software` entries to `admin` when loading old grants.

- `pnpm ramulus agents` / `pnpm ramulus agents refresh [executor]`: list or re-probe executors and their native provenance/auth status. A targeted refresh uses the SDK timeout and reports a failed native probe as a command failure.
- `pnpm ramulus agents software`: inspect installation provenance, installed vs latest version, and active software phase.
- `pnpm ramulus agents check [executor]` checks official releases for one executor or all executors in batch. A single check waits up to one minute for the same operation to finish. Inspect `phase`, `latestVersion` and `checkedAt` before updating. A completed check can still have no result or retain a previous version during an outage.
- `pnpm ramulus agents install <executor> [version]` / `update [executor] [version]` / `rollback <executor> [version]` / `uninstall <executor>` / `cancel <executor>`: run native-global-first or managed software lifecycle actions.
- `pnpm ramulus agents accounts [executor] [--json]`, `login <executor> [--method <id>] [--profile <id>] [--secret-stdin]` and `profiles [executor]` inspect accounts and quotas, start a login and list isolated profiles.
- `pnpm ramulus agents custom-list [--json]` / `custom-add <id> --command <cmd> [--name <name>] [--args ...] [--env K=V] [--icon <slug>] [--isolate-home]` / `custom-test <command> [--args ...]` / `custom-remove <id>`: register, live-test (`initialize` handshake), list, or remove Custom ACP executors on the selected Host.
- `pnpm ramulus agents registry [query] [--refresh] [--json]` / `registry-install <registryId> [--channel binary|npx|uvx] [--id <customId>] [--overwrite]`: browse the official ACP Registry catalog and install verified binary, `npx`, or `uvx` ACP Agents in one command.
- `pnpm ramulus vault status`, `list`, `add --label <name> --provider <provider> --secret-stdin` and `verify <id>` show Vault health and credential summaries, add a secret via stdin and check a credential online.

With `--json`, vault and executor software commands return structured results. Pass credentials through `--secret-stdin`. Use `executors refresh <executor>` for a single probe and `executors update <executor> --when-idle` to queue one update. Failed runtime installation, MCP pre-installation, ACP handshake and profile import preview return a nonzero exit status.

Use `pnpm ramulus agents login <executor> --method magpie_gateway` with `kilo`, `factory-droid` or `minimax-code`. The default is `http://127.0.0.1:3425/v1` on the selected Host. Override it with `--base-url` for another loopback listener. With this method, `--secret-stdin` supplies a gateway key for Kilo or the Factory account key for Droid. Droid and MiniMax require a keyless local gateway. Run `pnpm ramulus agents refresh <executor>` to reload the catalog. A saved gateway can still require `droid` sign-in. Use `pnpm ramulus agents logout <executor> magpie` to disconnect the default gateway and retain both the native login and the Vault entry.

### Switch or sign out of a native account

Run `ramulus executors accounts <executor> --json` and `ramulus executors profiles list <executor> --json` on the intended Host. Check the active account, provider, organization and workspace. A shared login change also affects external CLI sessions. Without `--profile` the command follows the executor default, including an isolated profile. An ambiguous or unconfirmed identity blocks the change. Update a Host that lacks `accountLifecycle.targetedLogin` before attempting a login, switch, logout or overwrite.

```sh
ramulus executors switch-account <executor> <accountId> --provider <provider> --profile <profileId> --json
ramulus executors logout <executor> --provider <provider> --account-id <accountId> --profile <profileId> --json
```

Earlier CLI versions can still list accounts. If the Host returns `409 account_changed` because the command lacks the reviewed login or destination scope, upgrade the CLI, list accounts again and confirm the intended destination. Refreshing the Host alone cannot recover an earlier selection.

Use `--organization <id>` and `--workspace-account <id>` to specify the target further. For a non-default profile, supply the switch target's provider and any organization and workspace IDs. Logout selects the active connection by default. To remove another OpenCode connection, supply both its provider and account ID. `executors logout <executor> magpie` disconnects the selected Host's default gateway only. Check `localOnly: true` in the response.

The binary reports success only for `ok: true` with `readback: "observed"` in the intended scope. For `mismatch` (exit 1), compare `actual` when available. For `unknown` (exit 6), follow `nextAction` before attempting another change. If a command ID is returned, run `ramulus receipt get <commandId> --json`. An accepted receipt can still report an unconfirmed result. Recheck the same location with `executors profiles probe <profileId>` or `executors refresh <executor>`, then review the accounts again.

`switch-account` and `logout` require `accountLifecycle.loginReceipt` whether the CLI generates the ID or you supply `--command-id account-c-<uuid>`. A lookup by ID alone is for inspection. If the response is lost, keep `loginReference` and follow `nextAction` without resubmitting. Run `ramulus receipt get <commandId> --login-reference <loginReference> --host <host> --json` with the original authorization. HTTP 401/403 can follow a write. Only a matching receipt confirming refusal before the write establishes `login_not_applied`.

### Create an Agent with history

Use `agent create --executor <id> --workspace <workspace> --carried-context-from <agentId> [--preset compact|standard|full] <prompt>`. This can start the Agent immediately if the Host needs no confirmation. Each attempt checks `accountLifecycle.carriedCreate` on that Host’s selected executor. If it is missing or false, the CLI stops before submitting (exit 5, `unsupported`). Check the executor and upgrade the target Host. Ordinary creation needs no extra lookup.

1. If the Host returns `handoff_confirmation_required`, take the review ID from `error.commandId` in `--json` output. As the original operator on the same Host, inspect `ramulus receipt get <review-id> --json`. Keep the same `--host` selection throughout.
2. Check the prompt, source, history cutoff (`receipt.result.through`), destination (`targetKind` and `targetReference`) and `billing`. A native destination may have an empty reference. Stop if you cannot identify the account or the Host returns `handoff_blocked`.
3. Only after approval, repeat the exact creation request within five minutes. Set `--carried-context-review <review-id>` and replace any original `--command-id` with `--command-id <confirmCommandId>` from `receipt.result`. The CLI reads back the creation receipt before submitting. Only an operator can confirm. An `agent send` review and its `--account-review` flag apply only to that message.

Changes to the prompt, history, preset or destination require fresh review. On exit 6, look up the original command ID for the interrupted step, including the confirmation ID if that step was interrupted. Never issue a new create to check the outcome.

### Confirm a pending conversation handoff

If a manual `agent send` returns `handoff_confirmation_required`, inspect `ramulus receipt get <review-id> --json` on the same Host as the same operator. Verify the destination with `agent identity`, the history cutoff, whether history is skipped, and the message itself. After approval, repeat the exact message and mode with `--account-review <review-id> --command-id <confirmCommandId>` within five minutes. A change to the draft, history or account requires another review. For an unknown outcome, look up the confirmation command ID. Never send a new message to check an earlier outcome.

### Review a profile import

Supply one private JSON request on stdin. Use `kind: "discovered"` with a `candidateId` from `executors profile-discover`, or `kind: "payload"` with `executor` and `rawPayload`. Keep secret material out of command arguments. Omit `targetProfileId` for a separate import. To overwrite a managed profile, set its exact `targetProfileId` **before preview**.

1. Run `ramulus executors profile-import --input - --dry-run --json`. Check `data.matchedProfileId`, warnings and the counts of bindings, pools and conversations in `data.overwriteReview`.
2. After review, supply the same input to `ramulus executors profile-import --input - --if-version <version> --json` using `data.overwriteReview.version`. The JSON field `overwriteVersion` also accepts this value. An older credential additionally requires `forceOverwrite: true`. Preview again after a conflict. Omit the version and force option for a new profile.
3. If `data.profile.loginUnconfirmed` is true, run `executors profiles probe <profileId>` before using it. When `importRecovery.canRollback` is true, pass `{"rollbackImport":"<importRecovery.id>"}` to `executors profile-update <profileId> --input -` to undo that pending overwrite.

Use `ramulus executors references <id> --kind profile --json` to check profile use. `retained` includes unresolved attempts and resumable native sessions. `blocked` can remain true when a dependency is outside your view. On an older Host, `complete: false` means the visible hints alone cannot establish that removal is safe.

A running or unresolved attempt and a resumable native session can still hold the old profile after you change the default. Resolve those references and preview again. `forceOverwrite` only permits an older credential.

The built-in Antigravity adapter cannot identify an isolated Google account. The Host returns `profile_identity_unsupported` before creating or overwriting a profile. Use the shared native login, or undo a pending overwrite with the original import ID.

### Recover the Vault or remove a credential

Use `ramulus vault status --json` to check `data.state`. For `recovery` or `fault`, preserve the files and run `ramulus vault recheck --json` to recheck access and pending changes. Only when `canRestore` is true, review the matching encrypted backup and run `ramulus vault restore --json` to restore it. Check for `ready` or `empty` before writing again.

Use `ramulus vault remove <id>` for an unused credential. If it is referenced, inspect `usedBy` and `referenceVersion` for that credential in `ramulus vault list --json`. To remove it and release the reviewed bindings, run `ramulus vault remove <id> --force --review-version <referenceVersion>`. Protected dependencies still block removal. After a conflict, list and review the references again.

## WYSIWYG Native Library management

Use the local operator CLI for the following reviews. Each command starts with `ramulus library`.

| Task | Review and apply |
| --- | --- |
| Skill source | Inspect `skill probe <source> --json`. For `skill install <source>`, pass the selected review versions with `--review <versions>`. Use `skill update <id> --dry-run --json` before `skill update <id> --if-revision <n> --review <version>`. |
| Complete Skill revision | Check `revisions <id> --json` for available files. Use `skill export-revision <id> --revision <n> --out <existing-absolute-folder>` to create a new `<name>-rev-<n>` subdirectory. Inspect scripts and attachments before sharing. |
| Project conflict | Use `sync diff <problemId> --json` for eligible Skill text. Use `sync resolve <problemId> --action keep_mine` to remove the conflicting workspace assignments. Review backups and targets before using `use_ramulus` or `take_edits`. |
| Project transfer | Run `project apply <workspaceId> --file <bundle.json> --dry-run`. Repeat with `--plan <version>` in place of `--dry-run`. Include `--replace` in both calls to replace listed assignments. Replacement and legacy v1 inputs require the reviewed version. |
| Plugin | Inspect `plugin import <source> --workspace <id> --agents claude --dry-run --json`. Supply candidate names with `--names` and the corresponding versions with `--review`. Review lifecycle changes with `--dry-run`, then use `--if-version`. |
| Native command | Inspect `command scan --workspace <id> --json`. Run `command import --workspace <id> --if-version <version>` to save a paused copy. |
| Instruction sets | Preview the ordered JSON array with `instruction-set compose --input <file> --dry-run`. Apply the same input with `--if-version <version>`. |

Operators can preview a file edit with `library skill write <entryId> --path <relative> --file <path|-> --dry-run` or `library skill delete-file <entryId> --path <relative> --dry-run`. Review the current `hash`, then replace `--dry-run` with `--hash <hash>` to overwrite or delete. Omit both options to create a missing file. A conflict requires a fresh review. Older Hosts without the review endpoint cannot apply these commands. Skill, Profile and Suite imports check the same package snapshot as validation.

Operators can manage local native agent configurations directly through `ramulus library`:

- **MCP servers & Router**: `ramulus library mcp add <name> (--url <url> | --command <cmd> [--args '...']) [--agents claude,codex] [--local-only] [--direct]`, `mcp show <name>`, `mcp off <name> [--here]`, `mcp on <name>`, `mcp local <name> [--clear]`, `mcp here <name> (--command <cmd> | --clear)`, `mcp router [--on|--off|--connect|--code-mode|--all-tools]`.
- **Skills**: `ramulus library skill hand-over (--all | <name> --executor <exec|shared-agents>)`, `skill rm-gone`, `skill where [agents|shared]`, `skill how [link|copy]`, `skill auto-update [on|off]`, `remove <id> [--put-back]`.
- **Instructions, Plugins & Projects**: `ramulus library instructions set <setId>`, `plugin list|import <source>|on <name>|off <name>|update <name>|rm <name>`, `project list|export <workspaceId>|apply <workspaceId> --file <bundle.json>`.

## History and full-text search

The `history` command family (`src/commands/history.ts`) provides pure-Ramulus read-only browsing, full-text FTS5 search, transcript inspection, redacted export, and search index maintenance over `@ramulus/client`:

- `ramulus history list [--bucket all|day|yesterday|week|month|older] [--workspace <id>] [--project <id>] [--branch <name>] [--executor <id>] [--archived|--active] [--has <flag>] [--sort updated|created|turns|cost] [--limit <n>] [--cursor <c>] [--json]`
- `ramulus history search <query> [--workspace <id>] [--project <id>] [--branch <name>] [--executor <id>] [--archived|--active] [--file <path>] [--has <flag>] [--after <t>] [--before <t>] [--sort relevance|updated|created|turns|cost] [--include-aux | --no-aux] [--limit <n>] [--cursor <c>] [--json]`
- `ramulus history show <sessionKey-or-agentId> [--turn <n> | --before-turn <n>] [--limit <n>] [--json]`
- `ramulus history export <sessionKey-or-agentId> [--format markdown|json] [--no-tools] [--reasoning] [--out <file>] [--json]`
- `ramulus history status [--json]` and `ramulus history reindex [--target all|ramulus] [--json]` (`reindex` is operator-only and rejected with exit code `3` in Pinned Agent Mode; `status` is also enforced by the Host's Agent access boundaries).
- `ramulus agent search <query>` also supports `--archived`, `--messages` / `--content`, `--file <path>`, `--after <t>`, and `--before <t>` via the same Host FTS5 search engine.

## Unified CLI, 4-level Help & Pinned Agent Mode

Every CLI command is registered in the declarative `CommandRegistry` (`src/framework/registry.ts`) and communicates exclusively through `@ramulus/client` (zero raw `fetch()` calls).

Command families are declared in `src/command-groups.ts`. The CLI loads the requested group's handlers on demand. Root help and completions use the family metadata, and the unfiltered command catalog loads all groups.

- **4-level Help & introspection:** `ramulus --help` (`H0`), `ramulus <family> --help` (`H1`), `ramulus <family> <subcommand> --help` (`H2`), `ramulus help <topic>` (`H3`), `ramulus commands --json`, `ramulus schema <command> --json`, and `ramulus completion <zsh|bash|fish>`.
- **JSON envelope & deterministic exit codes:** `--json` emits `{ ok: true, schemaVersion: 1, command, hostId, dataEpoch, data, receipt? }` on success and `{ ok: false, schemaVersion: 1, command, error }` on error. Exit codes (`src/framework/envelope.ts`): `0` success, `1` error, `2` usage/validation, `3` auth/forbidden/pinned-mode violation, `4` not found, `5` conflict/busy/rate-limited/wait-timeout, `6` `outcome_unknown` (inspect `ramulus receipt get <commandId> --json` before retrying).
- **Locale behavior (`src/i18n.ts`):** Human-facing terminal output localizes to English (`en`, default) or Simplified Chinese (`zh-CN`) from `RAMULUS_LOCALE`, `LC_ALL`, `LC_MESSAGES`, and `LANG`. `--json`, `--quiet`, machine envelopes, error codes, exit codes, and command/flag syntax remain strictly English and deterministic regardless of locale.
- **Pinned Agent Mode.** The CLI binds to the issuing Host using its scoped Agent credential. A remote `--host`, `--hosts`, `--all-hosts` or operator-only command returns exit code `3`. Authorized delegation goes through the issuing Host.
- **Command families** include `settings`, `version`, `commands`, `schema`, `context`, `receipt`, `status`, `doctor`, `resolve`, `completion`, `skills`, `profile`, `suite`, `project` (alias `projects`), `workspace`, `worktree`, `git`, `agent`, `assignment`, `graph`, `computer`, `browser`, `genui`, `plan`, `run`, `terminal`, `library`, `executors` (alias `agents`), `extensions`, `cloud`, `host` (`capacity`, `recommend`, `peer`, `pair`, `invite`, `add`, `devices`, service controls), `usage`, `voice`, `companion`, `spec`, and `history`, plus the `vault` extension (`src/commands/auth-vault-software.ts`, alongside `agents`/`executors` software and account subcommands).

`ramulus agent wait` recognizes completed native subagents (`done`) and idle top-level Agents. It checks the snapshot first and opens an event stream only while the requested condition is outstanding.

- Entry: `src/main.ts`
- Workspace dependencies: `@ramulus/core`, `@ramulus/client`, `@ramulus/host-service`, `@ramulus/i18n`, `@ramulus/profile`

[Skill + CLI architecture](../../docs/en/architecture/skill-cli-system.md) · [History and full-stack search](../../docs/en/architecture/history-and-search.md) · [Source organization](../../docs/en/architecture/source-organization.md) · [Layering](../../docs/en/architecture/layering.md)

## Video Studio

Run `ramulus computer studio --workspace <id> --input request.json --json`. Inspect the request shape offline with `ramulus schema computer studio --json`. Use `{"action":"get","id":"<project-id>"}` for a known project. Use `list` only when project discovery is needed. Use `import` with a workspace-relative screen path or `scan` to process completed manifests under `Video Studio/Inbox`. The [Studio skill](../../builtins/skills/ramulus-video-studio/SKILL.md) includes edit and batch examples. Rendering requires FFmpeg and FFprobe on the Host PATH. A processing response means that the job was queued. Read the final status and warnings before using the file.

For `get`, `list` and `suggest`, `--workspace` also accepts `current` or a unique `branch:<name>`. Use the assigned workspace or an exact workspace ID for writes. Text shows a summary by default. When the schema advertises `summaryVersion: 2`, use `--json --output-version 2` for status checks. `list` returns `data.items` with `scope`, `total`, `truncated` and `omittedAttention`. It shows up to ten projects by default, prioritizing failed projects and those awaiting review. Only `list` accepts `--limit`. Other project summaries use `data.projects` with status, duration, counts and available outputs. `scan` retains all newly imported IDs and `data.scan` counts. Plain `--json` preserves full data by default. Always use `get` with `--full --json` before editing to retrieve takes, speech and the complete timeline even when `RAMULUS_CLI_OUTPUT_VERSION=2`.

On a Host advertising `capabilities.timelineV2`, use `{"action":"suggest","id":"<project-id>","version":7}` with the actual revision from `get`. Inspect `data.suggestions.effects` and `data.suggestions.skipped`. This read leaves the project unchanged. `analyze` can apply edits and start rendering or delegation.

For `save` or `render`, preserve the complete timeline, including independent effects, locked clips, mix and output settings. Send the same project ID, the base `version` and a unique `operationId`. On response loss, read the project and check `lastOperation.id` before taking further action. On `studio_version_conflict`, retain the proposed edit and compare it with the current revision. On `studio_upgrade_required`, update the client. Leave any reduction in privacy coverage to the local operator. See [Video Studio](../../docs/site/en/guides/video-studio.md).

Specify the action only in `--input`. Extra positional arguments and repeated `--input`, `--workspace`, `--host` or `--limit` options fail before contacting the Host. Summaries show export paths only for `complete` or `review` projects. A full read may still contain an earlier export during a new analysis. Match `outputs.delivery.version` to the current revision and check `review.json` for final measurements and warnings. Inspect older files without a delivery record manually before sharing.

Use Studio for requested edits and explicit Studio assignments. Read-only Agents may inspect projects. Writable workspace Agents can import, analyze, save and render authorized media. Recording controls require a local operator. Agents cannot set `agentId`. Companion and Spec-fenced sessions cannot call Studio.
