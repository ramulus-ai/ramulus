# @ramulus/core

[简体中文](README.zh-CN.md)

`MarketSkillPage` carries Skill results and a nullable `nextPage` supplied before category filtering. The optional `offline` flag distinguishes directory failures from a successful final page. Only requests opting into pagination receive this envelope.

`AgentContextView.skillActivity` is optional. Each entry groups evidence for one Skill, turn and action. A structured request, a successful guide read and a successful invocation are distinct. Missing records cannot establish non-use.

The [paired panel contract](src/plugins/remote-views.ts) limits shared installations to a single read-only `open` action with empty input and no resource references. Only a local operator can receive `PluginDetails.deviceAccess` or issue `plugin.device.access` for a specific device, workspace, generation, digest and current decision. The Host converts controls to inert labels and pages to static data. A client validates the full result before displaying it.

[Workbench extensions](src/plugins/extensions.ts) define literal tab, theme and model provider metadata. The virtual author SDK and installation contract use the same fields. Restricted builds reject all three.

The author SDK also carries bounded `meta.description`, action descriptions and static examples for discovery. A root `SKILL.md` is optional untrusted reference data bound to the source digest and excluded from the guest compiler graph. The Host exposes it only through the explicit guide query.

The optional `authoring.update` in [plugin details](src/plugins/protocol.ts) identifies the source an editable original can check. Only `kind: "registry"` carries an `entryId`. The `directory` and `author` variants expose only the kind. Verify the current draft ID, revision and `sourceOrigin` before comparing. Attribution alone grants no update link. Restricted builds reject this field.

[Team preview](../../docs/en/architecture/team-protocol.md) · The optional `requestHost` change stages an identity. `TeamRoute` carries only reviewed direct addresses. Single-origin registrations keep their original signature format. `src/teams.ts` defines the `team.v1` schemas, signing payload, policy lifetime and narrow shared commands. Optional snapshot capabilities advertise tree and Git reads. A runner can also advertise an executor, a default model and allowed model and effort combinations. Only create and send accept a selection. Child rows carry an opaque identity, parent, title and state. The optional `fileWrite` and `attachments` capabilities advertise versioned text saves and attachment IDs on create and send.

The optional `ExecutorInfo.accountLifecycle` flags advertise support for individual account operations independently of `accountRoutingVersion`. A missing flag leaves that operation unavailable. Compare the selected Host, scope, identity and revision at each delivery boundary. A child that omits a choice may inherit its parent’s override. Explicit `null` selects the effective default. `inheritAuth` keeps launch options while looking up authentication in the parent scope.

Discovery advertises removal tracking through the optional `DiscoveredAccountCandidate.previouslyRemoved` field. Only an explicit `false` allows an otherwise eligible source to use `ProfileImportRequest.automatic`. An absent field keeps older Hosts on explicit import. The Host rechecks the source before publishing and rejects replacements, Keychain access and skipped verification in automatic mode.

On the selected executor, `accountLifecycle.loginReceipt` covers receipts for native account switches and sign-outs. `accountLifecycle.poolCreateReceipt` covers pool creation with a caller-supplied command ID. Both flags are optional. Neither `targetedLogin` nor `poolModelPreview` implies receipt support.

A settings sign-in can include the reviewed shared identity in `expectedLogin.sharedAccount`. A null value records the absence of an active account. The optional `AuthSessionView.loginUpdate` contains only the revisions written by that session for a subsequent explicit retry or change of method.

`probesSharedLogin` identifies which default bindings let an executor report the shared login. A pool qualifies only when its sole member is enabled and uses `native_default`.

Use `quotaWindowsForModel` within each kind of quota observation. Counts and wallet balances retain their units and never enter percentage ranking. In pool plans, `selected` is the result of applying the supplied inputs. Use `predicted` for a named preview. The planner omits that prediction when a tie depends on missing live lease counts. Only a complete count map can treat absent entries as idle.

Hosts with `accountLifecycle.poolModelPreview` accept an optional `previewModel` when creating or updating a pool. The model scopes the check for enabling automatic handoff and is never stored in the pool. Dispatch assesses its own model. A gateway group containing the `auto/` path segment requires its exact catalog ID. A suffix match cannot replace a group with a direct model or do the reverse.

An account review may return a `BindingReviewConflict` in the optional detail of a `409 command_conflict` response. The comparison lists affected fields and their previous and current categories. Clients must accept missing details and request a new preview before resubmitting. The comparison cannot authorize an edit.

`accountLifecycle.bindingLaunch` advertises `ExecutorBindingLaunchUpdate`. The strict request carries the executor, scope and original `expectedRevision` (`null` for an empty scope). It accepts only `customBinary` and changes to individual `envPatch` entries as edits. Omitted values stay intact and `null` clears the specified value. Authentication remains under the binding and review contracts.

A turn can reserve a pool member before opening a session. `submitted: false` excludes that reservation from the sources of carried history. Legacy attempts count as submitted. Compare unrounded quota windows for the selected model. Supplemental balances, unknown scopes and warnings cannot establish exhaustion. Metered fallback requires billing evidence for the exact credential revision and separate permission.

For a Host preview, `activeLeaseCounts` includes pending claims. The optional `pendingDispatchOrder` records each member's most recent pending position starting at one. Round robin ranks those positions after recorded uses. A preview leaves the recorded times untouched. At dispatch, `reservedMemberId` preserves an admitted choice across changes in load and rotation. Eligibility, subscription precedence and the selected quota strategy still apply.

`paidFallbackExclusion` checks the credential revision, approval fields and workspace or project scope for both new allocations and existing leases. An unsupported spending limit requires a new review.

`ComputerCapabilities.viewerAnnotations` advertises viewer-only guides separately from the native `liveAnnotations` flag. The optional Live start hint allows the model to prepare for a viewer before video arrives. Only `overlay.viewer` on the authenticated stream enables delivery for its current `geometryEpoch`. Existing `overlay.annotations.upsert` and `overlay.annotations.clear` controls carry updates. Older clients can omit the hint and subscription.

For HTTP streaming, `overlay.viewer.viewerId` identifies the specific `stream-http` response owned by the same actor and session. Other transports use the connection itself. An omitted or zero `ttlMs` expires after five seconds.

A [WebView](src/plugins/views.ts) contains either a table (`web-data-view`) or titled panels (`web-sections`). Tables allow up to 100 rows and 16 columns, an optional numeric chart column and eight read-only details per row. Sorting keeps details attached to their original rows. A section page has 1–16 panels with 1–32 read-only items each. With `web-graphics`, sections can use a responsive grid. Each TSX drawing carries a text alternative and up to 128 lines, rectangles and circles. Every mark counts toward the frame budget. A client without graphics can show the description instead. The four-page, 512-node, depth-12 and 256 KiB frame limits also cover fallback rendering. Both forms can suggest a sibling action. Clients without an interactive page use built-in controls.

With `web-program`, use `<WebView title={title} program="page.tsx" columns={columns} rows={rows} />` to keep a table as the fallback. The frame carries only the literal file reference alongside the table. In `page.tsx`, call [`definePage`](src/plugins/author-sdk.ts) and export its result as the default. Its factory receives `{ columns, rows, locale }` once and returns a render function. Local components can draw bounded graphics and update state through `Button.onClick` and `Toggle.onChange`. The page accepts no free-form input.

The [operation contract](src/plugins/protocol.ts) distinguishes registered programs, internal checks and public JSON fields. `network.request` requires a dedicated `toolRef` with empty input. The Host owns the URL. An address that cannot be verified before dispatch yields `endpoint_unavailable`.

[Source bundles](src/plugins/source-bundle.ts) contain one named TS or TSX file or a directory rooted at `plugin.ts` or `plugin.tsx`. The digest covers normalized relative paths and exact UTF-8 bytes. The [file limits](src/plugins/source-files.ts) apply to the complete revision including locks and vendored sources.

[Catalog entries for retained data](src/plugins/protocol.ts) can carry a `reinstall` link to the original draft’s latest revision. Its installation ID identifies the draft. The optional Agent ID selects the conversation. Opening the link starts a new review without granting any access.

[Community exports](src/plugins/registry.ts) verify a local draft against its preview, source digest and all file hashes. The ZIP contains source and one catalog entry. An explicitly supplied local catalog can be copied with that entry appended. Duplicate IDs and malformed credits fail before saving.

`pluginContributionCreate` builds a Git patch for one new entry and its complete file tree. It preserves the original catalog's byte order mark and line endings. For a published base, `pluginCatalogMatches` checks all IDs, summaries, attribution and licenses against the same registry revision. Neither operation runs the plugin.

[Contribution updates](src/plugins/contribution-update.ts) resolve the ID from a chosen file or folder, read the original credit and license, verify both source bundles and list additions, edits and deletions. The Git patch covers only that plugin. It preserves the catalog and all other plugins. Attribution is for review. The community repository controls publication rights.

The [GitHub push contract](src/plugins/pulls.ts) limits `git.push` to a separate operator decision on a named changes action. The comparison covers one commit, its parent, the full message and author metadata, the patch and the object digest. Only the local CLI and direct desktop policies allow the capability.

A [measurement request](src/plugins/protocol.ts) identifies an installed action. The [operation declaration](src/plugins/manifest.ts) allows one numeric dimension, `width` or `height`, in the workspace panel. A preview uses the supplied sample. Only an eligible local operator can select a real target.

[Workspace operations](src/plugins/workspace.ts) describe a plan from a plugin run. Review requests identify the run and a relative root. The command carries only the review handle, request digest and scope. A watched action must use a read-only directory snapshot and may also read change metadata.

`plugin.host.trust` binds the reviewed `actionId` to the installation, generation, digest and group decision. `agents` replaces the list for just that tool. Revoking `trusted` clears the entire version’s grants for this workspace. Service actions take an empty list.

