# Ramulus

[English](README.md) · [官网](https://ramulus.dev/zh-CN/) · [文档](https://ramulus.dev/zh-CN/docs/) · [在线演示](https://ramulus.app/?demo=1) · [下载](https://ramulus.dev/zh-CN/download/) · [开始使用](#开始使用)

**一个工作台，调度多个编程 Agent。换个屏幕，接着做。**

Ramulus 是完全开源、本地优先的编程工作台。把 Codex、Claude Code、Gemini CLI 等 Agent 放在同一棵项目树里，分屏跟进并行任务。

用手机发起任务，在浏览器里审阅改动，回到桌面就能接着刚才的对话。项目文件留在你连接的电脑上，终端和 Agent 也一直在那里运行。

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/assets/brand/ramulus-connected-obsidian.webp" />
    <img src="design/assets/brand/ramulus-connected-alabaster.webp" alt="同一工作区里，笔记本电脑显示新建 Agent 页面，平板和手机显示代码改动和测试结果。" width="100%" />
  </picture>
</p>

桌面端、iOS、Android 和 Web 端互通，核心能力对等。无论用电脑、平板还是手机，你都可以启动 Agent、跨工作区分派任务、浏览文件、运行命令、审阅代码和处理审批。[了解多端连接](docs/zh-CN/architecture/clients.md)

## 一棵树看清项目，分屏跟进任务

左侧边栏按项目列出工作区和 Git 工作树。展开其中一个 Agent，它分派的子任务、打开的浏览器会话和运行测试的终端都挂在同一条分支下。

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/assets/brand/ramulus-panes-obsidian.webp" />
    <img src="design/assets/brand/ramulus-panes-alabaster.webp" alt="左侧项目树展开限流功能的工作树、Agent、浏览器和终端。右侧分屏显示对话、代码差异和测试输出。" width="100%" />
  </picture>
</p>

桌面、平板和 Web 端都能横向或纵向分屏。把对话放在左边，右边上方看代码差异，下方盯测试输出。也可以把浏览器预览和另一个 Agent 并排打开。手机上从任务列表进入，竖屏上下分，横屏宽度足够时左右分。[了解分屏和工作树](docs/site/zh-CN/guides/workbench-and-worktrees.md)

## 开始使用

[下载桌面版](https://ramulus.dev/zh-CN/download/)即可使用自带的 Host 和 CLI。也可以在存放项目的电脑上运行下面的命令。需要 Node.js 24.x（最低 24.22.2）和 `tar`。

```sh
npx --yes --ignore-scripts ramulus-ai
```

Host 在前台运行时，请保留终端窗口。在「设置 → 通用」里选择「安装 Ramulus」即可安装本地 PWA。要从另一台设备接入，打开 [ramulus.app](https://ramulus.app)，选择「配对电脑」，按 Host 发出的邀请完成配对。

[从网页版连接电脑](scripts/npm/README.zh-CN.md#从-ramulusapp-连接本机) · [安装 PWA 与后台运行](scripts/npm/README.zh-CN.md#把工作台安装为-pwa) · [无头 Linux](https://ramulus.dev/zh-CN/download/#portable-linux) · [从源码启动](#本地开发)

## 核心特点

### 一次发版，多个 Agent 跨工作区协作

让 Codex 统筹发版，Claude Code 跑测试，Gemini CLI 同时撰写发布说明。任务还可以递归拆分，Claude Code 把桌面端和移动端测试再分给两个 Agent，让它们在各自的工作区里并行验证。

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/assets/brand/ramulus-branches-obsidian.webp" />
    <img src="design/assets/brand/ramulus-branches-alabaster.webp" alt="五个工作区协作发版。Codex 统筹，Gemini CLI 写发布说明，Claude Code 把桌面端测试交给 Copilot CLI，把移动端测试交给 OpenCode。" width="100%" />
  </picture>
</p>

在**编排图谱**里，把两项测试连到最终审查节点。Ramulus 会按依赖关系调度，先并行跑测试，等两端都返回结果再启动审查。点开任一节点就能跟进对话。多个 Agent 同时改代码时，可以用独立的 Git 工作树隔离改动。[多 Agent 编排](docs/site/zh-CN/guides/orchestration.md)

### 沿用熟悉的 Agent，自己决定共享哪些扩展

Ramulus 通过原生 CLI 和协议接入 21+ 款编程 Agent，也支持自定义 ACP Agent。已有的登录、订阅和审批流程都可以沿用。你随时可以回到终端，照常使用这些工具。

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/assets/brand/ramulus-agents-obsidian.webp" />
    <img src="design/assets/brand/ramulus-agents-alabaster.webp" alt="六款 Agent 接入 Ramulus。测试工作区把发布清单、问题跟踪工具和项目指令分别分配给不同的 Agent。" width="100%" />
  </picture>
</p>

Ramulus 的内置工具和技能默认从会话私有目录加载，不改写你的仓库或 Agent 全局配置。对于自己添加的技能、MCP 服务器和指令，你可以在**资源库**（Library）里选择全局共享，或只分配给指定工作区和 Agent。**原生同步默认开启**，会根据分配结果写入相应的原生配置文件。你可以预览每个 Agent 会收到什么、检查冲突、恢复备份，也可以关闭同步。[原生接入](docs/zh-CN/architecture/agent-integration.md) · [资源库与同步](docs/site/zh-CN/guides/library-and-skills.md)

### 看 Agent 操作应用，在对话里检验结果

借助内置的 **Computer Use**，Agent 可以操作已获授权的桌面窗口，你可以实时查看，随时接手。检查网页时，Agent 也可以直接使用内置的 **Ramulus Browser**。

<p>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/assets/brand/ramulus-computer-genui-obsidian.webp" />
    <img src="design/assets/brand/ramulus-computer-genui-alabaster.webp" alt="电脑操作演示旁的 GenUI 卡片展示了示例测试结果，可以选择负载、比较延迟。" width="100%" />
  </picture>
</p>

借助**生成式界面**（GenUI），Agent 可以把测试报告做成对话里的沙箱交互卡片。像图中这样，切换模拟负载、比较延迟，再打开对应的代码差异，整个过程都能在同一段对话里完成。[浏览器与电脑操作](docs/site/zh-CN/guides/browser-and-computer.md) · [工作台](packages/workbench-ui/README.zh-CN.md)

### 从客户端到中继，整套系统都能自己部署

Host、客户端和中继服务按 [Apache 2.0](LICENSE) 开源，原生电脑操作驱动采用 [MIT 许可证](native/computer/LICENSE.md)。通过局域网、Tailscale 或自建的端到端加密中继，可以同时连接多台电脑。[自部署指南](docs/site/zh-CN/guides/multi-host-and-relay.md) · [Ramulus Cloud](https://ramulus.dev/zh-CN/cloud/)

## 状态

Ramulus 正在持续开发中。各客户端和 Agent 的支持范围见[第一阶段说明](docs/zh-CN/product/phase-1.md)。仓库仍保留 `packages/engine` 内置执行器，当前产品没有接入该执行器。

桌面端关闭窗口后，Host 仍可继续运行。定时计划和运行记录保存在执行任务的 Host 上。[Host 连接](docs/zh-CN/architecture/clients.md#desktop-与-cli-的-host-连接) · [任务调度](apps/host/README.zh-CN.md#任务调度)

Ramulus 是由多位维护者和社区共同长期维护的开源项目。欢迎[参与贡献](CONTRIBUTING.md)。我们优先保持已发布接口、配置和数据的兼容性，破坏性变更需要说明影响、迁移方法和恢复步骤。自 `v17` 起，Host 对本机 `host.db` 逐版本向前迁移，并保留与 WAL 一致的滚动备份。

## 本地开发

使用 Node 24.22.2 和 pnpm 10.28.1。

```sh
git clone https://github.com/ramulus-ai/ramulus.git
cd ramulus
pnpm install --frozen-lockfile
pnpm dev
```

| 命令 | 用途 |
| --- | --- |
| `pnpm dev` | 打开桌面端并连接本机 Host。没有运行中的 Host 时，桌面端会自动启动它（开发态支持进程内 HTTP/命令热替换）。 |
| `pnpm dev:all` | 同时启动两级热重载 Host 与桌面端（加 `--web` 启动 Web/H5，加 `--takeover` 接管空闲的托管 Host）。 |
| `pnpm host` | 在前台启动 Host。 |
| `pnpm dev:host` | 以两级热重载启动 Host（L1 路由/命令进程内热替换 + L2 优雅重启与执行器预热缓存）。 |
| `pnpm dev:web` | 启动支持热更新的 Web/H5 开发服务器。另开终端启动 Host。 |
| `pnpm start:web` | 构建 Web/H5 并启动提供页面的 Host。随后运行 `pnpm ramulus host pair`，在浏览器打开一次性配对链接。 |
| `pnpm build` | 使用本地构建缓存构建 Desktop 和 Web/H5。 |
| `pnpm ramulus status` | 查看正在运行的 Host。 |

默认数据目录与监听选项见 [Host README](apps/host/README.zh-CN.md)。

### 从开发到发版

1. 用 `pnpm verify:local` 快速检查，查看 `pnpm verify:remote plan`，按[验证指南](docs/zh-CN/engineering/verification.md#日常流程)审查 CI 证据并补验。
2. 推送任务分支，向 `main`（热修向 `release/*`）提交 PR 以启动 [CI](https://github.com/ramulus-ai/ramulus/actions/workflows/ci.yml)。合并前同步最新目标分支、解决审查对话并等待 `CI gate` 通过。详见 [CI 覆盖范围与合并规则](docs/zh-CN/engineering/verification.md#ci-覆盖范围)。
3. 准备发版时，按[公开发布检查](docs/zh-CN/engineering/publication.md)和[发版指南](docs/zh-CN/engineering/releases.md)操作。维护者用 `pnpm release plan beta` 或 `pnpm release plan stable` 预览版本。Actions 将统一版本列车（`vX.Y.Z`：桌面端、5 平台 Host、便携 Linux 与 5 个 npm 包）构建并附带 SLSA 来源证明上传至 GitHub Draft Release；人工审核后点击 **Publish release** 自动锁定不可变发布、经 OIDC 发布 npm 并同步 `releases.ramulus.dev/channels.json` 与官网。

## 仓库结构

| 路径 | 内容 |
| --- | --- |
| [apps/](apps) | 可运行的入口：`host`、`cli`、`desktop`、`mobile`、`web`、`relay` |
| [packages/](packages) | 可复用的工作区包 |
| [builtins/](builtins) | 内置自包含 Skill、Profile、Suite、主题文档与原生桥接辅助工具 |
| [native/](native) | MIT 全平台原生驱动（基于 [`trycua/cua`](https://github.com/trycua/cua) 独立 Fork 演化的 Rust `computer` 驱动与平台辅助模块） |
| [docs/](docs) | 面向官网用户的多语言文档（`site/`）与面向开发者/Agent 的工程架构文档（`en/`、`zh-CN/`） |
| [design/](design) | 产品视觉、品牌与 Agent 素材 |
| [scripts/](scripts) | 仓库的构建、检查、打包、测试和验证脚本 |
| [lint/](lint) | 自定义 Biome GritQL 架构 lint 规则 |
| [fixtures/](fixtures) | 共享的测试夹具 |

各个包的说明见[源码组织](docs/zh-CN/architecture/source-organization.md)。

## 社区与安全

- [提问与讨论](https://github.com/ramulus-ai/ramulus/discussions) · [报告缺陷](https://github.com/ramulus-ai/ramulus/issues/new/choose)
- [官方网站（`ramulus.dev`）](https://ramulus.dev/zh-CN/) · [在线用户文档](https://ramulus.dev/zh-CN/docs/) · [即开即用 Web / PWA（`ramulus.app`）](https://ramulus.app) · [Ramulus Cloud](https://ramulus.dev/zh-CN/cloud/)
- [开发者与架构文档](docs/zh-CN/index.md) · [架构](ARCHITECTURE.zh-CN.md) · [设计](DESIGN.zh-CN.md) · [贡献指南](CONTRIBUTING.md) · [行为准则](CODE_OF_CONDUCT.md)
- [安全策略](SECURITY.md) — 请通过私密通道上报安全漏洞，勿在公开 Issue 中披露
- [品牌政策](TRADEMARKS.md) · [独立发行](docs/zh-CN/engineering/publication.md#独立发行) — 欢迎商用和自托管。独立发行时请使用自己的品牌。

## 许可证

[Apache-2.0](LICENSE) · [`native/computer/`](native/computer) 原生驱动基于 [`trycua/cua`](https://github.com/trycua/cua)（`libs/cua-driver/rust`）独立 Fork 并保持 [MIT](THIRD_PARTY_NOTICES.md) 许可 · [第三方许可声明](THIRD_PARTY_NOTICES.md)
