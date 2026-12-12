---
title: Workbench、多窗格分割與 Git Worktree
description: 匯入多來源專案、自由分割窗格、建立多層級疊層 Git Worktree、安全搬移未提交變更，並在同一 Workbench 內完成 PR 交付。
section: guides
order: 1
---

# Workbench、多窗格分割與 Git Worktree

[English](../../en/guides/workbench-and-worktrees.md)

**Workbench（工作台）** 是你日常的工程開發畫布。它結合了響應式多窗格分頁介面、豐富的內建檔案預覽器、終端機與一等公民等級的多層級 Git Worktree 管理，讓多個 Agent 能在彼此隔離的分支上平行修改程式碼而互不干擾。

## 多來源專案匯入

按下 **`⌘O`**（`Ctrl+O`）或選擇 **新增工作區（Add Workspace）**，透過視覺化引導流程註冊儲存庫：

- **本機資料夾或批次多選** — 在本機 Host 或已配對的遠端 Host 上一次註冊一個或多個既有目錄。
- **根目錄掃描** — 指定父目錄（例如 `~/dev`），讓 Ramulus 自動探索其中的 Git 儲存庫並整齊地批次匯入。
- **GitHub 複製（Clone）** — 直接複製儲存庫至選定目錄，並立即開啟剛註冊的 Workspace。
- **跨 Host `CompositeProject`** — 將位於不同 Host 上的相關 Workspace（例如筆電本機檢出與 Linux GPU 伺服器）歸納在同一個邏輯 Project 下統一管理。

## 多層級疊層 Git Worktree

在同一個檢出目錄內同時執行兩個程式開發 Agent，容易引發索引鎖定、編輯衝突與測試互相破壞。Ramulus 讓 Git Worktree 變得輕而易舉：

1. **建立疊層 Worktree**：直接從任何 Git Workspace 或透過 `ramulus worktree create` 建立——甚至能從開發中的功能 Worktree 再派生巢狀子 Worktree。
2. **Main → Worktree 遷移並攜帶未提交變更**：在 `main` 上做原型做到一半，才發現值得獨立開一條分支？將未提交的修改乾淨地搬移至全新 Worktree，並可選擇執行受信任的初始化引導腳本（例如連結快取或執行安裝掛鉤）。
3. **並排協同（Open-Beside）**：將 Agent 的即時對話與其 Worktree Diff、終端機，或另一個 Agent 的兄弟 Worktree 並排檢視。
4. **零副作用衝突預檢與交付中心**：在不改動工作目錄的情況下預檢可合併性，並直接從右側 **Changes** 面板完成分支同步、合併以及推送與建立 Pull Request。

## 分割窗格、分頁與豐富檔案預覽

- **視窗群組與分割窗格**：向右分割窗格（**`⌘D`**）或向下分割（**`⇧⌘D`**）、在不同群組間拖曳分頁、切換左右側邊欄（**`⌘B`** / **`⌘L`**），並隨時重新開啟剛關閉的分頁。
- **全域命令面板（`⌘K`）與快速開啟（`⌘P`）**：快速跳轉專案、檔案、目的地分區與設定，或直接貼上任何 `ramulus://` URI 或原生工作階段 ID 立即開啟。
- **內建全格式預覽**：支援可搜尋的 CodeMirror 原始碼編輯器、Markdown 與沙盒 HTML 閱讀檢視、CSV/TSV 表格、可縮放圖片、音訊與視訊播放、PDF 頁面、DOCX、XLSX 工作表、PPTX 投影片，以及完整的 `xterm.js` 終端機。
- **全尺寸響應式體驗**：同一套 Workbench 無縫適應桌面版（`wide ≥ 1040px` 雙側邊欄停靠）、平板版（`medium-dock` / `medium-sheet`）與手機版（`mobile < 720px` 主從結構搭配浮動底部導覽列與可拖曳檢視器工作表）。
