---
title: Workbench、多窗格分屏与 Git Worktree
description: 多源项目导入、自由分屏、多级叠层 Git Worktree、脏改动安全迁移与一键 Push/PR 交付全流程指南。
section: guides
order: 1
---

# Workbench、多窗格分屏与 Git Worktree

[English](../../en/guides/workbench-and-worktrees.md)

**Workbench（工作台）** 是你的日常工程画布。它将响应式多窗格标签壳层、丰富的内置文件预览器、终端以及一等公民级的多级 Git Worktree 管理融合在一起，让多个 Agent 在隔离分支上并行开发而互不干扰。

## 多源项目导入

按 **`⌘O`**（`Ctrl+O`）或点击 **添加工作区**，通过引导式卡片完成项目接入：

- **本地单选 / 多选目录** — 在本地 Host 或已配对的远程 Host 上一次注册一个或多个目录。
- **根目录扫描** — 指定父目录（如 `~/dev`），自动扫描其中的 Git 仓库并批量导入。
- **GitHub 克隆** — 直接克隆仓库到指定目录并立即创建工作区进入开发。
- **跨 Host `CompositeProject`** — 将分布在不同主机（例如本机 MacBook 与远程 Linux 开发机）的关联工作区归入同一个逻辑项目下统一管理。

## 多级叠层 Git Worktree

在同一个工作目录里同时跑两个 Agent，很容易出现 Git 索引锁冲突、文件互相覆盖与测试踩踏。Ramulus 把 Worktree 做成了日常默认动作：

1. **多级叠层创建**：可从主仓库或任意已有 Worktree 派生下级子 Worktree（图形界面或 `ramulus worktree create`）。
2. **Main → Worktree 迁移与脏改动携带**：在 `main` 上写了一半才发现应该单独开分支？一键把未提交改动无损迁移到新 Worktree，并可选运行受信任的引导初始化脚本。
3. **并排协同（Open-Beside）**：将 Agent 对话与对应 Worktree 的 Diff、终端或兄弟分支的 Agent 并排展示，边看改动边审批。
4. **零副作用冲突预检与交付中心**：不污染工作区即可预检合并冲突；在右侧 **Changes** 面板直接完成暂存、提交、分支同步/合并以及 Push & 创建 PR。

## 分屏、标签页与全格式文件预览

- **窗格分屏**：向右分屏（**`⌘D`**）、向下分屏（**`⇧⌘D`**）、拖拽重排标签、快速折叠左右侧栏（**`⌘B`** / **`⌘L`**），支持恢复已关闭标签。
- **全局命令面板（`⌘K`）与快速文件打开（`⌘P`）**：秒切项目、文件、功能区和设置，甚至可直接粘贴任意 `ramulus://` URI 或外部 Agent 原生会话 ID 瞬间跳转。
- **全格式原生预览**：支持 CodeMirror 源码检索与编辑、Markdown 与沙箱 HTML 阅读视图、CSV/TSV 表格、缩放图片、音视频播放、PDF、DOCX、XLSX 工作表、PPTX 幻灯片，以及完整的 `xterm.js` 终端。
- **全尺寸响应式**：同一套工作台平滑适配桌面端（`wide ≥ 1040px` 双侧栏停靠）、平板端（`medium-dock` / `medium-sheet` 玻璃抽屉）与手机端（`mobile < 720px` 主从导航 + 可拖拽底部检查器）。
