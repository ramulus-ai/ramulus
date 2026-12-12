---
title: Library、Skills（ramulus-env）、MCP 與 Hooks
description: 集中組織可重複使用的 Instructions、多檔案 Skills、Profiles、Suites、MCP 伺服器與原生 Hooks，並在 Host 私有暫存目錄按 Agent 乾淨注入，絕不改動家目錄。
section: guides
order: 3
---

# Library、Skills（`ramulus-env`）、MCP 與 Hooks

[English](../../en/guides/library-and-skills.md)

**Library（資產庫）** 目的地集中管理你在各個 Agent 之間共享的所有可重複使用提示詞資產與工具整合——包括 **Instructions（指令）**、**Skills（技能）**、**Profiles（角色設定）**、**Suites（套組）**、**MCP 伺服器**、**Hooks** 以及選擇性啟用的 **Native Sync（原生同步）**——並依工作階段乾淨地暫存注入至 Host 私有目錄（`<RAMULUS_HOME>/host/library/agents/<agentId>/`）。

## 零安裝 `ramulus-env` 與使用者 `ramulus-skills`

每個在 Ramulus 內啟動的 Agent 預設皆透過兩套嚴格隔離的暫存機制具備環境感知能力：

1. **L0 環境引導 + 常駐 `ramulus-env` 系統技能路由器** — 注入一段精簡的環境標頭（硬性上限 `<= 350` tokens），載入即時的工作區／儲存庫事實，並將所有內建 Ramulus 能力 Skill（`ramulus-browser`、`ramulus-computer`、`ramulus-worktree`、`ramulus-orchestration`、`ramulus-spec`、`ramulus-plans`、`ramulus-history`、`ramulus-genui` 等）收摺至單一頂層索引 Skill `ramulus-env` 之下（`O(1)` 固定提示詞開銷，絕不弄亂 `/` 指令選單）。
2. **選用使用者 `ramulus-skills` 路由器** — 將你的個人與團隊 Skill 與內建項目徹底隔離，確保 Ramulus 內建能力絕不會排擠你的自訂 Skill（例如在 Codex 的 1024 位元組描述額度內）。

## 撰寫自包含的 Skill

一個 Ramulus Skill 是可攜帶的資料夾，包含 `SKILL.md` 入口檔案與選用的 `references/*.md` 參考檔案：

```text
my-review-skill/
├── SKILL.md           # 觸發條件描述、工作流程規則與引用指標
└── references/
    └── checklist.md   # 按需漸進式載入
```

每個轉接器都會誠實回報其注入傳遞模式（`native-root`、`native-flag`、`isolated-home`、`native-config`、`prompt-fallback` 或 `builtin`）。你也可以從 CLI 管理 Skill 存放位置與連結／複製策略：

```sh
pnpm ramulus library skill where --shared
pnpm ramulus library skill how --link
pnpm ramulus library skill auto-update --on
```

## 統一 MCP 伺服器與 MCP Router

在 Library 中一次註冊 stdio、Streamable HTTP 或傳統 SSE 的 MCP 伺服器，並以 ID 綁定 SecretVault 憑證，讓權杖絕不會出現在明文設定檔中：

```sh
# 新增限定特定 Agent 使用的 HTTP 或 stdio MCP 伺服器
pnpm ramulus library mcp add github \
  --url https://api.githubcopilot.com/mcp/ \
  --agents claude,codex

# 切換 MCP Router（按需連線或 Code Mode）
pnpm ramulus library mcp router --on --code-mode
```

## 原生 Hooks 與選擇性 Native Sync

- **原生 Hooks**：掛載命令掛鉤（`PreToolUse`、`PostToolUse`、`UserPromptSubmit`、`Stop`、`SessionStart`、`PermissionRequest`、`AfterAgent`），自動對應至各 Agent 支援的原生 Hook 引擎（Codex、Claude Code、Gemini CLI、Grok Build、Antigravity）。Hook 執行治理在 Host 權威下始終僅限人類操作者控管。
- **選擇性 Native Sync**：預設情況下，Ramulus 絕不寫入 `~/.claude`、`~/.codex` 或 `~/.agents`。如果你希望將 Library 中的 MCP 伺服器、Skills 或 Instructions 同步映照回獨立終端機 CLI，可在 Library 中明確啟用 **Native Sync**——支援所見即所得預覽與乾淨還原（`--put-back`）。
- **Profiles 與 Suites**：將 Instructions、Skills、MCP 伺服器與起始提示詞打包成可分享的 **Profiles** 與 **Suites**（可透過 `ramulus library project export` 匯出為可攜式封包）。
