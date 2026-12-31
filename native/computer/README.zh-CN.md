[English](README.md)

# Ramulus Computer（`native/computer/`）

基于 **MIT 许可证**的 Ramulus 跨平台原生桌面观测与后台输入守护进程。

## Relay 桥接兼容性

每个原生设备会话在加密前最多排队 8 MiB 和 4,096 帧。任一上限被突破时结束该会话，复用会话编号前丢弃已退役会话的待发数据。IPC 断开时关闭桥接连接，重新收到配置确认后才恢复请求。恢复期间注册结果可能未知，避免用同一身份并行注册。

每条原生注册连接按已认证的 Noise 对端密钥归并会话。唯一的 WebSocket 写入任务在加密前选择明文，控制帧优先，交互与媒体帧连续发送上限为八帧，每个密钥的文件传输量子为 32 KiB。按含帧头的 Mux 编码字节扣减额度。HTTP 桥最多允许八个并发文件读取，正文预留总量上限为 512 KiB。每条文件流同时只预留一个分片，出队或取消时释放。此限制不含 HTTP 头、套接字缓冲区和正在加密或写出的记录。

写入任务为所有文件数据共用一个发送截止时间。`deliveredBulkBytes` 只统计普通 Mux 信用确认的已消费字节。按完整批次边界采样耗时，使用本次注册的探测往返时间，连续 1.2 秒无反馈后清除估计。即使各流均未攒够首批信用，也会恢复一份有限的起步额度。文件等待时，控制与交互帧仍可发送。流结束或重置时释放在途记录，未确认的尾部不计入交付量。

`media.relay.status` 的可选字段 `egress` 按需返回本次注册的计数和实时用量。数组依次对应控制、交互、媒体和文件。出队字节只统计进入加密环节的数据，交付和应用确认需另外取客户端证据。重连后重新计数。状态通知省略这些计数。

单区 Rust Relay 试验使用 `relayMuxBridgeAuth`、`relayMuxProbe` 两项 IPC 能力与每次启动生成的凭据连接 Host 回环 HTTP 桥。转交请求前移除传输专用请求头，继续执行 Host 设备授权检查。Rust 注册支持 Noise XX。启动时遇到旧守护进程、多区域、注册调度试验或已配置的对等中继服务时走 Node。保留默认 Node 实现时不设置 `RAMULUS_RUST_RELAY_MUX`。

Host 通过 `media.relay.probe` 主动检查边缘连接。并发检查共享一次 ping，采用最早的截止时间。只有同一条注册连接返回的 pong 才能确认可用。重连退避中收到检查请求会唤醒重试，并报告尚未确认。

## macOS 上的 Android 模拟器视频

Host 可以单独启动短时编码子进程。它根据已核实的模拟器端口确定只读共享内存名称，核对所有者和尺寸，等待模拟器发布新画面。关闭标准输入会结束会话。此路径无需访问桌面录屏或辅助功能。

模拟器依次写入像素、帧号和时间戳。采集线程等到帧号和时间戳都发生变化且时间戳非零才接受新画面。帧号可以回绕或跳号。转换后再次核对这两个字段可以发现头部变化。由于只有一个共享缓冲区，模拟器仍可能在更新这两个字段前就开始覆盖像素。

模拟器发布新画面后，子进程仅在视频流存续期间向 macOS 请求低延迟调度。它与 Studio 录制使用相同的活动选项，允许系统在空闲时睡眠。检查缺失或停更的共享内存时不会发出这项请求。

子进程通过二进制管道把 16 字节帧头和 H.264 数据一起交给系统写入。若只写入了一部分，就从首个未发送的字节继续。Host 仍能处理拆分到多次读取的包、一次读到的多个包和只有帧头的心跳包。

采集线程默认用 Accelerate 将共享内存中的 BGRA 像素转换为 BT.709 视频范围的 NV12，写入可复用的 Core Video 缓冲区。转换器或缓冲池无法创建、填充失败时，改用 BGRA 缓冲池。两条路径都会再次核对发布标记，再将独立缓冲区交给 VideoToolbox 做低延迟 H.264 编码。只有模拟器预览请求优先考虑编码速度，桌面采集仍优先考虑画质。专用管道保留原始采集时间戳。

只有发布间隔和实际观察间隔都在 13 至 20 毫秒之间时，读取器才按 60 Hz 预测下一帧。从发现上一帧开始计时，先等到第 11 毫秒，转换耗时计入等待时间。临近预计发布时间时提高检查频率，第 14.5 至 18 毫秒之间每次请求休眠 200 微秒。迟到的画面可能很快被覆盖，因此第 20 至 34 毫秒之间每次请求休眠 180 微秒。启动和不规律更新时沿用常规轮询，两个间隔都恢复正常后再预测。

