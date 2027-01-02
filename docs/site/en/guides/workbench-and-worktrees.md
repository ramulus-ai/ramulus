---
title: Workbench, Splits & Git Worktrees
description: Import multi-source projects, split panes freely, spin up stacked Git worktrees, carry dirty edits safely, and ship PRs from one Workbench.
section: guides
order: 1
---

# Workbench, Splits & Git Worktrees

[简体中文](../../zh-CN/guides/workbench-and-worktrees.md)

The **Workbench** is your daily engineering canvas. It combines a responsive multi-pane tab shell, rich built-in file viewers, terminals, and first-class multi-level Git Worktree management so multiple Agents can edit isolated branches in parallel without stepping on each other.

## Multi-Source Project Import

Press **`⌘O`** (`Ctrl+O`) or choose **Add Workspace** to register repositories through guided visual workflows:

- **Local folder or multi-pick** — Register one or several existing directories on your local Host or a paired remote Host.
- **Root directory scan** — Point Ramulus at a parent directory (such as `~/dev`) to discover Git repositories and batch-import them cleanly.
- **GitHub clone** — Clone directly into a chosen directory and open the newly registered Workspace immediately.
- **Cross-Host `CompositeProject`** — Group related Workspaces living on different Hosts (for example a laptop checkout and a Linux GPU server) under one logical Project.

## Multi-Level Stacked Git Worktrees

Running two coding Agents inside the same checkout causes index locks, conflicting edits, and broken tests. Ramulus makes Git Worktrees effortless:

1. **Create stacked Worktrees** directly from any Git Workspace or via `ramulus worktree create`—including nested child Worktrees branching off an in-progress feature Worktree.
2. **Main → Worktree Transfer with Dirty-Change Carry** — Started prototyping on `main` and realized it deserves an isolated branch? Transfer uncommitted changes cleanly into a fresh Worktree with optional trusted bootstrap scripts (e.g., linking caches or running install hooks).
3. **Open-Beside Orchestration** — Inspect an Agent's live conversation side-by-side with its Worktree Diff, terminal, or another Agent's sibling Worktree.
4. **Zero-Side-Effect Conflict Checks & Delivery Hub** — Check mergeability without mutating your working tree, sync or merge branches, and push/create Pull Requests straight from the right-hand **Changes** panel.

### Large repositories

Open the Workspace menu and choose **Git & Worktree → New Worktree**. Enter a new branch name or select an existing branch, then choose **Create Worktree**. The new Worktree includes all tracked files by default, even when the current Workspace uses selective checkout.

For new branches, Ramulus prefers the existing remote-tracking default, such as `origin/main`. Creation uses the local ref without fetching. Your usual project setup still applies.

**Starting an Agent?** Choose **New Worktree** in the draft. Leave the branch name blank for automatic naming. Sending the first message creates the Worktree. If the outcome is uncertain, choose **Check state** to recover the receipt before sending again.

For a full checkout from a known base in the CLI, set `BASE_WS` to the source Workspace ID and run the following command. Omit `--from` to keep the CLI’s usual base.

```sh
ramulus worktree create feat/web --workspace "$BASE_WS" --from origin/main --json
```

### Experimental Worktree tools

These tools are off by default. A large repository or missing dependency never enables them. Choose only the operation you need. Asking an Agent for a readiness check leaves the checkout and dependencies unchanged.

To limit the checkout, open **Advanced options → Selective checkout (Experimental)**. Pick a package or folder and review included local dependencies. The wizard skips setup and file copies for a selective checkout. In an Agent draft, choose **Save**. After a reload, review and save the folders again. Switching back to the current workspace clears the selection, installation and carry choices.

For supported pnpm projects, choose **Install dependencies (Experimental)** after creation or enable **Install dependencies before starting the Agent (Experimental)** in the draft. Enable it again if you reload before sending.

Ramulus reuses dependencies that pass its checks. In pnpm 10’s isolated layout it can restore missing links to direct workspace and third-party dependencies already on disk. It checks all proposed links first and never replaces a file or link. Only a fresh install runs pnpm, offline from the local cache with scripts disabled. Preparation needs no extra confirmation.

If a package is missing from the cache, you can review a regular install that may download packages or run scripts. In a draft you can also choose **Continue without installing**. Send the draft again after either choice.

#### CLI workflow

To explicitly refresh the default branch before creating a new Worktree, replace `--from origin/main` with `--from-default`. If the fetch fails, creation stops.

For a selective checkout from a local ref, specify the desired packages and directories.

```sh
ramulus worktree create feat/web --workspace "$BASE_WS" --from origin/main \
  --sparse-package @example/web --sparse-path scripts --no-bootstrap --json
```

