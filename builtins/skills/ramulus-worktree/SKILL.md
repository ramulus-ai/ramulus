---
name: ramulus-worktree
version: "1.0.0"
description: "Git Worktree topology discovery, atomic create/reconcile, zero-side-effect conflict checks, diffing, merging, and safe cleanup."
domain: worktree
---

# Ramulus Worktree & Cross-Worktree Coordination

Each Git Worktree is a first-class Ramulus Workspace sharing a canonical `gitCommonDir` (`repoKey`). Use sibling Worktrees whenever multiple Agents edit code in parallel.

## Decision Flow
1. Discover topology & branches first: `ramulus workspace locate --json`, `ramulus worktree list --json`, and `ramulus git branches --json`.
2. **Transfer & continue in a new worktree (default when moving work off Main)**: `ramulus worktree transfer --new-worktree <feat/...> [--carry-changes copy|move] [--prompt <next>] --json` (creates the worktree, carries conversation context & optional dirty changes, and leaves a clickable transfer card in Main).
3. Or create a standalone/stacked worktree (`ramulus worktree create --branch <feat/...> [--from <ref>] [--carry-changes copy|move] --json`) and delegate parallel workers (`ramulus agent delegate --workspace <wsId> --new-worktree <branch> --title <t> --objective <obj> --json`) then wait via `ramulus agent wait`.
4. Review cross-worktree output without touching any working tree:
   - `ramulus worktree diff <baseWs> <targetWs> --stat --json`
   - `ramulus worktree check-conflicts <sourceWs> --into <targetWs> --json`
5. Deliver locally via `ramulus worktree sync` / `ramulus worktree merge` (or remotely via `ramulus git push` / `ramulus git pr create --title <t> --json`), and remove via `ramulus worktree remove <workspaceId> [--children cascade|reparent|block] [--keep-branch]`.

## References
| Task | Read |
| --- | --- |
| Multi-worktree parallel fan-out / fan-in playbook | [Parallel fan-out](references/parallel-fanout-fanin.md) |
| Zero-side-effect merge-tree conflict checks & merging | [Conflict check and merge](references/conflict-check-and-merge.md) |
| Destination fence & unknown operation reconciliation | [Worktree reconcile](references/worktree-reconcile.md) |