画面静止达到 80 毫秒后，读取器将等待时间延长到 5 毫秒。请求关键帧或关闭控制管道时会唤醒正在长时间等待的采集线程。提交队列已满时，待处理标志会保留请求。实际唤醒时间还受系统负载影响。

独立线程负责向 VideoToolbox 提交画面。提交队列最多容纳 12 张画面，输出队列最多容纳 24 个数据包。转换像素前，采集线程在两个队列中各预留一个位置。输出位置一直保留到异步编码回调交付画面，避免画面转为静止时因管道已满而丢掉最后一张编码参考帧。提交线程在首帧和请求的关键帧提交后立即让 VideoToolbox 完成编码，静止画面无需等到下一帧就能显示。发送空闲心跳前和退出时也会先完成待处理的画面。连续运动的普通帧仍异步编码。心跳共用输出容量。跳过重复画面或检测到发布信息变化时，预留的位置会释放。

本地诊断时可将 `RAMULUS_DEVICE_VIDEO_TRACE_NATIVE` 设为每路视频独用的私有 CSV 路径。独立线程每收到 256 个事件或经过 500 毫秒原子更新一次快照，退出时写完剩余事件。采集、编码和数据包写入线程提交事件时无需等待文件操作。按采集时间筛选前，先在整个文件中检查 `kind=0` 的记录。它们没有采集时间戳，`value` 表示丢失的计时事件数，出现时本次记录无效。正常播放时保持诊断关闭。

任一队列满时，读取器保留上次接受的帧号和时间戳，以及待处理的关键帧请求。恢复后直接采集当前画面。消费端阻塞期间，中间画面仍可能被覆盖。

每路视频的提交线程保留上一次提交的一个池化缓冲区。编码普通帧前，线程会比较所有可见像素的字节，包括 BGRA 行或 NV12 的亮度和色度两个平面。如果画面完全一致，就只定期发送心跳。请求的关键帧和无法比较的画面仍会编码，已编码的参考帧完整保留。

两次发布之间收到关键帧请求时，提交线程复用保留的画面和最近一次接受的采集时间。重发时只递增编码器的呈现时间戳。关键帧请求优先于心跳，直到有可用画面且队列有空位才会被取走。

## 独立运行的连接端点

`ramulus-computer-nightly` 的默认套接字和 PID 文件使用独立的 `ramulus-computer-nightly` 命名空间。Stable 和 Beta 沿用 `ramulus-computer`。旧版独立运行的 Nightly 守护进程使用共享的默认端点。如需重新连接，请通过 `--socket` 指定核实过的路径。停止前请确认进程归属。Desktop 和 Host 仍会显式传入各自用户配置对应的端点。

## 浏览器输入和快照

原生 CDP 适配器使用 CSS 像素比较 `semantic_v2` 的布局边界和视口。文档宽度和 CSS 内容宽度均可用时，以两者的比例换算坐标。快照选中节点数包含没有可操作引用的节点。

`browser_type` 使用输入框的原生选区替换邮箱和数字。焦点和选区准备好后，驱动才会检查可读取的字段。只有输入前不存在、输入后出现的文本才能确认写入。检查点击和输入结果时，驱动会跳过密码框的值。操作记录只保存判断结果。提交表单、原本已有相同文本、字段会自动规范化输入或无法回读时，效果仍标为无法验证。若操作疑似未生效，请先检查字段再重试。

浏览器点击后的页面一旦发生变化，驱动就停止回读。窗口标题被截断时，只有唯一匹配才能用于绑定。读取语义快照遇到超时后，驱动会停止尝试更浅的 DOM 树。

## 原生窗口和输入

- macOS 会分别返回文本框的占位符、帮助信息和实际值。向文本框写入 `0012` 时会保留前导零。后台按坐标命中可操作的辅助功能元素时，驱动会保护原窗口的焦点，并报告操作期间打开的窗口。Finder 重命名未得到确认时，请先检查文件名再重试。
- Windows 会检查光标能否到达目标窗口内的指定位置。后台向指定控件输入时，驱动会核对控件与窗口的归属。如果 UI Automation 无法读取待修改的当前值，驱动会拒绝这次写入。多行文本回读允许 Windows 换行符。
- Linux 会在缺少角色名称时尝试读取 AT-SPI 角色编号，跳过已失效的控件，并避免把密码掩码当作字段内容。菜单指令超时后，操作可能已经生效，请先检查是否有弹窗。在 X11 下，后台点击文本框和表格单元格会使用指针，无法投递时会报告不可用。仅执行 AT-SPI 动作可能让键盘焦点停留在上一个控件。Wayland 虚拟指针使用目标输出当前生效的显示模式。

