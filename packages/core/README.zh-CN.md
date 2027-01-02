# @ramulus/core

[English](README.md)

`MarketSkillPage` 包含技能结果及分类筛选前确定的下一页页码 `nextPage`，末页的页码为 `null`。可选的 `offline` 标记用来区分目录请求失败与成功到达末页。只有明确请求分页时才会返回这一结构。

`AgentContextView.skillActivity` 为可选字段。每条记录按技能、轮次和操作汇总，区分用户明确指定、成功读取指南和成功调用。没有记录不代表没有使用。

[配对面板契约](src/plugins/remote-views.ts)只允许共享插件提供一个只读的 `open` 动作，输入为空对象且不携带资源引用。只有本机操作员可查看 `PluginDetails.deviceAccess`，并对指定设备、工作区、代次、摘要和当前授权状态发送 `plugin.device.access`。Host 把控件转成静态标签，把页面转成静态数据。客户端校验完整结果后再显示。

[工作台扩展](src/plugins/extensions.ts)定义标签页、主题和模型提供商的静态字段。虚拟创作 SDK 和安装契约沿用同一组字段，受限构建拒绝这三种扩展。

创作 SDK 还为发现提供有界的 `meta.description`、动作说明和静态示例。根目录可选的 `SKILL.md` 是绑定源码摘要的不可信参考数据，不会进入 Guest 编译图。Host 只通过显式指南查询返回它。

[插件详情](src/plugins/protocol.ts)中的可选字段 `authoring.update` 标明可编辑原稿能从哪里检查更新。仅 `kind: "registry"` 携带 `entryId`，`directory` 和 `author` 只给出来源类型。对比前须核对当前草稿标识、修订号和 `sourceOrigin`。仅凭署名无法建立更新关联。受限构建拒绝该字段。

[团队预览版](../../docs/zh-CN/architecture/team-protocol.md) · 可选的 `requestHost` 操作预登记机器身份。`TeamRoute` 仅包含已确认的直连地址。单地址登记沿用原有签名格式。`src/teams.ts` 定义 `team.v1` 契约、签名载荷、策略时限和受限共享命令。快照可选字段声明文件索引和 Git 读取能力。执行端可声明执行器、默认模型和允许的模型与推理强度组合。仅新建和发送命令接受选择。子 Agent 条目只包含不透明标识、父级、标题和状态。可选能力 `fileWrite` 和 `attachments` 分别声明支持按版本保存文本，以及在新建和发送消息时携带附件标识。

可选的 `ExecutorInfo.accountLifecycle` 独立于 `accountRoutingVersion`，按操作声明能力。缺少标记时不提供对应操作。每次投递前都要比对所选主机、范围、身份和版本。子任务省略账号选择时可以继承父任务覆盖，显式 `null` 使用生效的默认规则。`inheritAuth` 保留启动选项，并向上查找认证规则。

发现结果通过可选字段 `DiscoveredAccountCandidate.previouslyRemoved` 声明主机是否记录移除操作。只有该值明确为 `false` 且来源符合条件时，才能使用 `ProfileImportRequest.automatic`。旧版主机缺少该字段时沿用手动导入。主机在写入前再次核对来源，自动模式拒绝覆盖、读取钥匙串或跳过验证。

在所选执行器上，`accountLifecycle.loginReceipt` 表示支持核对原生账号切换和退出的回执，`accountLifecycle.poolCreateReceipt` 表示支持按调用方指定的命令编号创建账号池并核对回执。两个标记均为可选，不能从 `targetedLogin` 或 `poolModelPreview` 推断回执支持情况。

设置发起登录时可用 `expectedLogin.sharedAccount` 传入已核对的共享身份，空值表示当时没有活动账号。可选的 `AuthSessionView.loginUpdate` 只含本次会话写入的修订，用于用户明确重试或改选登录方式。

`probesSharedLogin` 判断执行器默认绑定能否代表共享登录。账号池须恰好拥有一个已启用的 `native_default` 成员，且没有其他成员。

在同类额度观测内调用 `quotaWindowsForModel`。次数和余额保留原单位，不进入百分比排名。池计划中的 `selected` 表示按给定输入计算出的选择，点名预览使用 `predicted`。候选打平且缺少决定结果的活动租约计数时，计划省略预测。只有完整计数表中的缺项才能视为空闲。

声明 `accountLifecycle.poolModelPreview` 的主机在创建或更新账号池时接受可选的 `previewModel`。主机用它核对开启自动切换的条件，不将它写入账号池。派发时重新核对实际模型。包含 `auto/` 路径段的网关组要求完整编号，后缀匹配不能在网关组与直连模型之间替换。

账号复核返回 `409 command_conflict` 时，可在可选的错误明细中附带 `BindingReviewConflict`，列出受影响的字段及变更前后的类别。客户端须兼容没有明细的响应，重新提交之前先获取新预览。比较结果不授予编辑权限。

`accountLifecycle.bindingLaunch` 表示支持 `ExecutorBindingLaunchUpdate`。该请求严格校验执行器、范围和原始 `expectedRevision`（空范围传 `null`），只允许修改 `customBinary` 和 `envPatch` 中指定的环境变量。省略的值保持不变，`null` 清除指定值。认证仍由绑定和复核接口管理。

轮次可在打开会话前预留池成员。`submitted: false` 的预留不计入历史来源。旧版尝试按已提交处理。使用当前模型适用的未取整额度窗口做比较。补充余额、未知范围和预警均不能证明耗尽。按量备用需要与凭据版本一致的计费依据及单独授权。

主机预览时，`activeLeaseCounts` 包含待派发的预留。可选的 `pendingDispatchOrder` 从一开始记录每名成员最后一次预留的顺序。轮转时，预留排在已记录的使用之后。预览保留原使用时间。派发时，`reservedMemberId` 让已接纳的请求在负载或轮转顺序变化时保留原选择。主机仍须核对资格、订阅优先级及所选额度策略。

`paidFallbackExclusion` 为新分配和已有租约核对凭据修订、许可字段及工作区或项目范围。主机无法执行的费用上限需要重新复核。

`ComputerCapabilities.viewerAnnotations` 独立于原生 `liveAnnotations`，表示支持在客户端会话画面内标注。启动实时引导时可提示模型即将打开会话画面。只有通过已鉴权的流发送 `overlay.viewer` 并登记当前 `geometryEpoch`，才会收到 `overlay.annotations.upsert` 和 `overlay.annotations.clear`。旧客户端可省略提示和登记。

使用 HTTP 流时，`overlay.viewer` 的 `viewerId` 必须对应同一操作者、同一会话的特定 `stream-http` 响应。其他传输方式直接绑定当前连接。标注的 `ttlMs` 省略或为零时，五秒后自动过期。

[WebView](src/plugins/views.ts)可以展示表格（`web-data-view`）或带标题的分区（`web-sections`）。表格最多 100 行、16 列，可指定数值图表列，每行最多八个只读详情元素。排序后详情仍与原行对应。分区页包含 1 至 16 个面板，每个面板放 1 至 32 个只读元素。支持 `web-graphics` 时，分区可排列成自适应网格。每张 TSX 图都带文字说明，最多包含 128 条线、矩形或圆，逐个计入整帧预算。无法绘图的客户端可显示文字说明。降级视图也受每帧四页、512 个节点、12 层和 256 KiB 的限制。两种形式都能提议同包动作。缺少交互页面的客户端使用内置控件。

支持 `web-program` 时，用 `<WebView title={title} program="page.tsx" columns={columns} rows={rows} />` 保留表格作为降级视图。帧中随表格传递的只有固定文件名。在 `page.tsx` 中默认导出 [`definePage`](src/plugins/author-sdk.ts) 的调用结果。工厂函数在初始化时接收一次 `{ columns, rows, locale }`，并返回渲染函数。页面内的组件可以绘制有界图形，通过 `Button.onClick` 和 `Toggle.onChange` 更新本地状态。页面不接受自由文本输入。

[操作契约](src/plugins/protocol.ts)区分已登记程序、内网检查和公网 JSON 字段。`network.request` 仅允许使用独立的空输入 `toolRef`，地址由 Host 管理。派发前无法验证地址时返回 `endpoint_unavailable`。

[源码包](src/plugins/source-bundle.ts)包含单个具名 TS 或 TSX 文件，或以 `plugin.ts` 或 `plugin.tsx` 为根入口的目录。摘要覆盖规范化相对路径和原始 UTF-8 字节。[文件限制](src/plugins/source-files.ts)按完整修订计算，含锁文件和随包依赖。

[目录中的保留数据项](src/plugins/protocol.ts)可通过 `reinstall` 指向原草稿的最新修订。安装 ID 标识该草稿，可选的 Agent ID 指定对话。打开后需要重新复核，不会自动授予权限。

[社区投稿](src/plugins/registry.ts)核对本地草稿、预览、源码摘要和每个文件的哈希。ZIP 包含源码和一项目录信息。显式选择本机目录文件时，可将新条目追加到副本。标识重复或署名数据无效时停止保存。

`pluginContributionCreate` 为一条新记录和完整源码生成 Git 补丁，保留原目录的字节顺序标记和换行格式。使用已发布版本时，`pluginCatalogMatches` 对照同一版索引核对全部标识、介绍、署名和许可。两项操作均不运行插件。

[更新投稿](src/plugins/contribution-update.ts)从明确选中的旧文件或目录确定标识，读取原署名和许可，核验两份源码并列出新增、修改和删除的路径。生成的 Git 补丁只涉及该插件，保留目录文件和其他插件。署名仅供复核，发布权限仍由社区仓库管理。

[GitHub 推送契约](src/plugins/pulls.ts)将 `git.push` 限定为具名变更动作中由操作者单独决定的步骤。比较内容包括一个提交、父提交、完整提交说明、作者信息、补丁和对象摘要。仅本机 CLI 和直装桌面的策略允许这项能力。

[测量请求](src/plugins/protocol.ts)指定已安装的动作。[操作声明](src/plugins/manifest.ts)仅允许在工作区面板中读取一个数值，`width` 或 `height`。预览使用声明的样例。只有具备资格的本机操作者能选择真实目标。

安装项可携带 `bunRepair` 提示，包括发行方式和受影响的动作标识。Host 为当前本机操作者计算这项提示。它不授予权限，也不改变动作可用性。

[工作区操作](src/plugins/workspace.ts)描述插件运行提出的计划。复核请求指定运行和相对目录。命令只携带复核句柄、请求摘要和作用域。监听动作必须使用只读目录快照，可额外读取改动元数据。

`plugin.host.trust` 将复核过的 `actionId` 与安装、代次、摘要和同组决定绑定。`agents` 只替换此工具的调用名单。撤销 `trusted` 清除该版本在本工作区内的全部授权。服务动作的名单必须为空。

[服务描述](src/plugins/protocol.ts)可向本机操作者提供运行中的 Bun 进程号和最近一次派发或进度时间。二者仅供查看。停止服务须使用安装标识、代次和运行标识。

