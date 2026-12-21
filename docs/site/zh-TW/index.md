---
title: Ramulus 簡介
description: "在電腦、平板、手機與瀏覽器使用同一套開源開發工作台。透過專案樹整理任務，分割畫面查看進度，跨工作區協調多個 Agent。"
section: getting-started
order: 1
---

# Ramulus 簡介

[English](../en/index.md)

**Ramulus 是以本機為優先的程式開發工作台。** 用手機指派任務，在瀏覽器檢視程式碼差異，回到桌面繼續同一段對話。桌面版、iOS、Android 與網頁版都能執行指令、存取檔案、調度 Agent 和核准操作。

可以[用 npm 啟動本機 PWA](getting-started/quickstart.md#npm)，也可以先開啟 [ramulus.app](https://ramulus.app) 連接電腦，或下載桌面版。專案和 Agent 都在你連接的電腦上執行。

## 為什麼選擇 Ramulus

- **從專案樹展開，分割畫面並排查看。** 左側欄依專案排列工作區與 Git 工作樹。展開 Agent 即可找到子任務、瀏覽器工作階段和終端機。分割畫面後，能同時查看對話、程式碼差異和測試輸出。手機直向時可上下排列兩個窗格，橫向且寬度足夠時則可左右並排。
- **依相依關係調度多個 Agent。** 準備發布時，讓一個 Agent 統籌，將測試和版本說明分派到不同工作區。負責測試的 Agent 還能依平台繼續分工。在編排圖譜將兩項測試連到最終審查，等結果到齊再啟動審查。平行修改程式時可使用獨立的工作樹。
- **沿用原生工具。** Ramulus 透過原生 CLI 和通訊協定整合 Codex、Claude Code、Gemini CLI 等 21 款以上的 Agent，沿用既有帳號和核准流程。內建技能預設從各工作階段的私有目錄載入。
- **自行選擇擴充功能的適用範圍。** 在資源庫（Library）依 Agent 和工作區指派技能、MCP 伺服器與指示。原生同步預設開啟，會將受管理的項目寫入原生設定檔。你可以預覽指派結果、處理衝突、還原備份或關閉同步。
- **查看操作，隨時接手。** 內建的 Computer Use 讓 Agent 操作獲授權的視窗，Ramulus Browser 則用來檢查網頁。透過生成式介面（GenUI），你可以在對話中的沙箱互動卡片上查看測試報告、比較方案。

## 選擇你的起點

| 目標 | 從這裡開始 |
| --- | --- |
| 下載安裝程式、透過 npm 啟動或從原始碼執行 | [快速開始](getting-started/quickstart.md) |
| 了解 Host、Project、Workspace、Worktree 與 Agent | [核心概念與工作模型](getting-started/work-model.md) |
| 連接 Claude Code、Codex、OpenCode 或自訂 ACP | [21+ 內建外部 Agent](agents/overview.md) |
| 在多層級疊層 Git Worktree 中平行執行多個 Agent | [Workbench、多窗格分割與 Git Worktree](guides/workbench-and-worktrees.md) |
| 編排多 Agent DAG、分岔對話與上下文引用包 | [多 Agent 編排與對話分岔](guides/orchestration.md) |
| 配對手機或部署自架端到端加密 Relay | [多 Host、行動裝置配對與自架 Relay](guides/multi-host-and-relay.md) |
| 查閱 CLI 參數、結束代碼與 Pinned Agent Mode | [CLI 參考手冊與自動化契約](reference/cli.md) |
| 檢視權限紅線與加密安全保證 | [安全、權限與隱私架構](reference/security-and-privacy.md) |

## 開放原始碼與自行部署

Ramulus 整套系統的原始碼都公開在 [GitHub](https://github.com/ramulus-ai/ramulus)。Host、用戶端和中繼服務採用 Apache 2.0 授權，原生電腦操作驅動程式從 [Cua](https://github.com/trycua/cua) 分支而來，沿用 MIT 授權。你可以透過區域網路、Tailscale 或自架的端對端加密中繼服務連接多台電腦。