## Agent 光标

在 X11 上，光标浮层和实时标注需要 RandR 和支持输入穿透的 SHAPE 窗口。浮层无法启动时，守护进程会报告 `liveAnnotations: false` 并拒绝标注请求。桌面捕获和输入可独立工作。重新检测 Computer 状态会更新这项能力，无需重启驱动。

Host 可在同一控制连接上先发送 `cursor.configure` 通知，再发送输入。任务光标默认使用精简角标，移动时隐藏名称，悬停时再显示。详细角标仍可展示动作上下文，也可以显式隐藏名称。每个会话分别设置角标模式、停留时间、光晕、旋转和浮动效果。显示信息设为 `null` 或连接断开时会移除浮层。显示信息不会替换会话标识。旧版守护进程会忽略该通知。

## 架构

- `ramulus-computer-contract` — 共享工具与线缆协议 Schema，包含 `live_ipc.rs`（`BlackoutMode`/`PrivacyBlackoutSyncParams`、`LiveAnnotation`/`OverlayAnnotationsUpsertParams`/`OverlayAnnotationsClearParams`、`FrameAnchor`/`StaleFrameNack`、`ObserveAfterParams`/`ObserveAfterResult` 与 `GlobalSafetyEvent`）。
- `ramulus-computer-core` — 平台无关的会话、授权、捕获、浏览器 CDP、沙箱脚本引擎，以及实时共在核心子系统：`global_safety.rs`（`RAMULUS_INJECT_TAG`、`DoubleEscDetector`、`PhysicalPreemptMonitor`、`GlobalSafetyCoordinator`）、`lease_fastpath.rs`（人类输入快路径及仅用于亚毫秒级安全切断与按键释放的自主 Agent 租约追踪）、`blackout.rs`（`BlackoutMasker` 原地 BGRA/RGBA/NV12 物理像素涂黑遮罩）、`ai_vision.rs`（`AiVisionHub`/`AiVisionSubscriber` 深度 2 环形缓冲与 `DisplayFrameFence` 过时帧围栏）以及 `ax_prune.rs`（9 步语义 AX 裁剪与 `AxTreeDiff`）。
- `ramulus-computer-macos` — macOS Accessibility、ScreenCaptureKit、CoreGraphics、SkyLight 后台焦点与 AppKit 叠层。
- `ramulus-computer-windows` — Windows Win32、UI Automation、Windows.Graphics.Capture 与分层叠层。
- `ramulus-computer-linux` — Linux X11/MIT-SHM、基于 D-Bus（`zbus`）的 AT-SPI、Wayland 与 xdg-desktop-portal + libei。
- `ramulus-computer-uia` — Windows UI Automation 辅助二进制。
- `ramulus-computer-overlay` 与 `ramulus-computer-motion` — Agent 光标运动曲线与矢量叠层渲染（`annotations.rs` 新增线程安全 `AnnotationRegistry` 与防捕获 `tiny-skia` 绘制，支持 `circle`、`rect`、`arrow`、`label`、`highlight`、`confirm_ring` 实时引导标注；运行时按系统字体查找，不内嵌 OFL 字体）。
- `ramulus-computer-runtime` — 纯 Rust 驱动运行时（无 UniFFI / MPL-2.0 绑定）。
- `ramulus-media-core` — 基于 `bytes::Bytes` 的零拷贝 `MediaFrame` 分发总线、`RMC2 v2` 64 字节帧头（兼容 v1 32 字节）、统一 `BweController`、`RenditionGraph`、`ResolutionFpsScheduler` 与纯 Rust `rusty-opus` 48 kHz Opus 编码器。
- `ramulus-media-rtc` — 原生 Rust WebRTC 媒体面（`str0m` + `dimpl` + `str0m-rust-crypto`，H.264/HEVC RTP + 漏桶 Pacing + TWCC/NACK/PLI + Opus 音轨 + `control`/`telemetry`/`detail` 三条 SCTP DataChannel + 强制三态隐私策略 `IceDriver` + `sei.rs` H.264 Annex-B `user_data_unregistered` SEI 帧锚点注入/解析与 ITU-T EPB 转义）。
- `ramulus-media-transport` — 一步到位直连二进制 WebSocket 服务（Loopback + LAN + Tailscale 私网动态绑定、Host 签发 30 秒单次 SHA-256 票据、`ramulus-computer-flow-v2` 双确认 `frame_ack`、毫秒级撤权断连）。
- `ramulus-media-browser` — 原生 Rust 浏览器媒体管线（`headless_cdp` 单次解码与 SOF/IHDR 真实尺寸探测、Electron `beginFrameSubscription` 二进制直入）。
- `ramulus-relay-core` — Host 侧出站 Relay WSS 客户端、与 `@libp2p/noise` 字节级互通的 `Noise_XX_25519_ChaChaPoly_SHA256`、9 字节 `RelayMux` 与 4 级加密前优先级调度器，支持零 UDS 拷贝直入媒体流。
- `ramulus-computer` — 单一自包含守护进程与 CLI 二进制（`serve`、`status`、`stop`、`permissions`、`call`、`list-tools`、`describe`、`revoke`、`manifest`），保持 macOS TCC 责任链归属。
- `helpers/` — 可选的 MIT 许可 Linux 合成器辅助模块（KWin、GNOME Shell Wayland、Hyprland）。

