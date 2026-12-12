---
title: Library, Skills (ramulus-env), MCP & Hooks
description: Organize reusable Instructions, multi-file Skills, Profiles, Suites, MCP servers, and native Hooks—staged cleanly per Agent without mutating home directories.
section: guides
order: 3
---

# Library, Skills (`ramulus-env`), MCP & Hooks

[简体中文](../../zh-CN/guides/library-and-skills.md)

The **Library** destination centralizes every reusable prompt asset and tool integration you share across Agents—**Instructions**, **Skills**, **Profiles**, **Suites**, **MCP Servers**, **Hooks**, and opt-in **Native Sync**—and injects them cleanly per session into Host-private staging directories (`<RAMULUS_HOME>/host/library/agents/<agentId>/`).

## Zero-Install `ramulus-env` vs User `ramulus-skills`

Every Agent launched inside Ramulus is automatically environment-aware through two strictly separated staging mechanisms:

1. **L0 Environment Guidance + Always-on `ramulus-env` System Skill Router** — Injects a compact header (`<= 350` tokens) with live workspace/repo facts and folds all built-in Ramulus capability Skills (`ramulus-browser`, `ramulus-computer`, `ramulus-worktree`, `ramulus-orchestration`, `ramulus-spec`, `ramulus-plans`, `ramulus-history`, `ramulus-genui`, etc.) behind one top-level `ramulus-env` index Skill (`O(1)` prompt overhead, zero `/` command picker clutter).
2. **Optional User `ramulus-skills` Router** — Keeps your personal and team Skills cleanly partitioned from built-ins so Ramulus capabilities never crowd out your custom Skills (for example inside Codex's 1024-byte description budget).

## Authoring Self-Contained Skills

A Ramulus Skill is a portable folder containing a `SKILL.md` entry file plus optional `references/*.md` files:

```text
my-review-skill/
├── SKILL.md           # Trigger description, workflow rules, and pointers
└── references/
    └── checklist.md   # Loaded progressively on demand
```

Every adapter reports its delivery mode honestly (`native-root`, `native-flag`, `isolated-home`, `native-config`, `prompt-fallback`, or `builtin`). You can also manage Skills and link/copy strategies from the CLI:

```sh
pnpm ramulus library skill where --shared
pnpm ramulus library skill how --link
pnpm ramulus library skill auto-update --on
```

## Unified MCP Servers & MCP Router

Register stdio, Streamable HTTP, or legacy SSE MCP servers once in Library and bind Vault credentials by ID so tokens never sit in plaintext config files:

```sh
# Add an HTTP or stdio MCP server scoped to specific agents
pnpm ramulus library mcp add github \
  --url https://api.githubcopilot.com/mcp/ \
  --agents claude,codex

# Toggle the MCP Router (connect on demand or code-mode)
pnpm ramulus library mcp router --on --code-mode
```

## Native Hooks & Opt-In Native Sync

- **Native Hooks**: Attach command hooks (`PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop`, `SessionStart`, `PermissionRequest`, `AfterAgent`) mapped to each Agent's native hook engine where supported (Codex, Claude Code, Gemini CLI, Grok Build, Antigravity). Hook execution governance remains human-only under Host authority.
- **Opt-In Native Sync**: By default, Ramulus never writes to `~/.claude`, `~/.codex`, or `~/.agents`. If you want your Library MCP servers, Skills, or Instructions mirrored back to your standalone terminal CLIs, enable **Native Sync** explicitly in Library—it supports WYSIWYG preview and clean rollback (`--put-back`).
- **Profiles & Suites**: Bundle Instructions, Skills, MCP servers, and starter prompts into shareable **Profiles** and **Suites** (exportable as portable bundles via `ramulus library project export`).
