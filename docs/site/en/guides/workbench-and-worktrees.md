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

## Splits, Tabs & Rich File Previews

- **Window groups & splits**: Split panes right (**`⌘D`**) or down (**`⇧⌘D`**), drag tabs between groups, toggle sidebars (**`⌘B`** / **`⌘L`**), and reopen closed tabs anytime.
- **Universal Command Palette (`⌘K`) & Quick Open (`⌘P`)**: Jump across projects, files, destinations, settings, or paste any `ramulus://` URI or native session ID to open it directly.
- **Built-in previews**: Searchable CodeMirror source editor, Markdown & sandboxed HTML reading views, CSV/TSV tables, zoomable images, audio/video playback, PDF pages, DOCX, XLSX worksheets, PPTX slides, and full `xterm.js` terminals.
- **Responsive across every screen**: The same Workbench adapts seamlessly across Desktop (`wide ≥ 1040px` dual docks), Tablet (`medium-dock` / `medium-sheet`), and Phone (`mobile < 720px` Master–Detail shell with floating bottom bar and draggable Inspector sheet).
