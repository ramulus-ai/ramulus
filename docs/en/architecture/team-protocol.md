# Team collaboration protocol and acceptance

[简体中文](../../zh-CN/architecture/team-protocol.md) · [Team collaboration](teams.md) · [Device access](remote-device-access.md) · [Documentation](../index.md)

**Nightly preview.** Settings → Teams defaults to the current Ramulus sign-in. For local Web development, set `VITE_RAMULUS_DISTRIBUTION=nightly` when starting Vite. A managed deployment must serve `/v1/teams` and its subroutes on the official cloud account API origin and verify the account identity. Client support alone does not establish service availability.

Each request checks the active account and session and reuses the account module’s refresh logic. A self-hosted address uses a separately entered key. A Host binding alone cannot sign a member in. If the cloud service is unavailable, retry or use previously registered teams while their policy is valid. Conversations and file reads go directly to the Host.

## Running the preview

Run the authority separately from every shared Workspace and Agent account. From a source checkout, set `RAMULUS_TEAM_HOME` to a private absolute directory, `RAMULUS_TEAM_ORIGIN` to the public HTTPS origin and optionally `RAMULUS_TEAM_PORT` to a loopback port. Defaults are `~/.ramulus-teams` and `http://127.0.0.1:4390`. Keep the issuer key and database together in protected backups. Use a single process and a reverse proxy that preserves authorization headers, JSON bodies and long polls. Only expose the required routes. Never expose a local operator token through the proxy.

```sh
pnpm --filter @ramulus/host teams account "$ACCOUNT_ID" "$DISPLAY_NAME" "$NEW_KEY_FILE"
pnpm --filter @ramulus/host teams
```

Provision each account once. Deliver its new mode-0600 key file privately. `teams rotate "$ACCOUNT_ID" "$NEW_KEY_FILE"` replaces the login key. Revoke lost devices separately. Setting `RAMULUS_TEAM_CLOUD_ORIGIN` on a new instance selects a compatible account verifier instead of local keys. Pin the account source to the database. Only configure an origin trusted with account tokens. This integration is experimental.

1. For local accounts, expand **Connect to a self-hosted team service** under **Settings → Teams**. Enter the trusted origin and key, create a team, then invite an account ID. Send the code privately. The intended account has 24 hours to accept it once.
2. Under **Team Hosts** or **Manage**, administrators can expand **Add from my Hosts** to request a machine from the current account. The request expires after ten minutes and can be withdrawn. On the target machine open **Settings → Teams**, select the same team and choose **Review sharing**. Local setup can also start directly with **Add Host**. Check the member and team, select dedicated Workspaces, review the suggested HTTPS routes or enter an address, and confirm the access ceiling. Grant access in the member table, including an explicit cell for yourself. A synced revision confirms policy receipt only.
3. Under **Team Hosts**, check your member name and choose **Register and connect** beside an authorized Host. You may also register the browser separately. You can edit the device label before registration. Changing the label preserves the member identity and grants. Open an authorized Host from the sidebar or mobile conversation list. The same Workbench tabs, splits, scroll behavior and file editor serve every team connection. The browser remembers the non-exportable device key and permitted addresses in IndexedDB. Signing out of the directory leaves this device available for direct access. Forget it on a shared computer and revoke it at the service to invalidate other copies. File access includes at most 1,000 entries per directory and text previews up to 256 KiB. Inspect every shared file for secrets.
4. The operator CLI supports `host team status` and `host team configure --stdin` with [TeamSharingInput](../../../packages/core/src/teams.ts). To add a CLI member device use `host team register --issuer "$ORIGIN" --team-id "$TEAM" --name "$DEVICE" --device-file "$NEW_FILE" --stdin` with its account key on standard input. Store the private device file outside shared paths. The CLI captures permitted addresses at registration. Run `host team refresh --issuer "$ORIGIN" --team-id "$TEAM" --device-file "$NEW_FILE" --stdin` with the account key to refresh those addresses or recover a registration whose response was lost. A missing or revoked device requires a new registration. If a selected folder changes, review it locally and pass its current `workspaceOptions[].replacement` under `confirmRoots[workspaceId]` when configuring sharing. For subsequent `host team snapshot`, `files`, `command` and `receipt` calls supply `--team-id`, `--host-id` and `--device-file`. Files take `--workspace-id` and an optional relative `--path`. Commands take a unique `--command-id` and a `TeamCommand` on `--stdin`. Query the receipt by the same ID after a lost reply.

