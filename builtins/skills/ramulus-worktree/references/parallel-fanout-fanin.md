# Parallel Worktree Fan-Out & Fan-In

1. Inspect existing trees with `ramulus worktree list --json` to avoid duplicating branches or dirty trees.
2. Create one worktree per independent write stream (`ramulus worktree create --branch feat/<slice> --json`).
3. Spawn one worker per worktree (`ramulus agent delegate --workspace <wtId> --profile worker ...`), asking each worker to commit clean changes on its branch and submit `ramulus agent report`.
4. Wait incrementally via `ramulus agent wait <id1> <id2> --mode any --until settled|attention --timeout 600s --json`.
5. For each completed worktree, run `ramulus worktree diff` and `ramulus worktree check-conflicts`, then merge in lowest-conflict order and remove retired worktrees cleanly.
