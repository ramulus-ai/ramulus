[简体中文](../../zh-CN/product/ai-account-center.md) · [Documentation](../index.md)

# AI accounts and conversation routing

Open **Settings → Accounts & models** and check the Host picker first. Search by service, organization, email or alias. Two rows with the same display name can have different owners, costs and permissions. **Account details** shows the executor, other windows and available actions. **Advanced settings** keeps the native CLI, credential, isolated profile, pool and import tools together.

## Choose the scope

Open the account menu in a draft or conversation to check the selected rule at the top or open account management just below it. With eight or more other choices, search by the account, organization or service shown in the menu. Press Down Arrow to focus the first matching choice. Escape clears the search. Typing does not switch accounts.

- Use the chat action on an isolated profile to open a separate draft. Select the account name next to the composer to check its identity, quota, reset time and what happens at the limit. Cost warnings and problems that need attention stay visible. The original draft remains in its tab. A changed Host, workspace, login revision or executor can require a new selection.
- To add a second login, choose **Add account**, select an executor with isolated profiles, then create or mount a directory on the selected Host. Complete its sign-in and wait for verification. Creating a profile does not make it the default. A repeated login can identify the same underlying account and will not provide an independent backup.
- Changing the shared login can affect other conversations and external CLI sessions on that Host. Review the current and requested login before confirming. After an unknown result, refresh and verify the active login before doing anything else. Existing bindings retain their priority.
- To change a default, open account details, select the executor and scope, then review the replacement. Select the current binding again to restore inheritance. Undo checks for intervening edits. Removing a default does not sign out of the provider. Resolve references from pools, bindings and conversations before removing a profile or credential.

The most specific rule wins, in order of conversation, workspace, project, Host executor and native login. An explicit native default follows the shared login. A missing or changed fixed destination stops dispatch. The check mark identifies the selected rule. A pool's current member and its next predicted assignment are separate facts. Check the conversation account menu for the latest turn's submission attempts and results.

Reopening a draft on the same device restores its account choice. If you closed the only tab, open the composer's **Add** menu and choose **Restore saved draft**. If the default changed while you were away, you can keep editing. Use **Choose account again** to confirm the new default or pick a different account before sending. For drafts saved by older versions without an account record, check the displayed account before sending.

When a pool has no eligible member, the menu shows why and leaves that rule unchecked. You can keep editing your draft. Select **Choose account again** to pick another account or open account management to review the pool.

If the default changes after another account received your messages, check the expected account above the composer. When a handoff needs approval, **Send** and Enter pause until you review the change. Open the account menu to select the previous account, confirm a one-time handoff within the same organization, or start an empty conversation. Cancelling keeps your draft.

If a key could incur usage charges or a gateway controls the upstream account, a notice stays above the composer even in a long conversation. Open it to check the scope, quota and what happens at the limit. **Unknown cost** means Ramulus cannot verify the price through the gateway. A usage warning does not confirm a charge.

For a pending handoff, check the destination and cost before sending your next message. To cancel, open the notice and select the previous account. When a subscription becomes available again, choose **Return to subscription** on its member row while the conversation is idle.

## When a quota resets

If one applicable window resets before the others, the account shows **Stale snapshot** and the time of the last observation. Open **Account details** to see the previous usage and any windows that are still current. A reset time alone cannot confirm that the service has restored access.

Use **Check again** on an isolated profile to check that login when the Host permits it. The button above the list refreshes the Host overview. A stale result stays marked until the service reports new data. If the login has expired, use **Re-authenticate**.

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

For other Hosts, older versions or a failed launch, open the indicated gateway manually on the machine that owns the account. Sign in again, return to the same row and choose **Check again**. The row stays expired until a new observation confirms recovery. If the gateway reports a temporary error, retry the check later.

## Configure backups

Open **Set up backup** from the primary account or edit the existing pool under advanced settings. Add each backup explicitly. The order, strategy, enabled members and per-turn limit belong to the same pool. Review the predicted path and exclusions. Saving alone leaves defaults unchanged. When a subsequent binding fails, retry only that step after checking the current binding. For an unknown outcome check the saved state before retrying.

