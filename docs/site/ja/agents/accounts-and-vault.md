---
title: AI アカウント・隔離プロファイル・SecretVault
description: ユーザーのホーム設定を書き換えることなく、ネイティブ CLI ログイン、OS キーチェーン保護の SecretVault API キー、および複数アカウント向け隔離 Agent プロファイルを管理します。
section: agents
order: 3
---

# AI アカウント・隔離プロファイル・SecretVault

[English](../../en/agents/accounts-and-vault.md)

Ramulusは**Agentの認証方式**と**ワークスペースの構成**を明確に分離しており、既存のターミナルログイン、OS暗号化APIキー、仕事用・個人用の隔離アカウントをすっきり併用できます。

## ホーム設定を汚さないネイティブ認証

デフォルトでは、すべての外部Agentが既存のネイティブセッションと認証情報をそのまま使用します（Claude Code OAuth、ChatGPT/Codexログイン、GitHub Copilot CLI、Gemini CLIなど）。Ramulusは平文のシークレットを複製したり、`~/.claude`、`~/.codex`、`~/.agents`を書き換えたりせず、準備状態とレート制限の健全性のみを確認します。

```sh
# 各エグゼキューターのログイン状態とクォータ／レート制限を確認
pnpm ramulus agents accounts

# 許可リストに基づく対話ログインまたは OAuth フローを実行
pnpm ramulus agents login codex
pnpm ramulus agents logout codex
```

## Host SecretVault

APIキー認証、OpenAI/Anthropic互換のカスタムゲートウェイ、またはMCPサーバーのトークンを利用する場合は、平文の`.env`ファイルではなくHostの暗号化ストレージ**`SecretVault`**に保管できます。

- **OS キーチェーン保護**：Vaultのマスターキーは各プラットフォーム標準のキーチェーンに格納されます（macOS Keychainの`dev.ramulus.host.vault`、Windows資格情報マネージャー、Linux Secret Service）。
- **平文出力ゼロ**：シークレットは`--secret-stdin`またはマスク済みUI入力で受け取り、プロバイダーに対してライブ検証したうえでHostのシークレット・リダクターに自動登録します。これにより、ログ、ターミナル出力、履歴検索インデックス、プッシュ通知へ値が漏れることはありません。
- **参照保護**：有効なProfileやMCPサーバーから参照されている認証情報を削除しようとすると`409`コンフリクトエラーで保護され、`--force`を明示しない限り削除されません。

```sh
# SecretVault の保護レベルとローカル検出済み AI サービスを確認
pnpm ramulus vault status

# 標準入力から API キーを安全に登録（シェル引数には渡しません）
printf '%s' "$ANTHROPIC_API_KEY" | pnpm ramulus vault add \
  --label "Work Anthropic" \
  --provider anthropic \
  --secret-stdin

# 登録済み認証情報の一覧確認、疎通検証、削除
pnpm ramulus vault list
pnpm ramulus vault verify <credential-id>
pnpm ramulus vault remove <credential-id>
```

## 複数アカウント向け隔離プロファイル（Isolated Profiles）

同じAgent CLIで個人用アカウントと業務用アカウントを分けたい場合、プロファイルごとの環境ルートディレクトリに基づく**隔離プロファイル**を使用できます（`KIRO_HOME`、`KIMI_CODE_HOME`、`CODEBUDDY_CONFIG_DIR`、`HERMES_HOME`、隔離版Gemini/Antigravityホームなど）。

```sh
# 指定エグゼキューターの隔離プロファイル一覧を表示
pnpm ramulus agents profiles claude

# 専用の隔離プロファイルにログイン
pnpm ramulus agents login claude --profile work
```

各隔離プロファイルの認証状態はHost専用のプライベートディレクトリ（`<RAMULUS_HOME>/...`）内に保存されるため、アカウントを切り替えてもグローバルなターミナルCLIの状態と衝突しません。
