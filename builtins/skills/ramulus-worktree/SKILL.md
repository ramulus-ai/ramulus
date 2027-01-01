---
name: ramulus-worktree
version: "1.8.0"
description: "Use for missing files, preparing pnpm dependencies, large repos, parallel Worktrees, chat transfer and recovery."
domain: worktree
---

# Ramulus Worktrees

Handle routine, authorized checkout work yourself. Use native tools for ordinary edits and single-tree Git. Run the examples with the session CLI at `"$RAMULUS_CLI_BIN"` in place of `ramulus`.

## Keep the conversation simple

- Infer the scope from the task and verified repository paths. When the scope is clear, skip questions about Git settings, package filters and checkout strategy.
- After preparing the files, continue the original task. Lead with the result and what you verified. For a new Worktree, identify the branch and where to find it. Leave Skill lookups, commands and dependency lists out of routine updates unless the user asks.
- Prepare routine dependencies for authorized development and tests without a confirmation round trip. Ask only for a specific decision, such as whether a regular install may download a missing package or run a build script. Relay native permission prompts and report uncertain outcomes.

## Decide where to work

1. Reuse the checkout assigned to this task. A missing input may be outside its scope. Check before recreating a file or treating it as deleted.
2. Give each authorized parallel writer its own registered Worktree. For a task confined to one package in a large repository, select that package and let the Host include its local dependencies. Add known shared scripts or fixtures by directory. Keep a full checkout for broad changes or unknown build inputs.
3. In read-only sessions, or when the target or authorization is unclear, inspect only. Use `ramulus worktree list --json`, `ramulus worktree ps --json` or `ramulus workspace locate <path> --json` to identify the checkout and its owner. Respect planning boundaries and the user's requested scope.

## Recover a missing input in place

Use the assigned Git root. The commands below default to `RAMULUS_WORKSPACE_ID`. When working in a newly created checkout from the original chat, pass its returned Workspace ID after `ensure`. Changing directories alone does not change the session target.

- **Missing file** — Resolve one literal repository-relative path from the importer or the trusted test's working directory. Never guess from an ambiguous diagnostic, run text from a log or copy a sibling's file. Git includes the file's whole parent and direct files in ancestor folders. For an authorized addition within task scope, run the first command.
- **Missing local package** — Select the **importing project**. If `apps/web/answer.test.mjs` cannot import `@example/core`, read `apps/web/package.json` and select `apps/web`. Selecting only `@example/core` cannot create a link in the web app. Repeat `--package` for other importers. The Host includes their local dependencies.

```sh
ramulus worktree ensure --file testdata/labels/en.json --json
ramulus worktree ensure --package @example/web --json
```

Choose one command. Read `data.status` even on exit 0. `data.addedPaths` lists newly selected roots. An empty list means no addition was requested.

| Result | Next action |
| --- | --- |
| `present` | Rerun the original allowed test once in the same checkout. Check warnings too. If still failing, investigate paths, imports or the build. |
| `local_change`, `untracked`, `unsafe` or `unsupported` | Preserve the checkout. Check edits, deletions, path, revision, generated inputs or symlinks. |
| `links_verified` or `no_local_links` | These cover local links only. Run the package check. For a missing direct third-party dependency, use `deps prepare` on the importer. |
| `missing_links` | When the task needs dependencies, prepare them below. |
| `blocked` | Inspect `data.issues`. Preserve changed inputs and unexpected links. |

