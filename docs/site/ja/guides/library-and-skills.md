---
title: Library・Skills（ramulus-env）・MCP・Hooks
description: 再利用可能な Instructions、複数ファイルの Skills、Profiles、Suites、MCP サーバー、ネイティブ Hooks を一元管理し、ホームディレクトリを汚さず Agent ごとにクリーンに注入します。
section: guides
order: 3
---

# Library・Skills（`ramulus-env`）・MCP・Hooks

[English](../../en/guides/library-and-skills.md)

**Library**は、複数Agent間で共有する再利用可能なプロンプト資産とツール統合を一元管理する場所です。**Instructions**、**Skills**、**Profiles**、**Suites**、**MCP Servers**、**Hooks**、そしてオプトイン式の**Native Sync**をまとめて管理し、Host専用のステージングディレクトリ（`<RAMULUS_HOME>/host/library/agents/<agentId>/`）経由でセッションごとにクリーンに注入します。

## インストール不要の `ramulus-env` とユーザー向け `ramulus-skills`

Ramulus内で起動するすべてのAgentは、厳密に分離された2つのステージング機構によって自動的に環境を認識します。

1. **L0 環境ガイダンス + 常駐 `ramulus-env` システム Skill ルーター** — ワークスペース／リポジトリの最新事実を含むコンパクトなヘッダー（上限`<= 350`トークン）を注入し、組み込みのRamulus機能Skill（`ramulus-browser`、`ramulus-computer`、`ramulus-worktree`、`ramulus-orchestration`、`ramulus-spec`、`ramulus-plans`、`ramulus-history`、`ramulus-genui`など）をすべて単一のトップレベルインデックスSkill`ramulus-env`配下に集約します。これによりプロンプト消費を`O(1)`に抑え、`/`コマンドピッカーも散らかりません。
2. **任意のユーザー `ramulus-skills` ルーター** — 個人やチームのカスタムSkillを組み込みSkillから明確に分離し、Ramulus組み込み機能がカスタムSkillの枠を圧迫しないようにします（例：Codexの1024バイト説明上限）。

## 自己完結型 Skill の作成

RamulusのSkillは、エントリーファイル`SKILL.md`と任意の`references/*.md`ファイルで構成されるポータブルなフォルダです。

```text
my-review-skill/
├── SKILL.md           # トリガー条件、ワークフロールール、参照ポインター
└── references/
    └── checklist.md   # 必要に応じて段階的に読み込み
```

各アダプターは実際の配信方式（`native-root`、`native-flag`、`isolated-home`、`native-config`、`prompt-fallback`、または`builtin`）を正確に報告します。CLIからSkillの配置先やリンク／コピー戦略を管理することもできます。

```sh
pnpm ramulus library skill where --shared
pnpm ramulus library skill how --link
pnpm ramulus library skill auto-update --on
```

## 統合 MCP サーバーと MCP Router

stdio、Streamable HTTP、レガシーSSE形式のMCPサーバーをLibraryに一度登録し、SecretVaultの認証情報をIDで紐付ければ、平文設定ファイルにトークンを残さずに複数Agentへ配布できます。

```sh
# 特定の Agent を対象に HTTP または stdio MCP サーバーを追加
pnpm ramulus library mcp add github \
  --url https://api.githubcopilot.com/mcp/ \
  --agents claude,codex

# MCP Router を有効化（オンデマンド接続または Code Mode）
pnpm ramulus library mcp router --on --code-mode
```

## ネイティブ Hooks とオプトイン式 Native Sync

- **ネイティブ Hooks**：`PreToolUse`、`PostToolUse`、`UserPromptSubmit`、`Stop`、`SessionStart`、`PermissionRequest`、`AfterAgent`といったコマンドフックを設定し、対応するAgentのネイティブフックエンジン（Codex、Claude Code、Gemini CLI、Grok Build、Antigravity）へ自動マッピングします。Hook実行のガバナンスはHost権限下で常に人間のみに限定されます。
- **オプトイン式 Native Sync**：デフォルトではRamulusが`~/.claude`、`~/.codex`、`~/.agents`へ書き込むことはありません。Library内のMCPサーバー、Skills、InstructionsをスタンドアロンのターミナルCLIにも反映したい場合は、Libraryから**Native Sync**を明示的に有効化してください。WYSIWYGプレビューと安全な復元（`--put-back`）に対応しています。
- **Profiles と Suites**：Instructions、Skills、MCPサーバー、スタータープロンプトをまとめて共有可能な**Profiles**および**Suites**として構成でき、`ramulus library project export`でポータブルなバンドルとしてエクスポートできます。
