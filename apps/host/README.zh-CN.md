# @ramulus/host

[English](README.md)

[团队预览版](../../docs/zh-CN/architecture/team-protocol.md) · 团队管理员可以按机器身份发起添加请求。目标机操作者必须确认工作区、权限上限和直连线路，随后服务才允许授权。通过 `pnpm --filter @ramulus/host teams` 启动独立授权服务。Host 按签名权限表与本机共享范围校验访问。协作需要运维人员隔离执行环境。

仅管理会话可调用 `/api/system/cli/native/` 下的设备清单、画面与日志读取和显式操作接口。Host 复核当前目标并使用固定参数数组，画面与日志不进入持久事件。当前实例的有界内存回执用于恢复丢失的响应。重启后需重新检查设备或安装状态，不可重放结果未知的手势。

在 macOS 上，客户端通过 `?apple=1` 请求扩展清单后，还会收到 [CoreDevice](src/runtime/apple-devices.ts) 发现的 iPhone 和 iPad 真机。发现设备时只读取连接信息。每次截图或访问开发应用前，Host 都会重新核对 CoreDevice 标识、配对状态和可用性。启动或卸载前还要重新确认应用仍在开发应用列表中。Host 读取完毕后删除 `devicectl` 的私有报告和截图。配对和信任由 Xcode 与设备处理。