Both failure switches start off. Enabling either requires two independent eligible members. One member can be saved without a backup. Disabling both keeps members in order and stops automatic reassignment on failure. New conversations still use the pool's initial selection. An eligible existing lease takes precedence over a better score.

1. Prefer subscriptions with comparable remaining capacity. For simultaneous windows, use the lowest remaining percentage applicable to the model. For example, 61% used in five hours and 28% used this week leave 39% and 72%. A positive fraction below 1% is shown as `<1%`. Expired observations need a new check. Counts, balances and text retain their units.
2. Unknown capacity needs explicit permission. A refusal of ordinary usage, an invalid login or a cooldown still blocks selection. Within a tier, choose priority order, highest remaining capacity or least recently used. Ties for the latter two prefer fewer active leases, then member order.
3. Metered fallback requires separate consent for the exact key revision and scope. Direct use grants no pool permission. Unknown billing and unsupported spending caps block automatic use. When subscriptions recover, switch back while idle. Removing consent takes effect before the next dispatch.
4. Message history, file summaries and tool results may cross identities only with permission and a matching verified organization. If the organization cannot be verified, start an empty conversation. **Allow once** applies to the next message you send from the same authorized client. Select the original account before sending to withdraw permission. If the turn stops before sending, review the destination again. Scheduled tasks and other operators cannot use your confirmation.

Only a configured rate limit, account billing restriction or login failure can trigger failover. A service overload, stop, pending question, approval or unfinished tool prevents automatic switching. Completed work can continue with carried context. If the Host cannot confirm an interrupted tool's result, the pool task pauses. Check the external result before continuing.

The original message and its continuations share one switch limit, even after a disconnect or Host restart. Clearing a cooldown does not put a previously attempted member back in that sequence. Recovery pauses if the assigned account is no longer eligible or the pool configuration changed. A new user message starts a new count. Queued input waits for the replacement account to finish.

If a scheduled task needs an account review, the Host holds the task before sending. Open the run in Plans and open the Agent. Restore the original account or confirm a permitted handoff and send a message yourself. Check which account handled it. Return to the run details and resume the queued task. The Host checks the account and original execution grant again. Resuming alone grants no transfer permission.

Restoring the account does not automatically release a held task. During an account switch the plan keeps the same run and reports the final outcome. Revoking and later granting execution permission does not authorize an earlier interrupted run. Pool notifications omit private titles and provider error text. Open the linked conversation to review the reason and recovery options.

## Upgrade and recovery

The capability marker is `ExecutorInfo.accountRoutingVersion`. Upgrade the Host before using the new controls. For a draft following a default, `agent.create` accepts an optional `expectedDefault` with the binding ID, timestamp, target revision and stable shared identity when available. The Host rechecks it on admission and dispatch. The preview does not create an override. A fixed profile, credential or pool can supply `expectedRevision` on its override. If that target disappears or its revision changes, the Host rejects the first message before creating a conversation. The draft stays available for review. Only a pool with a valid transfer policy can count another identity as an automatic backup.

Older clients cannot overwrite a reviewed policy without its revision. `AccountPool.policy`, configuration revisions, `Agent.accountHistory`, `Agent.accountTransfer`, native session revisions, `Turn.accountAttempts` and `Turn.poolRecovery` are additive JSON fields. No database schema migration is required. The SDK uses a single command ID for a binding, pool write or shared switch and reads its receipt after a lost response. A pending receipt is inconclusive.

| Existing setup | Review before enabling automation |
| --- | --- |
| Single profile | Keep its ID and binding. Recheck the login and quota. Add a distinct backup before enabling failover. |
| Subscription plus API key | Keep membership and order. Inspect the affected scopes, verify the key and authorize paid fallback separately. Unknown billing stays excluded. |
| Older lease or history | Preserve the original conversation. Recheck the current member and revision. If the previous subject cannot be established, use a new conversation. |
| Changed scope, key or organization | Remove obsolete permissions, inspect the new route and authorize only the intended targets. |

For a presentation rollback, keep the enforcing Host, disable automatic switching and use a verified direct profile. Preserve the database and original bindings. Restoring an earlier Host can remove enforcement. Rehearse that change offline on a separate backup before connecting it to any provider.
