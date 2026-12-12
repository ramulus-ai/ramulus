---
title: マルチ Agent オーケストレーションと会話フォーク
description: 再帰的なサブ Agent や DAG タスクグラフを委任し、Coordination Graph でリアルタイムのトポロジーを可視化し、ネイティブ Fork やコンテキスト引き継ぎフォークを活用します。
section: guides
order: 2
---

# マルチ Agent オーケストレーションと会話フォーク

[English](../../en/guides/orchestration.md)

Ramulusは、壊れやすいプロンプトの手動コピペやポーリングループに頼らない構造化されたマルチAgent協調を実現します。認可されたAgentはタスクを子Agentへ分割委任し、DAGとして依存関係を制御し、SSE経由で待機して、階層間でコンパクトな参照バンドルを受け渡せます。

## 再帰的委任とタスク DAG

コーディネーターAgentは、同一Workspace内、新規作成した兄弟Git Worktree、あるいは認可済みリモートPeer Host上に専門の子Agentを生成できます。その際、Hostが単調な系譜安全制約を常に強制します。

- **委任階層と権限** 子 Agent の深さは `depth = parent.depth + 1` です。子 Agent の `permissionMode` は親の権限を超えず、`allowedPeerHostIds` も親に許可された範囲に限られます。
- **参照ファーストの `ContextBundle` ハンドオフ**：生のトランスクリプトを丸ごと詰め込んでコンテキストウィンドウを圧迫する代わりに、構造化された参照情報（ファイルパス、行範囲、Diff、Spec ID、先行する子Agentのレポート）を受け渡します。
- **ゼロポーリング SSE 待機**：Agentはループでポーリングしてターンを浪費する代わりに、`ramulus agent wait`でクリーンに待機できます。

```sh
# 委任した全ワーカーが確定または要確認状態になるまで待機（タイムアウトしても作業はキャンセルされません）
ramulus agent wait a-worker1 a-worker2 --mode all --until settled --timeout 300s --json

# 完了したワーカーから構造化された最終レポートを収集
ramulus agent reports a-worker1 a-worker2 --json
```

## Coordination Graph

Workbenchの**Coordination Graph**タブを開くと、稼働中のオーケストレーション・トポロジーをリアルタイムに俯瞰できます。

- 親子ツリー（`ramulus graph tree`）、DAG依存エッジ（`ramulus graph dag`）、祖先系譜（`ramulus graph lineage`）、下流への影響範囲（`ramulus graph impact`）を確認できます。
- ブロック中のノード、承認待ちのネイティブ権限プロンプト、失敗したワーカーを一目で把握し、任意のノードをクリックしてライブ会話へ直接移動できます。

## 会話フォーク（Fork）とコンテキストコピー

調査を2つのアプローチに分岐させたい場合や、進捗を保ったまま途中で別エグゼキューターへ切り替えたい場合に活用できます。

- **プロトコルネイティブ Fork**：OpenCode、Antigravity、Kimi Code、Qoder、Oh My Pi、Hermes Agentのように外部Agentがネイティブのセッションフォークを宣言している場合、そのAgent自身のセッション構造を保持したまま即座にネイティブフォークを実行します。
- **コンテキスト引き継ぎフォーク（Context-Carried Fork）**：ネイティブフォークを持たないエグゼキューターや、**異なるエグゼキューター間でのフォーク**（例：Claude Codeで行った調査結果をCodexへ引き継ぐ場合）では、Ramulusが構造化されたコンテキストカプセルを生成し、新しい兄弟Agentが連続性を保ったまま即座に作業を再開できます。
- **Copy Context**：任意のターンまたは会話を右クリックするだけで、シークレットをマスキング済みの簡潔なコンテキストバンドルをコピーでき、別AgentやSpec、Issueトラッカーへすぐ貼り付けられます。