模型取图在独立工作线程中先遮罩再缩放与编码。目标校验只保留通过复核的画面锚点，查看端沿用自己的流缓存。有窗口流时，`lookupUs` 包含近期受保护画面的像素转换和检查。`acquireUs` 记录额外的采集。开发构建对 image 依赖启用优化，保留原有 Lanczos 滤镜与编码参数。

在 macOS 上，实时协同请求 JPEG 时会先检查遮罩，再用 Accelerate 缩小交错排列的 RGBA 图像。本次取图有像素被遮罩、请求 PNG 或原生缩放失败时，沿用跨平台缩放路径。尺寸上限和 JPEG 质量参数保持不变，重采样可能改变个别像素和编码结果。

智能体按受保护帧操作且明确指定 `observeAfter.mode` 为 `none` 时，IPC 队列保留帧序号和预期几何版本。动作按会话顺序执行，不会与查看器的移动事件合并。驱动在输入前验证画面，主机负责观察效果时跳过额外截图。在 macOS 上，此类窗口操作有更短的光标动画。点击和滚动反馈的计划抵达时间上限为 48 毫秒，指向为 100 毫秒。各条命令分别携带时长，保留原来的轨迹、抵达后的动效及其他会话的设置。显式移动仍等待抵达。帧调度和后台事件投递可能耗时更长。只有反馈动作使用已有的批量等待策略。设置 `RAMULUS_COMPUTER_BATCH_PACING=full` 可以保留原来的时长和等待方式。

在 macOS 后台实时指向辅助功能目标时，驱动等待 `AXShowAlternateUI` 的同步结果，下一次移动仍负责恢复之前的状态。对于非 Chromium 目标，由主机负责后续观察，省去一次额外的控件子树比较和最多 150 毫秒的重绘等待。已发送动作不能证明控件已出现。Chromium 仍需通过比较决定是否提示浏览器备用路径。直接调用、实时模式外的批量调用和完整节奏模式保留原有检查。

对上述绑定画面的点击、滚动和指向操作，macOS 适配器可在一次原生工具调用中传递归一化坐标换算时使用的窗口边界与比例。此路径要求预期的窗口所有者和尺寸匹配，并且同时具备注册表标记的原生像素和实时操作上下文。工具将像素转回屏幕坐标前，再次读取窗口所有者、窗口编号、屏幕原点、尺寸和比例。发生变化即停止输入。这样可以省去一次仅为测量比例的截图。独立工具的截图坐标仍须经截图验证，后台投递检查、焦点保护和后续画面观察保持生效。

在 macOS 上截取单个窗口时，ScreenCaptureKit 和 SkyLight 各有一个独立的工作线程名额，每次调用的超时时间均为三秒。阻塞的调用只占用自己的名额，返回后才会释放。调用方丢弃迟到的结果。SkyLight 复制像素后会复核窗口身份。超时限制分别适用于两种原生方式，不涵盖可选的命令行后备方式。

在 macOS 上，ScreenCaptureKit 的启动与停止由独立线程执行。最多允许四次原生启动同时等待，与截图采集分开限流。调用方最多等待五秒。超时的工作线程在实际退出前继续占用名额。迟到的流会被丢弃并停止。只有采集源确认停止后，关闭操作才返回成功。

启动后，若 ScreenCaptureKit 报告应用连接中断，仍有查看器订阅的采集源会逐次延长等待时间，在原目标上最多重试三次。每次都重新核实窗口所属进程、采集权限和隐私遮罩。用户主动停止、拒绝授权和其他错误不会触发自动重试。

在 macOS 上，目标帧率为 60 FPS 及以上的流会保持 ScreenCaptureKit 按源帧率采集，并在编码前做帧节奏控制。实时流支持按需提高采集帧率。临时降低帧率时，Host 可通过 `dynamicSmooth120` 保持高刷新率下的 H.264 分辨率上限，避免重建编码器。采集沿用当前显示模式，不切换显示器布局或刷新率。

