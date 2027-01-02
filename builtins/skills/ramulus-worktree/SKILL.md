---
name: ramulus-worktree
version: "1.12.0"
description: "Isolate parallel edits, move a conversation to another Worktree or check conflicts."
domain: worktree
nativeTools: [gh]
---

# Ramulus Worktrees

Reuse the checkout assigned to this task. Use native tools for editing, search and single-tree Git. Follow the repository's normal setup, build and test instructions. Keep read-only work observational.

## Start a separate task

Give each parallel writer a separate Worktree. Use a full checkout by default.

```sh
"$RAMULUS_CLI_BIN" worktree create feat/web --json
```

For an independent task based on the repository default, use `--from origin/main` when that is the verified remote-tracking ref. Honor an explicit base. Check `data.branch`, `data.path` and `data.workspaceId`. Pass the new Workspace ID to later commands. Changing directories leaves the chat in its original Workspace.

- To move the chat, use `worktree transfer --to-workspace <workspaceId> --json` and verify the destination Agent and Workspace. Leave edits in place unless asked to carry them.
- To inspect progress, use `worktree ps`. To compare, use `worktree diff <baseWs> <targetWs> --stat` or `worktree check-conflicts <sourceWs> --into <targetWs>`.
- On exit 6, run `receipt get <command-id> --json` before retrying. [Recover an interrupted operation](references/worktree-reconcile.md) without repeating a write.
- Before a PR, review the base, committed changes, local edits and required checks. Push, merge or remove a checkout only when authorized.

[Delegate and coordinate](references/parallel-fanout-fanin.md) · [Compare, merge or retire](references/conflict-check-and-merge.md)

## Experimental tools

Use [the experimental guide](references/large-repositories.md) **only when explicitly requested** for a refresh of the remote default during creation, selective checkout, scope changes, readiness assessment or package preparation. Limit use to the requested operation. A request to inspect never authorizes a change. Repository size, a linked checkout, a missing file or a failed test alone never opts in. Continue ordinary work without asking about experiments.
