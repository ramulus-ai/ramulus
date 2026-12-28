[English](../../en/engineering/plugin-distribution.md) · [插件架构](../architecture/plugins.md) · [发布](releases.md) · [验证](verification.md)

# 社区插件分发与审核

**提案，政策核对日期为 2026-12-26。** 目标是在各渠道允许的范围内，尽可能多地分发有用的 Ramulus 扩展。本文是工程和审核计划，尚未取得任何渠道对本方案的批准。每次提交前都要重新核对适用协议、最新政策、产品分类和地区。

## 本地使用与 GitHub 分发

默认使用本地草稿。用户无需 GitHub 账号即可创建、试用、保留、修改、导出和恢复工具。传输内容限于复核过的源码修订。接收方 Host 检查文件，构建私人副本，单独请求权限。

| 来源 | 使用流程 | 刷新时的变化 |
| --- | --- | --- |
| 本地文件或目录 | 一个 TS 或 TSX 文件，或根下只有一个 `plugin.ts` 或 `plugin.tsx` 入口的目录。 | 以预期基准替换整份修订。冲突时保留已存版本。 |
| 推荐插件 | 浏览独立仓库 `ramulus-ai/community-plugins` 的快照，复制成草稿试用。 | Host 分开刷新元数据和下载选中的包。安装与升级均需另行确认。 |
| 独立作者 | 粘贴带完整 40 位提交的公开 GitHub 文件或目录链接，先看目标再获取。 | Host 匿名读取指定树并校验文件对象，拒绝跳转、归属变化和不完整结果。此操作不会将插件加入推荐目录。 |
| 个人同步 | 主动打开同步，通过本机 `gh` 账号选择本人私库。需要时确认创建 `ramulus-plugins`，逐个选择参与同步的草稿。 | 推送、拉取或恢复历史前比较文件。分支变化或写入结果不明时先核对。离线也可以本地解绑。 |
| 组织目录 | 通过检查的源码 Host 启动时，在连接器选项后加 `--plugin-directory=/absolute/config.json`。配置 `sourceId`、`name` 和只读目录的绝对路径 `root`。 | Host 在导入前复查所选文件。目录变化需再次确认。此路径不使用个人 GitHub 凭据。 |

