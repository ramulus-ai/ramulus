# Ramulus 浏览器架构

[English](../../en/architecture/browser.md) · [文档](../index.md) · [电脑控制体系](computer-control.md)

Ramulus 浏览器为人类用户与 Agent 提供受 Host 授权、全程可观测且具备安全围栏的 Web 应用查看与自动化能力，贯通 Desktop、Web/H5、Mobile 与 CLI。

## 架构与权威边界

```text
Workbench 浏览器窗格 / CLI（`ramulus browser ...`）
  → Client SDK（`packages/client/src/browser-client.ts`）
  → Host BrowserCoordinator（`apps/host/src/browser/coordinator.ts`）
       ├── Desktop 实时桥接（`apps/desktop/src/main/browser.ts` · 隔离 `<webview>` 分区）
       └── Headless CDP 驱动（`apps/host/src/browser/driver.ts`）
```

- **唯一 Host 权威**：`BrowserCoordinator`（`apps/host/src/browser/coordinator.ts`，HTTP/WS 路由位于 `apps/host/src/browser/http.ts`）统一管理持久化 `BrowserSession` 生命周期（`br-<id>` / `ramulus://browser/<sessionId>`）、单写者输入租约、人类即时抢占、来源安全围栏与遥测缓冲。
- **两种执行后端（`BrowserBackendKind`）**：
  1. `desktop_bridge`：通过 Electron 主进程浏览器控制器（`apps/desktop/src/main/browser.ts`）实时附着到按配置文件隔离的 `<webview>` 分区。
  2. `headless_cdp`：在无桌面端或偏好后台自动化时，启动或附着到由 Host 托管的无头 Chromium CDP 会话。

## 通行密钥登录