[系统权限](src/plugins/protocol.ts)仅在执行器明确报告本次授权对应的导入或注册失败时，向本机操作者返回 `loadFailed`。该版本的系统授权和 Agent 授权均已撤回。操作者重新决定后清除提示。

`PluginDiagnostic` 含 `code: "host_cooldown"` 时，必须携带 `retry: "none"` 和时间戳 `retryAt`。服务暂停期间，`PluginSystemAccess` 可通过 `serviceRetryAt` 返回同一时间。该时间仅表示最早可重新检查的时刻，到时不会自动重放请求。

原生工具契约区分已连接的 Android 设备、已保存的 AVD、iOS 模拟器和 Apple 真机。核实模拟器身份并能确定 API 级别时，通过可选字段 `androidApi` 返回该值。安装计划列出可用软件包。操作进行中的回执可以标明当前组件。设备操作和安装请求由严格的联合类型约束，并携带 Host 实例和命令标识。可选字段 `simulatorInput` 区分 AXe 可用、待安装和不兼容三种状态，缺失时模拟器仅可查看。模拟器点击和滑动携带截图的像素尺寸 `frame`，Android 保留原有请求格式。

可选字段 `NativeInventory.apple` 描述真机发现状态、已安装的模拟器运行时及其兼容机型。`apple` 真机提供设备系列、截图能力以及已知的连接方式和开发者模式状态。模拟器改名后仍可通过 `simulatorFamily` 识别设备系列。严格校验的 `simCreate` 操作接收名称及相互兼容的机型和运行时标识。

可选能力 `androidVideo` 支持通过在线设备 ID 和 AVD 名称发起 `video` 读取。第一版二进制格式采用 16 字节大端包头，依次为 32 位数据长度、一个标志字节（第 0 位表示独立帧，第 1–2 位表示逆时针旋转的直角个数）、三个零字节和 64 位微秒采集时间。每个数据包最多携带 8 MiB 的单个 H.264 Annex B 访问单元。空包仅用于保活。

`NativeVideoPackets.push(bytes)` 默认复制输入。使用 `push(bytes, "take")` 时，调用方交出缓冲区所有权。单个包通过校验且独占整个 `ArrayBuffer` 时，可直接交给下游。分片、粘包或局部视图仍按包分配独立缓冲区，便于下游逐个转移。

可选能力 `androidPreview` 在已有操作员路由上启用 `preview` 读取。每帧以大端无符号 32 位长度开头，后接一张 JPEG 或 PNG。零表示上一帧仍然有效，保留值 `0xffffffff` 表示需要重新鉴权读取。可选能力 `androidContact` 支持单指 `contact` 操作。同一传输上的按下、移动和抬起或取消由同一 UUID 关联。已选用 ADB Keyboard 的模拟器可以通过 `androidIme: "adbKeyboard"` 声明支持已确认的 UTF-8 输入。

设备清单的可选字段 `androidArtwork`、`androidFiles` 和 `avdManager` 分别提供应用图标与快照图片、单文件传输和虚拟设备管理。快照图片请求携带 AVD、快照名和保存时间。文件请求限定在 `/sdcard/Download` 下，只接受经校验的文件名。上传上限为 32 MiB，请求包含摘要和显式覆盖标记。已保存设备的可选字段 `avdProfileIssue` 可取 `external`、`locked` 或 `unavailable`，仅作提示，不包含文件系统路径，也不授予权限。虚拟设备操作使用清单中的镜像标识，删除时需核对完整名称。

可选字段 `NativeInventory.management` 表示支持模拟器生命周期操作、应用查询与管理、设备控制和 Android APK 安装。字段缺失时客户端隐藏相关操作。Host 校验应用标识，文本上限为 256 个 UTF-8 字节，APK 上限为 128 MiB。清空已关机模拟器的数据时必须同时提交设备 ID 和完整名称。

可选的 `androidKeyboard` 和 `apkLaunch` 字段分别表示支持扩展按键和安装后打开应用。`NativeApps.details` 可为 `apps` 中的应用提供名称和版本。带 `open: true` 的安装请求可通过回执的 `opened` 字段单独确认应用是否打开。

支持 Android 模拟器命名快照的 Host 通过 `androidSnapshots` 声明能力。`snapshots` 查询按保存时间从新到旧返回有效名称和可选的 Unix 毫秒时间戳。快照操作携带连接 ID、AVD 名称、快照名称和操作类型。名称以英文字母开头，只能包含英文字母、数字、点、下划线和连字符，最多 64 个字符。快速启动名称 `default_boot` 为保留名称。

`NativeCliId` 定义 Skill 元数据中可声明的工具标识，`NativeCliReport` 包含检测结果与声明工具的 Skill 名称。Skill 无法注册命令、参数、路径或网址。

扩展目录使用 `NativeToolId`。当报告包含 `batchInstall: true` 时，可提交 `id: "batch"` 的安装操作，`packages` 为非空且不重复的 `NativePackage` 标识列表。回执通过 `items` 跟踪各项状态，可有多项同时处于 `running` 状态。扩展诊断报告将 rg 和 jq 列为托管运行时。`source: "bundled"` 表示当前使用的是 Host 随包提供的可执行文件。排队安装运行时可指定 `ifNeeded`，跳过等待期间已就绪的系统副本。ACP 条目的 `installableChannels` 列出本机已满足依赖的渠道，`ifMissingAtVersion` 将安装限定为尚未安装且版本与确认时一致的条目。

[AI 账号中心](../../docs/zh-CN/product/ai-account-center.md)使用 `effectiveAccountBinding` 和 `planAccountPool` 预览及分配账号。两个函数仅读取调用方传入的数据，不写入状态。

`UsageExecutorQuota.gateway` 为可选字段，包含用于区分端点和凭据组合的不透明标识，以及网关的源地址。只有默认本地 Magpie 端点可携带 `local_magpie` 管理提示。未收到提示的客户端保留手动恢复。任何字段都不授予启动应用或固定上游账号的权限。

`Agent.accountTransfer.commandId` 标识确认待用交接的命令。主机会核对回执和操作者身份。旧记录缺少此可选字段时，需要重新确认。

`Turn.accountAttempts` 记录尝试过的路由和结果。可选字段 `Turn.poolRecovery` 记录当前池和成员的编号、配置版本，以及处理同一条用户输入时已经尝试过的成员编号。旧轮次可以不含这两个字段。

[受信设备管理](../../docs/zh-CN/architecture/remote-device-access.md) — 可选的 `DeviceGrant.management` 将受信权限与配对能力、维护权限分开。`ManagementRequest` 和 `ManagementReview` 分别描述设备操作和机主决定。

`agent.delegate` 和 `assignment.apply` 的可选字段 `wakeParent` 用于请求异步跟进。Host 为符合条件的请求记录 `Assignment.parentWake`，取值为 `armed` 或 `pending`。待发消息可通过 `delegationUpdates` 携带任务 ID、状态、报告 ID 或可选的 `questionId` 引用。阻塞性问题的待发答案可携带 `replyToQuestionId`。协调 Agent 可用 `agent.send` 的 `mode: "queue"` 和 `preferSteer: true` 请求优先通过原生引导向工作 Agent 发送指令。省略这些可选字段时保留原行为。旧版 Host 可忽略偏好并让消息排队。

[公开索引](src/plugins/registry.ts)、[私有目录](src/plugins/directory.ts)和[个人同步](src/plugins/sync.ts)共用完整可核验的源码修订。更新草稿前由 Host 核查调用者、访问策略和版本。恢复列表每页最多 30 条。游标中的分支头和页码用于定位列表，所选提交单独标识待恢复的源码。`pluginSyncFiles` 根据同一条 Git 树记录计算复核与提交路径。仅靠源码摘要无法区分 `plugins/plugin.ts` 和 `plugins/plugin/plugin.ts`。

`PluginRegistryPage.local` 是会话内可选的目录元数据。每个 `PluginRegistryCopy` 标识一份可编辑草稿、已保存修订、当前与导入时的源码摘要以及上游提交。只有署名不能建立更新关系。公开索引和受限客户端均不包含这些字段。

可选字段 [`PluginDetails.automation`](src/plugins/protocol.ts) 描述一个工作区的自动运行选项。`turnEnd` 和 `scheduleSuccess` 分别对应 `turn-end-v1` 和 `schedule-success-v1`。省略该字段时隐藏入口，`actionIds` 为空时只能管理已有规则。`pluginAutomationControls` 从动作的输入模式推导有效的表单默认值。输入最多含 32 个字段，值限布尔值、整数或 `all`、`staged`、`unstaged` 枚举值。Host 再次校验每个请求。

[回合结束契约](src/plugins/automation.ts)使用独立于定时计划的 `PluginTurnHookRequest`。执行器、触发条件和待批准版本由 Host 提供。指定资源库 Hook ID 后，复核结果必须包含条目修订和实际采用的 Hook 修订。请求不接受命令和自由文本。商店构建排除复核路由和授权命令。

本机操作者可通过 `schedule-success-v1` [复核定时订阅](src/plugins/automation.ts)。只有自动执行成功的计划才会触发订阅。每份确认绑定计划修订、安装代次、入口、动作、改动元数据范围、受限输入、截止时间和次数。`plugin.automation.approve` 接收复核返回的句柄和请求摘要。`plugin.automation.revoke` 指定确认后的授权 ID。两条命令均保留原 `ScheduleTarget` 和已安装动作的权限。

Host 声明 `tsx-children` 时，作者虚拟 SDK 的 `Panel`、`Stack` 和 `List` 接受 `Child`。子节点可以是组件、数组、`false`、`null` 或 `undefined`。渲染器收到的仍是整理并校验后的 v1 节点树。

支持 `view-uses` 的 Host 可通过 `Meta.viewUses` 指定默认视图 `open` 的权限。该列表必须是 `Meta.uses` 的子集，允许为空。`ViewCapability` 类型排除仅限具名动作的四种后续步骤。省略该字段时保留默认视图的原有契约。

[源码 ZIP](src/plugins/source-bundle.ts) 按相对路径顺序保留经核验的 UTF-8 文件，包括锁文件和随包依赖源码。`pluginSourceArchiveFiles` 省略草稿元数据、授权和安装状态。工作台和 CLI 将 ZIP 编解码器传给 [`readPluginSourceZip`](src/plugins/source-zip.ts)。该函数在复制前检查条目限额，校验整组路径，并在内存中重建未压缩的归档，核对 Ramulus 的确切格式。重新打包的文件和社区投稿包都会被拒绝。文件名可提示标题，JSON 则保留原始标题。

[草稿契约](src/plugins/protocol.ts)将构建绑定到修订和摘要。整包替换还须核对目标草稿、Host 身份和数据世代。替换本身不授予执行权限。 [源码对比](src/plugins/source-files.ts)根据原始导入、本地文件和候选文件找出替换会丢失的修改。登记操作的契约将 JSON 读取结果限制为布尔值、有限数字或预设标签。 [模型审查契约](src/plugins/model-review.ts)分别确认受信工具的输入和模型消息。`onRequest: true` 限输入输出均为字符串、不使用流或服务租约的宿主工具。`onResponse` 适用相同限制。独立的 `onEvent` 工具接收合并后的 SSE 进度元数据 `{receivedBytes, updates}` 并返回布尔值。独立的 `onUsage` 工具接收状态、可选的输入计数和必需的输出计数，返回布尔值。每个工具只处理一个阶段。

