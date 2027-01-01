---
id: worktrees
order: 3
title: "Git Worktrees & Cross-Worktree Coordination"
summary: "Parallel code isolation, zero-side-effect conflict checks, destination fences and reconciliation."
relatedFamilies: ["worktree", "workspace", "agent"]
relatedSkills: ["ramulus-worktree"]
---

# Git Worktrees

- Use same-Workspace child Agents for read-only research or reviews.
- For a pnpm build or test in a linked Worktree, run `ramulus worktree ensure --package apps/web --prepare --json` on the importing project. This adds missing package folders and prepares dependencies offline without scripts. When `data.ready` is true, run the check. Otherwise inspect `data.reason` or `data.issues` and preserve local changes.
- Omit `--prepare` for source only. For one file use `ramulus worktree ensure --file <path> --json`. From a parent chat, pass the target Workspace ID after `ensure` even after changing directories.
- For a separate package task use `ramulus worktree create feat/web --from-default --sparse-package @example/web --no-bootstrap --json`. The Host refreshes the matching origin branch when available. Choose an explicit revision with `--from` when the task has a required base.
- Use sibling Git Worktrees (`ramulus worktree create`) whenever multiple Agents edit code in parallel so working trees, Git indices, and build outputs never collide.
- For a missing package in an existing sparse Worktree, choose **Git & Worktree → Expand checkout**. Review the new folders and choose **Add folders**. If the package is already present, **Check dependencies** verifies supported pnpm links without changing the checkout.
- For a missing file, open **Expand checkout → Missing a file?** or run `ramulus worktree sparse inspect <workspaceId> --file <path> --json`. Only `excluded` offers a parent folder. Check the path, confirm the folder and rerun the original test. Preserve local deletions.
- Preview local package dependencies with `ramulus worktree sparse plan <baseWs> --package @example/web --from main --json`. Review committed targets and dependencies. Add scripts, fixtures or other inputs explicitly.
- Create with `ramulus worktree create feat/web --workspace <baseWs> --from <commit> --sparse-package @example/web --sparse-path scripts --no-bootstrap --json`. Use the same repeatable scope flags with transfer, delegate or handoff when creating a Worktree. Install only the required packages in the returned directory. Share the package store and keep each checkout's dependency links isolated.
- Inspect with `ramulus worktree sparse inspect <workspaceId>`. Expand with `ramulus worktree sparse add <workspaceId> --package <pkg> --path <dir>`. Replace the entire list with `ramulus worktree sparse set <workspaceId> --path <dir>` or restore all tracked files with `--full`. Check ignored and untracked files before shrinking.
- For read-only checks use `ramulus worktree deps check <workspaceId> --package apps/web --json`. Only operators can start a regular install with downloads or scripts.
- For an unknown operation, check the original receipt and `ramulus worktree ops --pending --json`. Wait for active operations. Reconcile interrupted ones with `ramulus worktree reconcile <op-id> --json`. For remote delegation use `ramulus assignment reconcile <assignmentId> --json` on the originating Host.
- Check mergeability without touching any working tree via `ramulus worktree check-conflicts <src> --into <target> --json`.
