[简体中文](../../zh-CN/product/ai-account-center.md) · [Documentation](../index.md)

# AI accounts and conversation routing

Open **Settings → Accounts & models** and check the Host. Native CLI sign-ins, model gateways and API credentials, isolated accounts and account pools each have their own section on this page. Search by service, organization, email or alias to narrow the sections in place. Check the organization before choosing between accounts with the same name.

## Choose the scope

Open the account menu in a draft or conversation to check the selected rule at the top or open account management just below it. With eight or more other choices, search by the account, organization or service shown in the menu. Press Down Arrow to focus the first matching choice. Escape clears the search. Typing does not switch accounts.

- Use the chat action on an isolated profile to open a separate draft. Select the account name next to the composer to check its identity, quota, reset time and what happens at the limit. Cost warnings and problems that need attention stay visible. The original draft remains in its tab. A changed Host, workspace, login revision or executor can require a new selection.
- A saved key with one compatible executor opens its draft directly. When several executors are available, select one. If no workspace on that Host is available, use **Select Workspace** to select or add one. The folder wizard stays on the account’s Host. Choose **Done** to return, then select the new workspace and confirm the draft target.
- To add a second login, choose **Add account**, select an executor with isolated profiles, then create or mount a directory on the selected Host. Complete its sign-in and wait for verification. Creating a profile does not make it the default. A repeated login can identify the same underlying account and will not provide an independent backup.
- When signed in, use **Sign-in options** or **More actions → Choose how to sign in**. Check the Host and sign-in location before continuing. Choosing a different account or organization can change the shared login or affect chats and pools using the selected profile. Use **Check Status** to inspect a profile. Select an active status filter again to clear it.
- To switch a shared login, choose **Switch Account** under **Native CLI sign-ins**. Check the current and requested login before confirming. Other conversations and external CLI sessions on this Host may use the same login. Existing bindings retain their priority.
- Choose **More actions → Sign Out** and check the account and location before confirming. Signing out of a shared login also affects CLI tools using it. **Disconnect** for Magpie removes the gateway binding only. If the result is pending, check the original operation first.
- Open the profile or credential’s **More actions** menu and choose **Manage defaults**. Choose an executor and scope, then review the replacement. Select the current binding again to restore inheritance. A scope listed under a profile can also be removed there, even for an archived workspace. Undo checks for intervening edits. Removing a default leaves the provider signed in. Resolve pool, binding and conversation references before deleting the profile or credential.

The most specific rule wins, in order of conversation, workspace, project, Host executor and native login. An explicit native default follows the shared login. A missing or changed fixed destination stops dispatch. The check mark identifies the selected rule. A pool's current member and its next predicted assignment are separate facts. Check the conversation account menu for the latest turn's submission attempts and results.

Reopening a draft on the same device restores its account choice. If you closed the only tab, open the composer's **Add** menu and choose **Restore saved draft**. If the default changed while you were away, you can keep editing. Use **Choose account again** to confirm the new default or pick a different account before sending. For drafts saved by older versions without an account record, check the displayed account before sending.

When a pool has no eligible member, the menu shows why and leaves that rule unchecked. You can keep editing your draft. Select **Choose account again** to pick another account or open account management to review the pool.

If the default changes after another account received your messages, check the expected account above the composer. When a handoff needs approval, **Send** and Enter pause until you review the change. Open the account menu to select the previous account, confirm a one-time handoff within the same organization, or start an empty conversation. Cancelling keeps your draft.

If a key could incur usage charges or a gateway controls the upstream account, a notice stays above the composer even in a long conversation. Open it to check the scope, quota and what happens at the limit. **Unknown cost** means Ramulus cannot verify the price through the gateway. A usage warning does not confirm a charge.

For a pending handoff, check the destination and cost before sending your next message. To cancel, open the notice and select the previous account. When a subscription becomes available again, choose **Return to subscription** on its member row while the conversation is idle.

## When a quota resets

Warnings are advisory. A confirmed limit applies only to the indicated window and model family. An ordinary refresh reads the latest available snapshot. Where supported, a targeted check requests a new observation for the selected member or gateway. A successful model list alone cannot establish billing, organization or backup eligibility.

When an applicable window reaches its reset time, **Stale snapshot** and the last observation time appear with the previous usage and any windows still in effect. A reset time alone cannot confirm that the service has restored access.

Use **Check again** on an isolated profile to check that login when the Host permits it. The button above the list refreshes the Host overview. A stale result stays marked until the service reports new data. If the login has expired, use **Re-authenticate**.

If a subscription has no reading for its current login, choose **Check Status** beside the isolated profile when available. A successful sign-in check can still leave the quota unknown.

If another tool changes the login in a profile, compare the detected account and organization with the one you intend to use. Choose **Check Status**. If the login changes again, confirm it again. Once verified, return to the draft and reselect the profile or its pool before sending. If the account is wrong, sign in again from the profile.

## What each integration can prove