[作者 SDK](src/plugins/author-sdk.ts) 的 `optionalUses` 可声明一个在本地结果之后单独确认的步骤。对应权限也要列入 `meta.uses`。读取输入所需的权限保留在 `uses` 中。可选步骤不增加脚本可读取的数据。经认证的动作说明可以通过 `availableOptional` 返回声明中当前可用的子集。无法执行的 `PluginTask` 可通过 `issue` 标明编译、依赖、隔离或超时问题。只有实际运行的测试能报告退出码 1。

[第一版契约](src/plugins/manifest.ts)将每个动作绑定到唯一入口。Core 维护[内置改动排行](src/plugins/ranking.ts)，第三方清单无法注册该入口。[作者 SDK](src/plugins/author-sdk.ts)描述普通动作、TSX 视图和显式受信工具。宿主工具声明 `host.full` 和样例。文本流或条目流必须符合最终输出模式。

[视图模式](src/plugins/views.ts)用数据表示 `Annotation` 和 `ActionLink`。目标只能是当前插件内除 `open` 外的动作 ID。两者均不携带事件、调用参数或安装 ID。渲染器可降级为纯文本显示摘录和动作标签。

自动恢复后，`PluginInstallation.restoredGeneration` 可选字段指明所用内容来自哪一代。调用仍需匹配当前 `generation`。历史条目标有 `rollbackUnavailable` 时，当前契约不允许直接恢复。`PluginDetails.authoring` 指向可访问的私人草稿，对话草稿还包含所属 Agent。显示字段按需返回。每次读取和操作仍需授权。

`PluginActivity` 的可选字段 `conversationDraftCount` 表明操作者可以查看 Agent 的旧草稿。删除这类草稿时，`plugin.draft.delete` 需要显式指定 `agentId`。省略该字段时仍只处理操作者本人的草稿。两种请求均须匹配修订号。

`pluginRuntimePolicy` 列出启动环境对应的渠道、策略版本、已交付功能和允许的效果。实际执行时只考虑这些功能。清单可以声明尚未开放的入口。`storePluginRequest` 检查内置排行完整的解码请求。`storePluginSupport` 与 `storePluginChanges` 对能力协商和增量读取应用相同的限制。

`LibraryPluginEntry.recovery` 为可选字段。`restored` 表示使用经过验证的旧版纯文本 Skill 包生成了新代次。`needsRepair` 表示无法验证的包已暂停。`delivery` 仍描述文件投递状态。旧客户端可以忽略新增字段。`PluginImpact` 在变更已提交时可用 `delivery` 标记未完成的技能文件操作。即使插件包已移除，仍可能返回 `pending` 或 `needsAttention`。旧 Host 可能省略此字段。

原生 Skill 写入记录可包含 `appliedItems[].revision`。应与分配的修订或固定修订比较。旧 Host 可能省略此字段。带 `pluginSkill` 标记的 `NativeSyncProblem` 对应已安装的插件包。客户端可以重新同步，也可解除单个全局直接目标。写入记录只确认文件投递，不能证明当前 Agent 回合已加载新工具。

`appliedItems[].waitingForTurn` 为真时，`revision` 仍表示原生目标当前使用的文件版本。后续同步重新读取分配和固定修订后才替换文件。缺少这一标记时，客户端无法据此判断修订不匹配的原因。

共用同一工作区目录的 Skill 固定修订不一致时，Host 返回 `skillIssue: shared_revision` 及受影响的执行器。有 `sharedRevision` 时操作人可通过 `pin_shared_revision` 解决这一组分配的冲突。过时的决定不能改变其他目标。

没有工作区时，获准的操作者可通过 `PLUGIN_HOME`（`plugin-home`）访问所选 Host 的目录。此地址不授予文件系统或执行权限。真实的 `workspaceId` 限定运行时读取、外部操作和授权范围。同一 Host 的各工作区共用对应的安装和代次。

`PluginDraftIndex` 只包含当前作者的草稿。`PluginRevision` 可包含指定文件。`plugin.draft.delete` 核对当前修订，空草稿使用零，已安装代次不受影响。商店构建移除创作命令。

启用 `draft-agent-copy` 后，`agent.create.pluginDraft` 使用[引用](src/plugins/protocol.ts)指明 Host、数据世代、工作区、草稿、修订和源码摘要。发起人可通过 `PluginActivity.editOriginal` 比对原稿。`plugin.draft.applyCopy` 将该引用绑定到已复核的副本 ID、修订和摘要。两条命令都不携带源码或试用输入。

`PluginDetails.authoring` 标明当前可读的最新草稿。安装时的源文件仍可用时，还会给出该修订号和源码摘要。草稿中的 `PluginActivity.installedRevision` 对应已安装的源码修订。固定或解除固定版本时保留安装代次和已有授权。固定版本会让该插件在整个 Host 上待生效的更新审批失效。停用和恢复会改变安装代次。从安装版创建副本时，用 `plugin.draft.fork.installed` 传入当前代次、安装包摘要和源码摘要。受限移动构建拒绝 `agent.create.pluginDraft`。

`PluginInstallation.sourceCredit` 和草稿索引行可携带公开目录的署名或公开作者仓库，以及本地改编标记。这些字段只供展示。按 Host 和安装实例 ID 定位插件，变更时核对当前代次。`PluginDetails.actionAccess` 按已安装动作的顺序列出必需和可选权限。字段缺失表示无法取得详情。

`PluginDraft.provenance` 记录修订的出处。`sourceOrigin` 单独记录对比上游更新所需的基准修订。副本只保留出处。`PluginDetails.authoring.installed.provenance` 对应实际安装的修订。当源码不可用时，`retainedCredit` 仍可标明公开目录条目及安装内容是否经过改编。这些字段均不授予权限。

[PluginVersionChanges](src/plugins/changes.ts) 按标识对比动作，按名称对比依赖。分别核对必需权限、可选权限、操作、服务和钩子。依赖摘要覆盖锁定的元数据和校验过的文件。基线缺失或锁文件无法核对时，不能认定版本没有变化。`PluginDetails.history` 记录每一代实际选中的全部动作。

可选能力 `draft-watch` 向有编辑权的作者提供 `PluginEditingBase`。文件表包含包内路径和内容摘要。修订零表示新草稿。客户端可以通过现有的上传和检查点命令成批保存。本机文件系统路径和监听句柄只留在本地。

SDK 1.2 的 `pi-review` 给三类模型审查请求增加了显式的 `delegate: "pi"` 选项。仅 `agent.delegate` 动作接受该选项。预览包含运行时版本、内容摘要和完整系统角色。`model.request` 动作沿用原有负载，单独批准。

在 [v1 协议](src/plugins/protocol.ts)中，改动入口、首次安装代次、与复核摘要绑定的回退字段变化和最多十条近期结果都是可选字段。运行成功时外部结果仍可能未知。只有带 `viewLease` 的回执才支持 `plugin.view.release`。租约只用于本次会话。

[作者 SDK](src/plugins/author-sdk.ts)提供隔离动作、TSX 面板和受信系统工具的静态描述。`host.full` 工具须按版本明确授信，预览只使用声明的输出样例。

`draft-watch` 通过检查点可选的 `editingBase` 绑定 Host、数据世代和前一版的文件集合摘要。`staged-modules` 的[测试目标](src/plugins/staged-tests.ts)允许 JS 或 TS 主文件搭配 `.test` 或 `.spec` 文件及最多四个同目录辅助模块。路径由操作人在私人选区请求中指定。

可选的 `PluginRunTrace` 用工作区内的摘要把调用、源修订和已记录的步骤关联起来。内置项可以省略构建和审批。`firstResultMs` 是 Host 到首次记录结果的耗时。没有追踪字段的旧摘要仍有效。

渲染端可声明只支持部分 v1 视图节点。[视图转换](src/plugins/views.ts)可将仪表转换为带名称的文本。缺少必需控件会使视图不可用。`unavailableActions` 保留其他动作的原始顺序和 ID。被锁定的安装可携带 `dataLocked`。`PluginBuildHistory` 最多包含五次尝试，每次记录至多六个实际步骤。

`agent.delegate` 和 `assignment.apply` 的可选字段 `wakeParent` 用于请求异步跟进。Host 为符合条件的请求记录 `Assignment.parentWake`，取值为 `armed` 或 `pending`。字段缺失时保留原行为。待处理的跟进消息可通过 `delegationUpdates` 携带任务 ID、状态和报告 ID，供合并通知使用。

工作区文件流式写入磁盘时，下载上限为 4 GiB。通过桌面端 IPC 一次性传输整个文件时，缓冲上限为 100 MiB。各格式的预览上限保持不变。

HTML、Markdown（含 MDX）、SVG、JSON、CSV 和 TSV 预览响应可携带 `FileContent.previewTail`。仅在预览时将它拼接到同一响应的 `text` 末尾。截断的 `text` 仍为只读，缺少后半部分时须另取原文件才能解析或渲染。`MAX_TEXT_PREVIEW_BYTES` 将带版本的文本快照与工作台文档预览限制为 8 MiB。

`Routes.genuiAssetDownloadTicket` 通过 GenUI 卡片和资源键定位音视频原件，沿用工作区文件的下载上限和票据结构。

`RelayRuntimeStatus.regions` 是可选的注册诊断列表，按配置顺序列出本地序号、连接代次、状态、边缘测量、计量档和配额。被取代的备用注册可能处于暂停状态。旧 Host 可以省略该字段。不得用诊断列表选择凭据、推断权限或生成新地址。

`HostProofRelayCapabilities.unmeteredReprDigest` 用于声明已配对的非计量 Relay 会话的可选能力。符合条件的区间 GET 使用 `RELAY_RESUME_DIGEST_PREFERENCE` 请求完整内容的 SHA-256 `Repr-Digest`。大小限制按整个文件计算（1 至 5 MiB），需要已收到部分内容且剩余超过四分之一。

`HostProofRelayCapabilities.peerRelayUdpRtc` 在已验证的会话中声明原生 UDP 试点能力。`RPD1` 数据报的角色字段标识当前这一跳的端点。每个方向用独立的 256 包窗口去重。丢包时保留绑定，由内层传输协议负责恢复。Relay 和两端分别签署不同的挑战消息。关闭签名通过验证后，该绑定在到期前不能复用。

浏览器中继能力由 `peerRelayIce` 单独声明。`peerIceSdp` 清除收集到的候选并替换连接地址，再由本地加入一个获准的 IPv4 UDP 地址。`DirectAnswer.maxReceiveFrameBytes` 是可选字段，缺省时绑定 DTLS 的发送端按 16 KiB 分帧。

`skill-guidance.ts` 为环境引导、`ramulus-env` 索引和保留的执行引擎提供共同的工具选择顺序。它只生成提示文本，不执行操作或授予权限。

