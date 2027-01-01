# Parallel Worktrees for independent writers

Read-only reviewers can share the current checkout. For writers, agree on separate files and interfaces first. Include any shared generated files and lockfile changes in a single worker’s scope.

## Start each worker once

1. Run `ramulus worktree list "$BASE_WS" --json` and check for a checkout already assigned to this task. Use `ramulus agent delegate "Update the API tests" --workspace "$API_WS" --json` to target that existing checkout.
2. If a new checkout is needed, review a [sparse plan](large-repositories.md) and pin the same commit for workers that must share a base. Create and delegate in one step.

```sh
ramulus agent delegate "Update the API tests. Install only the API dependencies here and report the checks." \
  --workspace "$BASE_WS" --new-worktree test/api --base-ref "$BASE_SHA" \
  --sparse-package @example/api --sparse-path scripts --no-bootstrap --json
```

3. Record the assignment, Agent and Workspace IDs as they become available. A gated or queued assignment may have no checkout yet. For an interrupted dispatch, use [receipt recovery](worktree-reconcile.md) before retrying.
4. Keep dependency links private to each checkout. Stagger expensive installs and builds when workers compete for disk or memory.

## Review and integrate

- Wait on the actual Agent IDs with `ramulus agent wait "$API_AGENT" "$WEB_AGENT" --mode any --until settled --timeout 600s --json`. Handle attention requests and check the remaining workers separately.
- Review each report and the actual working directory. Branch comparisons can omit uncommitted changes. Check both `git status --short` and the branch diff.
- Follow the repository’s [integration and cleanup rules](conflict-check-and-merge.md). Keep committing, merging, pushing and removal within the user’s authorization.
