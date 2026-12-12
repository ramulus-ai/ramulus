# Conflict Check, Sync & Merge

- `ramulus worktree check-conflicts <srcWs> --into <dstWs> --json` uses `git merge-tree --write-tree` in memory — it never modifies any working tree, index, or branch ref.
- Before `worktree sync` or `worktree merge`:
  - Ensure neither source nor target worktree has an active writing Agent.
  - Ensure working trees are clean (no uncommitted files) and have no unreleased `unknown` Runs.
- Prefer `--strategy merge` or `--strategy ff` for clear provenance; pass `--delete-source` on `worktree merge` to archive and remove the merged worktree atomically after success.
- Never delete a `primary: true` main worktree.