The [service description](src/plugins/protocol.ts) can expose a live Bun worker PID and the most recent dispatch or progress time to the local operator. Both are informational. Only the installation, generation and run identify a service to stop.

An installation may carry a `bunRepair` hint with the distribution and affected action IDs. The Host derives it for the current local operator. It conveys no authority and does not change which actions are available.

[System access](src/plugins/protocol.ts) exposes `loadFailed` to the local operator only when the worker reported a failed import or registration for the current approval. The version then has no system grant or Agent list. A fresh decision clears the indicator.

A `PluginDiagnostic` with `code: "host_cooldown"` requires `retry: "none"` and a `retryAt` timestamp. For a paused service, `PluginSystemAccess` can report the same deadline as `serviceRetryAt`. The time marks the earliest point for a new check. It never schedules a replay.

The native contracts distinguish connected Android transports, saved AVDs, iOS simulators and physical Apple devices. The optional `androidApi` field carries the API level of a matched emulator when known. Install plans enumerate supported packages. An in-progress receipt can identify the current component. Device actions and installer requests are strict unions with a Host instance and command ID. The optional `simulatorInput` field distinguishes available AXe, setup and incompatible installations. Missing capability means view only. Simulator taps and swipes carry `frame` dimensions in screenshot pixels. Android keeps its existing payload.

The optional `NativeInventory.apple` field describes discovery and installed simulator runtimes with their compatible models. A physical `apple` device reports its family, screenshot capability and any known connection and Developer Mode details. `simulatorFamily` identifies a simulator even after renaming. The strict `simCreate` action takes a name and matching model and runtime identifiers.

An optional `androidVideo` capability enables a `video` read with a live device ID and AVD name. The v1 binary format uses a 16-byte big-endian header with a 32-bit byte count, one flags byte (bit 0 for an independent picture, bits 1–2 for counterclockwise quarter turns), three zero bytes and a 64-bit capture time in microseconds. Each payload is one H.264 Annex B access unit up to 8 MiB. Empty packets indicate liveness only.

`NativeVideoPackets.push(bytes)` copies borrowed input. With `push(bytes, "take")`, the caller gives up ownership. A single validated packet occupying an entire `ArrayBuffer` can then pass through unchanged. Fragmented packets, coalesced packets and partial views still yield separate buffers so the consumer can transfer each one independently.

The optional `androidPreview` capability enables a `preview` read on the existing operator route. Each packet starts with a big-endian 32-bit unsigned length, followed by one JPEG or PNG. Zero confirms the previous image. The reserved length `0xffffffff` requests a new authorized read. The optional `androidContact` flag covers single-pointer `contact` actions. One UUID links down, move and up or cancel on the same transport. An emulator with the selected ADB Keyboard input method can advertise `androidIme: "adbKeyboard"` for committed UTF-8 input.

The optional inventory fields `androidArtwork`, `androidFiles` and `avdManager` cover launcher and snapshot images, single-file transfers and virtual device management. A snapshot image request identifies the AVD, name and save time. A file request carries a validated leaf name within `/sdcard/Download`. The 32 MiB upload contract includes the digest and an explicit replacement flag. A saved device can report `avdProfileIssue` as `external`, `locked` or `unavailable`. This hint carries no filesystem paths and grants no permission. AVD actions use advertised image IDs and require a matching name for deletion.

The optional `NativeInventory.management` flag advertises simulator lifecycle actions, package reads and actions, device controls and the Android APK route. Clients should hide these actions when the flag is absent. The Host validates app identifiers and limits text to 256 UTF-8 bytes and APKs to 128 MiB. Erasing a stopped simulator requires its exact name alongside its ID.

The optional `androidKeyboard` and `apkLaunch` flags enable extended key events and opening a package after installation respectively. `NativeApps.details` can supply labels and versions for entries in `apps`. An install request with `open: true` can return `opened` separately from its installation state.

Hosts supporting named Android emulator snapshots advertise `androidSnapshots`. The `snapshots` read returns valid names and optional save times in Unix milliseconds, newest first. Snapshot actions carry a transport ID, AVD name, snapshot name and operation. Names start with an ASCII letter and allow up to 64 letters, digits, periods, underscores or hyphens. The Quick Boot name `default_boot` is reserved.

`NativeCliId` lists the tool IDs supported in Skill frontmatter. `NativeCliReport` contains discovery results and declaring Skill names. Commands, arguments, paths and URLs cannot be registered by a Skill.

The extended inventory uses `NativeToolId`. A report with `batchInstall: true` accepts an install action with `id: "batch"` and a nonempty list of distinct `NativePackage` IDs in `packages`. The receipt tracks each selection in `items`. Multiple items can be `running` concurrently. The extended doctor report includes rg and jq as managed runtimes. A runtime with `source: "bundled"` uses the executable shipped with the Host. A queued runtime install may use `ifNeeded` to skip a newly available system copy. For ACP entries, `installableChannels` lists channels with local prerequisites and `ifMissingAtVersion` binds an install to the reviewed version of a missing entry.

The [AI account center](../../docs/en/product/ai-account-center.md) uses `effectiveAccountBinding` and `planAccountPool` for deterministic previews and assignment. Both functions consume caller-supplied data and have no side effects.

The optional `UsageExecutorQuota.gateway` field carries an opaque key and the gateway origin. The key distinguishes endpoint and credential pairs. Only the default local Magpie endpoint can carry the `local_magpie` management hint. A client that lacks the hint keeps manual recovery. No field grants permission to launch an application or pin an upstream account.

`Agent.accountTransfer.commandId` identifies the command that confirmed a pending handoff. The Host verifies the receipt and its authority. Older records without this optional field require fresh confirmation.

`Turn.accountAttempts` records attempted routes and their outcomes. Optional `Turn.poolRecovery` identifies the active pool and member, their configuration revisions and previously tried member IDs for the same user input. Older turn records can omit both fields.

[Trusted device management](../../docs/en/architecture/remote-device-access.md) — The optional `DeviceGrant.management` contract keeps trusted domains separate from pairing capabilities and maintenance. `ManagementRequest` and `ManagementReview` distinguish device tasks from owner decisions.

The optional `wakeParent` field on `agent.delegate` and `assignment.apply` requests asynchronous follow-up. The Host records `Assignment.parentWake` as `armed` or `pending` for eligible requests. Pending follow-ups may carry `delegationUpdates` with assignment IDs, statuses, report IDs or optional `questionId` references. A blocking answer can carry `replyToQuestionId` until delivery. A coordinator can request native steering of a queued worker instruction with `agent.send` using `mode: "queue"` and `preferSteer: true`. Omitting these optional fields preserves prior behavior. Older Hosts can ignore the preference and queue the message.

[Registry](src/plugins/registry.ts), [private directory](src/plugins/directory.ts) and [personal sync](src/plugins/sync.ts) share a complete, verified source revision. The Host checks the caller, access policy and version before changing a draft. A restore page contains up to 30 commits. The cursor carries a fixed branch tip and page number. The selected commit identifies the source independently. `pluginSyncFiles` derives the paths for review and commit from the same Git tree entry. The source digest alone cannot distinguish `plugins/plugin.ts` from `plugins/plugin/plugin.ts`.

`PluginRegistryPage.local` is optional, session-scoped catalog metadata. Each `PluginRegistryCopy` identifies one editable draft, its saved revision, current and imported source digests and the upstream commit. A credit alone cannot establish an update relationship. These fields are excluded from the published registry and restricted clients.

The optional [`PluginDetails.automation`](src/plugins/protocol.ts) describes one workspace. `turnEnd` and `scheduleSuccess` reflect `turn-end-v1` and `schedule-success-v1`. Clients hide the controls when the field is absent. An empty `actionIds` list allows management of existing rules only. `pluginAutomationControls` derives valid form defaults from the action schema. Each of the 32 possible input fields accepts a boolean, an integer or one of the enum values `all`, `staged` or `unstaged`. The Host checks each request again.

The [turn-end contract](src/plugins/automation.ts) separates `PluginTurnHookRequest` from a schedule. The Host supplies the Agent executor, trigger and approved version. An optional Library hook ID requires both the entry and effective hook revisions in the review. A hook cannot accept a command or free-form text. Store builds exclude the review routes and approval commands.

With `schedule-success-v1`, the local operator can [review a subscription](src/plugins/automation.ts) to successful automatic runs. The decision binds one schedule revision, installation generation, entry, action, change metadata scope, bounded inputs, deadline and run count. `plugin.automation.approve` accepts the returned handle and request digest. `plugin.automation.revoke` targets the resulting authorization ID. Neither command changes a `ScheduleTarget` or an installed action’s permissions.

On a Host with `tsx-children`, the virtual author SDK accepts `Child` in `Panel`, `Stack` and `List`. A child may be a component, an array, `false`, `null` or `undefined`. The renderer receives the existing v1 tree after grouping and validation.

`Meta.viewUses` optionally declares the permissions of the default `open` view on a Host with `view-uses`. The list must be a subset of `Meta.uses`. An empty list is valid. The `ViewCapability` type excludes the four follow-up steps reserved for named actions. Omitting the field preserves the original default view contract.

[Source ZIPs](src/plugins/source-bundle.ts) preserve verified UTF-8 files in relative path order, including locks and vendored sources. `pluginSourceArchiveFiles` omits draft metadata, grants and installation state. The Workbench and CLI pass their ZIP codec to [`readPluginSourceZip`](src/plugins/source-zip.ts). It checks entry limits before copying, validates the complete path set and rebuilds the uncompressed archive in memory to verify the exact Ramulus format. It rejects repacked archives and community submissions. The filename can suggest a title. JSON preserves the original title.