对于 Android 设备，[ADB 设备模块](src/runtime/android-devices.ts) 在每次截图、读取日志或发送手势前都会核对序列号和传输 ID。设备重新连接后，如果传输 ID 发生变化，请重新选择设备。只有模拟器控制台命令单独使用序列号。[@Arvindvincentz](https://github.com/Arvindvincentz) 是 [#365](https://github.com/ramulus-ai/ramulus/pull/365) 中提出的 Android 投屏与控制流程的共同作者。Host 使用 [#475](https://github.com/ramulus-ai/ramulus/pull/475) 引入的统一实现。

对于 macOS 本地 Android 模拟器，仅管理会话可以发起 `video` 读取。Host 核实 ADB 传输、控制台名称和屏幕尺寸，每个目标共享一个原生编码器，最多同时支持四个视频源和八次读取（含续期）。新接入或恢复的读者从关键帧开始。当一次管道读取独占一个完整数据包时，Host 会校验包头并直接写入方向标记，再分发给读者。Host 会合并收到关键帧后 200 毫秒内的请求。到期时，若仍有可接收画面的读者在等待或屏幕方向尚未更新，就主动请求关键帧。静止画面也能及时显示。最后一个读者离开时释放编码进程。仅在共享内存原本不存在且由本次会话启动采集时，才会复核设备身份并请求控制台停止。共享对象归模拟器所有，关机后仍可能保留。

首次查询屏幕尺寸时一并确认 `ro.hardware.egl` 为 `emulation`。客户机使用 ANGLE 或图形后端无法识别时，启用图像预览，避免启动共享内存采集导致模拟器崩溃。

播放期间，屏幕检查超过 1.8 秒时，Host 暂停转发画面，实时通道也暂停接收新的触控操作，仍允许取消已按下的触点。Host 保留原编码器，同一次查询最多等待 3 秒。若屏幕原始尺寸仍然匹配，就按已确认的方向从新关键帧恢复播放。检查失败、尺寸改变或超时都会关闭视频流。启动和释放时的检查时限保持不变。订阅本地 Node 诊断通道 `ramulus.device.video` 可观察检查延迟、恢复和停止原因，消息不含设备标识、画面数据或命令输出。

播放视频时，Host 可以在已验证的 ADB 传输上保留一条输入通道。命令使用固定程序和经过校验的参数。每次输入前，Host 都会在同一通道上确认连接仍然有效，发送后等待序号匹配的回执。发送后中断时，结果记为未知，原操作不会重发。通道尚未就绪时，常规命令会重新核实设备。最后一个视频读者离开时关闭输入通道。

预览时，Host 核对所选 Android 设备，每次抓屏都绑定到已验证的 ADB 传输 ID。最多同时服务四个预览，每个预览同一时间只抓一帧。画面不变时降低 JPEG 采样频率，静止后补一帧 PNG。每分钟重新发起一次读取并核对权限和设备身份，取消读取会中止当前抓屏。拖动时单个触点占用对应的 Android 传输，三秒未更新后由 Host 取消。发送非 ASCII 文本前，Host 再次核对模拟器当前输入法，仅向当前 Android 用户的 ADB Keyboard 包发送文本。Host 不会安装或切换输入法，也不会读取剪贴板。

读取 Android 图标或临时缩略图前，Host 会核实已安装的应用或 AVD 快照。文件传输仅限模拟器主用户下载目录内的普通文件。Host 先将上传内容写入临时文件，移动前后均校验 SHA-256，提交前可取消。响应丢失时应核对原回执。

Host 发现兼容的本地 SDK 镜像后，用 `avdmanager` 创建全新设备。复制配置、改名和删除要求设备已关机、配置位于指定的 AVD 主目录且没有硬件锁。设备清单会说明配置限制，不返回文件路径。Host 在写入前重新检查当前文件和锁。若无法识别运行中的 Android 模拟器，修改配置和清空数据会暂停，直至重新检测排除冲突。操作后重新核实设备清单。用户明确选择安装镜像后才调用 `sdkmanager`，许可证由操作员自行确认。

执行应用操作前，Host 重新核对所选设备连接与用户安装的应用清单。Android 应用命令限定为当前用户。APK 经仅供管理会话使用的多部分表单接口上传，安装结束后移除私有临时文件。输入和上传回执只记录请求摘要，操作共用设备锁。Android 重启要求核实模拟器名称并确认启动标识已变化。清空数据需要虚拟设备已关机且名称相符。清空后 Android 会启动，iOS 模拟器保持关机。

应用清单可包含 Android 构建号与启动器名称，或 iOS 应用名称与版本。Android 仅额外查询一次启动器来读取可用名称。安装了 Android SDK Build Tools 时，用户可选择安装后打开。Host 通过 `aapt2` 读取安装成功的 APK 包名，启动前复核设备上的应用，单独记录启动结果。粘贴设备剪贴板只发送按键事件，不读取剪贴板内容。

执行快照命令前，Host 校验 Android 连接和模拟器控制台返回的名称。Host 拒绝重名快照，保存和删除后复查列表，恢复后核实当前快照名称。控制台响应丢失时，操作结果保持未知，Host 不会重试该操作。

在 macOS 上，Host 使用 Xcode 的 simctl 发现模拟器、管理开关机、读取日志，并提供备用截图路径。仅在读取画面时复用同一 Xcode 和设备集下已启动的 iOS 目标清单，最长 30 秒。每次截图仍需目标 UDID 对应的设备在线。输入前重新确认启动状态，使用可选的第三方工具 AXe。安装程序校验固定版本 AXe 2.3.0 通用包的摘要和发布者签名，通过后在私有命令目录中创建链接，不覆盖同名工具。使用自定义设备集时，两个工具都明确使用 `SIMULATOR_DEVICE_SET_PATH` 指定的绝对路径。Host 核对唯一活动屏幕和像素尺寸，将坐标转换为逻辑点，并将输入绑定到屏幕的编号与 UUID。回执仅确认操作已发出。丢失回执时禁止重放。

创建模拟器前，Host 确认所选机型与已安装的 iOS 运行时兼容，并检查名称是否重复。创建后，Host 在同一设备集中核实 `simctl create` 返回的 UDID，模拟器保持关机。

选择模拟器后可复用经签名核验的 AXe 进程，按需截图并发送输入。每个 Host 最多保留两条管道，按可执行文件身份、Xcode、设备集和 UDID 隔离。每条管道同时只处理一条命令，闲置八秒后关闭。两次读取之间不会抓屏。对未旋转的单屏设备，抓屏前后核对屏幕身份。旋转后显式指定屏幕编号和 UUID。Host 校验返回的尺寸与 PNG 文件头，读取失败时改用 simctl。输入前始终重新核实已启动的 UDID，操作失败或结果未知时不会重放。

在支持的系统上，Host 将官方 Android CLI 安装到 `runtimes/native/bin`，或使用 WinGet。SDK 组件通过 Android CLI 或 sdkmanager 安装，GitHub CLI 通过 Homebrew 或 WinGet 安装。Android 组合安装跳过已有命令，逐项验证新安装的组件。Host 子进程会在现有 PATH 之后查找所选 SDK 的 `platform-tools` 和 `emulator` 目录。优先采用指向绝对路径的 `ANDROID_HOME`，其次是 `ANDROID_SDK_ROOT`，最后使用系统默认位置。启动器支持 Apple 芯片和 Intel Mac、配有 `/usr/bin/curl` 的 Linux x64 和配有 WinGet 的 Windows x64。账号登录、许可确认、安装 Xcode 和选择系统镜像仍由用户完成。

仅管理会话可访问 `GET /api/system/cli/native`。Host 检查 PATH、Android SDK 的 platform-tools 及当前选用的 Xcode 开发工具，只在 macOS 上运行带超时的系统查询。响应不含文件路径、凭据或设备标识。

可选的 `catalog=2` 查询参数额外返回 delta 和批量安装能力。未指定该参数时，Host 返回原有七项工具和兼容的计划及进度。检测不会运行 PATH 中的任意命令。Host 每批最多并行安装三项独立工具。对同一个 Android SDK 的写入按顺序执行，选中的启动器通过验证后才安装依赖它的组件。缺少 GitHub CLI 或 delta 时，Host 可通过 Homebrew 或 WinGet 的固定包标识补装。Host 逐项复查并验证新装命令。明确失败时继续处理独立项，结果不明时停止派发，等待已启动的任务结束。

`GET /api/system/doctor?catalog=2` 在原有的 ripgrep（rg）等运行时之外增加 jq。默认响应保留原有五项，兼容旧版客户端。桌面版和独立 Host 发行包内含 rg 和 jq。诊断会检查版本，尊重显式指定的路径，并在随包文件丢失或恢复时同步私有目录中的命令入口。随包文件不可用时可回退到已托管或系统安装的版本。在支持的平台上，托管安装器还可以根据 `scripts/runtime-pins.json` 锁定的 SHA-256 校验文件并补装 jq。

托管运行时镜像传输失败时可回到官方源重试。启用新版本时先复检可执行文件，再清理旧副本。语音识别和合成模型共用两个下载名额。语音镜像首次请求失败时可从官方源重新下载。校验和不匹配或模型文件不完整时不切换来源。替换已有目录前先验证所需的模型文件。

主机在发送时执行[账号选择与故障切换规则](../../docs/zh-CN/product/ai-account-center.md)，核对版本、收费授权及上下文交接授权，记录每轮尝试的路由。

主机将单次交接与确认命令的成功回执及操作者绑定。只有该操作者直接提交的 `agent.send` 才能领取授权。接纳消息时，主机在同一事务中创建轮次并清除待用授权，打开会话和派发前都会核对目标。中断的轮次不能把授权留给下一轮。即便对话存在待用授权，需要复核的计划任务仍保持暂停。

主机按规范化端点与凭据库中的凭据归组读取 Magpie 额度。同一路由的重复配置和被动发现共用一次读取。成功展开后只隐藏对应凭据的额度卡。主机丢弃上游错误原文，拒绝含凭据的网址，禁止跟随重定向。随额度返回的网关信息仅含源地址、不透明路由标识及可选的本地管理提示。

执行中切换账号时保留原任务和执行授权。主机在同一事务中保存部分轮次、续接轮次和任务关联。重试和自动恢复共用原切换上限。等待账号复核的计划任务须由用户明确继续。恢复时会在派发前再次核对原授权和计划版本。

[受信设备管理](../../docs/zh-CN/architecture/remote-device-access.md) — 主机在提交受信操作前复核有效授权和目标。密钥库保存公钥凭证和有限的审计记录。以 `RAMULUS_DEVICE_MANAGEMENT=0` 重启可关闭受信管理并保留配对。

文件预览和已存附件的完整及区间响应直接使用已授权的文件句柄。每次消费请求最多读取 64 KiB，首次拉取前不预读正文。即使尚未开始读取，终止或取消请求也会释放句柄。文件缩短到请求终点之前时，传输失败。摘要校验可能在正文开始传输之前单独读取文件。

已认证的非计量 Relay 会话启用穿透时，可在符合条件的附件和工作区预览区间 GET 上发送 `Want-Repr-Digest: sha-256=10`。Host 返回整个文件的 [RFC 9530 表示摘要](https://www.rfc-editor.org/rfc/rfc9530#section-3)。附件使用入库时的摘要。工作区预览按需从已授权的文件句柄分块读取，每块 64 KiB，发送前再次检查文件元数据和授权。普通读取不增加文件扫描。

Node Host 可在已认证的 WebSocket 身份应答中声明支持更小的上传回补批次。对每个明确提出请求的文件流，Host 在开始读取请求体时检查当前 Relay 计量策略。计量链路、无法判断或旧客户端使用普通回补。此优化不更改文件大小上限、授权、撤权或存储校验。

自动模式下，已启用的 Node 对等 Host 通过 Relay 完成身份验证后，也可以主动建立 WebRTC 应用直连。「允许自动打洞直连」同时控制发起和接收。设备绑定和目标 Host 都须允许穿透。直连不要求 Relay 开启 UDP 监听。关闭穿透会终止数据通道，WebSocket 仍可用。普通直连使用配置的 STUN 列表，STUN 服务和配对端可能获知公网地址。

支持增量交换候选时，Node Host 最多等待 1.5 秒生成初始描述。每个 STUN 查询从启动起最多等 3 秒，迟到的映射通过原套接字继续收集。收到首个映射后最多再等 40 毫秒，让其他接口加入初始描述。有可用的公网 IPv6 候选时，发起方或已看到对端 IPv6 候选的应答方最多再等 180 毫秒。各接口只在本次协商中共用系统 DNS 解析结果。旧版协商仍保留 1.5 秒的 STUN 窗口，专用 UDP 对等中继不使用公共 STUN 服务。

主机进程检测到唤醒或网卡地址变化时，会通知已启用的对等连接。在每轮检查结束时，若有自动模式下经 Relay 连接的对等 Host 或符合条件的路径提示订阅者，3 秒后复查网卡，否则等待 15 秒。环境无法读取网卡信息时保留上一次结果。收到连续通知后，SDK 会合并探测，保留仍可用的数据通道和已发送的写请求。

允许穿透时，目标 Host 在唤醒或网卡地址变化时也会向已配对且请求 `pathHints=1` 的 Relay 备用事件流发送可丢弃的 SSE 注释，最多每 5 秒一次。注释不含地址，不写入事件记录。撤权或关闭流时移除订阅。

自动连接对等 Host 时，原生适配器把旧 WebSocket 下载是否正在由接收端控速告知客户端调度器。该读取只查询已打开的连接，不发起网络探测。

在自托管 Node Peer Relay 试点中，两台 Host 都要设置 `RAMULUS_RELAY_PEER_UDP_ENDPOINT=udp://relay.example.org:4319`。目标 Host 仅在允许穿透、地址与配置一致且设备授权仍有效时接受已配对 Noise 会话的 `POST /api/host/session/peer-relay`。UDP 公钥来自该 Relay 的控制连接。仍按 Relay 路径授权和计量。授权变化或关闭穿透都会终止该路径。详见 [Relay 设置](../relay/README.zh-CN.md#端点一览)。

浏览器 Peer Relay 要求目标 Node Host 和对应的 Relay 同时设置 `RAMULUS_RELAY_PEER_WEBRTC=1`，并使用数字 IPv4 UDP 地址。仅已配对的 WebSocket 可以协商专用 Noise 通道。Host 向该 Relay 注册双方的临时 ICE 凭据，仅接受配置地址作为远端候选。直连会等数据通道打开后再绑定 DTLS 身份，并声明 64 KiB 接收上限。

主 Relay 和 `RAMULUS_RELAY_ADDITIONAL_URLS` 可为同一台 Host 服务。当前配置在这些入口之间共用一对凭据，请只配置同一管理方信任范围内的入口。仅主入口公布配置的 UDP 和浏览器 ICE 地址。对等 Host 启用期间会比较已验证的区域路径，停用后停止探测。

注册状态优先采用在线的主区，主区断开时采用首个在线备用区。每个请求按实际进入的注册连接判断计量档与配额。未知、免费或额度紧张时使用保守的信用批次与媒体限制。存量流不能继承后续连接提升的权限。公共 webhook 与邀请地址探测只走主区。备用区反复被取代后暂停注册，重新加载配置后才会再试。

隔离的 Node 试验可将 `RAMULUS_RELAY_EGRESS` 设为 `observe`、`fair`、`pace` 或 `adaptive`。对等 Host 可分别启用 `RAMULUS_RELAY_UPLOAD_PACING=1` 与 `RAMULUS_RELAY_STANDBY=1`。默认均关闭。可调用 `host.peers.withdrawUploadPacing()` 或 `host.peers.withdrawRelayStandby()` 撤回本次运行中的相应对等连接策略。Node 注册句柄还可调用 `withdrawSecondary(index)` 停用单个备用区，通过 `regionEgressStats()` 查看分区统计。启用前请阅读[试验与恢复指南](../../docs/zh-CN/architecture/relay-modernization.md#注册连接试验)。

Host 按实际接入的注册连接绑定 Relay 请求。客户端提交的请求头无法指定计量档。注册断开、换代或失去非计量资格时，该请求的额外权限立即失效。已连接的 Computer HTTP 查看端会原地切换到 Relay Lite，停用音频并降低关键帧频率，其他注册连接保持各自的媒体策略。恢复非计量档后，只有新请求能获得新权限。

浏览器向有权读取会话所在工作区的查看者发送允许丢弃的 `browser-cursor` SSE 帧。只有成功且位置已知的 Agent 动作才会产生光标帧。Host 不在帧中传递选择器、按键或表单值。电脑控制通过原生控制套接字单独传递光标显示信息，控制权结束时收回光标。

对于[原生提问](../../docs/zh-CN/architecture/native-capabilities.md#提问)，Host 会校验回答，并在会话记录中遮盖秘密字段。非阻塞问题会触发通知，Agent 仍保持运行状态。消息回复在回合进行中通过插话送达，回合完成后则交给交互调度器。补答时，新回合的接纳、问题状态更新和原始回答回执在同一事务中提交。

Host 在处理跳过操作前检查 `skipPolicy`。跳过消息问题只关闭原会话中的对应条目和通知，不插话也不创建新任务。部分回答仅引用已作答的问题。跳过原生 RPC 问题与正常作答共用一次性回传机制。回答已经在发送时，Host 会拒绝跳过。

单独读取待回答问题时，Host 返回 `Cache-Control: no-store`，以便客户端在提交较慢时核对最新状态。

本地操作员可在远程访问中关闭「允许自动打洞直连」。此设置默认开启，也适用于没有保存过该选项的旧配置。只有通过 Relay 认证的已配对设备才能申请 WebRTC 应用数据通道。候选收集使用共享 STUN 列表，对端可能看到本机 IP 地址。Host 固定信令会话的设备 Noise 公钥，每次请求都检查原设备授权。关闭开关、修改授权或轮换令牌会关闭受影响的通道。电脑画面和托管 TURN 权限保持独立。

已配对设备可以把首次快照或事件流订阅合并到 Relay 身份验证请求。Host 只接受经过 Noise 认证的 Relay 会话、匹配的 Host ID 和数据代次及有效设备凭据，随后通过原有的只读处理器执行范围过滤、ETag 校验和游标恢复。此优化不适用于写请求。

数据库 v30 移除跨设备草稿存储。Host 继续处理阅读位置、最近标签、附件上传和命令回执。详见[本机草稿恢复](../../docs/zh-CN/architecture/retire-draft-sync.md)。

主快照、延迟切片和模型响应共用 16 MiB、16 项的缓存，计入压缩内容。延迟读取只加载可见性判断所需的 Agent。200 和 304 响应均用 `X-Ramulus-Seq` 返回游标。SSE 先订阅，再固定回放上界。每次读满 500 行或累计达到 512 KiB 后停止，最后一条事件保持完整。周期写回失败后重试仍在生成的条目，以最新内容为准。中断后再次发送时从最近一轮向前读取，到达投递边界即停止。

短词历史检索在选取最新 1500 条文档之前应用可见性和会话筛选，多读一条判断截断，返回命中前仍逐项校验。

`GET /api/workspaces/:id/file-preview/playback` 对每次请求检查文件访问权限和免费中继确认。首次请求探测时长和轨道。带 `part` 和 `etag` 的请求使用支持可定位 `fd` 输入的 FFmpeg 和 FFprobe 按需生成 MP4 分片。视频需要 `libx264`。Host 最多并发运行两个任务，不保留转码文件，文件版本变化后会拒绝旧请求。直连播放和原件下载独立可用。

工作区文件预览（`GET/HEAD /api/workspaces/:id/file-preview`）、已上传附件（`GET/HEAD /api/attachments/:id`）、Companion 产物（`GET/HEAD /api/companions/:companionId/artifacts/:artifactId`）以及短期签名媒体流票据（`POST /api/workspaces/:id/file-preview/ticket`、`POST /api/attachments/:id/stream-ticket`、`GET/HEAD /media-stream/:ticket`，支持 `?download=1` 附带 RFC 5987 `Content-Disposition` 文件名）均支持符合 RFC 9110 的单区间 HTTP `206 Partial Content` 流式传输，并实时校验授权撤销与路径包含边界。工作区图片预览同时提供有界 LRU 缓存缩略图（`?variant=thumb&maxEdge=1280`，上限 `2560px`），底层通过 `sips`/`ffmpeg` 配合文件头尺寸探测、长图/宽图纵横比保护、PNG/透明通道无损保留、不透明照片高质量 JPEG（`q=88`）压缩，以及对 `<= 512 KiB` 或尺寸已在上限内的图片自动原图直出。

经过身份验证的 `GET/HEAD /api/workspaces/:id/file-preview?path=…&download=1` 请求可以读取压缩包等原始文件，沿用下载票据的路径和权限检查。Host 将下载上限设为 4 GiB，忽略缩略图参数，并以沙箱附件形式返回文件。普通预览仍使用原有的格式白名单和大小限制。

客户端可通过 `POST /api/genui/:id/assets/:assetKey/download-ticket` 请求下载音视频原件。Host 校验卡片的访问权限及其对资源的引用，要求建议文件名保留归档扩展名，并签发绑定设备授权、仅用于下载的流票据。

离线语音模型通过 Host 托管的 Sherpa-ONNX 运行时，为输入框本地听写（`POST /api/voice/transcribe`）与已上传音频附件提供离线转写。

升级后，Host 读取语音设置时将已下架的 Whisper 和 Fun-ASR Nano 选项映射到 SenseVoice Small INT8。下次保存设置时写入新选项。其他偏好与已下载文件保留。若未安装 SenseVoice，听写会使用其他已安装的受支持模型。若没有可用模型，请在「设置 › 语音与朗读」下载一个。

使用云端听写时，Host 将 16 kHz 单声道 PCM16 音频流发送到所选的外部服务。操作员配置服务地址，服务商密钥保存在 Host 密钥库中。每段录音与调用方绑定，音频分片从序号 0 开始连续提交，累计上限为 25 MiB。序号重复或跳号时，Host 返回 409，不转发该分片。超过上限时，Host 关闭音频流并返回 413。调用方可通过 `POST /api/voice/preview/discard` 取消录音。

X-ASR 通过需鉴权的 `/api/voice/preview` 接口按顺序接收 16 kHz 单声道 PCM16 增量音频。每条流按设备授权与录音隔离，限制存活时间、队列和音频长度。另一个进程可用 Qwen3-ASR 分句定稿。托管桥接模块仅向 Qwen3-ASR 传入前 64 个标准词条。Host 对预览和定稿使用完整词表，单次替换时优先匹配较长文本，长度相同时优先使用标准写法。若词表超出旧客户端的容量或包含别名，Host 对该客户端省略词表，以 HTTP 409 拒绝覆盖词表，其他设置仍可编辑。命令行回退在识别后统一拼写。离线合成支持指定读音。请求压缩播放时，主机可用支持 MP3 的本地 FFmpeg 在内存中压缩音频，缺少编码器时仍返回 WAV。

Host 分别用独立的 Sherpa 子进程识别和合成语音。自带动态库的 Node 插件可与旧版托管 CLI 共存。未自带动态库的插件需要版本匹配的托管运行时（2.0.4）。显式安装会升级运行时。离线推理仍可使用已安装的 CLI，无需下载。每个进程只保留一个模型，在最后一次使用 60 秒后释放。Host 在各进程内依次处理请求，每段录音都使用独立的识别流。`POST /api/voice/prepare` 预加载当前识别模型，无需发送音频或下载模型，权限与转写相同。自定义可执行文件或缺少兼容 Node 桥接模块的环境仍使用命令行推理。

离线朗读默认使用 [Kokoro v1.1](https://k2-fsa.github.io/sherpa/onnx/tts/all/Chinese-English/kokoro-multi-lang-v1_1.html) 读中文、[Kokoro v1.0](https://k2-fsa.github.io/sherpa/onnx/tts/all/Chinese-English/kokoro-multi-lang-v1_0.html) 读英文。Host 按需下载并校验各包的 SHA-256 摘要。安装两个包后，Host 优先使用合成请求指定的语言，否则在本地识别。夹杂英文术语的中文使用中文音色，其他语言沿用当前选择。显式指定模型或发音人时优先使用指定值。用户指定的读音优先于 Sherpa 词典。没有本地模型时，合成接口返回 `tts_model_not_installed`。

在运行 macOS 14 及以上版本的 Apple Silicon Mac 上，「设置 › 语音」可通过 Host 托管或系统 `uv` 安装锁定版本的 Qwen3-TTS 1.7B CustomVoice MLX 4-bit 权重及独立 Python 环境。用户显式触发下载后将拉取运行时与 2.31 GB 模型文件；Host 支持权重断点续传，并在激活前校验两个权重文件的 SHA-256 摘要，随后全部合成均离线完成。选中 Qwen 启动 Host 或启用该音色时，后台会预备一个推理工作进程；该进程增量解码音频、顺序处理排队段落，并在空闲 60 秒后默认释放模型（开启「保持模型就绪」偏好则会在朗读间隙保持常驻）。主动取消合成会直接终止该进程。合成接口向流式调用方输出 24 kHz 单声道 L16，向文件调用方输出 WAV。

Host 服务负责权限裁决、事务提交、资源所有权、执行编排与持久化存储。

默认快照包含每个 Agent、协作会话与委派任务组合下的最新一份报告，以及所有被委派任务或其上下文交接直接引用的报告；时间戳相同时按报告 ID 排序。快照字段 `reportProjection` 将该视图标示为 `latest`。带参数的 `GET /api/snapshot?reports=all` 在同一快照序号下返回全部可见历史报告；编排报告列表接口亦支持通过 `reportId` 精确读取历史报告。

已认证的 Agent 可请求跟进自己发起的委派。Host 用 500 毫秒合并报告和发给父 Agent 的本地阻塞性问题，重新核对父子 Agent 后仅发送引用。父 Agent 空闲且可用时会启动一轮编排任务。忙碌时，Host 尽量把更新合并到队尾未经编辑的通知中。进度报告留在队列，完成、失败、阻塞和待答问题可通过原生引导送入当前轮。已停止或归档的父 Agent 不会被唤醒。Host 在启动轮次或加入队列的同一事务中清除待通知状态，重启时恢复尚未处理的通知。报告和回复均不授予额外权限。

`agent.reply` 分开记录问题的回答和消息的投递。Host 通过调度器唤起空闲且可用的本地工作 Agent，或保存一条待发消息。阻塞性问题尚未回答或答案仍在队列中时，委派任务不会自动标为完成。回答或取消问题后会移除尚未发送的问题通知。交接目标忙碌时，交接消息排入后续轮次。

Host 使用 Hono 与 `@hono/node-server` 提供 HTTP/SSE 服务，使用 `better-sqlite3` 驱动 SQLite。它统一装配全部 21 个内置外部 CLI 适配器（`@ramulus/agents`）以及动态注册的自定义 ACP / 官方 ACP Registry Agent（内置 `@ramulus/engine` Harness 当前已从 Host 与产品表面断开），并集成 Host `SecretVault`、可选隔离账号配置档、四通道 `AuthSession` 认证编排器及原生全局优先的软件管理器。

Kilo、Factory Droid 和 MiniMax Code 显式绑定 Magpie 后，Host 通过回环地址读取模型目录，并在私有 `agent-gateways` 目录下准备配置。Factory 账号密钥与网关认证分开处理。Droid 未登录时可显示已配置的 Magpie 模型，状态仍为 `needs-login`。重新连接相同默认网关时保留档案。升级前已存在的同名自定义条目继续使用原 ID 并优先生效，移除后恢复内置条目。

## 视频工作室

视频工作室通过工作区接口 `POST /api/workspaces/:id/studio` 接收请求。Host 验证工作区、身份、轨道、源路径和剪辑版本。工程元数据按工程保存于 Host 私有数据目录，不再增加工作树这一层。自动生成的录制、摄像头轨道、壁纸、导出文件和导入素材也都保存在 Host 私有 Studio 存储中，Workbench 通过受限的 `.ramulus-studio/...` 媒体路径访问它们。请避免将私人录制放入共享仓库。用户仍可选择保留工作区原文件并使用工作区相对路径导入。正常停录后可启动本地处理或将剪辑请求发送至选定的可写 Codex 对话。中断的任务须复核。收件箱扫描不会启动采集设备。

Agent 读取已存快照，不触发恢复写入。Agent 只能取消自己在同一工作区发起且仍在运行的任务。转交 Codex 时必须匹配可写会话资格和当前工程版本。录制、摄像头上传和再次转交均由操作者控制。

### 时间线兼容与写入

客户端通过 `timelineV2=1` 协商并检查 `capabilities.timelineV2`。打开旧时间线不会迁移磁盘上的效果。首次写入需要独立效果、`mix` 或 `output` 的版本时，存储层会将上一个版本的原始字节备份到私有文件 `legacy-vN.json`。先写入编号版本，再替换 `current.json`。历史读取会拒绝超过已提交版本的编号。如需回退，请保留升级后的工程和媒体，另用升级前数据的独立副本供旧 Host 读取。

列出工程时隔离内容损坏或版本不支持的记录，其他工程仍可访问。直接打开受影响的工程仍会报错。文件系统错误照常报告。

仅限本地操作员的 `pictureWindows` 读取从获授权工程解析所选录制段，在探测显示时间前后核对版本。导出时重新探测输入，先覆盖再重采样。凡是会让旧工程需要新版读取器的修改，受托 Agent 均需升级权限，包括首次添加混音或输出档位。

未声明此能力的读取端在 `list` 中看不到不兼容的工程。直接访问该工程或写入需要新格式的数据时返回 `studio_upgrade_required`。不得通过移除效果生成旧版预览。`save` 和 `render` 会检查完整时间线、4 MiB 的请求上限和当前工程版本。版本过期时返回 `studio_version_conflict`，工程忙时返回 `studio_busy`。响应不确定时，通过 `get` 核对 `lastOperation` 和版本。去重仅覆盖同一操作者最近一次匹配的 `operationId` 和请求，下一次写入可能替换该记录。

工作室仅在整句文字匹配时使用本地识别器的词元时间或 WebVTT 行内时间。普通 SRT、没有逐字时间的字幕和校正后的文字按句显示。macOS 将所选样式和当前词的强调烧录进视频。外置 SRT 使用相同的分页时间，强调变化时不重复字幕。无法烧录时，主机提供外置字幕并返回 `captions_external`。

声明 `fps120=1` 的客户端可以读取和编辑 120 帧/秒时间线。旧版客户端会看到 60 帧/秒的兼容视图，尝试用它保存或渲染并覆盖原工程时会收到版本冲突。新导入的素材按屏幕视频的平均帧率选用最接近的受支持档位。帧率缺失或无效时默认使用 30 帧/秒。已有工程保留已保存的时间线。打开 120 帧/秒工程需要兼容的 Host。

在 macOS 上，Host 每个进程仅请求一次 AppKit 标准指向手形及其热点。工程包含独立指针轨道时，使用新版 SDK 的本地操作者可以预览导出时使用的同一份图像。图像不写入工程，也不发送给 Agent。系统图像不可用时使用工作室内置手形。

携带 `?cursorEffects=1` 的客户端可读取高级指针字段，旧客户端收到兼容视图。旧版保存或渲染可能覆盖已有指针设置时会返回冲突，请在新版客户端重新打开。支持 `timelineV2` 时，`suggest` 对有效点击分组，返回候选效果和跳过计数，不写入工程。分析可以在处理语音标记后应用多个候选。锁定片段、已有运镜、被遮挡的点击和已忽略的建议都会限制候选范围。旧版分析仍使用单组点击。

Host 比对锁定片段及其效果，也检查锁定效果引用的素材和速率。请先单独保存解锁操作，再修改对象。若保留的源画面上不透明遮挡的覆盖并集缩小，须由操作者复核。`reviewEdit` 返回一次性 `reviewId`，绑定操作者、工作区、工程、版本和拟提交的时间线，最长有效期为 5 分钟。Agent 无权取得该凭据或削弱保护。`studio_marker_private` 会阻止 Agent 访问、运镜建议、继续分析和渲染。如需继续，请导入已脱敏的副本。

### 录制与恢复

开录和续录时，Host 会核验目标、当前权限、驱动能力和屏幕隐私策略。`separateCursorTargets` 决定独立指针的可用范围，旧版窗口标记不能启用显示器或区域采样。`shortcutHints` 需针对焦点窗口单独开启。仅使用兼容客户端的操作者可查看记录的动作或开启 `showShortcuts`。[原生驱动](../../native/computer/README.zh-CN.md) 在写入磁盘前过滤输入。输入轨中断可能导致当前段结束。停录结果不确定时，请先核对已保存的录制，再决定是否重试。

桌面端启用 `guardControls` 后，工作室运行时从录制状态落盘起计时 15 秒。确认须匹配操作者、原请求、工程和活动会话。未确认时关闭对应会话，屏幕素材交给中断恢复流程。重载请求处理程序或普通查回结果均保留原期限。

新录制的独立指针轨道在鼠标静止时默认保持可见，可手动开启静止隐藏。离开窗口时仍立即隐藏。未设置该选项的旧时间线沿用原有的间隔处理规则。波纹点击反馈与运镜缩放补偿共用输出画面的显示时间戳，指针改变尺寸时仍保持落点稳定。

录制显示器或区域时，Host 会检查预览、提词器和控制条的窗口 ID 互不重复，再交给原生排除过滤器。macOS 上选择人物抠像的片段在初剪时使用抠像布局，保留摄像头原片供切换布局。Host 声明 `cameraMp4`，将分片 MP4 或 WebM 人像轨重新封装为可定位播放的文件，无需重新编码。新录制的时间线、MP4 成片和轻量预览沿用录制帧率。继续录制时，工程保留各段中最高的帧率。轻量预览与成片检查共用一次解码，预览文件小于 22 MiB。即使预览编码失败，Host 也会完整检查成片。

开录前 Host 同步隐私设置并再次核对录制目标。暂停后续录不能将选区静默扩大到整屏。区域录制和显示器独立指针采集要求驱动支持 `studioDisplayGeometry`。开录回执丢失时，仅关闭受影响的会话。驱动返回 `studio_generation` 时，Host 据此限定停止请求。

视频工作室检查本机 FFmpeg 编码器、滤镜、封装器和 FFprobe 的可用性。每次渲染使用独立私有目录。Host 先完整解码最终文件，检查 MP4 音视频流和时序，或 GIF 画布、逐帧延时和循环，再写入 `review.json` 并关联成片。报告分别记录 `requested`、`effective` 和 `actual`、文件名和字节数，并保留旧版摘要。`projectVersion` 表示输入版本，`deliveryVersion` 表示含有 `outputs.delivery` 的成片版本。GIF 直接播放无声动图。MP4 代理生成失败时仍可使用已校验的主文件。

对于新上传的 MP4 摄像头轨道，Host 会在回放和导出所用的文件中平滑短时出帧抖动。原片和首尾时间戳保持不变，中间各帧的时间调整不超过时间线的一帧。WebM 或缺少所需 FFmpeg 滤镜的 Host 沿用原始时间戳。

单文件上传与导入优先保存视频流时长，缺失时用容器时长。与屏幕段完全错开的上传会被拒绝，可继续重试。录制的人像尾部缺失超过 80 毫秒时提示 `studio_camera_partial`。`review.json` 可选的 `cameraCoverage` 列出成片引用且可计算覆盖范围的录制段序号、附加状态、屏幕时长、可用区间与缺口。时间以原屏幕段的毫秒计，含起点、排除终点。报告省去上传标识和文件路径。

Host 将录制恢复绑定到操作者、工作区和原始请求。丢失回执时通过查询核实。可用空间不足 256 MiB 时拒绝开录。录制期间低于 512 MiB 时，Host 临时返回 `studio_storage_low`，不改写历史。启用口述标记的工程从开录起就进入待审状态。中断恢复的麦克风音轨需通过本地扫描才能交给 Agent。

操作者可用 `reviewMarkers` 在已保存版本上单独复核，期间不改动剪辑或启动渲染。录音缺失或只保留了一部分时，必须先查看画面并明确确认。Host 在本机核查所有保留的麦克风录音，包括已剪掉的段。补录无法代替原声核查。文件不可读或取消复核时继续阻止访问。检出隐私标记会阻止 Agent 访问和导出。通过后保留原有音轨警告和时间线。

启动原生录制器前，Host 在私有存储中保存待恢复的屏幕路径和本段轨道选择。轨道记录只包含麦克风、系统声或应用声、独立光标和快捷键提示的开关，不保存设备名和输入样本。开录或续录的响应丢失后，操作者可以重发原请求。Host 核对请求后检查屏幕文件和实时会话。启动期间剩余空间降至 128 MiB 以下时，Host 关闭录制器，保留已写入的画面供恢复。确认录制器关闭且没有写入画面时，恢复原有工程状态。

暂停或结束时，Host 先核实操作者与会话并停止屏幕录制，再刷新输入权限或探测导出工具。暂停、结束和重启时都优先使用最终清单的首帧时间，其次使用通过校验的 `studio.clock.json` 检查点。即使麦克风文件可读，若它比恢复后的屏幕提前超过 500 毫秒结束，仍按中断处理。保留可读的前段，复核口述标记前需要明确确认缺失的声音。

录制系统声或应用声时，若音轨提前结束超过 500 毫秒或包间空洞累计超过 500 毫秒，Studio 会保留可读音轨并单独提醒。统计不含开头对齐和不超过 1 毫秒的微小间隔。旧版清单只给出总填充量，此时 Host 额外预留音轨时长的 0.5% 用于时钟校正。恢复时还会核对可读音频文件的实际时长。导出后仍保留提示，已完成的麦克风口述复核继续有效。

新录制段只纳入已选择的轨道。恢复时，若选择记录缺失或与屏幕路径不符，则不挂接这些辅助轨道。旧录制段沿用既有恢复规则。正常停录和中断恢复都要求原生端已完成光标清单，且录制时段内至少有一个有效位置，才能启用光标工具。

中断恢复和编辑使用同一把锁，并在锁内核对最新版本。自动分析升级旧版时间线时，回退副本逐字节保留分析前的工程。

即使驱动无法写入中断标记，工作室也能通过心跳发现写入器停止。Host 核对会话、归属、输出目录和录制代次后才接受中断原因。操作者下次读取时，Host 对该段执行一次收尾。若恢复时空间不足，只有受影响的工程卡片显示**请释放空间**。再次打开时从已保存的版本重试，保留相机分片的关联。

操作者重新打开中断的录制时，工作室会单独检查录屏。若 MP4 尾部截断，可复制到最后一个完整分片为止，并要求解码成功。画面可用时再逐条检查现有音轨。工作室保留可读取的轨道，对无法读取的音轨给出提示，原文件保持不变。恢复后仍显示录制中断，须复核后再处理。

`cameraChunks` 在工作区的工作室接口下增加仅供操作者使用的 `/camera/chunks` 路由。每次上传绑定一个工作区、工程、录制会话和段号。`init` 记录人像时间偏移后，`append` 以序号 0 发送 MP4 文件头。Host 检查后续分片的大小、时间、摘要和媒体内容，写入清单后再确认。相同请求重试时复用确认结果，同序号内容冲突时拒绝写入。遇到缺口后，即便收到后续分片，`recoverableMs` 也不会越过缺口。

此端点的浏览器预检允许 SDK 用 `x-studio-camera` 请求头上传二进制分片。实际上传仍须通过本地操作者授权，并匹配工作区、会话和录制段。

在声明 `cameraAbandon` 的 Host 上，若屏幕录制无法恢复，操作者可明确放弃该中断段。Host 核对上传归属、会话、工程版本、段号和确认时的字节数，持久保存 `abandonedCamera` 后再释放分片。原始屏幕文件与历史版本均保留。若已有录制段，工程回到暂停状态。若没有其他段，则保留取消回执。

屏幕已恢复且操作者已决定如何处理人像后，工程恢复为就绪，并保留中断提示。暂停中的录制仍保持暂停。录制期间 Host 每 30 秒核对所属会话及录制目录。连续两次未获确认后停止查询，保留原生端空闲回收机制。所属会话或目录改变时结束跟踪，不停止替代录制。

收尾时会核对当前录制段和版本。完整人像轨必须连续，计入偏移后，终点与录屏相差不得超过 80 毫秒。这项上传检查只核对终点，整段音画是否同步仍须回放核验。操作者可重试、明确保留从头连续的部分并接受 `studio_camera_partial` 警告，或仅保留录屏。人像待处理时不能续录、分析或渲染。兼容的录制段仍可使用单文件接口。重试时保留已有的剪切点、遮盖、字幕、锁定片段和相机布局。空间不足时返回 `studio_disk_space`。工作室仅在确认工程版本未推进后清理临时素材。

### 渲染与审片

本机操作者可向现有工程导入 PNG、JPEG 或 WebP 壁纸，图片上限为 32 MiB 和 4800 万像素。Host 在私有 Studio 目录中新建文件，渲染时通过受限媒体路径解析。Studio 素材可以从本机导入并被其他工程复用，只有没有工程引用的素材才能删除。导出采用居中铺满裁切，可选背景虚化。

新建草稿默认使用 Lagoon 背景，已有草稿沿用原背景和缺省规则。内置壁纸由渲染器本地绘制。独立鼠标轨道支持五种样式、轨迹平滑和静止一秒后隐藏。已嵌入录屏的指针保留在原画面中。

渲染器先在源坐标中应用不透明遮挡，再裁剪、运镜和放大。GIF 重采样边界附近会扩大保护时间，合成点击音效前会过滤已隐藏的指针事件。封面从核验后的母版提取。原始媒体、此前的导出文件、语音和字幕中仍可能包含隐私信息。

Video Studio 在相机与音频辅助轨的票据地址上携带 `studioTrack=1`。工作区媒体服务每次为只指定起点的字节范围返回最多 2 MiB，让暂停的轨道释放 HTTP 连接。明确指定起止位置的范围与下载保持原有行为。

预览与渲染共用 `studioAudioPlan`。Host 从私有素材库解析背景声和旁白区间。Agent 可复用已存混音中的音频路径，新增素材库音源需由操作者完成。最终的 48 kHz 混音支持降噪、淡入淡出和人声避让。测量值均为有限数时，整片响度标准化以 −16 LUFS 和 −1.5 dBTP 为目标。即使存在 AAC 音轨，也须检查 `silent_audio` 警告。

配音替换、原声静音和淡入淡出使用累计的 48 kHz 采样位置。开启降噪或人声避让后，主声使用独立的双声道浮点 PCM 轨道。开启避让还会分离背景声。每增加一条临时音轨，每秒多用 384,000 字节。静音区间填入等长静音。整片连续处理噪声门、主声增益与侧链压缩，跨剪辑和相机切换保留起落过程。响度测量与归一化两遍使用同一套与成片对齐的混音。

切换人像布局时，快捷键提示可跨越渲染分段。Host 先依据原始剪辑和最终源画面保护区间检查整次按键，再把允许显示的帧分配到各段。补录旁白时，保留部分延续原采样时间和音量曲线，包括切点落在淡入或淡出期间的情况。

开启字幕且有字幕文字时，Host 在绘制前先写入 `subtitles.srt`。将字幕烧录到画面中需要 macOS 上的 AppKit。无法绘制或绘制失败时，`captions_external` 提示使用独立字幕文件。SRT 保留字幕文本和时间，不含逐字强调或外观样式。

渲染前，Host 会重新核对编码能力。母版核验失败会阻止交付。仅在工程状态为 `complete` 或 `review` 且 `outputs.delivery.version` 与当前版本一致时展示实测结果。分享前请在 `review.json` 中复核警告。详见[录制与剪辑指南](../../docs/site/zh-CN/guides/video-studio.md)。

## 从仓库运行

```sh
pnpm host
```

默认监听地址为 `http://127.0.0.1:4317`。可使用 `--port` 指定其他端口，并在 CLI 或 Desktop 中设置对应的 `RAMULUS_HOST_URL`。默认情况下，Ramulus 将隐藏的内部状态置于 `~/.ramulus`（`host/`、`runtimes/`、`models/`、`cache/`、`host-service/`、`desktop/`、`cli/`），与 `~/Ramulus` 下的可见用户空间（`Personal/`、`Companion/`、`Worktrees/`）分离。Nightly 版本将私有状态保存在 `~/.ramulus-nightly`，用户空间放在 `<home>/spaces`，通过回环地址的 `24784` 端口监听，并使用独立的 `ramulus-nightly` 命令。在共享 PATH 目录中，Stable/Beta 安装 `ramulus-computer`，Nightly 安装 `ramulus-computer-nightly`；打包的可执行文件仍叫 `ramulus-computer`。启动修复与卸载会保留来源未知或属于其他渠道的旧 Computer 链接。Stable 与 Beta 继续使用现有的 `ramulus` 命令和 `4317` 端口。设置自定义 `RAMULUS_HOME` 时，用户空间会自动隔离至 `<RAMULUS_HOME>/spaces`（仅在需要单独重定向时才通过 `RAMULUS_SPACES_DIR` 覆盖空间根目录，或通过 `RAMULUS_PERSONAL_DIR` 单独覆盖个人空间）。

使用 `pnpm dev:host` 启动两级 Host 热重载（`src/dev.ts`）：无状态 HTTP 路由、命令与工作区处理器的改动会在进程内热替换，不断开 SSE 连接、PTY 终端或运行中的 Agent 会话；有状态内核或工作区依赖包改动则触发防抖后的优雅重启，并复用预热的执行器发现缓存。传入 `--defer-busy`（或按 `p`）可等待活跃 Agent 轮次结束后再执行 L2 重启；按 `r` 立即重启，按 `h` 手动触发热替换。并行运行多个实例时，请使用各自独立的端口、产品主目录与个人工作区目录。

入口进程在故障恢复开始前即持有 Host 数据目录的独占租约，直至进程退出。本机 Desktop 与 CLI 服务控制可管理由其监督进程启动的实例。退服 HTTP 监听器时会同步关闭该监听器接受的 Computer 媒体 WebSocket，随后等待 Host 自有资源全部清理完毕，仅在全部步骤成功后才记录干净关闭状态。

运行 `pnpm start:web` 可借助本地缓存构建 Web/H5 并启动托管页面的 Host，支持与 `pnpm host` 相同的监听参数；可通过 `RAMULUS_WEB_DIST` 指定其他构建目录。使用 `pnpm ramulus host pair` 生成一次性配对链接。

如需让同一受信任局域网中的浏览器访问，请以 `--listen 0.0.0.0` 启动 Host，并在目标设备打开可达地址对应的配对链接。已配对浏览器可操作该 Host 上的工作区与 Agent，请仅配对受信任的浏览器。

浏览器配对使用仅限当前主机名、带有 HttpOnly 和 SameSite=Lax 属性的 Cookie，名称由 Host ID 和数据代次决定。在同一主机名的不同端口配对另一个 Host 时，原有配对会保留。重启或更换端口也不会改变名称。独立命名能防止误覆盖。浏览器仍会向同一主机名的其他端口发送 Cookie，信任范围不同的服务应使用不同的主机名。

升级时，只有本 Host 已记录且未过期的会话可以从 `ramulus_session` 迁移。通过验证的同源请求将获得新名称的 Cookie，保留原会话身份和剩余有效期。浏览器回传新 Cookie 前，启动时的并行请求仍可完成。确认迁移、退出或撤权后，该会话的旧名称失效。若已提供的新 Cookie 无效，Host 不会回退到旧名称。

## 设备访问

[维护接口](../../docs/zh-CN/architecture/host-continuity.md#web-维护-host) 允许本机操作者、已提权的同源浏览器，或明确授予 `hostMaintenance` 的完整范围管理员设备使用。设备请求需要校验 Host ID 和数据纪元，切换前再核对实时授权。普通 `Bearer`、Agent 和 Companion 令牌不能用于维护。已有设备默认关闭，移除 `admin` 时自动关闭。可选字段保存在现有授权 JSON 中，无需修改数据库结构。

`--preflight-host-db` 还会报告 Host 发布版本和桌面兼容协议。监督进程会在停止当前 Host 前将其与所选构建核对。恢复前，上一个构建也必须通过数据库检查。

桌面端切换 Host 后，已打开的同源网页仍可从上一构建加载当前版本缺少的带哈希文件名的资源。Host 会在返回文件前核对记录的 SHA-256。页面入口和服务工作线程始终由当前构建提供。上一构建的文件或选择记录被替换后，这项兼容措施随即失效。

在「设置 › 本机与连接 › 远程访问」中，使用「允许局域网连接」控制 Host 的局域网监听，再从「设备配对」创建二维码或邀请。在「高级网络设置」中可以配置 Tailscale、自建 Relay 或自定义局域网源地址。邀请仍可包含已配置的局域网源地址，供客户端通过反向代理连接。

新建的本地 Host 默认只监听回环地址，直到操作者确认开启网络访问。Host 只在网络设置尚未被修改时保存首次局域网选择，并在中继注册返回后再次检查。首次设置开启的监听仅使用私有 IPv4 地址和 Tailscale 网段，重启或切换网络后仍遵守此限制。已有手动设置、明确关闭的选择和设备授权保持不变。

当 Host 主监听位于本机回环地址时，自动局域网路由只使用已成功绑定的辅助监听地址。邀请优先采用普通私有网卡地址，其次是已知的容器网桥和隧道地址，最多保留三个局域网地址。网卡尚未就绪或端口被占用时，Host 先等待 2 秒再重试，下一次等待 10 秒，之后每分钟重试一次，直到绑定成功。监听意外关闭时，Host 会撤下对应地址并重试。其他正常监听保持可用。关闭局域网访问会取消重试。

将 `RAMULUS_LAN_ORIGIN` 和/或 `RAMULUS_TAILSCALE_ORIGIN` 设为客户端可达的受信任 HTTPS 源地址。通过反向代理或 Tailscale Serve 终结 TLS，并将 Host API 与流式响应转发至 Host 的 HTTP 监听端口。请使用客户端信任的证书、为同源 Web/H5 会话保留原始请求源、将明文 HTTP 监听器限定在回环或显式受信任接口上，并关闭流式响应缓冲。Tailscale 源地址直接沿用现有 tailnet 及其访问控制策略。

在「设置 › 本机与连接 › 远程访问 › 高级网络设置」开启私有 HTTPS。仅操作者可调用的 `POST /api/host/remote-access/tailscale/serve` 会读取 Serve 配置，从 8443 到 8599 选择首个空闲端口。无法读取配置或端口已用尽时，不提供命令建议。手动配置时先运行 `tailscale serve status`。若 8443 空闲且 Host 监听 4317，可执行 `tailscale serve --bg --https=8443 http://127.0.0.1:4317`。浏览器在每个源地址上独立配对。

写入后，Host 会回查私有 HTTPS 根路径的转发目标，再保存地址。若 Tailscale 提供本机的组网 IPv4 地址和 `.ts.net` 域名，Host 还会校验 TLS 证书和响应进程的身份签名。旧版 CLI 未提供此 IP 地址时，只核对配置。

在启动、系统唤醒或监听端口变化时，Host 可以更新它在同一台设备上创建且未经改动的私有规则，并保留外部端口。Host 身份、设备、地址和旧目标必须全部吻合。手动或旧版本保存的地址、环境变量指定的地址、共享路径、前台规则、Funnel 和已删除或修改的规则都不会被自动改写。检查规则后刷新设置，可恢复已暂停分发的地址。

桌面端与 Host 共用同一次登录时，由 Host 统一续期，新刷新令牌仅保存在凭据库中。已绑定的 Host 会在启动两秒后发送心跳。临时故障会在 30 秒、60 秒后重试，之后每 120 秒重试，直至恢复。若目录服务拒绝缓存的访问令牌，Host 可续期一次并重试在线心跳。续期被拒绝时需在 Host 上重新登录。心跳状态变化日志不包含令牌或上游错误原文。

配置 Tailscale HTTPS 后，通过账号连接的设备会在下次已认证的路径检查时同步地址。若旧邀请未包含 Tailscale，可打开「设备配对 › 已授权设备 › 编辑权限」，开启「使用 Tailscale HTTPS」并保存。此操作更新现有授权，保留凭据、到期时间和工作区范围，不会启动 Serve。两端都需要支持地址更新。

已有局域网授权的设备可通过现有 Tailscale 或 Relay 会话刷新地址。Host 在已认证的路径检查中对当前局域网地址签名。已开启的监听器等待地址时，Host 暂不发送更新。关闭局域网且未配置自定义地址时，Host 发送签名的撤回通知。若旧邀请未包含局域网，请开启「允许局域网连接」，生成包含局域网地址的新邀请，再在设备上使用「重新配对 / 更新路径」。

新 Host 启动时中继保持关闭。用户在手机配对或账号设置时确认允许跨网络访问后，Host 才会向官方中继注册。Host 在注册前和保存凭据前都会检查已存的选择。用户已关闭中继、旧设置缺少选择标记、已有自建地址或环境变量接管时，均不会自动开通。可在「远程访问」修改选择。

如需启用 Relay，可将 Host 指向无状态自动签发的 [Relay 服务](../relay/README.zh-CN.md)（通过 `POST /api/host/remote-access/relay/provision`、「设置 › Host」或 `ramulus host relay --provision`），或通过 `RAMULUS_RELAY_URL`、`RAMULUS_RELAY_REGISTRATION_TOKEN` 与 `RAMULUS_RELAY_ACCESS_TOKEN` 注入静态凭据。自托管区域试点可以在多个 Relay 实例共享同一组凭据时，通过逗号分隔的 `RAMULUS_RELAY_ADDITIONAL_URLS` 增加 Relay origin。启用 Relay 的邀请会包含公开 Noise 身份与每条路由的访问令牌；当 Relay 同时托管 `@ramulus/web` 时，邀请可分享为通用 `https://<relay>/invite#<payload>` 二维码链接，供零安装手机浏览器与原生移动端应用直接接入。注册令牌仅保留在 Host 本机；请确保各令牌私密且互不复用。

本机操作者创建邀请时选择三档访问范围之一：`full`（完整 Host 与文件系统权限）、`all_workspaces`（当前及未来所有工作区）或 `selected_workspaces`（显式指定 Workspace ID）。接收设备在注册前可先核查访问范围。邀请有效期为 10 分钟，注册成功即消耗；精确重试恢复注册会返回同一授权。设备授权有效期为 30 天。停止、应答、运行、终端、配置与注册权限均独立可选；`register` 必须搭配 `full` 访问范围。终端与原生 Agent 均在 Host 当前用户账号下运行，请仅向受信任设备授予对应执行权限。

设备凭据支持在保留原有授权与回执历史的前提下轮换。撤销授权会立即终止该设备的事件流与终端流并拒绝后续请求；已在运行中的 Agent 与终端会保留状态，直至收到授权命令或 Host 关闭。本机服务生命周期与设备管理始终仅限本机操作者执行。

Desktop 与操作者 CLI 共用本机 Host 加密保存的连接注册表。更新注册表时会校验版本号，确保并发客户端能够基于最新连接状态重试。目标 Host 持有设备授权并支持就地修改权限；修改后会关闭该设备的活跃流，促使客户端按新授权重连。

目标 Host 操作者可为指定工作区授予带 `run` 权限的 Agent 委派能力。源 Host 在派发前会通过已配对连接刷新目标授权，并对延迟执行的任务重新核查发起方 Agent 的权限；目标 Host 在准入与派发排队任务前也会实时复核设备授权。就绪的远程 DAG 节点、已完成依赖与已批准审批门禁共用同一派发通道与命令 ID。源 Host 重启后，中断的派发任务可通过原始目标回执完成对账恢复。

具备 `full` 范围与 `register` 权限的设备可以添加、创建及对账修复工作区创建。Worktree 操作拥有独立的授权与恢复命令。设备对 Spec 内容的访问权限在命令、查询、快照与事件中一律跟随所属工作区；全局 Spec 在各工作区范围内可读。

## Workspace 能力库

单项、整行和批量开关在目标不变时返回 `updatedCount: "0"`，不写修订、不发变更事件，也不安排原生同步。`library.setDisabled` 与 `library.setOffHere` 支持可选的 `revision` 并在事务内校验。可预先配置内置执行器，自定义执行器必须已注册。套件在启动时选择。

本机操作者可用 `GET /api/library/skill-storage` 按需查看当前历史引用的快照、缺失目录及历史以外的快照。统计按内容去重，按逻辑字节数计量。检查最多遍历 50,000 个目录项、64 层子目录，遇到限制、符号链接或读取错误时返回 `complete: false` 和 `missingSnapshots: null`。该结果不验证文件内容。备份仍可能依赖当前历史以外的快照，检查不会删除文件。

Host 根据选定条目、修订和来源目录暂存技能更新。复核结果列出变更文件、对同源其他技能的显式调用和新增内容警告。自动更新遇到新增警告会保留原版本。修订可以关联按内容寻址的私有目录，单独调整分配时复用该目录。固定、恢复和导出均重新核验完整目录，包括二进制附件。缺少完整文件的旧修订仍可阅读元数据，Host 会拒绝完整恢复。

项目写入按实际情况记录目标路径、归属、配置键或技能目录、链接目标与修订。缺少归属记录、旧记录无法证明归属或存在本地改动时，保留项目原件。只有操作者能按当前冲突请求有限的文本比较，Host 在返回正文前重新核验两份目录。确认替换时先备份相关文件。只有未固定版本的托管副本支持取回修改。

项目导出使用格式 2。目标 Host 对清单内的资源生成带版本的合并或替换计划。缺少文件、本机绑定、待审批项和冲突分配保持待处理。导出会剔除本机命令覆盖。项目 JSON 可能包含指令和技能正文，传输前请核对目标。每个插件有一个安装范围，Host 单独追踪其命名空间内的命令。插件更新遇到本地修改时会保留原件，直到操作者复核替换。

操作者通过 `LibrarySettings.nativeAssets` 管理原生斜杠命令、Markdown 规则和环境变量引用。全局条目和工作区条目可以重名，工作区文件只写入选中的工作区。原生同步可向 Claude Code、OpenCode、Pi、Gemini CLI 和 Factory Droid 写入命令文件。仅 Claude Code、OpenCode 和 Pi 支持 `$1` 等位置参数，所有目标均支持 `$ARGUMENTS`。规则支持 Claude Code、Kiro 和不设置路径筛选的 Cline 全局规则。每次写入都会记录哈希。冲突文件会保留原样，等待操作者处理。替换或删除已有普通文件前会先备份。便携备份还原的原生资源初始为暂停状态。

例如，在 Host 中导出非敏感变量 `RAMULUS_EXPORT_REGION`，然后在「环境变量」中把名称 `PROJECT_REGION` 绑定到该引用。只有选中的 Agent 启动时才收到此别名。工作区引用优先于全局引用，账号配置中的凭据优先级更高。来源缺失会在能力库中提示。变量值不会写入能力库设置、采纳快照、原生文件或备份。凭据请使用保险库。

本机资源清单仅在可能重名时比较技能目录。Host 保留文件正文，提供相对文件名供核对，另存的副本独立于原目录且默认不分配。无法读取时保留待核对状态。

指令、Skill、Profile、Suite、MCP 服务器与 Hook 均作为能力库目录条目管理，支持两级生效目标（`Global default` 全局默认 + 按工作区启停覆盖）、单条暂停/恢复（`library.setDisabled`）、批量目标配置（`library.targetBatch`）及命名指令集（`library.settings.update`）。目录变更与命令回执随序号事件及历史修订记录（`library_entry_revisions`）在同一事务中提交。`LibraryCatalogService`（`src/application/library/catalog.ts`）按能力库条目优先于内置包的顺序合并 Skill、Profile 与 Suite，并提供 `GET /api/library/effective`。每个新建、分叉或切换执行器的 Agent 都会在提交 Agent 的同一事务中解析并固化不可变的采用快照（`libraryAdoption`，携带 `guidanceScenario`、`systemRouter`、经 `src/application/agents/env-context.ts` 中 `collectWorkspaceEnvContext` 生成的零 I/O `RamulusEnvContext` L0 引导、Profile/Suite 以及多文件 Skill 的 `references/*.md`），在 Host 私有会话目录中暂存原生通用 Skill 与 `ramulus-env` 备用索引，不污染用户主目录或代码仓库；`buildLibrarySkillCommands` / `mergeSlashCommands`（`src/application/agents/slash-commands.ts`）过滤掉 `source === "builtin"` 的 Skill 以保持 `/` 命令选择器整洁，会话恢复时直接复用已持久化的采用快照。

启用 Hook 必须由操作者对当前目录修订版本显式批准（`Ramulus-Agent` 令牌被严格禁止启用 Hook、修改 `library.settings.update`、运行 Hook 演练或管理原生同步）。一旦命令、事件、匹配器或超时发生变更，Host 会清空全部批准记录。打开会话或发送轮次前，Host 会逐一校验已采用的 Hook 仍具备匹配的定义与生效目标。仅限操作者的 `POST /api/library/hooks/:id/test` 可使用样例 stdin JSON 负载执行有界演练。

连接 Composio 时，Host 依次检查 `HTTPS_PROXY`、`ALL_PROXY` 和 `HTTP_PROXY`，然后检查 macOS 系统代理，并遵循 `NO_PROXY`。此规则适用于向 `connect.composio.dev`、`login.composio.dev` 和 `backend.composio.dev` 发出的 HTTPS 请求，包括 OAuth 元数据发现、客户端注册、令牌交换与刷新、API 和 MCP 调用。发现失败时，请检查运行连接器的 Host 的网络和代理设置。

原生同步会保留现有 JSON、TOML 和 YAML 配置文件的 UTF-8 字节顺序标记和 CRLF 换行。即使源文本已经包含 CRLF，托管指令块也会使用一致的换行格式。其他程序仍可能独立改写这些文件。

在 Windows 上，MCP 市场支持粘贴包含盘符路径和 UNC 共享路径的命令。运行时检测使用 Host 管理的 PATH。MCP 健康检查、路由连接与 npm 预安装共用 [Windows 启动器](../../packages/agents/README.zh-CN.md#windows-启动与隔离)。为了让 Git 操作能直接启动可执行文件，Host 在子进程的系统 PATH 末尾追加托管 MinGit 的 `cmd` 目录。

Host 对 MCP 凭据仅保存环境变量引用或 Host `SecretVault` 凭据 ID，以及通过回环保护本地代理（`/mcp/proxy/:entryId`）提供的加密 OAuth 2.1/PKCE 令牌。`McpHealthService` 探测 stdio/HTTP/SSE 服务器并缓存工具列表（`GET /api/library/mcp/health`、`POST /api/library/mcp/check`）。健康报告只列出该条目的 MCP OAuth 账号和已配置的请求头账号。探测不会读取 Claude 或 Codex 的原生凭据文件来猜测登录状态。开启后，`McpRouterService` 在 `/mcp/router/*` 聚合共享 MCP 后端，提供双语按需工具发现（`find_tools`、`describe_tool`、`call_tool`）与隔离的 `run_code` 代码模式子进程工作器（`src/application/library/mcp-code-worker.ts`）。`SkillsSourceService` 驱动 Skill 市场发现（`skills.sh` + 精选目录）、GitHub/Git/本地探测安装、带本地编辑漂移保护的 ETag 缓存更新检查，以及便携的 Skill/Profile/Suite 目录导出与导入。

适配器在 Host 数据目录下暂存会话文件。对已安装的内置适配器，原生同步默认开启，操作者可以全局或按 Agent 关闭。分配资源可能写入全局和项目文件。自定义 ACP 执行器可按其协议能力接收会话资源。账号配置的额外分配仅在会话中生效。原生文件操作限操作者使用，包括 `GET /api/library/global-files`、`GET/PUT /api/library/global-files/:executor` 和 `POST /api/library/global-files/:executor/write-block`。使用 `GET /api/library/effective` 检查预计启动配置，通过 `GET /api/library/entries/:id/revisions` 查看历史。请结合写入记录和冲突状态判断文件是否仍然有效。回执确认了文件操作，运行中的会话可能仍使用旧快照。

项目指令按文件归组。相同分配共用一个区块；内容不同时暂停向共享文件写入，备份后撤回未经修改的托管区块。本地改动需要确认。只有主动开启的工作区会向未注册的同仓库工作树写入。操作者通过 `GET` 和 `POST /api/workspaces/:id/agent-files/write-block` 预览并写入，版本同时绑定文件内容和选中的指令。旧客户端可以新建文件或首次追加区块，替换区块需要最新预览。手动写入原本自动管理的文件后，该文件改由本机管理。

只有操作者可提交 `library.editBatch`。每批先核对修订，再在一次事务中提交。修订过期或条目重复会拒绝整批，已提交的其他批次保留回执。恢复工作区继承时，如果会重新启用全局 Hook，必须确认当前修订。

仅操作者可生成目标 Agent 的项目 MCP 配置片段并预览指令集影响。两种预览均不写文件。确认切换集合时，Host 在命令事务内重新计算预览版本，随后执行文件交付。核实各检出目录时按完整路径、执行器与生效集合匹配交付状态。撤回列表仅含最近一次处理时已确认移除的路径。

便携式跨端 UI 偏好（`user_preferences` 表，服务端强制剥离 Host 策略与本机外观明暗/语言/通知/快捷键/硬件配置）通过 `GET/PATCH/PUT /api/preferences` 以 Host 单调 `revision` 同步，随操作者/设备的 `Snapshot.userPreferences` 下发（对 `Ramulus-Agent` 会话脱敏置为 `null`），并通过 SSE 广播 `preferences.updated`。Host 权威的断线/重启自动恢复策略独立持久化于 `host_kv`（`host.auto_resume`），提供 `GET/PUT /api/host/auto-resume`、随 `Snapshot.autoResumeSettings` 下发（对 Agent/Companion 会话脱敏）并通过 SSE 广播 `host.autoResume.updated`。跨设备持久化通知（`notifications` 表，`src/application/notifications.ts` 中的 `NotificationService`）经由 Host 统一的 `publishNotification()` 管道记录 Agent 审批/提问/完成/失败、Computer/Browser 人工交接、编排门禁/跨 Agent 提问、Companion 消息（遵循 Companion 的 `silent_inbox`/`urgent` 提醒节奏）与失败的计划运行，按 `groupKey` 合并去重，并在对应 Agent、Companion、交接、门禁、提问或计划运行被处理/恢复后自动消解。同时提供 `GET /api/notifications` 与 `POST /api/notifications/{:id/read,read-all,:id/dismiss,clear}`（支持 `agentId`、`companionId`、`scheduleId`、`groupKey`、`groupPrefix` 与 `kinds` 过滤，严格按 `DeviceGrant` 裁权并对 `Ramulus-Agent`/`CompanionTokenPrincipal` 脱敏），通过 `notification.upserted`/`notification.removed`/`notifications.cleared` SSE 事件同步，并统一扇出至本地化零泄露的移动端 APNs/FCM 推送（`src/connections/push.ts`，遵循各设备独立 `device_push_tokens` 语言、`mutedKinds` 与免打扰/勿扰时段规则并自动清理失效令牌）以及云端 Web Push / 邮件告警桥接（`src/connections/cloud-account.ts`）。

移动端 APNs/FCM 载荷会为 Agent、Companion 与 Plan 通知携带严格校验、与渠道无关的目标，并为旧客户端保留规范 `ramulus://` 链接。Mobile 会将支持的内部目标解析为接收版本的 Scheme；云端 Web Push / Email 桥接仍走独立的跨渠道路径。

Host SQLite 数据库（`host.db`，见 `src/storage/db.ts` 与 `src/storage/migrations.ts`）当前处于 schema 版本 `34`（`v34` `worktree_agent_link` 为工作区添加可空的 `linked_agent_id`，从 `v33` 升级时保留已有创建者。`v33` `consolidate_spec_model` 将 9 张旧知识库/Spec/`doc_fts` 表收敛为单一 `specs` 表、将 `scopeFence` 简化为 `{ kind: "spec", specId, allowCodeWrite }` 并通过 `specfs_<specId>` 统一托管 Spec 文件读写，`v32` `add_account_pools` 新增 `account_pools` 与 `account_pool_member_health` 表以支持多账号池与跨重启成员冷却，`v31` `rename_pet_to_companion`，`v30` 移除跨设备草稿，`v29` 统一角色原型，`v28` 新增云端绑定表，`v27` 记录创建工作区的 Agent，`v26` `slim_contentless_fts_and_event_budget`：删除遗留外部原生历史表 `native_sessions_cache`/`native_fts_docs`/`native_fts`/`native_fts_aux`，将对话检索升级为轻量 `conv_fts_docs` + 双层无内容 `conv_fts`/`conv_fts_aux`，新增提权列 `agents.modified_files`，并对历史 `events` 表执行 32 MiB 字节预算裁剪；此前依次经历了 `v25` `retire_design_studio`、`v24` 退服 `mcp_bundles`、`v23` 退服 Wiki、`v22` 授权收敛、`v21` `remove_agent_grants` 与 `v20` `remove_goals`；同时包含 `schema_migrations`、内容寻址 HTML 存于 `<dataDir>/genui/<prefix>/<sha256>.html` 且带幂等 `op_id` 与 FTS5 标题/摘要索引的 Host 托管 `genui_surfaces`、`notifications`、`device_push_tokens`、Worktree/编排/Peer 表、内容寻址 `attachments`、Computer V2 会话/审计/配置表、`vault_credentials`、`agent_profiles`、`executor_bindings`、`account_pools`、`account_pool_member_health`、`turn_usage`、`library_entry_revisions`、`library_settings`、`library_native_applied`、`user_preferences`、`specs`，以及 `agents` 历史提权列与复合索引）。全新数据库会直接原子初始化至 `SCHEMA_VERSION`；`v17` 及以上的已有数据库在迁移前会自动通过 `VACUUM INTO` 生成单文件 WAL 一致性备份（检查两个位置的容量后，在 `<dataDir>` 或 `RAMULUS_DB_BACKUP_DIR` 以权限 `0600` 保存 `host.db.pre-v<N>.<owner>.<operation>.bak`。库外 `host.db.upgrades.json` 记录会跨重试保护验证通过的原始备份，直到核验和启动完成），随后在独占 `BEGIN IMMEDIATE` 事务中按 `v -> v+1` 顺序执行迁移：出错即完整回滚，涉及关闭外键重建表时强制执行 `PRAGMA foreign_key_check`，并严格拒绝降级打开（`user_version > SCHEMA_VERSION`）或早于 `v17` 的旧库。存在升级记录时，原库缺失或变空会阻止新建 Host。v17 必须具备旧版必要表。从 v18 起，预检和启动均要求从直接初始化或 v17 升级第一步开始的完整账本。[备份清理](src/storage/upgrade-backup.ts) 分块计算摘要，在删除已结算的快照前复核文件身份、升级记录、当前数据时间线和每个已提交步骤的备份路径。Host 关闭会取消清理。归属不明的文件保留供检查，显式离线清理也遵守这一限制。受管 Host 进程会通过 IPC 上报迁移进度（`{ type: "migrating", ... }`），使本机监督进程在大型数据库备份与迁移期间自动延长启动就绪超时。

升级预检从已提交的页数中扣除可复用页。这个数字包含 WAL 中已提交的变更，同一页的多次修改只计一次。数据库所在卷为 WAL 预留一份有效数据的空间，再加上待写回主文件的扩容量、可能重建的表及索引大小的两倍和 32 MiB。默认按全库重建估算。空间紧张且迁移步骤都在 v30–33 范围内时，使用 SQLite 的 `dbstat` 统计其他表和索引，保持不变的会话记录和搜索索引只计入 WAL 和备份预算。新备份按有效数据的 115% 再加 32 MiB 预留。同卷时合并计算。重试时可以复用已验证的快照。

未指定构图的新 Companion 头像默认使用角色抠图。Host 随形象保存呈现方式、原图瞳孔坐标和可选的主体选区。仅编辑元数据会复用素材 ID。更新前景可通过 `sourceAssetId` 引用当前静态头像。Host 只接受单张缩略图，核对当前头像后将已存原图与新前景一起保存为新素材。原图已经更换时会返回 HTTP 409。导出角色包时，Host 将当前配置与已存素材合并。Companion 主会话仍只能在已有授权范围内修改当前伙伴。

## 流式输出、分页对话、工具输出与附件

本地安装或移除浏览器后，查询浏览器状态会重新检测可执行文件。之前未找到浏览器时，新会话会重新查找。运行中的会话会保留原浏览器。[Linux 独立启动器](../../scripts/npm/host/README.zh-CN.md) 的安装检查复用同一套检测逻辑。虚拟桌面中通过 Snap 安装的 Chromium 会在 systemd 用户总线可用时向其注册浏览器进程，其他桌面应用继续使用独立会话总线。

串流和截图同时请求冷启动的页面时，Host 只连接一次。取消其中一个请求不会打断其他请求。显式导航在新页面上只加载指定网址。

[浏览器视频发送端](src/browser/video.ts) 可在私网直连时将动态画面升级为 WebRTC。Host 从 `PATH` 查找支持 `libvpx` 的 `ffmpeg`。经票据认证的套接字负责视频生命周期、视口和输入。不支持升级时继续发送 JPEG。已开始播放的视频连接中断时，Host 立即恢复 JPEG，后续有动态画面时可再次协商视频。空闲期间不会定时重试。无需额外的信令接口或公网 ICE 服务器。

查看器协商启用 `controlReceipts` 后，Host 可通过同一条套接字返回 HTTP 控制授权或输入成功的结果。只有租约保存完成或驱动分发操作成功，且会话、操作者和设备授权仍匹配时，Host 才会发送确认。缺少回传路径时，HTTP 结果保持不变。

交互式查看器可在凭票连接的套接字和经过认证的 HTTP 输入之间共用滚动序列。Host 接受更新前会检查会话访问权限、操作者、设备授权和操作权限。每条活动套接字记录最新请求和上一次交给驱动的位置，断开时清除两者。两条路径都会在分发成功后通过套接字发送确认。通过 HTTP 重复提交最新位置时会复用原操作的处理结果，包括失败结果。Host 会忽略套接字上迟到的副本，避免已被取代的 HTTP 请求在取消时中断当前手势。点击、按键和文字均按单次操作处理。

对于已协商的 HTTP 滚动采样，Host 立即预留最后一个序号，按照记录的间隔分发原始位置，每次等待都会扣除驱动耗时。新位置可取代尚未分发的尾部采样，从上一次交给驱动的位置起算差值。只有分发到最后一个位置，才会发送整组的确认。

配对设备观看无头浏览器时，Host 在开始采样动态画面时继续发送 JPEG，让编码器按调整后的尺寸启动。只有配对设备观看时，若首次按带宽调整后仍持续出现采集延迟和丢帧，Host 可进一步降低采集分辨率。画面静止或本地查看器加入后恢复完整清晰度。

连续滚动时，若多次出现两次滚动更新挤在同一采集帧内的情况，Host 可短暂推迟靠近 60 Hz 刷新边界的滚动事件。到达时间在刷新周期中点附近抖动时，沿用上一次的调度方式。定时器最多设置为 12 毫秒，后续输入到达时优先发出等待中的事件。滚动暂停或本地查看器加入后停止调整。关闭画面流会取消尚未发出的滚动事件，包括通过 HTTP 补发的更新。Host 仍会等驱动执行成功后再发送回执。

Host 将各浏览器查看器的刷新率转发给对应的桌面推流连接。浏览器私网编码器初始上限为 60 FPS。接收端可通过 `rtc_playing` 报告 60、90 或 120 Hz。编码器可同时处理两张 JPEG，等待区仅保留最新一张。播放期间，如果编码器持续满载且 150 毫秒没有输出，下一帧就改用 JPEG 发送。Host 将每张 JPEG 的长度一起发给 FFmpeg，编码器无需等待下一张图片即可输出。发送节奏和 RTP 时间戳都以采集时间为准，避免 JPEG 编码耗时波动影响播放节奏。

无头浏览器的查看器共用每次页面更新的 CDP 采集、JPEG 转换和 WebSocket 封包结果。Host 根据采集时间和各连接报告的刷新率发送，丢弃晚到的旧帧，写入阻塞时只保留最新的一张待发 JPEG，运动停止后仍会送出末帧。持续运动时如果多次采集超时，页面可暂时将 JPEG 像素数降至约 83 万，视口和输入坐标保持不变。静止 400 毫秒后恢复原始采集尺寸。如果 Chromium 在 80 毫秒内没有送来首帧，等待中的查看器会共用一次截图。收到实时画面或最后一位等待者断开后，取消补图。对于通过校验的桌面 JPEG 数据包，Host 可以沿用原帧头直接转发。视口尺寸需要修正时会重新封包。更新刷新率期间再次切换屏幕时，Host 会在桥接响应后同步最新值。遇到暂时性错误时，等一段时间后再由后续画面触发重试。 当全部订阅者都是配对设备时，Host 用 12 帧估算 JPEG 带宽。连续动态画面超过 12 或 20 Mbit/s 时，分别把采集像素数限制到约 52 万或 37 万。所有订阅者持续积压，或连续三帧的采集延迟都达到 50 毫秒时，也会采用较低档。快速滚动时，Host 可在完成带宽采样前识别采集瓶颈。从第七帧到第十二帧，Host 检查滚动更新次数是否比采集间隔数至少多三次。若采样总时长不到 300 毫秒且至少四个间隔超过 25 毫秒，满足上述条件时可提前切换到较低档。静止或本地订阅者加入后恢复原清晰度。

Host 只接受当前原生会话的 `tasks.updated` 事件。任务 ID 可以跨回合保留，仍有任务的会话不会被当作空闲会话回收。关闭或切换会话、派生新 Agent 或重启恢复时会清除对应投影，不推断外部进程的最终结果。

[远程浏览器](../../docs/zh-CN/architecture/browser.md) 的 `GET /api/browser/sessions/:id/stream-http` 要求请求来自已配对且具备会话读取权限的设备。在直连和非计量 Relay 上，CDP 订阅者共享页面采集，每个订阅最多保留一张待发送的 JPEG。撤销授权或将会话移至其他工作区会关闭串流。对于计量 Relay 线路或不支持推流的驱动，Host 返回 `204`，客户端回退到截图。输入操作仍需单独授权。

本机活动检查和遥测通过 SQLite 部分索引统计未归档且等待审批或提问回复的 Agent。索引随事务更新，损坏的 JSON 行不会掩盖其他 Agent 的待处理事项。

WAL 检查点线程打开独立连接后，Host 会关闭写入连接的自动检查点。后台线程每三秒检查新提交，在不等待活跃读取事务的情况下将可用的 WAL 帧写回数据库，并在写入暂停后尝试回收过大的 WAL。如果读取事务阻止截断，线程会在后续空闲检查时重试，即便期间没有新提交。如果线程意外退出，Host 会恢复 SQLite 自动检查点并报告维护故障。关停时会先关闭写入连接，再关闭后台线程的连接。

Host 在启动时扫描溢出落盘的工具日志。其每 10 分钟执行一次的保留期检查在目录空闲时会跳过扫描，直至最早已知过期时间到达或触发每小时一次的文件系统对账；新增写入与复制会立即令跳过缓存失效。显式维护命令会立即扫描，清理全程保护正在进行的活跃流。

内联与落盘的工具输出均按 UTF-8 字符边界分页。请求长度不足一个字符时，可返回该字符的完整内容。Host 通过 `nextOffset` 返回下次读取的字节游标。

对话分页接口支持可选的 `maxBytes` 字节预算。常规读取按存储的 JSON 行计量。精简读取按投影后的内容计量，某个方向的下一轮超过剩余预算时就停止向该方向读取。两种方式都从请求边界或中心轮次出发，保持连续的完整轮次区间。单个超大锚点轮次、实时更新与待发后续消息允许超出该预算，响应游标完整覆盖实际返回区间。

直连时，Host 在不带凭据的身份质询响应头 `x-ramulus-instance-id` 中返回已签名的进程实例 ID。已授权设备的会话分页响应也包含该标头，包括条件读取命中的 `304` 响应。客户端据此核对并行冷启动读取与认证请求是否来自同一进程。每个会话请求仍需独立校验授权和工作区可见性。

- `GET /api/agents/:id/checkpoints` 接受闭区间参数 `fromTurn` 与 `toTurn`，按该窗口内已索引的轮次读取文件检查点；两项均省略时返回完整列表。
- **静默检查点、非本地 SSE 裁剪与 RTT 自适应增量合并**：轮次进行中的条目刷新通过 `checkpointItem()` 持久化，不写入 `events` 表也不广播整条对象；`saveItem()` 则在语义里程碑上持久化发出事件。实时文本增量按 `16ms`（`local`/`lan`）、`60ms`（`constrained`）或客户端按实测 RTT 上报的 `deltaWindowMs`（`?deltaMs=` / `POST /api/events/focus`）节流合并，并在任意 `saveItem()` 前严格刷出；`POST /api/events/focus` 配合 `15s` 心跳注释，将流式增量收敛至当前活跃浏览的会话。对于非本地流（`profile !== "local"`），`GET /api/events` 还会抑制非聚焦会话的持久化 `turn.upserted`/`item.upserted`/`item.removed` 帧（折叠为 `host.cursor` 推进游标，同时始终保留 `agent.upserted` 以及 `permission_request`/`question` 类 `item.upserted` 帧，使手机端 Hub 待处理预览零额外 HTTP 实时更新）、压缩已终结 `tool_call` 的 `item.upserted` 与 `executors.updated` 帧，并将回放上限限制为 400 条事件（超出返回 `410` 触发重同步）。凡经由 Relay、非回环套接字或反向代理转发头（`Forwarded`、`X-Forwarded-*`、`CF-Visitor`，如 Tailscale Serve）到达的请求，均会全局优先启用 Brotli（`br`，文本模式 4 级）与 gzip 压缩；`/api/snapshot`、`/api/snapshot/deferred`、`/api/executors/models` 与静态 Web/H5 资产（`webDist`）进一步维护有界内存压缩缓冲缓存。
- 启用 `compact=1&deferHeavy=1` 时可追加 `deferSetup=1`，用各执行器的摘要替代登录表单与环境诊断。`GET /api/snapshot/deferred?groups=setup` 经相同权限校验后返回详情。延迟加载接口也可接收以逗号分隔的 `activity`、`accounts` 和 `library` 子集。各组合独立校验，省略 `groups` 时返回原有的完整数据。
- **精简快照、二级延迟切片、结构解耦 ETag `304`、懒加载模型目录与分页精简对话**：`GET /api/snapshot` 支持 `?compact=1&deferHeavy=1&archivedLimit=N`，内嵌按设备/Agent/Companion 可见性严格裁剪的轻量 `pendingPreviews`（按 `agentId` 索引的待处理审批与提问预览，消除手机端 Hub N+1 拉取会话风暴），将 `executors` 裁剪为默认与活跃模型（标记 `modelsOmitted: true` 与 `modelCount`）、剥离已归档 Agent 的沉重历史会话/用量字段、按上限截取归档列表同时保留精确 `archivedAgentTotal`，并在开启 `deferHeavy=1` 时将高体积/高频变动的二级切片（`library`、`reports`、`runs`、`vaultCredentials`、`agentProfiles`、`executorBindings`、`specs` 及超出 25 条的旧已读 `notifications`）推迟至 `GET /api/snapshot/deferred`（支持 ETag `304` 与 `br`/`gzip`，快照标记 `deferredSlices: true`）。其 `ETag`（`W/"<baseHash>"`）与全局 `seq` 解耦并在 `200`/`304 Not Modified` 中一并返回 `X-Ramulus-Seq`（经 CORS 暴露），确保纯聊天消息与次级切片变动不会使核心快照缓存失效；完整模型列表通过 `GET /api/executors/models`（支持 ETag `304` 与 `br`/`gzip`）按需水合。`GET /api/agents/:id/conversation` 支持 `beforeTurn`、`aroundTurn`、`afterTurn`、`limit`、`compact=1` 与 `sinceSeq`（同时支持 `unchanged: true` 快路径与 `incremental=1` 增量响应，仅返回变更回合/条目及 `removedItemIds`），对空闲会话及历史 `beforeTurn` 分页提供结构 `ETag` `304` + `X-Ramulus-Seq`，并返回 `hasNewer` 与 `newestTurnIndex` 以支持双向轮次窗口跳转（在会话已归档或传入 `includeAgent=1` 时附带 `agent` 摘要）。所有对话读取都会在读时将超大的旧版整文件 `oldText`/`newText` 差异压缩为统一补丁并计算精确的 `addedLines`/`removedLines`；开启 `compact=1` 时还会省略已终结 `tool_call` 的大体积差异补丁、输出与入参（标记 `detailOmitted: true`）同时保留折叠行统计与预览元数据，展开时通过 `GET /api/agents/:id/items/:itemId` 按需水合。`GET /api/companions/:companionId/messages` 同样返回 `seq`、支持 `?sinceSeq=&incremental=1`（`unchanged: true` / `incremental: true`）并提供与全局 `seq` 解耦的弱 ETag `304`（附 `X-Ramulus-Seq`）；最近页签（`/api/continuity/recent-tabs`）、通知列表（`/api/notifications`）、斜杠命令目录（`/api/workspaces/:id/slash-commands`）、Companion 详情读接口与历史会话/状态（`/api/history/sessions`、`/api/history/status`）亦统一支持弱内容 ETag `304 Not Modified`。超过 40 KiB 的工具输出仅在 SQLite 中保存首尾预览，完整日志溢出至 `<dataDir>/outputs/<agentId>/<itemId>.log`，并通过 `GET /api/agents/:id/items/:itemId/output` 增量读取。
- **内容寻址附件与 GenUI 卡片**：`HEAD/GET /api/workspaces/:id/attachments/hash/:sha256`、`POST /api/workspaces/:id/attachments`（multipart 或 JSON）与 `GET /api/attachments/:id?variant=thumb|full`（严格校验 Host/工作区权限，支持 `ETag`/`304`、`Cache-Control: private, max-age=31536000, immutable` 与 SVG 沙箱 CSP）将二进制对象内容寻址存储于 `<dataDir>/attachments/<prefix>/<sha256>`，配备 24 小时引用计数安全孤儿垃圾回收，并在 Codex、Claude Code、ACP 与 Pi 适配器间完整转发原生多模态附件。Host 托管的内联视觉表达（`ramulus-genui`）通过 `POST/GET /api/agents/:id/genui` 与 `POST/GET /api/companions/:companionId/genui` 发布不可变 HTML 表面（受 `genui.publish` 能力与失效关闭的 Agent/Companion 归属边界保护，上限 512 KiB，支持 `opId` 幂等），并通过 `GET /api/genui/:id`（支持 `ETag`/`304`、分叉祖先可见性及 `<dataDir>/genui/<prefix>/<sha256>.html` 内容寻址存储）提供读取。

用户在运行中切换到完全访问时，Host 通过原生会话发送符合条件的单次授权。同一轮中随后到达且已被此次切换覆盖的请求不会进入审批队列，Host 只发布最终决定、取消或过期状态。降低权限后即停止自动处理。配置回执分别说明已放行的待审批数量和原生模式是否需要等到下一轮才生效。

Agent 权限偏好保存在 Host SQLite 中，通过快照和 `host.permissions.updated` 事件投影，包含实时生效的 `agentProjectScope`（`"all_projects"` 或 `"current_project"`）。更新需要提交 `GET /api/host/permission-settings` 返回的版本号；若旧版客户端 `PUT` 时省略了 `agentProjectScope`，Host 会保留已保存的值。版本过期时返回 HTTP 409。拥有完整访问范围的管理员可配置 Host 默认权限，并将预设和 Companion 默认权限一并保存。具有操作权限的受限设备可更新其可见工作区的权限记忆。启动时可迁移格式匹配的旧 Host 同步权限，迁移失败时静默跳过。

创建本地 Agent、委派任务或新增编排节点时，若省略权限，Host 在确定执行器后依次采用符合条件的工作区或全局记忆、执行器覆盖、Host 默认值。计划有独立默认值。待建工作树不能借用来源工作区的记忆或完全访问确认。Host 在保存具体模式前核对发起者权限上限、角色限制、原生能力和策略。没有安全可用的模式时拒绝启动。Agent 无法获取偏好记录。重放回执保留原始结果，单独保存预设不会更改已有会话和已保存的任务。

加密备份包含 Agent 权限设置、Host 偏好、用量设置、便携能力库配置与条目以及符合条件的 Skill 资产。每台 Host 同一时间仅执行一项归档任务，最多允许额外一项操作（含定时导出）排队等待；超出后的请求将收到 HTTP 429 与错误码 `backup_busy`，待当前任务完成后可重试。

## 伙伴对话

[私有记忆](../../docs/zh-CN/product/companion-memory.md)由主会话当轮更新。`autoMemoryExtract` 控制自动记忆和空闲整理。过期归档在本地完成。只有记忆内容发生变化且文件快满时，才会自动调用模型整理。最近一次私有 `P4` 整理记录中保存了入队时间和记忆版本，Host 重启后仍会遵守 24 小时间隔并跳过已整理的版本。为兼容旧版，Host 仍读写 `autoMemoryEveryNTurns`，调度不再使用它。旧的 `needs_confirmation` 提案没有基准版本，查询只展示已生效的修改。Host 拒绝对这些提案执行 `accept_proposed`，仍允许关闭提示。记忆文件与恢复快照原样保留。

声明 `companion-model-pins-v1` 的 Host 在分派任务时，如果伙伴尚未指定模型，会使用 `user_preferences` 中相应执行器的固定配置。单个伙伴、角色设置和显式的工作任务请求优先。取消固定后恢复执行器默认值，伙伴记录保持不变。`companion.defaults.update` 新增可选字段 `mainFast` 和 `workerFast`，传入布尔值可设置加速选项，传入 `null` 可清除该选项。

聊天或 CLI 中的主会话启动 Worker 时，Host 根据当前令牌绑定的轮次记录该轮最近一条公开消息的 ID。后续指令和状态变更沿用这个关联。私下唤醒主会话时，每条追问都会与对应 Worker 轮次的回报一起传递，方便主会话核对追问的答案，避免重复之前的结果。若轮次结束时只收到阶段性回报，`latestProgress` 保留进度，`reportSummary` 留空。

排队和执行中的 Worker 占用并发名额。阶段性回报保留名额，直至最终回报或本轮结束。空闲 Worker 接收新任务时也要检查并发上限。停止 Worker 会一并取消其排队中的轮次，迟到的进度无法重新占用已释放的名额。私下唤醒主会话的请求还在排队时，新回报按到达顺序合并。主会话开始处理时会收到相关证据和当前可用名额，轮次预览省略私有回报正文。主会话核实新发现后主动发布给用户，后续静默操作不会撤销已发布的投递状态。后台文本保持私有。

伙伴的自动判断模式会等待用户审批高风险操作。所有模式都会等待用户亲自答复要求人工输入的原生请求。单次决定必须匹配原生单次选项。

只有活跃回合仍可接收追问，且伙伴、事项与原聊天或 CLI 请求一致时，Host 才会插入追问。主对话不属于任何事项。Host 在原生确认前后都会核对目标。只有仍在排队的原始用户消息可以撤回，停止已启动的回合需要单独发出命令。初始化、后台任务或收尾期间的追问进入常规队列。取消长时间没有事件的会话后，清理完成即释放执行名额，无需等待下一条事件。回合结束后的技能清单刷新可在后台完成，若会话已被替换、复用或关闭，旧结果会被丢弃。

主机收到原生运行时的插入确认后才记录追问。运行时明确不支持时，追问会进入新回合排队。确认丢失时，原命令保留结果未知状态，不会自动重发。

工作区委派收到报告后，主机会核对创建回执、伙伴来源回合、当前权限和目标身份，再将私有唤醒加入主会话队列。唤醒仅携带引用，读取报告详情仍需通过权限检查。内部唤醒不能递归触发这条路径。

启动期间取消会释放队列名额，晚到的原生会话会自动关闭。普通进度保留消息 ID，供回合历史查询。聊天或 CLI 回合仍等待最终答复，因此可以继续沿用工具执行完毕后的正文兜底投递。

## 历史与全链路搜索

会话列表在 SQLite 中筛选已授权键并聚合分面计数，随后仅针对当前页加载预览、差异与用量详情。任意数据库写入、作用域或筛选条件变化，以及滚动时间窗口边界切换都会使可复用分面计数缓存失效。

Host 启动后和每十分钟维护时，都会检查搜索索引的表结构和末尾文档 ID。正常重启可在 24 小时内复用上次成功校验或重建的结果，异常退出会使该结果失效。空索引无需扫描。Agent 或 Companion 正在工作时，常规全检会推迟。连接同一 Host 的桌面端另开窗口不会触发扫描。

文档 ID 异常、缺表、写入失败或搜索时发现索引损坏，都会绕过 24 小时的间隔。Host 在独立只读进程中依次检查两层 FTS5 索引，每层的完整性检查和文档比对使用同一个 WAL 快照。运行故障每小时最多触发两次检查。超时或无法得出结论时保留现有索引。漏写不超过 32 条时，Host 根据文档 ID 从最新会话数据补写。确认损坏或漏写超过上限时，Host 会分批重建索引。重建中断后，下次启动会重新执行。

- **SQLite `v26` 提权列与双层无内容 FTS5（`src/storage/db.ts`、`src/application/history/indexer.ts`）**：`agents` 表提权 `executor`、`state`、`archived`、`archived_at`、`pinned`、`title`、`native_executor`、`native_id`、`turn_count`、`has_diff`、`has_error`、`modified_files`、`created_at`、`updated_at`、`last_seq` 及复合索引（含部分索引 `agents_native_ref`）。`ConversationSearchIndexer` 为全部 18 种 `Item` 类型及虚拟 `agent_meta` 文档维护轻量元数据表（`conv_fts_docs`）与无内容可删除双层 trigram FTS5 表（主表 `conv_fts` + 辅表 `conv_fts_aux`），不在 FTS 中重复存储完整正文，也不再后台扫描外部 CLI 目录。所有入库索引文本均经过 `sanitizeHistoryText()` 处理（剥离 ANSI 转义、省略 data-URI、执行 `redact()` 与私钥/令牌脱敏）；`checkpointItem()` 永不触碰 FTS5，流式/运行中条目待终结后再入索引。`GET /api/snapshot` 通过 `repo.snapshotAgents(200)` 限制冷启动加载的归档 Agent 数量并返回 `archivedAgentTotal`，更早的归档 Agent 按需经 `GET /api/agents/:id` 或 `GET /api/agents/:id/conversation` 水合。
- **纯 Ramulus 路由、智能双层召回与按需导入（`src/history-routes.ts`、`src/application/history/service.ts`、`src/application/history/list-page.ts`）**：提供 `GET /api/history/sessions`（单表 SQLite 列表与分面，支持 `branch` 筛选）、`GET /api/history/search`（主索引优先逆序 `rowid` 召回 + 零命中自动回退 `conv_fts_aux`、精确标题加权、`branch:`/`file:`/`exec:`/`has:`/`after:` 限定符、有界短词回退、精确 UTF-16 高亮区间与实时分面）、`GET /api/history/export`（脱敏 Markdown/JSON）、`GET /api/history/status`、`POST /api/history/reindex`（分块执行并发送临时 `history.index.updated` SSE 事件）、`GET /api/agents/:id/search`（全会话搜索）以及基于 FTS 的 `GET /api/search/agents`（支持 `includeArchived`、`includeMessages`）。外部 CLI 会话仅在显式调用 `GET /api/workspaces/:id/native-sessions?scope=workspace|all&unimported=1&refresh=1` 时按需发现（对 Claude Code、Codex、Pi、Grok Build 与 Antigravity 零子进程直读磁盘，对子进程 ACP CLI 施加单适配器 `AbortController` 超时上限，并对 `scope=all` 强制本机操作者或全量授权校验）；`agent.importNativeSession` 按 `(workspaceId, executor, nativeId)` 幂等去重并支持 `restoreIfArchived` 与 `sourceCwd`；`agent.archiveBatch` 在单个事务中批量归档或恢复最多 200 个 Agent，并遵循单 Agent 阻塞条件与归档工作区/祖先规则。
- **权限边界**：本机操作者（`Ramulus-Host`）拥有完整历史访问权与独占 `POST /api/history/reindex`。远程 `DeviceGrant` 令牌需具备 `read` 权限并严格收敛至已授权工作区（调用 `reindex` 返回 `403`；`agent.archiveBatch` 需具备 `operate` 权限）。`Ramulus-Agent` 令牌仅可见 `agentVisible` 的 Ramulus Agent，访问 `/api/history/status` 与 `/api/history/reindex` 返回 `403`。详见[历史与全链路搜索架构设计](../../docs/zh-CN/architecture/history-and-search.md)。

## Agent 权限、Worktree、编排与 Peer Host

工作区查找会区分 Windows 盘符和 UNC 共享目录。在不区分大小写的卷上，文件和文件夹可以只更改名称的大小写。目标为另一个已有条目时仍会报告冲突。Git 差异和冲突列表保留 Unicode 路径，按文件筛选时可使用正斜杠或反斜杠。Windows 工作树发现支持识别 `git.exe worktree add -b` 命令中的显式路径。暂存、取消暂存和放弃更改的请求最多可携带 2,000 个路径，JSON 请求体上限为 1 MiB。Host 会把较长的路径列表拆成多条 Git 命令执行。

在自动发现模式下，Host 会在启动时和监听到仓库变化时检查从外部移除的工作树。只有主检出可用、完整的 Git 登记列表中已无此路径、工作树目录消失且父目录仍可访问时，Host 才会归档对应的空工作区。该规则也适用于自定义路径和分离头指针的工作树。若仍有活动任务、未关闭的会话、依赖该工作区的子工作树或结果未确定的操作，Host 会跳过该工作区。归档会保留文件、分支和历史记录。在原路径重新创建工作树后，可用 `worktree.adopt` 恢复注册。

发现功能开启时，Host 从顶层 Agent 成功执行的 `git worktree add -b` 命令中识别明确的绝对路径和分支。关联记录最多保留最近 128 条创建线索，匹配窗口为七天，仅记录路径、分支、仓库、会话和工具条目标识、时间及处理状态。Host 核对 `.git` 文件创建时间和仓库身份，允许工具结果和工作树注册以任意顺序到达。已有创建者、手动关联或相互冲突的线索会阻止自动关联。对于旧工作树或无法确认的命令，可用 `worktree.linkAgent` 手动关联，传入 `agentId: null` 即可解除。

浏览器的登录接管状态会在原会话页面跳转后保留。接管期间 Agent 无法取得输入租约。参见[通行密钥登录](../../docs/zh-CN/architecture/browser.md#通行密钥登录)。

- **统一 Agent 权限与最小硬红线拦截（`src/application/agents/access.ts`）**：每个派生的 Agent 都会获得 Host 签发的 `Ramulus-Agent` 会话令牌，其实时 `AgentPrincipal` 直接派生自 `Agent` 记录（`permissionMode: "read-only" | "ask" | "auto" | "full"`、`allowedPeerHostIds`、可选内部 `scopeFence`：`spec`、工作区/仓库族拓扑以及 `parentId`/`spawnedByAgentId` 委派谱系），不再存在独立的 `agent_grants` 表或 `GrantPreset` 层。常规交互工作区会话（`ask` / `auto` / `full`）默认拥有完整的工作区级能力（涵盖 Worktree、编排、Spec、GenUI、计划、非 Hook 能力库管理与 `computer.*`），同时 `AgentAccessService` 严格执行最小硬红线：仅限人类操作者的审批与控制面路由（`agent.answer`、Hook/计划执行治理、能力库设置/原生同步、知识提升/Spec 批准、`project.delete`、Computer `emergencyStop`/`handoff.resume`/`settings.update` 以及 Host 管理/Vault/Peer 管理）、Pinned Agent Mode、工作区/仓库族可见性（同样由 `ComputerCoordinator.assertSessionVisible` 强制执行）、统一 `read-only` 只读拦截、内部领域栅栏（`spec`）、零信任 `allowedPeerHostIds`、Companion 角色/非受信任隔离（`CompanionTokenPrincipal`）以及子代权限继承（权限模式不可提权、允许 Peer 列表取交集）。`GET /api/skills` 向任意 `Ramulus-Agent` 调用方返回全部非 Companion 内置 Skill；`GET /api/companions` 允许已认证 Agent 列出 Companion。撤销会立即终止子 Agent 权限，并阻断跨 Host 或跨工作区越权。
- **Git Worktree 引擎（`src/workspace/worktree.ts`）**：跨工作区计算共享 `repoKey` 拓扑（`gitCommonDir`），通过 `git merge-tree --write-tree` 在不修改仓库的前提下检查分支可合并性，并在按仓库互斥锁与持久化 `WorktreeOperation` 目的地栅栏保护下执行 Worktree 创建、合并、变基、删除与清理。被中断的变更会如实上报为 `outcome_unknown`，并可通过 `workspace.reconcile` / `worktree.reconcile` 显式对账修复。Host 启动时还会在 Git 标记为 `prunable` 后，自动清理托管根目录下已消失的工作树注册记录，同时保留分支，并跳过有活动任务或依赖子树的情况。
- **递归编排与图谱查询（`src/application/agents/orchestration.ts`）**：在 SQLite 事务内管理 `Coordination`、`Assignment`、`AgentReport` 与 `CrossAgentQuestion` 状态，检测循环依赖并校验 Suite 拓扑和审批门禁，向对话流注入结构化条目（`delegation`、`agent_report`、`cross_question`、`worktree_op`），并提供图谱端点（`/api/graph/dag`、`/api/graph/tree`、`/api/graph/lineage`、`/api/graph/impact`）以及 `/api/agents/:id/context` 与 `/api/skills`。
- **统一对话分叉、复制上下文与会话中途切换执行器（`src/application/agents/fork.ts`、`src/application/agents/executor-switch.ts`、`src/application/agents/context-bundle.ts`）**：在支持的执行器上提供头部与指定轮次的原生分叉（含针对 Claude Code 免疫父会话漂移的延迟原生落盘方案）；当原生分叉不可用时确定性回退至 `context_carry` 分叉（支持发送前切换执行器、`agent.carriedContext.update` 以及首轮一次性 `<carried_context>` 注入）；支持就地会话中途切换执行器（`agent.switchExecutor`、按执行器持久化 `agent_native_sessions` 与历史去重、按需暂存、支持过期会话自动回退的 `fresh`/`resume_delta`/`resume_exact` 模式、`skipContext` 以及零成本 `item.removed` 撤销），并提供零 LLM 消耗的 `GET /api/agents/:id/context-bundle`（`compact`/`standard`/`full`）。详见[对话分叉与复制上下文架构设计](../../docs/zh-CN/architecture/fork-and-context-carry.md)。
  - Host 等待独立分叉会话关闭后才提交子 Agent。Codex 使用独立的 `thread/fork` 进程，父会话保持可用。关闭失败或超时会拒绝命令。详见[分叉交接与恢复](../../docs/zh-CN/architecture/fork-and-context-carry.md)。
- **上下文透视与同步压缩（`src/application/agents/context-detail.ts`、`src/application/agents/runtime.ts`）**：`GET /api/agents/:id/context-detail` 汇总启动冻结的 `LibraryAdoption`、工作区与全局规则（含 `.claude/rules/*.md` 与 `.clinerules/*.md`）、MCP/Hook 状态、SQLite `turn_usage`，并诚实标注各外部执行器的 `instructionDelivery` 注入通道。`agent.compact` 拦截 0 轮空会话；在空闲时标记 `Agent.compacting`、等待适配器压缩完成与事件泵事务落盘（`context.compacted` 记录与更新后的 `usage`）并在命令回执中返回结构化的 `{ compacted, tokensBefore?, tokensAfter?, summary? }` 指标；在运行中调用时则原子追加持久化 `follow_up`（`action: "compact"`）并返回 `{ queued: "true", followUpId }`，在当前回合正常结束后自动优先于后续排队消息执行压缩（停止、失败或重启时安全暂挂，可通过 `agent.followUp.continue` 继续）。
- **多账号发现、RT/长效令牌安全导入与账号池自动切号（`src/agents/profile-discovery.ts`、`src/agents/profile-import.ts`、`src/agents/account-pools.ts`、`src/application/agents/auth-resolver.ts`、`src/application/agents/runtime.ts`）**：本机发现仅扫描白名单内的 Codex、Claude Code、CodexBar 与 Antigravity 目录且绝不静默弹出系统钥匙串授权（仅在显式 `allowKeychainRead: true` 时读取）。凭据导入校验 Refresh Token 存在性（拒绝无 RT 的纯短效 Access Token），将 Claude `sk-ant-oat…` 长效令牌加密存入 Host `SecretVault`（`profile_oauth` 命名空间，运行时仅经 `CLAUDE_CODE_OAUTH_TOKEN` 注入），内置防旧覆新校验（`409 older_credential`）与验活失败原子回滚（`422 credential_invalid`）。`AccountPoolService` 托管异构账号池（`isolated_profile`、`native_default`、`host_credential`），支持会话级粘性 `Agent.poolLease`（保护 Prompt Cache）、跨重启持久化冷却、无副作用同轮无感重试、轮次中途撞限流/鉴权失效时的 `carried_context` 自动携带上下文续跑（严格不因全局 `overloaded` 切号）、Claude `rate_limit_event` 被动写回，以及管理员/人类操作者独占边界（`Ramulus-Agent` 返回 `403`）。
- **Peer Host 与跨机调度（`src/connections/peers.ts`）**：注册已配对 Peer Host（复用设备邀请/授权验证体系），缓存实时容量快照（`/api/capacity`），默认禁止未经显式启用的跨 Host 令牌转发，并以诚实的离线/不可达状态持久化记录远程委派引用。详见[Skill + CLI 能力注入架构](../../docs/zh-CN/architecture/skill-cli-system.md)。

- Host 将压缩边界与 Agent 的上下文用量一起保存，清除尚待写入的压缩前用量，并在计算当前窗口时排除同一轮中压缩前的内容。历史轮次仍保留原始用量。

## 命令与恢复语义

更新伙伴事项时，Host 在替换文件前将可选的 `expectedVersion` 与当前 `MATTER.md` 的指纹对比。发生冲突时，重新读取最新文件并核对本地草稿。元数据文件头由 Host 生成。升级时已有文件保持原样。若要防止旧稿覆盖新内容，请使用配套版本的 Host 与工作台。

Host 将每条命令回执保存在对应的 `commandId` 下，并与原始调用身份及归一化负载绑定。响应丢失后，可使用原始身份向原 Host 查询 `GET /api/receipts/:id`；匹配的操作者亦可查看已存储的设备回执。显式重试必须沿用原始 `commandId` 与原始负载。对于本地变更，状态、事件与回执在同一事务内原子提交；对于原生外部操作，Host 会在发起效果前先预留 `commandId`，一旦结果未明便记录 `outcome_unknown` 回执以保留未决事实。读模型展示元数据（`Assignment.blockerDetail`、`ComputerTarget`、`Agent.pendingNativeTitle` 与 Companion 流式阶段预览）及持久化的 Companion 配置记录（`CompanionInstanceConfig`、`HostCompanionDefaults`）在写入与 SQLite 读取两侧均会归一化，使超长或跨版本演进的历史行自愈而不破坏快照、轮次派发或 SSE 流。生成的 CLI 垫片（`<dataDir>/bin/ramulus` 与用户安装的 `ramulus` 垫片）在运行时动态解析 Node.js（依次尝试 `RAMULUS_NODE_BIN` -> `PATH` -> 稳定的非版本号工具链符号链接 -> 打包 Electron 回退），避免硬编码绑定特定版本的安装路径。

## 运行时容错与自愈

启动时，Host 会检查旧版 Codex 会话中的重复子任务卡片。如果已完成的占位会话只含原始指令，且能匹配同一父回合中的真实子任务，Host 会在同一事务中归档占位会话并移除重复卡片。真实线程保留原 ID、会话记录、结果和用户指定的名称。已置顶或手动改名的占位会话以及无法确认的匹配均保持原样。

Host 在空闲时保持在线。连续 30 秒无活动后，若没有进行中的 Agent、伙伴任务或实时诊断订阅，Host 会在下一个 5 秒统计窗口结束时暂停事件循环采样。已认证的 API 操作、计划执行和新对话轮次会恢复采样。健康探测不会唤醒采样，独立看门狗持续运行。

卡顿期间，若看门狗采样时正在同步检查本机状态或读取对话，报告会用固定标记（`host.localObservation`、`host.conversation.compactPage` 或 `host.conversation.read`）注明当时的操作。标记不包含请求参数或对话数据。

PTY 或 Agent Holder 可以在 Host 在线时空闲退出。只要仍有保留的终端、回放记录或正在退出的子进程，Holder 就会继续运行。下次启动任务时按需重连。

终端流票据包含可选的 `rawReplayCursors` 能力标记。WebSocket 回放的中间游标会计入已移除的终端查询和模式序列，此时 Host 将标记设为 `true`。末尾游标与 PTY 缓冲区一致。旧版客户端可以忽略新字段。Host 还会在内部记录签发票据时的 PTY 进程代次。如果终端在建立连接前重启，Host 会从头回放新进程的输出。

MCP 路由器只检查连接池中的服务，连接池清空后停止清理计时器。原生同步启用时，每 30 秒异步检查一次关联的指令文件，相同路径只检查一次。没有生效的关联文件时，等资源库发生变化再检查。伙伴有待发送的摘要时，按所选时区在每分钟整点复查定时免打扰状态。手动静音时则等待设置变更。

做 24 小时空闲验证时，在专用验证机上运行 `pnpm accept:env up --name idle24 --mode host-only --seed workspace --ttl 25h --json`。预热后，用系统工具记录 Host 的 PID、累计 CPU 时间、常驻内存、文件描述符数量和空闲唤醒次数。每小时记录一次，另记系统睡眠和唤醒时间。用已认证的 `GET /api/health` 检查可用性，避免轮询遥测接口唤醒采样。结束时确认同一个 Host 仍有响应，调用一次 `GET /api/runtime/telemetry` 检查新样本，打开并关闭一个终端，确认空闲的 Holder 在五分钟后退出，最后运行 `pnpm accept:env down --name idle24`。

`agent.goal` 和 `agent.create.startAsGoal` 要求由用户操作。Host 按当前原生会话校验目标更新，随 Agent 持久化最近确认的目标并通过 `agent.upserted` 同步。重置或切换原生会话时会移除旧目标。原生自动继续时，Host 会记录新回合，不会添加用户消息。继续时机由原生运行时决定。Host 将用户的目标操作记为对话事件。暂停需经原生运行时确认。从空闲状态启动或继续时，需等原生回合开始。自动续跑和用量更新不会新增操作记录。

Host 在运行时接受初始目标后最多等待 30 秒确认回合启动。结果未知时保留已确认的状态，不自动重放。只有工作区探测结果能预热共享命令缓存。实时命令目录绑定原生会话、有效认证和已采用的技能。

- **进程与传输保护（`src/runtime/resilience.ts`、`src/main.ts`、`src/server.ts`）**：`HostHealthRegistry` 以有界、限频方式追踪子系统降级与自愈事件，并在 `GET /api/system/doctor`（`ramulus host doctor`）中暴露。进程级 `unhandledRejection`/`uncaughtException` 守卫隔离瞬态异步故障，仅在 OOM 或未捕获异常风暴（`30s` 内 `>= 8` 次）时触发带硬截止时间（`HOST_SHUTDOWN_DEADLINE_MS`）的优雅关闭。HTTP、LAN、隧道、Agent 套接字、WebSocket、MCP OAuth、子进程 `stdin`（`EPIPE`）与文件系统监听器均绑定持久错误处理器，SSE 槽位计数幂等释放，`close()` 对本地语音工作进程施加硬超时并与 PTY Execution Holder 优雅脱离。
- **原子 `agent.sock` 交接与持久化 PTY Execution Holder（`src/agent-socket.ts`、`src/workspace/pty-holder-daemon.ts`、`src/workspace/pty-holder-client.ts`、`src/workspace/terminals.ts`）**：`agent.sock` 通过 `@ramulus/host-service/ipc-endpoint` 原子发布，绝不误删活跃套接字或在退出时删除规范路径。交互式 PTY 终端默认由懒启动、空闲自动退出的常驻 PTY Holder 托管（`RAMULUS_PTY_HOLDER=auto|off`，打包产物为 `host/pty-holder.mjs`），采用双向 HMAC 认证与 `(hostId, dataEpoch)` 时间线护栏，使终端会话与单调 scrollback 游标跨越 Host 重启与升级保持存活，不可用时自动无缝回退进程内 `node-pty`（详见 [Host 执行层架构](../../docs/zh-CN/architecture/host-execution-layer.md)）。
- **存储隔离、FTS5 自动修复、数据库压缩与资源上限（`src/storage/safe-json.ts`、`src/storage/db.ts`、`src/storage/compaction.ts`、`src/runtime/memory-pressure.ts`、`src/browser/coordinator.ts`）**：行级 JSON 反序列化在遇到损坏行时记录显式 `HostHealthRegistry` 告警并跳过（仅对 `device_grants`/`device_invites` 执行失效关闭），避免拖垮启动、`host.snapshot()`、`observeLocalActivity()` 或 SSE 回放。主库 `host.db` 与 `vault.key` 永不静默清空（损坏的 `vault.key` 会被隔离归档）。派生的 FTS5 索引写入在 SQLite `SAVEPOINT` 内运行，确保索引损坏绝不回滚主 Agent/对话事务。SQLite 按本机内存保守缩放 `PRAGMA mmap_size`（`64–512 MiB`），在 `edit`/`write` 工具条目已携带权威 `diffs` 时剥离重复的 `tool_call.input` 文本负载（`stripRedundantEditToolInput`）；错峰周期维护执行有界 `<= 40ms` 历史 `tool_call` 分批压缩（`compactLegacyToolItemsBatch`）、结算 7 天后异步清理通过验证的迁移备份（`pruneAgedPreMigrationBackups`）、非阻塞 `PRAGMA wal_checkpoint(PASSIVE)`（WAL 达到 64 MiB 后在写入暂停时尝试 `TRUNCATE`）、有界 FTS5 增量 `merge` 与 `PRAGMA incremental_vacuum`；操作者也可在离线状态下执行 `ramulus host compact-db [--dry-run] [--prune-backups]`（严格校验 `instance.lease` 互斥租约），一次性压缩全部历史 `tool_call`、将旧库切换至 `PRAGMA auto_vacuum = INCREMENTAL` 并通过 `VACUUM` 回收滞留空闲页。空闲温热 ACP 会话池（`AgentRuntime`）按主机内存自适应上限与 TTL（`<= 16 GiB` 为 3 个 / 4 分钟），并在系统内存压力升高时主动驱逐空闲子进程（经 macOS `kern.memorystatus_vm_pressure_level` / Linux `/proc/meminfo` 探测：`warning` 收紧至 1 个、`critical` 立即清空为 0）。
- **无头浏览器存储**（`src/browser/profile-cache.ts`）。Host 将 Chromium 的磁盘和媒体缓存上限分别设为 64 MiB 和 32 MiB，并要求支持该选项的浏览器跳过 Optimization Guide 模型下载。空闲休眠和任务关闭的默认时长分别为 5 分钟和 10 分钟。Host 每 10 分钟执行一次维护，先清空单个闲置配置中合计超过 256 MiB 的可重建缓存，再按各配置最后一次写入缓存的时间从早到晚清理，直到闲置缓存总量降至 1 GiB 以内。预算涵盖 HTTP、代码、GPU 和着色器缓存、下载的预测模型与组件安装包缓存。活跃或被锁定的配置、已安装组件、Cookie、历史记录、站点存储和桌面端分区均不在清理范围内。下次访问时可能需要重新下载缓存的资源。

将目录注册为新 Project 时，Host 会先校验目录有效性，再将 Project 与其首个 Workspace 在同一事务内提交。

带有 `parallel-writes-require-worktree` 策略的 Suite 要求共享同一 Host 与 Workspace 的可写 DAG 节点之间存在明确依赖路径。本地委派启动时也会检查同工作区内的活跃写入轮次：若上游写入者已提交完成报告但其原生轮次仍在运行，就绪的下游依赖会等待其收尾；只读任务则可并发执行。

跨 Host 委派取消会先在协调者侧记录取消决定；即便随后收到延迟到达的创建回执或完成回执查询，仍会保留对端 Agent 引用与取消状态，由对端 Host 负责该 Agent 的实际执行与停止状态。

已受理的轮次命令回执除新建的 Agent 与轮次 ID 外，还包含持久化运行 ID（`runId`），运行记录全程追踪准入、原生派发与最终结果。Host 优雅关闭期间，活跃轮次会获得有界协议取消窗口，仅当原生会话确认取消且不再有未结束工具调用时才落盘为 `interrupted`。重启后，未决的原生派发转为未知状态并撤回陈旧原生请求，同时已归档或已删除 Agent 遗留的未释放未知运行会在启动恢复阶段自动释放；本机操作员与具备 `operate` 权限的配对远程设备均可执行无损原生核查（`agent.reconcileUnknown`，`mode: "check"`）或显式对账并释放未知运行（`agent.reconcileUnknown` / `workRun.release`）后再向该 Agent 发送新任务，归档 Agent 时也会同步释放其未决未知运行，避免已归档对话滞留在工作台队列中。

已受理的后续消息回执标识一条持久化队列项。正常完成的轮次会按顺序推进队列。对于符合条件的编排消息，Host 在事务提交后优先尝试送入当前原生轮次。即使确认晚于轮次结束，收到确认后仍记入该轮。不支持或明确拒绝时，消息保留到下一轮。送达状态不明时，Host 暂停队列等待核查。暂停、停止、失败和重启都会保留待发项，等待显式续发。编辑会校验修订号，移动或撤回要求条目仍处于待发状态。已准入的消息遵循对应轮次的恢复规则，重启后不会自动重放。

## 任务调度

Agent 可在有权查看的工作区预览未来三次运行，只读模式也可使用。限定在 Spec 范围内的会话仍不能预览。保存或启用计划时，Host 会校验执行器是否支持新建 Agent 的权限模式，并在派发时再次检查。已有计划即使权限不兼容，仍可暂停、编辑或删除。

Host 不施加 Host 级、执行器级或工作区级的并发上限：交互式任务与不重叠的定时运行均立即派发，仅通过单 Agent 单飞与未决运行守卫避免同一 Agent 发生冲突。若排队中的轮次后自动追问在派发前被 Host 重启打断，则需要显式续发。

每项定时自动化计划归属于单个 Workspace，其定义与执行授权由 Host 操作者持有。计划按照所配置的 IANA 时区计算每小时、每日、工作日或每周触发周期；Host 发布下一次触发时间并为编辑器计算未来三次运行预测。遇到夏令时重复本地时刻时取首次出现时刻，遇到不存在的本地时刻则跳过。持久化水位线防止重复执行；补跑策略最多补发过去 24 小时内最近一次错过运行，延迟超过一分钟的触发则遵循错过运行策略。

计划修订、运行记录及其事件与命令回执在同一 SQLite 事务内提交。每次运行都会保留原始计划修订版本、本地与 UTC 触发时间戳以及关联的 Agent 轮次引用。Host 在准入与原生派发两个阶段都会复核执行授权。暂停或撤销计划会取消尚在排队中的运行；已发出的运行则沿用常规 Agent 停止与审批流程。

## Agent 软件、账号、SecretVault 与扩展

Windows 上，Host 在应用账号隔离前确定安装目录。版本检查、PTY 登录、协议登录、额度查询、会话与恢复共用 [Agent 启动规则](../../packages/agents/README.zh-CN.md)。账号操作只从执行器默认绑定读取自定义程序路径。隔离主目录同时重定向 HOME、USERPROFILE、APPDATA 和 LOCALAPPDATA。发现目录初始化失败时等待并发写入结束再清理，并把失败阶段显示在就绪消息中。Windows CI 运行启动、隔离和 ConPTY 登录回归。

在 macOS 上，Host 会记录每次探测使用的登录会话。登录会话变更后，Host 会立即安排复查失败、要求登录或目录为空的结果，无需等待上次的冷却期。已验证的模型目录仅在原账号范围内保留。Host 会取消过时的探测并关闭空闲原生会话，正在执行的回合继续运行。

`GET /api/usage/quotas` 在与用量汇总相同的读权限下返回各账号的独立配额。两项读取均聚合原生账号、隔离配置档、网关订阅、Vault 元数据与近期原生配额快照，但纯配额接口跳过轮次、费用与预算聚合以降低开销。

`GET /api/usage/summary?includeQuotas=0` 跳过实时额度探测。省略该参数时仍返回合并结果。近 7、30、90 天均按传入的 UTC 偏移计算并包含当天，月度预算始终按自然月计算。每轮的输入和输出来自上报的用量，仅有上下文占用时无法推算这两个数值。已有记录保持不变。

针对同一隔离账号配置档的并发探测会共享同一次原生探测；Host 在保存账号摘要前会复核该配置档依然存在且与被探测配置一致。

隔离账号登录结束后，Host 会让旧检测失效，重新检查选定档案。检测失败或结果不确定时，不会确认登录成功。默认 CLI 账号未登录时，已验证且可用的隔离账号仍可发起对话。指定档案缺失或与 Agent 不匹配时，Host 会停止派发，避免使用其他账号。

Agent 软件管理（`GET/POST /api/agent-software*`）、自定义 ACP 注册（`GET/POST /api/custom-agents`、`PUT/DELETE /api/custom-agents/:id`、`POST /api/custom-agents/test`）以及官方 ACP Registry 浏览与安装（`GET /api/acp-registry`、`POST /api/acp-registry/install`）均要求通过回环 `Ramulus-Host` 操作者令牌或持有 `manage_software` 权限的已配对远程设备授权访问。自定义 ACP 定义持久化于 SQLite `host_kv`（`custom_acp_agents`），实时注册进 `HostExtensions` 与 `Executors`，将疑似密钥的环境变量值自动登记进输出脱敏器，并将官方 ACP Registry 目录在磁盘缓存 6 小时（支持离线陈旧缓存回退）。软件安装默认采用官方全局原生通道（`native_default`），同时支持可选的 `ramulus_managed` 沙箱策略（位于 `host/executors`，支持原子切换、版本回滚与卸载）；升级沿检测到的安装来源就地执行，并支持 `whenIdle: true`（`queued_until_idle`）。实时阶段进度与脱敏日志通过临时 SSE `event: software` 帧推送。

安装或升级后，Host 会验证实际生效的命令。若可执行文件延迟替换，会重新查找命令并读取版本。版本检查失败时最多复用同渠道六小时内的结果，保留原检查时间。升级用户主目录中归该用户所有的原生可执行文件时，Host 会暂存一份副本。升级失败且原文件缺失时，Host 会恢复原文件，不覆盖已有文件。如果文件已变更，日志会标明保留副本的位置。该保护只覆盖可执行文件。包管理器、系统安装和符号链接沿用各自的恢复方式。托管版本升级时会保留上次选中的版本以供回滚。

账号、Host `SecretVault`（`/api/vault/*`）、可选隔离配置档（`/api/profiles*`）、认证绑定（`/api/bindings*`）与统一四通道 `AuthSession`（`/api/auth-sessions*`，含白名单 Auth PTY 与防 SSRF 回环回调中继）要求回环 `Ramulus-Host` 令牌或持有 `manage_auth` 权限的远程设备授权。加密密钥存储于 `<dataDir>/vault.enc`（权限 `0o600`，AES-256-GCM），由 macOS Keychain / Linux Secret Service / 环境变量主密钥 / `0600` 密钥文件回退保护，并动态注册至密钥脱敏器。登录回调仅可转发至当前登录流程已声明的回环端口。会话结束时，Host 清除终端回放、登录链接和设备码，保留结果供重连查询。本机 AI 服务发现仅探测 `127.0.0.1`（Magpie、Ollama、LM Studio），单次探测预算为 600 ms。

Antigravity 的终端命令或浏览器授权结束后，Host 通过 ACP 核对本次登录的账号。验证失败时，Host 区分仍需登录和暂时无法确认两种情况。替换 Vault 密钥绑定前，Host 先检查原生账号。已选的隔离账号或账号池保持原有绑定，其状态不会被用来证明原生登录成功。

Claude Code 登录使用原生 `claude auth login` 命令。仅明确选择订阅登录时才添加 `--claudeai`。通用终端将选择交给 CLI，Host 拒绝未知登录方式。Claude 账号凭据应留在原生客户端。新建或更新 API 密钥、网关凭据时，Vault 会拒绝密钥字段或请求头中可识别的 Claude OAuth 令牌及导出的凭据。这项检查不会扫描已有条目或原生登录状态，也无法识别所有令牌格式。

Computer 媒体通道消费一次性 WebRTC 升级票据前核验当前设备授权和会话。打洞直连和仅用 TURN 的托管中继各自需要 Host 与观看端同意。TURN 还需要 Host 请求签名和有效账号权益。详见 [Viewer 串流](../../docs/zh-CN/architecture/viewer-streaming.md)。

Host 在组合根中注册带版本的 Agent 与 Computer 扩展。在 macOS、Windows 与 Linux 上，内置的 Ramulus Computer 扩展（`id: "computer"`）连接到桌面端内嵌的 `ramulus-computer` 守护进程套接字（`RAMULUS_COMPUTER_SOCKET`），或按顺序解析 `RAMULUS_COMPUTER_BIN` / 仓库构建的 `native/computer` 二进制 / PATH 上对应渠道的命令（Nightly 使用 `ramulus-computer-nightly`，Stable 和 Beta 使用 `ramulus-computer`），并向已认证的本机操作者提供窗口查看器服务。详见 [Host 扩展](../../docs/zh-CN/architecture/host-extensions.md) 与 [Ramulus Computer 电脑控制体系](../../docs/zh-CN/architecture/computer-control.md)。

底层 Computer 输入仅接受当前持有该会话控制租约的操作方。人工操作需传入 Host 返回的租约 ID。经授权的 Agent 未传租约 ID 时，Host 会按既定策略自动代为申请。

不同窗口可以并行接收输入。对于支持后台操作的窗口，Agent 的辅助功能操作使用后台投递，不自动切到前台。操作间隙，同一窗口的其他已授权会话可接手空闲的隐式 Agent 租约。操作尚未完成、按键或鼠标按钮仍按下、等待审批、显式租约或人工控制都会阻止这种交接。同一目标上的操作会使其他会话的旧帧引用失效。每个会话重新获取自己的受保护画面，不接收其他会话的输入内容。人工接管仍然优先。

在实时操作模式下，用户可通过 `POST /api/computer/sessions/:id/lease?liveGesture=1` 在查看器中临时输入。人工输入优先于 Agent 操作，释放、断连或到期后结束。查看器无法通过续期将临时输入转为显式接管。等待交接、等待审批、已暂停或已有人工租约时，Host 会拒绝该请求。携带租约 ID 的物理抢占仅影响对应控制者，全局停止通知仍对所有目标生效。

采集期间若出现更新的画面或共享窗口移动，标准模式可在准备指令前重新读取一次受保护的画面。实时模式丢弃过期样本，按设定频率继续采集。助手需要重新确认目标和用户已经完成的步骤。系统不会重放基于旧画面的输入。

Computer 会话绑定已有目标。Host 不会在打开会话时创建屏幕或移动窗口，也不会把失效的目标恢复到其他显示器。参见[目标选择与升级](../../docs/zh-CN/architecture/computer-control.md#目标选择与升级)。

Linux 上的 Computer 不可用且 Host 自动启动已关闭时，状态可通过 `startupBlocker` 说明原因。已连接的驱动优先。重新连接时仍遵循启动设置。Linux 驱动刚启动且进程存活、仍在等待套接字就绪时，Host 最多会在 45 秒内返回 `starting: true`。只有 IPC 握手成功后才会开放输入。

Browser 查询状态时刷新可执行文件检测，不会启动浏览器。无头浏览器启动失败后，Host 将该后端标为不可用，直至重试成功或可执行文件路径改变。此时仍可使用已连接的桌面桥接。

Linux 独立包也可通过 Firefox WebDriver BiDi 提供带鉴权的 `desktop_bridge`。启动器会先在隔离的浏览器中完成检查，再发布服务端点。每个活跃的 Ramulus 浏览器配置使用独立的 Firefox 进程，关闭最后一个会话后会释放该进程。检测规则和关闭方式见 [Linux Browser 配置](../../scripts/npm/host/README.zh-CN.md)。

当驱动返回 `liveAnnotations: false` 且媒体服务支持画面内标注时，Host 会报告 `viewerAnnotations`。实时引导只向当前画面已就绪、具有控制权限且已登记对应几何版本的客户端发送临时标记。没有匹配的客户端时，发送会失败。两种标注均不可用时仍可使用语言引导。未提供 `liveAnnotations` 的旧驱动仍沿用原有回执。

实时协同捕获窗口画面时，如果原生驱动未提供显示器标识，Host 会明确返回 `displayId: null`。在 macOS 上，Host 会在取帧和启动实时协同前复用驱动权限检查结果。缺少录屏权限时返回 `computer_permissions_required`。仅当旧驱动缺少取帧方法时才走兼容路径。取帧遭到拒绝后不会再次请求截图。

当操作或标注指定已观察的画面时，Host 在执行前核对帧序号、目标几何信息和 15 秒有效期。画面失效时，应重新检查目标并获取新帧。Host 会在调用原生辅助功能工具之前完成这些检查。

紧急停止的范围是指定会话，或该 Host 上操作者有权管理的全部未关闭会话。请求可附带长度为 1 至 128 个字符的 `requestId`。此时回执会返回相同的请求编号、原始会话编号 `sessionId` 或 `all`，以及表示已停止的 `stopped` 或表示未确认的 `unconfirmed` 状态。仅凭会话数量无法确认授权已撤销。只有在同一 Host 进程内重试同一请求时才复用编号。人工恢复后再次急停需要新编号。旧客户端仍只收到 `stoppedCount`。

紧急停止会撤销尚未使用的媒体票据，断开查看连接，并阻止新的检查、等待和取图请求。用户仍可查询会话状态。恢复会话后，需要由操作者重新启动实时协同。

可见的实时协同视图收到仅由 Host 发送的媒体控制消息 `live.status.changed` 后刷新状态。消息不携带会话数据。Host 合并 150 毫秒内的变化，排除画面和音频计数。每次读取都通过查看者有权访问的状态接口。旧客户端忽略此消息，遇到旧版 Host 或消息丢失时，客户端每 1.5 秒轮询一次。

新回合会先检查执行器是否就绪，再取图并保存附件。活动回合中的纠正沿用当前会话。文字片段沿用原消息的归属，迟到的续片和结束事件不能算成新纠正的首次反馈。原消息保留在对话历史中。

实时协同状态标明当前运行标识、实际服务及降级原因。标准模式下，操作者提交文字指令或最终转写时会附带一张受保护的画面。Host 在准备附件前及发送给原生执行器前检查工作区、Agent、目标、归属、图片能力和本次运行。图片保存在对话中。命令回执表示已受理，实际送达和首次回复单独计数。正在执行的回合通过引导消息接收纠偏，不会将迟到的纠偏静默排入后续队列。

标准执行模式连续观察后台窗口时，具有 `auto` 权限的新建或空闲 Codex、Pi 回合可直接执行一条键入的连续移动指令。指令须逐项指定 2 至 8 个不同按钮的中心。主机先定位全部目标，按已接收的命令保留整份计划。每次移动前都重新核对窗口控件，从第二步起还会在上一步返回后重新采集受保护画面，与原图核对。操作被打断、观察过期、目标变化或结果不明时，后续移动停止。Agent 根据回执报告结果，仅凭已发送状态不能确认悬停。口述列表、点击、提及、自定义指令和有歧义的表述仍由原流程处理。

只有绑定到当前标准模式实时操作会话的 Agent 可以提交 `POST /api/computer/sessions/:id/input/live-plan`。每份计划包含 1 至 8 步，每一步都保留 Agent 身份并沿用常规输入保护。Host 在受保护的窗口视图中定位具名控件，若读取期间绑定发生变化，则丢弃结果。计划在一次输入后等待按钮可用时，若原生窗口读取超时，Host 可在原期限内补读一次。补读会重新核对窗口和授权，且按钮必须唯一并明确可用。此恢复过程不会重复输入，也不会重试权限拒绝。计划 ID 仅在本次运行中有效。操作中断或回执丢失后，请先检查目标并核对已完成的步骤再继续。

画面不变时，实时模式的 `computer_plan` 可以用紧凑的 `path` 数组代替 `steps`。每个字符串表示一次移动（`M250,500`）或一次左键单击（`C250,500`），以完整图像左上角为原点，横纵坐标分别按宽高的千分比计算。主机在字符串闭合时将它解码为一个普通动作。混用格式、改写前缀或添加第九个动作都会被拒绝。标准模式的计划继续使用 `steps`。

在实时操作模式中，主机可从 OpenAI 的 `computer_plan` 参数流依次执行已完整生成的指针移动和控件等待，并允许一次满足 `abs(dx) + abs(dy) ≤ 120` 的短滚动。主机只保留一个输入执行者，收到上一步回执后才检查下一步。滚动后只有按名称等待控件能继续提前执行。遇到不能提前执行的步骤时，后续步骤一起等待。点击、文本和按键需通过完整调用校验并等到模型响应成功。参数续传异常或被打断时，主机停止尚未发出的输入。已经发出的输入仍可能生效。

在 OpenAI 实时操作模式中，操作者可在仅限后台操作的窗口中完整键入指令，要求依次将指针移到具名按钮中心。受保护画面的年龄未超过 750 毫秒时，主机可在模型准备回复时开始这些移动。主机沿用常规模型输入租约，逐步等待驱动回执。每次继续移动前都重新抓图并独立查询窗口的完整控件样本，确认画面一致、所有指定按钮仍唯一可用且中心未变。收到首个参数分片后停止提前调度。计划或逐步调用必须按顺序匹配已有移动才能复用回执。这条快捷路径不会点击。取消、参数冲突、目标变化或回执不确定都会停止后续操作。

对于受保护的标准 Pi 回合，主机可在参数生成期间保留计划标识和执行顺序。只有首个 `wait_control` 可以提前读取受保护的控件。控件变为可用时，按名称点击前可以先刷新画面。最终命令行请求必须通过现有会话和 Agent 检查，并与已生成的步骤一致。取消的计划不能再次作为新命令执行。工具确认已同时返回输入期间的画面和回执后，主机可消除匹配的点击事件。用户操作、交付结果未知的事件及后续画面变化仍会传递。 主机为每次输入分别预留一次变化画面和配对回执的投递机会。点击执行期间，主机会将空闲取图最多推迟 500 毫秒。画面变化、用户操作与安全检查仍会得到处理。驱动的点击信号会安排一次重绘后的受保护取图。定时器提前唤醒时，空闲采样会等到预定时刻，避免占用取图通道。若匹配的回执到达时尚无变化画面，主机会在帧率上限内提前取图一次。若首击回执缺少控件信息，主机可以附上本次受保护取图期间开始并结束的按钮等待查询。目标必须唯一且仍未启用。此操作不增加读取次数，也不延迟输入。准备好的目标最多可提前唤醒当前等待中同一帧的一次查询。下一次点击仍然重新定位唯一控件并执行完整的输入前检查。

标准计划移动指针后，主机通常等待一个采样周期加一秒以核对受保护画面。采集较慢时允许在两倍时限内返回，随后必须独立复采，并在正常时限内通过核验才能继续。主机再次核对原画面锚点、取消信号和期间发生的输入。对于已批准的点击、等待、再点击计划，若第二次点击的回执先于中间画面返回，且回执匹配、没有其他事件，主机会把本次发送机会留给回执后新采集的画面。

键入独立的先点击、等待启用、再点击指令，且可用和未启用的按钮分别按名称唯一匹配时，若采用默认的五秒等待上限，主机会绑定两个控件的索引。Pi 可在发出主请求的同时定位第二个按钮。只需提供两个名称的工具仍会展开为相同的三个主机步骤。若明确指定等待上限，则使用完整计划，可在 Pi 开始生成参数时启动定位请求。已有 Pi 会话处于空闲状态时，若这条指令的首帧与上一回合不同且窗口几何不变，主机会在创建附件之前复拍一次。如果两次采样不同，原控件读数失效。送达后画面发生变化仍会使计划失效。此时主机要求 Pi 只用一次计划，中止后报告已完成的步骤，不通过命令行重试。有额外任务、条件或缺少匹配按钮时保留通用实时指引。其他支持的等待表达（包括语音终稿）可以只绑定视图，由已批准的三步计划指定各自唯一的可用和未启用按钮，Pi 再于提交计划时启动定位。这些路径都要求以 `auto` 权限连续观察后台窗口，回合为新建或空闲，且没有提及对象和额外实时指令。等待和最后一次点击必须指向同一枚未启用的按钮。原生工具通过批准后，Pi 还须核对新的受保护画面。匹配的提示只可跳过一次 40 毫秒轮询等待。回执送达期间收到的提示随本次送达失败而作废，即使重试复用同一帧号。点击前主机仍会重新读取控件。

在同样的后台窗口和权限条件下，用户明确要求“请在 Right 按钮可用后点击一次”时，主机可在 Pi 开始生成工具参数前记录唯一的禁用按钮。若该按钮先启用，只有同一智能体的原计划获批后，才能在首个符合条件的新画面上按名称点击一次，前面可有一步等待同一按钮。每一步都须重新读取控件。只有该按钮的启用状态和由此产生的列表排名可以变化。坐标、其他控件、窗口几何或用户输入发生变化时，原请求不能沿用。

在标准执行模式下连续观察窗口时，操作者单独键入的中文短滚动和明确的导航点击指令可沿用语音终稿的本地路径。需要 `auto` 权限、新建或空闲回合，且没有提及对象和工作区实时指令。缺少导航控件采样时，主机可等待原查询最多 120 毫秒。只有查询报错才可补读一次。输入前主机重新检查同名按钮。智能体负责回应，无法再次执行已保留的动作。Pi 处理这类键入请求时，主机可以在首次请求组装期间等待回执和一张新的受保护画面，最长 600 毫秒。输入独立开始。超时后仍可通过常规观察通道投递回执。改口会取消等待。

后台指向工具将定位请求绑定到受保护图像的摘要。标准动作计划在移动期间可将被动取图延后至多一秒。人工事件仍然优先。下一次输入前主机等待新的受保护采样。跨批提交标准计划时，只有上一移动回执后才开始、仍在读取且绑定同一锚点的采样才能用于此次检查。返回的帧序号须更新，画面须一致，期间没有新事件或检测到的控件变化。只有图像字节相同才可保留原始坐标锚点及其有效期。画面未变的移动回执在生成期间保留在队列中。

若首次抓图完成时控件样本已超过 750 毫秒有效期，Pi 有序指令可在保存附件前重新抓图并同时读取控件，最多一次。采样器的退避规则继续生效，过期样本不能用来授权移动。用户明确列出矩形阵列中的目标时，首格编号绑定完整的用户顺序，但只提供首步的位置。完整的阵列编号可提供除末步以外各步的位置。这两种形式都须在独立定位结束后才能执行最后一步。

在持续观察后台窗口的 Pi 操作回合中，操作者通过文字明确列出指向顺序时，若首帧与上轮不同，主机可在附图前复采一次。图像字节和几何状态均一致时可共享首次控件采样，否则丢弃旧采样并请求新控件。主机仅暂存受保护视图的摘要和可用按钮的有序索引，每个按钮都须按名称唯一匹配。提问、改口、复合任务、语音预览和歧义目标仍按原有路径处理。新建 Pi 会话从提交到首次发送前耗时达到一秒时，主机可以对该有序列表复采一次。两次受保护的图像、尺寸、几何状态、显示器和完整的窗口控件列表必须一致。遇到差异、中断或证据缺失就在下发前停止计划。首次请求使用新观察的帧序号和视图投影，沿用同一份附件。发送前的检查也适用于按视觉描述指定的顺序，例如沿两排按钮来回移动。文字指令也可以逐一说明两行或两列的遍历方向，并给出准确数量或明确要求遍历所有按钮。只有完整的窗口控件采样包含四个、六个或八个内容按钮，且构成无歧义的矩形阵列时，才能确定顺序。主机排除原生标题栏按钮，遇到部分可见、受保护或缺少几何信息的内容按钮时放弃提前定位。发送前还会比较控件范围、内容按钮身份和采样完整性，这些额外信息仅供主机内部使用。只有只读定位能提前开始。无法唯一匹配按钮列表时，定位仍要等原生工具获得批准。提示、备用命令和原生请求使用同一帧序号。主机不延长已接纳画面的有效期。中止后报告已完成的前缀及仍待确认的效果。

标准模式和实时模式共用画面描述。view 比较受保护的图像字节和几何信息。两次都有控件采样时，controlsChanged 单独报告控件变化。即使图片完全相同，控件也可能已变化。两项信号都不能证明操作成功。

标准模式在采集所请求的截图时并行读取窗口控件。只有在组装受保护的输入时已就绪的控件提示才会交给 Agent。Host 以上一次已受理的输入为比较依据，忽略失败的提交和较早采集的迟到回执。本次运行只保留用于比较的帧引用和本地指纹，打断或停止时清除。对话中仍保留原始文字和图片。没有明确启用持续同步时，画面变化本身不会触发消息。

Host 声明支持 `standardFollow` 时，人工请求带上 `computerLiveFollow: true` 可为本次 Codex 或 Pi 回合启用受保护的更新。原生执行器受理请求后开始采样。像素、几何信息、光标、可见控件或输入结果发生变化时可以触发新的观察。Host 合并连续移动，内存中最多保留 32 组待发事件，同时提供序号和溢出数量。事件描述操作者类型、操作和结果，省略输入原文、键值、剪贴板内容及原始辅助功能数据。有遮罩的目标还会省略输入坐标和控件提示。物理操作通过受保护画面和抢占信号体现。

原生队列忙碌时，Host 仍持续采样。操作回执优先，推理期间连续变化的发送间隔逐步拉长，工具启动或结束时加快同步。被拒绝或已过期的样本不会推进操作帧。Host 不会在对话中为这些更新新增附件或用户消息。原生会话历史和模型服务可能保留已发送的图片。每次共享仅发给一个任务。改口会替换先前的订阅。交接、人工接管和审批优先于自动操作。即使查看器仍开启，回合结束也会停止观察。原生提交失败时不会自动重发。

带受保护图片的回合沿用用户文字生成的本地标题，跳过可能携带图片的原生标题生成请求。新增画面计数衡量交给 Agent 的新图片数量。原生执行器向模型服务发送对话历史时，可能再次携带先前的图片。

启用遮罩时，检查结果和操作后回执会略去与遮罩相交或缺少可靠边界的辅助功能元素。一个文本框可能包含整份文稿。未经筛选的差异和观察记录也不会返回。请逐个操作可见控件。由于批量操作和脚本的结果可能包含任意窗口文字，Host 会在这类目标上以 `blackout_blocked` 拒绝执行。受保护的录制要求驱动具备 `protectedRecording` 能力。

标准档指路时，若第一次纯文字纠正的受保护画面在首句派发前准备就绪，两句可一起发出。两句须属于同一次运行，助手须支持回合内纠正。Host 分别保存回执和历史，发送前复核两条输入，按顺序附上两张图，指令冲突时以后一句为准。回执确认输入已受理。首句不会为等待纠正而推迟。若首句先发出，纠正沿用已取得的画面，通过原生接口补发。后续纠正和动手模式最多等待十秒，原生执行器确认接收首句后再取图。结束回合或停止共享会取消等待，失败的纠正不会进入后续队列。

发起共享的操作者在标准档回合中改口时，Host 会在取新图前取消等待批准、等待操作间隔或正在检查目标的自动操作，使上一帧的引用失效，并按编号请求移除自动标注。用户仍可手动输入。自动操作须等到原生会话接收最新纠正后才能继续。如果会话支持回传输入标识，Host 会立即统计受理次数，但须等到原生确认和对应的输入回传都到达，才会恢复自动操作。旧纠正的回执或超时都无法解除限制。若发送失败，可通过新回合中的新指令或重新发起共享恢复自动操作。已经发给驱动的动作须先核对结果，再决定是否重试。

标准模式的开口通知可携带共享运行标识和仍在等待回执的命令标识。Host 忽略旧运行的通知。开口通知先于该命令到达时，即使还在创建助手，旧命令送达后也只计入送达次数，不能恢复自动操作。下一条指令确认送达后方可恢复。通知不包含音频或转写内容。

标准档开麦后可在同一连接中连续说话。检测到开口时，可在整句识别完成前打断待执行的电脑操作。原生识别器可直接返回完整语句。本地识别可根据临时字幕的标点和未说完的连接词调整静音窗口，没有线索时沿用原有阈值。离线识别依次保留所有排队音频。只对最新一批音频生成临时字幕，且最后一段有声片段到达不足 200 毫秒。延迟仍从这批的首个片段开始计算。断句后不再显示旧字幕。进行中的离线预览通常可再用 100 毫秒收尾。为减少重新加载模型的开销，实时常驻进程按本句中耗时最长的一次预览等待，最短 500 毫秒，最长 2,500 毫秒。用户明确取消时仍会立即中止。识别器本身不会启动回合。工作台可以明确提交稳定的语音预览，再用最终转写纠正。若上一次预览已落后于实时语音，或本句任一次预览的解码耗时达到两个预览间隔，本次最多可用完整的 2,500 毫秒收尾。

标准模式下，新回合的语音预览滚动在申请控制权之前，主机会先处理已经到达的改口请求，再核对原回合、动作归属和受保护画面。此检查不会增加固定的语音等待时间。已经发给驱动的输入无法撤回。

实时解码期间，如果新增的有声采样达到两个预览间隔（默认合计 640 毫秒），主机会给中间转写事件加上 `catchingUp: true`。下一次解码无需再等一个间隔。追上音频后，即使文字相同，主机也会再次发送。滞后的文字可触发中断，但不会缩短静音等待。队列溢出时，主机会抑制在途预览并丢弃不完整的指令。 反向修订预览滚动时，若原生接口明确因回合结束而拒收，主机可在原命令回执下开启一次新回合。最近正常结束的回合仍须是原预览，共享和权限仍有效，且没有输入回显，也未尝试执行修订的滚动。修订只写入一个回合。超时、中断或有更新回合时禁止转交。

使用常驻 SenseVoice 识别器时，对于主机本地生成、时长不超过五秒的 16 kHz 单声道 PCM16，主机会通过私有进程间通信直接发送采样。识别进程每次都会新建识别流。进程不可用时，主机沿用 WAV 文件和命令行回退路径。其他录音格式和较长的音频窗口沿用原有处理方式。

对于以“一下”结尾的完整中文短滚动指令，16 kHz 常驻 SenseVoice 离线回退模型可在停顿后做一次改口检测。静音至少 120 毫秒后，若新语音不足 240 毫秒，保留本次预览机会，收齐后立即识别，并保留重新说话前的 1.2 秒音频。终稿不等预览。只有再次逐字听到前句的动词和修饰语，后面仅有改口词时，这次检测才可打断旧动作。若听到方向、措辞有变、模型切换或缺少重叠文字，须用完整预览窗口复核。终稿始终使用整句音频。

使用 16 kHz 的常驻 SenseVoice 离线回退模型时，若中文预览重复了前一句滚动指令，并出现明确改口词，下一次预览可从停顿处开始识别。“请往上”等简短开头还缺少动词，或改口词后还缺少明确方向时，不超过两秒的短片段可每隔 160 毫秒识别一次。仅在临时识别时为截断的音节补入 240 毫秒数字静音，无须等待这段时间。截取改口片段时，识别结果必须再次包含改口词和已听到的后续文字。如果前后不符或后续内容超出方向短语的范围，通常会用包含最新语音的完整窗口重新识别。仅当上次预览止于改口词，本次短片段重复改口词且只多出“望”“忘”或“网”，排队的语音又已满 160 毫秒但不足两个常规预览间隔时，主机才会用新语音多复核一次短片段。复核时必须再次听清改口词以及“往”和方向，方向后可接滚动动词，否则回到完整窗口。短暂停顿不会丢掉这次改口，200 毫秒的时限仍从最后一个有声片段算起。若短片段或完整窗口确认在原改口词之后只多出“往”“向”或“朝”，已经排队的新语音可立即触发一次短片段识别。重复识别到同一前缀时恢复原有间隔。主机不会把同音词直接改写成方向。终稿仍使用完整的已缓存语音。断句后不再发布本句的预览。

使用自动语言检测、中文或英文的 16 kHz 实时协同连接，在启用实时预览且有可用的定稿模型时，主机会预热已安装的 X-ASR 进程。每句话使用独立的识别流，说话时每批发送至少 160 毫秒的新增音频，停顿时继续送入收到的静音。SenseVoice 可先提供首段字幕。选用 X-ASR 定稿时只处理剩余音频，流过期或结果为空时回退到完整录音。标准档随每条指令向助手发送一张受保护的截图。

自动断句时，如果短句连同静音不超过 4 秒，SenseVoice 可以在预计断句前的最后 140 毫秒内利用全零静音提前识别。主机会持续收音直到实际断句。只有实际录音逐字节相同、识别配置仍然一致，才会复用成功的结果。即使只有一个采样值发生变化，也会按实际录音重新识别。用户继续说话时，前一次识别完成且新增音频至少一秒后，可以再次提前识别。如果本地实时识别队列丢失音频，主机会丢弃不完整的指令并报告可恢复错误，保留连接继续听下一句。

如果本地转写完成前用户再次开口，主机会暂存迟到的文字，等下一句完整识别后合并提交。音频缓冲区达到上限产生的分段也会暂存，避免单独触发操作。后续识别为空、重置、换目标或换语言都会清空暂存内容。合并后超过 4,000 字符的指令上限时，优先保留最新一句。

接近 30 秒缓冲上限时，本地实时识别优先在短暂停顿后重新开口时分段。如果用户正好说完，尾部静音会留在原句中。实时模式下，OpenAI 已开始生成回复但尚未输出时，本地检测到开口也能打断。原通道继续接收语音和采样画面，主机会忽略已取消回复中迟到的操作。

实时模式等待服务方确认配置。只有发起者经过鉴权的一条电脑连接可以订阅模型语音和发送 16 kHz 单声道 PCM16。OpenAI 适配器会将输入转换为 24 kHz。听写会话元数据本身不授予电脑权限。插话时取消上一轮模型动作并清空播报，同时继续接收纠偏。手动接管后需要由人恢复。急停终止本次运行，恢复电脑后需要另行启动实时协同才能再次共享。

标准档在已鉴权的操作人开口时，可与转写并行启动现有的 macOS 屏幕权限检查。定稿后仍需通过采集和隐私检查。预检不会采集画面，也不会向助手发送临时字幕。

实时视觉按每次开始采集的时间计算间隔。采集和发送共用这一周期。每个会话同时最多只有一次采集或发送，错过的周期会跳过。暂停或重连时，旧帧不能更新新一轮的状态。同一显示器和几何代次内，重复画面最多抑制三秒。开口时距上次发送已满一秒，可提前进行下一次采样并重新计时。传输拥堵时仍会推迟图片发送，音频继续传输。画面持续变化时，提高更新频率可能增加带宽开销。

实时模式下，一组工具调用中的最后一个完整输入动作通过批准、控制租约和画面检查后，主机可以在向驱动派发动作的 24 毫秒后启动受保护的采集。采集仍然串行进行。带有 `duringInput` 标记的变化画面可帮助模型在等待驱动回执时定位下一步目标。画面本身不能证明动作成功，也不能放行下一次输入。

驱动返回时，如果已经送达的画面仍然有效，主机可以直接复用，无需再等一次采集。复用前会核对来源帧、采集时间、几何信息、显示器及其间的变化。复用期限从采集开始算起为 200 毫秒。明确要求操作后观察、按住按键或鼠标按钮、传输拥堵时，均跳过提前采样。

如果没有可复用的画面，主机会尝试在驱动返回后 24 毫秒采集受保护的新画面，画面未变时可在 56 毫秒后复查。新采样会跳过查看器缓存，可能增加采集开销。发送帧率仍受设置限制。

主机会立即向 OpenAI Realtime 发送工具回执。当首次采样可在 24 毫秒内开始时，主机会在请求下一次响应前等待观察结果，从动作返回起最多等 80 毫秒。用户打断后，主机会取消尚未发出的请求。画面变化本身不能证明动作成功。

当 OpenAI 响应标识匹配时，主机会逐项提交工具结果，等该响应结束且所有结果就绪后，只请求一次后续推理。响应取消后，不再发出待处理的后续请求。

实时画面可附带上一帧编号、采集间隔、当前模式，以及最近一次输入所依据的帧和回执状态。即使画面相同，指针移动或控件变化也可触发更新。连续三次画面重复后，空闲采样降到最高每秒 5 帧。如果目标在最近 15 秒内发出过原生变化通知，连续五次画面重复后，空闲采样进一步降到最高每秒 2 帧。发现没有通知的画面变化时，主机会恢复半秒全速采样。通知可以在发送限速内提前触发采样并请求重新读取控件。若查看器已通过 Host 媒体管道接收画面，即使没有原生通知，匹配的帧头也能唤醒空闲采样。Host 会核对会话、目标和几何代次，不会额外打开查看器视频流，也不会把查看器收到的图像字节交给模型。采集期间收到的多次通知合并为一次待刷新请求。即使没有通知，画面变化也能触发控件读取。传输拥堵时，主机会跳过大部分采集，每秒复查目标和权限。主机不会转发原始变化区域。

共享窗口时，主机可在采集受保护画面的同时读取辅助功能控件。读取使用独立的快照命名空间，画面发送无需等待。主机从最多 160 行中选取最多 12 个控件，提供类型、归一化中心坐标、短名称及可用的焦点、选中和启用状态。窗口控件较多时，优先选择有焦点和刚发生变化的控件。这些提示只覆盖部分控件，属于不可信的观察信息。提示不包含输入值、密码框、文档正文或操作令牌。共享显示器、窗口存在适用的隐私遮罩或无法确认窗口身份时，主机省略控件提示。迟到的采样必须匹配画面字节和几何代次，超过 750 毫秒即失效。

OpenAI Realtime 和 Open VLM 随图接收这些信息。控件变化、指针移动或动作复查时画面仍未变化，主机还可向 OpenAI 发送纯文字补充信息 viewUpdate。它只引用最近送达的画面，不会触发回答或延长操作所依据画面的有效期。新的输入、画面变化通知或用户打断会使待发送的控件提示失效。Gemini Live 持续接收视频，近期上下文随明确的文字指令或工具结果送达，后台观察不会发起文字回合。主机只在运行期间将控件提示保存在内存中，状态和遥测均不包含提示内容。更频繁的观察可能增加带宽和模型用量。

对官方 Gemini 端点上已识别的 Gemini 2.5 原生音频模型，Host 请求纳入语音活动以及说话间隙的视频。代理和未知模型沿用默认设置。Gemini 只合并同一帧、同一几何代次的指针、控件和操作结果提示，从原图发送起最多保留 750 毫秒。如果操作后的采样能在 24 毫秒内开始，工具回执可在同一份 80 毫秒预算内等待结果。若观察结果仍未到达，回执会标记 observationPending，省略先前的画面。取消时会丢弃尚未发出的回执，已发出的输入不会撤回。

对 OpenAI Realtime 官方端点已识别的模型，主机请求按语义断句，并在模型上下文满时保留 80% 的会话内容。其他端点沿用原来的断句和截断设置。操作人和助手的字幕缓冲区各保留最后 2,000 个字符。实时动作的工具回执文字省去内嵌的图片字节。

使用 OpenAI Realtime 时，主机会请求服务方移除旧的已确认画面。保留最近三张已确认画面、最近一次开口或提交文字时的画面，以及最近一次成功动作回执复用的画面或回执后发送的第一张画面。旧画面可用于理解指代，不能作为当前点击的依据。清理记录只包含本连接的标识，最多跟踪 24 条画面或补充信息和 32 个待确认的删除请求。已确认的补充信息只保留最新一条，直到新画面或补充信息得到确认。缺少确认或服务方不支持删除时，远端保留情况由服务方决定。图片清理不会删除音频、操作人的消息或工具回执。服务方截断上下文时仍可能移除较早的内容。

用户改口后，运行器丢弃上一轮尚未派发的动作。旧调用仍在收尾时，新标注可以先执行。系统输入与模式移交继续串行执行。排队中的点击保留就绪时的画面依据。迟到的回执不能把已取消的标注写回 Host 状态。

急停立即断开查看者。如果原生流还在启动，Host 返回 `unconfirmed`，并关闭随后才返回的流。再次核对须使用新的停止请求号。重放原请求会保留原结果。

为模型取图时，Host 分别统计权限检查、隐私同步和驱动往返。取图期间更换驱动连接或隐私策略时丢弃旧结果。可选的 `lastCaptureMetrics` 只描述最近一次取图。计时数据不进入图片附件或提示词。

Host 收到助手的首段非空文字、有效音频或开始执行工具时，记录首次反馈。标准模式采用执行器的首次回复回调。服务方回传的随机请求标识可将回复关联到具体文字输入。没有标识时，能够区分的串行回复记为估计。归属不明或过期的输入记为缺测。这些耗时不含渲染和扬声器播放。

实时协同中原生执行器收到纠正时，Host 会将回传的输入标识与当前回合的最新纠正核对。即使较早的指令尚未收到回答，也可按这个边界之后开始的新助手消息估算反馈耗时。较早且仍在等待的输入记为缺测。单独回传标识不算回答。 Host 分别统计派发至回传、回传至关联首段文字的耗时。每项只保留本次实时协同最近 64 个样本，计时报告不含输入标识或消息正文。

检查窗口时，数字版本和 `latest` 只会解析到同一会话、调用方、目标、视图及隐私设置下最近的兼容原生快照。缺少有效基线时重新读取完整树。仅含辅助功能信息的观察省略帧序号和采集时间，使屏幕操作继续以真实画面为准。

实时模型按自动执行者获取控制租约。只有人可以授权操作模式或更换目标。切换窗口会撤销原有查看连接，工作台回到引导模式。后台续做指令会核对原 Agent、正在运行的回合和支持后台操作的窗口。切换成功本身不表示任务完成。

Computer 录屏需要控制权限。Host 串行管理守护进程的录制器，并从已授权会话确定录制来源。macOS 驱动必须声明 `targetedRecording`，并能确认所选显示器或窗口的归属进程。目标不可用时会拒绝录制。紧急停止和关闭录制会话都会完成 MP4 写入。Host 正常退出时也会短暂等待写入完成。定向录制指定 MP4 文件名时，Host 会交付视频并清理临时清单。指定目录时则保留清单。

WebRTC 视频要求守护进程声明支持 H.264；仅支持无损帧的守护进程则自动选择二进制 WebSocket 或 HTTP 媒体流。窗口审查要求已验证的窗口归属者，无法识别归属时直接返回错误。在 Linux 与 Windows 上，即使调用方请求 JPEG，窗口快照仍返回 PNG。

查看器打开或重连时，共享采集沿用会话保存的画质预设。`Smooth` 请求 120 FPS，`Saver` 请求 15 FPS。`Auto` 与 `Sharp` 使用 Host 配置的目标帧率。在 macOS 上，`Auto` 与 `Smooth` 采用实际像素，最高 2880×1800，`Sharp` 最高 3840×2400。输入坐标采用目标的逻辑边界。

媒体代理为每个查看器限制排队数据上限：直连 WebSocket 接收窗口随客户端确认推进，Relay 则使用按字节限额的响应队列。丢失依赖帧的查看器会在下一个视频关键帧恢复。当某个查看器独占流时，Relay 背压或直连查看器的显示上限可降低捕获帧率；新查看器加入后会恢复保存的目标帧率。

媒体代理在现有流统计数据包中透传守护进程的捕获与编码指标。脏区通知独立于视频帧率合并，并在画面静止后保留最后一次待处理变化。

已认证查看器可通过 WebSocket、WebRTC 或 HTTP 在会话作用域内发送 `stream.ping` 回显探测控制通路；Host 仅校验会话可见性并独立于原生输入直接应答。

`src/application/agents/` 负责轮次编排、原生会话生命周期、认证解析（`auth-resolver.ts`）、统一 `AuthSession` 编排（`auth-service.ts`）与执行器就绪探测（`executors.ts`）；`src/agents/` 负责原生/受管软件管理（`software.ts`）、隔离配置档（`profiles.ts`）与回环本地 AI 服务发现（`local-services.ts`）；`src/security/vault.ts` 负责加密 `SecretVault`。

同一执行器在启动、恢复和手动刷新时共享一次原生探测。Host 在启动时检查安装情况，优先处理记录缺失或过期的已安装执行器。Host 不定时轮询，也不在启动后追加全量扫描。每台 Host 根据自身和执行器的 ID 确定稳定的错峰间隔。手动刷新、二进制变更和默认账号变化可以跳过等待。用户单独刷新某个执行器时可直接越过启动队列，不影响其他执行器。

- 安装匹配时，就绪的非空模型目录可复用 24～48 小时，部分就绪的目录可复用 12～24 小时。未安装、需要登录或空列表的复用窗口为 6～12 小时。账号详情仍仅保留 15 分钟。
- 失败或未能确认的探测在重启时有 30～60 分钟冷却期。启动探测失败且没有可用列表时，在后台补试一次。补试逐个进行，每次等待 2～5 分钟，有前台任务时继续推迟。
- 启动时，Host 找到已安装且没有缓存列表的 Agent 后，即可在查找其他可执行文件的同时开始探测。首次就绪或登录状态变化会在下一次事件循环推送，后续更新合并发送。未安装项无需额外等待。
- 启动探测、安装与登录复查、全量刷新默认共用三个并发名额，受可用核心数限制。可用核心数达到八个且一分钟平均负载不超过核心数的一半时，Host 启用第四个名额。每核平均负载超过一时，多核 Host 使用两个名额。前台回合运行期间，Host 每次只运行一个探测，启动阶段的原生进程间隔 2.25～4.5 秒启动，并跳过可选的推理档位预热。系统支持时，后台原生子进程以较低优先级运行。预热一次只使用一个会话，最多检查八个候选模型，高负载时跳过大目录。

打开草稿、回到应用或打开 Agent 选择器时，客户端可请求 `POST /api/executors/refresh?changes=1`。Host 比对可执行文件路径和文件元数据，只对安装有变化或等待登录的执行器发起原生检查。接口立即返回，结果通过 `executors.updated` 推送。客户端和 Host 均合并两秒内的重复请求。每个执行器每分钟最多复核一次登录状态。

可见页面选中的执行器可通过 `POST /api/executors/:id/refresh?auto=1` 请求优先检查。Host 按当前状态判断目录是否缺失、读取失败、待确认或过期。首次选中可以跳过启动或注册时的失败缓存，之后的自动请求共用一分钟冷却期。注册、软件变更、默认账号变更或选中后，如果目录仍为空或检查失败，Host 空闲时会在五秒后再查一次。手动刷新可以跳过冷却期。

同一默认账号并发出现认证失败时，Host 立即将执行器标记为需要登录，并让这些请求共用一次排队中或进行中的复查。登录复查和五秒后的目录补查与常规探测共用动态并发名额。名额空出后，登录复查优先于可选的目录补查。排队时间不计入原生探测的超时时间。前台回合运行时跳过可选的目录补查。安装、账号或先前观察到的状态变化后，Host 丢弃过期的排队任务。用户仍可立即手动刷新指定的执行器。

对于 macOS 上的 Antigravity 默认账号，Host 在启动和安装检查时暂缓原生模型探测，等用户选中执行器或手动刷新后再获取模型。Host 会跳过该账号的自动重试和推理深度预热。普通用量查询复用已有额度数据，手动刷新用量时可重新查询额度。

目录接口接受 `?executor=<id>`，与快照共享缓存预算。模型数量不变时，完整模型选项的内容摘要仍能使旧的精简快照和目录响应失效。单独刷新会随结果返回 Host 事件序号。

Host 为每个执行器保存最近一次确认的非空模型目录，以原子替换方式写入私有快照。扫描期间分批保存已完成的探测，单独刷新和关闭时写入剩余变更。同一 Host、安装和账号范围内使用以下规则。

- 模型目录不会因时间过长被淘汰。超过复用窗口后仍可展示模型，复核期间不恢复旧的运行状态或认证信息。
- 超时、失败和空结果均保留原列表和确认时间。非空列表首次变短时与原列表合并，连续两次返回相同的模型 ID 集合且 CLI 版本一致才确认缩减，重启后仍能接续判断。数量相同或增加时直接采用新列表。
- 暂时找不到安装时隐藏目录，恢复后再使用。退出登录、明确切换账号、默认启动配置改变或移除适配器时，旧目录失效。工作区绑定、凭据验证和显示名称修改不影响默认目录。

跨执行器路由使用统一的模型偏好顺序。显式请求、套件和角色规则仍然优先。请求明确指定模型时，Host 不会从其他模型的使用记录中带入推理强度或加速开关。

已有回合运行时，`agent.configure` 先保存同一模型的推理强度偏好，再尝试实时更新。回执的可选字段 `effortEffect` 区分原生端已接受（`applied`）、推迟到下一轮（`deferred_to_next_turn`）和结果未确认（`unknown`）。Host 将请求绑定到原会话和原回合。仅针对本轮的更新还会指定原生回合 ID。会话级更新按顺序执行，下一条消息会等待正在进行的调整完成。如果写入未获确认，Host 会在发送前重新打开原会话。会话启动期间，首个请求仍有可能采用最新设置，此时回执返回 `unknown`。迟到的原生模型通知会更新已打开的会话状态，同时保留用户为下一条消息选择的待生效设置。

执行器发现通过 `executors.updated` 发布原生模型目录。Host 分别保存 Agent 的模型、推理强度和加速开关（`fast`），在派发下一轮前应用最新设置。需要重启原生会话时，继续使用原有的会话引用。处于待完成或失败状态的配参步骤绝不会带着陈旧配置派发轮次。

模型思考强度查询端点针对单个 Workspace、执行器与模型解析可选项。由于查询需要启动一个短生命周期原生会话，远程设备必须对该工作区具备 `run` 权限。Host 按执行器、原生工作区路径、模型和启动配置合并并发读取，在内存中缓存最多 512 个成功结果，有效期为 24 小时。默认启动配置下已确认的档位（包括已确认无档位的结果）还会随目录写入磁盘。手动刷新模型选择器时，客户端会向思考强度端点发送 `refresh: true`，绕过缓存查询当前所选动态模型的档位。查询失败时保留上次成功的结果。旧版 Host 可能忽略该可选字段。

`src/workspace/` 负责读取文件系统可用性与 Git 检出元数据；Host 组合根将该读取器注入 SQLite 仓储以物化 Workspace 视图。

已认证的工作区变更读取接口返回当前已暂存与未暂存文件列表（支持 `?fresh=1` 绕过短期 TTL 缓存）及所选文件的按需补丁。Host 在已注册检出目录内执行有界只读 Git 命令，未跟踪文件仅做标记而在被选中前不读取其内容。有界且带引用计数的 `WorkspaceChangesWatcher` 监听处于活跃观察中的检出目录及其 Git 元数据/引用，发出防抖的临时 SSE `workspace.changes.dirty` 通知（严格遵守设备工作区授权）。已知具体路径的文件操作与具名文件系统事件会附带工作区相对路径；无名事件或超大批量事件会触发工作区级全量复核；后续文件系统通知还可携带观测到的文件尺寸或删除信息，使目录列表保持最新的客户端跳过重复读取。已认证的本机操作者及拥有 `run` 或 `terminal` 能力的远程设备可在仓库锁保护下执行 Git `stage`、`unstage`、`discard` 与 `commit` 操作（`POST /api/workspaces/:id/changes/{stage,unstage,discard,commit}`），立即失效缓存并广播最新状态。

文件预览端点以不透明附件形式流式传输已注册工作区内白名单格式的文件，权限与路径解析规则与文本读取保持一致。大小上限分别为：Office 文档 24 MiB、图片 32 MiB、PDF 48 MiB、音频 64 MiB、视频 128 MiB。携带匹配文件修订 ETag 的已授权条件请求会直接返回 `304` 而不打开文件流；具体解码在 Workbench 侧完成。工作区文本文件（上限 2 MiB）返回确定性内容版本以支持乐观并发控制；已认证本机操作者及拥有 `run` 或 `terminal` 能力的远程设备可在已注册工作区内原子保存、创建、重命名/移动与删除文件或目录，同时严格拦截 `.git` 与路径/符号链接逃逸。

`GET /api/workspaces/:id/file` 支持传入 `preview=text`，一次返回不超过 5 MiB 的 HTML、Markdown（含 MDX）、SVG、JSON、CSV 和 TSV 文档。超过 2 MiB 时，Host 按 UTF-8 字符边界切分，将剩余内容放入 `previewTail`，并为这类响应使用独立的 ETag。更大的文件和普通读取仍只返回最多 2 MiB 的开头。编辑器将截断的开头标为只读，写入上限仍为 2 MiB。获取原件时，可向 `file-preview?download=1` 传入截断文件的 `version` 作为 `expectedVersion`。Host 在打开原件后核对文件标识与时间戳，版本变化时返回 `409 file_changed`。对上述格式不超过 8 MiB 的带版本整份预览，Host 会在读完后再次校验版本，再发送这份快照。普通下载与分段请求仍使用流式传输。

Host 执行层与运行面加固模块（`src/workspace/pty-holder-daemon.ts`、`src/agents/agent-holder-daemon.ts`、`src/workspace/watcher.ts`、`src/workspace/git-limiter.ts`、`src/workspace/service-proxy.ts`、`src/agents/command-output-hub.ts`、`src/runtime/event-loop.ts`、`src/runtime/resource-telemetry.ts`）负责隔离交互式 PTY（含多端尺寸主权仲裁、DEC/Kitty VT 模式重水化、重放期设备查询剥离与 `POST /api/terminals/:id/activity` 可选终端活跃状态钩子）及常驻 stdio Agent 中继（含 `RelayedAgentAckCursor` / `keepFrom` 完整重放），在 Linux 下采用忽略剪枝目录监听、`.git` 金丝雀探针与退避轮询，限制并发 `git` 子进程，提供仅限回环的 `.localhost` Worktree 服务反代（`/api/service-proxy/routes`）与按需节流命令输出旁路流（`GET /api/agents/:id/commands/:toolUseId/output`），并提供 `GET /api/health` 与零空转按需遥测 `GET /api/runtime/telemetry`。详见[Host 执行层架构](../../docs/zh-CN/architecture/host-execution-layer.md)。

- 入口：`src/main.ts`
- 工作区依赖：`@ramulus/core`、`@ramulus/client`、`@ramulus/agents`、`@ramulus/profile`、`@ramulus/spec`、`@ramulus/extensions`、`@ramulus/host-service`、`@ramulus/i18n`、`@ramulus/mcp-client`、`@ramulus/companion`、`@ramulus/relay-transport`

[源码组织](../../docs/zh-CN/architecture/source-organization.md) · [分层架构](../../docs/zh-CN/architecture/layering.md)

## 工作台配置

清空历史、导入导出偏好、重置和手动同步在用户确认后再次检查实时授权。即使浏览历史已满、新访问没有改变记录数，旧预览仍会失效。浏览器拒绝安装提示时，工作台返回手动安装入口。

账号池耗尽时，Host 停止原生启动和探测，包括会话之外的请求。进行中的探测不能把旧成员的健康状态写给新成员，也不能清除较新的授权失败记录。

HTTP MCP 探测、路由和本地代理使用同一选定的 OAuth 登录。收到明确的 401 后最多续期并重试一次。授权已被撤销或再次收到 401 时需要重新登录。续期服务暂时不可用且无法继续请求时，代理返回 503 并保留登录。Composio 在续期中断或授权撤销时都不会自动切换到已保存的 API 密钥。关联应用时一旦密钥被明确拒绝，就停止后续请求。

Host 向兼容客户端声明 `settings-v1`。每个窗口注册临时认证通道，只有本机操作者可以列举目标。工作区 Agent 只能向发起当前轮次的窗口请求获准的设置。断开连接即使目标失效。Host 在投递变更前保留命令 ID。已配对窗口必须持有有效的 `operate` 授权。Host 根据设备身份识别远程连接，过滤目录读取，在确认期间重新检查授权。Agent 请求还须匹配原轮次和会话。撤权后无法取走暂存图片。投递期间失联可能导致结果未知，先查原回执并回读目标，再决定是否另行修改。本地图片在内存中短暂中转，仅供一次授权传输，不写入偏好文档。

通过受限资源库解析接口比较分配元数据和会话采用情况。该接口不打开关联的指令文件。完整预览、凭据和偏好文档沿用原有访问限制。条件式会话修改在事务边界核对配置版本，工作区角色默认值使用独立的修订检查命令。

操作者可以查询会话身份和资源库采用记录，无需启动会话。条件式换号会复核绑定、成员和可用性。成员更换账号后，旧租约不能继续访问原档案下的附加资源。MCP 登录状态按条目和流程隔离。同一账号的并发刷新共用一次请求，在保存前复核账号。凭据只用于原服务地址。Agent 与伙伴的快照、会话读取和流式会话更新省略账号绑定和池租约。受保护的 MCP 连接带有 `serverRedacted` 标记。Agent 仍可管理普通分配，涉及凭据或本机覆盖的连接配置由操作者修改。

插件变更会核对包内容、工作文件和分配修订。仓库事务执行期间暂存托管文件与登记信息，写入失败时恢复原文件。覆盖本地编辑需要单独复核，Hook 逻辑变化后须重新批准。备份预览会校验加密存档。按版本恢复时重新检查目标状态，数据库写入失败后回滚暂存的 Skill 文件。

操作者复核账号绑定时，Host 在同步写入前比较目标范围、配置版本和受影响会话。受限执行器视图省略账号清单与启动环境详情。连接器等待授权期间保留原资源和伙伴绑定。MCP 路由在换号或凭据变更后淘汰缓存连接，受保护的工具清单不写入路由磁盘缓存。单个窗口最多可排队 16 个普通设置读取请求。预览和写入独占通道。

连接器授权在发布前复核工作区、锁定版本和伙伴。数据库写入失败时恢复原加密凭据。服务商明确拒绝授权时清除应用可用性缓存，恢复后需重新检查。原生身份探测可能返回未知状态。外部切换后应刷新探测。启动指定原生账号时必须匹配探测结果，Host 不会自动切换共享账号。

本机操作者通过 `POST /api/library/skills/:id/file/review` 预览变更或核对当前文件哈希后执行。哈希冲突返回 HTTP 409。内容相同时修订号保持不变。保存资源库修订失败时，Host 恢复原文件。该接口拒绝符号链接和删除 `SKILL.md` 的请求。
