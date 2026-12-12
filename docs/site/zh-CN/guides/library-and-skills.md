---
title: Library、Skills（ramulus-env）、MCP 与 Hooks
description: 集中管理 Instructions、多文件 Skills、Profiles、Suites、MCP 服务器与原生 Hooks，并在私有暂存区按会话注入，绝不污染用户主目录。
section: guides
order: 3
---

# Library、Skills（`ramulus-env`）、MCP 与 Hooks

[English](../../en/guides/library-and-skills.md)

**Library（资产库）** 统一沉淀你在多个 Agent 之间复用的所有上下文与工具资产——包括 **Instructions（指令）**、**Skills（技能）**、**Profiles（角色配置）**、**Suites（套装）**、**MCP Servers**、**Hooks** 以及可选开启的 **Native Sync（原生同步）**。所有资源都在 Host 私有暂存目录（`<RAMULUS_HOME>/host/library/agents/<agentId>/`）按会话干净注入。

## 零安装 `ramulus-env` 与用户 `ramulus-skills` 双路由隔离

在 Ramulus 内启动的每个 Agent 默认通过两套严格隔离的机制获得环境感知：

1. **L0 环境引导 + 常驻 `ramulus-env` 系统技能路由器** — 注入一段紧凑的环境头（硬上限 `<= 350` tokens），并将全部内置 Ramulus 能力技能（`ramulus-browser`、`ramulus-computer`、`ramulus-worktree`、`ramulus-orchestration`、`ramulus-spec`、`ramulus-plans`、`ramulus-history`、`ramulus-genui` 等）折叠进单一顶层索引技能 `ramulus-env`，保持 `O(1)` 恒定提示词开销且不污染 `/` 命令面板。
2. **可选用户 `ramulus-skills` 路由器** — 与内置技能彻底分桶，确保内置能力绝不会挤占用户自定义技能的描述额度（例如 Codex 的 1024 字节描述限制）。

## 编写自包含 Skill

一个可移植的 Skill 目录包含入口 `SKILL.md` 及按需读取的 `references/*.md`：

```text
my-review-skill/
├── SKILL.md           # 触发条件描述、核心步骤与引用指针
└── references/
    └── checklist.md   # 按需渐进加载的详细清单
```

每个执行器都会诚实上报其技能注入方式（`native-root`、`native-flag`、`isolated-home`、`native-config`、`prompt-fallback` 或 `builtin`）。也可通过 CLI 管理共享位置与链接方式：

```sh
pnpm ramulus library skill where --shared
pnpm ramulus library skill how --link
pnpm ramulus library skill auto-update --on
```

## 统一 MCP 服务器与 MCP Router

在 Library 中一次配置 stdio、Streamable HTTP 或传统 SSE 类型的 MCP 服务器，并直接引用 SecretVault 凭据 ID，避免明文令牌散落各处：

```sh
# 添加指定作用域的 MCP 服务器
pnpm ramulus library mcp add github \
  --url https://api.githubcopilot.com/mcp/ \
  --agents claude,codex

# 开启 MCP Router（按需连接或 Code Mode）
pnpm ramulus library mcp router --on --code-mode
```

## 原生 Hooks 与可选 Native Sync

- **原生 Hooks**：配置 `PreToolUse`、`PostToolUse`、`UserPromptSubmit`、`Stop`、`SessionStart`、`PermissionRequest`、`AfterAgent` 等命令钩子，自动映射到支持原生 Hook 的执行器（Codex、Claude Code、Gemini CLI、Grok Build、Antigravity）。Hook 治理权限始终保留在人类操作者手里。
- **可选 Native Sync**：默认情况下，Ramulus 绝不改写 `~/.claude`、`~/.codex` 或 `~/.agents`。如果你希望把 Library 里的 MCP、Skills 或指令反向同步给终端里直接运行的原生 CLI，可显式开启 **Native Sync**，支持所见即所得预览与一键还原（`--put-back`）。
- **Profiles & Suites**：把指令、技能、MCP 和开场提示词打包为可复用的角色与套装，支持通过 `ramulus library project export` 导出分享。