The [draft contract](src/plugins/protocol.ts) binds a build to a revision and digest. A full replacement also requires the expected draft, Host identity and data epoch. A replacement cannot grant execution rights. [Source comparison](src/plugins/source-files.ts) uses the imported baseline, local files and candidate files to identify edits a replacement would discard. The operation contract constrains registered JSON reads to a boolean, a finite number or a fixed set of labels. The [model review contract](src/plugins/model-review.ts) distinguishes a trusted tool's input approval from approval to send a message. `onRequest: true` requires a string-to-string Host tool without streaming or a service lease. The same constraints apply to `onResponse`. A separate `onEvent` tool accepts coalesced SSE progress metadata `{receivedBytes, updates}` and acknowledges with a boolean. A separate `onUsage` tool accepts status, optional input tokens and required output tokens, and acknowledges with a boolean. Each tool serves a single stage.

In the [author SDK](src/plugins/author-sdk.ts), `optionalUses` can name one separately approved step after a local result. Its permission also belongs in `meta.uses`. Required input reads remain in `uses`. Optional steps never grant data access to a guest. The authenticated action description can report `availableOptional`, a subset of the declared steps. An unavailable `PluginTask` can carry a closed `issue` category for compilation, dependencies, isolation or timeout. Only an executed test can report exit code 1.

The [v1 contract](src/plugins/manifest.ts) binds one entry to each action. Core owns the [built-in change ranking](src/plugins/ranking.ts). Third-party manifests cannot register that entry. The [author SDK](src/plugins/author-sdk.ts) describes ordinary actions, TSX views and explicitly trusted tools. Each Host tool declares `host.full` and a sample. A text or item stream must match the final output schema.

The [view schema](src/plugins/views.ts) represents `Annotation` and `ActionLink` as data. A destination is a local action ID other than `open`. Neither node carries an event, invocation payload or installation ID. A renderer can display excerpts and action labels as plain text.

The optional `PluginInstallation.restoredGeneration` identifies the content source after automatic recovery. The current `generation` still fences calls. A history row with `rollbackUnavailable` cannot be restored directly under the current contract. `PluginDetails.authoring` identifies the accessible private draft and, for a conversation, its Agent. These display fields are opt-in. Each read and command still requires authorization.

The optional `conversationDraftCount` on `PluginActivity` indicates support for operator review of earlier Agent drafts. `plugin.draft.delete` accepts an explicit `agentId` for those drafts. Omitting it still targets the operator’s own drafts. Both paths require the exact revision.

`pluginRuntimePolicy` lists the distribution, policy revision, shipped features and effects for a launch context. It restricts the features considered during execution. A manifest may describe future entries that remain unavailable. `storePluginRequest` checks the complete decoded request for the shipped ranking. `storePluginSupport` and `storePluginChanges` keep negotiation and incremental reads within the same limits.

`LibraryPluginEntry.recovery` is optional. `restored` reports a new generation based on a verified prior text Skill bundle. `needsRepair` signals a paused, unverifiable package. `delivery` continues to describe projection status. Older consumers can ignore the additional field. An applied `PluginImpact` can include `delivery` for outstanding Skill file changes. The Host can report `pending` or `needsAttention` even for a removed bundle. Older Hosts may omit this field.

A native Skill write can report `appliedItems[].revision`. Compare it with the assigned revision or its pin. Older Hosts may omit it. A `NativeSyncProblem` tagged `pluginSkill` belongs to an installed bundle. The client can retry a normal sync and can detach a direct global target. A receipt confirms a file projection only. It cannot confirm that an active agent turn has reloaded its tools.

With `appliedItems[].waitingForTurn` set, `revision` still identifies the native file in use. A later sync resolves the current assignment, including pins, before replacing it. Absence of the flag gives no reason for a revision mismatch.

A shared workspace Skill with incompatible pins reports `skillIssue: shared_revision` and the affected executors. If `sharedRevision` is present, the operator can resolve that exact assignment conflict with `pin_shared_revision`. A stale decision cannot change unrelated targets.

`PLUGIN_HOME` (`plugin-home`) addresses the selected Host’s catalog for an authorized operator without a workspace. It grants no filesystem or execution access. A real `workspaceId` scopes runtime reads, effects and authorization while the same installation and generation apply across workspaces on that Host.

`PluginDraftIndex` contains only the current author's drafts. `PluginRevision` optionally includes one requested file. `plugin.draft.delete` checks the current revision, including zero for an empty draft. It leaves installed generations intact. Store builds omit the authoring commands.

With `draft-agent-copy`, `agent.create.pluginDraft` carries a [reference](src/plugins/protocol.ts) to the Host, data epoch, workspace, draft, revision and source digest. The initiating operator receives `PluginActivity.editOriginal` for comparison. `plugin.draft.applyCopy` binds that reference to the reviewed copy ID, revision and digest. Neither command carries source text or trial input.

`PluginDetails.authoring` identifies the latest readable draft and, when still available, the exact revision and source digest behind the installation. `PluginActivity.installedRevision` identifies this revision in a draft. Pinning or unpinning preserves the installation generation and existing grants. Pinning expires pending update approvals across the Host. Disabling and recovery change the generation. Pass the current generation, package digest and source digest in `plugin.draft.fork.installed` to copy a specific installed revision. Restricted mobile builds reject `agent.create.pluginDraft`.

`PluginInstallation.sourceCredit` and draft index rows can carry a public catalog attribution or public author repository and the local adaptation flag. Treat these as display text. Address an installation by Host and installation ID, then use its current generation for changes. `PluginDetails.actionAccess` describes required and optional access in installed action order. A missing projection means that details are unavailable.

`PluginDraft.provenance` records where a revision came from. `sourceOrigin` separately tracks the revision used to compare upstream updates. A fork copies only the provenance. `PluginDetails.authoring.installed.provenance` describes the installed revision. If that source is unavailable, `retainedCredit` can still identify the public catalog entry and whether the installed code was adapted. These fields grant no authority.

Use [PluginVersionChanges](src/plugins/changes.ts) to compare actions by ID and dependencies by name. Required and optional permissions, operations, services and hooks are compared separately. A dependency digest covers the locked metadata and verified files. A missing baseline or unknown lock cannot establish that a version is unchanged. `PluginDetails.history` records the full list of selected actions for each generation.

The optional `draft-watch` feature exposes `PluginEditingBase` to an authorized author. Its file map contains package paths and blob digests. A revision of zero represents a new draft. A client can stage multiple files with existing upload and checkpoint commands. Filesystem paths and watcher handles stay local.

`pi-review` adds an explicit `delegate: "pi"` choice to the three model review requests in SDK 1.2. Only an `agent.delegate` action accepts this choice. Its preview includes the runtime version, content digest and exact system role. A `model.request` action preserves its original payload and requires a separate approval.

The [v1 protocol](src/plugins/protocol.ts) adds optional change slots and an installation lifetime, rollback field changes bound to a review digest, and up to ten recent outcomes. A run can succeed with an unknown external outcome. Only a receipt carrying `viewLease` supports `plugin.view.release`. Treat the lease as session data.

The [author SDK](src/plugins/author-sdk.ts) provides isolated actions, TSX panels and static descriptions of trusted system tools. A `host.full` tool requires an explicit version-specific trust decision. Its preview uses the declared output sample.

With `draft-watch`, an optional `editingBase` on a checkpoint binds the Host, data epoch and digest of the previous file set. With `staged-modules`, [test targets](src/plugins/staged-tests.ts) pair JS or TS subjects with `.test` or `.spec` files and up to four same-directory helpers. The operator chooses the paths in the private selection request.

An optional `PluginRunTrace` links an invocation to its source revision and recorded steps through workspace-scoped digests. Built-ins can omit build and approval. `firstResultMs` measures elapsed Host time to the first recorded result. Older summaries remain valid without the trace.

A renderer can declare a subset of v1 view nodes. [Frame presentation](src/plugins/views.ts) can turn a meter into labeled text. A missing required control invalidates the view. `unavailableActions` preserves the order and IDs of unaffected actions. A locked installation can include `dataLocked`. `PluginBuildHistory` carries up to five attempts, with at most six observed steps each.

The optional `wakeParent` field on `agent.delegate` and `assignment.apply` requests asynchronous follow-up. The Host records `Assignment.parentWake` as `armed` or `pending` for eligible requests. An absent field preserves the previous behavior. Pending follow-ups may carry `delegationUpdates` with assignment IDs, statuses and report IDs for batching.

Workspace downloads support up to 4 GiB when writing to disk. The 100 MiB buffer limit applies to whole-file transfers through Desktop IPC. Each preview format keeps its own size limit.

HTML, Markdown (including MDX), SVG, JSON, CSV and TSV previews may include `FileContent.previewTail`. Append it only to `text` from the same response for display. A truncated `text` value stays read-only. If the tail is missing, fetch the original before parsing or rendering. `MAX_TEXT_PREVIEW_BYTES` limits versioned text snapshots and Workbench document previews to 8 MiB.

`Routes.genuiAssetDownloadTicket` addresses the original media of one GenUI surface and asset key. It uses the same download limit and ticket shape as workspace files.

`RelayRuntimeStatus.regions` optionally lists registrations in configuration order. Each entry carries the local index, connection generation, state, edge measurements, tier and quota. A superseded alternate may be parked. Absence is valid for older Hosts. Never use this diagnostic array to select credentials, infer permission or derive a new endpoint.

`HostProofRelayCapabilities.unmeteredReprDigest` is an optional signal for a paired, unmetered Relay session. On an eligible suffix GET, `RELAY_RESUME_DIGEST_PREFERENCE` requests the SHA-256 `Repr-Digest` of the complete representation. The bounds apply to the whole file (1–5 MiB). A prefix must have arrived and more than one quarter must remain.

`HostProofRelayCapabilities.peerRelayUdpRtc` advertises the native UDP pilot on a verified session. The `RPD1` datagram role identifies the local leg on each hop. Each direction has its own 256-packet duplicate window. A gap leaves the binding intact and the inner transport handles recovery. The Relay and each endpoint sign distinct challenges. A signed close retires a binding until expiry.

