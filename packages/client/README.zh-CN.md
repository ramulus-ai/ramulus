# @ramulus/client

[English](README.md)

通过 `readSkillMarketPage` 从当前主 Host 读取技能市场。该方法优先使用 `librarySkillsMarketPage`，同一次请求也可接收旧版 Host 的数组响应。仅实现 `librarySkillsMarket` 的客户端仍可使用。按 `nextPage` 继续加载，直到其为 `null`。若收到 `offline` 标记，可重试当前页。

检查器复用会话斜杠命令目录，在收到技能使用记录时刷新 Agent 上下文。可选的 `agentSkill` 读取操作会路由到该 Agent 所属主机，按需获取已采纳的指南。

只有 Android Nightly 直装客户端在 `plugins.list` 请求中附带 `remoteViews=1`。[受限投影](src/store-plugin-views.ts)在已认证会话中最多为 32 个工作区记住获准面板的标识和代次。直装版按 Host 游标分页，保留已验证的各页面板身份，重新读取首页时若序号变化或没有下一页则替换全部记录。商店版仍只返回过滤后的首页。权限或安装变化、重置及切换客户端会使相应记录失效。连接支持插件的旧 Host 时，设备保留内置改动排行。不带该查询参数的旧客户端不会收到共享面板。

[插件客户端](src/plugin-client.ts)在分发渠道允许时请求 `extensions=1`。从当前安装投影读取标签页、主题和模型提供商信息，缺少对应字段时视为不可用。

首次读取插件能力、安装列表或 Agent 可用工具时，可能需要等待 Host 检查脚本隔离环境。未使用设备凭据的非受限客户端对这三类请求默认每次等待 60 秒。显式设置的 `requestTimeoutMs` 优先。取消机制、命令超时和执行限制保持不变。

`plugins.tools()` 返回绑定代次的 Agent 动作描述，可包含静态说明和示例。`plugins.guide()` 读取与动作摘要绑定的不可信指南，不返回源码文件。调用方应保留投影中的工作区和代次，执行时仍由 Host 重新核对授权。

[团队预览版](../../docs/zh-CN/architecture/team-protocol.md) · 云配对和团队连接共用自动选路。`activeOrigin` 返回实际连接地址。团队会话只使用本机确认的线路和成员自己的设备密钥。`createTeamServiceClient` 支持服务密钥或异步凭据提供函数。每次请求只取一次凭据，用于账号认证与设备证明。调用方需将凭据提供函数绑定到可信签发方。`generateTeamDevice` 与 `createTeamConnection` 负责 Host 直连会话、受限读取与收据恢复。团队连接的 `workspaceFiles`、`workspaceChanges` 和 `workspaceDiff` 通过团队通道复用个人工作台的数据投影。请求前检查当前快照声明的能力。旧版 Host 仍支持逐层读取目录。调用 `writeFile` 时传入读取到的版本，保存中断后可通过 `fileReceipt` 查询结果。共享附件通过同一连接的 `uploadAttachment` 和 `readAttachment` 上传和读取。

工作台通过 `observeAssetCreation` 在创建资料库条目、工作区或伙伴前记录本地账号范围。与请求匹配的成功回执提供新编号。主机不会接收云登录信息。记录归属失败时保留原回执。可选的 `HostState.libraryIndex` 索引随资料库投影及其顺序更新，便于先筛选编号与修订再读取条目。处理范围包含工作区登记、批量新增、原生导入、技能安装及已核对的资料库编辑。中断时客户端在内存中保留至多 64 条原命令引用以供回执恢复。注销观察器后不再恢复这些归属记录。

`ComputerStatus.startupBlocker` 为可选字段。Computer 不可用时，Linux 主机可以返回 `no-display`（无桌面会话）或 `disabled`（关闭自动启动）。旧版主机会省略该字段，保留原有的重连行为。客户端可根据可选的 `ComputerStatus.starting` 标记复查启动进度，无需再次请求启动。

Web 与移动端在持有本地存储写锁时调用 `mergeHostBinding`，传入当前文档、主机编号、本页面上次读取的记录和拟写入记录。省略拟写入记录只移除已核对的那台主机。遇到 `host_connections_changed` 时，先重新加载设备列表，再核对变更。其他写入必须保留 `pendingCloudClaims`。

实时画面显示首帧后，客户端通过 `overlay.viewer` 订阅引导标记。使用 HTTP 流时，SDK 通过 Host 响应头 `x-ramulus-viewer-id` 将订阅绑定到该画面流，按顺序发送显示和隐藏事件。流关闭后订阅失效。旧版 Host 未返回该响应头时，SDK 会跳过订阅。

可选的 `HostClient.nativeDevices` 接口提供设备列表、二进制画面、限量日志和类型化操作。提交中断时使用原实例与命令标识调用 `result` 查询结果，不自动重试输入。传入同一台设备的上一帧 Blob 后，若画面无变化，Host 可返回 204。客户端以弱引用跟踪摘要并复用传入的 Blob。仅当 `simulatorInput` 为 `axe` 时开启模拟器输入。点击和滑动携带当前画面的原始像素尺寸，由 Host 换算坐标。

`nativeDevices.list()` 通过 `?apple=1` 请求扩展设备清单，旧版客户端仍只收到原有设备类型。旧版 Host 可以省略 `apple`。提供 `simCreate` 操作前先检查 `apple.runtimes`。对于 Apple 真机，仅当用户主动截图且 `device.apple.capture` 为真时才发起单次 `screen` 请求。通过 `apps` 获取开发应用列表，通过 `perform` 提交 `launch` 或 `uninstall`。

当 Host 声明 `androidVideo` 且已核实 AVD 名称时，`nativeDevices.video(id, avd, signal)` 返回带采集时间和方向的编码画面。每张画面使用可单独转移的缓冲区。若一次读取的缓冲区只包含一个完整包，SDK 会直接交给解码器，省去额外的画面缓冲区分配。已接通的视频响应在发出任何字节之前就结束时，SDK 会报告 `DeviceVideoEmptyStream`。数据包截断和头部格式错误仍按协议错误处理。若已接通的视频流在启动后 6.5 秒内仍未收到完整的首个关键帧，SDK 会报告 `DeviceVideoKeyframeTimeout`。调用方主动取消时保留原始原因。SDK 在 60 秒租约到期前发起新的授权读取。原视频流持续播放，直到新流收到完整关键帧。续期被拒绝时立即停止播放。静止画面重复发送的关键帧不计入网络延迟。暂停时取消迭代。解码器不可用或连接出现积压时回退到图像预览。访问被拒绝时立即清空画面。

Host 声明 `androidPreview` 时，可迭代 `nativeDevices.preview(id, signal)` 获取 Android 画面。返回同一 Blob 表示画面没有变化。SDK 收到正常续期标记后重新读取，遇到中断或格式错误则报错。隐藏视图时中止信号，保留 `screen` 作为回退路径。开启省流量模式或自动模式检测到弱网时，迭代会结束，播放中切换也会生效。此时改用截图读取。仅当 Host 声明 `androidContact` 时才发送连续触点操作。

使用可选的 `nativeDevices` 方法前检查清单能力。`artwork` 可能没有图片。调用 `files`、`download` 和 `upload` 时使用已核实的 Android 传输标识和 AVD。SDK 按 ETag 中的 SHA-256 校验下载的 Blob。取消上传时用原操作标识调用 `cancelUpload`，上传中断后用 `result` 核对结果。通过 `perform` 提交虚拟设备操作，刷新清单后再选择新目标。

设备清单提供 `management` 能力时，可通过可选方法 `nativeDevices.apps` 查询用户安装的应用标识。应用与模拟器操作使用 `perform`。Android 的 `installApk` 通过多部分表单发送原始操作标识、设备 ID 和单个文件。上传中断后用原始回执查询结果，避免重复发送文件。

应用详情缺失时使用应用标识。仅在 Host 声明 `apkLaunch` 能力时向 `installApk` 传递 `open: true`。即使 `opened` 为假，安装仍可成功。发送方向键、向前删除或粘贴设备剪贴板命令前，先检查 `androidKeyboard`。

Host 声明 `androidSnapshots` 能力时，调用 `nativeDevices.snapshots(id, avd, signal)` 查询已核实且正在运行的模拟器。通过 `perform` 发送 `snapshot` 操作，指定 `save`、`load` 或 `delete`。恢复后应刷新设备清单，因为 Android 连接可能发生变化。

管理会话通过 `HostClient.getNativeCliTools` 获取类型化的 `NativeCliReport`。调用方可区分方法缺失、旧版 Host（404）和权限不足（403）。

SDK 通过 `GET /api/system/doctor?catalog=2` 获取含 jq 的运行时诊断，通过 `GET /api/system/cli/native?catalog=2` 获取外部工具列表。旧版 Host 可以返回原有清单。仅在响应声明 `batchInstall` 时提供批量安装。旧版 Host 仍可使用已有单项计划和官方指南。响应丢失时通过原有标识查询 `nativeDevices.result`，结果不明时先重新检测再决定是否重试。

[AI 账号中心](../../docs/zh-CN/product/ai-account-center.md)按主机和授权隔离缓存观测。经复核的绑定和账号池变更将结果保存在原始命令回执中。其他账号写入还可能需要回读资源。

[受信设备管理](../../docs/zh-CN/architecture/remote-device-access.md) — 配对设备通过目标主机的 `deviceGrant` 和 `deviceManagement` 操作，结果不明时按回执编号与索引核对。本机机主通过 `deviceAccess.reviewManagement` 处理登记请求。

本机操作者可在支持 `turn-end-v1` 时调用 `plugins.reviewTurnHook` 和 `plugins.turnHooks`。若 Agent、资源库条件、工作区、动作、输入或上限变化，SDK 拒绝复核结果。用 `plugin.hook.approve` 确认展示的摘要，用 `plugin.hook.revoke` 撤销返回的授权。重启后重新读取当前状态。

本机操作者连接声明 `schedule-success-v1` 时，先调用 `plugins.reviewAutomation(workspaceId, request)` 并展示结果，再提交 `plugin.automation.approve`。句柄仅保留在内存中。响应丢失时，使用原命令 ID 找回回执。通过 `plugins.automations(workspaceId)` 查看当前状态、剩余次数和最近的运行 ID。回执记录过去的决定，Host 重启后需重新读取列表。

通过 `plugins.upload` 以 `application/octet-stream` 发送单份 UTF-8 源文件，上限 256 KiB。计算文件摘要时保留字节顺序标记和换行。浏览器上传依赖同源配对和支持二进制草稿上传的 Host，旧 Host 可能拒绝。会话失效后插件与编辑信号都会终止。重新配对后获取新的编辑基准，再次请求安装确认。安装 ID 只按返回值使用。

用 `previewRevision` 和 `previewDigest` 标识最近一次成功构建。构建中或检查失败时，当前修订可能更新。私有 `textTrial` 请求不进入持久命令或投影缓存，输入和结果仅保留在当前视图中。从草稿的 `textActions` 中选择 `actionId`，按该动作的 `maxBytes` 检查输入的 UTF-8 字节数。各动作分别保留输入。`previewAction` 标明默认样例动作。

`describe` 分别返回声明能力与可用后续操作。可用性本身不授予权限。

通过 `HostClient.plugins` 访问 [PluginClient](src/plugin-client.ts)。打开目录前先协商支持范围。用 `command(workspaceId, type, input, signal?, commandId?)` 发送类型化插件变更。SDK 会在发请求前校验完整命令。未指定时它生成一个命令标识，并原样返回 Host 回执。传入已有标识只用于恢复同一个意图和参数。被拒回执中的错误码和消息会保留，界面可以据此恢复。响应丢失时必须使用同一命令标识通过 `getReceipt` 找回，不能重放命令。找不到回执时返回 `null`，结果继续保持未确认。重连时向 `events` 传入最近已应用的插件事件序号。游标重置时重新获取经授权的目录与游标。未指定调用方取消信号的并发目录查询共享在途请求。清理认证范围会中止读取和订阅。SDK 不将插件预览、私有源码或授权决定写入持久缓存。

使用 `web-program` 时，只在操作者打开符合条件的样例时调用 `plugins.pageProgram(workspaceId, frame, signal)`。SDK 将当前帧的 `instance` 作为 `runId`，连同该帧的 `generation` 和 `revision` 发往 `GET /api/plugins/sources/page`。返回的代码仅在当前视图的内存中使用，不进入投影或持久化存储。受限构建会在本地拒绝调用。

受限客户端在展示前校验内置排行帧。如果收到夹带交互页面的帧，旧控件身份立即失效。私人源码、同步与投稿操作保持关闭。Nightly 直装 APK 还会校验[共享面板帧](../core/src/plugins/remote-views.ts)，拒绝回调、输入和页面内容。详见[投影测试](src/store-plugin-views.test.ts)。

操作者取消导入预览时，在原会话内调用 `plugins.releaseSource(workspaceId, ticket, signal)`。请求只带票据句柄和源码摘要。已提交的票据留给回执恢复。未释放的票据在 60 秒后过期。受限客户端在本地拒绝此操作。

已保存文件与导入版本不同时，草稿摘要会标注 `modifiedSinceImport`。若替换会丢失本地编辑，必须在用户明确确认后用 `replace.reviewedBaseline` 传递最初导入的摘要。无损更新省略该字段。另存新草稿时省略整个 `replace`。

调用 `plugins.reviewWorkspaceBatch(workspaceId, { runId, rootPath }, signal)` 复核批量变更。响应只保留在内存。人工确认后通过 `plugin.workspace.batch.apply` 提交相同的工作区、运行、句柄和请求摘要。收到接受回执表示开始执行，须查看运行的 `patchStatus` 后才能报告成功。`watchWorkspaceFiles` 只提供失效信号，断线后重新核对选区。

`activity` 返回当前对话视图及构建历史。通过 `conversationDrafts` 选择其他草稿，再以同一 Agent 作用域读取活动。

只有内置排行支持选区和最近已校验画面的布尔开关。调用共享面板时，两条命令路径都要求匹配目录和当前代次。使用 `plugin.invoke`，传入 `actionId: "open"`、`input: {}` 和 `resourceRefs: []`。展示前核对工作区、运行标识、安装标识和代次。受限客户端在推进游标时丢弃私有事件和命令标识。权限变化或游标重置后释放当前视图并刷新目录，由用户手动重开。

Host 将目录、草稿和安全模式变化发给各工作区中符合条件的订阅。每个订阅只收到调用者有权读取的变更。运行结果和授权仍限定在执行工作区内。

同一授权与工作区共用一个[订阅游标](src/plugin-projection.ts)。逐批检查工作区、事件顺序和游标上限。策略变化、安装变化或游标重置会作废该工作区的在途读取，即使传输层忽略取消也不能显示旧响应。断线从最后一次接受的游标恢复，并重新读取快照。订阅被拒绝或连续六次短连接都没有事件时结束订阅，丢弃旧投影。再次取得已授权快照后才能重新订阅。

目录和草稿行中的可选字段 `sourceCredit` 可直接区分副本，无需读取源码。从当前安装详情读取 `actionAccess`，其中列出动作声明的权限，包括可选能力。只有 Host 能批准运行。详情缺失时保留权限未知状态，不能从样例输入推断权限。

非受限客户端通过 `plugins.details` 的 `remoteViews=1` 参数请求可选的 `deviceAccess` 字段。只有本机操作者可用，字段缺失时隐藏共享控件。变更单台设备时，向 `plugin.device.access` 传入工作区和安装标识，以及 `expectedGeneration`、`digest`、`binding`、`deviceId` 和 `enabled`。提交决定后重新读取详情，获取当前授权和绑定值。响应丢失时先恢复原命令回执，再提供下一次变更。安装代次或安全模式修订号变化后需重新确认。