各来源使用[同一套限制](../../../packages/core/src/plugins/source-files.ts)。辅助模块、样例、随包依赖和锁均计入 32 个文件、单文件 256 KiB、UTF-8 源码合计 2 MiB 的额度。传输包最多 5 MiB。排除密钥、链接、生成产物与安装脚本。目录条目不会授予[系统权限](../architecture/plugins.md#受信宿主工具)。

## 社区投稿与更新

产品仓库维护 SDK、编译器、校验和导入逻辑。独立社区仓库维护样例、`catalog.json`、贡献说明和发布工作流。当前内置来源为离线快照。公开刷新需要核实仓库和所有者 ID，并在产品里固定审核过的对应摘要。

1. 作者派生社区仓库，将单文件或目录加入 `plugins/`，提供许可和署名，提交合并请求。说明合成样例、输入、副作用与失败行为，醒目标明所有系统访问。
2. 将仓库变量 `RAMULUS_VALIDATOR_COMMIT` 固定到经过审核的产品 40 位提交。变量缺失或填写分支名时工作流直接失败。校验任务在无凭据环境中检查路径、编译结果和快照可复现性，不安装投稿依赖、不执行作者代码。维护者检查源码、许可、副作用和工作流变化。
3. 受保护的 `main` 分支收到推送后构建经过校验的快照。只有发布任务可更新 `dist`。核对源码分支头和序号后，一次提交索引和包。回退时通过审核发布更高序号的新修订。
   最小的无凭据校验与受保护发布工作流见 [`community-plugins-workflow.yml`](../../assets/community-plugins-workflow.yml)。将它复制到独立社区仓库的 `.github/workflows/plugin-registry.yml`，并把 `RAMULUS_VALIDATOR_COMMIT` 固定到经过审核的 Ramulus 提交。
4. [Host 读取器](../../../apps/host/src/plugins/registry.ts)检查固定快照，允许联网时用 ETag 和六小时缓存刷新索引，按摘要获取选中的内容。拒绝序号倒退或同序号内容变化。网络不可用时仍能读取上次校验成功的快照。移除条目后停止新推荐。安全问题另行通知受影响者，私人安装可能处于离线状态。
5. 离线分发时，在产品仓库执行 `node apps/host/src/plugins/build-registry.ts <community-checkout> <new-directory>`。将所得摘要与产品固定值核对。使用 `pnpm plugins:snapshot <new-directory> --root=<registry-root>` 校验并安装快照。命令会从 `registry.json` 计算摘要，也可以用 `--pin=<sha256>` 强制匹配指定摘要。Host 只会打开经过合格源码入口固定的那个摘要，安装旁边的其他快照不会悄悄切换当前目录。重新构建本地快照不会自动开启联网刷新。

## 根据实际安装的构建选择体验

插件可提供多个具名动作。每个动作只有一个处理函数，并明确所需能力。构建规定渠道能力上限，Host 再按会话和动作收窄。

1. 通过受信任的构建配置识别**分发渠道**。稳定版、测试版和每夜版标识发布轨道，不能证明安装包来自哪个渠道。构建时排除不支持的加载器、桥接接口和更新路径。远端配置只能收窄已审核的功能范围，不能扩大。
2. 将入口需求与构建、地区、已批准的上架信息、Host 隔离和 API 支持、客户端组件和当前授权求交集。Host 独立验证身份、版本、摘要和撤销状态。深层链接、离线导入、Agent 和 CLI 请求、同步、刷新及回滚均执行相同检查。
3. 选择获准且能完成任务的入口。图表可以改用兼容的列表展示。签署发行版的请求不能降级成未经确认的命令。缺少必需能力时说明哪项操作不可用，保留用户草稿。来源未知的构建只提供内置体验，不执行第三方代码。
4. 安装前展示实际目标 Host 和工作区、联网要求、数据接收方、权限、受限功能和可用替代方式。在某台 Host 上安装，不会自动授予手机或另一台 Host 访问其数据的权利。

## 分发渠道矩阵

以下是建议的首发选择。[当前发布轨道](releases.md)和两个预留桌面商店的工程与审核要求各不相同。

| 渠道 | 初期体验 | 需要验证的边界 |
| --- | --- | --- |
| iOS 和 iPadOS App Store | 内置渲染、用户 Host 上范围明确的项目操作和样例预览。满足下述要求后只提供经过审核的入口。 | 主客户端不下载执行社区脚本，不提供特权原生桥。单独评估软件目录、私有可执行草稿和远程功能。 |
| TestFlight | 使用审核人员可访问的样例测试计划上架的范围 | 应用同样的审核规则。不能借测试分发开启隐藏运行时。 |
| Google Play | 跨端组件与 Host 动作。扩大目录前单独评估解释执行的视图。 | 排除自行更新、外部可执行代码下载、不可信原生 WebView 桥和自主设备控制。 |
| Android 直装 APK | 同样的跨端基础能力。通过平台与安全评估后考虑隔离 Web 视图。 | 证明与 Play 构建隔离。插件不能请求安装应用包或复用官方补丁加载器。 |
| Mac App Store，若计划上架 | 先提供内置工作流和限定范围的已授权数据显示 | 此构建排除社区软件商店、安装器和本地代码下载。向 Apple 确认实际 Host 依赖和远程功能。 |
| Microsoft Store，若计划上架 | 在已声明的产品用途内提供用户同意的扩展。先开放跨端入口。 | 披露必需的外部软件。排除不支持的驱动、服务、二次安装器和根本性的用途变化。 |
| macOS、Windows 和 Linux 直装 | 跨端入口、隔离的 Host 逻辑和可选的复杂视图。操作者可以单独接入受信任程序。 | 保留操作系统的打包、签名、同意和沙箱要求。禁止通过有特权的应用更新下发扩展。 |
| Web 和 PWA | 带能力检查的跨端视图。可选 Web 内容在无特权的独立来源隔离运行。 | 会话凭据不能进入社区内容。处理已缓存的应用外壳、离线客户端和旧版视图协议。 |
| 独立 Host 和 CLI | 有类型的动作和文本结果，显式选择 Host | 无需渲染器。执行相同的授权、隔离、回执和撤销规则。不能强制客户端显示受限入口。 |

### Apple 审核

- [审核指南 2.2、2.5.2 和 4.7](https://developer.apple.com/app-store/review/guidelines/)及[开发者许可协议 3.3.1 B–D](https://developer.apple.com/support/terms/apple-developer-program-license-agreement/)涉及测试分发、下载代码、插件和新增功能。远程 Host、JSON 格式或可编辑源码均不自动获得豁免。Workbench 自身应有独立使用价值。只有保持在既有结构化体验内的创作内容才考虑适用 1.2.1。
- 对适用 4.7 的软件，提供完整索引、元数据和每一项可用的通用链接。根据声明或验证过的年龄进行访问限制，标识超出应用分级的内容，提供举报、屏蔽和内容治理。开放私有可执行草稿前先确认其适用范围。禁止为了建立索引而公开私人草稿。
- 按 4.7.2，向插件暴露原生平台 API 或技术需要 Apple 事先许可。按 4.7.3，每次向单个插件共享数据或隐私权限时需按具体情形取得明确同意，不能用一次全账号授权替代。依据 5.1.2(i) 说明个人数据如何交给第三方，包括 AI 提供方，并取得明确许可。
- 若镜像特定软件或服务，应评估 [4.2.7 远程桌面条件](https://developer.apple.com/app-store/review/guidelines/#minimum-functionality)，涉及设备所有权、局域网、渲染、账号管理和商店式体验。插件发现与 Computer 镜像分开，结合实际 Workbench 流程向审核方确认。Mac App Store 还受 2.4.5 和许可协议 3.3.1 D 的额外限制。

### Google Play 与 Microsoft Store 审核

- [Google Play 设备与网络滥用政策](https://support.google.com/googleplay/android-developer/answer/16559646?hl=en)限制下载外部可执行代码，例如 DEX、JAR 和原生库。解释器例外仍需遵守政策。社区内容不得直接接触 [WebView 原生桥](https://developer.android.com/privacy-and-security/risks/insecure-webview-native-bridges)。不通过 [AccessibilityService](https://support.google.com/googleplay/android-developer/answer/10964491?hl=en) 向通用 Agent 提供 Android 自主控制。
- 创建或上传社区内容前先接受内容规则。在应用内支持举报用户、内容和生成结果，支持屏蔽并持续处理违规内容。对超出用户预期的敏感数据访问，显著披露并征得同意。核对[用户生成内容](https://support.google.com/googleplay/android-developer/answer/9876937?hl=en)、[AI 生成内容](https://support.google.com/googleplay/android-developer/answer/13985936?hl=en)和[用户数据](https://support.google.com/googleplay/android-developer/answer/10144311)政策。
- [Microsoft Store 政策 10.1.5、10.2.2 和 10.2.4](https://learn.microsoft.com/en-us/windows/apps/publish/store-policies)允许在用户同意后提供符合条件的扩展，限制通过动态代码改变产品用途，并要求在描述开头披露核心功能依赖的外部软件。如果主要用途发生变化，另行核对独立商店规则。
- 社区先免费分发。引入付费功能前按地区核对 Apple 3.1 和 [Google Play 支付政策](https://support.google.com/googleplay/android-developer/answer/9858738?hl=en)。

## 受限构建

在实际功能范围通过审核前，商店体验默认限于内置功能。受限产物排除私人源码启动器、Bun 安装器、第三方创作与同步入口。不得根据查询参数或已配对的 Host 推断信任。扩大渠道范围前检查实际二进制、网页资源、权限、更新路径和网络活动。

## 必要改造与发布证据

1. **渠道约束。** 将已有[桌面构建检查](../../../apps/desktop/src/main/index.ts)和 [Android 构建区分](../../../apps/mobile/android/app/build.gradle)扩展到插件准入。[移动更新器](../../../apps/mobile/src/mobile-updates.ts)可能同时生成 Play 和直装 APK 目标。实测商店链接缺失、打开失败或用户重试时，Play 产物均不能落入 APK 下载。除界面可见性外，也要核对[原生注册](../../../apps/mobile/android/app/src/main/java/dev/ramulus/mobile/MainActivity.java)。市场密钥与分发流程和[应用更新](releases.md)分离。
2. **链接。** 检查受限构建无法从深链导入源码。若日后在某渠道提供逐项链接，发布前检查域名关联、冷暖启动和网页回退。
3. **审核材料。** 提供测试入口、可访问的样例 Host 或等效演示模式、数据和执行路径图、各项已启用功能的具体说明、依赖清单、年龄分级、隐私披露、内容治理联系方式和恢复步骤。演示拒绝授权和 Host 缺失的情形。向审核人员开放所有预期功能。
4. **验证允许与拒绝两条路径。** 在每个声称支持的实际渠道构建上，验证创建、预览、安装、使用、升级、撤回和移除。从目录、直接链接、文件导入和已连接的旧 Host 尝试受限入口，确认不支持的操作没有执行代码或产生副作用。结合[产品验收分级](verification.md)，记录验证过的版本和未覆盖场景。
5. **按证据开放。** 分渠道验证。保持未通过验证的执行器关闭，保留内置流程和恢复功能。

## 待定问题

- 哪些功能会被审核方归类为插件、创作者内容或远程桌面？每个提交审核的构建能开放哪些功能？
- 首次公开上架前，谁负责审核队列、响应目标、年龄判断、申诉和紧急撤销？
- 各渠道允许哪些授权长期保存？签名状态离线有效期多长？哪些操作每次都需要重新确认？