`Routes.filePlayback` 提供可选的工作区分段预览。`MediaPlaybackInfo` 包含源文件版本、大小、时长和音轨信息。每段时长为 3.2 秒，大小上限为 2 MiB。旧版 Host 缺少此接口时，客户端可回退到原文件预览。

`BrowserCursorEvent` 用归一化视口坐标表示单个会话和控制租约中的 Agent 动作。`agentCursorLabel` 优先采用显式任务标题，排除从提示词截取的默认 Agent 标题。`ComputerCursorSettings.idle` 为可选项，缺省时停留 30 秒，`short` 为 15 秒，`control` 表示显示至控制结束。

伙伴计划运行完成表示任务已交给伙伴。对话发布状态由 `CompanionTurn.publicDelivery` 记录。可选字段 `CompanionTriggerRun.quietAction` 和 `WorkRun.companionQuietAction` 区分静默跳过和延后汇总。摘要可用 `CompanionTriggerRun.digestOf` 关联原始触发回执。旧记录可以缺少这些字段。

当可选字段 `CompanionMemoryRun.restoreScope` 为 `archive_entry` 时，回滚仅恢复一条已遗忘的记忆，保留同一归档中的其他内容。Host 根据私有快照清单执行恢复。旧记录保留文件级恢复警告。

`CompanionWorkerSession.originMessageId` 可选，由 Host 记录聊天或 CLI 主轮次派发任务时对应的公开消息。旧记录、手动启动的 Worker 和后台任务可省略此字段。

`companion.send` 可用 `expectedTurnId` 指定追问的目标回合。支持该字段的 Host 在目标变化时会将消息作为新回合排队。撤回仅在 `companion.turn.cancel` 回执已接受、回合标识匹配且 `withdrawn` 为 `"true"` 时成功。

结果未知时，`companion.turn.check` 对可重试的用户请求返回 `checkedCompanionId`，对已经重试的请求返回 `retryTurnId`。用户明确确认后，用同一授权身份调用 `companion.turn.retry`，将核对命令的 ID 填入 `confirmedCheckId`。普通失败回合无需该可选字段。旧版 Host 可能忽略这些字段，依赖上述检查前请先升级 Host。

`companion.matter.update` 支持可选字段 `expectedVersion`，取自完整读取伙伴文件时返回的版本。支持该字段的 Host 会以 `conflict` 拒绝过期编辑。旧调用方可以省略此字段。`notes` 只包含 Markdown 正文。

Library 按执行器和可选工作区分配资源。`library.assign` 命令对单条资源的多个目标一次提交一个修订。Hook 仍需按当前修订确认。`changeLibraryTarget` 投影保留其他分配。原生写入记录可通过可选字段 `shared` 标识共享目录中的文件，区分共享可见与直接分配。

`NativeSyncStatus.supportsInstructionProtection` 表示 Host 可以通过 `instructionIssue` 和 `affectedExecutors` 报告项目指令问题。可选的 `nativeSync.followWorktrees` 列出 Host 工作区 ID，`nativeSync.localInstructionFiles` 则按工作区 ID 和相对文件名标记本机管理的文件。省略设置时保留原有选择。对于插件包中的技能，`NativeSyncProblem.unavailableRevision` 标明 Host 无法核实文件的锁定修订，原有目标保持不变。`affectedExecutors` 标明使用同一项目目录的 Agent。

支持 `NativeSyncStatus.supportsBatchEdit` 的 Host 可通过 `library.editBatch` 一次更改暂停状态、本机可用性或分组。请求包含 1 至 200 个不重复的条目 ID 及核对时的修订号。`library.targetBatch` 可附带分配变更的修订号映射，写入前核对已提供的修订号。

Library 预览可携带条目 ID 与修订号。原生交付状态可包含已核实的指令路径、已撤回的文件及支持的项目 MCP 文件名。`library.switchInstructionSet` 的版本绑定候选集合、分配与当前文件内容。旧版 Host 可省略预览能力。`portableMcpServer` 为不同服务生成独立的环境变量引用，拒绝不安全的值和含义不明确的键。

`AgentCapabilities.fastTier` 和 `ModelOption.supportsFast` 表示执行器和模型是否支持加速。速度设置只用 `ModelSelection.fast` 表示。原生速度标识仅在 Agent 适配器内部使用。

`EXECUTOR_DISPLAY_ORDER` 包含 `kilo`、`factory-droid` 和 `minimax-code`。`AgentCapabilities.readOnlyEnforcement` 描述适配器如何约束只读任务，缺失时视为未知。`AuthSessionView.requiresLogin` 表示保存网关后仍需登录原生账号。自定义 ACP 可选择启用 `isolateHome`。可选字段 `HostCredential.gatewayAuth` 区分匿名目录、网关密钥和 Agent 密钥，不暴露密钥内容。旧记录可以缺少这些字段。

适配器可以为完成登录等需要本人确认的操作设置 `PermissionOption.requiresUserInput`。`automaticApprovalOption` 只选择未标记为需要本人确认的 `allow_once` 选项。旧版选项缺少该字段时仍可读取。

`question.requested` 和会话问题通过可选的 `QuestionMode` 区分阻塞式原生请求（默认）、`non_blocking` 非阻塞请求和 `message` 消息回复。消息回复由 Host 通过 `replyTo` 绑定原生会话。三者共用仅限人工操作的 `agent.answer` 命令。

`projectQuestionAnswer` 为 Host 和客户端生成一致的问题记录，遮盖敏感值并保留跳过的字段。Host 在保存前校验答案，客户端收到成功回执后即可使用同一投影。

问题和阻塞式问题预览通过 `skipPolicy` 声明可跳过整组（`request`），或同时支持整组和逐题跳过（`individual`）。省略时保留原行为。`answers: null` 表示明确跳过整组，空对象仍表示提交空表单。部分作答时，`[]` 表示明确跳过该题。整组跳过在历史中记录为 `status: "cancelled"` 和 `skipped: true`，部分跳过则保留在答案映射中。

只有 `RemoteAccessStatus.lanSetupPending` 明确为真时，客户端才可默认勾选局域网连接。提交时使用 `RemoteAccessConfigUpdate.setupLan`，或在开通中继时同时传入 `RelayProvisionInput.setupLan` 和 `onlyIfPending`。省略此选择时，局域网配置保持不变。若 Host 提示选择已过时，请重新读取设置再试。

只有 `RemoteAccessStatus.relaySetupPending` 明确为真时，客户端才可默认选择首次开通。`RelayProvisionInput.onlyIfPending` 要求 Host 拒绝已过时的开通请求。`RemoteAccessConfigUpdate.declineRelaySetup` 记录用户拒绝开通的选择，保留现有路径。旧版 Host 缺少该状态字段，沿用手动设置。

`RemoteAccessConfig.allowNatTraversal` 与 `RemoteHostBinding.allowNatTraversal` 分别控制 Host 和设备两端的应用自动直连，未设置时均默认开启。`PendingRedemption` 在注册期间保留本地选择，线上 `RedeemInvite` 格式不变。设备必须先在已验证的 Relay 会话中收到肯定的 `HostProof.natTraversal`，才能向 `HostAccessRoutes.directOffer` 提交仅含数据通道的 `DirectOffer`。

`NotificationPushTarget` 为 Host 的精简推送载荷增加严格校验、与渠道无关的 Agent、Companion 或 Plan 目标。Mobile 会按接收应用的 URL Scheme 解析该目标。旧客户端和 Host 仍可使用原有的 `deepLink`、`hostId` 与 `agentId` 字段。

已配对设备可为 Relay 上的事件订阅请求 `pathHints=1`。`RELAY_PATH_HINT` 是可丢弃的 SSE 注释，无事件编号、地址或凭据。仅用于提醒对端重新检查直连。旧客户端不请求提示，旧 Host 忽略此参数。

Relay 身份请求可用 `RELAY_INITIAL_READ` 指定 `Routes.snapshot` 或 `Routes.events`，对应响应头 `RELAY_INITIAL_PROOF` 以无填充 base64url 编码 `HostProof` 的 UTF-8 JSON。旧 Host 返回独立的身份响应，旧客户端不发送该请求头。

可选字段 `CloudBillingStatus.lifetimeMax` 表示永久 Max 已预留（`reserved`）或已生效（`active`），供客户端在当前套餐旁显示。配额仍以签名权益为准。旧版服务会省略此字段。

`CloudBindingStatus.heartbeatFailure` 可区分需要重新登录、临时网络故障和目录更新被拒绝。`CloudAccountRoutes.localAccess` 接受本机操作端的 `CloudLocalSessionRequest`，返回不含刷新令牌的 `CloudLocalAccess`，独立会话则返回 `null`。

`TailscaleDiscovery.serveIssue` 和 `previousHostPort` 为可选字段，兼容旧版 Host。提供配对链接时应使用 `configuredTailscaleOrigin(status)`。处理转发故障时，仍可编辑保存的地址。

带有 `routes=1` 的已认证身份响应可包含 `HostProof.tailscale`。独立签名覆盖 Host 身份、实例、随机挑战、授权 ID，以及当前 HTTPS 地址或 `null`。原身份凭证保持不变，旧客户端忽略扩展，旧 Host 不返回扩展。设备列表提供 `canAddTailscale` 时，只有操作者可请求 `UpdateDeviceGrant.addTailscale`。

对于已获局域网授权的设备，已认证的 `routes=1` 响应还可携带 `HostProof.lan`。独立签名绑定 Host 身份和实例、随机挑战、授权 ID 及最多八个局域网地址。签名的 `null` 撤回之前同步的地址。旧版 Host 等未返回此字段时保留现有地址。可选字段 `RemoteHostBinding.syncedLanOrigins` 记录该状态，设备授权保持不变。

[发布策略](src/release-policy.ts)定义发布工具、监督进程和工作台共享的签名策略白名单及版本。调用者提供已安装的版本、通道、平台和本地灰度分组。通过验签的策略也没有更改权限的能力。内置策略公钥的客户端与发布工具共用一把固定公钥，交接更新前必须重新获取并验证签名策略。