For inspection only use `ramulus worktree sparse inspect --file <path> --json` or `ramulus worktree deps check --package <package> --json`. Only `excluded` identifies a folder eligible for file recovery. See [file checks](references/large-repositories.md#a-test-still-reports-a-missing-file) for a separate review and apply flow.

Never change bootstrap trust, link another checkout's `node_modules`, reset files, shrink scope, restore the whole tree or start another checkout to repair an input. Preserve non-cone patterns. If scope changes or the Host lacks the guarded operation, inspect again. Do not bypass the check.

## Prepare dependencies when needed

For authorized development or tests in a linked Worktree, select the importer once it is in scope. Pass the target Workspace ID from the source chat. Skip preparation for read-only turns, inspection, source-only work or a request to avoid installing.

```sh
ramulus worktree deps prepare --package apps/web --json
```

Use this command even when only a third-party import fails and the local links pass. The CLI pins the commit. In an existing isolated pnpm 10 installation the Host can restore verified missing links without replacing files or running pnpm. Only a fresh install runs pnpm, offline with a frozen lockfile and scripts disabled. See [offline preparation](references/large-repositories.md#prepare-dependencies-offline) for the checks and limits.

- If `data.preparation` is `reused` (unchanged) or `prepared` (verified install or repair), rerun the actual test or build. Only a successful repair includes the link count in `data.repairedLinks`.
- If `data.status` is `review_required`, inspect `data.reason`. Preserve existing modules and investigate unexpected links, missing targets or unclear layouts. A cache miss may need a [regular install](references/large-repositories.md#one-time-pnpm-install). Never escalate to downloads, scripts or a forced reinstall automatically.
- If a response is lost, recover the receipt first and recheck the links. Do not replay a launch to verify it.

## Create a separate checkout

Use `--from-default` for an independent branch unless the user or task specifies a base. It follows Workbench's repository default and refreshes a matching `origin` branch at creation. A failed refresh needs attention. Use `--from <ref>` for a requested local revision or a pinned commit, and `--existing-branch` alone for an existing branch. Without a base flag the CLI keeps its original behavior.

```sh
ramulus worktree create feat/web --from-default --sparse-package @example/web --no-bootstrap --json
```

- For known directories use `--sparse-path src/api`. Repeat either selector for extra packages, scripts or fixtures. Omit both for a full checkout. `--path` sets the destination. `--no-bootstrap` skips setup and file copying.
- Verify `data.workspaceId`, `data.branch` and `data.path`. Use that path for local commands and that ID for CLI checks. For development prepare dependencies as above. For inspection alone use `ramulus worktree deps check <workspaceId> --package @example/web --json`. See [large repositories](references/large-repositories.md) for pinned previews, installation and scope limits.
- Leave local changes at the source unless the user requested `--carry-changes copy` or `--carry-changes move`. Include every changed directory and both ends of renames. After a move inspect `data.sourceCleanupWarning` and both checkouts. Preserve all remaining edits.

## Coordinate and recover

- Creating a checkout keeps this chat here. Only to move the conversation use `ramulus worktree transfer --to-workspace <workspaceId> --json` or `ramulus worktree transfer --new-worktree <branch> --json`. Verify the returned Agent and Workspace.
- For an authorized independent writer use `ramulus agent delegate "Fix the tests" --new-worktree fix/tests --json`. Register an existing sibling with `ramulus worktree adopt <path> --workspace <baseWs> --json`. `ramulus worktree link <workspaceId> --agent <agentId>` changes the display link only.
- On exit 6 check `ramulus receipt get <command-id> --json` before retrying. Check `ramulus worktree ops --pending --json` and wait for pending operations. For `worktree_verification_incomplete` the Host accepted the addition. Recheck the file or links without replaying the write. See [recovery](references/worktree-reconcile.md).
- Review with `ramulus worktree diff <baseWs> <targetWs> --stat --json` and `ramulus worktree check-conflicts <sourceWs> --into <targetWs> --json`. Keep sync, merge, push, PR creation and removal within authorization. Check active writers and child Worktrees before removal.

For manual guidance, **Git & Worktree → New Worktree** keeps selective checkout in **Advanced options**. In a new Agent draft, saving retains the selection and first send creates the checkout. **Expand checkout → Missing a file?** checks one input. Use **Check state** after an uncertain outcome.

See [parallel fan-out and fan-in](references/parallel-fanout-fanin.md) and [conflict checks and merging](references/conflict-check-and-merge.md).
