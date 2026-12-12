---
title: Ramulus Browser 與 Computer 桌面控制
description: 透過 Host 託管的瀏覽器快照自動化操作 Web 應用程式，並藉由 MIT 授權的 Rust Computer 驅動程式在虛擬 HiDPI 顯示器上操控原生 GUI 應用程式。
section: guides
order: 5
---

# Ramulus Browser 與 Computer 桌面控制

[English](../../en/guides/browser-and-computer.md)

程式開發 Agent 的驗證不該止步於終端機測試。Ramulus 將 **Ramulus Browser** 與 **Ramulus Computer** 直接整合進 Host，讓你與你的 Agent 都能檢視即時介面、重現視覺缺陷、跨視埠驗證版面，並在需要登入或作業系統原生對話框時流暢交接。

## Ramulus Browser

Host 託管的瀏覽器協調器會依據你的執行環境提供三種清晰的後端：

- **`desktop_webview`** — 桌面版內的沙盒化 Electron `<webview>` 訪客實例（獨立 `persist:ramulus-browser-*` 分區、移除訪客 preload、無 Node 存取權限），內建 DevTools、即時元素檢視、本機開發伺服器自動探索與 Cookie／書籤匯入。
- **`headless_cdp`** — 輕量快速的隔離式 Chromium CDP 工作階段，適用於無頭伺服器、自動化介面檢查、DOM／Console／網路遙測與截圖。
- **`virtual_display_cdp`** — 運行於虛擬顯示器內的完整視覺瀏覽器，可在不搶占前景桌面焦點的情況下進行真實畫面驗證。

Workbench 介面與 `ramulus browser` CLI 共享以下核心能力：

- **精簡的 `@eN` 互動快照**與批次動作執行（`click`、`type`、`select`、`wait`、`screenshot`、Console 與網路擷取）。
- **Co-Pilot 與行動版畫布接管**：即時觀看 Agent 操作網頁；當互動式登入、雙重驗證（2FA）或視覺確認需要人工介入時，可從桌面版或行動版平滑接手。

## Ramulus Computer（MIT 授權 Rust 原生驅動程式）

**Ramulus Computer**（`native/computer/`，基於 [`trycua/cua`](https://github.com/trycua/cua) 的 `libs/cua-driver/rust` 核心獨立 Fork 並維持 MIT 授權）為 Agent 與已配對的遠端裝置提供跨 macOS、Windows 與 Linux 原生應用程式的結構化安全控制：

- **HiDPI 虛擬顯示器優先**：在隔離的虛擬顯示器上啟動應用程式，讓 Agent 在背景作業，而你的實體螢幕、鍵盤與滑鼠完全不受干擾。
- **背景優先的輔助使用（AX）輸入**：在觸及前景輸入之前，優先檢視原生輔助使用樹並透過快照綁定的元素權杖、選單或精確視窗幾何座標執行操作。
- **三路徑即時媒體串流**：從桌面版、Web/H5 或手機以最高 120 FPS（H.264 / WebSocket / ABR HTTP）觀看並操控桌面或虛擬顯示器，手機端並配備專屬的**行動手勢游標**。
- **硬性安全護欄**：
  - 租約制人類／Agent 控制權管理（`ramulus computer control take` / `release`）搭配 `geometryEpoch` 幾何防護。
  - 密碼與敏感欄位自動封鎖，以及僅限人類切換的實體螢幕隱私遮罩幕。
  - 嚴格保留給人類操作者的即時**緊急停止（Emergency Stop）**與**人工交接恢復**。
  - MP4 工作階段錄影，支援可稽核的 GUI 自動化驗證。

### 上游開源致謝

`native/computer/` 下的跨平台 Rust 驅動程式源自開源專案 [`trycua/cua`](https://github.com/trycua/cua)（`libs/cua-driver/rust`，MIT License，Copyright (c) 2025 Cua AI, Inc.）的獨立 MIT Fork，並在其上整合 Ramulus 的三路徑串流、租約控制與 Workbench 介面。完整上游 MIT 版權聲明保留於 [`THIRD_PARTY_NOTICES.md`](https://github.com/ramulus-ai/ramulus/blob/main/THIRD_PARTY_NOTICES.md)。Ramulus 為獨立開源專案，與 Cua AI, Inc. 無從屬或背書關係。