展开安装详情后，按 `PluginDetails.seq` 游标监听变更。源码修订变化或访问权撤销时刷新详情。复制后，核对回执中的新草稿 ID、初始修订号 1 和所选源码摘要。受限移动客户端在发送请求前检查序列化的会话命令，拒绝附带私人插件草稿的请求。

活动安装发生变化并中断 `plugins.draft`、`plugins.details` 或 `plugins.run` 时，非受限客户端可以在原会话内重新查询同一资源一次。SDK 在交付响应前核对工作区和资源标识。并发读取共用这次请求。若同一批事件中还有旧运行过期的通知，仅取消该运行的重查。再次中断、调用方取消、会话变化、游标重置、其他权限事件或安装不再有效都会终止读取。单独的过期通知不会触发重查。SDK 不重放命令。上一代可能返回短暂保留的只读画面，应禁用旧控件并按当前代次刷新。即使原运行成功，收到 `stale_frame` 也需要刷新。

原生插件包列表跟随当前主 Host 的成员安装、更新、停用和移除事件。在最后一个成员事件后等待 120 毫秒，使共享的 `library:plugins` 缓存失效。事件持续到达时最长等待 600 毫秒。普通分配编辑保留列表缓存。独立的原生写入记录按目标跟踪上次投递的修订。

仅当冲突记录包含 `sharedRevision` 时，才通过 `libraryNativeSyncResolve` 调用 `pin_shared_revision`。将原冲突标识交给同一主 Host。确认新状态和对应工作区的投递记录后再显示成功。旧 Host 不提供此操作。

通过 `drafts`、`draftActivity` 和 `revision` 读取私人修订。并发读取只复用尚未结束的请求，最后一个调用者取消时中止请求。`session` 是绑定当前授权的取消信号，触发后需重建订阅。禁止用另一会话的身份重试命令。

Host 支持 `draft-watch` 时，用 `editingBase` 读取可编辑文件表和每批更新前要核对的 Host、数据世代、工作区、草稿及修订。身份变化、编辑权限失效或其他端抢先保存时停止。逐个上传变更文件，再用原基础修订和本批独立命令 ID 提交一次 `plugin.draft.checkpoint`。

客户端通过 `capabilities` 获取当前插件契约。Host 在每次请求中执行渠道和身份限制。会话或代次变化时，在途读取失效。

当 Host 声明 `pi-review` 时，对 `agent.delegate` 动作每次调用 `reviewModel` 都要传入 `delegate: "pi"`。确认前核对审查方身份和预览角色。委派被拒绝后不能自动换成直接模型请求。

调用 [`plugins.details`](src/plugin-client.ts) 时不会访问上游。根据 `authoring.update` 在安装详情中提供手动对比入口。检查社区更新时，用当前索引核对条目、草稿标识和修订号。团队插件用已保存的绑定调用 `prepareDirectory`。作者插件将含完整提交号的固定链接传给 `prepareGithub`。取消或替换对比时，用 `releaseSource` 释放未使用的票据。`plugin.draft.import` 只保存草稿。响应丢失时按原命令 ID 查询回执。

`personalSync` 返回私有对比结果，由人确认具体的 `plugin.sync` 命令。响应丢失时用原命令 ID 查询回执。第一次用 `browse` 请求历史记录时省略 `cursor`。翻页只改返回游标的 `page`，保留 `tip` 和已选的 `commit`。根据 `more` 判断是否还有更早的记录。

用户手动检查时使用 `registry(workspaceId, "refresh")`。上游票据提供 `compareAccess` 时，通过 `compareSource(workspaceId, ref, signal)` 查看源码声明的动作变化。只发送暂存句柄和修订标识。SDK 核对草稿标识、修订号和两个摘要，切换会话时取消未完成的请求。所选动作的权限以安装提案为准。

仅在 Host 提供 `registry-contribution` 且用户明确请求时调用 `registry(workspaceId, "contribution")`，获取生成补丁所需的同版目录。更新时，`readPublishedPlugin` 通过 `reviewPluginRegistry` 核验选中的源码、来源、提交和摘要。读取后释放源码票据，不发起导入命令。

先用 `plugins.registry(workspaceId, "local")` 读取本地索引，再提供联网检查入口。响应含 `page.local` 时，从 `page.local.seq` 加入 `observePlugins`。草稿或权限变化时重新读取本地索引，保留用户明确选择的随附模式。授权会话结束时丢弃私有引用。仅在用户明确选择后请求源码包。

受限构建在[当前会话](src/store-plugin-views.ts)内至多记录 128 个排行控件。开关必须匹配已认证客户端、工作区、运行、代次、修订及事件。新事件使旧回调失效，重置、释放、取消或切换会话都会移除绑定。轮询和事件流过滤无关活动，同时按验证后的游标继续读取。权限变化以工作区失效通知送达，去掉私有资源和命令标识。

协商 `staged-modules` 后，`reviewSelection` 可接收含 `test` 和 `helpers` 的可选 `testTarget`。确认前需展示主文件、测试和 `reviewTest()` 返回的所有辅助模块。旧端可以省略目标，继续使用相邻的 `.test.ts`。源码缓冲不得进入命令日志。

首次 401 会终止当前插件会话，已打开的目录会使用新会话再读一次。持续被拒时仍清除响应缓存和校验信息，视图保持断开，避免循环请求。重新配对、更换 Host 或成功读取受保护的快照、事件流或插件后，下一轮拒绝可再次终止会话。旧请求迟到的 401 不会终止新的插件会话。

Host 进程重启时，插件会话、在途读取、订阅和审批全部失效。仅允许同一授权客户端、Host、数据世代及工作区在内存中保留未保存的编辑文本。再次展示前需要重新核对草稿权限。退出登录、凭据被拒、清理缓存或身份变化同时清除编辑会话。

目录包含改动插槽、文本动作及不可用动作。详情包含最近调用与恢复信息。客户端可通过 `viewNodes` 收窄显示能力。每次调用仍由所选 Host 校验。

使用 `github-draft` 时只在操作者请求后调用 `pullTarget` 和 `reviewPull`。结果未明时设置 `lookupOnly` 并清空标题和正文进行核对。不得持久化比较结果或更换命令 ID 重试 `plugin.pull.create`。

提供 `github-push` 时，只有本机操作者主动请求才调用 `pushTarget` 和 `reviewPush`。比较结果只保留在内存。`plugin.git.push` 仅携带已批准的运行标识、句柄和请求摘要。结果不明时恢复原回执并用 `lookupOnly` 核对远端分支。重连时禁止重新推送。

操作者打开选择器时才调用 `measureTargets(workspaceId, installationId, actionId, signal)`。选项仅在内存中保留至多 30 秒。通过 `plugin.operation.run` 提交所选句柄、动作、安装标识、摘要和代次。再次选择前重新获取列表。插件投影不缓存目标。

使用 `reviewModel` 获取操作人选择的范围、线路列表和最终请求。`plugin.model.send` 仅提交运行 ID、引用和摘要。断线后查询原运行结果。对于 `private-source-bundle`，写文件前校验 `exportSource` 返回的字节。将验证后的源码交给 `prepareSource`，凭返回的票据执行 `plugin.draft.import`。投影不得缓存源码、模型数据或票据。

`hook` 复核由本机操作者决定是否将所选行交给受信系统工具。使用父运行 ID、引用和摘要发送 `plugin.model.process`。在原复核请求的 `transform.hookRunId` 中填入这次返回的运行 ID，其他字段不变，结果仅使用一次。只有最终 `review` 能授权发送给模型。