ScreenCaptureKit 重复发送完整画面时，VideoToolbox 的每路输出会在隐私遮罩和限帧处理之后比较可见像素。静止时跳过相同画面的编码，保留最新采集帧供视觉读取和细节刷新。像素、窗口位置或尺寸、隐私策略、编码配置发生变化，或收到关键帧请求时，恢复编码。持续运动时，比较间隔至少为 80 毫秒。因此，即使连接健康，采集帧率也可能高于送入编码器的帧率。补送末帧和常规采集共用同一个发送时机，防止延迟回调在同一时段重复送帧。超过 60 FPS 时，采集队列最多容纳六帧，为编码器仍在使用的画面预留空间。已确定需要整帧细节刷新时，仅当有等待画面变化的监听器时才读取脏矩形。

在 macOS 14 及以上版本中，所需的 ScreenCaptureKit 接口可用时，`daemon.hello` 会声明 `capabilities.targetedRecording`。使用 `start_recording` 定向录制 MP4 时，传入 `record_video: true` 和 `video_options`，后者包含 `target`（`{kind: "display", display_id}` 或 `{kind: "window", window_id, pid}`）、`fps`（30、60、120）、`codec`（`h264`、`hevc`）和 `quality`（`standard`、`high`）。ScreenCaptureKit 按所选画面的实际像素分辨率采集，AVAssetWriter 保留源时间戳和结尾静止时长。该模式生成无声 MP4 和清单，不记录全桌面鼠标日志或逐次操作轨迹。目标或编码器不可用时请求会失败。省略 `video_options` 时仍使用原有轨迹记录器，在 macOS 15 及以上版本中还可同时录制默认显示器。

在 macOS 15 及以上版本中，驱动声明 `studioRecording` 后可按需启用 `video_options.studio` 中的轨道。经明确授权，`mic.wav` 和 `system.wav` 与录屏共用时间基准。麦克风默认使用系统输入。驱动声明 `studioMicrophoneSelection` 后，仅在启用 `microphone` 时传入 `microphone_name`。每次开录或续录时，驱动都按名称精确匹配唯一设备并取得原生 ID。找不到设备或同名设备不止一台时返回 `studio_mic_unavailable`。浏览器设备 ID 仅在所属来源内有效。

整机声音仅适用于未启用应用或矩形区域保护的整屏录制。驱动声明 `studioApplicationAudio` 后，操作者可为单个符合条件的窗口开启 `application_audio`，录制范围包括**所属应用所有窗口的声音**。驱动核验窗口归属和敏感应用，拒绝同时裁切画面或采集整机声音。`region` 使用相对所选显示器的逻辑点坐标。`excluded_window_ids` 指定要排除的录制工具窗口。

本地 Studio 清单在各 PCM 轨收尾时用 `gapFrames` 记录包间超过 1 毫秒的空洞所缺的样本帧数。`paddedFrames` 总数还包含开头对齐和细微时钟校正。实际收到的静音样本不算空洞。

需要后期编辑指针时，仅对 `separateCursorTargets` 列出的目标同时请求 `cursor_events` 和 `hide_cursor`。列表缺失时，只有旧版 `studioCursorEvents` 声明的窗口模式可用。空列表表示所有目标均不可用。采样器核验权限、隐私设置、目标位置和尺寸以及可见窗口归属。先剔除窗口、显示器或选区之外的点，再按采集像素归一化。轨迹经过排除窗口时会断开，即使只在两次采样之间穿过也会断开。`cursor.jsonl` 记录已核验的移动、主键按下和抬起以及离开事件。写入样本前，录制器会用同一份最新的可见窗口列表核对采样开始和结束时的坐标。两次核验通过后，归一化坐标按七位小数写入。每秒连续移动 120 次的轨迹录制一小时仍在读取端的 32 MiB 限额内。额外的断点也占用空间。短暂点击可能漏采。

驱动声明 `studioShortcutHints` 后，仍须为窗口单独开启 `shortcut_hints` 并取得输入监控权限。采样时会核验安全输入状态、前台应用、确切的焦点窗口和辅助功能控件角色。无法判断或进入文本输入状态时终止提示。恢复焦点后，采样器必须先观察到 Command 已松开，再在允许的修饰键组合下确认两个候选键均未按下，之后才接受新的按键动作。持续按住按键或仅切换修饰键不会触发新提示。很短的组合键可能漏采。只有保存（`⌘S`）、撤销（`⌘Z`）、重做（`⇧⌘Z`）三种动作及其时间能写入 `studio.json`。采样器不保存键码、键入的文字或剪贴板内容。屏幕画面中仍可能出现这些内容。

