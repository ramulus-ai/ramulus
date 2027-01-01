# Large repositories and tightly coupled packages

For an assigned pnpm Worktree, go straight to [offline preparation](#prepare-dependencies-offline). In these examples, use `"$RAMULUS_CLI_BIN"` for `ramulus`.

## Choose the base

Use `--from-default` for an independent task. As in Workbench, the Host refreshes a matching `origin` branch at creation. Never silently use a stale tip if refresh fails. No separate preview is required.

For a pinned preview below, set `BASE_WS` to the source Workspace ID and `BASE_REF` to a locally available Git revision. If the task requires a fresh remote tip, verify the advertised branch with `git ls-remote --symref origin HEAD` and fetch only that branch first. Check any change since preview before applying.

## Choose a scope

- **Known directories** — Preview with `ramulus worktree sparse plan "$BASE_WS" --path src/api --path tests/api --from "$BASE_REF" --json`. This verifies directories at the requested commit without scanning packages. Repeat `--sparse-path <dir>` on creation.
- **Local package dependencies** — Use `worktree sparse plan` to inspect a revision before creating a branch. Repeat `--package` for multiple targets and `--path` for extra directories. At creation use `--sparse-package` and `--sparse-path`. The unprefixed `--path` on `worktree create` is the destination on disk.
- **Broad or uncertain inputs** — Start from a full checkout. Git can inherit a sparse source's folder selection even without scope flags. If you need the whole tree, check the destination with `ramulus worktree sparse inspect "$TARGET_WS" --json`. A filtered install can still save time. Leave other writers' checkouts alone.

Use a repository-root Workspace. Supply tracked directories relative to that root. Cone mode includes files directly in the root and ancestor directories. Paths are literal directories, up to 128 entries of 512 characters each. Exclude absolute paths, parent traversal, control characters and globs.

## Preview and create

```sh
ramulus worktree sparse plan "$BASE_WS" --from "$BASE_REF" \
  --package @example/web --package packages/design --path scripts --json
```

Review `data.targets`, `data.dependencies` and `data.paths`. The Host reads Git-tracked `package.json` files at `data.commit`, including the root manifest. It follows dependencies, dev, optional and peer dependencies, including workspace aliases and relative workspace, file and link directories. A matching local name may be included even when the version would resolve from a registry.

The planner does not execute setup or resolve workspace globs, version ranges, TypeScript references, build plugins, uncommitted edits or script inputs. Add missing directories explicitly. If names are ambiguous, use a target directory. For unresolvable local references or oversized graphs, inspect the manifests and specify directories manually or choose a full checkout.

```sh
# BASE_SHA is the reviewed data.commit.
ramulus worktree create feat/web --workspace "$BASE_WS" --from "$BASE_SHA" \
  --sparse-package @example/web --sparse-package packages/design \
  --sparse-path scripts --no-bootstrap --json
```

For an existing branch preview that branch and use `--existing-branch` without `--from`. Verify the returned workspace, path and branch. Older Hosts can reject sparse creation. Never retry silently as a full checkout.

## Bring local changes only when requested

Leave edits at the source by default. Use `--carry-changes copy` or `--carry-changes move` only when requested. First check `git status --short --untracked-files=all`. Include both sides of renames and all staged, unstaged and requested untracked paths. Use `--no-untracked` to leave untracked files behind. On `sparse_carry_outside_scope`, expand the selection before retrying. After a move compare both checkouts, especially on `data.sourceCleanupWarning`. Preserve concurrent edits.

## Check the destination

Use the assigned Workspace by default. From a parent chat set `TARGET_WS` to the new `data.workspaceId` and `TARGET_PATH` to `data.path`. Changing directories leaves `RAMULUS_WORKSPACE_ID` unchanged. For inspection only, use these reads.

```sh
ramulus worktree sparse inspect "$TARGET_WS" --json
git -C "$TARGET_PATH" status --short --branch
ramulus worktree deps check "$TARGET_WS" --package @example/web --package packages/design --json
```

Check `data.issues` for changed inputs or unexpected links. `links_verified` covers required `workspace:` and `link:` edges in dependencies and devDependencies. `no_local_links` means none to check. Neither verifies third-party packages.

## Prepare dependencies offline

For an authorized build or test, select the **importing project**. If `apps/web` imports `@example/ui`, run this for `apps/web`. Omit `"$TARGET_WS"` in the assigned checkout.

```sh
ramulus worktree ensure "$TARGET_WS" --package apps/web --prepare --json
```

**When `data.ready` is true, run the original test or build.** Otherwise inspect `data.reason` or `data.issues` below. The CLI adds missing package roots in a cone checkout and verifies the selection at the same commit. A full checkout skips expansion. Repeat `--package` for multiple importers. Omit `--prepare` for source only.

To prepare an already included package at a previously checked commit, use `ramulus worktree deps prepare "$TARGET_WS" --package apps/web --from "$BASE_SHA" --json`. Both paths leave bootstrap trust unchanged. Only a fresh install runs filtered pnpm from the local store, offline with a frozen lockfile and lifecycle scripts disabled.

With existing `node_modules`, use the same command on the importer. In pnpm 10’s isolated layout, the Host can restore missing symlinks for direct workspace and third-party dependencies. Before creating any link, it verifies the layout, matches installed lockfile entries to the committed ones and checks every candidate path, target directory and package manifest on disk. Only ignored paths untracked in both HEAD and the index qualify. Repair leaves existing entries intact and uses no pnpm process, terminal, network or scripts. For an unknown peer variant, a conflicting entry or a missing target, preserve the checkout. After a concurrent change, inspect again. Never remove partial results to force a retry.

The optional details explain what changed. `data.preparation` is `reused` for unchanged dependencies or `prepared` after a verified install or repair. Only a successful repair includes `data.repairedLinks`. Neither result guarantees working `.bin` shims, native artifacts or inactive optional dependencies.

| Result | Next action |
| --- | --- |
| `data.status` is `blocked` | Inspect `data.issues` and preserve local edits, deletions and unexpected links. |
| `data.status` is `review_required` | Inspect `data.reason` and recheck the checkout. For `cache_miss`, determine whether a download is necessary. For `custom_config`, `existing_modules` or `verification_failed`, preserve local files and investigate. Ask only for the specific decision that blocks the task. |
| `dependency_revision_changed` or `dependency_install_blocked` | Run `worktree deps check` again. Inspect the current commit and `data.issues`. Preserve edits and unexpected links. |
| `worktree_verification_incomplete` | Keep the accepted receipt from `error.detail` and repeat the read-only check for the same packages. After expansion, `error.detail.expansionReceipt` can identify the completed addition. |
| Exit 6 or an unknown outcome | Use `ramulus receipt get <command-id> --json` and inspect the target before considering a retry. Never replay a write to check its result. |

Do not fall back automatically to a regular install, network access, scripts or deleting `node_modules`. This also applies when an older Host rejects preparation.

## One-time pnpm install

Only an operator can start a regular install. Agent and Companion tokens cannot run `worktree deps install`. If a download or lifecycle script is necessary, explain why and leave that decision to the operator. Have the operator review `data.install.command` from a fresh dependency check in the trusted target repository. The regular install runs once in a managed terminal without saving a bootstrap rule.

```sh
# Operator only. BASE_SHA must match the reviewed data.commit for this checkout.
ramulus worktree deps install "$TARGET_WS" --from "$BASE_SHA" \
  --package @example/web --package packages/design --json
# Set TERM_ID from data.terminalId. The launch receipt only confirms startup.
ramulus terminal wait "$TERM_ID" --exit --timeout 5m --json
```

Require `data.exited=true` and `data.exitCode=0`. Check the terminal output on failure. On a lost response inspect the original receipt, then the terminal. A new command ID starts a distinct attempt. Recheck the links and run the relevant package tests in `TARGET_PATH`.

The regular install uses a frozen lockfile and prefers cached packages. It may download missing packages and run scripts. An operator can use `--offline` for a populated store and `--ignore-scripts` when lifecycle scripts may be skipped. Some native modules need a separate build. Keep links and build output private to the checkout. Share only the package store.

## Grow or restore

For source only, use `ramulus worktree ensure "$TARGET_WS" --package apps/web --json`. Here `data.ready` covers the requested sources even when links are missing. `data.addedPaths` lists new roots. Use `./web` to disambiguate a folder from a package named `web`. In Workbench choose **Git & Worktree → Expand checkout**. Use **Check state** after an uncertain response.

For extra directories or separate review, preview against this checkout's HEAD. Recheck the revision and scope before applying. The CLI resolves packages again at the current HEAD. Stop and review any drift.

```sh
git -C "$TARGET_PATH" status --short --branch
ramulus worktree sparse inspect "$TARGET_WS" --json
ramulus worktree sparse plan "$TARGET_WS" --package apps/web --path fixtures --json
```

Within the authorized scope, add only the requested packages and extra folders. Skip the add if the full selection is already present.

```sh
ramulus worktree sparse add "$TARGET_WS" --package apps/web --path fixtures --json
ramulus worktree sparse inspect "$TARGET_WS" --json
ramulus worktree deps check "$TARGET_WS" --package apps/web --json
git -C "$TARGET_PATH" status --short --branch
```

### A test still reports a missing file

Resolve the repository-relative file against the importer or working directory. Never evaluate a diagnostic. For authorized recovery run `ramulus worktree ensure "$TARGET_WS" --file "$FILE" --json`. If `data.ready` is true the file is present. For inspection, separate review or incomplete verification, use the following read.

```sh
FILE=design/assets/brand/ramulus-app-nightly.svg
ramulus worktree sparse inspect "$TARGET_WS" --file "$FILE" --json
```

Read `data.status` even on exit 0.

| Status | Action |
| --- | --- |
| `excluded` | Confirm `data.file`, `data.directory`, `data.currentPaths` and `data.commit`. Git adds the entire parent directory and includes direct files in ancestor folders. |
| `present` | Check the failing process's working directory, importer and filename case. |
| `local_change` | Inspect staged and unstaged changes. Preserve local edits and deletions. |
| `untracked` | The file is absent from this commit. Verify the path, revision and generation steps. |
| `unsafe` or `unsupported` | Check symlinks, file type and cone settings. Leave the checkout unchanged. |

For an authorized `excluded` result only, set `FILE_SHA` to the full `data.commit` from this inspection. Do not combine `--file` with packages or directories.

```sh
ramulus worktree sparse add "$TARGET_WS" --file "$FILE" --from "$FILE_SHA" --json
ramulus worktree sparse inspect "$TARGET_WS" --file "$FILE" --json
git -C "$TARGET_PATH" status --short --branch
```

Expect `data.checkedFile` in the accepted result and `present` on recheck. Rerun the original trusted test in the same environment. Check that the warning disappears even if both runs exit 0. Static assets alone need no reinstall. If the check changes or an older Host rejects the operation, stop and inspect again. Never fall back to an unchecked directory add. On exit 6 recover the original receipt before taking further action.

### Replace or restore the scope

To replace the entire list, pass every directory to keep to `ramulus worktree sparse set "$TARGET_WS" --path packages/web --path packages/core --json`. Check local, untracked and ignored files before shrinking. Preserve any reported files. Never clean them to force the operation through.

Restore all tracked files with `ramulus worktree sparse set "$TARGET_WS" --full --json`. Confirm disk space first. For external non-cone patterns, inspect the original rules and preserve them before an authorized full restore. See [recovery](worktree-reconcile.md) if a command times out.

## Transfer and delegation

To locate an existing checkout, use `ramulus workspace locate <path> --json` or `ramulus worktree list --json`. Register an unmanaged sibling with `ramulus worktree adopt <path> --workspace "$BASE_WS" --json`. `ramulus worktree link <workspaceId> --agent <agentId>` changes only the display link. Use `--clear` to unlink. Neither moves the chat.

Use the same creation flags with `worktree transfer --new-worktree <branch>`, `agent delegate --new-worktree` or `agent handoff --new-worktree`. Agent commands take the Git revision as `--base-ref`. Their `--from` identifies the source Agent. When moving edits, include all affected directories or keep a full checkout.

```sh
ramulus agent delegate "Run the web tests" --workspace "$BASE_WS" \
  --new-worktree test/web --base-ref "$BASE_SHA" --sparse-package @example/web \
  --sparse-path scripts --no-bootstrap --json
```

Give the worker the target package and the check to run. It can prepare dependencies in its own authorized Worktree. For an existing destination, inspect it and adjust its scope separately if authorized.
