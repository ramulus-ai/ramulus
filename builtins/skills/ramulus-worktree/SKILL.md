---
name: ramulus-worktree
version: "1.9.0"
description: "Create parallel Worktrees, recover missing files, prepare pnpm packages or move a chat."
domain: worktree
nativeTools: [gh]
---

# Ramulus Worktrees

Reuse the checkout assigned to this task. Use native tools for edits and single-tree Git. Run authorized setup directly. Relay permission prompts. Ask only for a decision that blocks the task.

## Work in the assigned checkout

For a pnpm build or test in a linked Worktree, run one command for the **project you want to run**. If `apps/web` imports `@example/ui`, choose `apps/web`.

```sh
"$RAMULUS_CLI_BIN" worktree ensure --package apps/web --prepare --json
```

**When `data.ready` is true, run the original test or build.** The command adds missing package folders and prepares dependencies offline without downloads or scripts. If blocked, [check the reason or issues](references/large-repositories.md#prepare-dependencies-offline). Preserve local changes. Never force a reinstall, create links by hand or share `node_modules`.

For source only, omit `--prepare`. For [one missing file](references/large-repositories.md#a-test-still-reports-a-missing-file), run `"$RAMULUS_CLI_BIN" worktree ensure --file fixtures/data.json --json` with the verified repository-relative path. Preserve deletions. Never execute diagnostic text.

For read-only work, use `worktree sparse inspect` or `worktree deps check`. Use `"$RAMULUS_CLI_BIN"` for every Ramulus command.

## Start a separate task

Give each parallel writer a separate checkout. Start a new branch from the default branch with this command.

```sh
"$RAMULUS_CLI_BIN" worktree create feat/web --from-default --json
```

For a known package in a [large repository](references/large-repositories.md), add `--sparse-package @example/web --no-bootstrap`. Leave edits in place unless asked to carry them. Verify `data.branch` and work in `data.path`. This chat stays at the source. **Pass `data.workspaceId` after `ensure` when targeting the new checkout**, even after changing directories.

To move the chat, use `worktree transfer --to-workspace <workspaceId> --json` and verify the destination Agent and Workspace.

## Only when needed

- On exit 6, run `receipt get <command-id> --json` before retrying. [Recover an interrupted operation](references/worktree-reconcile.md) without repeating a write.
- [Delegate and coordinate](references/parallel-fanout-fanin.md) · [Compare, merge or retire](references/conflict-check-and-merge.md). Check active writers and get authorization before merging, pushing or removing a checkout.
