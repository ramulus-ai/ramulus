---
title: 多 Agent 編排與對話分岔
description: 委派遞迴子 Agent 與 DAG 任務相依圖、在 Coordination Graph 檢視即時拓樸，並靈活運用原生 Fork 與攜帶上下文分岔。
section: guides
order: 2
---

# 多 Agent 編排與對話分岔

[English](../../en/guides/orchestration.md)

Ramulus 提供結構化的多 Agent 協作能力，告別脆弱的手動複製貼上提示詞與輪詢迴圈。任何已授權的 Agent 都能將任務拆解為委派的子 Agent、以 DAG 協調相依關係、透過 SSE 乾淨地等待結果，並在各層級之間傳遞精簡的引用包。

## 遞迴委派與任務 DAG

協調者 Agent 可以在同一 Workspace、新建的兄弟 Git Worktree，或已授權的遠端 Peer Host 上派生專職子 Agent，同時由 Host 強制落實單調系譜安全邊界：

- **委派層級與權限** 子 Agent 的層級為 `depth = parent.depth + 1`。子 Agent 的權限等級不得高於父 Agent，跨主機派發範圍也僅限於父 Agent 獲准存取的主機。
- **引用優先的 `ContextBundle` 交接**：父 Agent 傳遞結構化引用（檔案路徑、行號範圍、Diff、Spec ID 與前置子報告），而非反覆塞入冗長原始對話紀錄導致上下文膨脹。
- **零輪詢 SSE 等待**：Agent 透過 `ramulus agent wait` 乾淨阻塞等待，不必浪費回合在迴圈中輪詢：

```sh
# 等待所有委派的工作者結算或需要人工關注（逾時絕不會取消背景任務）
ramulus agent wait a-worker1 a-worker2 --mode all --until settled --timeout 300s --json

# 彙整已完成工作者的結構化最終報告
ramulus agent reports a-worker1 a-worker2 --json
```

## Coordination Graph

在 Workbench 中開啟 **Coordination Graph** 分頁，即可即時透視整個多 Agent 編排拓樸：

- 檢視父子樹狀結構（`ramulus graph tree`）、DAG 相依邊線（`ramulus graph dag`）、祖先系譜（`ramulus graph lineage`）以及下游影響範圍（`ramulus graph impact`）。
- 一眼掌握受阻節點、待處理的原生權限核准或失敗的工作者，並直接點擊任一節點切入其即時對話。

## 對話分岔（Fork）與複製上下文

需要將調查往兩個方向分頭探索，或是在任務途中切換執行器而不遺失既有進度？

- **協定層原生 Fork**：每當外部 Agent 宣告支援原生工作階段分岔（例如 OpenCode、Antigravity、Kimi Code、Qoder、Oh My Pi 或 Hermes Agent），Ramulus 會執行即時原生分岔，完整保留該 Agent 自身的工作階段結構。
- **攜帶上下文分岔（Context-Carried Fork）**：針對未提供原生分岔的執行器——或是**跨不同執行器分岔**時（例如將 Claude Code 的分析結果交棒給 Codex 實作）——Ramulus 會組裝結構化的上下文膠囊，讓新建立的兄弟 Agent 帶著完整脈絡無縫接續。
- **複製上下文（Copy Context）**：在任一對話回合或整個對話上按右鍵，即可複製乾淨且經機密遮罩的上下文引用包，方便貼到另一個 Agent、Spec 或 Issue 追蹤系統中。
