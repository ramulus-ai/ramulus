[English](../../en/engineering/plugin-distribution.md) · [插件架构](../architecture/plugins.md) · [发布](releases.md) · [验证](verification.md)

# 社区插件分发与审核

**提案，政策核对日期为 2026-12-26。** 目标是在各渠道允许的范围内，尽可能多地分发有用的 Ramulus 扩展。本文是工程和审核计划，尚未取得任何渠道对本方案的批准。每次提交前都要重新核对适用协议、最新政策、产品分类和地区。

## Nightly 实验功能

以下直接分发的 Nightly 构建提供实验性 TypeScript 插件。正式版、Beta 和商店客户端隐藏入口，正式版和 Beta Host 关闭插件接口、命令、事件和 Agent 指南。Nightly Host 保留内置改动排行。Android Nightly 直装包还可展示 Host 本机操作者明确共享的只读面板。下表列出构建目标，各目标的原生验收和发行证据分开记录。

| Host 平台 | 桌面 Nightly | 独立 Nightly Host |
| --- | --- | --- |
| macOS，Apple 芯片或 Intel | 支持 | 支持 |
| Windows x64 | 支持 | 支持 |
| Linux x64，glibc | 支持 | 支持，含便携包 |
| Linux ARM64，glibc | 无桌面发行包 | 支持，含便携包 |

**桌面端。** 打开「插件」，用模板或 Agent 创建草稿，预览样例，核对权限后安装。Host 由 Electron 管理。随包 Host 和桌面端管理的兼容 Host 补丁均使用应用内的插件程序。需要只读组织目录时，按下表填写 Nightly 配置目录（默认 `~/.ramulus-nightly`）内的 `plugin-directory.json` 并重启。

