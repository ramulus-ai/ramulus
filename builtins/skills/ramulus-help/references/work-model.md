# Work Model

- **Host**: Authoritative service owning SQLite state, grants, receipts, admission slots and files.
- **Project**: Logical container of Workspaces; may aggregate Workspaces across multiple Hosts via `groupKey` while each Workspace keeps exactly one executing Host.
- **Workspace**: One physical directory on one Host. Sibling Git Worktrees are first-class Workspaces sharing a canonical `gitCommonDir` (`repoKey`).
- **Agent**: One continuing conversation in one Workspace backed by an external native CLI or built-in executor.
- **Assignment**: Durable delegation record supporting same-workspace children, sibling-worktree workers, and cross-Host workers with DAG dependencies.
