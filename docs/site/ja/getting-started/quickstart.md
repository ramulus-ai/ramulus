---
title: クイックスタート
description: ソースから Ramulus を起動し、最初の外部コーディング Agent を接続してワークスペースを開き、ネイティブ権限承認フロー付きの初回ターンを実行します。
section: getting-started
order: 2
---

# クイックスタート

[English](../../en/getting-started/quickstart.md)

[GitHub Releases](https://github.com/ramulus-ai/ramulus/releases) でデスクトップ版とリリースノートを確認し、OS と CPU に合うファイルを選んでください。該当するビルドがない場合は、以下の手順でソースから起動できます。

- macOS · Apple Silicon (arm64) / Intel (x64) · `.dmg`
- Windows · x64 · `.exe`
- Linux · x64 · `.AppImage`, `.deb`, `.rpm`

## 動作要件

| 要件 | 推奨バージョン | 備考 |
| --- | --- | --- |
| **Node.js** | `24.22.2` | Host ランタイムおよびビルドツールチェーンに必要 |
| **pnpm** | `10.28.1` | モノレポ用パッケージマネージャー（`corepack enable`で有効化） |
| **Git** | `2.40+` | 多層 Worktree および差分（Diff）ワークフローに必要 |
| **外部 Agent CLI** | 1つ以上 | 例：`claude`、`codex`、`opencode`、`gemini`、`pi`、または任意の ACP v1 CLI |
| **Rust ツールチェーン** *（任意）* | Stable | ネイティブの`ramulus-computer`ドライバーをソースから再ビルドする場合のみ必要 |

## 1. 依存関係のインストールと起動

```sh
git clone https://github.com/ramulus-ai/ramulus.git
cd ramulus

# ワークスペースの依存関係をインストール
pnpm install --frozen-lockfile

# デスクトップ版を起動し、ローカル Host を自動起動（プロセス内 HTTP ホットスワップ対応）
pnpm dev
```

用途に応じた主な起動モードは次のとおりです。

| コマンド | 起動される内容 |
| --- | --- |
| `pnpm dev` | マネージドなローカル Host に接続された Electron Desktop を起動します。 |
| `pnpm dev:all` | 2層ホットリロード対応の Host と Desktop を同時起動します（`--web`で Web/H5 も同時起動、`--takeover`で待機中のマネージド Host を引き継ぎます）。 |
| `pnpm host` | Desktop を開かずにローカル Host サービスをフォアグラウンド起動します（ヘッドレス Linux サーバーに最適です）。 |
| `pnpm start:web` | Web/H5 PWA バンドルをビルドし、配信機能付きで Host を起動します。続けて`pnpm ramulus host pair`を実行するとワンタイムのブラウザペアリングリンクを取得できます。 |
| `pnpm ramulus status` | ローカル Host への到達性を確認し、認可済みのワークスペース一覧を表示します。 |

## 2. 初回オンボーディングの完了

[ramulus.app](https://ramulus.app) の接続画面で、Ramulus を実行中のパソコンの Host アドレスと「設定 › デバイスのペアリング」で発行した 8 文字のコードを入力します。招待を貼り付けるか、後でペアリングすることもできます。スマートフォンではナビゲーションのレイアウト設定は省略されます。

パソコンでは初回起動時または後で必要に応じて以下の設定を確認してください。

- **外観とタイポグラフィ** — ライト／ダーク外観、6種類のOKLCHパレット（`neutral`、`ramulus`、`paper`、`rose`、`iris`、`slate`）、およびリーディングプリセット（`Balanced`、`Modern Studio`、`Editorial Reading`、`Engineering Dense`、`Large Comfort`）を選択します。
- **デスティネーションレールとレイアウト** — `54px`のデスティネーションレールを常時表示するか、どの機能（`Workbench`、`Computer`、`History`、`Plans`、`Spec`、`Library`、`Pet`）をピン留めするかを設定します。
- **Agent の自動検出** — Ramulusは`PATH`および標準インストール先から対応済みの外部Agent CLIを自動検出します。既存の設定ファイルを書き換えることはありません。
- **システム権限（macOS / Linux）** — Ramulus Computer、音声入力、ローカルネットワーク検出を利用する場合は、画面収録・アクセシビリティ・ローカルネットワーク・マイク権限を任意で確認・許可できます。

## 3. 最初の外部 Agent を接続する

すでにターミナルでClaude Code、Codex、OpenCode、Gemini CLIなどの対応CLIを利用している場合、**追加のログイン作業は不要です**。Ramulusが既存のネイティブ認証をそのまま自動で認識します。

また、CLIや**設定 › Agents**から状態確認・インストール・ログインを行うこともできます。

```sh
# 検出されたすべてのエグゼキューター、バージョン、ログイン準備状況を表示
pnpm ramulus agents

# 公式の最新リリースを確認し、ネイティブ配布チャネルからインストール
pnpm ramulus agents check
pnpm ramulus agents install codex

# 統合ログインフローを起動、または SecretVault 認証情報を紐付け
pnpm ramulus agents login claude
```

## 4. プロジェクトを開いて初回ターンを実行する

1. **`⌘O`**（macOS）または**`Ctrl+O`**（Windows/Linux）を押し、ローカルフォルダのインポート、親ディレクトリ配下のGitリポジトリ一括スキャン、またはGitHubからの直接クローンを行います。
2. **`⌘T`**を押してWorkspace内に新しいAgent下書きを作成します。最初のプロンプトを送信するまでHostには何も書き込まれません。
3. **エグゼキューター（Executor）**チップ、**モデル**、**Thinking Effort / Fast ティア**、および**権限モード**（`Read-only`、`Always ask`、`Auto`、`Full access`）を選択します。
4. プロンプトを送信します。外部Agentが発行するツール実行許可プロンプト、確認質問、ネイティブ計画はすべて会話スレッド内にインライン表示され、あなたの判断がAgentのネイティブプロトコル経由で直接返されます。

## 次のステップ

- Host、Project、Workspace、Worktree、Agentの全体構造は[コアコンセプトとワークモデル](work-model.md)をご覧ください。
- 18種類の組み込みアダプターとCustom ACPの詳細は[18+ 組み込み外部 Agent](../agents/overview.md)を参照してください。
- スマートフォンや別マシンとのペアリングは[マルチ Host・モバイルペアリング・セルフホスト Relay](../guides/multi-host-and-relay.md)で解説しています。