### Restricted execution

Keep the Host read-only until the operator provides a dedicated non-root Unix account inside an isolated environment. Restrict mounts, credentials, network and writable directories to the team. Run `pnpm --filter @ramulus/host team-runner "$CONFIG"` there. Its private JSON configuration contains an absolute `socket` path, the Host identity's `hostPublicKey`, a fixed native `executor`, a `model` string or null, and a `workspaces` object mapping approved IDs to dedicated directories in the runner. Mount the same shared content on both sides. Limit the socket directory and shared group to the runner and Host. Set `RAMULUS_TEAM_SOCKET` on the Host, restart and opt into collaboration. The Host checks socket ownership and permissions. The operator is responsible for actual system isolation. Use one trust domain per runner. Never reuse personal Agent homes.

The runner accepts an optional `models` array such as `[{"id":"review","efforts":["medium","high"]}]`. The configured default is included automatically. A signed description request reads this catalog without starting a turn. A member can set a model and optional effort per message using the Workbench picker. Host and runner both check this choice. A queued message keeps its selection. With older runners the configured default remains in effect. The Sessions and Agent structure panels show active team runs and child lifecycle details. Personal sessions, credentials, child prompts and child output stay private.

A Host advertises optional `tree`, `changes` and `gitDiff` capabilities. File search and references cover the approved workspace, including unopened directories. Search is bounded to 10,000 files and 2,000 directories and skips build and vendor folders. Older Hosts support loaded directories only. Git reads cover the branch and existing visible files. To share staged and unstaged patches for readable text files, enable `gitDiff` in local sharing settings. Review past content first. A patch can include deleted lines. Turning this option off changes the sharing revision and invalidates earlier grants. Git writes and arbitrary commit reads remain unavailable.

In **Review sharing**, select **Collaborate** and **Allow direct file edits** to enable `fileWrite`. Existing shares stay read-only for direct saves until the operator opts in. This lets a collaborator modify existing visible UTF-8 files up to 256 KiB without Agent approval. The Host checks the version and revalidates the grant, root and file identity before replacement. A conflict preserves the draft. Reload or overwrite the reviewed version. A lost response is recovered by command ID. An interrupted replacement without a confirmed receipt has an unknown outcome.

An updated isolated runner advertises `attachments`. Collaborators can pick, drop or paste images and files into the composer. Each message accepts up to 16 attachments, with the same 20 MiB image and 50 MiB file limits as personal messages. The Host binds uploads to the current device grant and Workspace. Other members can read them only through a visible message. Queued edits preserve attachments. Only attachment metadata travels in snapshots. The runner checks each signed digest and removes its private copies when the turn ends. Older runners continue to accept text.


**Preview limits.** Direct HTTPS or loopback only. No official deployment, built-in sandbox, automatic issuer key rotation, per-action administrator reauthentication or guaranteed offline withdrawal notification. Remove the Host in the directory after offline unlinking. The Host stores team snapshots and receipts in existing SQLite key-value storage. It refreshes policy on cold start, interrupts pending messages on recovery, and marks uncertain runs unknown. Conversation history is a complete projection, so keep teams and histories small. Each window shares one session per device and Host. Drafts and file references stay in memory across tab changes. Disconnecting, replacing the device, losing access or reaching policy expiry clears the session. Layout restoration never reconnects automatically. The remaining sections describe the target design and acceptance criteria. Section 4 lists the current wire interfaces.

## 1. Trust and storage

The team service determines who can access each Host. A Host receives a signed access snapshot for itself and checks resources locally. One background refresh covers all sessions, queued messages and background runs. The Host can continue checking the initiator’s access after the client closes. The first version uses full snapshots. Traffic grows with the number of authorized devices on that Host.

