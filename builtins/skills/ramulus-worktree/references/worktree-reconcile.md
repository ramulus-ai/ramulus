# Recover an interrupted Worktree operation

1. On timeout or CLI exit 6, look up the original command with `ramulus receipt get <command-id> --json`. Preserve its exact payload and ID. Do not issue a new creation while the result is uncertain.
2. Run `ramulus worktree ops --pending --json` on the same Host. Match the command, destination and branch. The **operation ID** is separate from the command ID. A destination with a pending or unknown operation can return `worktree_destination_fenced`.
3. If pending, wait and inspect again. A running command cannot be reconciled. After a restart the Host marks interrupted operations unknown.
4. For an unknown operation, inspect the actual target. A failed checkout hook can leave a linked tree and local files behind even when the receipt says `rejected` with `outcome_unknown`. Inspect its branch, index and files with read-only Git commands. Keep local edits intact.
5. Run `ramulus worktree reconcile <operation-id> --json` once the state is understood. The Host checks the checkout and records the result without rerunning setup or creating a second Worktree. Recheck the receipt, workspace and files before proceeding.

If the Host cannot verify the checkout identity, index or tracked files, it keeps the destination blocked. Report the operation ID, observed state and error. Avoid forced resets, manual database edits and branch deletion.

## Experimental scope changes

Only for an explicitly selected scope, `sparseOutcome=applied` means the requested scope is present. `unchanged` means the prior scope is present or the operation stopped before a Git write. Re-evaluate the original request before submitting a new command. `missing` means the checkout disappeared and Git marked its registration prunable. Verify the retained branch and confirm the expected location before planning a new checkout.

## Remote delegation

Use `ramulus assignment reconcile "$ASSIGNMENT_ID" --json` on the originating Host. A checkout and its Agent launch have separate receipts. A recovered checkout can return `status=failed` with `workspaceId` and no Agent. The checkout exists and the launch did not finish. Check the returned workspace and assignment reason. Only if the task is still authorized, run `ramulus assignment retry "$ASSIGNMENT_ID" --json` to start the Agent there. A cancelled assignment stays cancelled. If the Agent launch reply is lost too, reconcile the same assignment again. The Host now checks the Agent receipt. An unresolved receipt blocks a second dispatch for this checkout. Preserve the original IDs and check the destination Host before taking further action.
