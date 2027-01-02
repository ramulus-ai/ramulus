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
- Use sibling Git Worktrees (`ramulus worktree create`) whenever multiple Agents edit code in parallel so working trees, Git indices, and build outputs never collide.
- Use `ramulus worktree create feat/web --json` for a standard checkout or `--from <ref>` for a specific base. Use the repository’s setup and test commands.
- For an unknown operation, check the original receipt and `ramulus worktree ops --pending --json`. Wait for active operations. Reconcile interrupted ones with `ramulus worktree reconcile <op-id> --json`. For remote delegation use `ramulus assignment reconcile <assignmentId> --json` on the originating Host.
- Check mergeability without touching any working tree via `ramulus worktree check-conflicts <src> --into <target> --json`.
- Before a PR, review local edits and committed changes separately. `ramulus git pr status` reports the suggested target branch. Use `--base <branch>` on creation for a pinned revision. Check CI and reviews on the current PR before merging.

## Experimental Worktree tools

Only use the requested operation. A large repository or a failed test alone does not enable these tools. An assessment does not opt in to setup or expansion.

- Run `ramulus worktree readiness [workspaceId] --json` for a local assessment. Use `--file PATH` or `--package IMPORTER` for a specific task. Add `--refresh` to check conflicts and GitHub. Read `data.readiness.minimumUsable`, `complete`, `searchable`, `developmentReady`, and `prReady` independently. `needs_check` names the next check. `unknown` means evidence was unavailable.
- For explicitly requested offline pnpm preparation, run `ramulus worktree ensure --package apps/web --prepare --json` on the importing project. This adds missing package folders and prepares dependencies offline without scripts. When `data.ready` is true, run the check. Otherwise inspect `data.reason` or `data.issues` and preserve local changes.
- Omit `--prepare` for source only. For one file use `ramulus worktree ensure --file <path> --json`. From a parent chat, pass the target Workspace ID after `ensure` even after changing directories.
- Package results identify the importers in `data.targets` and the scope in `data.checkoutMode`. For a sparse checkout, search local files and use `git --no-lazy-fetch grep --cached -nIF -e "$QUERY" --` from the root for skipped files. Respect local changes and deletions.
- Use `ramulus worktree create feat/web --from-default --json` only to request a refresh of the repository default. The Host refreshes the matching origin branch when available. New Worktrees default to a full checkout even from a sparse Workspace. Choose an explicit revision with `--from` when the task has a required base.
- For a missing package in an existing sparse Worktree, choose **Git & Worktree → Expand checkout**. Review the new folders and choose **Add folders**. If the package is already present, **Check dependencies** verifies supported pnpm links without changing the checkout.
- For a missing file, open **Expand checkout → Missing a file?** or run `ramulus worktree sparse inspect <workspaceId> --file <path> --json`. Only `excluded` offers a parent folder. Check the path, confirm the folder and rerun the original test. Preserve local deletions.
- Preview local package dependencies with `ramulus worktree sparse plan <baseWs> --package @example/web --from main --json`. Review committed targets and dependencies. Add scripts, fixtures or other inputs explicitly.
- To limit a large checkout to a known package and scripts, use `ramulus worktree create feat/web --workspace <baseWs> --from <commit> --sparse-package @example/web --sparse-path scripts --no-bootstrap --json`. Use the same repeatable scope flags with transfer, delegate or handoff when creating a Worktree. Share the package store and keep each checkout's dependency links isolated.
- Inspect with `ramulus worktree sparse inspect <workspaceId>`. Expand with `ramulus worktree sparse add <workspaceId> --package <pkg> --path <dir>`. Replace the entire list with `ramulus worktree sparse set <workspaceId> --path <dir>` or restore all tracked files with `--full`. Check ignored and untracked files before shrinking.
- For read-only checks use `ramulus worktree deps check <workspaceId> --package apps/web --json`. Only operators can start a regular install with downloads or scripts.
