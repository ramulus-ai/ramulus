# Experimental Worktree tools

Use this guide only for the specific feature the user or project instructions explicitly request. Use `"$RAMULUS_CLI_BIN"` for Ramulus commands. Run a requested check directly. Checking readiness never authorizes a scope change, package installation or network access. Continue other work through the ordinary workflow.

## Report readiness in five dimensions

Run `worktree readiness "$TARGET_WS" --json` once. Select one file with `--file PATH` or repeat `--package IMPORTER` for the projects you intend to run. The default read stays local. Add `--refresh` to probe the committed merge and refresh GitHub PR information. This leaves branch refs, the index and working files unchanged.

Each `data.readiness` entry contains a `status` and a reason `code`. Use `ready` for the stated scope, `partial` for limited coverage and `blocked` for a concrete obstacle. Follow the indicated action for `needs_check`. Treat `unknown` as missing or conflicting evidence. A successful command can report blocked dimensions.

| Field | What the evidence covers |
| --- | --- |
| `minimumUsable` | The selected tracked file or importer directories and manifests, independently of dependency links. Without a selector this only checks for a populated checkout. |
| `complete` | Tracked coverage at the current `HEAD`. A full configuration alone cannot rule out deletions, index exclusions, hidden changes or unverified submodules. |
| `searchable` | Local search coverage. For a sparse cone use the [index supplement](#search-a-sparse-checkout) before ruling out a match. |
| `developmentReady` | Package input and direct workspace link checks when requested. Verify the original test or build at `data.commit` before claiming success. |
| `prReady` | Local changes and committed diff against the saved base. The optional refresh checks conflicts and PR identity. Review the diff, current base and required checks separately. |

An empty committed diff means there is nothing to submit. A local base may be stale. Compare the open PR's head and base commits with the inspected revisions before relying on its CI. The assessment never grants permission to push or merge.

### A test still reports a missing file

A missing file can be outside a sparse cone, intentionally deleted locally, untracked, unsafe, or absent from the reviewed `HEAD`. Run `worktree sparse inspect --file PATH` first. Use `worktree ensure --file PATH` only when the result is `excluded` and the returned commit and parent directory match the request. Preserve `local_change`, `untracked`, `unsafe`, and `unsupported` results for diagnosis.

## Choose the base and scope

For an explicitly requested refresh of the remote default branch, use this command. A normal checkout from an existing ref uses `--from <ref>`.

```sh
"$RAMULUS_CLI_BIN" worktree create feat/web --from-default --json
```

Verify the returned `data.branch`, `data.path`, and `data.workspaceId`. When a PR base is derived from `origin/main`, report the PR base as `main`. A pinned SHA, tag, or ambiguous ref requires an explicit PR base later.

Use a repository-root Workspace. Omit sparse flags for a full checkout, including when the source Workspace is sparse. A full checkout is the safe choice when inputs, tests, generators, or runtime loading are uncertain.

For a bounded task, preview the scope at a reviewed revision. The planner follows tracked manifests, workspace aliases, and local `file:` or `link:` directories. It does not discover generated files, dynamic loads, script inputs, TypeScript references, or every build plugin.

```sh
"$RAMULUS_CLI_BIN" worktree sparse plan "$BASE_WS" --from "$BASE_REF" \
  --package apps/web --package packages/design --path scripts --json
"$RAMULUS_CLI_BIN" worktree create feat/web --workspace "$BASE_WS" --from "$BASE_REF" \
  --sparse-package apps/web --sparse-package packages/design --sparse-path scripts --json
```

Review `data.targets`, `data.dependencies`, `data.paths`, and `data.commit`. Add known test, fixture, generator, or runtime directories explicitly. Never silently retry a rejected sparse creation as a full checkout.

## Preserve local changes

Leave edits in the source Worktree unless the task asks to carry them. Before copying or moving, run:

```sh
git -C "$SOURCE_PATH" status --short --untracked-files=all
```

Use `--carry-changes copy|move` only with an explicit scope. Include staged, unstaged, renamed, deleted, and requested untracked paths. Use `--no-untracked` only when that omission is intentional. If a carry operation reports `sparse_carry_outside_scope`, expand the destination selection and recheck both Worktrees. Never overwrite another writer's files.

## Inspect the destination

```sh
"$RAMULUS_CLI_BIN" worktree sparse inspect "$TARGET_WS" --json
git -C "$TARGET_PATH" status --short --branch
"$RAMULUS_CLI_BIN" worktree deps check "$TARGET_WS" --package apps/web --json
```

Use the returned Workspace ID for later commands. `data.readyFor: source` permits source inspection. `data.readyFor: package_check` means dependency preparation reached the package-check stage, but the test or build still supplies the development evidence.

## Search a sparse checkout

Search the materialized tree first, then the index for skipped tracked files. Local edits, deletions, and untracked files take precedence over index results.

```sh
git --no-lazy-fetch grep -nIF -e "$QUERY" --
git --no-lazy-fetch grep --untracked -nIF -e "$QUERY" --
git --no-lazy-fetch grep --cached -nIF -e "$QUERY" --
git --no-lazy-fetch --literal-pathspecs ls-files -t --stage -- "$FILE"
```

From the repository root, combine and deduplicate the first two passes. Keep the tracked pass because `--untracked` alone can omit tracked files matching ignore rules. Use cached matches only for absent regular files marked `S` at stage 0. In scripts, parse NUL-delimited paths (`-z`) and check the index in batches. Never restore a path to answer a search question.

Check stderr even on exit 0 or 1. Missing objects can produce matches and errors together. Report the search as incomplete on errors, conflicts, truncation or unsupported Git options. Search `HEAD` separately for questions about committed content.

## Prepare dependencies offline

Select the importing package, not only a dependency it imports. Preparation uses the local pnpm store without downloads, lifecycle scripts, or bootstrap changes.

```sh
"$RAMULUS_CLI_BIN" worktree ensure "$TARGET_WS" --package apps/web --prepare --json
```

When `data.ready` is true, run the original test or build. Check `data.targets`, `data.readyFor`, `data.checkoutMode`, `data.commit`, `data.status`, `data.reason`, and `data.issues`. A full checkout skips scope expansion. A sparse checkout may add missing package roots and then recheck the selection.

`data.preparation: reused` means the existing links were verified. `prepared` means a verified offline install or repair completed. Neither proves native artifacts, executable shims, generated files, or optional runtime behavior.

For a previously reviewed package set, use `worktree deps prepare` with the exact full commit from the check. Recheck the current `HEAD` and manifests before running the test. If the revision or scope changed, run the dependency check again.

| Result | Action |
| --- | --- |
| `blocked` | Inspect `data.issues` and preserve local files, deletions, and unexpected links. |
| `review_required` | Inspect `data.reason`, especially cache misses, custom config, existing modules, or verification failures. |
| `dependency_revision_changed` or `dependency_install_blocked` | Run `worktree deps check` again at the current revision. |
| exit 6 or unknown outcome | Run `receipt get <command-id> --json`; do not replay the write. |

## One-time online or scripted install

Only an operator can start `worktree deps install`. Explain why a download or lifecycle script is needed and leave that choice with the operator. Use the reviewed commit, then wait for the managed terminal and require `data.exited: true` with `data.exitCode: 0`.

```sh
"$RAMULUS_CLI_BIN" worktree deps install "$TARGET_WS" --from "$BASE_SHA" \
  --package apps/web --json
"$RAMULUS_CLI_BIN" terminal wait "$TERM_ID" --exit --timeout 5m --json
```

`--offline` requires a populated store. `--ignore-scripts` may leave native modules or generated artifacts unusable. Recheck links and run the package test after the terminal exits.

## Grow, restore, and recover

For source-only work, omit `--prepare`. For a missing file, use the verified repository-relative path:

```sh
"$RAMULUS_CLI_BIN" worktree sparse inspect "$TARGET_WS" --file "$FILE" --json
"$RAMULUS_CLI_BIN" worktree ensure "$TARGET_WS" --file "$FILE" --json
```

Read `data.status` even on exit 0. `present` and `local_change` require no expansion. `excluded` can be added only with the inspected full `data.commit`; `untracked`, `unsafe`, and `unsupported` require diagnosis. Preserve local deletions and do not evaluate diagnostic text as a command.

To expand a sparse checkout, prefer `ensure` for a package or file. Use `sparse add` only with a reviewed package, directory, or inspected file and commit. To replace the scope, review local and untracked files first. To restore the repository, run:

```sh
"$RAMULUS_CLI_BIN" worktree sparse set "$TARGET_WS" --full --json
```

On an interrupted or unknown operation, recover the original receipt and inspect the destination before retrying. Keep the target locked while the outcome is unknown.

## Transfer and delegation

Give each parallel writer a separate Worktree. Use a full checkout by default and pin the same commit for workers that must share a base. Use sparse creation only for an explicit selection. Verify each returned path, branch, and Workspace ID, and pass the destination Workspace ID to later commands.

```sh
"$RAMULUS_CLI_BIN" agent delegate "Run the web tests" --workspace "$BASE_WS" \
  --new-worktree test/web --base-ref "$BASE_SHA" --json
```

Before a PR, check the intended base, committed diff, local changes, conflicts, tests or CI, and PR status independently. Push, merge, or remove a Worktree only when authorized.
