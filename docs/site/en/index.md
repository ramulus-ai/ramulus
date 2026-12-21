---
title: Introduction to Ramulus
description: "Start coding on any device, follow one project tree and split the work across agents with Ramulus, an open-source workbench."
section: getting-started
order: 1
---

# Introduction to Ramulus

[简体中文](../zh-CN/index.md)

**Ramulus is a local-first workbench for coding agents.** Start a task on your phone, review a diff in a browser and continue on your desktop. Desktop, iOS, Android and the web share the same core tools for running commands, working with files, directing agents and approving actions.

Start with [npm and a local PWA](getting-started/quickstart.md#npm), open [ramulus.app](https://ramulus.app) to connect a computer, or download Desktop. Projects and Agents run on the computer you connect.

## What makes Ramulus different

- **One tree, multiple panes.** The left sidebar groups workspaces and Git worktrees by project. Expand an agent to find its subtasks, browser sessions and terminals. Split the view to follow a conversation, diff and test run together. On a phone, stack two panes in portrait or place them side by side in wide landscape.
- **Schedule work by dependency.** Let one agent plan a release and delegate testing and release notes to separate workspaces. The testing agent can delegate again by platform. In the Orchestration graph, connect both runs to a final review so it waits for both results. Use separate worktrees for parallel edits.
- **Keep your native tools.** Ramulus integrates with 21+ agents, including Codex, Claude Code and Gemini CLI, through their native CLIs and protocols. Keep your existing accounts and approvals. Built-in skills load from private session directories by default.
- **Choose what to share.** In Library, assign skills, MCP servers and instructions by agent and workspace. Native Sync is on by default and writes managed entries to native configuration files. You can preview assignments, resolve conflicts, restore backups or turn sync off.
- **Watch and take over.** Built-in Computer Use lets agents operate authorized windows. Ramulus Browser checks web pages. With Generative UI (GenUI), you can explore a test report or compare options in an interactive, sandboxed card in the conversation.

## Choose your path

| What you want to do | Start here |
| --- | --- |
| Try the interface right now with zero install | [Launch instant PWA (`ramulus.app`)](https://ramulus.app) |
| Download Ramulus or run it with npm or from source | [Quick Start](getting-started/quickstart.md) |
| Understand Host, Project, Workspace, Worktree & Agent | [Core Concepts & Work Model](getting-started/work-model.md) |
| Connect Codex, Claude Code, Antigravity, Pi, omp or Custom ACP | [21+ Built-in External Agents](agents/overview.md) |
| Run parallel agents across stacked Git worktrees | [Workbench & Git Worktrees](guides/workbench-and-worktrees.md) |
| Coordinate recursive multi-agent DAGs, forks & visibility | [Multi-Agent Orchestration](guides/orchestration.md) |
| Connect phone, tablet & multiple Hosts (self-host today + Cloud roadmap) | [Multi-Host & Self-Hosted Relay](guides/multi-host-and-relay.md) |
| Explore themes, palettes, layout craft & personalization | [Appearance & Personalization](guides/appearance-and-personalization.md) |
| Inspect 33 CLI command families, exit codes & Pinned Agent Mode | [CLI Reference](reference/cli.md) |
| Review authorization redlines and encryption guarantees | [Security, Permissions & Privacy](reference/security-and-privacy.md) |

## Open source and self-hosting

The entire Ramulus stack is open source on [GitHub](https://github.com/ramulus-ai/ramulus). The Host, clients and relay use Apache 2.0. The native Computer driver is an MIT-licensed fork of [Cua](https://github.com/trycua/cua). Connect your machines over LAN, Tailscale or a self-hosted end-to-end encrypted relay.