**独立 Host。** 进入解压后的 Host 目录运行 `node start.mjs`。在另一终端运行 `node start.mjs pair`，通过配对后的同源浏览器打开「插件」。Linux 便携包将命令中的 `node start.mjs` 换成 `./ramulus-host-nightly`。前台和受管启动均在首次检查通过后开启创作。诊断与连接器选项见[启动器说明](../../../scripts/npm/host/README.zh-CN.md#nightly-实验功能)。

两种发行包均包含 TypeScript、QuickJS/Wasm 和 `host/plugin-runtime/` 下的插件专用 Node 24.22.2 与 Bun 1.4.2（Windows 下为 `node.exe` 和 `bun.exe`）。启动时无需下载插件运行时，也不会改用系统或缓存里的 Bun。社区列表使用随包固定索引，获取选中的社区源码仍需联网。

两种发行包默认请求 `github`、`providers` 和 `bun`。账号、个人 GitHub 同步和外部操作仍需单独配置或批准。`host.full` 工具拥有运行 Host 的系统账号权限。只有本机操作者能在执行工作区确认信任某个版本，并逐项授权给每个 Agent。同一信任组内的工具共用一个 Bun 进程。

**Android Nightly 直装包。** 配对设备并授予工作区读取权限。在 Host 上展开已安装插件的详情，选择「共享给设备」，核对设备和工作区后确认。手机在该工作区打开「更多 → 插件」。每次打开共享面板，Host 执行一次获准的 `open` 动作，手机接收只读结果。只有内置排行保留交互控件。手机无法安装插件、编辑源码或使用 Bun。

关闭设备开关即可撤回共享。安装代次变化、进出安全模式或重新配对后都需重新确认。支持插件的旧 Host 和只支持排行的客户端仍可使用内置排行。未提供插件能力的 Host 没有可用的插件动作。权限检查见[配对设备上的只读面板](../architecture/plugins.md#配对设备上的只读面板)。

### 运行时检查与恢复

构建时校验原生架构、程序摘要、版本和许可证。首次需要脚本时验证启动程序、检查隔离限制，再编译并运行固定样例。普通插件代码在 QuickJS/Wasm 中执行，受信编译器与执行环境的启动程序使用受限的 Node 进程。

- **macOS** 校验上游签名并使用 `sandbox-exec`。独立探针确认系统拒绝读取许可范围外的文件元数据、创建进程和监听回环端口。
- **Windows 和 Linux** 核对 Node 固定摘要，清空工作进程环境，限制可加载模块并启用 Node 权限。探针检查文件系统和进程限制，验证网络模块无法导入。仅靠 Node 权限无法隔离套接字，不受信任的插件代码由 QuickJS/Wasm 隔离。

独立包可用 `node start.mjs doctor --plugin-scripts` 查看检查结果，用 `node start.mjs plugin-bun` 查看随包 Bun。脚本检查失败时保留草稿和内置功能。仅 Bun 检查失败时仍可运行普通脚本。若运行时文件缺失或损坏，请保留原配置目录，重新安装对应的 Nightly 包并重启 Host。Nightly 拒绝导入或下载 Bun 的命令。独立 Host 可用 `node start.mjs serve --no-plugin-scripts` 临时只启用内置功能，在同一配置目录正常重启后即可恢复。

## 本地使用与 GitHub 分发

默认使用本地草稿。用户无需 GitHub 账号即可创建、试用、保留、修改、导出和恢复工具。传输内容限于复核过的源码修订。接收方 Host 检查文件，构建私人副本，单独请求权限。

| 来源 | 使用流程 | 刷新时的变化 |
| --- | --- | --- |
| 本地文件或目录 | 选择单个 TS 或 TSX 文件、Ramulus 源码 ZIP 或 JSON 包，或根目录下只有一个 `plugin.ts` 或 `plugin.tsx` 入口的目录。 | 以预期基准替换整份修订。冲突时保留已存版本。 |
| 推荐插件 | 浏览独立仓库 `ramulus-ai/community-plugins` 的快照，复制成草稿试用。 | Host 分开刷新元数据和下载选中的包。安装与升级均需另行确认。 |
| 独立作者 | 粘贴带完整 40 位提交的公开 GitHub 文件或目录链接，先看目标再获取。 | Host 匿名读取指定树并校验文件对象，拒绝跳转、归属变化和不完整结果。此操作不会将插件加入推荐目录。 |
| 个人同步 | 主动打开同步，通过本机 `gh` 账号选择本人私库。需要时确认创建 `ramulus-plugins`，逐个选择参与同步的草稿。 | 推送、拉取或恢复历史前比较文件。分支变化或写入结果不明时先核对。离线也可以本地解绑。 |
| 组织目录 | 配置 `sourceId`、`name` 和只读目录的绝对路径 `root`。源码或独立 Host 启动时，在连接器选项后加 `--plugin-directory=/absolute/config.json`。独立包以 `node start.mjs serve --plugin-scripts` 开头。 | Host 在导入前复查所选文件。目录变化需再次确认。此路径不使用个人 GitHub 凭据。 |

各来源使用[同一套限制](../../../packages/core/src/plugins/source-files.ts)。辅助模块、样例、随包依赖和锁均计入 32 个文件、单文件 256 KiB、UTF-8 源码合计 2 MiB 的额度。传输包最多 5 MiB。排除密钥、链接、生成产物与安装脚本。目录条目不会授予[系统权限](../architecture/plugins.md#受信宿主工具)。

### 导出与分享源码

在「插件 → 发现」中可直接将源码 ZIP 或 JSON 包导入为草稿。在已有草稿中点「对比源码包」也能选择这两种文件。ZIP 仅接受 Ramulus 原样导出的未压缩源码包。文件名可提示标题。要完整保留草稿标题，请使用 JSON。如需编辑文件，可将 ZIP 解压到自己的仓库，修改后选择 TS 或 TSX 文件或源码目录重新导入。社区投稿 ZIP 带有目录信息，无法导入为草稿。

桌面端可在「另存为」中选择位置，取消或失败后可重试。[CLI](../../../apps/cli/README.zh-CN.md#插件) 也支持 `plugin draft import --file example.zip --digest <sourceDigest> --confirm`。请填入导出时返回的完整源码摘要。

导出可离线完成，不会发布。逐个文件排查私密内容，确认有权再分发源码和依赖。独立分享时，将获准公开的源码提交到自己的公开仓库，再分享固定到该提交的文件或目录链接。申请[社区评审](#社区投稿与更新)时，使用 `--community` 准备投稿包，再向社区仓库提交拉取请求。

### 绑定私有仓库

在本机 Host 打开「我的草稿 → 同步到 GitHub」。缺少 GitHub CLI 时，可从提示旁的按钮进入原生命令行工具设置。需要登录时，将 `gh auth login --hostname github.com --web` 复制到该 Host 的终端执行，在浏览器完成登录后重试。网络异常时，草稿仍可在本地使用。

列表优先展示 `ramulus-plugins`。可筛选已加载的仓库，或继续加载更多。绑定本身不会上传文件。每次最多选择八个草稿，上传前核对文件差异及可见范围。点击已同步草稿的短提交号，可在 GitHub 查看对应版本。

已有私库的默认分支还没有提交时，先在 GitHub 添加 README，再重新选择该仓库。绑定时不会替你初始化已有仓库。

误删了插件时，打开**从 GitHub 恢复**，用**更早的提交**翻到删除之前，按时间和短提交号选择版本。核对该版本中的插件和源码后，另存为新草稿。翻页时历史列表保持不变。要查看刚推送的提交，请选择**回到最新版本**。如果远端重写了历史，导致原版本无法核实，重新打开最新版本再选择。本地草稿和已安装版本保持原样。

两份草稿的入口同名时，预览会给第二份分配独立的仓库路径。确认前请核对路径。同步后，每份草稿都沿用各自的目标，单文件草稿在这台 Host 上保留原文件名。远端有冲突时仍须核对。

从私库恢复的草稿默认只在本地使用。恢复当前分支最新版后可以直接编辑，稍后再勾选同步。Host 以恢复时的版本为基准对比两端，核对后才能上传。恢复历史副本不会建立共同版本。停止同步或解绑会移除同步基准，保留两端文件。

## 本地独立 Host

在 macOS ARM64 上使用带签名的独立 Node 24.22.2 构建可直接运行的私有 Host 目录。使用仓库规定的工具链、已构建的工作区依赖和独立 Host 固定版本的 uv、ripgrep 与 jq。打包器从构建机或 `RAMULUS_STAGE_RUNTIMES_DIR` 读取这些工具。使用新的输出目录，确保 Web 与 Host 版本一致。

```sh
VITE_RAMULUS_PRIVATE_PLUGINS=1 VITE_RAMULUS_RELEASE_VERSION=0.0.1 VITE_RAMULUS_WEB_MODE=local pnpm --filter @ramulus/web build
pnpm plugins:snapshot --community
pnpm plugins:host --out /absolute/path/to/private-host
```

在干净的工作树中跳过快照命令即可只带索引。已有固定快照时会校验并随包放入，校验失败则停止构建。移动时保留整个目录，Host 配置另存。诊断、启动和可选的 Bun 离线安装见[启动说明](../../../scripts/npm/host/README.zh-CN.md#apple-芯片上的本地插件构建)。编译器、类型声明与 QuickJS/Wasm 来自锁定的本地依赖。包里不含 Bun 二进制、账号、已安装插件或授权。

私有构建使用运行 Host 的 Node。除终端外，还要核对服务进程实际使用的 Node。可运行 `node start.mjs doctor --plugin-scripts` 诊断。私有构建的 Bun、模型调用和 GitHub 写入动作需显式开启相应连接器。两份清单均含私有标记，发行打包会拒绝这些文件，包括预构建的私有运行时。这个目录未经分发签名和商店审核。

## 本地 Mac 应用

在符合上述条件的 Apple 芯片 Mac 上，从没有设置发行版本或渠道标记的开发工作树运行 `pnpm --filter @ramulus/desktop package:local --private-plugins`。准备好上文列出的独立构建依赖、含许可证的官方 Node 发行版和位于 `~/.bun/bin/bun` 的固定签名版本 Bun 1.4.2。若要离线浏览社区目录，请先准备社区快照。默认产物是 `apps/desktop/dist/mac-arm64/Ramulus Plugins.app`，仅供本机试用。

直接打开应用即可启动回环端口为 15323 的 Host。数据默认保存在 `~/.ramulus-plugins`，登录项、协议注册和更新仍由日常安装的应用负责。隔离测试时可将 `RAMULUS_PLUGINS_HOME` 设为其他安装目录之外的新目录绝对路径。Host、桌面和工作区子目录都应留在该目录内。试用版将归属标记为 `plugin-preview`。若旧试用包曾将目录标为 `official`，请保留原目录并另选新目录，切勿改写标记绕过检查。请完整退出试用应用以结束托管的 Host，单独关闭窗口时应用可能仍在托盘运行。

在目标 Host 打开「插件 → 发现」，试用单文件、文件夹或浏览社区推荐。添加私有目录时，在试用配置目录中放入含有上文组织来源字段的 `plugin-directory.json` 并重启。缺少配置或配置有误时，本地草稿仍然可用。每个受信版本仍须在本机单独决定。应用使用随附的已签名 Node 和 Bun。验证时检查缺失 Bun 会停用系统工具、隔离检查失败仍保留内置功能，以及普通打包校验器会拒绝试用版资源。

### 本机验证桌面客户端

在符合运行条件的检出目录使用 `pnpm accept:env up --name plugin-desktop --mode desktop --plugin-scripts bun --json`。如需操作员管理的目录，再加 `--plugin-directory /absolute/path/to/directory.json`。隔离的 Electron 客户端连接独立的 Node Host。在「插件 → 发现 → 私有目录」选择来源并核对草稿。只启用待验证动作。系统工具还需在本机为每个执行工作区单独确认。配对浏览器的独立草稿位于「插件 → 我的草稿」。支持导入源码时，从「插件 → 发现」导入。它看不到操作员的目录，也不能授予系统信任。结束后撤回测试授权并执行 `pnpm accept:env down --name plugin-desktop --keep-artifacts`。正式发行产物另行验证。

## 社区投稿与更新

产品仓库维护 SDK、编译器、校验和导入逻辑。独立社区仓库维护样例、`catalog.json`、贡献说明和发布工作流。Host 内置经过审核的公开索引，固定仓库和所有者 ID 以及索引摘要。缺少这些 ID 的本地快照只能离线使用。

1. 作者派生社区仓库，将单文件或目录加入 `plugins/`，提供许可和署名，提交合并请求。说明合成样例、输入、副作用与失败行为，醒目标明所有系统访问。

   在“我的草稿”里打开就绪的本地草稿，选择“源码与变更 → 文件操作 → 准备社区投稿”。首次投稿时填写小写标识、介绍、署名和许可证，检查保存的版本、路径和权限。导出内容仅包含插件源码和目录元数据。工作台和 [CLI](../../../apps/cli/README.zh-CN.md#插件) 均在本地处理，不上传代码、不改动 Fork，也不会创建拉取请求。

   没有本地 Fork 时也能点“从 GitHub 读取目录”。只有主动选择后，Host 才请求公开索引和对应源码提交中的 `catalog.json`，不发送账号凭据和草稿内容。核对提交短号，展开文件列表，检查随包依赖和 `host.full` 等权限，再保存 Git 补丁。新增插件的补丁会添加源码和一条目录记录。标识重名时可改名或明确转为更新。选中已发布插件后只读取该插件的已核验源码，保留原署名和许可，不安装。CLI 对应参数为 `--published --file sample.patch`。

   在[社区仓库](https://github.com/ramulus-ai/community-plugins/blob/main/CONTRIBUTING.md)的干净 Fork 里先执行 `git apply --check ../sample.patch`，再执行 `git apply ../sample.patch`。用 `git status --short` 核对变更，并检查新文件内容。若 Fork 已有其他改动，请按当前版本重新生成。拉取请求中附上结果可复现的样例，逐项说明申请权限的原因。发布和授信分开决定。

   离线准备新投稿时，可选择 Fork 中最新的 `catalog.json`，生成补丁或包含完整目录的 ZIP。确认文件仍是当前版本后，将该 ZIP 解压到同一工作副本。检查差异只新增一条记录以及 `plugins/<id>.ts[x]` 或 `plugins/<id>/`。若 Fork 已更新，须重新选择目录文件，防止丢失其他作者的改动。未选本机目录或从 GitHub 读取目录时，ZIP 随源码只附新增条目。将 `catalog.entry.json` 中的条目并入原目录，提交时排除该片段。检查每项依赖的第三方声明和再分发权。

   离线更新时选择“更新已有插件”。从同一个干净的 Fork 选取 `catalog.json` 和 `plugins/` 下该插件的原文件或整个目录。检查原标识、署名、许可、动作权限和变更列表。将单文件拆成目录时，补丁会删除旧文件并新增完整目录。对照 [CLI 示例](../../../apps/cli/README.zh-CN.md#插件)检查和应用补丁，把新增文件也纳入复核，再向社区仓库提交一份拉取请求。若原版或本地目录有变，请重新选择并生成。单独修改目录元数据须由维护者复核。
2. 将仓库变量 `RAMULUS_VALIDATOR_COMMIT` 固定到经过审核的产品 40 位提交。变量缺失或填写分支名时工作流直接失败。校验任务对仓库内容只有读取权限，两次检出均禁用凭据持久化。它检查路径并编译插件源码，构建可复现的快照，不安装投稿依赖、不执行作者代码。维护者检查源码、许可、副作用和工作流变化。

   接收新 SDK 能力前，先用候选校验器分别构建现有目录和使用新能力的最小样例。对照同一修订已发布的索引和源码包，核对未改动目录的产物。在 PR 中记录已审核的校验器提交，检查工作流实际检出的版本。若新能力未通过，保留已有快照，待评审后再更新固定版本。校验器不得跟随投稿分支。
3. 社区仓库的[索引工作流](../../assets/community-plugins-workflow.yml)位于 `.github/workflows/plugin-registry.yml`。推送到 `main` 的变更涉及工作流指定的路径时会触发校验。校验通过后，发布任务基于触发工作流的提交构建快照，递增索引序号，将索引和源码包一次提交到 `dist`。如需回退，审核后发布序号更高的新修订。

   请单独核实分支保护状态。2026-12-30，GitHub 公开接口显示 `main` 和 `dist` 均未启用分支保护。若要强制执行审核，请先保护 `main`，要求插件变更通过校验，并将 `dist` 的更新权限限定给发布者。
4. [Host 读取器](../../../apps/host/src/plugins/registry.ts)检查固定快照，允许联网时用 ETag 和六小时缓存刷新索引，按摘要获取选中的内容。拒绝序号倒退或同序号内容变化。网络不可用时仍能读取上次校验成功的快照。移除条目后停止新推荐。安全问题另行通知受影响者，私人安装可能处于离线状态。
5. 在符合条件的源码 Host 打包或启动前执行 `pnpm plugins:snapshot --community`。[产品固定值](../../../apps/host/src/plugins/registry-release.ts)指定分发提交、来源提交、仓库和所有者 ID、序号及索引摘要。安装器只下载固定提交中的对象，验证包和每个文件，再把完整快照原子安装到 `dist/plugin-registry/<digest>`。离线构建可改用 `pnpm plugins:snapshot <directory> --pin=<sha256> [--root=<registry-root>]` 导入已审核的目录。Host 只打开固定摘要对应的版本。产品仓库不维护社区源码副本。
6. 打开目录和搜索只读本地索引。点击“检查 GitHub 更新”立即请求手动刷新，限流时遵守重试时间。自动检查使用六小时缓存。只有索引时，源码 Host 展示元数据，选择条目后再下载对应的包。安装完整快照后才显示“仅看随附版本”。已获知下架的条目在重启后仍隐藏。配置私有目录时，只有用户选择社区推荐才会读取公共目录。导入固定作者链接时保留独立来源，即使源码与推荐项相同。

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
| Android 直装 APK | Nightly 提供内置排行和明确共享的只读面板。正式版和 Beta 隐藏「插件」。 | 客户端不包含插件代码、源码或安装器。直装更新器不授予插件权限。 |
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

所有移动构建均使用受限协议。[共用构建检查](../../../apps/mobile/scripts/plugin-distribution.ts)仅允许选择、调用、输入、释放视图和取消这五种命令。只有 Nightly 直装 APK 可额外复用 `plugin.invoke` 打开共享面板。[Client SDK](../../../packages/client/src/store-plugin-views.ts) 核验目标和序列化后的载荷，只允许当前排行的开关发送输入。Play、App Store 和 TestFlight 构建排除共享面板请求并隐藏「插件」。

整包和前端补丁要编入共享面板请求，必须设置 `RAMULUS_DIRECT_APK=1`，将 `RAMULUS_DISTRIBUTION` 和 `VITE_RAMULUS_DISTRIBUTION` 均设为 `nightly`，并为 `RAMULUS_RELEASE_VERSION` 和 `VITE_RAMULUS_RELEASE_VERSION` 指定相同的 `X.Y.Z-nightly.N` 版本号。这些字段决定客户端的构建内容。Host 独立核验设备授权。

Vite 检查编译后的资源。[产物验证](../../../apps/mobile/scripts/verify-package.mjs)将包内前端代码与指定构建逐字节比对，并扫描 Android 清单和 DEX 文件。Nightly 直装 APK 传入 `--nightly-version X.Y.Z-nightly.N`，Play APK 传入 `--store-apk`。Apple 构建检查主应用、分享扩展的可执行文件和各自同目录下的动态库，包括 Xcode 调试库。这些检查能识别已知标记。商店与直装 APK 仍须在设备上分别验证更新路径。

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