当网站没有弹出验证框时，可在「浏览器菜单 → 通行密钥登录」中选择其他方式。macOS 的[签名与站点授权](../../../apps/desktop/README.zh-CN.md#通行密钥登录)决定了内嵌浏览器可使用哪些平台认证器。

**在系统浏览器中打开**会使用本机浏览器独立登录。原标签页保持打开，登录状态不会同步。

页面跳转会保留正在进行的人工接管。确认任务所用的浏览器已登录后，再选择「交还 Agent」。

## 远程浏览器画面

[客户端 SDK](../../../packages/client/src/browser-client.ts) 为当前可见的浏览器会话选择画面传输方式。Host 分别校验查看权限和控制权限。打开串流不会授予输入租约。

| 路径 | 画面传输 | 输入 |
| --- | --- | --- |
| 直连，含同源 Web/H5 | 客户端用会话票据建立二进制 WebSocket（`encodeBrowserFrame` 8 字节视口头 + 原始 JPEG，彻底移除 Base64 JSON）。Electron 桌面 `<webview>` 通过 `/session/stream` 上的 `webContents.beginFrameSubscription(onlyDirty=true)` 以最高 60 FPS 推送脏区帧，`ramulus-media-browser` 负责 `headless_cdp` 单次解码。HTTPS 页面连接非回环 HTTP Host 时跳过明文 WS。 | 回退期间及触控探测等待套接字回显时，输入通过 HTTP 发送。 |
| 配对设备 HTTP 直连或支持推流的非计量 Relay | 有会话读取权限的配对设备请求 `GET /api/browser/sessions/:id/stream-http`。页面变化时，Host 推送二进制 JPEG 帧。 | 输入单独走经过认证的 HTTP 请求，无需等待画面更新。 |
| 计量 Relay 或预算未知 | 客户端每次只请求一张质量为 52 的 JPEG 截图（透传真实像素尺寸与 CSS 视口尺寸），常规间隔为 2.5 秒。首次认证响应若确认当前线路不计量，客户端会尝试切换到推流。 | 连续输入时，从首个操作完成起计时，250 毫秒后请求刷新。如果已有截图请求在途，等它结束后再刷新。 |

画面持续变化时，远程直连查看器优先使用只接收视频的 WebRTC 轨道。[Host 发送端](../../../apps/host/src/browser/video.ts) 将两种驱动现有的 JPEG 采集结果通过管道交给可选的 FFmpeg `libvpx` 编码器。输出上限为 1600 × 1000、初始节奏上限为每秒 60 帧。编码管道拥塞时仅保留最新一张待处理画面，每个 Host 进程最多同时服务四个视频连接。缺少编码器或名额已满时继续发送 JPEG。

信令复用已通过会话票据认证的套接字。Host 将 ICE 绑定到该套接字的本地私网地址，按查看器地址筛选候选对。每轮动态画面仅接受一次只接收 VP8 视频的协商请求，不接受客户端候选地址、音频或数据通道，也不使用外部 STUN 服务器或 TURN。应用数据通道和 Relay 保留各自的路径。回环连接保留二进制套接字。切换工作区归属、撤销设备授权或关闭套接字时，Host 会停止传输并释放编码器。

查看器绘出视频首帧前继续发送 JPEG。浏览器支持时，查看器将解码后的视频帧直接送入有容量上限的画布队列。其他浏览器使用视频帧回调。协商和首帧共限时四秒。开始播放后，查看器连续 600 毫秒没有绘制新帧就会回退。若套接字持续收到间隔不超过 100 毫秒的新滚动回执，且 180 毫秒内没有绘制新帧，可见的查看器会提前回退，仅关闭视频连接。Host 连续两秒没有收到播放反馈时也会独立停止视频。视频首帧绘出前升级失败时，本次套接字连接一直使用 JPEG。已开始播放的视频中断时，立即回退到 JPEG。一秒后如果仍有动态画面，可以再次协商视频。反复中断时，后续尝试间隔至少 30 秒，空闲时不探测。画面静止 350 毫秒后，Host 关闭视频连接，发送保留的最后一张图片并请求高清刷新。有新帧或新输入时，丢弃尚未完成的刷新。

直连套接字也可接收支持 H.264 的驱动发来的视频。解码出错、积压过多或两秒内没有首次输出时，本次连接会停用 H.264，先用截图显示内容，直到套接字收到新的 JPEG。

当 Relay 预算或采集驱动不支持推流时，[Host](../../../apps/host/src/browser/http.ts) 返回 `204`。如果串流结束、首帧超过 10 秒仍未到达，或推流过程中连续 35 秒没有数据，SDK 会回退到截图。在非计量 Relay 上，回退后每 750 毫秒轮询一次，输入后 50 毫秒触发刷新。授权失败时停止传输。设备被撤权或会话所属工作区变化时，Host 会关闭串流。 配对设备直连时，首张截图中的 `streamHttp` 标志表明 Host 支持从截图升级到推流。推流意外中断后，客户端在收到成功截图时按退避间隔重试，首张完整推流画面到达后停止轮询。

[CDP 驱动](../../../apps/host/src/browser/driver.ts) 为同一页面共享一次采集。每个 [Relay 订阅](../../../apps/host/src/browser/live-frames.ts) 在等待传输额度时仅保留最新画面。只有所有接收端都报告积压时，驱动才延迟向 Chrome 确认帧。静止页面通过空包保活。[二进制帧头](../../../packages/core/src/browser-stream.ts) 按 CSS 像素记录页面视口，SDK 从编码图像中单独读取实际图片尺寸。

[BrowserRemoteCanvas](../../../packages/workbench-ui/src/workbench/browser/BrowserRemoteCanvas.tsx) 每次解码一帧，等待解码的画面只保留最新一帧。输入坐标按缩放和平移后实际显示的画面换算，排除四周留白。隐藏标签页或文档时关闭连接并丢弃待绘制的帧，再次可见时重新订阅。浏览器串流只采集页面。另行打开 [Computer 会话](computer-control.md) 时，窗口或显示器的采集与权限由 Computer 单独管理。

当 `ready` 声明支持 `controlReceipts` 时，查看器可在 HTTP 租约申请或单次输入的 JSON 请求体中附带 `receipt: { streamId, id }`。连接标识来自 `wheelStream`，请求序号在该连接内唯一。执行成功后，Host 可通过同一条已授权的套接字发送 `{ type: "control_ack", id, result }`。结果为已授予的租约或输入成功标记 `{ ok: true }`。任一路径先返回匹配的有效结果即可完成本次操作，不创建重放记录。任一方为旧版时沿用普通 HTTP。累计滚动使用独立的确认序号。

人工操作的查看器可在套接字和 HTTP 输入接口上使用 `ready` 中可选的 `wheelStream`。每个 `wheel_position` 都包含递增序号、本次手势的起始序号和累计滚动量。Host 在调用驱动前记录尚未处理的差量，两种传输方式都会在分发成功后通过原套接字发送 `wheel_ack`。最新位置的重复请求会复用原操作的分发结果。套接字确认序号与某笔 HTTP 提交完全匹配时，该笔操作即可完成。序号已被预留时，Host 忽略套接字上迟到的副本，仅由原始操作报告结果。这一确认说明下行可用，恢复套接字输入仍需匹配的探测回显。确认序号停止推进时，查看器通过 HTTP 提交最新位置。新的触摸会保留上一笔未确认的滚动位置，等它在原目标上处理完毕。迟到的套接字数据包和重复更新都不会重复滚动。新连接不沿用此前的位置。未协商时，双方继续使用相对滚动操作 `wheel`。

使用高延迟 HTTP 备用链路时，声明支持 `wheelSamples` 的 Host 可在同一个请求中接收之前的两个真实位置。采样只覆盖同一次手势。Host 按间隔分发，计划等待时间合计最多 34 毫秒，收到更新序号后会跳过尚未发送的采样。重复提交最新请求时复用整组的执行结果。使用套接字或连接到旧版 Host 时，客户端省略额外采样。

## 观测、批处理与遥测

- **增量 `@eN` DOM/AX 快照**：`browser snapshot <session>` 通过有界快照采集脚本（`apps/host/src/browser/snapshot-script.ts`）生成紧凑的交互节点引用（`@e1`、`@e2` 等）、单调递增 `revision` 与页面文本摘要；后续传入 `--since <rev>` 仅返回最小结构差异，大幅节省上下文 Token。
- **有界多步批处理**：`browser batch` 单次往返可执行最多 64 步类型化操作（`act`、`navigate`、`wait`、`sleep`），适合多字段表单填写与多步端到端 QA。
- **诊断与开发服务器发现**：`DevServerDiscovery`（`apps/host/src/browser/dev-servers.ts`）自动发现工作区活跃的本地开发服务器；会话内置控制台日志（`error`/`warn`/`info`/`log`/`debug`）、网络请求与失败记录、HAR 轨迹导出；截图直接落盘为临时文件并返回路径而非 Base64。

## 安全围栏与人类接管

- **敏感字段硬围栏**：Host 禁止 Agent 向密码框或支付字段写入凭据（返回退出码 `3`，自动触发人类接管并返回 `error.nextAction`）。
- **全端实时交互接管**：遇到登录、2FA 或验证码时，Agent 调用 `ramulus browser handoff` 暂停写入；人类可在桌面端（`BrowserSurface.tsx`）或 Web/H5 与移动端实时交互画布（`BrowserRemoteCanvas.tsx`）中直接完成操作，随后交还 Agent 继续执行。
- **会话归属与配置文件隔离**：Agent 可在任务结束后关闭临时 `--lifecycle task` 会话，但不得关闭用户自建标签页或命名配置文件。桌面端同时支持多配置文件隔离、Chrome 解压扩展加载，以及本地浏览器 Cookie/书签导入（`apps/desktop/src/main/browser-import.ts`）。

## Workbench UI 与 CLI 入口

- **Workbench UI**（`packages/workbench-ui/src/workbench/browser/`）：全色板自适应的 `BrowserToolbar`、`BrowserSurface`、`BrowserStartPage`、`BrowserCaptureDock`、`BrowserDevToolsPanel`、`BrowserCoPilotDrawer`、`BrowserDialogs` 与 `BrowserRemoteCanvas`。
- **CLI 与 Skill**：`ramulus browser` 命令族（`apps/cli/src/commands/browser.ts`）与内置 `ramulus-browser` Skill（`builtins/skills/ramulus-browser/SKILL.md`）经由 `@ramulus/client` 暴露完整能力。
