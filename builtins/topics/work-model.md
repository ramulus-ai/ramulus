---
id: work-model
order: 1
title: "Work Model: Host → Project → Workspace → Agent"
summary: "Core entity hierarchy, Workspace ownership, Worktrees, and multi-Host aggregation."
relatedFamilies: ["project", "workspace", "worktree", "agent"]
relatedSkills: ["ramulus-core", "ramulus-help"]
---

# Work Model

- **Host**: Authoritative machine running Ramulus Host (local or remote). Owns SQLite state, grants, receipts, slots and files.
- **Project**: Logical group of Workspaces. May aggregate Workspaces across local and remote Hosts via explicit `groupKey` or client links without cross-Host distributed locks.
- **Workspace**: One real directory on exactly one executing Host. Git worktrees are first-class Workspaces (`worktree: true`) grouped by canonical `gitCommonDir` (`repoKey`).
- **Agent**: One continuing conversation inside a Workspace, run by an external native CLI or the built-in executor.
- **Assignment**: First-class delegation record linking parent and worker Agents within a Workspace, across sibling Worktrees, or across peered Hosts.
