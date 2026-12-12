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
- Check mergeability without touching any working tree via `ramulus worktree check-conflicts <src> --into <target> --json`.
- If creation/removal is interrupted (`status: unknown`), inspect and finish safely via `ramulus worktree reconcile <op-id>` rather than repeating physical creation.