`@ramulus/client/release-policy` 入口不携带凭据，限制公开策略响应的大小。原生客户端按来源在本地保存通过验签的策略和灰度分组，交接安装前重新验签。参见[跨端发布](../../docs/zh-CN/engineering/releases.md#跨端发布修复)。获取策略时若收到 502、503 或 504，可在原超时期限内重试一次，默认等待 250 毫秒。若响应指定了 `Retry-After`，仅当值为 0 或 1 秒时按指定时间重试。

Node 对等 Host 通过 `RouteFetch.nativeDirect` 复用浏览器的候选交换、Host 身份验证、重试和选路逻辑。适配器负责 ICE 实现，并提供已认证的 Relay 身份用于绑定通道。即使对端收集完毕，本地仍可发送迟到的候选。ICE 停滞至少 3.2 秒且已等待八个参考往返时间后，每分钟最多提前重试一次。验证过的 UDP 中继可以支持这次重试。只有 WebSocket 时，双方还须完成候选交换，拥有同一地址族的映射或公网 IPv6 候选，且至少 2.5 秒没有新增候选。ICE 已接通时保留原协商时限。非流式 GET 或 HEAD 等待响应且多路复用回显也无应答时，SDK 可提前发起备用读取。不同通道的计量状态分别维护。

增量候选交换每次只发一个请求。新候选可以提前唤起空轮询，不能跳过失败退避或 `Retry-After`。权限或实例不符时终止本次直连。若对端声明增量支持却没有返回会话标识，或候选接口返回 404、405、501，先保留初始候选继续尝试。若检查停滞，可在重新验证授权后按同一提前重试额度改用非增量提议。换网或更换连接时重新判断支持情况。单次缺少 STUN 映射时，前台在约 30 秒后再检查一次，连续失败才进入十分钟退避。

应用直连通道必须先通过 Host 签名身份、运行实例和设备授权检查。支持多路复用回显时，SDK 在 100 毫秒后测量一次回显。如果只有初始签名请求超过时延门槛，再等 100 毫秒测量一次回显。此时两次回显都要符合门槛，并用于计算初始往返时间和抖动。等待写请求时如果换上更快的备用路径，时延门槛随之收紧。缺少多路复用回显能力时，仍使用两次签名检查。UDP 对等中继继续要求三次配对回显都通过。

ICE 短暂断开时，备用路径接管新请求，事件流从上次应用的游标恢复。SDK 保留原通道最多六秒，明确失败或关闭时立即释放。正在处理请求的通道回显停滞且备用路径经验证更快时，也可保留原通道。切回前须重新验证签名、速度和待处理写入。单次空闲回显超时可以用一次签名检查确认。后台暂停探测。

`HostSourceSummary.directDiagnostics.stage` 报告持续至少 500 毫秒的直连步骤、超时发生的步骤或通道恢复状态。进度更新不会触发切路。其他 Host 连续 60 秒没有可见标签页和正在观察的 Agent 时，可报告 `idle` 并暂停重试倒计时。`HostDirectory.retryDirect(key)` 只唤醒指定的 Host，重新计算空闲时间，复用正在进行的握手。取消或达到 15 秒协商时限时，调用方无需等待迟到的底层响应。

若双方各自在同一个本地 UDP 端点上都观察到不同的外部映射，SDK 会提前协商可用的 Peer Relay，保留原 ICE 检查，跳过推测性的 3.2 秒重试。隐藏的地址和端口不足以判断映射类型。调用 `notifyNetworkChange()` 或通过 `setNetworkType()` 报告网络切换时，SDK 在 150 毫秒内合并连续通知，清除旧的退避和传输样本。未完成的候选收集会取消，重新拨号前检查授权。在线时先探测使用中的数据通道，已连接的备用 WebSocket 也会独立接受检查。

自动模式下，SDK 可通过备用事件流接收对端的换网提示。仅当前台连接仍在使用原中继且允许穿透时，才可据此提前重试直连，每分钟最多一次。重试前重新验证授权，保留已有中继连接和局域网探测的退避时间。`ObserveOptions.onPathHint` 可观察到该提示，原事件游标保持不变。

自动模式下，原生 Peer Host 可通过 `RouteFetch.peerRelay` 使用目标 Host 公布的 UDP 地址。`peerRelayState()` 单独报告这条路径的状态。验证签名后，三次配对的 Host 回显都必须至少快 20 毫秒且改善 20%。对等 Host 的事件订阅从已应用的序号恢复。完整读取至少 512 KiB 的文件或附件后，SDK 会用实测速度选择重复下载路径。每条连接只在内存保留最多 16 个资源大小和每种传输最近三个样本，60 秒后失效，路由或网络重置时清除。

对于至少 512 KiB 的完整文件预览和附件读取，SDK 还在内存中分别记录每条直连通道最近三次成功的大文件传输。前台自动模式下，如果已连接的非计量 WebSocket 有匹配记录，且其中最慢一次比三次直连读取的中位数至少快 20 毫秒和 20%，下次完整读取可以选择这条 WebSocket。所有样本必须来自相同资源，字节数和 ETag 相同，且距今不到一分钟。不会为了测速而额外下载。条件读取、区间读取、变体请求、手动省流和离线状态不参与此比较。文件选路不会关闭直连通道。换网时清除这些记录。

旧 Host 使用 WebSocket 传输大文件时，SDK 根据已消费字节控制发送端的后续数据量。仅在接收端实际控速、近期没有传输失败且弱网判断来自高延迟或抖动时，前台交互读取最多可使用六个并发名额，避免再次排队。文件请求、后台读取、预取、手动省流及发生丢包的连接仍使用原限制。原调用的取消和超时覆盖主动等待，网络质量采样排除这段等待。

首次读取 1 至 5 MiB 的附件或工作区预览时，已配对并声明 `unmeteredReprDigest` 的 Host 可以在已认证的 WebSocket 区间响应中提供完整文件的 SHA-256 摘要。SDK 等待至少 1.2 秒、六次 Relay 往返和近期相似下载预计耗时的三倍，取其中最大值，再检查传输是否停滞。已有部分数据后确认传输中断时，可立即唤醒同一次续传。摘要缺失、格式错误、实例不一致或内容发生变化时，不用备用数据替换原始响应。旧版 Host 在没有历史校验值时继续原传输。

重复读取时，SDK 可将非计量 WebSocket 完整下载的 SHA-256 摘要与耗时样本一起保存在内存中。再次通过数据通道读取同一版本时，若传输变慢且还有四分之一以上未到达，可在已连接的 WebSocket 上请求一次剩余区间。首次检查会等待近期最慢匹配样本耗时的三倍，且至少一秒。SDK 最多检查四次进度，原传输达到四分之三时取消备用读取。取消请求、进入后台、显式开启低带宽模式或链路计量时不触发。原传输仍可继续。区间、身份、版本和拼接后的完整内容都通过核验后，SDK 才会返回替代的 Blob。两条路径可能短暂传输重叠字节。续传验证成功后，同一通道再次请求同一文件时，30 秒内优先使用已连接的非计量 WebSocket。等待文件响应头期间，SDK 会根据近期的数据通道往返耗时，将普通 GET 分配给耗时相近的非计量 WebSocket。响应头到达后，SDK 根据文件大小和实测延迟重新判断。因延迟主动降级时，原响应最多有 45 秒完成。

浏览器优先尝试直连。双方允许穿透且 Host 声明 `peerRelayIce` 时，浏览器可通过公布的 UDP Relay 尝试第二条 WebRTC 通道。根据 WebSocket 往返时间，直连通常有 450 至 1,200 毫秒的优先窗口。直连失败、两端的映射均随目标变化、候选交换结束仍缺少可匹配的映射或公网 IPv6 地址，或增量信令不可用时，可立即尝试。私网地址必须与 WebSocket 主机一致。切换前同样检查三次回显。中继生效后继续探测直连。直连接管后，旧中继连接最多有 45 秒完成在途响应。停止连接时两条路径会同时关闭。浏览器网速估计变化仅触发限频的健康检查，正常通道保持打开，明确换网时重新发现路径。

`HostStore.subscribeBrowserCursor` 订阅单个浏览器会话中的实时 Agent 操作。Host 目录按会话 ID 的作用域路由到所属 Host。每个客户端存储在内存中保留最后一个位置，新打开的视图可以在剩余停留时间内显示它。页面跳转、交接、控制权变更、会话移除或事件流重置会清除该位置。光标帧不触发状态树更新，不进入持久缓存或历史重放。连接旧版 Host 时，客户端不会收到光标帧。

`openFilePlayback` 从工作区所属的 Host 请求媒体元数据和第一段兼容格式的内容。后续 `readPart` 请求沿用原文件的 ETag 和免费中继的用户确认。接口缺失或无法转码时返回 `null`，调用方可回退到原文件预览。授权失败、版本变化和传输错误会传给调用方。

`createHostDirectoryStore` 可通过 `sharedSse` 在同源窗口之间共享事件流。桌面端为本机和已配对的 Host 启用该选项。通道和 Web Lock 按事件流键、Host 身份、数据代次及授权隔离。尚未确认归属的窗口使用独立事件流。选出的窗口合并关注列表并转发事件，关闭后由其他窗口接管。各客户端独立维护快照、命令回执和草稿。

`NativeSyncStatus.supportsAssignment` 表明 Host 支持原子命令 `library.assign`，旧版 Host 则逐个调用 `library.target`。两种方式都更新本地投影，并通过命令回执核对结果。安装包探测声明支持时，可用 `initialTargets` 为已检查的新技能和角色指定目标。更新保留原有目标。

单项与批量资源库分配使用同一套乐观投影规则。已匹配的目标保留固定修订并复用原对象。收到更新的 Host 修订后，旧修订上的待处理变更不会覆盖新状态。可选方法 `librarySkillStorage()` 从当前 Host 读取仅本机操作者可见的快照统计。旧版 Host 可能不支持此接口。

客户端根据资源库事件刷新相应类型的目录。托管技能可能遮盖或重新露出同名内置技能时，以及内置技能变更时，会刷新内置列表。调整现有托管技能的分配会保留进行中的内置列表读取。若删除事件先于延迟加载的资源库快照到达，条目类型尚未确定，客户端会刷新技能、角色和套件三个目录。

手动写入项目文件时，先用工作区、文件和执行器调用 `libraryAgentFilesPreviewBlock`，再把返回的版本交给 `libraryAgentFilesWriteBlock`。遇到 HTTP 409 时重新加载预览并请用户再次确认。缺少预览接口的 Host 需要升级后才能使用此流程。

Host 目录在工作区和工作树列表中为 `linkedAgentId` 加上来源前缀。发送 `worktree.linkAgent` 时，目录将工作区与 Agent 标识转换为目标 Host 的本地标识。旧版 Host 可省略该字段。

Host 目录根据条目所属的 Host 路由 Library 命令，包括 `library.editBatch` 和 `library.removeBatch` 中的嵌套列表。目录转换修订号映射键，拒绝跨 Host 混选。乐观更新通过 Host 事件和回执核对。

调用 `libraryProjectMcpPreview` 时传入支持的执行器及最多 200 个已保存条目的修订号。所属 Host 返回安全片段、目标文件、变量名和跳过项。执行 `library.switchInstructionSet` 前先调用 `libraryInstructionSetPreview`。版本失效时须重新核对。两种预览都不会应用改动。

Android 原生客户端通过 `withLocalNetworkAccess` 在私网短码领取和局域网 Host 身份验证前检查权限。等待系统授权不占用这些请求的网络超时，其他已授权路径仍可并行尝试。HTTP 和 SSE 沿用原有传输。仅当前已验证的私网 LAN 地址可在该客户端使用同源明文 WebSocket。HTTPS 仍使用 WSS，Web 和 iOS 沿用原有策略。

使用 `defaultRouteFetch` 的已配对前台会话在自动模式下可将应用请求与 SSE 从 Relay 切换到已验证的 WebRTC 数据通道。双方默认允许打洞。`directory.setNatTraversal(key, false)` 可为单个 Host 关闭打洞，并保留 LAN 和 Tailscale 自动选路。手动选择 Relay 也会跳过打洞。授权路径仍是 `relay`，`HostSourceSummary.directState` 标记验证中、重试中、不可用或已直连。SDK 在切换前验证双方 Noise 身份、Host 签名、数据代次、运行实例和授权。普通读取在收到响应头前失败可重试一次，命令仍以原 ID 恢复回执。参见[Relay 路由](../../docs/zh-CN/architecture/relay-modernization.md)。

本机回环操作端通过 `localCloudAccess` 获取同一次桌面登录的访问凭据。本地持久化的 `hostManaged` 标记防止将原始登录凭据再次用于直接向云端续期。独立登录的浏览器和移动端仍分别续期。

**尚未发布的账号生命周期更新所需的云端 SDK 迁移**

一键配对至少需要六参数版 `claimCloudHost` 接口。原来传入三至五个参数的调用（包括 `claimCloudHost(entry, accessToken, deviceName)`）可按下例迁移。使用默认传输或不传取消信号时，在相应位置传入 `undefined`。JavaScript 调用方缺少 `CloudClaimStorage` 时会在探测前收到 `cloud_claim_storage_required`。

```ts
const storage: CloudClaimStorage = {
  read: () => registry.read(),
  update: async (change) => {
    await registry.update((current) => ({
      ...current,
      pendingCloudClaims: change(current.pendingCloudClaims ?? []),
    }));
  },
  commit: (binding) => directory.add(binding, true),
};

const binding = await claimCloudHost(entry, accessToken, deviceName, undefined, undefined, storage);
```

三个方法须使用同一份持久化设备登记表。`registry.update` 须在各窗口间串行执行，并读取最新文档。`directory.add` 应在绑定落盘后才返回。待处理配对与设备凭据一起保存，不进入目录树、日志或导出。浏览器客户端在配对或续期前须用 `saveStoredCloudSession` 保存当前登录。Host 对等组网适配器自行核验并传入所属账号。若旧登录的续期归属不明，请重新登录后再续期。

遇到 `CloudClaimNotIssuedError` 时可经用户确认调用 `end()`。用户再次选择「一键连接」才能重新开始。遇到 `cloud_claim_pending` 时保留原文档，等用户再次选择「一键连接」后调用同一接口核对原设备。旧版 Host 缺少拒绝凭证时，结果仍待核对。授权过期、撤销或不匹配时，请申请新邀请。恢复前升级两端，回退期间完整保留凭据登记表。

绑定和解绑时，将核对过的 Host 状态中的 `(await client.getCloudAccount()).binding` 作为 `expectedBinding` 传入。两个组网方法均用最后一个参数传入该值。按账号读取目录时用 `listCloudAccountHosts(signal, binding)`。旧式无校验参数的读取会列出 Host 当前账号的目录。若状态缺少绑定校验信息，请升级 Host 后再修改。绑定变化或 Host 重启后，刷新状态并重新核对。

连接和已认证的复查会按当前设备授权校验 Host 签名的 Tailscale HTTPS 地址。目录先保存变更再探测，保留手动选路偏好，地址不可达时仍可使用 Relay。`RemoteHostBinding.syncedTailscaleOrigin` 区分自动同步和邀请中手动指定的地址，防止延迟的云端目录覆盖同步结果。

目录只接受已配对 Host 签名且当前设备授权允许的局域网地址更新。更新先保存，再探测新地址。云端心跳漏报局域网时，保留已保存的地址。在 Wi-Fi 下使用自动模式时，客户端会对新的私有局域网地址进行两次验证，确认是同一个正在运行的 Host 实例后，再从正常的 Tailscale 或 Relay 连接切换过去。地址不可达时保留原连接，手动指定的路径保持不变。

通过 `directory.clientForHost(key)?.maintenance` 维护[指定的 Host](../../docs/zh-CN/architecture/host-continuity.md#web-维护-host)。保留原 Host 身份、数据纪元和授权。确认响应丢失后，使用预览 ID 调用 `maintenance({ type: "status", id })`。禁止向其他路径或默认 Host 重放写请求。旧 Host 可能拒绝此接口或未实现它。

`dispatchPushNotification` 测试推送时不会发送邮件。任务邮件只发往已验证的邮箱，且须当前套餐支持、账号持有人已主动开启。

更新 Companion 抠图时，`uploadAvatar` 可携带当前 `sourceAssetId`，只发送 `thumb` 文件。使用常规配置命令应用返回的新素材。冲突表示当前头像已经变化，继续编辑前请重新读取。

Host 目录在工作区树、Agent 详情和会话读取中，为当前会话、已保存会话、待切换和待分叉会话引用里的执行器标识加上来源前缀。原生会话 ID 保留运行时提供的原值。导入带前缀的引用时，客户端先核对来源是否与目标工作区的 Host 一致，再发送本机执行器标识。历史摘要保留 Host ID 和本机执行器标识，供跨 Host 筛选使用。

移动外壳可为 `createHostDirectoryStore` 注册 `beforeRemoteCommand`。SDK 在远程命令发出前提供当前投影与命令参数，离线 Companion 发件箱重试也会经过检查。拒绝或等待期间连接被替换会阻止本次命令。查询和文件上传使用独立接口。

`sendCompanionOutbox` 支持可选的上传准备步骤。每个会话即时展示待发消息并按提交顺序发送。本地文件预览和未完成的上传只保留在当前存储实例中。准备完成后，持久发件箱接收附件引用。确认拒绝后，手动重发使用新的命令 ID。结果未知时需要先核对回执。

`HostClient` 与 `HostDirectory` 暴露了 `createFileStreamTicket`、`createAttachmentStreamTicket`、`probeFilePreview`、`probeAttachment`、`readFilePreviewRange`、`readAttachmentRange`、`companion.artifactRange`、`readFileThumbnail`（支持 ETag `304` 复用）、`HostStore.isLocalResource` 与 `HostStore.routeKindForResource`，使视频、音频和 PDF 查看器可以直接通过 HTTP Range `206` 流式读取，而无需将大体积 Blob 缓冲进 32 MiB 的 `ResourceCache`（经由 Relay 时 PDF 也可按需进行 Range `206` 分片流式加载，旧版 Host 平滑回退为 Blob 读取）；本地回环 Host 直接提供原始无损的 Workspace/附件图片，远程 Host 则按需获取适配 DPR 的缩略图。

没有直连流票据时，`openFileDownload` 读取一次元数据，返回原件大小和可读流。每次按需请求最多 4 MiB。SDK 校验文件版本、字节范围和长度后才返回该段数据。取消读取会中止进行中的请求。复制到剪贴板等需要完整缓冲原件的操作可向 `readFilePreview` 传入 `{ download: true }`，上限为 100 MiB。旧版 Host 可能需要直连票据才能下载压缩包。

下载 GenUI 归档音视频时，`createGenuiAssetDownloadTicket` 请求直连下载票据。通过 Relay 或连接旧版 Host 时，`openGenuiAssetDownload` 分段读取原件。两种方式均通过卡片所属的 Host 访问资源。

两个下载接口都可以在返回值中提供可选的 `readChunk(offset, signal)`。调用方可用它替代 `body`，从上一次已确认的字节偏移继续读取同一版本，每次最多读取 1 MiB。每次读取都校验 ETag、范围和长度。原文件变化后，调用方必须丢弃已读部分。

`agent.commands.updated` 事件仅更新对应会话或草稿。命令缓存按 Host、工作区、执行器和 Agent 标识区分。原生线程、执行器或认证变化后，原目录失效。并发读取复用同一请求。冷启动探测的时限为 60 秒，支持取消。

实时存储将最新的 Agent 报告与显式任务指派引用维持为投影视图。查询历史交接请使用 `listReports({ reportId })`，历史筛选可使用报告列表过滤参数，或通过 `snapshot(signal, { reports: "all" })` 在同一 Host 序列号上读取全部可见历史。默认快照与完整快照使用各自独立的条件缓存条目。实时存储会在收到引用旧报告的新交接时，结合当前已授权的 Host 快照进行对账。

语音客户端同时声明 `VOICE_VOCABULARY_ACCEPT`、`VOICE_KOKORO_ACCEPT` 和 `VOICE_CATALOG_ACCEPT`。客户端复用 Host 已声明的词表能力，必要时在首次写入扩展词表前查询状态。旧版 Host 仍可编辑最多 48 个不含别名的词条，每条最多 48 个字符。合成请求不指定 `modelId` 和 `speakerId` 时使用 Host 的语言默认值。

语音 API 负责管理 Host 上用于本地离线语音转文字（`transcribeVoiceAudio`）、音频附件提取与朗读合成的模型。对于 Qwen 朗读播放，`streamQwenSpeech` 会在首个音频包到达时立即 resolve，并支持在读取响应体期间取消。文件消费者可使用 `synthesizeVoiceSpeech` 获取完整的 WAV 文件。

连接兼容的 Host 时，`prepareVoiceDictation` 在识别器就绪后返回 true。客户端使用同一个 Host 连接通过 `transcribeVoiceAudio` 发送预览与定稿用的 WAV 片段。准备失败时仍可提交完整录音。

直连听写时，`previewVoiceDictation` 为每个语句使用独立的会话标识，按序发送增量音频。主机返回可替换的预览文字。所选模型完成定稿前需保留原录音。经 Relay 朗读时可请求 `preferCompact`，并按返回的媒体类型播放。获取文件的调用方仍能获得原始格式。

Client SDK：类型化 HTTP/SSE 传输层、直连与 Relay 连接、命令发送、读模型与投影、统一 `ResourceCache`、本地优先 IndexedDB v2 缓存、`ConnectionMonitor` 以及回执匹配。

E2EE 同步引擎支持按安装隔离的 Nightly 授权、按分类筛选并使用独立游标拉取、只读首次同步、单独授权推送，以及绑定确切远端版本的冲突确认。传入 `distribution: "nightly"` 后，`createCloudClient` 使用 `/v1/nightly/sync` 和 `/v1/nightly/billing/status`。服务器不支持时，客户端不会回退到 Stable/Beta 同步库。Nightly 默认暂停，重启后保留加密的冲突记录，获得上传授权后才会发送更改或删除标记。

Nightly 读取偏好和条件写入时会固定所选 Host。带 `baseRevision` 的 PATCH 不会降级为无条件 PUT。版本过期时返回 `409 preferences_changed`。加密同步的调用方可在每次拉取、上传和冲突重试前重新检查授权。

工作台按 Host、数据代次与授权缓存 `getUsageQuotas` 的结果 30 秒。普通额度和用量汇总读取按客户端、授权和完整查询参数共享在途请求。每个调用方可独立取消等待，最后一方取消时才会停止底层请求。解析绑定、预览变更、发现账号或预览导入保留该请求。主动刷新、写入或清除缓存会结束共享，失败后可立即重试。

账号页可随授权范围内的离线树保留最多 256 条展示记录。SDK 保存执行器、符合条件的短档案别名、可比较时的剩余百分比和原观测时间。记录不含账号标识、路由、凭据、管理操作或原始报错，沿用树的过期和清理规则。重连时以主机返回的状态替换离线展示，账号变化时使其失效。`readBindingConflict` 只接受支持的比较字段，遇到无法识别的错误明细时不返回比较结果。

额度读取本身可能产生标记为 `quotaObservation` 的事件。SDK 仅保留响应头 `x-ramulus-seq` 已覆盖该事件的结果。登录、绑定、凭据或无标记的变更仍使相关额度失效。事件游标断档后，重新同步时丢弃该来源的额度、凭据库状态和用量汇总，防止迟到的旧读取写回。

客户端收到登录或配置变化后，新的额度读取与含额度的汇总请求不再复用变更前的请求。原调用方仍可完成读取。多个状态仓库共享同一客户端时，同一个变更事件只重置一次请求合并。指定 `includeQuotas: false` 的汇总仍可复用在途请求。

`getUsageSummary({ includeQuotas: false })` 请求汇总时无需等待账号探测。旧版 Host 仍可能返回额度。收到带用量的轮次结束事件时，客户端会将该 Host 各时间范围和来源的缓存汇总标记为过期。

本包本身不执行授权写入操作。

Workspace 文件索引失效事件可能携带发生变更的 Workspace 相对路径。文件树会定向刷新受影响的目录列表；当文件监听器确认文件不存在或回报其大小时，持有匹配列表行的订阅方可复用这些行。不带路径范围的文件系统事件则会请求全 Workspace 重新校验。

会话消费者可向 `listAgentCheckpoints(agentId, signal, range)` 传入闭区间的回合索引范围。同一事件流上的焦点变更会串行化发送，避免快速切换标签页后 Host 仍停留在旧的可见集合订阅上。

- 入口：`src/index.ts`
- Workspace 依赖：`@ramulus/core`、`@ramulus/relay-transport`

CLI 入口可通过 `@ramulus/client/host-client` 与 `@ramulus/client/remote-host` 加载传输层，而无需引入 Workbench 投影。`@ramulus/client/errors` 导出与主入口一致的请求与回执错误类型。

历史分页会为每个参与的 Host 记录原生游标和已消费前缀，从而让目录层能够跨 Host 合并部分消费的分页。每个 Host 的资源缓存会按操作保留两页相邻在线分页 1 分钟，并在历史索引更新或授权失效时清除。

Host 目录会为每个已授权来源组合一个独立存储，并将共享同一 `Project.groupKey` 或 Git `repoKey` 的跨 Host Workspace 聚合为 `CompositeProject` 投影。每个 Workspace、Agent、执行器、Plan、Worktree、编排对象（assignment、report、cross-question、graph）、终端以及 Computer 会话引用都会路由至其所属来源，并清晰隔离返回的标识符。每个条目的投影与顶层目录的 `compose()` 会对所有切片进行记忆化缓存（并通过 WeakMap 缓存单个投影回合与条目），使流式 `item.delta` 更新仅变更当前活跃会话条目，不会对无关切片造成引用抖动。自动化的非会话切片 diff 驱动 `subscribeTree`，而动态 `subscribeWorkspaceFilesInvalidated`、统一 `resources` 转发、本地 + 远程 `recheck()`、共享 `mediaScheduler` 与 `dispose()` 保证在动态增删 Host 时生命周期管理无泄漏。

`createHostClient` 支持操作者 Bearer 令牌（`token` 或带单飞缓存的 `getToken()`，遇到 `401` 或 `x-ramulus-instance-id` 变化时自动失效，仅对 GET 和 HEAD 刷新后重试一次，事件流握手沿用原游标。写入被拒时清除旧令牌，不重复提交请求。写入结果通过原命令回执核对。同一来源的并发复查共享任务，旧来源不能为其他授权提供回执）、用于 Pinned Agent Mode 的 `agentToken`（`Authorization: Ramulus-Agent <token>`）以及 `Ramulus-Device` 凭据。标准读请求默认带有 30 秒有界超时，同时遵守调用方传入的 `AbortSignal`。`HostClient` 提供以下类型化读取接口：`workspaceTree`（带按客户端的 ETag/`If-None-Match` `304` 缓存）、内置 Skill（`listSkills`、`getSkill`）、Worktree 家族与冲突预检（`workspaceWorktrees`、`worktreeDiff`、`worktreeCheckConflicts`）、Agent 自上下文（`agentContext`）、编排图投影（`graphDag`、`graphTree`、`graphLineage`、`graphImpact`）、Host 槽位容量（`capacity`）、Peer Host（`peerHosts`）、Library 修订历史（`libraryRevisions`）、按 Host 路由的便携用户偏好（`getPreferences`、`updatePreferences`、`patchPreferences`）以及 Host 权威的断线自动恢复策略（`getAutoResumeSettings`、`updateAutoResumeSettings`）、Host 权限偏好（`getPermissionSettings`、`updatePermissionSettings`、`HostState.permissionSettingsByHost`）；同时为 `assignment.*`、`report.created`、`crossQuestion.*`、`worktreeOp.upserted`、`peer.upserted`、`peer.removed`、`computer.*`、`vault.updated`、`profiles.updated`、`bindings.updated`、`pools.updated`（`HostState.accountPools`、`HostClient.profiles.discover`/`previewImport`/`import` 与 `HostClient.pools.list`/`create`/`update`/`remove`/`probe`/`clearCooldown`）、`preferences.updated`（`HostState.userPreferences` / `userPreferencesByHost`）与 `host.autoResume.updated`（`HostState.autoResumeSettings` / `autoResumeSettingsByHost`）维护持久化事件投影。

设备传输层会为初始连接与故障切换对已配置的 LAN、Tailscale 与 Relay 路由排序（在蜂窝网络下优先尝试 Tailscale 与自定义公网 HTTPS，其次 Relay，同时保留私有局域网作为回退路径），并在选定路径前校验签名后的 Host 身份与有效设备授权。事件流建立使用按路由类型区分的超时（私有 LAN 2.5 秒、Tailscale 5 秒、自定义公网 HTTPS 6 秒、Relay 8 秒）。流打开后由心跳看门狗监控存活状态，单次瞬态非流式 HTTP 错误不会直接打断刚收到心跳的活跃 SSE 连接。路由切换时观察流会从同一持久化游标继续。干净的 SSE EOF 不会取消该路由的重连资格。失败的 Relay 传输工厂会被驱逐，以便重试能够恢复。自动重检会并发探测优先级更高的路径。上次使用的 Relay 可与符合条件的直连地址同时开始，仍给直连保留 120 毫秒的优先窗口。同等级 Relay 的新鲜成功 RTT 样本会保存在设备本地六小时，仅用作初始排序提示。实时探测和失败处理仍决定最终工作路由。前台连接可用时，自动切换需要连续两次验证同一首选地址和 Host 实例。在已知的 Wi-Fi 网络中，私有局域网地址首次响应不超过 80 毫秒时，350 毫秒后复核，其他情况下间隔 1.5 秒。若仍有写请求在等待响应头，切换会推迟至收到响应头。候选探测失败或网络变化会清空确认状态。当前路由失效时，已验证的替代路由可立即接管。显式指定的路由选择会严格尊重所选路由类型，路径诊断可检查全部可用路由。丢失响应的请求会保留原始 ID 以支持回执恢复。

自动模式下，页面可见时客户端通过一个独立于 Relay 延迟测量的定时器检查优先级更高的局域网、公网 HTTPS 和 Tailscale 地址。探测失败本身不会唤醒 Relay。蜂窝网络上，即使曾经用过某个热点地址，私有局域网也仅作为最后的备用路径。选路竞争中被中止的探测在 1.5 秒后重试。首次探测失败后依次等待 2、8、30、60 秒，刚刚断开的已用路径至少等待 15 秒。直连地址在使用后的五分钟内再次探测失败时，前台客户端会把后续探测的等待时间限制在五秒以内。手动开启省流模式或局域网权限被拒时跳过这项加速。探测成功仍需复核。针对单个 Host 的定时检查也遵守所选路由模式和冷却时间。切换网络接口时取消旧探测。一秒内来自应用外壳的重复检查会保留新网络上的确认进度。

扣除 Host 上报的处理时间后，若私有局域网在十秒内连续三次读取各耗时至少 300 毫秒，可触发与 Tailscale 的比较，每 30 秒最多一次。两轮测量都要确认局域网延迟至少 300 毫秒，且 Tailscale 至少快 20 毫秒及三分之一。若局域网仍慢到同一程度，就不会因默认优先级而立刻切回。手动指定路由或开启省流模式时跳过这项比较。

用户给在线 Host 切换线路时，SDK 在验证新地址期间保留原线路。新地址须通过 Host 身份、数据代次、运行实例和设备授权校验。各 Host 独立探测，验证或偏好保存失败时保留当前连接。在自动模式和当前线路之间切换时复用连接。切换成功后，事件流从当前游标续订。尚未收到响应头就因切换取消的普通 GET 或 HEAD 最多重试一次。切换会等待已发出的写请求返回响应头，不会重放写操作。详见[中继路由](../../docs/zh-CN/architecture/relay-modernization.md)和 [Viewer 切换](../../docs/zh-CN/architecture/viewer-streaming.md)。

首次选路时，不同区域的 Relay 可在 120 毫秒宽限期内竞争，只采用胜出路径携带的首个快照。各区域的延迟记录分别在六小时后失效。自动模式下没有已验证的数据通道时，SDK 每轮前台比较会轮流检查一个可用的候选区域。十秒内连续三次慢读取可提前触发比较，每 30 秒最多提前触发一次。双方间隔至少 1.5 秒做两轮签名探测，最后再做一轮到 Host 的配对回显。每轮都须至少节省 20 毫秒，并缩短三分之一的往返时间。旧版 Host 用第三轮签名探测代替回显。切换后 30 秒内不再主动换区，在途响应最多有 45 秒完成。闲置候选停止保活，八秒内没有复用就关闭。

Relay 延迟从向已认证的 Mux 提交请求开始，计至收到 Host 响应头，包含排队和 Host 处理时间。WebSocket 与 Noise 建连耗时计入启动总耗时，单独评估。若首读达到 300 毫秒，前台客户端安排 1.5 秒后的复查，也可复用更快的近期响应。直连后，读数来自该通道的签名探测。

如果由快照或事件流读取触发选路，SDK 会在 Relay 握手完成时复查其他候选路径。只有在仅剩这一条 Relay 路径时，才把首次读取与身份验证合并。只有签名、挑战、Host 身份和设备授权均有效才使用响应。暂时挂起后，空闲的 Relay 连接最多保留 60 秒，期间不发心跳。恢复时重新验证，若连接失去响应，只在新连接上重试一次验证或合并的只读请求。断开、切换网络或凭据失效会释放保留的连接。

首次响应时间变化以差值的四分之一计入抖动估计，限制单次排队对并发量的影响。即使在正常网络下，预取也会给交互留出至少一个读取名额。同源网页与事件流、焦点更新共用浏览器连接池，因此最多同时放行两个预取请求。网络波动、弱网或启用省流时，其他后台读取也遵守这项限制。弱网下后台任务无法占满两个名额。排队时间计入请求时限，测量传输延迟时排除排队时间。预取出队后会再次检查是否应推迟。其他请求的响应或事件会推迟局域网存活检查。若流量恢复平静后仍有读取在等待，共用的计时器会再次检查线路。

选择明文 HTTP 局域网地址时，SDK 会先发送不带设备凭据的挑战，校验已固定的 Host 身份。切换网络后，并发请求会共用一次新的挑战，再使用原地址。登录门户或占用旧地址的其他设备无法撤销配对。已验证身份的 Host 拒绝授权时，客户端仍会停止访问。

普通读取等待响应头达到 1.5 秒且期间没有新数据时，有其他获准路由的前台客户端会共用一次存活检查。当 Wi-Fi 停滞或切到蜂窝网络后原局域网失联时，低延迟连接再等 650 毫秒即可开始验证备用路径。向私有 HTTP 地址发送凭据前仍需通过新的身份挑战。若所有备用路径均失败，仍在等待的请求可在五秒后共用下一次检查。若 Tailscale、公网 HTTPS 或 Relay 上的探测也停滞，客户端会根据延迟和抖动再等一至四秒，随后开始验证备用路径。在确认备用路径对应同一运行中的 Host 实例及授权前，原路径保持连接。原路径恢复或有写请求等待响应头时，客户端会取消这次切换。只有尚未收到响应头的普通 GET 和 HEAD 能重试一次。事件流健康时，局域网或 Tailscale 上复用的连接失效后，每五秒最多原路重试一次读取。

本地连接校验配置源回显的挑战，在上线、回到前台及约每 30 秒测量，取最近三个有效样本的中位数。配对路由校验 Host 签名和设备授权，最多保留五个热态样本，分别在 3.5 秒和 1.5 秒后复核明显的上升和下降。暂停、隐藏或离线时跳过自动探测。流配置档会依据实际请求的响应时间调整，回环 Host 忽略广域网 `navigator.connection` 提示。免费 Relay 和未上报中继预算的 Host 保持较低的媒体并发，并跳过会话预取。

同源 Web/H5 使用页面源建立经过票据认证的 Browser WebSocket。从申请票据起，1.5 秒内未收到图片或关键帧时，可见的查看器会开始轮询截图。申请票据和新套接字等待首帧的时限各为 10 秒。客户端丢弃迟到的票据，并在 5 秒后重试一次。截图和 HTTP 输入一直可用，直到直连送来图片或关键帧。直连降级期间，短按在松手后立即刷新，长按和拖动也能看到反馈。已出过画面的连接每 3 秒探测一次控制通道。确认支持回显后，若常规心跳失败，客户端改用 HTTP，并在 600 毫秒后尝试恢复套接字。上行失效后，新套接字必须成功回显才会重新接管输入。再次失败时保留 HTTP，等待后续操作触发重试。

触屏查看器可以在手指按下时调用 `prepareInput()` 探测套接字。探测不会发送操作或申请控制租约。收到匹配的回显前，输入只通过 HTTP 发送一次。画面持续更新时，即使未收到回显，也能通过 HTTP 完成手势。若 900 毫秒内既没有新画面也没有回显，查看器会重连。静止页面可能在收到首次输入后才更新，因此查看器通过 `hasPendingInput()` 报告仍在等待控制权或输入回执时，本次探测总时限可延长至三秒。套接字关闭或路由切换时，手势仍会立即中止。直连 HTTP 操作成功后，如果画面停滞，SDK 可以在 180 毫秒后请求一次预览。收到新帧就取消预览，包括正在进行的读取。

Host 声明支持 `controlReceipts` 时，连接上的可选方法 `takeControl()` 和单次 HTTP 输入可接受对应请求的套接字确认。发生暂时性传输错误时，SDK 再等待 180 毫秒。明确拒绝或取消会立即结束等待。确认不会触发重复写入，也不会让未经验证的上行链路恢复接管输入。

若 `ready` 携带 `wheelStream` 标识，SDK 会连续发送累计滚动位置，无需等待回执。确认序号停止推进时，SDK 探测套接字并通过经过认证的 HTTP 发送最新位置。等待时间初始为 180 毫秒，再根据实测回显时间在 80–400 毫秒之间调整。重复发送的探测不参与耗时估算。连续滑动时，若多笔操作尚在传输且回执间隔较短，SDK 会在 100 毫秒内检查进度。估算回执节奏时，SDK 将间隔小于 5 毫秒的回执视作同一组。若连续四次间隔均在 5–40 毫秒之间，且至少还有四个更新的位置尚未确认，等待时间缩短至 67 毫秒。若套接字仍在确认 HTTP 提交的位置，SDK 可在原有 900 毫秒期限内每隔 300 毫秒再次探测。每次 HTTP 提交在收到对应序号的套接字确认或 HTTP 响应后完成。画面静止时，持续收到新的滚动确认也能保持连接，只有匹配的探测回显才能恢复套接字输入。新触摸会等上一笔未确认的位移在原位置处理完毕，再发送下一项操作。旧版 Host 继续使用相对滚动量。临时改用 HTTP 发送输入时，以及原套接字恢复后仍有 HTTP 请求待完成时，`canPipelineWheel` 标志表示可并行提交滚动位置。如果 HTTP 回包丢失，SDK 会多等一个确认周期，只接受原套接字中同一序号的回执，不重发请求。明确拒绝和取消仍然立即生效。`sendInput` 可通过可选的取消信号终止待处理的 HTTP 输入。正在播放的 WebRTC 视频连续 600 毫秒未绘制新帧时，查看器回退到 JPEG。滚动时，若套接字持续收到间隔不超过 100 毫秒的新滚动回执，查看器可在连续 180 毫秒未绘制新帧时提前回退，保持输入连接。

Host 支持 `wheelSamples` 且探测或单笔写入实测至少 75 毫秒时，`canBatchWheel` 允许一次 HTTP 请求携带最多三个连续位置。首笔移动、纠偏和零散移动立即发送，后续移动可在 40 毫秒内合并，等待同一笔最终确认。持续滑动时，若连续十二次确认间隔较短且至少六个位置待确认，进度检查等待时间缩短至 50 毫秒。HTTP 写入成功或收到新的套接字回执时，可在原有期限内每隔 100 毫秒再次探测。只有匹配的回显才能恢复直接输入。HTTP 成功不会延长静默套接字的存活时间。

轮询截图包含可选的 `BrowserStreamFrame.inputExpiresAt`，以客户端本地时钟的 Unix 毫秒时间戳表示，期限为请求发起后 6 秒。连续两次轮询失败会触发 `onReconnecting`，每次中断只通知一次。到期或收到中断通知时，查看器应暂停输入、丢弃待发送的操作，等新画面绘制成功后再恢复。仅收到截图不会延长期限。按画面变化推送的串流可以保持空闲，不设此期限。

路由变更时，客户端也会通过 `onReconnecting` 通知查看器丢弃待发送的输入和旧的解码任务。已经出画的直连套接字断开后，前台查看器在没有套接字可用时将截图失败后的等待上限缩短到 750 毫秒。首次截图成功或 10 秒恢复窗口结束后，恢复常规退避。中继和首次连接的请求节奏保持不变。直连重试失败后，截图首次恢复时可在后台再试一次。用户继续操作时，客户端最多每 30 秒再尝试一次。空闲页面不会定时重连。套接字收到输入拒绝时，通过 `onInputError` 单独报告，保持画面连接且不重放操作。

提供 `onVideoTrack` 的查看器可在私网直连时通过 WebRTC 接收动态画面。接收端在支持时将抖动缓冲的目标下限设为零，由浏览器根据网络情况调整。每次绘制成功后调用 `presented()`，播放失败时调用 `failed()`，`signal` 取消时停止绘制。首帧绘出前持续接收 JPEG，画面静止或播放失败后恢复 JPEG。旧版查看器和 Host 继续使用原有套接字协议。

在非计量 Relay 上，[浏览器客户端](src/browser-client.ts) 向 Host 请求二进制 JPEG 串流。推流不可用或停滞时，每 750 毫秒轮询一次截图。计量 Relay 或预算未知时，初始截图间隔为 2.5 秒。同一时刻只发起一个截图请求。用户输入可触发提前刷新。文档隐藏时取消 Relay 传输，再次可见时恢复。详见[远程浏览器画面](../../docs/zh-CN/architecture/browser.md)。 推流意外结束后，成功的截图可触发后台重连，间隔从 750 毫秒逐步延长至 15 秒。新流送达完整图片后才停止截图。明确不支持推流的响应会保留截图模式。

在 HTTPS 页面上，Browser 和 Computer 在申请串流票据前检查直连路由。HTTPS Host 使用 WSS。明文 WS 限于回环地址或平台明确允许的已验证私网地址。无法使用套接字时，配对设备上的 Browser 从首张截图确认 Host 支持后升级为二进制 HTTP 推流。页面静止时，直连 Host 发送空包保活。连续 10 秒未收到数据，查看器暂停输入并请求预览图。为兼容旧版，Relay 仍保留 35 秒的读取超时。旧版 Host 继续提供截图。Computer 使用 WebRTC 或 HTTP 串流，并跳过远程 Host 广告的回环地址。HTTP 流量仍需经过可信网络。

同源 Web/H5 调用 `deviceAccess` 时携带 Host 会话 Cookie。签发邀请或管理设备授权前，Host 会检查操作者权限或浏览器提权状态。

`ClientCacheStorage`（`local-cache.ts`）提供按 `(hostId, dataEpoch, grantId)` 隔离的本地优先 IndexedDB v2 持久化，并具备内存回退、`BroadcastChannel` 跨标签页清理同步、Zod 自愈、瞬态 `openIdb()` 错误恢复与 `sweepStaleScopes()` 清理能力：

- **Host 树与快照 ETag（`ramulus-tree-v1`，`"trees"`）**：持久化精简 `CachedHostTree` 以及最新精简 `Snapshot`、结构 `etag` 与 `snapshotPath`（TTL 24 小时），为 Local Host、Web/H5、远程 Host 与 Mobile 提供瞬时冷启动水合以及 `304 Not Modified` + `X-Ramulus-Seq` 零字节校验（同时避免 Mobile 将大体积树反复写入 Keychain），并配合极小的 `ramulus.scope:*` `localStorage` 作用域提示，使冷启动会话读取在 `/api/snapshot` 完成前即可水合 IndexedDB。
- **会话（`ramulus-conv-v1`，`"conversations"`）**：提供同步的 `peekConversation()` 以立即水合、采用 `_v: 2` 结构化快路径读取（遇到旧版或损坏行自动回退至完整 Zod 自愈）、强制 7 天 TTL、异步更新 `lastAccess` 以支撑 LRU 淘汰，在 IndexedDB 最多保留 12 条（内存 8 条），并将每个会话的持久化快照上限控制在最新 30 轮及 2 MiB 以内。
- **媒体（`ramulus-media-v2`，拆分 `"meta"` + `"blobs"`）**：将轻量元数据（`key, scope, size, lastAccess, cachedAt, mime, etag?`）与原始 `Blob` 分开存储，使缓存命中与 `touchMedia()`（`304 Not Modified` 重验）仅触及 `"meta"`，`getMediaRecord()` 向 SWR 校验暴露 `cachedAt` 与 `etag`；通过事务性字节计数器跟踪替换与插入；图片加载完成后再异步写入缓存以免阻塞展示；配额淘汰直接遍历 `"meta"` 的 `lastAccess` 索引而无需反序列化 Blob；`mediaBudgetBytes()` 将媒体预算收敛至 64 MiB（内存 24 MiB）并加回自身已计字节数，同时 Host 二进制拉取均带 `cache: "no-store"`，避免在 Chromium HTTP 磁盘缓存中双份落盘。

`ResourceCache`（`resource-cache.ts`）提供统一的作用域感知内存缓存（`peek`、`read`、`prime`、`subscribe`、`invalidate`、`clear`），支持第 0 帧同步读取、单飞去重（仅当所有调用方都中止时才中止底层请求）、stale-while-revalidate（SWR）后台刷新，以及按键、前缀或标签失效。其 256 条目与 32 MiB LRU 目标会保留存在订阅者或正在读取的条目，并在条目空闲后裁剪超额部分。即使被替换的读取在淘汰之后才返回，也只有当前有效读取才能向其键发布结果。`HostStore` 暴露了 `resources` 并绑定声明式 `HostEvent` 失效规则（`item.upserted` 工具编辑 → `files:`/`tree:`/`changes:`/`diff:`，`workspace.upserted`/`worktreeOp.upserted` → `worktrees:`/`changes:`/`tree:`，`agent.upserted`/`assignment.upserted`/`report.created`/`crossQuestion.upserted` → `graph:`/`agentContext:`/`nativeSessions:`，`vault.updated` → `vault:status`）。DAG 读取按协调 ID 分键，指派、报告、跨 Agent 提问或被指派本地 Agent 的变化会按精确键使受影响的 DAG 失效。

每个存储实例在内存中维护单个 Host 客户端与授权上下文的快照及会话投影，并暴露解耦的 `subscribeTree` 与按 Agent 订阅的 `subscribeConversation(agentId)` 通道，确保流式增量与 `host.cursor` 心跳不会触发无关视图重渲染。流式增量按帧边界合并（页面可见时使用 `requestAnimationFrame`，隐藏或 Node 环境下回退至 `16ms` 定时器，且在任意持久化 `HostEvent` 之前同步冲刷）为单次不可变状态更新。会话会通过 `peekConversation()` 同步水合、空闲时基于 `sinceSeq` 重新校验、在重校验时无断层保留已分页加载的旧回合、合并并发的 `loadOlderTurns`、超出 12 个 Agent 的内存 LRU 上限时将冷门未观察会话驱逐回 IDB，并订阅 `cache.onScopePurged`。SSE 观察始终在 `/api/events` 上注册 `streamId`，使动态 `setObservedAgents` 焦点过滤从启动伊始即生效（并对新聚焦的运行中 Agent 静默重校验），支持同源 Web/H5 多标签页共享单条 SSE（`shared-sse.ts`，基于 Web Locks + `BroadcastChannel` 选主、焦点并集转发与毫秒级零丢帧游标故障接管），同时包含 35 秒存活看门狗、指数抖动重连退避（`150ms` → `30s`）、`navigator.onLine === false` 时降低前台重试频率、浏览器 `online` 和 `visibilitychange` 唤醒监听、不清空热缓存并直接从上次持久化游标续传的软挂起/恢复（`suspend()`/`resume()`）、支持等待单次探测落定且不中断新开流的 `recheck()` 与 `dispose()`。

同一存储实例内，多个调用方共享进行中的延迟快照读取和同一 Agent 下同一条目的详情读取。每个调用方可以单独取消，最后一个离开时取消底层请求。读取缓存不保留已完成的正文，补全后的详情由会话持有。较新的流式条目优先于迟到的响应，若期间换成了新的精简预览，所有读者共享一次重试。挂起时释放这些读取，重置中断的分页和刷新标记，保留可见内容。只有当前事件流可以更新焦点、推进游标或结束重连尝试。

发起常规网络读取前，存储等候树缓存最多 60 毫秒，等候会话缓存最多 32 毫秒。连接期间静默恢复 Agent 会话时，最多为 IndexedDB 打开数据库和解码已保存的消息等待 240 毫秒。确认缓存未命中就立即发起请求。迟到的树在 Host、数据代次和授权范围一致时仍可填补空白视图。当前会话请求仍在等待 Host 应答时，也会接受迟到的缓存。交换凭证时使用新缓存范围和 `skipInitialCache`，首份已授权快照立即写入缓存。

远端启动时，快照和上次打开的会话共用一次路由身份验证。若在公开质询期间读出快照校验器，符合条件的路由可在后续带凭证的验证请求中一并读取快照。仅有一条已知 HTTPS 路由时，恢复标签可利用已有的 60 毫秒本地树读取预算，等待快照加入认证请求。使用局域网私有 HTTP 地址时，客户端先验证不带凭据的签名质询。如果只剩一条候选路由、页面可见且已确认缓存未命中，上次打开的 Agent 会话尾部可与带认证的快照并行读取。只有授权通过且 Host、数据代次、进程实例和路由都匹配时才会使用结果。旧版 Host、缓存命中或缓存仍在读取时沿用串行流程，晚到的缓存仍可提供 `sinceSeq`。重连期间，后台读取会让出网络请求位置。离线时，IndexedDB 可以为同一 Agent 和授权范围填入原请求留下的空白位置。新请求接管、取消读取、清空缓存、销毁实例、收到新快照或更换配对都会使这条回填路径失效。

打开会话或回到可见的远端会话时，客户端可以在 SSE 重连期间拉取最新消息。回到前台时，若静默读取最新消息的请求已停滞五秒，可以发起替代请求。历史浏览和显式跳转保持原有范围。页面隐藏满三秒后返回，客户端会刷新正在查看的会话，独立于隐藏满五秒后触发的条件快照请求。从挂起状态恢复时，消息读取也与事件流建立并行。会话游标不会推进 Host 事件游标。若并发快照越过了尚未返回的会话响应，客户端会从该响应的游标补齐缺失区间。

正在运行的 Agent 或伙伴会话在短暂切到后台后返回时也会刷新。事件流沉默五秒后，前台客户端会增量读取正在查看且仍在运行的会话。重连时在 1.5 秒后检查，持续收到新内容时保持这一频率，内容停止更新时逐渐把间隔延长至 30 秒。若 HTTP 响应的游标领先，客户端会等 1.5 秒，期间收到心跳或事件就保留当前连接，否则重新订阅。

已连接时，自动打开正在查看的远端会话遇到暂时性网络错误，可依次等待 300、600 和 1200 毫秒重试。重新验证期间保留已缓存的消息。授权和业务错误仍按各自的方式处理。移动端和网页端通过 `scheduleBackgroundSuspend` 和 `HostStore.activeConversationProgressAt` 管理后台连接。系统允许继续运行时，正在查看的任务每次有进展都会重新计算两分钟的空闲期。单独的心跳不会延长该时间。

SSE 订阅范围更新遇到暂时性故障时，客户端按最新选择重试一次。若事件流已失效、更新超时（默认上限五秒）或传输再次失败，客户端会按最新选择重建事件流。若事件流跳过部分事件后收到 Agent 完成通知，客户端可在订阅更新完成前拉取回复。仅收到序号连续的通知或已读标记时不会再次请求消息。

若 Agent 仍为发出请求时的版本，收到 `agent.markRead` 成功回执即可清除未读标记，无需等待 SSE 追上。较新的 Agent 事件优先。草稿和记忆独立加载。

存储接受缓存的 Host 树之后，可以在等待快照时恢复同一 Host、数据世代和授权范围内的 Companion 列表。新快照到达或缓存范围清除后，迟到的列表失效。Companion 的 `cacheOnly` 读取只预热当前范围的本地缓存，不会打开会话或访问 Host。打开聊天时最多等待缓存 32 毫秒。启动连接期间静默恢复会话时最多等待 240 毫秒。冷启动时，受限网络先取最近 12 条消息，局域网或同源网页取 20 条，本地连接取 50 条。显式指定数量、历史翻页与恢复读取保留各自的分页大小。缓存同时保存消息和 Host 事件游标。再次打开时从该游标增量同步，合并读取期间收到的实时事件。没有游标的旧缓存仍会立即显示，并用完整消息页校验。

收到 `agent.answer` 成功回执后，客户端立即更新当前会话中的对应问题，保留原有事件游标和已收到的撤回或回答结果。连接正常时，若 1.5 秒后仍未收到回执和问题状态更新，客户端只查询一次该问题。若收到 `request_closed` 回执时该问题仍待回答，客户端也会在后台核对该问题，复用进行中的查询。核对时只在 Host 确认问题已结束后更新会话，不重发答案，也不据此判定原命令的执行结果。

同源 HTML 预载与唯一一次 IndexedDB 树读取并行。范围和路径匹配的 `200` 可以立即用于启动，即使没有 ETag。收到 `304` 时，最多等到本次缓存读取开始后的 120 毫秒，给迟到的正文多留最多 60 毫秒。若正文缺失、超时、不完整，或与校验器、查询、Host、数据代次不一致，SDK 会补读一次完整响应。只有 `putTree` 确认 IndexedDB 事务提交后，存储才把 `treeCacheKey`、路径和 ETag 写入 `ramulus.snap.etag.v1`。`isCurrentCacheScope` 检查可防止旧标签页使用新会话的预载或覆盖新提示。无法读取本地范围时，SDK 仍可请求新快照。

前台复查拒绝落后于实时游标的快照。延迟切片对比 Host 响应序号和影响这些切片的事件序号，过期时重取一次，无关游标推进不会使读取失效。快照校验器、路径、序号和树引用均未变化时会跳过重复写入。

从列表进入会话可指定 `reuseCurrent`。只有在线事件流最近 30 秒内有活动、会话末页来自本次在线读取且游标与存储一致、Agent 空闲且没有运行轮次、错误或待补齐的数据，才能跳过重新读取。手动刷新保持默认行为。

预取的历史页只包含 `beforeTurn` 之前的回合。游标所在回合或更新回合的实时更新不会使预取失效。更早的回合发生变化、条目被删除或无法确定回合序号时，客户端会放弃预取页。返回前台刷新时，如果响应与已分页的历史重叠，客户端会保留更早的回合、前缀一致且更长的流式文本，以及同一已完成工具调用的完整详情。仍在读取的分页会继续显示加载状态。空增量可以只推进游标，复用原来的回合和条目列表。

每个 Host 最多同时预取六个 Agent 会话、两个 Companion 对话，另保留最多两个历史页，排队中的请求也占名额。视口内的本地缓存查询最多同时进行八个。点开会话时可复用同一范围内刚发起的查询，仍只等待本地缓存 32 毫秒。预取不会刷新会话在内存中的最近访问时间。历史页从调度起 30 秒后主动释放，名额满时先淘汰最早的一页。受限网络、省流模式或按流量计费的 Relay 跳过后台网络预取。断流时取消未完成的预取，已完成的页面保留至过期。用户打开会话、进入 Companion 对话或主动翻页时，对应的排队请求立即提升至交互优先级，无需重复请求。分页按每个会话估算 8 MiB 软上限（`maxRamConversationBytes`）。超出后从远端逐轮回收，目标为预算的 80%，保留连续窗口和双向重读游标。新读入页、相邻页、阅读锚点、活跃选区、流式轮次和待确认操作受到保护。存在保护项或断线时允许超过预算。独立持久化的最新会话片段不会被历史窗口覆盖。

事件流断开后，客户端按退避策略重试，持续断开 5 秒后才显示断连提示。如果断连发生在页面隐藏期间，这 5 秒从页面重新可见时开始计算。浏览器在线且正在查看的远端会话仍在运行时，事件流重试失败后默认最多等待 5 秒。浏览器可能漏发上线通知，也可能在局域网仍能访问 Host 时报告离线。此时，前台客户端按约 5、10、20、30 秒的间隔重试远端连接，之后维持约 30 秒的间隔，每次等待时间都有少量随机浮动。页面隐藏时暂停这类重试，切回前台、收到上线通知或手动重试都会立即唤醒同一个重连循环。事件流恢复后，即使浏览器仍报告离线，等待中的会话也能补齐消息。断连期间，已启用且授权有效的 Host 上的工作区保留上次上报的可用状态及不可用原因，连接状态单独跟踪。回到前台时，如果事件流已重新建立，或在探测期间收到了心跳或事件，健康检查失败不会再中断这条连接。自动刷新遇到短暂网络故障时，保留当前 Companion 的消息，并在重连或返回对话时重新校验。手动重试失败仍会显示错误。

重连时收到有效事件、心跳或连接稳定 200 毫秒后才重置退避。刚打开就结束的流保留累计中断时间。Relay 按 110 秒心跳使用 125 秒空闲阈值。Host 目录在启动、恢复、复查和批量加载时每批最多调度 3 台 Host，优先主 Host 和可见会话。首次尝试完成或等待达到 6.5 秒后释放启动名额。

自动会话与 Changes 读取遇到瞬态传输失败时，会保留最近一次成功的投影。在断连期间跳过或在缓存刷新中途被打断的被观察会话，会在重连后重新获得校验资格。前台主动读取与重试则会直接暴露其失败。对于已启用的远程 Host，重连会更新其连接摘要，同时每个 Workspace 保留各自上报的可用状态。

精简事件与目录读取并发时，客户端检查各目录版本，只补全匹配的缺失项。如果响应已被新事件取代，客户端会再读取一次。单个目录只从该执行器所属的 Host 读取。同一目录的并发读取共享请求。迟到的刷新响应不会覆盖事件流中更新的执行器状态。

`HostStore.refreshExecutorModels(executor, undefined, "auto")` 在选中执行器时请求按需检查。刚打开的选择器可在五秒内复用同一次自动检查结果。新状态或手动重试可跳过这一窗口。补全精简目录时，客户端会先等待同一执行器尚未返回的完整响应。`HostClient.checkExecutorChanges()` 请求目标 Host 轻量检查安装与登录状态。同一客户端的多个视图共用两秒去重窗口。

`HostStore.refreshExecutorModels(executor)` 将带作用域的 ID 路由到所属 Host，合并同一执行器的并发请求。即使版本和模型数量没变，也会用 `POST /api/executors/:id/refresh` 返回的完整结果更新该 Host 的内存视图。延迟加载只补全仍标记为省略的目录。

支持延迟加载快照时，同源 Web（含 localhost）和非本地配置档统一请求 `?compact=1&deferHeavy=1&deferSetup=1&archivedLimit=15`。原生本地客户端保持 `?compact=1&archivedLimit=200`。已配对的回环路由忽略浏览器对外网质量的估计。上次打开的标签页可通过精确匹配 Host、数据代次和授权范围，优先连接对应的 Host。

视图可通过 `ensureDeferredSnapshot(signal, groups)` 选择 `activity`、`accounts` 或 `library`，并发请求共用正在读取的分组。旧版 Host 可以返回完整数据。精简快照的首次空闲加载只取活动和账号。即使在 localhost 上，资料库正文也等到相关视图或同步请求时再取。弱网下的首次空闲加载会等待 12 秒，若页面隐藏、尚未连上或前台请求仍在进行，就继续推迟。精简刷新会保留已加载的分组并在后台重新校验。`ensureExecutorSetup(hostKey)` 仅为指定 Host 上标识和版本均匹配的执行器补齐登录表单与环境信息。

打开会话时，调用 `HostDirectory.ensureHostAccounts(key)` 加载所属 Host 的账号数据，通过 `hostState(key)?.accountsHydrated` 判断是否就绪。单 Host 存储使用 `ensureDeferredSnapshot(undefined, ["accounts"])`。省流模式下也会执行这些显式读取，并发请求共享同一次读取，已加载的分组可直接复用。即使活动或资料库数据仍在加载，已确认的空账号分组也算就绪。目录只向所选 Host 发起请求并返回其错误。读取失败后可重试。清除作用域缓存或在事件游标断档后收到精简快照时，账号分组会重新标记为未就绪。

在已知 Host、数据代次和授权的情况下，客户端可在该范围的文档缓存中为每种分组组合各保留一份不超过 2 MiB 的延迟加载响应（7 天，共享 64 个条目）。读取缓存最多等待 60 毫秒，数据结构通过校验且 Host 返回 `304` 确认 ETag 后才能复用内容。新响应会替换旧记录，清理授权范围时会删除对应缓存。

快照读取会复用同源 HTML 首屏早期预取（`window.__ramulusEarlySnapshot`）、从 IDB 持久化的快照 ETag 发起 `If-None-Match`（命中 `304` 时通过 `X-Ramulus-Seq` 推进游标，并为同源 H5 持久化精简 ETag 提示 `ramulus.snap.etag.v1`），并通过单飞 `ensureExecutorModels()`（`GET /api/executors/models`）补全模型目录。定向读取会先按 Host、数据代次、授权、执行器、CLI 版本和完整目录摘要查找 IndexedDB 文档缓存（7 天，共享 64 个条目），校验模型结构和数量后复用。缺少摘要时回退到 HTTP 请求。精简刷新会保留匹配的列表，原生自动检查与目录加载可以并行。远程 Happy Eyeballs（`remote-host.ts`）按 `(hostId, networkType)` 在 `localStorage` 中记忆最近验证通过的胜出路由（24 小时 TTL），在 `auto` 模式下零延迟优先探测并直接收敛，免去等待不可达 LAN 阶梯与宽限窗。会话读取通过 `inferDirectRouteKind()` 识别非回环同源与显式地址（将 Tailscale `*.ts.net`/`100.64.0.0/10`、LAN 与自定义公网 HTTPS 源归类为 `"lan"` 而非 `"local"`），对不带 `sinceSeq` 的读取（如历史 `beforeTurn` 分页与空闲重开）启用 ETag `304` 条件缓存，无缓存时同源 Web 和局域网先取最近 10 回合、最多 128 KiB，弱网先取最近 6 回合、最多 64 KiB，锚点回合可超出预算。原生本地首次读取、居中跳转、增量刷新和相邻分页沿用原配置档预算（`local` 首屏 30 回合/`3 MiB`、相邻页 40 回合/`4 MiB`；`lan` 首屏 15 回合/`1 MiB`、相邻页 `1.5 MiB`；`constrained` 首屏 10 回合/`512 KiB`、相邻页 20 回合/`512 KiB`），并默认携带 `compact=1` 及尾部已就绪时的 `sinceSeq` + `incremental=1`（Companion 消息同样通过 `?sinceSeq=&incremental=1` 与缓存 `hostSeq` 增量同步）。`loadConversationItem(agentId, itemId)` 对并发单条详情水合去重并就地回填 `detailOmitted` `tool_call` 条目，且在后续精简刷新与 SSE 回放中保留已水合内容。在非本地流上，SSE `observe()` 与 `updateEventFocus()` 按 `client.observedRttMs()` 自适应调整 `deltaWindowMs`（`16ms`/`50ms`/`90ms`），页面切回前台（`visibilitychange`）会更快唤醒僵死 SSE 连接、对活跃观察中的 Agent 与 Companion 会话执行静默 1-RTT 增量追赶（切入后台 ≥3 秒），并在后台 ≥5 秒时顺带发起静默 ETag 条件快照校对（未变更即 `304 · 0 B`），使后台产生的审批红点秒级显现。仅当处于脱离尾部的历史窗口（`hasNewer === true`）时，游标过期后的重同步才会传入 `aroundTurn`，确保普通向上滚动的尾部视图停留在实时尾部而不会丢弃新回合或绕过 `sinceSeq`。回到最新位置或向下加载新回合到达尾部时，会清除历史锚点并恢复缓存尾部，同时校验其序列号。视口预取（`intent: "viewport"`）只将本地保存的尾部读入内存。页面隐藏、开启省流模式、弱网或按流量计费的 Relay 会话都会跳过推测性网络读取。上一页预取会与显式或滚动触发的翻页操作共享同一请求；若预取结果已就绪，则会以单次同步更新直接拼入对话而不闪烁 `loadingOlder`。所属存储为每个会话保留一份预取结果最多 30 秒，并在会话写入、替换读取、作用域变更或淘汰时使其失效。IndexedDB 树与会话落盘通过 `requestIdleCallback` 调度至浏览器空闲切片（流式突发期主动退让，切后台/`pagehide` 立即同步刷盘防丢），交互优先带宽门控在用户命令或前台会话加载在途时暂停低优先级后台预取与延迟切片拉取，`HostState.pendingPreviews` 同步由快照与实时 `permission_request`/`question` SSE 事件维护，Companion、连续性草稿/最近页签、通知、斜杠命令与历史读接口均统一通过 `jsonConditional` 接入 ETag `304` 缓存。

会话尾部的内存缓存最多保留八条记录，共享估算为 8 MiB 的预算。优先移出最久未访问的记录，即使单轮超出预算也会完整保留本次读入或写入的记录。移出内存不会删除 IndexedDB 中的记录或改变正在查看的会话窗口。

普通文本与工具输出增量不会改变会话的结构化快照引用。消费者可将单个活跃行直接订阅到当前条目；只有持久化条目、回合或窗口变更才会发布新的结构化快照。

Host 目录仅在快照与编辑来源一致时复用行级更新。窗口替换与批量更新会重新核对所有变动行。伙伴消息仅在事项、方向、游标与页大小相同时复用分页请求。

文件侧边栏搜索、文件面板与输入框共享由存储维护的有界 Workspace 文件索引（`workspaceFiles` 与同步的 `peekWorkspaceFiles`）。读取优先使用单次请求 `client.workspaceTree()`（1 次带 ETag 缓存的 HTTP 调用），仅当 `/tree` 不可用（`404`）时回退至有界 BFS `listFiles`。进行中的读取会去重共享，`refresh: true` 会取代陈旧的在途扫描，成功扫描在完成后 30 秒过期。热缓存投影按 Host 最多保留 16 个近期 Workspace 与 20,000 条文件记录。已确认的内容编辑会复用纯路径索引；`304` 响应复用已有映射行。停止、销毁或失去授权会清空缓存。

文件读取器为文本与二进制预览均接受中止信号。预览传输层会核验附件类型与声明大小，再按共享格式白名单为 Workbench 本地 Blob 赋予媒体类型。调用方可传入当前预览 Blob 进行条件重校验；匹配 `304` 时 SDK 会复用该 Blob，并将校验器限定在同一客户端与文件作用域内。端点 URL 中不包含任何授权凭据。

调用 `readFile(workspaceId, path, signal, { textPreview: true })` 可请求完整的 HTML、Markdown、MDX、SVG、JSON、CSV 或 TSV 预览。SDK 将其条件请求与普通文本读取分开缓存。如果当前或旧版 Host 只返回了截断的开头，可在预览大小和中继限制内调用 `readFilePreview`，传入 `download: true` 获取原文件。通过 `expectedSize` 传入文件元数据中的大小，可在缓冲响应前拒绝大小已变化的文件。对截断的文件，同时传入 `expectedVersion`。如果 Host 返回 `file_changed`，先刷新文件元数据再重试。旧版 Host 可能忽略版本参数。

待发送跟进消息通过 HTTP 与 SSE 从会话条目投影而来。条目修订号防止重放事件覆盖会话读取中已获得的更新编辑、排序位置或准入状态。

交互式终端会话在直连回环、局域网与 Tailscale 路由上优先使用单次票据鉴权的全双工二进制 WebSocket（`POST /api/terminals/:id/stream-ticket` → `/api/terminals/:id/ws`，子协议 `ramulus-terminal-v1`），在单条连接上传输原生 UTF-8 PTY 输出、输入、窗口尺寸、心跳与信用 ACK 流控帧，不占用 HTTP/1.1 连接池；经由 Relay 或旧版 Host 时平滑回退至 SSE 与串行合批 HTTP 输入队列（`terminalInput`，致命写入失败时会拒绝队列中的后续输入）。

直连 WebSocket 票据中的 `rawReplayCursors: true` 表示每个回放帧的游标都对应原始 PTY 输出中的位置。旧版 Host 省略该字段时，客户端通过 SSE 读取完整回放，并通过 HTTP 发送输入。这样，即使连接在过滤转义序列的过程中中断，恢复后也不会跳过正文。

Changes 以 `HostState.changesByWorkspace` 投影。Host 存储按 Workspace 去重请求，并在被观察或在途投影之外为每个 Host 最多保留 16 个空闲投影。Host 目录会将键限定到各自所属来源。资源缓存将热结果缓存在 `changes:<workspaceId>`，默认流配置档下复用 15 秒内的新鲜结果。失去授权或 Host 数据纪元变化会清空对应作用域。重连时保留上次有效结果并对仍有读取者的 Workspace 重新校验。

`watchWorkspaceChanges(workspaceId)` 会为每条 Host 事件流上的最新活跃观察者固定文件系统监听。每个被监听的 Workspace 会在收到相关 SSE 失效事件以及重连时重新校验。请求进行中到达的强制刷新会合并为一次尾部刷新；释放最后一个观察者时会丢弃所有仅由观察者触发的排队刷新。`primeWorkspaceChanges` 会发布该 Workspace 的变更结果、取消被其取代的在途请求，并使已打开的 diff 失效。文件补丁按选中的暂存或未暂存变更按需拉取。携带已知路径的文件失效事件让面板仅刷新受影响目录，未知路径则触发已展开树的重新校验。

技能与包安装会将工作区标识转换为所属 Host 的本地标识，并拒绝跨 Host 的目标列表。Library 目录条目、定时自动化与运行记录在相同的 Host 与授权上下文中使用同一快照与持久化事件流。重连期间旧快照仍可读，授权被拒时清空。`scheduleForecast()` 向 Workspace 所属 Host 查询未来触发时间而不修改任何计划。

事件流中断后，存储从最后应用的持久化事件恢复。错过的实时增量可能使某个条目暂时落后，直到收到完整条目更新；Host 会在回合期间定期刷盘增长中的条目，并在回合完成时持久化最终状态。若 Host 拒绝游标（`410`）或上报了新的 `x-ramulus-instance-id`，存储会拉取全新快照并重新加载活跃会话。Companion 消息恢复会保留已加载的历史窗口，并限制每个 Host 最多立即恢复三个被观察会话；其他 Companion 会话在再次被观察时重新校验。已提交的发送回执会完结其发件箱条目；未知结果则保留原始命令 ID 以便回执恢复。

伙伴列表通过 `HostStore.restoreCachedCompanionDraft` 读取当前 Host、数据纪元和授权范围内的本地草稿预览。读取沿用对话缓存的失效规则，不加载聊天记录，也不发送已读回执。编辑或清空本地草稿会立即更新订阅视图，对应的 Promise 在缓存操作结束后完成。

Companion 详情订阅跟踪每个 Companion 的消息、触发器运行、通知与缓存记忆。单个 Companion 的变化不会影响同一 Host 上其他 Companion 的作用域投影。树订阅者还会收到共享默认配置，以及图视图和权限视图所需的记录。

同一 Host 和授权范围内，针对同一伙伴记忆概览的并发读取会共用一个请求。若读取期间收到更新，SDK 会核对版本与近期记录后再写入缓存。归档变化即使没有改变当前记忆的版本，也会触发视图更新。

同一伙伴的轮次、Worker、事项、委派和权限读取会复用并发请求。迟到的 HTTP 响应不会覆盖较新的事件。排队追问和后台事件不会替换正在运行的聊天状态。发送成功后立即清除持久化重试记录。正在查看的会话可在内存中保留一份只读的已发气泡，最多等待匹配消息 1.5 秒。未收到对应事件时，会按会话恢复流程重新读取。

当 SDK 无法取得匹配回执时，`CommandOutcomeUnknownError` 会附带原始 `commandId`。确定性的执行前拒绝（`400`、`401`、`403`、`404`、`409`、`413`、`422`、`429`）直接以 `HostRequestError` 抛出，其中 `401` / `host_identity_*` 失败会使存储失效并清空对应作用域缓存。请将命令 ID 与原始输入一并保留：使用 `getReceipt()` 或目录层按来源隔离的恢复 API 查询该回执而不重新执行命令；若要显式重发，必须使用原始权限、命令 ID 与负载。若匹配回执的 `error.code` 为 `outcome_unknown`，则说明原生 Agent 副作用仍未确定。

快照、会话与持久化 SSE 事件解码统一使用 `@ramulus/core` 的容错解码器（`parseSnapshotResilient`、`parseConversationResilient`、`parseHostEventResilient`）：单个畸形记录或未知的未来事件类型会被挽救或隔离至非致命、已去重的 `HostState.syncWarnings`（可通过 `dismissSyncWarnings()` 关闭），同时维持活跃的 `live` 连接并继续推进持久化游标。致命的核心/Schema 解码错误会作为类型化的 `HostProtocolDecodeError` 抛出（附带精简字段摘要而非原始 Zod JSON），避免与网络故障或用户输入错误混淆。

`listHostExtensions()` 读取 Host 注册的版本化 Agent 与 Computer 扩展。`getSystemDoctor()` 与 `installManagedRuntime()` 用于检查 Host 环境诊断并触发托管运行时安装（`SystemDoctorRoutes`）。令牌客户端同时暴露 `agentSoftware`、`agentAuth`、`vault`、`profiles` 与 `bindings`。`modelEffortOptions()` 读取单个 Workspace 与模型的原生推理深度选项，将两个标识符路由至所属 Host 并转发中止信号。

走 Relay 时，`setPublicDirect` 和 `setManagedTurn` 分别表示本次观看的两种授权。SDK 等待控制通道和首帧解码就绪后才替换 HTTP。协商期限内，按键释放和待确认的输入仍走原链路。尝试失败或取消时继续使用原 HTTP 链路。若已建立的直连视频在前台且没有未结束的输入时断开，SDK 先恢复 HTTP，再尝试申请新直连票据。每次观看授权最多自动恢复一次，不会自动申请托管 TURN。详见 [Viewer 串流](../../docs/zh-CN/architecture/viewer-streaming.md)。

`client.computer` 暴露 Computer Control V2 REST API 以及三路径自适应流媒体（`local_ws`、`webrtc`、`relay_abr`），具备确定性的 `RTCPeerConnection` 与 `WebSocket` 错误/中止销毁机制、带读超时的有界压缩 32 MiB HTTP Relay 缓冲区，以及在 `relay_abr` 上约 20 Hz 的最新值优先光标位姿节流。

注册连接失去非计量资格时，已建立的 `relay_abr` 流可在传输中收到 Relay Lite 通知。SDK 停止该流的往返时延探测，保留查看端连接和输入控制租约。

通过 Host 目录打开电脑控制或实时协同会话时，所选 Host 必须与工作区和 Agent 标识中的 Host 一致。只有未指定任何归属时才默认使用主 Host。重新配对后，请重新获取 `computerForHost(key)` 客户端并再次选择目标。

支持分段计时的组合会在 `getAiVisionFrame` 结果中提供 `captureMetrics`，实时协同状态以 `lastCaptureMetrics` 给出最近一次取图的测量值。缺失的指标表示未知。查看者已连接并不能证明缓存命中。

通过 WebSocket 或有序的 WebRTC 控制通道发送实时协同麦克风输入时，`sendControl` 在传输层将数据包放入队列后返回。队列字节数加上编码后的音频超过 16 KiB 时会拒绝该包。发送失败时应停止采集并丢弃待发语音。关闭和停止操作仍然可用。

在实时操作模式下临时输入时，调用 `takeControl(sessionId, signal, { liveGesture: true })`，输入结束后释放返回的租约。SDK 将该选项转交归属 Host。旧版 Host 可能忽略查询参数，发起操作的查看器仍会主动释放租约。显式接管沿用原来的双参数调用。

实时协同客户端保留归属 Host 范围内的 `sessionId`，并使用 `startLiveLoop` 返回的 `liveRunId`。标准模式通过带有 `computerSessionId` 和 `computerLiveRunId` 的 `agent.create` 或 `agent.send` 提交指令。实时模式通过 `sendLiveInstruction` 提交指令，重试时沿用原命令标识。文字和音频不会降级到其他 Host。旧 Host 缺少运行标识时，实时任务提交不可用。切换目标后需要新的串流票据。音频使用经过鉴权的电脑控制通道，连接中断时关闭。

可选的 `computer.executeLivePlan(sessionId, request, signal?)` 使用绑定 Agent 的凭据，将一份标准模式实时操作计划发给会话所属的 Host。请保留原运行标识和计划标识。旧版 Host 可能拒绝此接口。SDK 不会退回逐步调用，也不会自动重试写入。结果不确定时，请先检查共享目标再继续操作。

报告 `vad_speech_onset` 时，`triggerBargeIn` 可通过第四个参数传入 `{ liveRunId, pendingCommandId? }`。标准模式指令仍在等待回执时，传入原命令标识。两种 Host 目录调用方式都会将这两个标识原样转交会话所属的 Host。旧版 Host 忽略新增字段，无法区分晚到的旧命令和新指令。

调用 `computer.emergencyStop` 时可通过第四个参数 `requestId` 将回执关联到本次操作。停止整台设备时使用该 Host 的客户端。旧 Host 可能只返回数量，此时保持未确认状态。再次发起急停需使用新的标识。

通过 `client.computer.listTargets()` 选择已有目标，把准确的 ID 传给 `client.computer.openSession()`。浏览器登录在原会话中交接。请同步升级 Client 和 Host；[已停用的会话类型](../../docs/zh-CN/architecture/computer-control.md#目标选择与升级)不会改用其他目标重新打开。

录制指定的 macOS 显示器或窗口前，请检查 `(await client.computer.status()).capabilities.targetedRecording`。调用 `client.computer.recordStart(sessionId, { fps: 60, quality: "high", codec: "h264" })` 后，通过 `recordStop(sessionId)` 获取最终的 Host 路径和可选的 `video` 实测数据。显式配置使用 `startConfigured`，使旧 Host 能够拒绝不支持的参数。仅传入 `outputPath` 时仍使用原来的 `start` 请求。

位于网络路由上或启用了播放反馈的直连 WebSocket 查看器会协商 `ramulus-computer-flow-v1` 并批量确认已消费媒体。`getPlaybackFpsLimit` 可在确认中携带当前显示帧率上限。自动路由在回环地址（包括经验证的直连回环地址）上优先使用二进制流。若同源 WebSocket 升级失败，客户端可降级打开 HTTP 流。Relay 读超时随入站字节动态续期，并在流停滞时取消读取器。

`computer.connectStream` 通过可选的 `onStats` 管道指标暴露 macOS 采集帧率、编码提交帧率、编码完成帧率以及平均编码往返耗时；流本身的 `fps` 反映的是守护进程输出帧率。

Computer 通过原生套接字的 `displayHz` 字段报告 60、90 或 120 Hz。标记为 `transferable` 的帧独占套接字缓冲区，接收端可将其转移给工作线程。其他视图需要先复制再转移。浏览器 WebSocket 播放默认按 60 Hz 启动，`getDisplayHz` 发生变化时发送 `display` 消息。浏览器 WebRTC 通过定期播放反馈报告刷新率。

查看器通过在活跃控制传输上发送轻量回显包测量 RTT，并在探测过期或流重连时清空读数。回显请求绕过原生输入与辅助功能路径。连续两个探测周期没有响应时，查看器会发起重连。WebSocket 即使丢失回显，只要仍收到有效画面或主机状态报告，就会保持连接。WebRTC 单独监测可靠控制通道，不受视频和遥测通道影响。收到明确的主机或守护进程退出通知后，查看器会尝试重连。会话关闭或授权撤销后，查看器会结束传输。已确认输入严格保持顺序。同一租约与几何纪元下，新的绝对指针动作可覆盖排队中的悬停事件。针对同一点且方向、滚轴、模式一致的滚轮事件，若能合并进单次原生滚轮动作，则会合批发送。在有序 WebSocket 和 WebRTC 通道上，同一租约的松手、点击或按键可紧跟最后的移动或滚动发出，无需等待上一次移动或滚动的回执。 非计量 HTTP 同时检查控制回显和媒体流量。可靠通道同时丢失输入回执和回显时，会报告结果未知并重新连接。断开的批次不会跨连接重发，批量输入保留原始帧和几何校验条件。

会话画质变更在所有媒体传输方式下均通过带确认的 HTTP 控制端点下发，确保后续订阅以已保存的预设打开。

远程直连时，Computer 自动协商依次尝试 WebRTC、二进制 WebSocket 和 HTTP。提供 `prepareVideoTrack` 的查看器会等控制通道打开且首帧可解码后再切换。直连时，ICE 连通后单独留出一个 `iceBudgetMs` 周期（默认两秒）做这项检查。拒绝访问或会话不存在时停止协商。`preferDirectFrames` 可在经验证的直连路由上显式优先使用二进制 WebSocket。指定 `preferVideoTrack` 且 WebRTC 可用时，视频尝试失败后直接回退到 HTTP。Relay 媒体升级仍需单独授权。

当经验证的 Host 实例报告其 Computer 守护进程不可用时，Computer 请求返回该错误，但已配对设备会保持其活跃传输与 Host 事件流不断开。

`client.history` 暴露类型化的纯 Ramulus 历史与全栈搜索读取及触发接口（`sessions`、`search`、`exportSession`、`status`、`reindex`），并配套按需拉取的 `listNativeSessions(workspaceId, { scope, executor, unimported, refresh, limit })`、`searchConversation`、`agentById`、`conversation({ aroundTurn, afterTurn })` 与 `searchAgents({ includeArchived, includeMessages })`。`HostStore` 额外提供 `loadConversationAroundTurn`、`loadNewerTurns` 与 `returnToLatestTurns`（在 `hasNewer === true` 时保留 IndexedDB 近期回合缓存）、按需水合 `conv.agent`、追踪 `archivedAgentTotal`，并在收到临时 SSE `history.index.updated` 以及持久化 `agent.upserted` / `turn.upserted` / `workspace.upserted` / `project.upserted` 事件时使 `history:` 缓存失效。`HostDirectory` 会直连单 Host 查询，对跨 Host 查询以 6 秒单 Host 超时并行扇出，跨 Host 聚合分面（通过 `CompositeProject` `groupKey` 与共享 Git `repoKey` 合并 `byProject`），清晰拆分跨 Host `agent.archiveBatch` 命令，并为离线 Host 返回如实的 `hostStates` 及本地 IndexedDB / 内存回退（`cachedOffline: true`）。

`HostClient` 与 `HostDirectory` 还暴露类型化的 GenUI 界面 API（`publishAgentGenui`、`listAgentGenui`、`publishCompanionGenui`、`listCompanionGenui`，以及支持条件 ETag/`304` 缓存与多 Host ID 路由的 `getGenui`）。

[源码组织](../../docs/zh-CN/architecture/source-organization.md) · [分层架构](../../docs/zh-CN/architecture/layering.md)

## 工作树请求与回执恢复

普通 `worktree.create` 通过 `POST /api/commands` 提交原有参数，包括 `baseRef: "origin/main"` 的情况。选择分支本身不请求刷新、范围规划或依赖准备。

### 实验性工作树请求

可选方法 `worktreeReadiness(workspaceId, options)` 直接读取工作区所属的 Host，不使用缓存。通过 `file` 或 `packages` 指定目标，用 `checkConflicts` 检查本地合并冲突，用 `signal` 取消。旧版 Host 可能无法核实准备情况。只有明确请求刷新评估时，才调用 `gitPrStatus(workspaceId, { refresh: true, readiness: true })` 查询提交及派生仓库信息。常规刷新继续使用仓库列表。

使用 `workspaceSparseChoices` 列出指定 Git 引用中已提交的包路径和顶层目录。预览时使用返回的提交，按范围创建时将其传给 `expectedSparseCommit`。使用 `workspaceSparsePlan` 预览已跟踪的目录或已提交包的依赖关系，使用 `workspaceSparseCheckout` 检查实际检出范围。Host 目录根据工作区路由这些读取请求。无需刷新基线的显式稀疏创建使用 `/api/commands/worktree-sparse`，沿用原有命令 ID 和回执。旧版 Host 返回 404 时会得到 `sparse_checkout_unavailable`，SDK 不会改用完整检出重试。普通命令仍走原路径。

只预览目录时传入 `{ packages: [], paths: ["src/api"] }`。尚未识别 `sparse` 操作类型的旧版容错解码器可能会跳过这些操作记录，记录诊断信息并继续推进事件游标。请使用更新后的客户端检查或核对稀疏检出操作。

当 `worktree.create` 指定 `refreshBase: true` 时，即使同时选择了部分目录，也走 `/api/commands/worktree-refresh`，沿用同一命令 ID 和回执。若收到 404，SDK 返回 `worktree_refresh_unavailable` 并停止请求，避免旧版 Host 忽略刷新要求后使用过期分支。

把核对过的提交和当前目录范围放入 `worktree.sparse.add.review`。附带预览的目录或包追加请求与带 `onlyIfMissing: true` 的 `worktree.deps.install` 使用 `/api/commands/worktree-expand`。遇到 404 时以 `sparse_checkout_unavailable` 停止。恢复回执时保留原命令 ID 和参数。未附预览的命令行追加和普通安装继续使用原路由。

`workspaceSparseFile` 在所属 Host 上检查一个相对仓库根目录的文件。按文件补齐使用 `/api/commands/worktree-expand-file`，防止旧 Host 忽略文件校验。遇到 404 时停止，不会降级重试目录扩展。

`worktreeDependencies(workspaceId, packages)` 读取当前检出内容，返回链接数和检查结果。通过与 `workspaceSparsePlan` 相同的 Host 目录路由工作区。可选安装方案包含锁文件对象 ID 和按包过滤的 pnpm 命令。仅凭锁文件无法判断缓存是否可用。

如果 `worktreeDependencies(...).paths` 存在，其中包含当前提交的目标包及其依赖目录。连接旧版 Host 时，可按需在已核对的提交上调用 `workspaceSparsePlan`。核对后添加目录时，即使拿到的是恢复的回执，也应再次读取文件或检出范围。

向 `worktree.deps.prepare` 传入 `workspaceId`、`packages` 和已核对的 `commit`。SDK 通过 `POST /api/commands` 发送请求，使用长操作超时设置。即使连接旧版 Host，SDK 也不会改用操作员命令 `worktree.deps.install` 重试。结果不确定时，按原命令 ID 和参数找回回执。

核对回执中的工作区和提交。若返回 `review_required`，请检查原因。若返回 `prepared` 或 `reused`，在同一提交上再次调用 `worktreeDependencies`。仅凭本地链接状态无法验证包能否构建或运行。

## 区域热备

`createRemoteHostConnection` 提供手动启用的前台试验开关 `setRelayStandby(true)`。自动模式下，非计量 Relay 路径最多保留一条通过同一 Host 运行实例与当前会话校验的 WSS 备用连接。业务空闲 60 秒后退回冷备，证明有效期为 30 秒。适配器须提供实际会话的存活信号。直连已生效、后台空闲、蜂窝网络、低带宽模式或授权到期时停用额外热备。

单次校验最长四秒，实际期限取授权与业务空闲剩余时间中的更短值。即使适配器忽略取消，SDK 也会在到期时结束本次校验。迟到的结果和校验期间的时钟回拨都无法使该路径进入热备。

初次选路中已认证的备用连接可复用尚未到期的证明，保留原到期时间。复用要求网络代次、套接字生命周期、实例和非计量授权均匹配。经核验的备用授权或回执响应可以刷新有效期。挂起期间超出有效期的时间不计入热备时长。

`relayStandbyStatus()` 返回符合条件和已热备的毫秒数、校验状态及接管次数。新的业务活动可延长活跃时段，原有校验的到期时间保持不变。热备时长只计算授权、活跃时段与校验同时有效的时间。文件传输期间，符合条件的授权与回执读取可走已验证的备用连接。命令只交给一条路径。写入中断后使用原命令回执确认结果。调用 `setRelayStandby(false)` 停止刷新，调用 `stop()` 结束连接。

备用读请求遇到计量路径或不可用的 Relay 而回退时，只撤回该备用连接。同一前台连接更新状态时保留重试期限。后续验证超时会延长退避时间。

在仓库根目录运行 `pnpm exec node scripts/bench-relay-regions.ts --projection --runs=50`，对比 SDK 冷启动与新连接复用授权范围内的内存缓存。每对交替启用和停用热备，关闭穿透。分别记录首份可用投影、授权校验完成和事件流上线时间。模拟偏好写入失败，再手动选择仅用 Relay，核对请求数、订阅数及原 Relay 事件流的连续性。追加 `--cold-backup` 可模拟备用区不可达。该回环检查不覆盖浏览器持久存储或真实网络切换。

运行 `pnpm exec node scripts/bench-relay-regions.ts --runs=50` 重复测量慢读触发的选路。每轮新建连接，在文件传输过程中比较两条路径。加上 `--transient` 后，原路径在两次签名测量之间恢复，预期原事件流保持不变。持续变慢时，预期只切换一次，事件流续订，原路径上的文件完整传完。

用 `--fault=process --runs=100` 终止承载当前事件流的 Relay 进程。两个 Relay 分别运行在本地子进程中。夹具等到 SDK 应用新提交的变更后，才重新启动被终止的 Relay 供下一轮使用。分别记录进程退出、会话失效、接管、订阅成功与追平积压的时间。加上 `--fault=outage` 后，两条设备连接同时中断至少 1.2 秒。本地投影必须仍可用，仅恢复备用区后要能追上最新状态。这些试验都共用一台机器和一个 Host。

## Magpie

可选的 `magpie.models({ credentialId, revision }, signal)` 从当前 Host 读取有数量限制的模型列表。请求不携带网关密钥，也不会改动其他工作区共享的执行器数据。

可选的 `HostClient.magpie` 接口只对应一台 Host。通过 `directory.clientForHost(key)` 获取所选来源的客户端。`status(signal)` 校验经脱敏的状态。Host 声明 `canEmbed` 后，用 `web(signal)` 打开原生页面，再用同一授权客户端的 `request(input, signal)` 转发页面请求。两者均不重试写操作。会话内容不得进入缓存、快照或日志。配对管理员可查看状态，设备客户端不提供 `handoff`，Agent 客户端不提供这组接口。操作员调用 `handoff("magpie" | "sync")` 后若未收到回执，客户端不会自动重试。再次操作前请在该 Host 上确认结果。

## 视频工作室

仅在 Host 声明 `timelineV2` 和 `markerReview` 时提供 `reviewMarkers`。使用已保存的工程标识和版本。音轨有缺失时，只有操作者核对过画面后才能发送 `acknowledgeMissingAudio: true`。如果响应丢失，用 `get` 读取工程状态。复核在本机执行，不生成导出文件。

使用 `client.studio(workspaceId, request, signal)` 操作本地工程。Host 目录会检查工作区、录制目标和可选 Agent 是否属于同一 Host。工作室请求和单文件人像上传都协商 `timelineV2=1`、`cursorEffects=1`、`fps120=1` 和 `shortcutHints=1`。切换 Host 后应重新读取响应中的 `capabilities`。这些标记仅表明客户端能读取哪些内容，不授予访问权限。

发送独立效果、混音或高级输出设置前先检查 `timelineV2`。通过 `output` 查询支持的格式、尺寸和质量档位。高级指针编辑和 120 帧/秒分别要求 `cursorEffects` 和 `fps120`。缺少 `separateCursorTargets` 时，只有 `cursorEvents` 为真才可使用原有的窗口模式。空列表表示所有目标均无法单独录制指针。`shortcutHints` 控制快捷键提示的采集，`shortcutDisplay` 控制显示。指定麦克风名称前要检查 `microphoneSelection`。

当 `capabilities.pictureWindows` 为真时，本地操作员可以提交工程标识、版本、录制段标识和源时间毫秒值，请求 `pictureWindows`。返回的源帧边界仅用于预览。渲染响应丢失时按原操作查询。回执标识编辑版本，匹配的工程可携带随后一个版本的已核验成片。

通过 `get` 读取完整工程，将其 `id` 和 `version` 传给只读的 `suggest` 获取运镜候选。`save` 和 `render` 需提交完整时间线及基准版本。若减少遮挡覆盖，操作者需通过 `reviewEdit` 复核本次时间线并提交对应的 `reviewId`。每次新写入使用新的 `operationId`。响应丢失时先读取 `lastOperation`、状态、版本和 `outputs.delivery`，再决定是否重试。操作标识无法匹配时，结果仍未确定。版本冲突和旧客户端的处理见 [Host 规则](../../apps/host/README.zh-CN.md#视频工作室)。

当 Host 返回 `capabilities.captureOperations` 时，为 `operationId` 生成新 UUID，并保存完整的 `start` 或带版本的 `resume` 请求。回执丢失时，SDK 自动查询一次原操作。收到 `outcome_unknown` 或调用方已取消时，由同一操作者在同一 Host 上查询 `studioCaptureLookup(input)`。禁止重放设备请求。停录需绑定核实过的工程和 `sessionId`。旧 Host 需要操作者选择工程。

启用 `guardControls` 前同时核对 `captureControlGuard` 和 `captureOperations`。自动查回结果时保护仍然有效。只有桌面桥接确认接管后，才在同一查询中加入活动会话的 `confirmSessionId`。确认可以重试，初始 15 秒期限不会延长。

本地人像分片上传要求同时支持 `capabilities.cameraChunks` 和 `client.studioCameraChunks`。请求 `capture.cameraChunks` 后，使用返回的 `cameraUpload` 依次执行 `init`、`append`、`status` 和 `finalize`。只有 `append` 携带二进制请求体。SDK 核对声明的长度、工程和上传 ID。重传前先比对 `received` 和 `missing`。仅保留从头连续的部分或放弃待处理的人像轨，都需要针对当前录制段及版本明确选择。`client.studioCamera` 仍用于单文件上传，支持 WebM，具备 `cameraMp4` 时也支持 MP4。

若中断段没有可读屏幕，先用 `get` 重试恢复。仅当支持 `capabilities.cameraAbandon` 且操作者已明确确认时才可请求 `abandon`。发送当前的 `id`、`version`、`uploadId`、`sessionId`，并将确认时的 `status.bytes` 作为 `confirmedBytes`。版本变化或新增已确认分片时须重新核对。若回执丢失，先查该次上传的 `status` 再决定下一步。

为辅助轨调用 `createFileStreamTicket` 时传入 `{ studioTrack: true, signal }`。支持此选项的 Host 对仅指定起点的 HTTP 范围每次最多返回 2 MiB，方便其他轨道启动。此选项不影响下载。

`studioAssets`、`studioImportAsset` 和 `studioDeleteAsset` 管理 Host 级素材库，包含用户音频。`client.studioWallpaper(workspaceId, projectId, file, signal)` 导入选定的位图并返回工程路径。文件预览票据支持工作区相对路径的源文件和受限的 `.ramulus-studio/...` 媒体。

## 设置与配置读取

迁移项目时，`libraryProjectExport` 读取选定的来源工作区，`libraryProjectReview` 指向接收工作区。Host 目录分别解析带作用域的 ID，两台 Host 的本地工作区 ID 相同时也按各自归属处理。先用项目包和模式预览，再带上返回的版本应用。遇到冲突请重新预览。技能差异和修订导出仅限操作者在所属 Host 上调用。缺少复核接口时，该功能不可用。

`settingsTargets`、`settingsQuery` 和 `watchSettings` 分别支持目标发现、预览和向在线窗口定向投递。通过 `command("settings.apply", …)` 提交变更并保留回执。重连后重新选择目标并读取最新值。通过 `agentConfig`、`resolveLaunch` 和 `libraryResolution` 查询会话配置、启动偏好及授权范围内的分配元数据。使用前检查方法和 Host 支持情况。

操作者可用 `agentIdentity` 和 `libraryConsumers` 检查身份与采用情况。目录按所属 Host 标记会话、工作区与执行器 ID，拒绝混用不同 Host 的启动解析或会话比较。账号引用和窗口连接使用所属 Host 的客户端。`libraryPluginChange` 省略版本时预览受影响条目。`libraryMcpOAuthStatus` 只查指定流程，不会重新发起登录。`previewChats` 和 `previewBackup` 由服务端校验，复核后把版本交给 `restoreReviewed`。接口不可用时保留草稿并报告缺失的能力。确认变更后，先检查可选的 `delivery` 再反馈文件同步状态。移除的插件可能已经不在下次列表中。

应用账号或账号池变更至少需要复核协议 1。缺少该协议的旧客户端需要升级。SDK 在预览时协商协议，默认用 `newAccountCommandId()` 生成命令编号。需要持久保存恢复信息时，提交前调用一次这个公开函数，将返回的 `account-c-…` 编号和带版本的原始请求或脱敏引用一起保存。这个格式也兼容早期支持协议 1 的主机。新版主机的复核接口还接受显式传入的 `newCommandId()` 编号（`c-…`）。SDK 原样发送编号，两种格式对应不同回执，恢复时不要增删前缀。缺少 SubtleCrypto 的普通 HTTP 客户端仍对原始请求字节使用同一 SHA-256 摘要。

调用 `pools.create(input, commandId?)` 时，显式编号须符合 `newAccountCommandId()` 的格式。若所选执行器不支持 `accountLifecycle.poolCreateReceipt`，SDK 会在 POST 前以 `409 unsupported` 拒绝带编号的调用。省略编号时沿用旧行为。使用 `pools.create(input, commandId, { register, isCurrent })` 在写前保存脱敏的 `PoolCreateReference`。响应丢失后用 `pools.confirmCreate(reference)` 只读核对池编号及创建时的修订，核对不会执行绑定。移除带 `policy` 的池时，通过 `bindings.review` 预览并提交 `removePool`。

调用 `agentAuth.switchAccount` 和 `agentAuth.logout` 时，传入服务商、账号 ID 和确认时的 `LoginReview`。操作隔离登录还需指定所选档案 ID。切换时传入目标的 `organizationId` 与 `workspaceAccountId`，移除另一条连接时在复核信息中提供 `targetOrganizationId` 与 `targetWorkspaceAccountId`，缺失的维度用 `null` 表示。旧调用形式仍可编译，要求这些字段的 Host 会对不完整的请求返回 `409 account_changed`。刷新相关视图后重新确认。

这两项操作传入 `register` 或显式 `commandId` 时，除 `targetedLogin` 外还要求 `accountLifecycle.loginReceipt`。用 `register` 在发送前保存脱敏的 `LoginActionReference`。响应丢失或收到 HTTP 401/403 时保留引用，在原 Host、数据代次和授权下调用 `agentAuth.confirmLogin(reference)`。此只读核对要求 `requestMatched: true`。只有回执明确确认写前拒绝，才能判为 `login_not_applied`。结果未知时保留待核对状态，勿重发。

`profiles.references(id, signal)` 读取 Host 当前阻止删除的依赖。旧版 Host 缺少接口时无法判断占用情况。实际删除时还会重新核对全部引用。

在目标 Host 上，先检查 `ExecutorInfo.accountLifecycle?.reviewedBindings` 再提供复核变更操作。调用 `bindings.review(input)` 时省略版本可解析绑定或预览绑定、账号池变更。确认返回 `reviewProtocol: 1` 后，将返回的版本加入原提案，通过 `bindings.review(input, signal, commandId)` 提交。过期版本需重新复核。`bindings.remove` 通过复核解绑恢复认证继承，同时保留自定义启动设置。原生登录状态查询与取消沿用原 `agentAuth` 会话 ID。

应用响应丢失时，SDK 会查询原始回执，避免重复写入。请保留带版本的原始输入、JSON 字段顺序和原命令编号。遇到 `CommandOutcomeUnknownError` 时，使用其中的 `commandId`，在相同 Host、数据代次和授权下调用 `bindings.recoverReview(commandId, input, signal)`。此只读查询会核验已接受的回执、载荷摘要和复核结果。仅当匹配的结果为 `applied` 或 `unchanged` 时才确认完成。无法核实的操作应保留为待核对。

指定原生账号、编辑或移除池时，对带版本的最终请求调用 `accountReviewDigest(input)`，将 `AccountReviewReference` 与命令编号一起保存。在相同授权下调用 `bindings.confirmReview(commandId, reference, signal)`，只读一次原回执。核对主机、数据代次、请求摘要、动作、执行器、版本和范围或池编号，不返回目标或撤销操作。恢复记录不保存账号身份、成员清单或策略。

用 `getReceipt(id)` 查看回执。核对待确认的 `agent.create` 或 `agent.send` 时，保留原命令和授权范围。将保存的原授权范围作为第三个参数传给 `recoverSubmission(command, signal, original)` 或存储的 `recoverReceipt(command, signal, original)`。绑定原配对设备的客户端也可以沿用其固定身份。多主机目录调用 `recoverOn(key, reference, commandId, command)`。目录沿用发送时的本地编号、提及和附件映射。核对只在 GET 请求头携带请求摘要，需要主机明确确认匹配。回执缺失或无法核实、主机、数据代次或授权变化，以及旧主机无法确认匹配时，均保留待核对状态。不得自动重复写入。

修改启动设置前，先检查 `accountLifecycle.bindingLaunch`，再调用 `bindings.updateLaunch({ executor, scope, expectedRevision, envPatch, customBinary })`。只传改动的设置，逐项用 `null` 清除指定环境变量或程序路径，省略账号目标。以开始编辑时的 `updatedAt` 作为 `expectedRevision`，当时该范围没有绑定则传 `null`。新建的启动配置继承认证。直接调用 `bindings.upsert` 覆写已有值或重新使用已移除绑定的范围时也需要修订号。收到 `409 binding_changed` 后保留编辑内容，核对最新绑定再提交。

连接器请求区分省略目标与显式空数组。核对登录结果时同时匹配资源和流程。查询伙伴连接状态、连接应用和刷新应用时传入带 Host 限定的 `companionId`。目录将请求路由到伙伴所属的本机 Host，发送前移除路由提示。原生切换或退出缺少 `readback` 时结果未知。更新账号池后按返回的成员 ID 核对租约。

可选方法 `librarySkillFileChange` 将复核后的编辑请求发送至技能所属的 Host，并保留带 Host 限定的条目标识。旧版 Host 缺少支持时应提示错误并保留原文件。禁止将条件变更降级为旧版无条件写入或删除。
