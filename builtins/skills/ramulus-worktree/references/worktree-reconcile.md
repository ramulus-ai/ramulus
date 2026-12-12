# Worktree Destination Fence & Reconciliation

- Worktree creation and removal persist a two-phase `worktree_operation` record before invoking `git worktree`.
- If a crash or timeout leaves `status: "unknown"`, a **destination fence** blocks duplicate creation at that path (`409 worktree_destination_fenced`).
- List fenced operations via `ramulus worktree ops --pending --json`, then run `ramulus worktree reconcile <operation-id> --json`: Host re-verifies the real physical directory and `.git` `gitdir` pointer, registers an already-created checkout or clears an absent path, and releases the fence without repeating `git worktree add`.