`peerRelayIce` advertises browser relay support separately. `peerIceSdp` strips gathered candidates and replaces connection addresses before adding one approved IPv4 UDP endpoint locally. `DirectAnswer.maxReceiveFrameBytes` is optional. Without it, DTLS-bound senders use 16 KiB chunks.

`skill-guidance.ts` shares tool selection guidance across the environment header, `ramulus-env` index and retained engine. It only produces text. Host permissions still apply.

`Routes.filePlayback` supports optional segmented workspace previews. `MediaPlaybackInfo` describes the source version, size, duration and audio presence. A part covers 3.2 seconds and is limited to 2 MiB. Clients may fall back to the original preview when the Host lacks this route.

`BrowserCursorEvent` describes an Agent action at normalized viewport coordinates for one session and control lease. `agentCursorLabel` prefers an explicit task title and excludes default prompt-derived Agent titles. `ComputerCursorSettings.idle` is optional. Omission means 30 seconds, `short` means 15 seconds and `control` keeps the cursor visible until control ends.

A completed Companion Plan run records handoff to the Companion. Chat publication is tracked by `CompanionTurn.publicDelivery`. The optional fields `CompanionTriggerRun.quietAction` and `WorkRun.companionQuietAction` distinguish silence from a deferred digest. A digest can link its original trigger receipts through `CompanionTriggerRun.digestOf`. Older records may omit these fields.

An optional `CompanionMemoryRun.restoreScope` of `archive_entry` means rollback restores only one forgotten note and preserves other notes in the same archive. The Host uses the private snapshot manifest to apply the restore. Older records keep the file-level warning.

The optional `CompanionWorkerSession.originMessageId` identifies the public message at dispatch on a chat or CLI Main turn. Legacy records, manually started Workers and background launches can omit it.

`companion.send` accepts an optional `expectedTurnId` for steering. A supporting Host queues a new turn if the target has changed. A withdrawal succeeds only when the accepted `companion.turn.cancel` receipt names the requested turn and reports `withdrawn` as `"true"`.

For an unknown outcome, `companion.turn.check` can return `checkedCompanionId` for an eligible user request or `retryTurnId` for an existing retry. After explicit consent, send the check command ID as `confirmedCheckId` on `companion.turn.retry` under the same authority. Ordinary failed turns do not require this optional field. Older Hosts can ignore these fields. Upgrade the Host before relying on the new checks.

`companion.matter.update` accepts an optional `expectedVersion` from a complete Companion file read. A supporting Host rejects a stale edit with `conflict`. Existing callers may omit the field. The `notes` field contains the Markdown body only.

Library assignments are keyed by executor and optional workspace. The `library.assign` command commits multiple changes to a single entry in one revision. Hook approval still requires the current revision. The `changeLibraryTarget` projection preserves unrelated assignments. The optional `shared` flag in native write records distinguishes files in shared directories from direct assignments.

`NativeSyncStatus.supportsInstructionProtection` identifies Hosts that report `instructionIssue` and `affectedExecutors` for project files. The optional `nativeSync.followWorktrees` list contains Host workspace IDs. Each `nativeSync.localInstructionFiles` entry pairs a workspace ID with a relative file name. Omitted settings preserve existing choices. For a packaged Skill, `NativeSyncProblem.unavailableRevision` identifies a pin whose files the Host cannot verify. The Host leaves the target unchanged. `affectedExecutors` identifies the agents using a shared project folder.

Hosts advertising `NativeSyncStatus.supportsBatchEdit` accept `library.editBatch` for a single disabled, local availability or group change. The command takes 1–200 unique entry IDs with their reviewed revisions. `library.targetBatch` accepts a revision map for assignment changes and checks supplied revisions before modifying the selection.

Library previews carry optional entry IDs and revisions. Native delivery status can include verified instruction paths, withdrawn files and the supported project MCP filename. The version on `library.switchInstructionSet` binds the requested set, assignments and current file contents. Older Hosts can omit the preview capabilities. `portableMcpServer` builds a restricted configuration using distinct per-service variable references and rejects unsafe values or ambiguous keys.

`AgentCapabilities.fastTier` and `ModelOption.supportsFast` describe Fast availability. `ModelSelection.fast` is the single speed setting. Native speed identifiers stay inside Agent adapters.

`EXECUTOR_DISPLAY_ORDER` includes `kilo`, `factory-droid` and `minimax-code`. `AgentCapabilities.readOnlyEnforcement` describes the adapter's protection for read-only tasks. Treat missing values as unknown. `AuthSessionView.requiresLogin` can signal a separate native account requirement after a gateway is saved. Custom ACP definitions can opt into `isolateHome`. The optional `HostCredential.gatewayAuth` hint distinguishes anonymous catalogs from gateway or Agent keys without exposing values. Older records may omit these fields.

An adapter can set `PermissionOption.requiresUserInput` on a native confirmation such as completing a sign-in. `automaticApprovalOption` selects only an `allow_once` option without that flag. Older options without the field remain readable.

The optional `QuestionMode` on `question.requested` and conversation questions distinguishes blocking native requests (the default), `non_blocking` requests and `message` replies. The latter carry a Host-bound `replyTo` native reference. All three use the same human-only `agent.answer` command.

`projectQuestionAnswer` builds the question history shared by the Host and Client. It masks secret values and preserves skipped fields. The Host validates answers before saving them. The Client can use the same projection after a successful command receipt.

`skipPolicy` on a question or blocking preview advertises whole-request skipping (`request`) or whole and per-question skipping (`individual`). Omission preserves the original behavior. A question answer with `answers: null` explicitly skips the request. An empty map still submits an empty form. In a partial answer, `[]` marks an explicitly skipped ID. History uses `status: "cancelled"` with `skipped: true` for a user skip and keeps partial skips in the answer map.

Only `RemoteAccessStatus.lanSetupPending: true` permits preselecting LAN. Confirm the choice with `RemoteAccessConfigUpdate.setupLan` or include `RelayProvisionInput.setupLan` with `onlyIfPending`. An omitted choice leaves LAN unchanged. If the Host reports a stale choice, reload settings before retrying.

`RemoteAccessStatus.relaySetupPending` permits first-use enrollment only when explicitly true. `RelayProvisionInput.onlyIfPending` asks the Host to reject stale enrollment. `RemoteAccessConfigUpdate.declineRelaySetup` records a refusal without modifying any active route. Older Hosts omit the status flag and retain manual setup.

`RemoteAccessConfig.allowNatTraversal` and `RemoteHostBinding.allowNatTraversal` control the Host and device ends of the automatic application path. Each defaults to on when unset. `PendingRedemption` stores the local choice during registration. `RedeemInvite` stays unchanged on the wire. A device needs an affirmative `HostProof.natTraversal` inside its verified Relay session before sending a data-only `DirectOffer` to `HostAccessRoutes.directOffer`.

`NotificationPushTarget` adds a strict channel-neutral Agent, Companion, or Plan destination to redacted Host push payloads. Mobile resolves it to the receiving app's URL scheme. The legacy `deepLink`, `hostId` and `agentId` fields remain for older clients and Hosts.

A paired device can request `pathHints=1` on its Relay event subscription. `RELAY_PATH_HINT` is a droppable SSE comment without an event ID, address or credential. It only suggests another Direct check. Older clients omit the parameter and older Hosts ignore it.

On Relay, an identity request can specify `Routes.snapshot` or `Routes.events` in `RELAY_INITIAL_READ`. The response carries the UTF-8 JSON of `HostProof` as unpadded base64url in `RELAY_INITIAL_PROOF`. Older Hosts send a standalone proof. Older clients omit the request header.

The optional `CloudBillingStatus.lifetimeMax` indicates a reservation (`reserved`) or lifetime access (`active`). Display it alongside the current plan. Quotas still come from the signed entitlements. Older services omit the field.

`CloudBindingStatus.heartbeatFailure` optionally distinguishes a sign-in problem, a temporary network failure and a rejected directory update. `CloudAccountRoutes.localAccess` accepts a local operator’s `CloudLocalSessionRequest` and returns `CloudLocalAccess` without a refresh token, or `null` for a separate session.

`TailscaleDiscovery.serveIssue` and `previousHostPort` are optional for older Hosts. Use `configuredTailscaleOrigin(status)` when offering pairing links. The stored address remains editable while a forwarding problem is being resolved.

With `routes=1`, an authenticated identity response can include `HostProof.tailscale`. Its separate signature covers the Host identity, instance, challenge, grant ID and current HTTPS origin or `null`. The original identity proof remains unchanged. Older clients ignore the extension and older Hosts omit it. Only the operator may request `UpdateDeviceGrant.addTailscale` when the device list offers `canAddTailscale`.

An authenticated `routes=1` proof can also carry `HostProof.lan` for a grant that already allows LAN. A separate signature binds the Host identity and instance, nonce, grant ID and up to eight LAN origins. A signed `null` withdraws previously learned origins. Omission leaves them unchanged, including with older Hosts. The optional `RemoteHostBinding.syncedLanOrigins` tracks this state without changing the grant.

[Release policy](src/release-policy.ts) defines the signed, versioned allowlist shared by release tooling, the supervisor and Workbench. Consumers supply the installed version, channel, platform and local rollout bucket. A verified policy has no authority to change permissions. Clients built with the policy key verify against the same pinned public key as the publisher. A fresh signature is required before an update handoff.