| Owner | Records and constraints |
| --- | --- |
| Team service | Each `Team` trusts one issuer. Each account has at most one active `Member` per team with a profile, administrative role and status. Identify accounts by authentication source and subject. Use names and email addresses only for display or invitation checks |
| Team service | A `Device` binds a member, public key and status. `TeamHost` binds the Host identity, public key, data epoch, enrollment ID and necessary routes. Disclose connection details only to authorized members |
| Team service | Each `Access` record is unique on `(memberId, enrollmentId)` and grants `read` or `collaborate`. Absence denies access. An `accessId` identifies a continuous grant. Replace it on a level change or a new grant after revocation |
| Host | Persist the team and issuer, versioned local sharing selection, current signed snapshot, highest known revision, device bindings, resource attribution and receipts. Keep identity keys in secure storage |
| Client | Hold account sessions, the device private key and per-Host bindings. Partition cached data by authorization scope. Send account tokens only to their own team service |

Keep the same `memberId` across name, device and access changes. Issue a fresh `deviceId` on key replacement. Rejoining after departure creates a new membership. Old attribution retains the original ID. Model team membership separately from the `memberId` used by [model account pools](../../../packages/core/src/items.ts).

**Managed and self-hosted deployments share a protocol.** The managed service integrates with [cloud accounts](../../../packages/core/src/cloud-account.ts). The self-hosted service includes local accounts and device registration. The operator initializes the administrator locally. Protect signing keys separately and back up the database. Reconcile enrollment and policy revisions after restore. If record integrity is uncertain, suspend renewal and reconfirm enrollments and grants. Changing issuer requires fresh enrollment. The service needs no access to Workspaces, executors or model credentials.

## 2. Joining, enrollment and departure

1. **Members.** Bind a revocable, expiring, single-use invitation to the team and intended account. After sign-in and team confirmation, consume the invitation and create membership atomically. Reauthenticate administrators for role changes, collaboration grants and Host enrollment. The last administrator must transfer the role before leaving.
2. **Devices.** Generate a persistent key and prove possession in an authenticated account session. Keep the private key in secure device storage. Require fresh identity verification to add or reset a device. A lost device and the work it initiated can be revoked independently. Removing a member covers all their devices.
3. **Hosts.** A team administrator initiates a time-limited enrollment. The local administrator checks the issuer, team and Host fingerprint, then confirms the Workspace selection and access ceiling. The Host proves possession of its identity key. Issue a new `enrollmentId` after both confirmations. The machine identity can only maintain its routes, read and acknowledge its policy and withdraw its enrollment.
4. **Departure.** A local administrator can pause sharing offline. Unbinding immediately invalidates the local enrollment, sessions and device mappings. Report it on reconnect. Removing a Host stops discovery and renewal and triggers revocation. Dissolving the team requires administrator confirmation and revokes all invitations, memberships and Host enrollments. Each Host retains its data and attribution. Reenrollment keeps old conversations private.

Team administrators can grant themselves access. Record the actor, target, previous and new values and revision for each change and notify the affected local administrator. The Host can narrow access or stop sharing. A team invitation cannot issue personal device permissions.

## 3. Signed policy and device sessions

Use an established signed token library to verify `TeamPolicyV1`. Fix the token purpose and allowed algorithms. Select a trusted key by key ID. Follow RFC 8725 section 3. The logical fields below include only members authorized for this Host and their active devices.

```text
TeamPolicyV1
  iss, aud = hostId, teamId, enrollmentId, hostKeyId, dataEpoch
  revision, iat, exp, status = active | revoked
  members[] = { memberId, accessId, level, devices[] }
  devices[] = { deviceId, publicKey }
```

