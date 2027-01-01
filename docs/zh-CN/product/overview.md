# 产品概览

[English](../../en/product/overview.md) · [文档](../index.md)

## 目标

Ramulus 通过一套权威 Host 契约与一套响应式多端 Workbench UI，连接用户的全部设备（手机、平板、电脑、自有云主机、多 Host 拓扑及未来官方托管主机）与多种外部编程 Agent，提供统一的编排、管理与交互体验。

- **原生外部 Agent 接入。** 内置 21+ 外部 Agent 适配器（涵盖 Codex、Claude Code、Antigravity、Pi、Oh My Pi、OpenCode、Gemini CLI 等）与自定义 ACP 接入，直接走各自原生 CLI 协议，保留原生权限审批、提问、计划、会话与缓存。[原生能力](../architecture/native-capabilities.md)
- **递归式编排、自动化与过程可视性。** 基于 Project → Workspace / Worktree → Agent 支持递归子 Agent 委派、DAG 依赖、Coordination Graph 拓扑可视、跨执行器分叉、Host 后台 Plans / Webhook 自动化，以及内置 Browser 与 Computer 执行面。[工作模型](work-model.md) · [Skill + CLI 与编排内核](../architecture/skill-cli-system.md)
- **视频工作室。** 在本地工作区录制或导入演示。保留完整讲解的同时，用多次运镜突出操作，遮盖隐私字段，导出并核验 MP4 或 GIF。[录制与剪辑指南](../../site/zh-CN/guides/video-studio.md) · [候选扩展调研](../engineering/video-studio-research.md)
- **统一多端 UI/UX 与 Generative UI。** Desktop、Tablet、Mobile（iOS/Android）、Web/H5/PWA（含即开即用的云端托管 PWA `ramulus.app`）与 CLI 共享同一套 Host 与 Client SDK 契约，在移动端与网页端同样提供高度等同的审批、文件浏览、多格式渲染、Git Diff 审查、编排调度与沙箱内联 GenUI 交互卡片。[客户端](../architecture/clients.md)
- **直连优先的加密多 Host 互联。** 当下支持通过 LAN、Tailscale 与自托管 Noise E2EE Relay 打通多 Client × 多 Host；可选的托管云服务与规划中的云端调度作为单向延伸叠加，不限制本地与自部署使用。

## 多台机器上的 Magpie

从页面切换器打开 **Magpie**，手机上进入 **更多 → Magpie**。在顶栏选择机器后，就能直接操作该 Host 上安装的 Magpie 原生 Web 界面。本机管理员和已配对、具有完整 Host 范围及管理权限的客户端均可使用。界面沿用 Magpie 的语言，配色跟随工作台。打开**连接**可以查看网关和同步状态，关闭后继续使用原来的页面。

如果 Magpie 已在运行，Ramulus 会自动连接。也可以先打开此页，再在所选机器上自行启动 Magpie。选择**在此启动**，可在所选主机上启动 Magpie 和网关。本机支持启动桌面应用时，顶栏会显示**打开本机客户端**。自动连接后这个入口仍然可用，打开客户端会保留当前内嵌页面。临时管理页面仅监听回环地址。如果未找到 Magpie，可在那台机器上通过官方下载链接安装。Ramulus 会自动检查，也可以选择**重新检查**。

- 多台机器各自安装了 Magpie，要同步配置时，在各台机器的 Magpie 中打开**设置 → 同步与备份**，使用相同的存储和口令。[原生同步](https://usemagpie.ai/docs/zh/sync)
- 要共用一台机器的模型，在该机器开启共享，再在其他机器的 Magpie 中添加**远程 Magpie** 供应商。[网关共享](https://usemagpie.ai/docs/zh/remote)
- 要直接使用网关，选择**连接 → 连接远程网关**，输入地址和网关密钥，然后进入该 Host 的**账号与绑定**。各台 Host 独立保存凭据。网关密钥仅用于访问模型，管理那台机器上的 Magpie 还需要相应的 Ramulus Host 权限。Kilo、Factory Droid 和 MiniMax Code 的专用集成需要本机 Magpie 网关。

## 阶段

[第一阶段](phase-1.md)交付原生外部 Agent 接入、共享多端 Workbench（外壳、响应式布局、全目的地标签页与 GenUI 卡片）、带拓扑可视性的递归编排、自动化执行面及多 Host 端到端加密互联。
