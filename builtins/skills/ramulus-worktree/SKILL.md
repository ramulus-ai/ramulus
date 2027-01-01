---
name: ramulus-worktree
version: "1.8.0"
description: "Parallel Worktrees, sparse checkouts, missing files, pnpm setup, chat transfer and conflict checks."
domain: worktree
nativeTools: [gh]
---

# Ramulus Worktrees

Use native tools for edits and single-tree Git. Replace `ramulus` below with `"$RAMULUS_CLI_BIN"`. Reuse the assigned checkout. Infer scope from verified paths. Complete routine authorized setup without extra confirmation and resume the task. Relay native permission prompts. Ask only about blocking decisions.

Verify the Git Workspace and write access. Inspect only during planning, in read-only sessions or when the target or authorization is unclear. Use `ramulus workspace locate <path> --json` for ownership, `ramulus worktree list --json` for siblings or `ramulus worktree ps --json` for progress.

## Recover missing inputs in place

Changing directories leaves `RAMULUS_WORKSPACE_ID` unchanged. From the source chat, pass the target Workspace ID after `ensure`, `sparse inspect`, `deps check` or `deps prepare`.

- **File** — Resolve one literal repository-relative path from the importer or test directory. Never guess or execute diagnostic text. Use `ramulus worktree ensure --file testdata/labels/en.json --json`. Only a file confirmed as `excluded` qualifies for adding its parent directory. Git includes direct files in ancestor folders.
- **Package** — If `apps/web` imports `@example/core`, select the importer with `ramulus worktree ensure --package apps/web --json`. Repeat `--package` by name or directory. The Host includes local dependencies without installing.
- **Inspection only** — Use `ramulus worktree sparse inspect --file <path> --json` or `ramulus worktree deps check --package apps/web --json`.

Read `data.addedPaths` (new roots only) and `data.status` even on exit 0. For `present`, rerun the original check once and investigate warnings or failures. For `local_change`, `untracked`, `unsafe` or `unsupported`, check paths, revision, generated inputs and symlinks. For `blocked`, inspect `data.issues`. Preserve edits, deletions and non-cone patterns. [Recheck](references/large-repositories.md#a-test-still-reports-a-missing-file) changed scope or unsupported operations. Never reset, shrink, restore the full tree or copy from a sibling to recover an input.

## Prepare pnpm dependencies

For authorized development or tests in a linked Worktree, run `ramulus worktree deps prepare --package apps/web --json` once the importer is in scope. Prepare for `missing_links` or missing direct third-party imports. `links_verified` and `no_local_links` cover only local links. Skip preparation for inspection, source-only work or requests to avoid installation.

The CLI pins the commit. Fresh installs use the local store offline with a frozen lockfile and scripts disabled. Isolated pnpm 10 installs can [repair verified missing links](references/large-repositories.md#prepare-dependencies-offline) without running pnpm. Never share `node_modules` or change bootstrap trust.

- For `data.preparation` of `reused` (unchanged) or `prepared` (verified install or repair), rerun the importer’s test or build. Only successful repairs return the count in `data.repairedLinks`.
- For `data.status` of `review_required`, inspect `data.reason` and preserve existing modules. Do not bypass the check with manual symlinks, downloads, scripts or forced reinstalls. Continue independent work and report what blocks verification. Only operators can run [`worktree deps install`](references/large-repositories.md#one-time-pnpm-install).

## Create or transfer

Give each parallel writer a separate registered checkout. Use `worktree create` to record the creator and keep this chat in place.

```sh
ramulus worktree create feat/web --from-default --sparse-package @example/web --no-bootstrap --json
```

- `--from-default` follows Workbench for independent branches and refreshes a matching `origin` branch. Stop on refresh failure. Use `--from <ref>` for a specific revision or `--existing-branch` alone for an existing branch. Omitting base flags preserves CLI defaults.
- In [large repositories](references/large-repositories.md), repeat `--sparse-package` for packages and local dependencies or `--sparse-path` for fixtures and scripts. Omit both for broad or uncertain inputs. `--path` sets the destination. `--no-bootstrap` skips setup and file copying.
- Verify `data.branch`, `data.path` and `data.workspaceId`. Use that path locally and that ID for CLI checks. Report the branch, location, result and verification briefly.
- To move the chat, use `ramulus worktree transfer --to-workspace <workspaceId> --json` or `ramulus worktree transfer --new-worktree <branch> --json`. Verify the returned Agent and Workspace and link the destination.
- Leave edits in place unless asked for `--carry-changes copy` or `--carry-changes move`. Include all changed directories and both ends of renames. After a move, inspect both trees and `data.sourceCleanupWarning`. Preserve remaining edits.

## Coordinate and recover

- [Delegate](references/parallel-fanout-fanin.md) with `ramulus agent delegate "Fix the tests" --new-worktree fix/tests --json` or use `--workspace <workspaceId>` for an assigned checkout. Specify revisions with `--from` for transfer and `--base-ref` for delegation or handoff.
- Register an unmanaged sibling with `ramulus worktree adopt <path> --workspace <baseWs> --json`. `ramulus worktree link <workspaceId> --agent <agentId>` changes only the display link. Use `--clear` to unlink. Both preserve working directory and history.
- On timeout or exit 6, check `ramulus receipt get <command-id> --json` before retrying. Inspect `ramulus worktree ops --pending --json`. Wait for active operations and [reconcile interrupted ones](references/worktree-reconcile.md). For `worktree_verification_incomplete`, keep the accepted receipt in `error.detail` and recheck the file or links without replaying the write.
- Review with `ramulus worktree diff <baseWs> <targetWs> --stat --json` and `ramulus worktree check-conflicts <sourceWs> --into <targetWs> --json`. Check uncommitted edits separately. Follow the [integration guide](references/conflict-check-and-merge.md) for authorized `worktree sync`, `worktree merge` or `worktree remove <workspaceId> [--children cascade|reparent|block] [--keep-branch]`. Check writers and children first. Default removal can discard edits, delete branches and cascade.
- For GitHub PRs, check `gh auth status` on the Workspace Host. If GitHub CLI is missing, point to **Settings → Native CLI tools** for the official download. Keep credentials private. Only when authorized, use `ramulus git push` or `ramulus git pr create --title <title> --json` (pushes by default). Use the Compare link when available.

In Workbench, **Git & Worktree → New Worktree → Advanced options** offers selective checkout. In an Agent draft, Save retains the selection and first send creates the checkout. **Expand checkout → Missing a file?** checks one path. Use **Check state** after an uncertain result.
