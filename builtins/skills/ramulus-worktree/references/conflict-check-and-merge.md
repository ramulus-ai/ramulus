# Check conflicts and integrate a Worktree

## Review the right revisions

Confirm the source and destination IDs, branches and worktree paths. Inspect local changes in both directories. The following commands compare revisions. Uncommitted edits need separate review.

```sh
ramulus worktree diff "$TARGET_WS" "$SOURCE_WS" --stat --json
ramulus worktree check-conflicts "$SOURCE_WS" --into "$TARGET_WS" --json
```

Git’s merge-tree probe leaves the working files, index and branch refs unchanged. A clean probe still requires the relevant build and tests. Recheck if either branch advances. Respect the selected scope. Preserve local changes.

## Change branches only when authorized

- Check for active writers, pending operations and unresolved work. Preserve local edits. Follow the repository’s branch protection and review process.
- Preview synchronization with `ramulus worktree sync "$SOURCE_WS" --from "$BASE_REF" --strategy merge --dry-run --json`. Removing `--dry-run` performs the merge. The default sync strategy is rebase.
- If local integration is approved, `ramulus worktree merge "$SOURCE_WS" --into "$TARGET_WS" --strategy ff --json` requests a fast-forward. Confirm the resulting revision. Do not change strategy silently if it fails.
- Keep removal separate unless expressly requested. With `--delete-source`, a merge can succeed while cleanup fails. Inspect `data.cleanupWarning` and the Worktree list before any follow-up.

## Open a GitHub pull request

Run the relevant tests in the target checkout. Check `git status --short --branch --untracked-files=all` for local work and `git diff --stat "$BASE_REF"...HEAD` for the committed PR scope. Use a verified, current base such as `origin/main` for that comparison. Review staged and unstaged edits separately. A clean conflict probe covers committed revisions only. Treat a failed check as unknown.

Use the GitHub branch name (`main` for `origin/main`). Keep the intended parent for a stacked change. For a pinned revision supply `--base <branch>` from the task or repository policy. Resolve a genuinely ambiguous target before pushing. Before merging, verify the current PR head, base, required CI and review state.

For PR status use `"$RAMULUS_CLI_BIN" git pr status --refresh --json`. Verify the current branch and base on GitHub before opening or updating a PR.

Check `gh auth status` on the Workspace Host. If GitHub CLI is missing, use **Settings → Native CLI tools** for the official download. Keep credentials private. Only when authorized, use `ramulus git push` or `ramulus git pr create --title <title> --json` (pushes by default). Use the Compare link when available.

## Retire an authorized checkout

Check ignored files, work in progress, running Agents, child Worktrees and branch retention. Default removal can stop tasks, discard changes, delete the branch and cascade to children. For a clean derived checkout whose branch should survive, use `ramulus worktree remove "$SOURCE_WS" --keep-branch --no-force-dirty --no-force-unmerged --children block --json`. Preserve the primary checkout. On timeout, use [recovery](worktree-reconcile.md).