macOS 的 `targets.focusedWindow` 核对指定进程和窗口编号与当前前台窗口是否一致。Host 必须已在同一工作区观察用户窗口，且已同步隐私规则。选择和执行时都须通过原生核验。焦点转移、接管、安全输入或撤销权限都会使选择失效。敏感标题只在本机核验。插件拿不到标题、图像、文字或输入句柄。

在 macOS 上从仓库根目录运行 `pnpm computer:test --runner cargo -p ramulus-computer-macos -- video_sckit::studio --show-output`，可重放 F5 输入用例。测试向实际过滤与事件写入逻辑提供屏幕几何、指针、焦点、权限和按键状态。系统授权变化、物理显示器与设备采集需另行验证。

视频工作室根据 ScreenCaptureKit 的源时间戳，按所选输出帧率取帧。录制 30 帧视频时，每秒最多采集 60 次更新，避免两个 30 Hz 时钟互相干扰，同时减少高刷新率屏幕的额外开销。录制 120 帧/秒的单个窗口时，每秒最多采集 144 次更新，减少启动期间的重复采样并为时间抖动留出余量。120 帧/秒的显示器录制和所有 60 帧/秒的录制沿用屏幕更新节奏。录制 60 或 120 帧视频时，工作室并行准备写入器、核验目标和配置采集流，在采集前指定像素格式与尺寸，并以通过隐私保护检查的首帧为时间原点。画面静止或采集中断时保留实际时长，恢复后不会集中补写重复帧。

工作室采样的可选 `shape` 字段为 `arrow`、`hand` 或 `text`。仅对已核验目标范围内的采样识别指针形态。形态改变时即使坐标不变也可写入移动事件。无法识别或自定义指针归为箭头，不在事件文件里保存指针图像。

驱动声明 `studioDisplayGeometry` 后，Host 为区域录制和显示器独立指针采集传入 `expected_display`，包含所选显示器的边界和像素缩放比例。驱动在开录前核对这些值与实际裁剪范围，采样期间监测变化。工作室开录回执可包含本段的 `studio_generation`。取消、断连清理与停止请求按该值匹配，避免停掉后续录制段。录制期间 Host 定期在原会话查询 `get_recording_state`。失联会话仍按空闲超时规则回收。

工作室在报告就绪前将首帧时间原子写入 `studio.clock.json`。关闭指针和快捷键采集的录制也会报告中断。恢复时使用已核实的首帧时间校准相机。缺少时间记录时无法确认同步，保留部分相机轨道前需复核。

macOS 定向录制会在采集期间分段写入 MP4。画面静止时，视频工作室的监控循环会重新核对保护策略，定期提交最近一张已受保护的画面，让写入器能够完成分段。原始帧计数保持不变。工作室将 H.264 关键帧间隔限制在两秒以内。开始停录后，录制器忽略队列中迟到的音视频回调。各音轨独立收尾，失败时记录中断的轨道。

视频工作室还会在首个音频包写入后更新 WAV 文件头，随后约每秒更新一次。录制中断后，已写入的部分可能仍可播放。末尾的样本或尚未完成首个分段的短录制可能丢失。部分文件可播放并不代表停录成功。

工作室录制中断时，写入器先在内存中保留首个原因，再尝试写入标记。此时读取 `get_recording_state` 可以得到 `recording: true`、`video_active: false`、原始录制代次 `studio_generation` 和中断类别 `studio_interruption`（画面、目标、输入、麦克风或音频）。录制方仍需停止对应代次，才能封装可读部分。