This selects the web package, its local dependencies and shared scripts. Repeat either selector for more packages or folders. The same selectors work with `--new-worktree` on transfer, delegate and handoff. On creation, `--path` sets the destination. Git includes direct files in the root and ancestor folders. `--no-bootstrap` skips setup and file copies.

For a preview at a specific revision, use `ramulus worktree sparse plan "$BASE_WS" --from <ref> --package @example/web --path scripts --json`. Review `data.paths` and replace `--from origin/main` with `--from <full-commit>` using `data.commit` to create from that revision. For a directory-only preview, omit `--package @example/web`.

Set `TARGET_WS` to the new `data.workspaceId`. Select the project you want to test or build. If `@example/web` imports `@example/core`, choose `@example/web`. The same command adds any missing package folders and prepares dependencies offline.

```sh
ramulus worktree ensure "$TARGET_WS" --package @example/web --prepare --json
```

When `data.ready` is true, run the test or build in the `data.path` returned by creation. Otherwise check `data.reason` or `data.issues` and preserve local changes. For source only, omit `--prepare`. Check `data.readyFor` to distinguish available sources (`source`) from a package ready to test (`package_check`).

To see what you can do now, run `ramulus worktree readiness "$TARGET_WS" --package apps/web`. It checks source, checkout, search, development and PR requirements without installing anything. Add `--refresh` to check conflicts and GitHub.

If `data.checkoutMode` is `sparse`, local search can miss files. The Agent can check skipped files in the Git index while respecting your edits and deletions. Before opening a PR, verify the test results, committed changes and target branch. A Worktree based on `origin/main` targets `main`.

#### Check pnpm workspace links

Use `ramulus worktree deps check "$TARGET_WS" --package @example/web --json` for a read-only check. Inspect `data.issues` for changed files or unexpected links. Local links alone cannot tell you whether all dependencies work.

If a regular install is needed, an operator can review `data.install.command` and use `ramulus worktree deps install "$TARGET_WS" --package @example/web --from <full-commit> --json` with the checked `data.commit`. This leaves bootstrap trust unchanged. Pass the returned `data.terminalId` to `ramulus terminal wait <terminalId> --exit --json`. Check for a zero exit code, then recheck links and run the test.

#### Change the checkout scope

In the existing Worktree’s menu, choose **Git & Worktree → Expand checkout**. Select a package or enter a folder. Open the new folder count to see only what will be added, including local dependencies. Choose **Add folders** to keep working on the same branch with your edits and chat intact. If the commit or current folders change, review the retained selection again. If the result is uncertain, choose **Check state** first.

For supported pnpm packages, the Workbench checks local links after expansion. If the folders are already present, choose **Check dependencies**. For missing links, choose **Install dependencies** to try offline preparation. If the layout is unclear, a link points elsewhere or a target is missing, inspect the checkout before retrying.

If a test reports a missing file, open **Expand checkout → Missing a file?** Paste the file path or one Vite or Node error line. Confirm the path from the repository root, then choose **Check file**. Only files excluded by Git get a folder suggestion. Review the folder, choose **Add folders** and rerun the test. The whole folder is added. Local deletions stay untouched and no installer runs.

Use `ramulus worktree sparse add "$TARGET_WS" --package @example/test-utils --path fixtures` to expand the current scope. Recheck dependencies and prepare any newly required packages. Use `ramulus worktree sparse set "$TARGET_WS" --path packages/web --path packages/core` to replace the list. A shrink that would hide local changes, untracked or ignored files is blocked. Use `ramulus worktree sparse set "$TARGET_WS" --full` for a full checkout.

If a request times out, recover it with `ramulus receipt get <command-id> --json`. For dependency setup, check the target and any returned terminal before retrying. For checkout changes, use `ramulus worktree ops --pending --json`. Wait for a pending operation. For an unknown outcome, inspect the checkout and use `ramulus worktree reconcile <operation-id> --json`.

## Splits, Tabs & Rich File Previews

- **Window groups & splits**: Split panes right (**`⌘D`**) or down (**`⇧⌘D`**), drag tabs between groups, toggle sidebars (**`⌘B`** / **`⌘L`**), and reopen closed tabs anytime.
- **Universal Command Palette (`⌘K`) & Quick Open (`⌘P`)**: Jump across projects, files, destinations, settings, or paste any `ramulus://` URI or native session ID to open it directly.
- **Built-in previews**: Searchable CodeMirror source editor, Markdown & sandboxed HTML reading views, CSV/TSV tables, zoomable images, audio/video playback, PDF pages, DOCX, XLSX worksheets, PPTX slides, and full `xterm.js` terminals.
- **Responsive across every screen**: The same Workbench adapts seamlessly across Desktop (`wide ≥ 1040px` dual docks), Tablet (`medium-dock` / `medium-sheet`), and Phone (`mobile < 720px` Master–Detail shell with floating bottom bar and draggable Inspector sheet).
