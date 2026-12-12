---
title: 外观、排版工作室、GenUI 与历史全文检索
description: 定制 6 套 OKLCH 配色、Custom Theme Studio 分享码、四角色排版工作室、沙箱 GenUI 卡片、FTS5 全文历史搜索与加密备份。
section: guides
order: 7
---

# 外观、排版工作室、GenUI 与历史全文检索

[English](../../en/guides/appearance-and-personalization.md)

Ramulus 面向每天长达数小时的高强度工程阅读与决策场景，在色彩、排版、交互表达与历史资产检索上都做了深度打磨。

## 6 套内置配色与 Custom Theme Studio

在 **设置 › 外观**（或右上角/侧栏账号弹出菜单）中自由切换：

- **6 套 OKLCH 校准配色**（均含亮/暗双模）：`neutral`（默认 Alabaster 暖白与曜石黑灰）、`ramulus`（青瓷象牙与深松绿）、`paper`（典藏羊皮纸与浓烘咖啡）、`rose`（山茶象牙与丝绒梅黑）、`iris`（雾薰衣草与暮色靛蓝）以及 `slate`（北欧冷钢与午夜板岩）。
- **同心径向切换动画**：切换配色或明暗模式时，新主题从点击处经 `680ms` 径向平滑展开（在 `prefers-reduced-motion` 下瞬时切换）。
- **四层通透毛玻璃**：分别调节窗口边框与阅读舞台的通透度（`0–100%`），在保持文字高可读对比度的同时，在 `0%` 或系统开启“降低透明度”时干净退化为纯色零模糊。
- **Custom Theme Studio**：通过 3 颗 OKLCH 种子（底色、强调色、对比度）生成多达 24 套个人主题，支持 7 项细粒度色槽微调、实时 WCAG AA/AAA 对比度审查与一键修复，并通过紧凑的 `ramulus-theme:v1:...` 分享码跨设备分享。

## 四角色排版工作室（Typography Studio）

在 **设置 › 排版** 中为四种场景分别定制字体栈，默认内置跨平台中文 CJK 与可选 Nerd Font 符号回退：

- **界面框架**（`--font-sans`）、**长文阅读**（`--font-prose`）、**代码与 Diff**（`--font-mono`）与 **终端**（`--font-terminal`）。
- 可在零开销原生系统字体、4 套离线可变字体（`Inter`、`Newsreader`、`JetBrains Mono`、`Fira Code`）以及本机已安装字体间自由搭配，内置 5 套整体排版预设、4 档阅读宽度（`680px`–`100%`）与代码连字开关。

## 交互式 GenUI 卡片

Agent 可输出受限 `genui` 代码块，在对话流中直接呈现图表、对比截图画廊、流程图与结构化选项卡片。在桌面端打包版本中，所有不可信脚本均严格运行于独立的 `ramulus-sandbox://frame/<token>` 自定义协议与不可绕过的顶层 CSP（`connect-src 'none'; object-src 'none'; frame-src 'none'`）之内。

## 全栈历史检索（FTS5 + 多 Host 联邦）

**History** 功能区基于 SQLite 提升索引与外置内容 **FTS5** 混合检索引擎，统一检索 Ramulus 对话与流式扫描的原生 Agent 会话：

```sh
# 按关键词、工作区、分支、执行器或涉及文件精准检索
pnpm ramulus history search "relay provisioning" --executor codex --file remote-access.ts

# 查看或导出自动脱敏的 Markdown / JSON 历史记录
pnpm ramulus history show <session-key-or-agent-id>
pnpm ramulus history export <session-key-or-agent-id> --format markdown --out summary.md
```

## AES-256-GCM 加密备份（`.ramulus-backup`）

在 **设置 › 系统与数据** 中配置定时或手动 **AES-256-GCM** 加密快照备份，支持导出到本地目录或任意 **WebDAV** 服务器，换机时一键还原。