| Route | Identity and limits |
| --- | --- |
| Codex | A native account list can support shared switching when the CLI supplies stable IDs. A managed profile selects an isolated configuration. Email alone cannot identify a backup. |
| OpenCode | The adapter needs a switchable native connection and explicit IDs. An environment entry or generated display ID is insufficient. |
| Claude Code | Profile routing uses the isolated launcher. A subscription needs a stable account ID for a multi-member pool and a verified organization for handoff. |
| Pi, other ACP agents and custom adapters | Available controls follow the adapter's manifest, login methods and probe. A shared login, a separate profile and a per-launch native pin are independent capabilities. |
| Vault API key | Explicit use may incur charges. An eligible metered fallback requires a verified key, recognized provider and endpoint, current revision and separate authorization. A missing organization blocks automatic handoff. |
| Magpie and custom gateways | Ramulus can report the route and observed quotas. The gateway selects the upstream identity. A quota row cannot pin it. |

Built-in adapters do not currently advertise an independent native pin. A third-party adapter must implement `AgentAuthHooks.pinAccount` and supply an isolated launch for the exact target. Submission confirms the launch configuration only. A provider identity is unknown without independent evidence.

## Check an API key

**Unverified** means the Host has no confirmed result. For an unverified key or a failed check, choose **Model Gateways & API Credentials** on the Usage card. Select **Test** for that credential. If authentication fails, open **Accounts & models** and choose **Edit / Rotate** on the affected row. Changing a shared key can affect every agent using it.

## Restore access through Magpie

If a gateway sign-in expires, check the Host, gateway name and origin in **Accounts & models** or **Usage**. Gateways with the same name and origin have a short identifier. On macOS, **Open Magpie** is available for the default local gateway when Desktop verifies the installed application. It opens the app without selecting or changing an account.

For other Hosts, older versions or a failed launch, open the gateway manually on the machine that owns it. Sign in again, return to the gateway and choose **Reread snapshot**. The sign-in warning remains until a fresh reading confirms recovery. If the gateway reports a temporary error, try again later.

## Configure backups

In the member step, search by alias to find an existing member or a candidate. A filtered member keeps its position in the full pool. Clear the search to return to the member you were editing. Expand the quota details for the selected model to compare windows, units and local reset times. A model cooldown reaching its deadline calls for a new check before use. Check the model you plan to use. Another model can remain on cooldown after the selected one recovers. An inconclusive check keeps any active deadline visible.

Choose **Set up backup** from the primary profile or credential’s **More actions** menu, or edit an existing pool under **Account Pools & Auto-Failover**. Add each backup explicitly. The order, strategy, enabled members and per-turn limit belong to the same pool. Review the predicted path and exclusions. Saving alone leaves defaults unchanged. When a subsequent binding fails, retry only that step after checking the current binding.

Renaming a pool keeps each member’s priority. Use the move controls to change priority. If the best candidates are tied and the Host’s live load will decide, the preview shows the pool rule without naming a winner. For a handoff that needs a confirmed destination, select a specific account.

Use **Preview** in the pool or its editor to check a model’s first assignment, remaining quota and possible handoffs. Switching the preview does not run a probe or set a model. A specialized model can exhaust its own window while other models remain usable. The Host checks switch coverage for the previewed model on enablement and checks the actual model on every dispatch.

In the new pool wizard, add two independent eligible accounts in the same organization, choose an authorization scope and allow handoff for both. Once a backup can take over, the wizard turns on automatic switching for rate limits and exhausted quota, with a default limit of **one switch per turn**. Switching on sign-in failure stays off. If you turn off rate-limit switching, changing eligibility in the wizard preserves your choice. Editing a saved pool keeps its switches and limit.

You can save a single member without a backup. Check each starting account’s coverage. A member without an authorized backup pauses on failure. Disabling both switches keeps members in order and stops automatic reassignment on failure. New conversations still use the pool's initial selection. An eligible existing lease takes precedence over a better score.

1. Prefer subscriptions with comparable remaining capacity. For simultaneous windows, use the lowest remaining percentage applicable to the model. For example, 61% used in five hours and 28% used this week leave 39% and 72%. A positive fraction below 1% is shown as `<1%`. Expired observations need a new check. Counts, balances and text retain their units.
2. Unknown capacity needs explicit permission. A refusal of ordinary usage, an invalid login or a cooldown still blocks selection. Within a tier, choose priority order, highest remaining capacity or least recently used. Ties for the latter two prefer fewer active leases, then member order.
3. The built-in key checks currently cannot attest to a billing identity. A verified key alone therefore remains unavailable for automatic fallback. Metered fallback requires separate consent for the exact key revision and scope. Direct use grants no pool permission. Unknown billing and unsupported spending caps block automatic use. When subscriptions recover, switch back while idle. Removing consent takes effect before the next dispatch.
4. Enable handoff only between accounts in the same verified organization. The basic grant covers messages. To include attachments, file summaries, tool results or delegated work, enable the corresponding categories for both the sender and the recipient. Older grants cover messages only. If the organization cannot be verified, start an empty conversation. At send time, confirm the destination, the history included and the message from the same authorized client. Changing text, mentions, attachments or carried material requires fresh confirmation. The review expires after five minutes. Select the original account before sending to withdraw permission. If the turn stops before sending, review the destination again. Scheduled tasks and other operators cannot use your confirmation.