- **Validate the source.** Check issuer, signature, purpose, Host identity and key, team, enrollment, data epoch, time, status and uniqueness of members and devices against the enrollment. Update verification keys only from trusted locations. Briefly overlap public keys during rotation. Disable compromised keys and reconfirm trust. A `revoked` status ends the enrollment and clears its grants.
- **Limit validity.** Sign from the latest committed grants with `exp - iat` of at most 15 minutes. Each Host refreshes every 5 minutes and receives immediate change notifications. A network failure leaves the current snapshot usable until expiry if no newer revision is known. Receipt time never extends its lifetime. Check time after sleep. Clock rollback or database restore suspends access until online reconciliation.
- **Prevent rollback.** Changes affecting access increment the Host’s `revision`. Persist the highest known revision. Reject lower revisions and allow renewal at the same revision only for identical policy content. An event can deliver the new snapshot for atomic application and acknowledgment. If only an authenticated higher revision arrives, pause reads, writes, events and execution under the old policy until the full snapshot arrives and access is rechecked. Periodic refresh recovers missed events. Revalidate on restart.
- **Bind the device.** The client verifies the [target Host identity](../../../packages/client/src/remote-host.ts). First binding requires connectivity to the service and pins the Host key. Key changes require confirmation. The Host verifies possession of the device key using a single-use challenge bound to team, enrollment, device and Host. Resolve identity from the snapshot. Ignore author claims in the request body. Reconnects can use an unexpired snapshot.
- **Authenticate requests.** The Host issues a short-lived team session token bound to the device key and valid only on that Host. It expires no later than the snapshot. Check proof of possession, token binding, method, target, freshness and replay identifiers under RFC 9449 section 4.3. Require verified HTTPS or an end-to-end encrypted channel. Bound devices on a valid snapshot can prove possession again and renew locally. Recheck access on every request. Reauthenticate streams before expiry or close them.

The existing `cloud-claim` [owner pairing](../../../apps/host/src/connections/devices.ts) issues full device access. Writable `scoped_device` [external authentication](../../../apps/host/src/server.ts) includes `operate` and `dispatch`. Both exceed team collaboration scope. Authenticate team identities separately. Never interchange team credentials with a personal `DeviceGrant`, account token, browser session or Agent token.

## 4. Current interfaces

See [Core contracts](../../../packages/core/src/teams.ts) and the [Client SDK](../../../packages/client/src/team-client.ts).

| Method and path | Operation |
| --- | --- |
| `GET/POST /v1/teams` | List memberships or create a team |
| `GET /v1/teams/{team}` | Read the directory projected for this account |
| `POST /v1/teams/{team}` | Submit a versioned TeamUpdate for invites, roles, devices, enrollments, access or dissolution |
| `POST /v1/teams/{team}/accept` | Accept an account-bound invitation |
| `POST /v1/enrollments/{team}/{id}` | Sign a confirm, policy or leave request. Report the applied revision and optionally wait for a change |
| `GET/PUT /api/team/sharing` | Local operator reads and updates shared Workspaces and maximum access |
| `POST /api/team/challenge` | Prove Host identity and issue a device challenge |
| `POST /api/team/session` | Verify device proof and issue a short-lived session |
| `POST /api/team/request` | Device-bound snapshot, file reads and saves, attachment reads, command or receipt |
| `POST /api/team/upload` | Signed upload metadata and the original binary body with an optional thumbnail |

The optional `requestHost` change records only a machine identity. Administrators see these entries in `requests`. The service rejects grants until confirmation. The target operator supplies the address and reviewed direct routes in the Host-signed `confirm` request. Existing single-origin enrollment and signature formats still work. Upgrade the service, Host and client together for remote requests. With older versions start on the target Host using a single address.

The SDK uses the same automatic route selector as cloud pairing. It races identity challenges only, checks each proof against the registered Host key and data epoch, then sends the device proof on the winning path. The registered origin remains the canonical proof URL. A transport failure permits one new selection for reads. Writes recover by command ID. Team sessions never import personal device grants, Relay credentials or unencrypted LAN routes.

Administrative writes carry an idempotency key and the expected revision for existing records. On conflict refresh the view and request confirmation before overwriting. Return `401` for invalid authentication, `403` for insufficient access, `404` for invisible resources and `409` for conflicts. Return `503` with `team_policy_expired` when policy expires without renewal. Clients handle the reason without falling back to a more privileged identity.

## 5. Host enforcement

Resolve a distinct `TeamPrincipal` at the [Host request boundary](../../../apps/host/src/server.ts) and pass it to reads, events and [command handling](../../../apps/host/src/application/commands.ts). Bind `authorityId` to issuer, team, enrollment, member, device and `accessId`. Ordinary renewal keeps it stable. Reject invalid or conflicting credentials and routes without team authorization. An empty `grant` must never imply local administrator access.

