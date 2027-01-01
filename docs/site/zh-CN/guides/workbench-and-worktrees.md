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

### 大型仓库

打开工作区菜单，选择 **Git 与 Worktree → 新建 Worktree**。输入新分支名或选择已有分支，点**创建 Worktree**。默认检出整个仓库。

新分支默认从仓库的默认分支创建。比如默认分支为 `main` 时，优先使用 `origin/main`。创建时会更新选中的 `origin` 分支。远端不可用时，可重试或在**高级选项**中选择本地分支。如果预览后提交有变化，请重新核对目录。

只改一个包时，展开**高级选项**，打开**按需检出**，搜索包或输入目录。点目录数量查看一并检出的本地依赖。收起选项会保留选择。按需检出会跳过初始化和文件复制。

从新建 Agent 页面也可以选择**新建 Worktree**，分支名留空会自动命名。需要更改基线、携带本地改动或按需检出时，打开**高级选项**。点**保存**只更新草稿，发送第一条消息才会创建工作树。发送前刷新页面会保留分支和检出范围。如需携带本地改动，请重新选择**复制改动**或**移入改动**。

对于支持的 pnpm 包，有写权限的 Agent 可以在需要时自行准备依赖。想提前准备，可在创建完成后点**安装依赖**，或在草稿中开启**启动 Agent 前安装依赖**。发送前刷新页面后需重新开启。

Ramulus 会复用通过检查的依赖。在 pnpm 10 的隔离布局下，如果直接依赖的工作区包或第三方包已在磁盘上，就可以补齐缺失的链接。修复前会先核对所有待补链接，不会覆盖已有文件或链接。仅全新安装时才会运行 pnpm，从本地缓存离线安装并禁用脚本。准备过程无需再次确认。

若缓存缺包，可以核对命令后选择常规安装，这可能下载包或运行脚本。也可以在草稿中选择**跳过安装**。完成安装或跳过后，再发送草稿。

如果提示创建结果待核对，点**核对状态**。确认草稿目标已切换到原来创建的分支，再发送消息。核对本身不会启动 Agent。

### 命令行操作

将仓库根目录的工作区 ID 设为 `BASE_WS`。以下命令从默认分支创建工作树，只选择 Web 包、它的本地依赖和共享脚本目录。

```sh
ramulus worktree create feat/web --workspace "$BASE_WS" --from-default \
  --sparse-package @example/web --sparse-path scripts --no-bootstrap --json
```

可重复使用 `--sparse-package` 和 `--sparse-path` 添加包或目录。转移会话、委派和交接时搭配 `--new-worktree` 也能使用这两个参数。创建时，`--path` 表示目标工作目录。Git 还会检出仓库根目录和各级父目录下的直属文件。`--no-bootstrap` 跳过初始化和文件复制。

如需预览指定版本，可用 `ramulus worktree sparse plan "$BASE_WS" --from <ref> --package @example/web --path scripts --json`。核对 `data.paths` 后，将创建命令中的 `--from-default` 换成 `--from <full-commit>`，填入 `data.commit` 即可从该提交创建。只预览目录时，省略 `--package @example/web`。

将新工作区 ID `data.workspaceId` 设为 `TARGET_WS`。新检出的工作树和缺少链接的工作树都用同一条命令。如果 `@example/web` 引用 `@example/core`，请选择 `@example/web`。

```sh
ramulus worktree deps prepare "$TARGET_WS" --package @example/web --json
```

若 `data.status` 为 `review_required`，请查看 `data.reason` 并保留已有文件。`data.preparation` 为 `reused` 表示原样复用，为 `prepared` 表示离线安装或链接修复后通过了检查。只有修复成功时才会返回 `data.repairedLinks`，表示补齐的链接数。成功后，请在创建时返回的 `data.path` 目录中重新运行包测试或构建。每个工作树都应有独立的链接和构建产物。

### 核对 pnpm 工作区链接

用 `ramulus worktree deps check "$TARGET_WS" --package @example/web --json` 做只读检查。可在 `data.issues` 中查看有变动的文件或异常链接。仅凭本地链接无法判断所有依赖是否可用。

如需常规安装，操作员可核对 `data.install.command`，将检查结果中的 `data.commit` 填入 `ramulus worktree deps install "$TARGET_WS" --package @example/web --from <full-commit> --json`。此操作不改变初始化信任设置。将返回的 `data.terminalId` 传给 `ramulus terminal wait <terminalId> --exit --json`。确认退出码为零后，再复查链接并运行测试。

### 调整检出范围

打开已有工作树的菜单，选择 **Git 与 Worktree → 扩展检出范围**。选择包或输入目录，展开新增目录数即可查看本次需要添加的目录和本地依赖。点击 **添加目录** 后，可以在原分支继续工作，保留未提交改动和当前对话。提交或范围变化时，请重新核对已保留的选择。结果不确定时先点 **核对状态**。

扩展后，工作台会为支持的 pnpm 包检查本地链接。目录已检出时，点**检查依赖**即可单独核对。缺少链接时，点**安装依赖**尝试离线准备。若布局不明、链接指向其他位置或目标缺失，请先检查工作树再重试。

如果测试提示缺少文件，打开 **扩展检出范围 → 缺少文件？**，粘贴文件路径或一行 Vite、Node 报错。确认路径从仓库根目录开始，点击 **检查文件**。只有文件确实被 Git 排除在检出范围外时，才会建议补目录。核对后点击 **添加目录**，再重跑测试。此操作会检出整个目录，保留本地删除记录，不会安装依赖。

用 `ramulus worktree sparse add "$TARGET_WS" --package @example/test-utils --path fixtures` 扩大范围。重新检查依赖，按需准备新增的包。用 `ramulus worktree sparse set "$TARGET_WS" --path packages/web --path packages/core` 替换全部目录。如果缩小范围会隐藏本地改动、未跟踪文件或被忽略的文件，操作会被阻止。需要完整检出时执行 `ramulus worktree sparse set "$TARGET_WS" --full`。

请求超时后，用 `ramulus receipt get <command-id> --json` 找回原回执。依赖准备或安装超时时，先检查目标工作树和返回的终端，再决定是否重试。检出操作超时时，用 `ramulus worktree ops --pending --json` 查看进度。操作仍在进行时请等待。结果未知时，检查实际检出状态并运行 `ramulus worktree reconcile <operation-id> --json`。

## 分屏、标签页与全格式文件预览

- **窗格分屏**：向右分屏（**`⌘D`**）、向下分屏（**`⇧⌘D`**）、拖拽重排标签、快速折叠左右侧栏（**`⌘B`** / **`⌘L`**），支持恢复已关闭标签。
- **全局命令面板（`⌘K`）与快速文件打开（`⌘P`）**：秒切项目、文件、功能区和设置，甚至可直接粘贴任意 `ramulus://` URI 或外部 Agent 原生会话 ID 瞬间跳转。
- **全格式原生预览**：支持 CodeMirror 源码检索与编辑、Markdown 与沙箱 HTML 阅读视图、CSV/TSV 表格、缩放图片、音视频播放、PDF、DOCX、XLSX 工作表、PPTX 幻灯片，以及完整的 `xterm.js` 终端。
- **全尺寸响应式**：同一套工作台平滑适配桌面端（`wide ≥ 1040px` 双侧栏停靠）、平板端（`medium-dock` / `medium-sheet` 玻璃抽屉）与手机端（`mobile < 720px` 主从导航 + 可拖拽底部检查器）。
