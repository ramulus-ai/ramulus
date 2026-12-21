---
title: Ramulus 简介
description: "在电脑、平板、手机和浏览器上使用同一个开源编程工作台。用项目树整理任务，分屏查看进度，跨工作区编排多个 Agent。"
section: getting-started
order: 1
---

# Ramulus 简介

[English](../en/index.md)

**Ramulus 是本地优先的编程 Agent 工作台。** 用手机发起任务，在浏览器里审阅改动，回到桌面继续同一段对话。桌面端、iOS、Android 和 Web 端互通，运行命令、操作文件、调度 Agent 和处理审批的核心能力对等。

可以[用 npm 启动本地 PWA](getting-started/quickstart.md#npm)，也可以先打开 [ramulus.app](https://ramulus.app) 连接电脑，或下载桌面版。项目和 Agent 都在你连接的电脑上运行。

## 为什么选择 Ramulus

- **一棵树看清项目，分屏跟进任务。** 左侧项目树按项目整理工作区和 Git 工作树。展开 Agent，就能找到它的子任务、浏览器会话和终端。分屏后，对话、代码差异和测试输出可以同时查看。手机竖屏支持上下双窗格，横屏足够宽时可以左右并排。
- **按依赖关系调度多个 Agent。** 发版时，一个 Agent 统筹，测试和发布说明分别交给不同工作区的 Agent。测试任务还能按平台继续拆分。在编排图谱里把两项测试连到最终审查节点，等两端都有结果再开始审查。并行改代码时，可用独立工作树隔离改动。
- **沿用原生工具。** Ramulus 通过原生 CLI 和协议接入 Codex、Claude Code、Gemini CLI 等 21+ 款 Agent，沿用已有的账号和审批流程。内置技能默认从会话私有目录加载。
- **自己选择扩展范围。** 在资源库（Library）里按 Agent 和工作区分配技能、MCP 服务器及指令。原生同步默认开启，会将托管条目写入相应的原生配置文件。你可以预览分配结果、处理冲突、恢复备份或关闭同步。
- **看操作，验结果。** 内置电脑操作（Computer Use）让 Agent 在授权窗口内工作，你可以随时接手。Ramulus Browser 负责检查网页。借助生成式界面（GenUI），你可以直接在对话里的沙箱交互卡片中查看测试报告、比较方案。

## 快速导航

| 你的目标 | 推荐阅读 |
| --- | --- |
| 零安装先在浏览器体验完整工作台 | [即开即用 PWA（`ramulus.app`）](https://ramulus.app) |
| 下载安装包、通过 npm 启动或从源码运行 | [快速开始](getting-started/quickstart.md) |
| 理解 Host、Project、Workspace、Worktree 与 Agent | [核心概念与工作模型](getting-started/work-model.md) |
| 接入 Codex、Claude Code、Antigravity、Pi、omp 或自定义 ACP | [21+ 内置外部 Agent](agents/overview.md) |
| 在多级 Git Worktree 中并行驱动多个 Agent | [Workbench 与 Git Worktree](guides/workbench-and-worktrees.md) |
| 了解递归式多 Agent 编排、DAG 可视性与上下文分叉 | [多 Agent 编排](guides/orchestration.md) |
| 用手机/平板连多台电脑与服务器（现已支持自部署 + 云端演进） | [多 Host 与自建 Relay](guides/multi-host-and-relay.md) |
| 探索主题配色、多端排版与个性化设计 | [外观与个性化定制](guides/appearance-and-personalization.md) |
| 查阅 33 组 CLI 命令、退出码与 Pinned Agent Mode | [CLI 参考手册](reference/cli.md) |
| 审查权限红线、隔离机制与零知识加密保障 | [安全、权限与隐私架构](reference/security-and-privacy.md) |

## 开源与自部署

Ramulus 整套系统都在 [GitHub](https://github.com/ramulus-ai/ramulus) 开源。Host、客户端和中继采用 Apache 2.0，原生电脑操作驱动基于 [Cua](https://github.com/trycua/cua) 独立开发，沿用 MIT 许可证。可以通过局域网、Tailscale 或自建端到端加密中继连接多台电脑。