`HostMaintenanceCommand` 将 [Web 维护 Host](../../docs/zh-CN/architecture/host-continuity.md#web-维护-host) 限定为状态查询、检查更新、预览、确认和取消。`HostMaintenanceStatus` v1 不含路径、进程号、凭据和原始诊断信息。设备配对后才可通过授权记录开启 `hostMaintenance`。字段缺失或为假均表示关闭，并且始终需要完整范围和 `admin` 权限。

`HostBindingsDocument` 的可选字段 `aiSharing` 记录本设备的共享选择。待完成的注册可暂存首次选择，直到配对成功。该偏好不授予 Host 操作权限。

账号生命周期更新在两种连接文档中增加了可选的 `pendingCloudClaims`。旧文档可省略此列表，编辑和回退时须保留已有列表。`prepared` 表示尚未发出请求。核实拒绝凭证后可标记为 `not_issued`。`submitted` 或缺少阶段字段的旧记录都需要核对原授权。待处理记录与设备凭据一起保存，直到恢复结果落盘或明确结束未签发的配对。[客户端迁移说明](../client/README.zh-CN.md)介绍存储适配器和绑定校验。

`AgentAccessSummary.depth` 和 `Assignment.depth` 记录委派层级。Agent 树的深度、直属子 Agent 数和树内总数均无固定上限。

可选字段 `Assignment.fromCompanionId` 记录发起委派的伙伴，其所属主机和数据世代由 `fromAgent` 确定。该字段仅用于展示，不授予任何 Agent 权限。

`model-selection.ts` 统一解析无歧义的模型别名、可用推理档位和不同范围的模型偏好。匹配的固定配置优先于工作区和全局记录。档位只属于对应的执行器与模型。

`companionExecutorSettings` 先解析角色和显式配置，再按最终执行器查找固定模型。切换执行器时清除旧模型，切换模型时清除旧的推理强度和加速设置，调用方显式提供的字段除外。可选的 `mainFast` 和 `workerFast` 区分明确指定的加速设置和未设置的偏好。

`ModelOption.nativeDefaultEffort` 是跟随原生默认时使用的可选配置档位。显式选择模型时仍使用目录推荐档位。

可选的 `AgentSession.updateTurnEffort` 只针对指定原生回合 ID。更新成功仅影响后续步骤，不代表已经发起新的推理，也不改变后续回合的默认配置。

如果原生端在步骤之间读取会话设置，适配器可实现 `AgentSession.updateSessionEffort`。该方法仅调整当前原生会话的推理强度，新档位也会用于后续消息。无法实时应用时不写入并返回 `false`。写入结果未确认时抛出异常，让 Host 在下一次发送前恢复会话。

原生锚点、导入历史、会话回合及伙伴回合的可选字段 `runtimeModel` 记录观测到的运行模型和推理强度。客户端将其与模型选择分开，缺少运行信息时显示未知。

适配器可通过 `AgentSession.effortSetting()` 提供发送时的设置。回合的 `effortDelivery` 包含请求档位 `requested`、下发档位 `sent` 和原生端回读值 `reported`（如有）。`sent` 为 null 表示没有覆盖默认值。可选的 `update` 记录后续步骤最近一次已确认的调整。实时调整成功但档位有差异时，适配器可返回 `EffortAdjustment`。旧会话和旧回合可以缺少这些字段。

可选的 `Agent.nativeTasks` 快照和适配器事件 `tasks.updated` 通过原生会话、任务 ID 和可选的工具调用 ID 标识后台任务，不包含命令文本或输出。空列表会清除快照。

`Agent.nativeGoal` 保存当前原生会话最近一次确认的目标。可选的 `goals` 能力要求适配器实现 `AgentSession.updateGoal` 并发送 `goal.updated` 事件。仅有斜杠命令不足以声明该能力。对话记录中的 `note` 可携带可选的 `goalEvent` 字段，取值为 `started`、`paused` 或 `resumed`。旧版客户端仍可显示记录的文本。

`goalState` 允许独立于 `goals` 观察目标。`SlashCommand` 可声明已验证的 `goalActions`，并在启动依赖只读模式排除的工具时标记 `goalRequiresTools`。

`SnapshotDeferredPart` 将报告、运行记录、规格和通知归入 `activity`，账号配置归入 `accounts`，资料库条目归入 `library`。若有 `ExecutorInfo.deferredSetup`，空的方法列表表示尚未加载。展示登录方式前需按标识和版本匹配 `ExecutorSetup`。

`Readiness.catalogExpiresAt` 记录已有目录何时需要在使用时重新验证。`executorCatalogNeedsRefresh` 区分原生探测与 `modelsOmitted` 精简数据的按需补全，并跳过等待登录、待安装和不支持目录的状态。

适配器可以实现 `probeBackground` 供后台检查使用。用户选中执行器时，Host 可用完整的 `probe` 替代尚未结束的后台检查。`auth.readRateLimits` 的可选参数 `background` 允许适配器跳过可能触发凭据提示的自动额度查询。

`Readiness.probeFailure` 区分原生探测失败和成功返回空目录的情况。精简投影中的 `modelRevision` 标识完整目录。客户端使用 `ExecutorModelsCatalog.revisions` 将补全的列表与各自的投影匹配。

Host 正在复核、探测失败、返回空列表或等待确认缩减时，`Readiness.catalogFallback` 携带原因和上次确认时间，不代表已授权或可以运行。凭据或隔离配置的可选字段 `configRevision` 随启动配置变化，常规验证不改变它。

`AgentEventQueue` 在保证事件顺序的同时，向进程驱动会话与内置工具流提供生产者背压。消费者在观察到会话结束前会先排空队列中的全部记录。

`ContextUsageSummary.compaction` 标记最近一次压缩，`tokensBefore` 记录压缩前的窗口用量。此时若 `contextTokens` 为空，说明仍在等待压缩后的用量。

预设形象的可选 `frameStyle` 和图片包的 `crop.mask` 保持与第一版边框枚举兼容。`crop.focus` 是归一化的取样点，`crop.outline` 是由 3 至 128 个归一化顶点构成的非空多边形，优先于取样点。`crop.sourceThumb` 标记未裁切的缩略图。带版本的 `crop.subjectThumb` 对应存放在缩略图槽位的居中透明角色。矩形参数把原图坐标映射到预览图，选区标识用于判断轮廓是否失效。旧客户端可展示基础边框，保存时可能丢弃新字段。保留导出的角色包即可在升级后恢复。

静态 Companion 头像及第一版头像包可选填 `pivots.portraitEyes`，用两组 `[x, y]` 标记瞳孔中心。坐标以构图前原图的左上角为原点，分别取宽、高的比例。原有分层 SVG 支点的单位保持不变。旧版 Host 可能忽略这些可选坐标，图片仍能正常使用，升级后可重新标记双眼。

Companion 设置与 Host 调度共享 `companion.ts` 中的执行器选择规则。Worker 执行会先将 Companion 的主覆盖应用到 Host Worker 默认值上，再应用 Companion 自身的 Worker 覆盖。

新 Host 首次初始化时，Companion 执行器默认使用「完全访问」。已保存的 Host 权限模式和单个伙伴的独立设置优先。旧 Host 缺少权限字段或需要重建默认设置时，仍使用「询问」模式。工作区授权单独管理。不可信触发器及标记为 `readonly_triage` 的任务始终使用只读权限。

语音契约涵盖 Host 本地离线语音转文字模型（`VoiceSttProvider`、`VoiceTranscribeResult`、`VoiceRoutes.transcribe`）以及回复语音合成。

Host 可通过 `LocalVoiceStatus.incrementalDictation` 声明支持增量听写。客户端在此标志开启时可先调用 `VoiceRoutes.prepare`，再分段发送语音。旧版 Host 缺少该标志时仍可整段上传。

`VoiceConfig.terms` 是主机词表，最多包含 500 个不重复的词，每词可指定最多 10 个听写别名和一个朗读读音。各字段上限为 64 个 UTF-16 代码单元。客户端通过 `VOICE_VOCABULARY_ACCEPT` 协商扩展词表，Host 通过 `LocalVoiceStatus.extendedVocabulary` 声明支持。缺省时使用开发术语预设，显式清空后保留空列表。`LocalVoiceStatus.livePreviewReady` 表示托管的 X-ASR 桥接能力。客户端通过 `VOICE_CATALOG_ACCEPT` 协商扩展模型目录，旧版 SDK 仍可读取状态和结果。

新写入的模型 ID 必须来自当前目录。读取旧版 Host 的响应时，`LocalVoiceStatus` 会过滤已下架的模型，`VoiceConfig` 与 `VoiceTranscribeResult` 将对应 ID 映射为 `null`，保留转写文本。

加载配置时由 `VoiceConfig` 提供默认值。`VoiceConfigUpdate` 仅携带发生变更的字段，因此调整播放偏好不会覆盖当前启用的转写模型。

新语音配置默认使用 `local_neural`。安装两个 Kokoro 包后，普通话默认使用 v1.1 的 3 号音色（`zf_001`），英文默认使用 v1.0 的 3 号音色（`af_heart`）。`ttsKokoroAuto: false` 固定使用一个模型和音色。缺少该字段时，保留已有的非默认音色和其他模型。

Host 在 `LocalVoiceStatus.ttsModels` 中声明支持的离线 TTS 模型。Qwen CustomVoice 使用共享预设列表中的具名音色，并支持保存在 Host 语音配置中的可选表达指令。当 Qwen 是当前选中且启用的本地模型时，可选的常驻预热偏好生效。Qwen 流式媒体类型约定为 24 kHz、单声道、有符号 16 位网络字节序采样。

纯领域规则、契约 Schema（zod）、身份标识与归属模型。

`Host.compatibility` 可选地报告本机 Host 协议、最低客户端协议和支持的功能。`Host.buildSha` 可选地携带 40 或 64 位小写完整构建修订号；旧 Host 摘要可以省略这两个字段。CLI 安装状态会标明所选可执行文件是 `ramulus`、`ramulus-nightly` 还是 `ramulus-computer`。

`permission-settings.ts` 定义 Host 的 Agent 默认权限（含 `agentProjectScope`：默认及 `smooth`/`unrestricted` 为 `"all_projects"`，`safe` 为 `"current_project"`，并投影至 `ActorContext.scope.projectScope` 与 `AgentAccessSummary.projectScope`）、工作区记忆、「完全访问」确认状态与版本化更新。客户端通过快照与事件解码读取这些设置；缺少 `agentProjectScope` 的旧存储记录默认回退为 `"all_projects"`。

`resolvePermission` 让工作台与 Host 共用权限偏好优先级。`approval.ts` 先用原始请求判断风险，再缩短摘要中以字面量设置的环境变量。命令字段保留完整命令并遮盖可识别的凭据。摘要和 Agent 提供的原因仅供核对，不授予权限。

工作区和工作树条目的可选字段 `linkedAgentId` 记录关联的顶层会话。`worktree.linkAgent` 仅允许关联同一 Host、项目和仓库中另一工作区的可用会话。传入 `agentId: null` 可解除关联。创建者 `createdByAgentId` 和会话的 `workspaceId` 均保持原值。

`normalizeGitCloneInput` 支持粘贴 `git.exe clone` 命令，包括带 PowerShell 调用运算符和引号的可执行文件路径。工作树发现会统一路径分隔符，并保留 UNC 共享路径开头的两个斜杠。

`HostWorktreeDiscoverySettings` 默认开启实时监听并自动纳管 Git 工作树，包括 HEAD 处于游离状态的工作树。Host 对缺失的字段使用默认值，并保留已保存的选择和忽略路径。

定时调度契约描述绑定到 Workspace 的自动化任务、运行记录及其变更操作。日历模块针对给定周期、参考时刻与 IANA 时区确定性地计算触发时间。

手动和自动触发计划时，轮次来源均为 `schedule`。如果定时轮次需要不同的启动参数，适配器可通过 `StartOptions.turnOrigin` 和 `AgentSession.needsResumeForTurn` 在原生会话中恢复工作。

`McpHealthReport` 的账号摘要限于该服务器的 MCP OAuth 账号和已配置的请求头账号。

`AgentProfileReferences` 描述可见的绑定、池成员和会话。`source: "retained"` 表示更改默认账号后仍在占用档案。`blocked` 涵盖全部依赖，包括读取范围以外的依赖。

`ProfileProbeResult` 通过 Host API 承载隔离 Agent Profile 的认证状态与账号摘要。

`accounts.ts`、`model.ts`、`commands.ts` 与 `events.ts` 定义了本机多账号发现与凭据/刷新令牌安全导入契约（`DiscoveredAccountCandidate`、`ProfileImportPreviewResult`、`ProfileImportResult`、`AccountVaultRoutes.profileDiscover`/`profileImportPreview`/`profileImport`）以及单执行器账号池契约（`AccountPool`、`AccountPoolMember`、`AccountPoolMemberHealth`、`ExecutorBindingTarget` / `AgentAuthOverride` 的 `"account_pool"`、会话级粘性租约 `Agent.poolLease`、`AgentNativeSession.authTargetKey`、`agent.switchAccount`、`Snapshot.accountPools` 与 `pools.updated`）。

`UsageExecutorQuota` 描述单个账号、Profile 或网关条目，额度列表与用量摘要共享这一契约。

仅更新额度观测时，Host 可在 `executors.updated` 和 `profiles.updated` 中标记 `quotaObservation: true`。客户端仅在同一来源和授权下比较事件 `seq` 与额度响应的 `x-ramulus-seq`。无标记事件沿用完整失效规则。

`quotaHeadroom` 取适用的数值窗口中剩余额度最低的一项。只要其中一个窗口到达重置时间，综合剩余额度就变为未知，直到收到新观测。仍有效的窗口用尽或服务商明确拒绝时，继续阻止选择。纯文本指标和仅适用于其他模型的窗口不参与计算。

`UsageSummaryQuery.includeQuotas` 默认为 true。设为 false 时，Host 可返回 `quotas` 为空列表的汇总，客户端可独立读取账号额度。

[浏览器串流](src/browser-stream.ts) 在 JPEG 数据前使用 8 字节大端序帧头，依次记录 32 位载荷长度、16 位视口宽度和 16 位视口高度。视口尺寸以 CSS 像素为单位。长度为零表示心跳。`BrowserFrameReader` 可以处理拆分或连续到达的数据包，在分配内存前拒绝超过 8 MiB 的载荷。[图片尺寸探测](src/image-dimensions.ts) 单独读取编码图像的尺寸。

只需精简对话条目或计算文件差异行数的调用方可从 `@ramulus/core/diff-compact` 导入对应函数。Host 的读取线程通过这个入口避免在启动时加载无关的协议定义。

共享的[帧调度器](src/viewer-timing.ts)会在小幅抖动时保持原有节奏，遇到停顿或速率变化时重新计时。`BrowserFrameReader.pushMessage` 可直接使用完整单帧 WebSocket 消息中的载荷。`pushOwnedJpeg` 可以直接转发桌面桥接读取的不可变 JPEG 包及帧头。分段数据只组装一次。所有使用方处理完成前，调用方须保持底层缓冲区不变。

Desktop 和 Host 共用 `BrowserFramePump`，每条连接只保留最新的待发图像。提供采集时间戳后，即使编码耗时变化，调度器也能按采集节奏发送。突发帧限速和末帧发送使用本地时钟。上游已限速时，可关闭本地限速并保留背压处理。该队列只接收能独立解码的图像。

浏览器控制权申请和输入请求可携带 `BrowserControlReceipt`，其中包含活动连接标识和正整数请求序号。它仅指定单次写入的确认路径，不授予访问权限，也不能用于重试操作。

[浏览器输入协议](src/browser.ts)保留驱动使用的相对滚动量。查看器可以在活动连接上协商使用 `wheel_position`，发送一次手势的累计滚动量、起始序号和当前序号。Host 在调用驱动前将每个新位置转换为相对滚动量。

Host 声明支持 `wheelSamples` 后，HTTP 请求可附带最多两个较早的采样点。这些采样点属于同一手势，序号连续且紧邻最终位置之前。每个点都包含自己的坐标、累计滚动量和距下一点的间隔，范围为 0 至 17 毫秒。

`ComputerOpenSession` 要求传入已有目标的 ID。`ComputerTargetKind` 支持窗口和显示器，`BrowserBackendKind` 标识桌面桥接、无头 CDP 或后端不可用。旧版 `smart` 输入模式解析为 `background_only`。参见[目标选择与升级](../../docs/zh-CN/architecture/computer-control.md#目标选择与升级)。

Computer 契约包含二进制媒体帧格式，以及用于限制接收窗口的直连 WebSocket 帧确认消息。v1 确认消息可附带查看器的 60 或 90 FPS 播放上限。原生 v2 套接字可接收 60、90 或 120 Hz 的显示刷新率。

Computer 统计信封可连同守护进程的输出帧率一起携带采集与编码器的测量数据。

在实时操作模式下，人工控制的 `ComputerSession.controller` 可以携带 `liveGesture: true`，表示查看器正在临时输入。租约 ID 仍标识唯一的输入方。省略该标记时沿用原有租约语义。

只有 Host 可以在会话控制通道上发送 `live.status.changed`。该消息不携带运行标识、转写或指标。查看者可使用自己的凭据重新获取当前状态。

可选的实时运行字段用于区分电脑会话和某一次模型连接。`ComputerLiveInstruction` 将文字绑定到运行标识和命令标识。`live.audio.*` 控制消息携带通道标识和运行标识。音频包独立于视频编号。实时耗时统计显示近期样本数、P50 和 P95，没有样本时省略对应序列。可选的操作速度只影响自动操作间隔，逐次点击确认单独控制。

在标准模式实时操作会话中，`ComputerLivePlanRequest` 将 1 至 8 个有序步骤绑定到 `liveRunId`、`planId`、`observedFrameSeq` 和 `expectedGeometryEpoch`。`ComputerLivePlanResult` 返回 `completedSteps`，并按顺序在 `results` 中列出对应的 `sent`、`confirmed` 或 `matched` 状态。请通过 `stopped` 检查提前终止原因，通过 `verificationPending` 判断是否仍需观察实际效果。

可选的 `AgentLivePlan` 由 `AgentSession.send` 在内存中交给适配器，仅用于当前受保护的操作者回合。适配器可把增量参数交给只读观察逻辑，并确认原生回执中携带的画面。`AgentLiveObservation.duringInput` 标识输入期间采到的变化画面。持久化回合输入、HTTP 命令和会话恢复均不包含这些回调和提示。 `planInput` 表示当前原生计划中从 1 开始计数的输入序号。`controlReady` 标记控件变为可用时主动请求的画面。可选回调 `prepared` 仅可提前唤醒一次帧号和输入序号均匹配的只读查询。回调不携带坐标或操作权限。对于已提交的本地动作，Pi 和 Codex 还可通过 `AgentSession.send` 接收一次性 `openingReceipt` 回调。该回调返回受保护的 `AgentLiveObservation` 或空结果，不写入持久化输入。

`AgentLivePlan.upcomingWait` 绑定序列化受保护视图的摘要。可选的 `index` 从零开始，指向控件列表中的等待目标。若指令明确指定两个按钮且采用默认的五秒等待上限，`firstIndex` 还可指向首步要点击的已启用按钮。此时可在发出原请求的同时进行一次只读定位。两个名称及其顺序都必须与获批的原生调用一致。没有索引时，适配器须等已批准的计划指定目标。使用提示前，适配器必须核对当前发出的请求中的视图和绑定图像。提示不授予输入权限，适配器可以忽略它。

`AgentLivePlan.upcomingPoints` 包含受保护视图摘要和二至八个从零开始且互不相同的控件索引，顺序与操作者要求一致。该可选提示仅供同一模型提前进行一次只读定位，不携带名称或坐标。输入仍须对相同目标取得原生批准并经主机校验。

可选的 `timings.readyToStart` 记录实时工具调用就绪入队至处理函数开始之间的等待时间。执行前取消的调用不计入样本。原有 `tool` 单独统计执行耗时。两者都不能证明应用已经完成绘制。

可选的 `ComputerVisionCaptureMetrics` 描述一次成功取图。来源包括近期窗口像素（`window_stream`）、完整编码静帧（`stream_still`）和重新采集（`fresh`）。各进程独立测量时长，单位为微秒。Host 的 IPC 往返已包含原生处理时间。

标准档各计时序列可选，单位为毫秒。`steerWait` 统计纠正取图前等待原回合的时间。`attachmentSave` 统计创建附件的时间。`sessionReady` 与 `attachmentResolve` 可以重叠。`nativeSend` 与 `nativeSteer` 计至适配器确认。`steerEcho` 从纠正派发计至原生会话回传匹配的输入标识。回传可能早于确认。`steerFirstText` 从回传计至主助手关联消息中的首段非空文字。没有匹配的回传时不记录这两项。`turnFirstText` 和 `turnElapsed` 从原始派发计至回合首段有效文字及回合结束，改口不会重置。输入级 `feedback` 从取图前起算，包含受理等待。各重叠区间不能直接相加。

可选的 `feedbackCoverage` 按本次运行统计输入。已匹配数 `matched` 减去估计数 `estimated` 即为准确关联数。其余输入分为待定、缺测和已取消。反馈耗时窗口保留最近 64 个匹配样本，包含估计值。查看分位数时应结合覆盖情况识别缺测。

声明支持 `ComputerLiveRunnerStatus.standardFollow` 的 Host 允许在 `agent.create` 和 `agent.send` 中为指定的实时协同会话及运行传入可选的 `computerLiveFollow`。仅支持图片输入和回合内追加消息的 Codex 与 Pi 可用。活动回合的 `AgentSession.observeLive` 接收内嵌的受保护图片和不可信上下文，可附带操作结果优先标记。返回 false 表示暂时忙碌，Host 会重新采样，不排队积压旧画面。Host 未声明该能力时客户端省略此字段，旧客户端仍然仅随明确指令发送截图。

实时协同的新回合和回合内纠正回执均可包含用户消息的 `itemId`。会话声明 `expectsSteerEcho` 时，Host 须收到原生确认和匹配的 `turn.steerEcho` 才允许自动操作在纠正后恢复。适配器可以在 `steer` 时接收 `inputItemId`，在原生会话回传匹配的标识时发出 `turn.steerEcho`，在助手文字事件中返回 `afterInputId`。值为 `null` 表示未确认输入边界。Host 可将核实后的关联写入助手消息的 `computerLiveInputId`。这些字段均可省略。 若适配器确认原生回合已无法接收这条输入，可在拒绝修订前调用可选的 `onTurnUnavailable` 回调。缺少确认或超时无法提供这一保证。

急停可以携带请求标识。只有 `ComputerEmergencyStopResult` 的请求、目标和确认状态都匹配时，才能确认停止。用户消息上的可选 `computerLiveInput` 标记用于阻止自动恢复重放受保护的回合。旧消息仍可读取。

[Computer 录屏](src/computer.ts) 通过 `ComputerRecordingOptions` 定义 MP4 输出位置、帧率、编码和码率预设。`ComputerRecordingStats` 区分目标帧率、完整源帧数、编码帧数、实测帧率和编码丢帧数。实时查看器单独使用自己的预设。

`probeSeq` 标识新的 RTT 样本。`allowPublicDirect` 与 `allowManagedTurn` 相互独立，默认都关闭。托管分配契约检查两份独立的短期凭据和仅限中继的 ICE 策略。

不包含任何 UI、Host、SQLite 或 Provider 会话逻辑，由客户端与 Host 两侧共享。

归档控制既可查询单个 Agent，也可为完整 Agent 列表构建一份定时任务阻塞索引；两者均取最近一个未归档的定时后代，同级并列按输入顺序决胜。

GenUI 契约（`genui.ts`、`genui-stream.ts`）定义归属 Host 的内联可视化界面元数据、限额（`512 KiB`，每条消息最多 8 个界面）、离线运行库 ID（`chart`、`d3`、`katex`、`marked`、`react`、`three`）、`::genui{...}` 指令的格式化与解析，以及线性流式 HTML/CSS/SVG 稳定化（`stabilizeStreamingHtml`、`stabilizeStreamingSvg`、`extractCompleteCssPrefix`）与结构完整性校验（`checkGenuiCompleteness`）。

工作区、项目、编排、终端、浏览器、电脑会话、Spec、计划和运行记录的 URI 通过 `host` 查询参数保留显式指定的 `hostId`。未指定 Host 的链接格式不变。复制的资源 ID 属于对应 Host，共享链接不包含目录的数据版本或授权 ID。

终端回放游标按原始 PTY 输出的 UTF-16 代码单元计数，包含已过滤的设备查询，不包含为恢复模式而添加的序列。进程重启成功后终端 ID 保持不变，`TerminalInfo.generation` 加一。客户端在该值变化时丢弃旧游标。旧版 Host 可能省略此字段，因此客户端发起的重启成功后也会重置游标。 Host 通过 `TerminalStreamTicket.rawReplayCursors` 声明每帧游标准确。直连旧版 Host 时，客户端改用单条 SSE 事件接收回放并通过 HTTP 发送输入，避免中途断线时保存估算的游标。

`ToolOutputChunk.offset` 和 `nextOffset` 都是原始 UTF-8 输出中的字节位置。`hasMore` 为真时，从 `nextOffset` 指示的下一字节继续读取。为兼容旧版 Host，该字段可省略。

工具报告的增删行数由 `computeFileDiffLineStats` 计算。截断预览或精简读取时会保留已有的成对计数。对于文本快照，`splitDiffTextLines` 统一处理 CRLF，并将末尾换行符视为行结束标记。`diffLineRanges` 返回按顺序排列、从零开始的左闭右开变更区间，供统计、生成补丁和预览共用。大规模重写超出搜索预算时会改用线性对齐，得到的编辑序列可能更长。

文件和差异链接保留工作区和可选的 Host。文件链接中的 `#L18C7-L26` 表示从第 18 行第 7 列到第 26 行。交付物链接保留 Companion ID。路径中的空格、括号和非 ASCII 字符经过编码后可还原。

统一标识符与标记规则（`identifiers.ts`）定义内置执行器 ID、多 Host `<source>~<encoded>` 作用域辅助函数、Ramulus 与原生会话 ID 解析/格式化（支持 `custom:<slug>` 执行器及冒号/斜杠）、带前缀实体分类、规范 `ramulus://` / `artifact:` URI 解析/格式化、通用 `::directive{...}` 解析、代码块围栏安全的协议信封扫描（`<ramulus-*>`、`<carried_context>`、`<system-reminder>`、`<!-- ramulus:human:start -->`），以及单一来源的纯文本/朗读/预览/富文本导出降级规则。参见 [标识符与引用](../../docs/zh-CN/architecture/identifiers-and-references.md)。

容错读模型解码（`text-bounds.ts`、`resilience.ts`）为 Host 投影元数据（`AssignmentBlockerDetail`、`CompanionStreamPhase`、`ComputerTarget`、`CompanionPendingPermission`、`CompanionTurn`、`NotificationRecord`、`BrowserSession`、`Agent.pendingNativeTitle`）提供 UTF-16 代理对安全的有界显示截断，并提供分层故障隔离解码器（`parseSnapshotResilient`、`parseHostEventResilient`、`parseConversationResilient`），在保持对 Tier-A 结构身份/游标字段和调用方写入命令严格校验的前提下，对单个畸形记录进行挽救或隔离。

- 入口：`src/index.ts`
- Workspace 依赖：无

[源码组织](../../docs/zh-CN/architecture/source-organization.md) · [分层架构](../../docs/zh-CN/architecture/layering.md)

## 工作树契约

`defaultWorktreeBaseRef` 优先选择已有的远端默认分支跟踪引用。常规创建直接使用本地引用。未指定包或目录时完整检出，省略 `sparseCheckout`。恢复时也兼容显式记录完整检出范围的旧操作。可选字段 `WorktreeOperation.baseRef` 保留原始基线。

### 实验性工作树契约

CLI 仅在显式指定 `--from-default` 时调用 `shouldRefreshWorktreeBase`。从 `origin/<branch>` 创建新分支时，`worktree.create` 可传入 `refreshBase: true`。Host 先拉取该分支，再核对 `expectedSparseCommit`。使用本地版本、已有分支或固定提交时省略该字段。

`WorktreeReadiness` 描述一个工作树在某个提交时的状态。索引和改动摘要、所选文件或包输入、已保存的基线比较结果均可能单独缺失。计数依据 Git 状态条目，未跟踪的目录可能折叠成一项。`GitPullRequestSummary` 的可选字段 `headRefOid`、`baseRefOid` 和 `isCrossRepository` 帮助调用方区分匹配的 PR、其他修订和来自分叉仓库的 PR。

可选字段 `WorktreeDependencyCheck.paths` 返回当前提交中的目标包和依赖目录，调用方可直接对照当前范围，无需再次扫描清单。

直接创建和内联创建 Worktree 都可选填 `sparsePackages` 和 `sparsePaths`。`WorktreeSparsePlan` 描述提交、目标包、本地依赖和合并后的目录。`WorktreeSparseCheckout` 描述实际检出范围。操作可携带请求的提交或原有范围以便恢复。读取外部配置的目录时不会按写入上限截断。远端检出确认成功后会记录 `Assignment.remoteWorktreeSourceWorkspaceId`，方便重试派发时重新检查源工作区的授权。

`WorktreeSparseChoices` 描述提交、可选包和顶层目录。`worktree.create` 可选填 `expectedSparseCommit`，此时必须同时指定检出范围。`WorktreeDependencyPlan` 是稀疏检出计划的可选字段。`WorktreeDependencyCheck` 区分缺少链接、链接已核对、无需本地链接和输入被阻止。这些状态无法验证第三方依赖或测试结果。

`worktree.sparse.add` 可传入包含 `commit` 和 `currentPaths` 的 `review`。`additionalSparsePaths` 会去掉已有范围覆盖的目录和嵌套子目录。

`WorktreeSparseFile` 描述当前提交中的单个文件。只有 `excluded` 状态包含建议目录 `directory` 和原范围 `currentPaths`。指定 `review.file` 时传入空 `paths` 数组并省略包列表。Host 推导上级目录，确认文件已落盘后返回 `checkedFile`。

`worktree.deps.prepare` 接收 `workspaceId`、包含 1 至 128 项的 `packages` 和完整提交哈希 `commit`。Host 固定使用 pnpm 离线模式，冻结锁文件并禁用脚本。独立的命令类型可防止旧版 Host 将准备请求当成常规安装。

只有操作员可以调用 `worktree.deps.install`，并指定 `offline` 和 `ignoreScripts`。传入 `onlyIfMissing` 后，链接齐全时可返回 `links_verified`，无需启动终端。托管安装终端的 `TerminalInfo.purpose` 为 `worktree-deps`，重命名后仍保留。

## Magpie

`MagpieCatalogRequest` 指定已有网关的凭据与版本。`MagpieCatalog` 最多包含 512 个原始路由 ID 及对应的推理档位。匹配提供商别名时保留完整的 `auto/` 和 `group/` 路由。

Magpie 契约定义了 Host 状态、原生桌面启动，以及内嵌 Web 会话和请求的传输格式。状态中的网关地址只保留回环源地址。直连接受远程 HTTP(S) 源地址及可选的 `/v1`，密钥单独提供。账号选择器和原生适配器共用本机 Magpie 地址及匿名密钥判断。状态投影不包含同步密钥或存储位置。原生页面的 Web 数据按敏感内容处理。

可选的 `sync.automatic` 表示已识别的原生同步计划。启用自动同步时，`background` 可提供网关进程类型、登录项和服务状态。旧 Host 可以省略这些字段，未知状态不能用于判断是否已启用。

Host 和原生适配器通过 `hasModelIdSuffix` 匹配模型别名。路由组外层可以有供应商前缀。即使目录中存在同名模型，匹配时也要保留完整的 `auto/…` 或 `group/…` 路由。

## 视频工作室

`capabilities.markerReview` 表示支持带版本的操作者请求 `reviewMarkers`。请求只接受工程标识、已保存版本和可选的 `acknowledgeMissingAudio: true`。`studioMarkerIssue` 和 `studioMarkerNeedsConfirmation` 让导出预检与 Host 对待复核状态和音轨缺失采用相同规则。仅 Host 读取原始麦克风文件。

第二版时间线可选用 `captionStyle` 设置字幕主题、字号、位置和逐字强调，用 `dismissedTranscript` 记录已排除的建议。缺省时保持旧时间线行为。`StudioSpeech.words` 使用源时间毫秒，区间含起点、不含终点。预览与导出共用字幕计划，校验文字对齐后将分页和强调映射到输出帧。按转写剪辑保留原始素材，复用时间线的效果变换。

工作室的录制和时间线支持 30、60 和 120 帧/秒。可选字段 `capabilities.fps120` 表示支持 120 帧/秒。所选帧率是目标值，实际帧率受显示器刷新率、摄像头出帧和编码能力限制。

编辑器和渲染器共用 `src/studio-output.ts` 的 `studioOutputPlan`。`timeline.fps` 仍表示编辑和 MP4 帧率。GIF 按每秒 12 帧输出，按累计时间量化到百分之一秒。`capabilities.output` 列出格式、分辨率、画质、GIF 尺寸和每秒像素上限。`studioOutputIssue` 根据当前 Host 能力和独立协商的 `fps120` 检查选项。旧工程省略 `timeline.output`。其可选字段为 `resolution`（`720p`、`1080p`、`4k`）、`quality`（`compact`、`balanced`、`high`）和 `gifSize`（长边 480 或 800 像素）。切换格式会保留另一种格式的设置。

可选字段 `capabilities.pointingHand` 提供当前会话的 Host 标准手形 PNG 和归一化热点。`studioHandFrame` 计算透明留白，使预览和导出的指尖对齐。

时间线可选字段 `cursorEffects` 控制系统形态、平滑强度、旋转、模糊和片尾行为。片段可用 `cursorHidden` 隐藏独立指针和可视点击效果，用 `cursorRaw` 保留原始轨迹。这些效果均按输出时间计算。旧采样没有 `shape` 时沿用选定样式。

Host 和草稿预览共用 `src/studio-pointer.ts` 的事件解析、片段遮罩、输出帧采样和指针尺寸计算。向后拖动时按目标帧重新定位指针。离开窗口或进入遮挡区域时会断开轨迹。自由移动时结合前后相邻采样平滑轨迹，拖动时保留原始位置。按下和松开事件齐全时，即使触发闲置计时，按住期间也会保留指针。

Host 声明 `controlsExclusion` 后，工作室客户端才会发送 `controlsWindowId`。可选能力 `cameraCutout` 允许录制时为人像轨指定同名标记，未指定时保留画中画布局。Host 声明 `cameraMp4` 时，客户端可发送 MP4 封装的 H.264 人像轨。旧版 Host 仍接收 WebM。

`capabilities.captureOperations` 允许本地操作者为 `start` 和带暂停版本号的 `resume` 指定 UUID 格式的 `operationId`。`studioCaptureLookup` 生成携带原请求的只读 `get`。`studioCaptureMatches` 核对返回的标识和活动会话。停录可绑定该 `sessionId`。区域录制在关闭光标效果时也携带 `inputSource`，显示器尺寸变化后需重新框选。

实测单文件的相机视频时长由 `StudioTake.cameraDurationMs` 记录，单位为毫秒。`studioCameraRange` 根据偏移与已知时长求出与剪辑的交集。`studioCameraCoverage` 按原始屏幕时间返回可用和缺失区间。旧工程没有时长和分片回执时保留原布局。

同时支持 `captureControlGuard` 与 `captureOperations` 时，桌面端可在新开录或续录请求中携带 `guardControls: true`。桌面端接管活动会话后，仅原操作者可在匹配的录制查询中加入 `confirmSessionId`。普通查询不会确认控制权。与旧版交互时省略这两个字段。

可选能力 `cameraAbandon` 为没有可读屏幕的中断上传提供独立的 `abandon` 命令。回执用上传标识定位已放弃的段，避免续录复用段号产生歧义。已有可读屏幕时仍使用绑定录制段的 `cancel` 命令。

`StudioProject.version` 标识已保存的工程版本。`capabilities.timelineV2` 用于协商独立效果、混音和输出设置的支持情况。独立效果使用 `timeline.schemaVersion: 2` 和必填的 `effects` 数组，取代片段内的 `clip.zoom` 与 `clip.masks`。即使片段沿用旧格式，加入混音或输出设置后也可能需要兼容的读取端。详见 [Host 升级规则](../../apps/host/README.zh-CN.md#视频工作室)。

临时画面计划把定时遮盖扩展到与之相交的源帧，包括跨相邻切点持续显示的画面。保存的效果时间和独立回放的素材副本保持不变。

`studioTimelineV2` 在内存中把旧运镜的片段内输出时间换算为源毫秒数，将原有遮罩转为整段效果。旧运镜仍是片段内唯一启用的镜头时，预览和导出都从该片段分到的第一帧开始计时。位于两帧之间的切点保留原始素材位置。同一片段内的多个镜头和跨片段的运镜共用时间线时钟。每个效果都有独立 ID，包含一个或多个 `parts`。每个部分由 `clipId` 和左闭右开的源区间 `[fromMs, toMs)` 标识。切点归右侧片段。同一素材上源时间连续的相邻部分可共用一次运镜。`studioTimelineEdit` 将效果范围与保留片段求交，随片段延长 `extent: "clip"` 遮罩，并给不连续的副本分配新 ID。变速改变效果在成片上的时长。`studioSourceAt` 反查素材时间，`studioTimelineValid` 检查素材引用和总时长。

转换按片段标识生成效果标识，删除其他片段时保留原有锁定关系。两个可选字段延续旧版切点处的运镜计算。`legacyOverrunMs` 保留运镜结束位置的舍入差值。旧运镜从片段末尾开始时，`legacyZoomEnd` 记录终点焦点。裁掉相应边界时清除该提示。两个字段都不会延长遮罩。

`StudioTimeline` 拒绝新旧格式混用、未知效果类型、重复 ID、无效引用、相互重叠的运镜和超过 32 个同时生效的遮罩。禁用的运镜仍占用原有区间。`studioFrameAt` 根据编辑时间计算构图和遮挡。`studioProtectionReduced` 比较保留的源时间区间内所有不透明遮挡的覆盖并集。高亮不提供保护。`studioEffectPointer` 过滤用于指针反馈和 `studioZoomSuggestions` 的事件。每次提交替换方案时，Host 都会核验锁定状态和权限。

`crop` 和 `cameraCues` 属于片段。裁剪使用归一化源坐标，输出画幅可独立设置。相机时段可以覆盖默认布局，并可设置裁剪、镜像、亮度和色温。运镜支持经典、放大镜和瞬切，可指定平移终点及 `enterMs` 和 `exitMs`。第 1 版 `StudioStyle` 仅包含允许复用的视觉设置，不含媒体引用、时间点、遮罩、设备和权限。

逐字强调时，`studioCaptionWords` 核对 `StudioSpeech.words` 中的文字及源时间顺序。`studioCaptionPages` 按片段速率和可用帧数将匹配的字词映射到画面帧。无法匹配的字幕保留按句计时。第 2 版格式用 `captionStyle` 保存外观，用 `dismissedTranscript` 保存已排除的建议。`studioReviewTranscript` 在删减或变速前根据当前剪辑重新核验建议。

`studioAudioPlan` 先选麦克风或内嵌声，再选来源不同的系统声或应用声。`legacy` 模式下，有主声源时第二路乘以 0.24。`equal` 模式下两路增益系数均为 1，`custom` 使用 −60 至 +12 dB 的绝对增益。静音独立控制。背景声和最多 32 段互不重叠的旁白使用成片时间和素材库中的源偏移。`studioReplaceVoiceover` 保留已确认区间两侧的原有旁白。`studioMixDynamics` 按整条时间线决定是否开启噪声门与人声避让。空缺区间送入静音，上一段人声仍能压低下一段刚开始的背景声。

若补录切点落在现有淡入或淡出区间内，`fadeInRamp` 或 `fadeOutRamp` 会记录原时长和偏移。对应的淡变长度须与该区间内保留的部分一致。这些可选字段保证多次补录后仍保留原音量曲线。导入新音频前用 `studioCanReplaceVoiceover` 检查容量。

`studioOutputPlan` 按各片段累计时长计算帧边界，并标出取整后不足一帧的片段。画布尺寸、帧数和质量档位用于估算体积。`StudioDelivery` 记录某一版本最终文件的实测参数。

内置背景的曲线和色彩定义位于 `src/studio-art.ts`。鼠标外观、平滑和静止隐藏均为可选时间线字段。未设置这些字段的旧时间线保留原有行为。

## 配置契约

资源库的单目标、整行和批量分配共用 `changeLibraryTarget`。省略 `pinnedRevision` 的启用操作保留现有固定修订和顺序。显式指定 `0` 表示跟随最新修订，即使全局目标已固定也一样。只有工作区能用 `inherit` 清除覆盖。停用或继承不能同时指定修订。暂停状态独立于分配。

Library 契约分别表达分配修订、核验后的原生写入和会话采纳。可选的修订文件信息包含可用状态、文件数量与摘要。项目包 v2 携带可迁移资源、停用目标及固定修订。Host 会返回逐项操作和复核版本。旧 Host 缺少字段时，相应状态为未知。

先应用活动指令集，再按声明顺序为指定的 Agent 叠加其他集合。附加集合的执行器列表为空时，该集合不生效。同源技能的显式调用按来源和相对位置解析，支持安装时改名。共享 MCP 服务的 `callTimeoutSec` 可设为 1 至 1800，`idleTimeoutSec` 可设为 15 至 86400，单位均为秒。直连仍沿用原生限制。

`settings.ts` 定义显式偏好键、范围、取值和目标消息契约。新增可写键时同时声明设置项和校验规则。`configuration.ts` 定义会话、启动及资源库的受限视图，禁止包含凭据内容和原生指令正文。

`general.workbenchView` 作用于当前设备，默认使用对话。旧键 `general.mobileWorkbenchView` 仍接受 `threads` 和 `worktrees`，读取时返回当前设备实际使用的视图。

操作者视图 `SessionIdentity` 和 `LibraryConsumers` 分别区分候选账号与已有租约、采用记录与未来分配。`PluginImpact` 携带不透明的复核版本。`McpHealthReport` 分别表示已观测工具和启用的子集，未知的启用清单可为 `null`。可选字段 `LibraryEntry.serverRedacted` 标记受保护连接设置的只读摘要。`McpLoginStatus` 只包含流程 ID、状态与过期时间。

已有对话中的 `accountTransfer` 保存待确认的选择。手动发送时，`agent.send` 通过 `accountTransferConsent.reviewCommandId` 引用绑定到操作者的复核回执。编辑后需重新复核。新建对话的 `agent.create` 使用独立的 `carriedContextConsent`。选择不带历史时，在实际派发时记录 `accountContextStart`，以免后续重建时再次带入更早的轮次。明确重发时，通过 `resendOf` 标明原失败轮次与目标修订。

只读核对回执时，在 `RECEIPT_MATCH_HEADER` 中发送 `v1.` 和原请求按 UTF-8 编码计算的小写 SHA-256 摘要。`commandReceiptPayload` 接收按模式规范化的命令，递归排序对象键，保持数组顺序。`accountWriteReceiptPayload` 将方法、路径、预期修订和正文编码为 JSON 元组。DELETE 的正文为空。复核变更使用带版本的原始 JSON 字节。只有匹配的 GET 响应才附加 `requestMatched: true`，已保存的 `Receipt` 格式不变。

`AccountChange` 区分查询解析与复核后的绑定或账号池修改。`AccountImpact` 报告影响范围、回退绑定与已有租约引用。版本关联提案、Host 和相关记录。`selectExecutorBinding` 依次检查工作区、项目与执行器绑定。启动时会话覆盖优先。

用 `agentPreferenceOperation` 判断动作能否进入 Host 实时授权检查。`ComposioOAuthInput` 与 `ComposioApiKeyInput` 共享分配校验。`AccountReadback` 区分已确认、不匹配和未知的原生结果。`AccountImpact` 分别列出身份、启动参数和活跃租约的影响。

`SkillFileChange` 通过 `expectedHash` 区分预览（省略）、新建（写入时传 `null`）以及覆盖或删除（传入已复核的哈希）。`SkillFileResult` 返回变更前后的哈希、字节数和结果，省略文件正文。
