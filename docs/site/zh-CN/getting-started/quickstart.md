---
title: 快速开始
description: 从源码启动 Ramulus、连接你的第一个外部编程 Agent、导入工作区并跑通首轮原生权限审批对话。
section: getting-started
order: 2
---

# 快速开始

[English](../../en/getting-started/quickstart.md)

在 [GitHub Releases](https://github.com/ramulus-ai/ramulus/releases) 查看桌面安装包和更新说明，按系统和处理器选择文件。如果还没有适合你的安装包，可以按下文从源码启动。

- macOS · Apple Silicon (arm64) / Intel (x64) · `.dmg`
- Windows · x64 · `.exe`
- Linux · x64 · `.AppImage`, `.deb`, `.rpm`

## 环境要求

| 依赖项 | 推荐版本 | 说明 |
| --- | --- | --- |
| **Node.js** | `24.22.2` | Host 运行时与构建工具链所需 |
| **pnpm** | `10.28.1` | Monorepo 包管理器（可用 `corepack enable` 启用） |
| **Git** | `2.40+` | 多级 Git Worktree 与 Diff 交付流所需 |
| **外部 Agent CLI** | 至少 1 个 | 例如 `claude`、`codex`、`opencode`、`gemini`、`pi` 或任意 ACP v1 CLI |
| **Rust 工具链** *（可选）* | Stable | 仅在需要从源码重编译 `ramulus-computer` 原生驱动时需要 |

## 1. 安装依赖并启动

```sh
git clone https://github.com/ramulus-ai/ramulus.git
cd ramulus

# 安装工作区依赖
pnpm install --frozen-lockfile

# 启动桌面端并自动拉起本地 Host（支持进程内 HTTP 热替换）
pnpm dev
```

按使用场景选择常用启动方式：

| 命令 | 启动效果 |
| --- | --- |
| `pnpm dev` | 打开 Electron 桌面端并连接受管本地 Host。 |
| `pnpm dev:all` | 同时启动双层热重载 Host 与桌面端（加 `--web` 同时拉起 Web/H5；加 `--takeover` 接管空闲受管 Host）。 |
| `pnpm host` | 在前台单独启动本地 Host（适合无头 Linux 服务器）。 |
| `pnpm start:web` | 构建 Web/H5 PWA 并由 Host 直接托管，随后执行 `pnpm ramulus host pair` 获取一次性浏览器配对链接。 |
| `pnpm ramulus status` | 检查本地 Host 运行状态并输出已授权的工作区。 |

## 2. 完成首次启动引导（Onboarding）

在 [ramulus.app](https://ramulus.app) 的连接页，填写运行 Ramulus 的电脑上的 Host 地址和「设置 › 设备配对」中生成的 8 位配对码。也可以粘贴邀请，或选择稍后配对。手机端会跳过导航栏布局设置。

在电脑上，首次启动时或之后按需检查以下设置。

- **外观与排版** — 选择亮色或深色模式、6 套 OKLCH 配色方案（`neutral`、`ramulus`、`paper`、`rose`、`iris`、`slate`）以及排版风格预设（均衡、现代工作室、社论阅读、工程高密、舒展大字）。
- **功能栏与布局** — 自定义是否显示 `54px` 左侧目的地导航栏，以及要固定哪些核心入口（`Workbench`、`Computer`、`History`、`Plans`、`Spec`、`Library`、`Pet`）。
- **自动发现本机 Agent** — Ramulus 自动探测你 `PATH` 和常规安装路径下已有的外部 Agent CLI，绝不修改它们原有的配置文件。
- **系统权限（macOS / Linux）** — 若计划使用 Ramulus Computer、语音输入或局域网发现，可按需授予录屏、辅助功能、本地网络与麦克风权限。

## 3. 连接你的第一个外部 Agent

如果你平时已经在终端里登录并使用 Claude Code、Codex、OpenCode、Gemini CLI 等工具，**无需重复配置**——Ramulus 会自动识别并复用它们的原生认证与配置。

你也可以在 **设置 › Agents** 或命令行中完成探测、安装与登录：

```sh
# 查看本机探测到的所有执行器、版本与登录就绪状态
pnpm ramulus agents

# 检查官方最新版本，并通过原生官方渠道安装执行器
pnpm ramulus agents check
pnpm ramulus agents install codex

# 发起统一登录流程或绑定 SecretVault 凭据
pnpm ramulus agents login claude
```

## 4. 打开项目并跑通第一轮对话

1. 按 **`⌘O`**（macOS）或 **`Ctrl+O`**（Windows/Linux）导入本地目录、扫描父目录中的多个 Git 仓库，或直接从 GitHub 克隆。
2. 按 **`⌘T`** 在该工作区新建一个 Agent 草稿——发送首条消息前不会在 Host 写入多余空会话。
3. 在输入框底部选择 **执行器（Executor）**、**模型**、**思考深度 / Fast 档位** 与 **权限模式**（`只读`、`每次询问`、`自动` 或 `完全权限`）。
4. 发送任务。外部 Agent 触发的工具权限审批、澄清提问与原生执行计划都会内联呈现在对话流中，你的确认决定会通过该 Agent 的原生协议实时回传。

## 下一步

- 在 [核心概念与工作模型](work-model.md) 中了解 Host、Project、Workspace、Worktree 与 Agent 的边界关系。
- 在 [18+ 内置外部 Agent](../agents/overview.md) 中查阅完整的原生能力支持矩阵。
- 在 [多 Host 与自建 Relay](../guides/multi-host-and-relay.md) 中配对你的手机或远程开发机。