```text
allowRequest = validSession && currentPolicy && activeMember && activeDevice
            && accessAllows(action) && localCeilingAllows(action)
            && explicitlyShared(resource) && ownershipAllows(action)
```

- **Reads.** Resolve the Workspace and enrollment from the resource itself. Expose only necessary project metadata, shared files and team conversations. Apply the same rules to snapshots, history, search, attachments, thumbnails, notifications, previews and event replay. Hide absolute paths, private logs and administrative credentials. Check the shared root at file open and deny links outside it. Prompt administrators to check for sensitive directory contents before sharing.
- **Writes.** Reuse resource resolution from [device scope checks](../../../apps/host/src/connections/scope.ts). Allow constrained forms of `agent.create`, `agent.send`, `agent.followUp.edit`, `agent.followUp.withdraw`, `agent.stop` and `agent.answer`, signed attachment uploads and approved `writeFile` requests. Check references and attachments field by field. Allow queued sends only. Deny preemption, execution overrides outside the approved model catalog and out-of-scope references. A matching `groupKey`, a shared repository or a Workspace move cannot expand access. Deny other commands by default.
- **Delegated execution.** Capture initiator, device, grant and scope on admission. Before dequeue, approval, tool use or an external effect, intersect that original grant with current access, local limits and the [Agent’s own permissions](../../../apps/host/src/application/agents/access.ts). Closing the client preserves that delegation. Child tasks cannot widen it. Prohibit cross-Host dispatch, personal session imports and schedules that extend access.
- **Execution environment.** The local administrator designates a restricted runtime and model. Use process isolation or a restricted OS account. Expose only shared directories, required tools and necessary network access. Isolate the Host data directory, management ports, personal credentials and unrelated resources. Enforce OS limits on native processes. Application path checks alone are insufficient. Offer only reads if isolation is unavailable.

### Concurrency, attribution and recovery

| Object | Host attribution | Rules |
| --- | --- | --- |
| [Workspace and Agent](../../../packages/core/src/model.ts) | `createdByMemberId`, `enrollmentId` | Record only reliable attribution. Preserve original Agent provenance. Mark only new team conversations as shared. Moving directories or switching identities keeps personal history private |
| [Message and queue item](../../../packages/core/src/items.ts) | `authorMemberId`, original grant | The Host assigns order. Only authors may edit or withdraw their pending messages. Never preempt another member’s turn or combine different authors’ messages in a turn |
| Turn and approval | `startedByMemberId`, device, grant, `turnId`, `requestId` | Inherit the initiator from the queue item. Stop must match the expected turn. Approval must also match a pending request. Other authorized devices of the initiator can respond. Reject stale turns, duplicate decisions and insufficient access |

Admit one turn per Agent at a time. Commit authorization checks, attribution, state, events and receipts through the Host transaction boundary. A team stop requires `expectedTurnId`. Recheck it immediately before stopping. The local administrator can issue an emergency stop but cannot approve on a member’s behalf. After a lost response, look up the receipt under the same authority and command ID. Retries preserve the payload. Other identities and revoked callers cannot read the result. Never automatically resend an external effect with an unknown outcome.

### Revocation, caching and audit

1. In one transaction update grants and revisions, record the administrative audit and schedule notifications. Cover every enrollment affected by member removal, device revocation, downgrade and Host removal. Allow a final revoked status to reach a terminated enrollment.
2. On revocation, local scope reduction or expiry, block new actions and cut affected streams and downloads. Invalidate pending approvals, remove queued messages and request cancellation of affected runs and children. Rebuild subscriptions under read access after a downgrade. Request termination if a restricted process cannot pause.
3. Acknowledge a revision only after enforcing it. Show “Saved”, “Awaiting Host sync” or “Applied” in the service. Record termination separately and show “Outcome unknown” if unconfirmed. Recheck grants before accepting work after recovery. Never restart expired work automatically. A new grant cannot revive old sessions or cancelled work.
4. Index the [connection directory](../../../packages/client/src/host-directory.ts) by identity and Host together. Keep personal and team credentials, fallback routes and project aggregation separate. Partition [caches](../../../packages/client/src/local-cache.ts) and [cross-tab event streams](../../../packages/client/src/shared-sse.ts) by `authorityId`, `hostId`, `dataEpoch`, effective access and local sharing revision. Reuse them on unchanged renewal. Limit offline display to known expiry and clear affected caches on revocation. The Host returns current scope, sharing revision and expiry on session establishment and renewal. Revalidate before resuming events and refresh the snapshot if the cursor is invalid. Keep drafts private per identity and remove team copies on sign-out.
5. The team service keeps independent administrative audit records. Hosts log member, device, target, command ID, policy revision, decision and result. Omit messages, keys, access tokens and absolute paths. Local logs cannot establish what occurred on a compromised Host.