无法继续隔离输入时，采样会中断，目录中可能留下 `studio.interrupted`。只有成功收尾才会生成 `studio.json`。仅凭残留事件文件无法恢复独立指针。屏幕恢复和人像上传由 [Host 分别处理](../../apps/host/README.zh-CN.md#视频工作室)。实机核验时，使用仅含合成数据的临时目标，在不同显示缩放、窗口排除及权限变化条件下对照原始事件、恢复的录制段和成片。仅凭能力声明无法确定采集精度或可恢复时长。

采集限速暂缓一帧时，媒体循环按该帧的截止时间唤醒，使画面静止前的最后一次变化及时呈现。较新的实时帧可以取代暂缓帧。

交互式桌面查看器发出的无修饰键单击采用更短的指针稳定与按键间隔，并在移动指针前检查受保护提示框边界。带修饰键点击、多击以及需还原光标的操作沿用既定节奏。

实时窗口点击、滚动与拖拽基于当前 WindowServer 窗口坐标框进行换算。在 macOS 标准后台通道上操作非 Chromium 窗口时，无修饰键查看器左键单击采用更短的激活与指针准备间隔，但仍完整执行目标门禁校验与焦点恢复。

无修饰键查看器左键拖拽在同一 macOS 后台通道上采用更短激活间隔与回放节奏：短路径减少中间回放点并在精确落点保留稳定间隔，同时校验目标、在原生拖拽层持续监测窗口 ID 直至释放并恢复焦点。

当 WindowServer 与 Accessibility 确认精确目标窗口已处于最前且为焦点窗口时，上述点击与拖拽路径直接复用焦点。延迟观测模式下的后台像素滚动保留格间间隔，并在最后一格后立即返回且不额外停顿，焦点保护机制依然生效。

macOS 流在 `stream.stats.pipeline` 中上报采集、编码器提交、编码完成与编码往返耗时。窗口几何回退与静态 PNG 压缩分别在采集回调和视频分发循环之外异步运行；若静态刷新尚未就绪而画面重新开始运动，则丢弃该次静态刷新。

当 macOS 编码器输出队列写满时，回调会跳过不可用帧的封装并在下一个关键帧恢复下发；帧率变化仅更新受影响的 VideoToolbox 参数。

每个媒体订阅者都拥有有界队列；一旦某订阅者的队列丢弃了视频帧，它会在恢复容量后的下一个关键帧重新同步，其他订阅者则继续正常接收同一路流。

PCM 音频拥有独立的队列与帧序号。音频延迟或丢包时，视频解码的预测链仍可继续。局部刷新使用 8 字节小端序头部记录裁剪原点与完整画面尺寸，其后为裁剪后的 PNG。

Linux 视频源通过 `libloading` 运行时动态探测系统 `libva.so.2`、`libnvidia-encode.so.1` 与 `libopenh264.so.7`（仅在编码器自检通过后才广告 `"h264"`），在 X11 上采用 `XDamage` 脏区 ROI 局部裁剪，并将 PipeWire 音频编码为 48 kHz Opus，硬件不可用时平滑回退无损帧。Windows 侧 `ramulus-computer-windows` 提供 D3D11 单纹理双路 GPU 缩放、原像素 BGRA ROI 裁剪、WASAPI Loopback → Opus 与 `StreamPipelineStats`。

### 实时共在安全、隐私涂黑与 AI 视觉管线

面向显式开启的实时共在模式（`mode: "live"`），原生守护进程直接在 Rust 层强制执行安全、隐私与帧锚定不变量：

- **合成事件标记与全局急停（`global_safety.rs`、`lease_fastpath.rs`）：** Ramulus 注入的合成事件均携带 `RAMULUS_INJECT_TAG`（`0x5241_4D55_4C55_5301`），便于系统事件监听器区分真实人工操作。`DoubleEscDetector`（400 ms 窗口）与 `PhysicalPreemptMonitor`（默认 `16` px 指针位移、鼠标按键或键盘按键）直接在 Rust 侧即时吊销被追踪的 Agent 租约（`revoke_all_agent_leases` / `preempt_lease`）并仅释放被吊销租约按下的键位，无需等待 Host IPC 往返。
- **物理像素涂黑遮罩（`blackout.rs`）：** Host 通过 `privacy.blackout.sync` 下发 `BlackoutMode`（默认 `exclude_and_mask`，可选 `mask_only` 或 `off`）、敏感应用黑名单与归一化 `customRects`。`BlackoutMasker` 在视频编码、截图、`AiVisionHub` 取帧与 MP4 录制之前物理覆写 BGRA/RGBA 与 NV12 缓冲区（含全部相交的 2×2 UV 色度块统一置为中性色度 `(128, 128)`）。
- **防捕获实时引导叠层（`ramulus-computer-overlay/src/annotations.rs`）：** `AnnotationRegistry` 为每个会话管理最多 64 条带 TTL 的标注（`circle`、`rect`、`arrow`、`label`、`highlight`、`confirm_ring`），绘制在防捕获物理叠层上，确保引导信息对人类可见且绝不混入采集画面。 引导标注使用所选窗口或显示器内的归一化坐标。驱动核对窗口所属进程，获取目标边界，再按各相交显示器的实际缩放比例换算为绘制区域的坐标。窗口取帧必须同时指定窗口编号和进程编号，缺少任一编号时取帧失败。
- **AI 视觉取帧、过时帧围栏与 H.264 SEI（`ai_vision.rs`、`sei.rs`、`ax_prune.rs`）：** `AiVisionSubscriber` 按脏区、`max_fps`、`max_edge` 与 `heartbeat_ms` 缓存最近 2 帧已完成涂黑的画面并附带单调 `FrameAnchor`；`DisplayFrameFence` 对过时锚点返回结构化 `StaleFrameNack`；`ramulus-media-rtc/src/sei.rs` 将 25 字节 `SeiFrameAnchor` 写入 H.264 `user_data_unregistered` SEI NAL 单元（UUIDv5 `4abd1049-99e9-5d8c-a341-6546d2927bcb`）；`ax_prune.rs` 负责输出裁剪后的紧凑 AX 树与 `AxTreeDiff`。

声明 `scopedVisionFrames` 的守护进程可以复用完整且受保护的 PNG 或 JPEG 刷新帧。在 macOS 上，守护进程还可在视频压缩前复制当前窗口帧。复用前检查窗口归属、几何信息、隐私策略版本和 180 毫秒时限。无法复用时按需采集选定目标。明确要求操作后复查时会获取新画面。局部区域和视频压缩差分帧不能作为模型图片。

对于带会话标识且已核实窗口归属的 `ai.vision.frame` 新采样，守护进程可在一秒内暂存一张经过保护的 JPEG，经过 Base64 编码后上限为 1 MiB。每次重新采集、遮罩并缩放后，核对像素缓冲区的完整 SHA-256 摘要、尺寸、会话、目标、进程、显示器、几何版本、隐私策略版本、尺寸上限及质量。全部匹配时只省去编码步骤。每张样本仍有自己的时间戳和序号。更新隐私策略会清空暂存。驱动在原始采集指标中用 `reusedJpeg` 标记命中。

开发构建中，图像辅助函数在 `ramulus-computer-core` 内实例化 JPEG 写入器。开发配置会同时优化这个包和图像库。比较 `encodeUs` 时，将像素变化后的编码与命中缓存分开统计。图像质量设置和发布构建配置均保持原样。

macOS 定向录制驱动声明 `protectedRecording` 能力。每一帧在保留或编码前执行采集保护，隐私策略变更后丢弃等待写入的旧帧。

## 构建与验证分层

先运行 `pnpm verify:local` 并查看 PR CI。需要专项验证时使用 `pnpm verify:remote run --scope rust`。下列本机步骤仅用于复现或验证原生行为。

```sh
# 1. 定向单元测试（始终传入 -p <crate>；迭代时附加测试过滤器）
cargo test --manifest-path native/computer/Cargo.toml -p <crate> [test_filter]

# 2. 守护进程二进制快速编译检查
cargo check --manifest-path native/computer/Cargo.toml -p ramulus-computer

# 3. Debug 守护进程构建（仅在改动 daemon / IPC / runtime / OS 后端代码时执行）
pnpm computer:build
# 运行隔离 Host/Desktop 测试时显式固定 debug 产出品
#（默认查找顺序优先 target/release 而非 target/debug）：
export RAMULUS_COMPUTER_BIN="$PWD/native/computer/target/debug/ramulus-computer"

# 4. 许可证合规审计（仅在 Cargo.toml、Cargo.lock 或 deny.toml 改动时执行）
pnpm computer:check-licenses
```

- **仅改动 TS 侧 Computer 代码**（未触及 `native/computer/`）：跳过全部 Cargo 命令与许可证检查，复用现有二进制（通过 `RAMULUS_COMPUTER_BIN` 或打包暂存时传 `--skip-cargo`）。
- **纯逻辑 Rust 改动**（`contract`、`motion`、`overlay`、`core` 中的纯逻辑、`uia` 策略）：运行定向 `cargo test -p <crate>` + `cargo check -p ramulus-computer`（T0），跳过 `--workspace`、`--release` 与实时 T3 会话。
- **硬件 / 显示服务器 `#[ignore]` 测试**：仅在目标操作系统上修改了对应捕获、叠层或输入路径时选择性运行（`-- --ignored <test_name>`）。非宿主 OS crate 仅编译桩代码，不能作为原生系统行为证据。
- **全工作区与 Release 构建**（`cargo test --workspace`、`cargo build --release`、桌面端发布打包）：仅用于跨 crate 重构、Rust 工具链/工作区依赖升级或发布打包。详见[验证指南](../../docs/zh-CN/engineering/verification.md)。

## 许可证与致谢

驱动采用 [MIT 许可证](LICENSE.md)，源自 [Cua](https://github.com/trycua/cua/tree/d9566517240c77bbeda2415ca0b1c1b7c0e41bfe/libs/cua-driver/rust) 的 Rust 驱动。分发时保留原有版权声明、许可文本和[第三方声明](../../THIRD_PARTY_NOTICES.md)。Hyprland 辅助工具中的上游打包示例针对 Cua 原仓库，不参与 Ramulus 桌面版构建。