`HostMaintenanceCommand` limits [Host maintenance](../../docs/en/architecture/host-continuity.md#web-host-maintenance) to status, release lookup, review, confirmation and cancellation. `HostMaintenanceStatus` v1 omits paths, process IDs, credentials and raw diagnostics. A device grant can carry `hostMaintenance` only after pairing. Missing or false means disabled. Full scope and `admin` remain mandatory.

The optional `aiSharing` flag in `HostBindingsDocument` records a device-wide sharing choice. A pending redemption can carry the initial decision until pairing succeeds. This preference grants no Host capabilities.

The account lifecycle update adds optional `pendingCloudClaims` to both connection documents. Older documents can omit the list. Preserve it through edits and rollback. A `prepared` claim has never been sent. A verified refusal can mark it `not_issued`. A `submitted` claim or a legacy entry without a phase requires checking the original grant. Keep the record with the device credentials until durable recovery or an explicit end of an unissued attempt. The [Client migration guide](../client/README.md) covers the storage adapter and binding guards.

`AgentAccessSummary.depth` and `Assignment.depth` record delegation depth. The Host imposes no fixed limit on depth, direct children or total tree size.

The optional `Assignment.fromCompanionId` records the initiating Companion on the source Host and data epoch in `fromAgent`. This field is for display only and grants no Agent privileges.

`model-selection.ts` resolves unambiguous catalog aliases, supported effort levels and scoped model preferences. A matching pin takes priority over workspace and global history. A tier belongs to one executor and model.

`companionExecutorSettings` resolves the role and explicit overrides before looking up a pin for the resulting executor. Changing executors clears the previous model, and changing models clears the previous effort and Fast unless the caller supplies them. Optional `mainFast` and `workerFast` distinguish a speed override from an unset preference.

`ModelOption.nativeDefaultEffort` optionally identifies the configured tier when following a native default. An explicit model pick still uses the catalog recommendation.

The optional `AgentSession.updateTurnEffort` targets one native turn ID. An applied update affects later steps only. It cannot confirm a new inference or change future turn defaults.

An adapter that reads session settings between steps can instead implement `AgentSession.updateSessionEffort`. It changes only the effort in the active native session, including its default for later prompts. Return `false` without writing if the change cannot be applied live. Reject an unconfirmed write so the Host can recover before dispatch.

Optional `runtimeModel` on native anchors, imported history, turns and Companion turns records the observed model and effort. Clients keep it separate from model selection and treat missing observations as unknown.

`AgentSession.effortSetting()` optionally exposes the adapter setting at dispatch. `effortDelivery` on a turn records `requested`, `sent` and any native setting readback in `reported`. A null `sent` means no override. The optional `update` holds the latest confirmed change for subsequent steps. An adapter can return `EffortAdjustment` when a live change succeeds at a different level. Older sessions and turns can omit these fields.

The optional `Agent.nativeTasks` snapshot and `tasks.updated` adapter event identify live background work by native session, task ID and optional originating tool call ID. They carry no command text or output. An empty list clears the snapshot.

`Agent.nativeGoal` holds the last confirmed goal for its native thread. The optional `goals` capability requires `AgentSession.updateGoal` and `goal.updated` events. A slash command alone cannot supply this contract. Conversation notes can carry an optional `goalEvent` of `started`, `paused` or `resumed`. The note text remains readable by older clients.

`goalState` allows observation independently of `goals`. A `SlashCommand` may supply verified `goalActions` and mark `goalRequiresTools` when activation depends on tools excluded in read-only mode.

`SnapshotDeferredPart` groups reports, runs, specs and notifications under `activity`, account configuration under `accounts`, and Library entries under `library`. When `ExecutorInfo.deferredSetup` is present, an empty methods list is incomplete. Match it with `ExecutorSetup` by ID and revision before offering sign-in methods.

`Readiness.catalogExpiresAt` records when the Host should revalidate a populated catalog on use. `executorCatalogNeedsRefresh` distinguishes native discovery from client hydration of `modelsOmitted` entries and skips sign-in, installation and unsupported states.

Adapters can implement `probeBackground` for unattended inventory. A selection can supersede this check with `probe`. The optional `background` flag on `auth.readRateLimits` lets an adapter decline passive quota reads that might prompt for credentials.

`Readiness.probeFailure` distinguishes a failed native check from a successfully read empty catalog. `modelRevision` identifies the full catalog even on compact projections. `ExecutorModelsCatalog.revisions` lets a client match each hydrated list to its projection.

`Readiness.catalogFallback` carries a reason and the last verified timestamp when the Host rechecks a list, encounters a failure or empty result, or awaits confirmation of a shorter list. It conveys no authorization or runtime readiness. The optional `configRevision` on a credential or profile changes with its launch configuration and survives routine verification.

`AgentEventQueue` preserves event order while exposing producer backpressure to process-backed sessions and built-in tool streams. Consumers drain queued records before observing the end of a session.

`ContextUsageSummary.compaction` marks the latest compaction. Its `tokensBefore` records the previous window size. A null `contextTokens` at this boundary means the new size is pending.

Optional `frameStyle` on presets and `crop.mask` on image packs keep the version-one frame enum compatible. `crop.focus` is one normalized seed. `crop.outline` is a non-empty polygon of 3–128 normalized vertices and takes precedence. `crop.sourceThumb` distinguishes uncropped thumbnails. A versioned `crop.subjectThumb` describes a centered cutout in the existing thumbnail slot. Its rectangle maps normalized source coordinates to the preview. The selection tag invalidates stale geometry. Older clients can show the underlying frame and may drop new fields when saving. Keep the exported pack to restore them after upgrading.

An optional `pivots.portraitEyes` pair on a still Companion avatar or version-one avatar pack gives the two pupil centers as `[x, y]` fractions of the original width and height, measured from the top left before framing. Existing layered SVG pivots retain their original units. Older Hosts can discard the optional points. The image remains usable and the user can mark the eyes again after upgrading.

Companion settings and Host dispatch share the executor selection rules in `companion.ts`. Worker execution applies the Companion’s main override to the Host worker defaults before applying the Companion’s worker override.

The Companion executor defaults to Full access at first setup on a new Host. Saved Host modes and individual Companion overrides take precedence. Existing Hosts keep Ask when the permission field is missing or the defaults need to be rebuilt. Workspace grants stay independent. Untrusted trigger input and read-only triage always run with read-only permissions.

Voice contracts cover Host models for local offline speech-to-text (`VoiceSttProvider`, `VoiceTranscribeResult`, `VoiceRoutes.transcribe`) and reply synthesis.

Hosts can advertise `LocalVoiceStatus.incrementalDictation`. Clients that see this flag can call `VoiceRoutes.prepare` before sending speech segments. A missing flag keeps single-upload dictation available with older Hosts.

`VoiceConfig.terms` is a Host vocabulary of up to 500 unique terms, each with up to 10 dictation aliases and an optional pronunciation. Each field accepts up to 64 UTF-16 code units. `VOICE_VOCABULARY_ACCEPT` negotiates these limits and `LocalVoiceStatus.extendedVocabulary` signals Host support. A missing value uses developer presets. An explicit empty list stays empty. `LocalVoiceStatus.livePreviewReady` advertises the managed X-ASR bridge. Clients negotiate the extended model catalog with `VOICE_CATALOG_ACCEPT` so older SDKs can still parse status and results.

New model selections must use IDs from the current catalog. When reading older Host responses, `LocalVoiceStatus` filters retired models and `VoiceConfig` and `VoiceTranscribeResult` map their IDs to `null`, preserving the transcript.

`VoiceConfig` supplies defaults when loading settings. `VoiceConfigUpdate` carries only the fields being changed, so adjusting a playback preference preserves the active transcription model.

New voice configurations select `local_neural`. With both Kokoro packs installed, the language defaults are v1.1 speaker 3 (`zf_001`) for Mandarin and v1.0 speaker 3 (`af_heart`) for English. `ttsKokoroAuto: false` pins one model and speaker. Without the flag, existing non-default speakers and other models retain their selection.

The Host advertises supported offline TTS models in `LocalVoiceStatus.ttsModels`. Qwen CustomVoice uses a named speaker from the shared preset list and an optional delivery instruction saved in the Host voice configuration. The opt-in keep-warm preference applies while Qwen is the selected, enabled local model. The Qwen streaming media type specifies mono signed 16-bit network-order samples at 24 kHz.

Pure domain rules, contract schemas (zod), identity and ownership model.

`Host.compatibility` optionally reports the local Host protocol, minimum client protocol and supported features. `Host.buildSha` optionally carries the full lowercase 40- or 64-character build revision; older Host summaries may omit both fields. CLI install status identifies its selected executable as `ramulus`, `ramulus-nightly` or `ramulus-computer`.

`permission-settings.ts` defines Host Agent permission defaults (including `agentProjectScope`: `"all_projects"` by default and in `smooth`/`unrestricted`, or `"current_project"` in `safe`, exposed on `ActorContext.scope.projectScope` and `AgentAccessSummary.projectScope`), workspace memory, Full access confirmation state, and revisioned updates. The snapshot and event decoders carry those settings to consumers, and older stored settings omitting `agentProjectScope` default to `"all_projects"`.

`resolvePermission` shares the preference order between the Workbench and Host. `approval.ts` classifies the original request before shortening literal shell setup for display. The command field retains the full command with recognized credentials masked. The preview and the Agent’s reason are informational and grant no permission.

The optional `linkedAgentId` on workspaces and worktree entries identifies a linked top-level session. `worktree.linkAgent` accepts an active session from a different checkout on the same Host, project and repository. Pass `agentId: null` to clear the link. The creator (`createdByAgentId`) and session workspace (`workspaceId`) remain unchanged.

`normalizeGitCloneInput` accepts pasted `git.exe clone` commands, including a quoted executable path with the PowerShell call operator. Worktree discovery normalizes separators while preserving the two leading slashes of UNC shares.

`HostWorktreeDiscoverySettings` defaults to live discovery and automatic registration of Git worktrees, including those with a detached HEAD. The Host uses these defaults for missing fields and preserves saved choices and ignored paths.

Scheduling contracts describe Workspace-bound automations, run records and their mutations. The calendar module computes deterministic occurrences for a cadence, reference instant and IANA time zone.

Manual and automatic Plan runs carry the turn origin `schedule`. An adapter can use `StartOptions.turnOrigin` and `AgentSession.needsResumeForTurn` when an existing native thread needs different launch options for a scheduled turn.

Account summaries in `McpHealthReport` cover the server’s MCP OAuth accounts and configured header accounts.

`AgentProfileReferences` describes visible bindings, memberships and sessions. `source: "retained"` records ongoing use after a default change. `blocked` covers all dependencies, including those outside the reader’s scope.

`ProfileProbeResult` carries an isolated Agent profile's authentication state and account summary over the Host API.

`accounts.ts`, `model.ts`, `commands.ts` and `events.ts` define local multi-account discovery and safe credential/RT import contracts (`DiscoveredAccountCandidate`, `ProfileImportPreviewResult`, `ProfileImportResult`, `AccountVaultRoutes.profileDiscover`/`profileImportPreview`/`profileImport`) and single-executor account pools (`AccountPool`, `AccountPoolMember`, `AccountPoolMemberHealth`, `ExecutorBindingTarget` / `AgentAuthOverride` `"account_pool"`, per-conversation sticky `Agent.poolLease`, `AgentNativeSession.authTargetKey`, `agent.switchAccount`, `Snapshot.accountPools`, and `pools.updated`).

`UsageExecutorQuota` describes a single account, profile or gateway entry. The quota list and usage summary share this contract.

The Host may set `quotaObservation: true` on `executors.updated` and `profiles.updated` when only quota observations change. Compare the event `seq` with `x-ramulus-seq` on a quota response only within the same Host and grant. Unmarked events still invalidate the full account quota projection.

`quotaHeadroom` uses the tightest applicable numeric window. Once any such window reaches its reset time the combined remainder is unknown until a new observation arrives. A current full window or an explicit provider denial still blocks selection. Text metrics and windows for a different model do not affect this decision.

`UsageSummaryQuery.includeQuotas` defaults to true. When false, the Host can return a summary with an empty `quotas` list so clients can fetch account quotas independently.

[Browser streaming](src/browser-stream.ts) uses an eight-byte big-endian header followed by a JPEG. The header carries a 32-bit payload length and two 16-bit viewport dimensions in CSS pixels. Zero length signals a heartbeat. `BrowserFrameReader` accepts fragmented or consecutive packets and rejects payloads above 8 MiB before allocation. [Image probes](src/image-dimensions.ts) read the encoded size separately.

Import from `@ramulus/core/diff-compact` for conversation item previews and file diff line counts. The Host reader uses this entry point to avoid loading unrelated protocol definitions at worker startup.

The [viewer clock](src/viewer-timing.ts) keeps frame deadlines on the same cadence through small timing variations. It starts a fresh schedule after a stall or rate change. A complete single-frame WebSocket message can supply its payload directly to `BrowserFrameReader.pushMessage`. An immutable Desktop bridge read passed to `pushOwnedJpeg` keeps its header for forwarding. A split packet is assembled once. Callers must keep the backing buffer intact until all consumers finish.

Desktop and Host use the same `BrowserFramePump` to retain just the newest pending image per connection. An optional capture timestamp lets the pump follow the source cadence through variable encoding delays. Local time bounds bursts and releases the trailing frame. An upstream rate limit can disable local pacing while keeping backpressure handling. Only independently decodable images may enter this queue.

The optional `BrowserControlReceipt` on a Browser lease or input request pairs a live stream ID with a positive request number. It identifies the return path for a single write. It grants no access and cannot be used to retry the operation.

The [Browser input contracts](src/browser.ts) keep driver actions relative. A viewer can negotiate `wheel_position` on a live stream. It carries cumulative distances for one gesture, its starting sequence and the current sequence. The Host converts each new position to a relative wheel action before driver dispatch.

When the Host advertises `wheelSamples`, an HTTP position can include up to two earlier samples. They use the same gesture start and consecutive sequence numbers ending just before the final position. Each sample carries its own coordinates, cumulative distances and a 0–17 ms interval to the next sample.

`ComputerOpenSession` requires an existing target ID. `ComputerTargetKind` accepts windows and displays, and `BrowserBackendKind` identifies the Desktop bridge, headless CDP or an unavailable backend. Legacy `smart` input resolves to `background_only`. See [target selection and upgrades](../../docs/en/architecture/computer-control.md#target-selection-and-upgrades).

Computer contracts include binary media framing and the direct WebSocket frame acknowledgment used to bound the receive window. A v1 acknowledgment can carry the viewer's 60 or 90 FPS playback limit. The native v2 socket accepts a 60, 90 or 120 Hz display rate.

The Computer statistics envelope can carry capture and encoder measurements alongside the daemon's outgoing frame rate.

A human `ComputerSession.controller` can include `liveGesture: true` for temporary Viewer input in Act. The lease ID still identifies the only writer. A missing flag keeps the original lease semantics.

Only the Host sends `live.status.changed` on the session’s control channel. It carries no run ID, transcript or metrics. The viewer can refresh the current status with its own credentials.

The optional Live generation fields distinguish a Computer session from a specific model connection. `ComputerLiveInstruction` binds text to a run and command ID. The `live.audio.*` control messages carry a channel ID and run ID. Audio packet sequences are independent of video. Measured Live timings report recent sample counts, P50 and P95. A missing series means there were no samples. The optional action speed controls automated pacing independently of per-click confirmation.

`ComputerLivePlanRequest` binds one to eight ordered steps to `liveRunId`, `planId`, `observedFrameSeq` and `expectedGeometryEpoch` in Standard Live Act. `ComputerLivePlanResult` reports `completedSteps` and the corresponding `results` in order. Each step reports `sent`, `confirmed` or `matched`. Check `stopped` for early termination and `verificationPending` for effects that still need observation.

The optional `AgentLivePlan` on `AgentSession.send` is scoped to a protected operator turn in memory. The adapter can forward incremental arguments to an observation-only reader and acknowledge a view returned with a native receipt. `AgentLiveObservation.duringInput` identifies changed pixels sampled during dispatch. These callbacks and hints stay outside persisted turn input, HTTP command payloads and session recovery. `planInput` identifies the one-based input within the current native plan. `controlReady` marks a requested view after a control becomes available. An optional `prepared` callback can wake one read-only poll for a matching frame and input. The callback carries no coordinates or permission to act. Pi and Codex can also receive a one-time `openingReceipt` callback on `AgentSession.send` for a committed local action. It returns a protected `AgentLiveObservation` or no result and stays out of persisted inputs.

`AgentLivePlan.upcomingWait` binds a digest of the serialized protected view. The optional zero-based `index` identifies the wait target in its control list. For an explicit two-button sequence with a default five-second wait, `firstIndex` can also identify the enabled button to click first. This permits one read-only lookup alongside the original request. Both names and their order must match the approved native call. Without an index the adapter waits for the approved plan to identify the control. It must match the projection and bound image in the current outgoing request before using either. Adapters may ignore the hint. It grants no input authority.

`AgentLivePlan.upcomingPoints` pairs the protected view digest with two to eight distinct zero-based control indices in the operator’s order. This optional hint permits one read-only lookup in the same model. It carries no labels or coordinates. Input still requires native approval for the same targets and Host validation.

The optional `timings.readyToStart` series measures time from a ready realtime tool call entering the Host queue until its handler starts. Calls cancelled before execution contribute no sample. The existing `tool` series measures execution separately. Neither series confirms that the application rendered the result.

The optional `ComputerVisionCaptureMetrics` describes one successful image pull. The source distinguishes recent window pixels (`window_stream`), a complete encoded still (`stream_still`) and a new capture (`fresh`). Durations use microseconds and each process measures its own intervals. The Host IPC round trip includes the native stages.

Standard Live timing series are optional and use milliseconds. `steerWait` covers waiting for the active turn before capture. `attachmentSave` covers attachment creation. `sessionReady` and `attachmentResolve` overlap. `nativeSend` and `nativeSteer` end at adapter acknowledgment. `steerEcho` starts at correction dispatch and ends when the native session echoes the input ID. The echo may arrive before the acknowledgment. `steerFirstText` measures from that echo to the first nonblank text in a linked root assistant message. Both series require a matching echo. `turnFirstText` and `turnElapsed` start at the original send and describe the entire turn, even after a correction. The input-level `feedback` clock starts before capture and includes admission waits. Do not add overlapping intervals.

Optional `feedbackCoverage` counts inputs over the current run. Subtract `estimated` from `matched` to count exact matches. The other inputs are pending, missing or cancelled. The feedback timing window contains the last 64 matches, including estimates. Read coverage alongside the percentiles to identify incomplete samples.

A Host advertising `ComputerLiveRunnerStatus.standardFollow` accepts the optional `computerLiveFollow` flag on `agent.create` and `agent.send` for a specific Live session and run. Only Codex and Pi with image input and steering qualify. An active `AgentSession.observeLive` accepts a protected inline image and untrusted context, including a priority hint for action results. A false return indicates backpressure. The Host samples again instead of queueing the old view. Clients omit the flag when the Host lacks this capability. Older callers keep explicit stills only.

A Live receipt can include the user message `itemId` for a new turn or a correction. Sessions that signal `expectsSteerEcho` require a matching `turn.steerEcho` in addition to acceptance before the Host allows automated input to resume after a correction. An adapter can accept `inputItemId` with `steer`, emit `turn.steerEcho` on a matching native echo and report `afterInputId` on assistant text. A null value indicates an unverified boundary. The Host can project a verified link as `computerLiveInputId` on the assistant message. All fields are optional. An adapter can call the optional `onTurnUnavailable` callback before rejecting a steer when it knows the native turn could not receive that input. A missing acknowledgement or timeout provides no such guarantee.

A stop can include a request ID. Only a matching request, target and confirmed state in `ComputerEmergencyStopResult` establish success. The optional `computerLiveInput` marker on a user message prevents automatic recovery from replaying a protected turn. Older messages remain readable.

[Computer recording](src/computer.ts) defines `ComputerRecordingOptions` for the MP4 destination, frame rate, codec and bitrate preset. `ComputerRecordingStats` separates the requested frame rate from complete source frames, encoded frames, measured FPS and encoder drops. Live viewer presets are independent.

`probeSeq` identifies fresh RTT observations. `allowPublicDirect` and `allowManagedTurn` default to false independently. The managed allocation validates distinct short-lived credentials and relay-only ICE.

No UI, Host, SQLite or provider sessions. Shared by both client and Host sides.

Archive controls can query a single Agent or build one schedule-blocker index for a complete Agent list. Both use the nearest unarchived scheduled descendant, with sibling ties resolved in input order.

GenUI contracts (`genui.ts`, `genui-stream.ts`) define Host-owned inline visual surface metadata, limits (`512 KiB`, max 8 surfaces per message), offline library IDs (`chart`, `d3`, `katex`, `marked`, `react`, `three`), `::genui{...}` directive formatting and parsing, linear streaming HTML/CSS/SVG stabilization (`stabilizeStreamingHtml`, `stabilizeStreamingSvg`, `extractCompleteCssPrefix`), and structural completeness validation (`checkGenuiCompleteness`).

Workspace, project, coordination, terminal, browser, computer, Spec, plan and run URIs preserve an explicit `hostId` in the `host` query parameter. Links without a Host keep their original form. A copied resource ID is local to its Host. Directory epochs and grant IDs stay out of shared links.

Terminal replay cursors count UTF-16 units in the original PTY output, including filtered device queries and excluding mode restoration sequences. A successful process restart keeps the terminal ID and increments `TerminalInfo.generation`. Clients discard prior cursors when this value changes. Older Hosts can omit the field, so clients also reset on a successful local restart. A Host advertises exact per-frame cursors with `TerminalStreamTicket.rawReplayCursors`. For older direct connections the Client uses the single SSE replay event and HTTP input so a disconnect cannot persist an estimated intermediate cursor.

`ToolOutputChunk.offset` and `nextOffset` are byte positions in the original UTF-8 output. Continue from the exclusive `nextOffset` when `hasMore` is true. The field is optional for compatibility with older Hosts.

Use `computeFileDiffLineStats` for tool-reported additions and deletions. An existing count pair survives preview truncation and compact reads. With snapshots, `splitDiffTextLines` normalizes CRLF and treats a final newline as a terminator. `diffLineRanges` returns ordered, zero-based half-open edits for counts, patch generation and previews. The search falls back to a linear alignment for large rewrites, which can produce a longer edit script.

File and diff links preserve the workspace and optional Host. A file fragment such as `#L18C7-L26` carries the starting line and column and the last line. Artifact links preserve the Companion ID. Encoded spaces, parentheses and non-ASCII characters round-trip as path data.

Unified identifier and markup rules (`identifiers.ts`) define built-in executor IDs, multi-Host `<source>~<encoded>` scoping helpers, Ramulus & Native Session ID parsing/formatting (including `custom:<slug>` executors and colons/slashes), prefixed entity classification, canonical `ramulus://` / `artifact:` URI parsing/formatting, generic `::directive{...}` parsing, fence-safe protocol envelope scanning (`<ramulus-*>`, `<carried_context>`, `<system-reminder>`, `<!-- ramulus:human:start -->`), and single-source plain-text/speech/preview/rich-export degradation. See [Identifiers and references](../../docs/en/architecture/identifiers-and-references.md).

Resilient read-model decoding (`text-bounds.ts`, `resilience.ts`) provides UTF-16 surrogate-safe bounded display clamping for Host-projected metadata (`AssignmentBlockerDetail`, `CompanionStreamPhase`, `ComputerTarget`, `CompanionPendingPermission`, `CompanionTurn`, `NotificationRecord`, `BrowserSession`, `Agent.pendingNativeTitle`) and layered fault-isolated decoders (`parseSnapshotResilient`, `parseHostEventResilient`, `parseConversationResilient`) that salvage or quarantine individual malformed records while keeping strict validation on Tier-A structural identity/cursor fields and caller write commands.

- Entry: `src/index.ts`
- Workspace dependencies: none

[Source organization](../../docs/en/architecture/source-organization.md) · [Layering](../../docs/en/architecture/layering.md)

## Worktree contracts

`defaultWorktreeBaseRef` prefers the available remote-tracking default. Ordinary creation uses that ref locally. Without a package or directory selector, creation means a full checkout and omits `sparseCheckout`. Recovery also accepts older operations with an explicit full scope. The optional `WorktreeOperation.baseRef` preserves the original base across recovery.

### Experimental Worktree contracts

The CLI uses `shouldRefreshWorktreeBase` only for an explicit `--from-default` request. `worktree.create` accepts `refreshBase: true` for new branches from `origin/<branch>`. The Host fetches that branch before checking `expectedSparseCommit`. Omit the flag for a local revision, an existing branch or a pinned commit.

`WorktreeReadiness` describes a single checkout at one commit. Index and change summaries, the selected file or package inputs and the saved base comparison can each be unavailable. Counts reflect Git status entries, including collapsed untracked directories. The optional `headRefOid`, `baseRefOid` and `isCrossRepository` fields on `GitPullRequestSummary` let callers distinguish a matching PR from a different revision or fork.

The optional `WorktreeDependencyCheck.paths` contains the committed target and dependency directories so callers can compare the current scope without rescanning manifests.

Optional `sparsePackages` and `sparsePaths` apply to direct and inline Worktree creation. `WorktreeSparsePlan` describes the commit, target packages, local dependencies and combined directories. `WorktreeSparseCheckout` describes the effective scope. Operations may carry the requested revision or previous scope for recovery. The directory write limit does not truncate externally configured scopes on read. A confirmed remote checkout records `Assignment.remoteWorktreeSourceWorkspaceId` so dispatch can recheck the source grant on retry.

`WorktreeSparseChoices` identifies the commit, selectable packages and root directories. `expectedSparseCommit` is optional on `worktree.create` and requires an explicit scope. `WorktreeDependencyPlan` is optional on sparse plans. `WorktreeDependencyCheck` distinguishes missing links, verified links, no required local links and blocked input. It provides no evidence about third-party packages or test results.

`worktree.sparse.add` accepts an optional `review` with `commit` and `currentPaths`. `additionalSparsePaths` removes covered and nested cone roots.

`WorktreeSparseFile` describes one file at the current commit. Only `excluded` carries a suggested `directory` and `currentPaths`. Send `review.file` with an empty `paths` array and no packages. The Host derives the folder and returns `checkedFile` after verifying the file on disk.

`worktree.deps.prepare` takes `workspaceId`, a `packages` list of 1 to 128 selectors and a full `commit` hash. The Host enforces offline pnpm with a frozen lockfile and scripts disabled. A separate command type prevents older Hosts from treating preparation as a regular install.

The operator-only `worktree.deps.install` adds `offline` and `ignoreScripts` flags. With `onlyIfMissing` it can return `links_verified` without starting a terminal. The managed terminal keeps `TerminalInfo.purpose` set to `worktree-deps` even after a rename.

## Magpie

`MagpieCatalogRequest` identifies an existing gateway credential and revision. `MagpieCatalog` contains up to 512 literal route IDs and their reasoning levels. Provider aliases preserve complete `auto/` and `group/` routes.

The Magpie contract defines the Host observation, native desktop launch and the embedded Web session and request envelopes. The gateway address in an observation is a loopback origin. A direct connection accepts a remote HTTP(S) origin with an optional `/v1` and keeps authentication separate. Account selectors and native adapters share the local Magpie endpoint and anonymous key checks. The status projection omits Sync secrets and storage locations. Web payloads belong to the native page and must be treated as sensitive.

The optional `sync.automatic` reflects a known native schedule. For automatic Sync, `background` can describe the gateway role, login item and service. Missing fields are compatible with older Hosts. Treat unknown values as inconclusive.

The Host and native adapters share `hasModelIdSuffix` for model aliases. Provider prefixes may wrap a routing group. Matching a catalog entry must preserve the complete `auto/…` or `group/…` route even when the same catalog contains a bare model with that name.

## Video Studio

`capabilities.markerReview` enables the versioned operator request `reviewMarkers`. It accepts only a project ID, its saved version and an optional `acknowledgeMissingAudio: true`. `studioMarkerIssue` and `studioMarkerNeedsConfirmation` keep export preflight and the Host in agreement about pending checks and incomplete audio. Only the Host reads the microphone files.

Timeline v2 accepts optional `captionStyle` (theme, size, position and word emphasis) and `dismissedTranscript` decisions. Absent fields preserve legacy timelines. Word intervals in `StudioSpeech.words` use half-open source milliseconds. The shared caption plan validates text alignment and maps pages and highlights to output frames. Transcript edits retain the source and reuse the effect-aware timeline transform.

Studio capture and timeline clocks accept 30, 60 and 120 fps. The optional `capabilities.fps120` flag advertises 120 fps support. The selected rate is a target. Display refresh, camera delivery and encoder throughput may each limit the actual rate.

Use `studioOutputPlan` from `src/studio-output.ts` for both the editor and renderer. `timeline.fps` remains the editing and MP4 clock. GIF uses 12 fps with cumulative centisecond boundaries. `capabilities.output` lists formats, resolutions, quality levels, GIF sizes and the pixel rate limit. `studioOutputIssue` checks the selection against this Host and the separate `fps120` agreement. Omit `timeline.output` for legacy projects. Its optional fields are `resolution` (`720p`, `1080p`, `4k`), `quality` (`compact`, `balanced`, `high`) and `gifSize` (480 or 800 pixels on the long edge). Switching format preserves the inactive settings.

The optional `capabilities.pointingHand` carries the Host’s standard PNG and normalized hotspot for the current session. `studioHandFrame` accounts for transparent margins and aligns the same fingertip in the preview and export.

Optional timeline `cursorEffects` controls system shapes, smoothing strength, rotation, blur and ending. A clip can set `cursorHidden` to remove the independent glyph and visual click effects or `cursorRaw` for unfiltered movement. All times for these effects are resolved on the output clock. Legacy samples without a `shape` keep the chosen style.

The Host and draft preview use the same event parser, clip masks, output-frame sampler and cursor sizing rules in `src/studio-pointer.ts`. Seeking backward recomputes the pointer from the requested frame. A leave event or a covered area breaks the path. Free movement uses nearby samples on both sides of the output time. Verified presses keep the original movement during a drag. A completed hold stays visible even when the idle timer would otherwise hide the pointer.

Studio clients send `controlsWindowId` only when the Host advertises `controlsExclusion`. The optional `cameraCutout` capability allows camera capture to request the same flag on a take. Missing flags preserve the overlay layout. Clients may send H.264 camera tracks in MP4 when the Host advertises `cameraMp4`. Older Hosts receive WebM.

`capabilities.captureOperations` enables a UUID `operationId` on a local operator’s `start` and on `resume` with the paused version. `studioCaptureLookup` derives a read-only `get` carrying the original request. `studioCaptureMatches` checks the returned identity and live session. A stop can bind to that `sessionId`. Area capture carries `inputSource` even with cursor effects disabled so a resized display requires a new selection.

For a measured single file, `StudioTake.cameraDurationMs` bounds the video in milliseconds. `studioCameraRange` intersects the offset and known duration with a cut. `studioCameraCoverage` reports available and missing intervals on the original screen clock. Older projects without a duration or a fragment receipt retain their authored layout.

With both `captureControlGuard` and `captureOperations`, Desktop may include `guardControls: true` on a new start or resume. Only the original operator can add `confirmSessionId` to the matching capture lookup once Desktop owns that live session. Plain lookups never confirm control. Omit both fields for earlier versions.

The optional `cameraAbandon` capability enables a separate `abandon` command for interrupted uploads without a readable screen. Its receipt identifies the cancelled upload independently of take numbers, which can be reused on resume. A readable screen still uses the take-bound `cancel` command.

`StudioProject.version` identifies a saved revision. `capabilities.timelineV2` negotiates support for independent effects, mixing and output settings. The effect format itself uses `timeline.schemaVersion: 2` and a required `effects` array in place of inline `clip.zoom` and `clip.masks`. A mix or output setting can require a compatible reader even when the clips still use the original format. See the [Host upgrade rules](../../apps/host/README.md#video-studio).

The transient picture plan expands each timed cover to the source frames it intersects, including frames held across an adjacent cut. It changes neither saved effect ranges nor independent replays of the source.

`studioTimelineV2` converts legacy zoom offsets from clip-relative output time to source milliseconds and makes old masks whole-clip effects in memory. For a legacy zoom that is still the only active lens in its clip, preview and export measure time from the clip’s first assigned frame. A fractional cut keeps its original source position. Multiple lenses in one clip and motions spanning cuts use the shared timeline clock. Each effect has an ID and one or more `parts` identified by `clipId` and a half-open source range `[fromMs, toMs)`. A cut belongs to the right clip. Adjacent parts of the same continuous take can share a motion. `studioTimelineEdit` intersects ranges with surviving clips, extends `extent: "clip"` masks with the clip and assigns new IDs to disconnected copies. A speed change alters the projected duration. `studioSourceAt` maps back to the source and `studioTimelineValid` checks take references and total duration.

Conversion derives effect IDs from the clip ID so deleting another clip preserves locks. Two optional fields preserve the old zoom calculation at a cut. `legacyOverrunMs` retains the rounding difference at the end of a zoom. `legacyZoomEnd` carries the final focus when an old zoom starts at the clip boundary. Trimming away the boundary removes the hint. These fields never extend a mask.

`StudioTimeline` rejects mixed representations, unknown effect kinds, duplicate IDs, broken references, overlapping zooms and more than 32 simultaneous masks. A disabled zoom still occupies its interval. `studioFrameAt` evaluates framing and covers on the editing clock. `studioProtectionReduced` compares the combined opaque coverage on surviving source intervals. A highlight adds no protection. `studioEffectPointer` filters the events used for pointer feedback and `studioZoomSuggestions`. The Host checks locks and authorization on every proposed replacement.

`crop` and `cameraCues` belong to a clip. A crop uses normalized source coordinates and leaves the output aspect independent. A camera interval overrides the base layout, with optional crop, mirror, brightness and warmth. Zoom effects support classic, loupe and instant styles, an optional pan endpoint and `enterMs` / `exitMs`. Version 1 `StudioStyle` is an allowlist of visual settings. Media references, timing, masks, devices and permissions stay outside the preset.

For word emphasis, `studioCaptionWords` checks the text and ordered source times in `StudioSpeech.words`. `studioCaptionPages` maps matching words to frames using the clip rate and frame budget. Unmatched captions retain sentence timing. Schema version 2 stores appearance in `captionStyle` and rejected suggestions in `dismissedTranscript`. `studioReviewTranscript` rechecks a suggestion against the current edit before applying a cut or speed change.

`studioAudioPlan` selects microphone or embedded sound, then a distinct system or application track. With `legacy` mixing a secondary track accompanying a primary source uses a factor of 0.24. `equal` uses unity and `custom` uses absolute gains from −60 to +12 dB. Mute is independent. Background audio and up to 32 non-overlapping voiceovers use output time and library source offsets. `studioReplaceVoiceover` retains the previous narration on either side of the accepted interval. `studioMixDynamics` selects the noise gate and ducking for the whole timeline. Keep silent inputs connected so speech can still lower a background track that starts on the next cut.

A punch-in through an existing fade can retain its original duration and offset in `fadeInRamp` or `fadeOutRamp`. The corresponding fade length must match the portion left in the region. These optional fields preserve the original gain through repeated replacements. Check `studioCanReplaceVoiceover` before importing new audio.

`studioOutputPlan` rounds cumulative clip durations to frame boundaries and flags a clip that rounds down to zero frames. Canvas size, frame count and quality inform the size estimate. `StudioDelivery` records the measured file properties for one revision.

The curves and colors for built-in Studio backgrounds live in `src/studio-art.ts`. Cursor appearance, smoothing and idle hiding are optional timeline fields. Existing timelines keep their original behavior when these fields are absent.

## Configuration contracts

Single, row and batch Library assignments share `changeLibraryTarget`. Enabling without `pinnedRevision` preserves the existing pin and order. An explicit `0` tracks the latest revision even under a pinned global default. Only a workspace can use `inherit` to clear its override. Disabling and inheriting exclude revision selection. Pausing is independent of assignment.

Library contracts distinguish the assignment revision, verified native delivery and session adoption. Optional revision file metadata reports availability, file count and digest. Project bundle v2 carries portable resources, disabled targets and pins. The Host returns per-resource actions and a review version. A missing field on an older Host leaves the evidence unknown.

The active instruction set comes first. Additional sets apply in the declared order to the listed Agents. An empty list leaves an additional set inactive. Explicit Skill calls resolve by source and relative location, including renamed installations. Shared MCP servers accept `callTimeoutSec` from 1 to 1800 and `idleTimeoutSec` from 15 to 86400. Direct connections retain their native limits.

`settings.ts` defines the explicit preference keys, scopes, allowed values and target message contracts. Add each new writable key with its settings item and validation rule. `configuration.ts` defines limited session, launch and Library views. Keep credential content and native instruction text out of these views.

`general.workbenchView` is device-scoped and defaults to Threads. The legacy `general.mobileWorkbenchView` key still accepts `threads` and `worktrees` and reports the effective device choice.

The operator views `SessionIdentity` and `LibraryConsumers` distinguish a proposed account from a lease and a recorded adoption from a future assignment. `PluginImpact` carries an opaque review version. `McpHealthReport` keeps the observed tool list separate from the enabled subset. An unknown enabled subset is nullable. The optional `LibraryEntry.serverRedacted` marks a partial, read-only projection of protected connection settings. `McpLoginStatus` exposes the flow ID, state and expiry only.

An existing conversation's `accountTransfer` holds a pending selection. Its `agent.send` approval references an operator-bound review receipt using `accountTransferConsent.reviewCommandId`. Edits require a new review. `agent.create` uses the separate `carriedContextConsent` contract. A fresh start stores `accountContextStart` on actual dispatch so later reconstruction cannot silently include earlier turns. Explicit resends identify the failed turn and destination revision through `resendOf`.

For a read-only receipt check, send `RECEIPT_MATCH_HEADER` with `v1.` and a lowercase SHA-256 digest of the UTF-8 request representation. `commandReceiptPayload` takes a schema-normalized command and sorts object keys recursively, preserving array order. `accountWriteReceiptPayload` encodes the method, path, expected revision and body as a JSON tuple. DELETE uses an empty body. A reviewed change uses the exact versioned JSON bytes. Only a matching GET adds `requestMatched: true` to the response. The stored `Receipt` stays unchanged.

The `AccountChange` contract distinguishes resolution from a reviewed binding or pool edit. `AccountImpact` reports affected scopes, fallback bindings and active lease references. The version binds the proposal to the Host and the relevant records. `selectExecutorBinding` uses workspace, project and executor scope in that order. Session overrides take precedence at launch.

Use `agentPreferenceOperation` to check action eligibility before applying the Host's live authorization rules. `ComposioOAuthInput` and `ComposioApiKeyInput` share assignment validation. `AccountReadback` distinguishes observed, mismatched and unknown native outcomes. `AccountImpact` separates identity changes, launch settings and active leases.

`SkillFileChange` distinguishes preview (omit `expectedHash`), creation (write with `null`) and replacement or deletion (supply the reviewed hash). `SkillFileResult` reports the previous and current hashes, byte count and outcome without including the file contents.