Only a configured rate limit, account billing restriction or login failure can trigger failover. A service overload, stop, pending question, approval or unfinished tool prevents automatic switching. Completed work can continue with carried context. If the Host cannot confirm an interrupted tool's result, the pool task pauses. Check the external result before continuing.

The original message and its continuations share one switch limit, even after a disconnect or Host restart. Clearing a cooldown does not put a previously attempted member back in that sequence. Recovery pauses if the assigned account is no longer eligible or the pool configuration changed. A new user message starts a new count. Queued input waits for the replacement account to finish.

If a scheduled task needs an account review, the Host holds the task before sending. Open the run in Plans and open the Agent. Restore the original account or confirm a permitted handoff and send a message yourself. Check which account handled it. Return to the run details and resume the queued task. The Host checks the account and original execution grant again. Resuming alone grants no transfer permission.

Restoring the account does not automatically release a held task. During an account switch the plan keeps the same run and reports the final outcome. Revoking and later granting execution permission does not authorize an earlier interrupted run. Pool notifications omit private titles and provider error text. Open the linked conversation to review the reason and recovery options.

## Upgrade and recovery

Check the Host’s `accountLifecycle` flags for the operation you need. An older Host can still show account information. Upgrade it before changing an isolated login, replacing an imported login, approving a transfer to a new conversation or applying a reviewed binding. Keep the original command ID when a response is lost. Review the recorded outcome before repeating an external operation.

If a response is lost while switching a login, signing out, changing a default or creating, editing or removing a pool, reopen **Accounts & models** in the same browser on the original Host. For an operation with a pending receipt, choose **Check result**. Keep the original command ID until the outcome is confirmed. This reads the original receipt without repeating the change. Confirming pool creation leaves any later binding step to you. Missing evidence leaves the outcome unconfirmed. If no creation receipt can be found, enter the same pool settings again and choose **Check result**. When available, **Retry with original ID** sends only the identical creation request. It leaves the default unchanged.

If the Host cannot recover a pool creation receipt, you can review the form, but saving requires a Host update.

**Importing a login**. Choose a new profile to keep the current login. To replace a login, review the named profile, affected defaults, pools and conversations. Confirm the replacement and, if prompted, accept the older credential separately. A pending login cannot receive work. Check the profile again or undo the import. If the files have changed elsewhere, keep both copies and reconcile them on the Host.

**Recovering the vault**. Open **Accounts & models** on the affected Host and inspect the affected items. Restore access to the original file and key store, then choose **Recheck**. If recovery offers a matching backup, confirm the restore and recheck the affected accounts. Otherwise retain the database, WAL, key store and vault files together and restore a consistent backup while the Host is stopped. Never erase the database or regenerate the key as a repair step.

**Removing an account**. Release active sessions, pool references, webhook notifications and MCP references, including inactive connections. Review the remaining bindings before detaching them. Launch options survive removal. A change to the list requires a new review.

**Continuing a conversation**. Changing the login alone sends no message. Review and resend explicitly after checking the destination, attachments and possible charges. Starting a blank draft keeps earlier content in its original conversation. A new conversation with history has its own single-use confirmation. If tool completion or a correction is uncertain, check the native result before continuing. Repeated text alone cannot prove which operation completed.

The original routing capability marker is `ExecutorInfo.accountRoutingVersion`. Upgrade the Host before using the new controls. For a draft following a default, `agent.create` accepts an optional `expectedDefault` with the binding ID, timestamp, target revision and stable shared identity when available. The Host rechecks it on admission and dispatch. The preview does not create an override. A fixed profile, credential or pool can supply `expectedRevision` on its override. If that target disappears or its revision changes, the Host rejects the first message before creating a conversation. The draft stays available for review. Only a pool with a valid transfer policy can count another identity as an automatic backup.

Older clients cannot overwrite a reviewed policy without its revision. `AccountPool.policy`, configuration revisions, `Agent.accountHistory`, `Agent.accountTransfer`, native session revisions, `Turn.accountAttempts` and `Turn.poolRecovery` are additive JSON fields. No database schema migration is required. The SDK uses a single command ID for a binding, pool write or shared switch and reads its receipt after a lost response. A pending receipt is inconclusive.

| Existing setup | Review before enabling automation |
| --- | --- |
| Single profile | Keep its ID and binding. Recheck the login and quota. Add a distinct backup before enabling failover. |
| Subscription plus API key | Keep membership and order. Inspect the affected scopes, verify the key and authorize paid fallback separately. Unknown billing stays excluded. |
| Older lease or history | Preserve the original conversation. Recheck the current member and revision. If the previous subject cannot be established, use a new conversation. |
| Changed scope, key or organization | Remove obsolete permissions, inspect the new route and authorize only the intended targets. |

For a presentation rollback, keep the enforcing Host, disable automatic switching and use a verified direct profile. Preserve the database and original bindings. Restoring an earlier Host can remove enforcement. Rehearse that change offline on a separate backup before connecting it to any provider.