## 6. Integration and compatibility

| Module | Work required |
| --- | --- |
| Team service | Share interfaces, signature verification fixtures and permission tests across deployments. Coalesce refreshes and notifications per Host. Keep approvals, files and messages off this service |
| `packages/core` | Define identity, access, attribution and capability negotiation. Add compatible fields to [commands](../../../packages/core/src/commands.ts) and events, with separate team contracts |
| `apps/host` | Application handles authorization, queues and revocation. Connections handle verification and subscriptions. Add tables and nullable attribution fields through [sequential migrations](../../../apps/host/src/storage/migrations.ts) with WAL-consistent backup before upgrade and atomic recovery on failure |
| `packages/client` | Own proof of possession, per-identity connections to the same Host, cache isolation, event recovery and receipt lookup. Share capabilities across clients and invalidate stale views immediately when access narrows |
| `packages/workbench-ui` and CLI | Reuse [conversation content](../../../packages/workbench-ui/src/workbench/UserMessageContent.tsx) and [scroll behavior](../../../packages/workbench-ui/src/workbench/use-thread-scroll.ts), [avatars](../../../packages/workbench-ui/src/ui/EntityAvatar.tsx) and [wizards](../../../packages/workbench-ui/src/ui/Wizard.tsx). Require explicit team and Host selection in the CLI. Show effective access, initiator, expiry and recovery in English and Simplified Chinese |

Require both sides to negotiate `team.v1` before opening a team session. Retain personal mode for older versions and show an upgrade prompt. Never fall back to owner pairing after failed team access. Historical records without team attribution stay private. Before rollback, stop sharing, revoke enrollment and preserve local data. Recover using a compatible version or the pre-migration backup. Check the latest service revision before resuming.

## 7. Implementation and acceptance

These criteria apply to the future implementation. Documentation checks cannot establish feature acceptance.

| Stage | Required outcomes |
| --- | --- |
| Read access and identity | Run the same suite on both deployments with one team, multiple members, two Hosts and multiple devices each. Invitations cannot be reused. Regular members cannot discover Hosts without a grant. Reject wrong team, Host or device, expired enrollment, invalid signatures, replay and stale policies |
| Read isolation | Check Workspaces, sibling Worktrees, personal conversations, project aggregation, search, attachments, events and caches. Switching members or returning to personal access on the same Host cannot mix data. Revocation never triggers fallback to a valid personal pairing. Audit self-grants. The local administrator can stop sharing offline |
| Collaboration and revocation | Enforce read-only access without isolation. Preserve attribution under concurrent sends and serialize turns. Late stops cannot affect the next turn. Only the initiator can approve. Departure, device revocation, downgrade and expiry during an outage block further actions, including queued work, child tasks and runs. Losing a response never duplicates a send |
| Clients and reliability | Cover direct and encrypted Relay routes on desktop, landscape and portrait tablets, phones and CLI. Exercise service outage, loss of the only Relay, Host restart, missed events, clock anomalies, signing key rotation, mixed versions, database upgrade and restore. Preserve personal mode |
| Performance and observability | An established session makes zero synchronous team service requests to open a conversation, send a message or approve. Measure cold start, warm switching, snapshot size, revocation acknowledgment latency and run termination outcomes. Verify that a failed refresh preserves valid access and that offline authorization ends within 15 minutes of original issuance |
