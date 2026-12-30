# 证据与设计取舍

[提案](proposal.md) · [验收方法](acceptance.md) · [设计](design.md)

## 证据等级

数据采集于 2026 年 12 月 29 日。代码、实测和推断分开记录。受控数据来自同一主线版本 `10408c4e3b975aebc068104ebf139030d36ee1db`，macOS ARM64、Node 24.22.2、pnpm 10.28.1。代理按序发送，模拟串行化与传播时间，未模拟公网丢包和底层拥塞控制。部分独立实验时段有重叠。统计量取五轮各自最近秩分位数的中位数，例外单列。外部项目仅比较公开设计，未在同一链路对跑。

### E1　一个出口，多套独立窗口

真实 Node Relay、单个传输层 Host、四个独立设备 Noise 会话，测试处理器返回合成文件和两字节响应。Host 与 Relay 之间每向 8 Mbps，单程传播 40 ms。三份 2 MiB 文件，源块 64 KiB，明确非计量，预热后每 100 ms 发一个小 GET，共 60 个。每轮轮换顺序，验证内容和 Host 连接数。排队峰值包含当前块串行化，剔除固定传播时间。

| 文件归属 | 小 GET P50 | 小 GET P95 | 出口排队峰值 | 文件全部完成 |
| --- | ---: | ---: | ---: | ---: |
| 小请求设备自身 | 182 ms | 514 ms | 693 ms | 6.397 s |
| 另一台设备 | 183 ms | 512 ms | 694 ms | 6.397 s |
| 其他三台各一路 | 1,062 ms | 1,507 ms | 1,567 ms | 6.395 s |

下载前小请求中位数约 87–88 ms。第三组五轮 P95 范围 1,505–1,511 ms。每个 [RelayMux 的 512 KiB 初始窗口](../../packages/relay-transport/src/mux.ts#L8-L20)可以各自推进。三个窗口合计 1.5 MiB，在 8 Mbps 下串行化约 1.57 秒。该推算符合代理观察到的量级，实际内核队列构成尚未测量。

### E2　已知容量的生产端对照

保持 E1 的三台下载布局，只在合成文件生产端合并预约 64 KiB 源块，交互请求原样发送。每行是独立的五对交替实验。30 Mbps 组每轮仅取前 1.5 秒的 15 次读取，单轮 P95 恰好等于最大值。

| 链路与实验总速率 | 小请求 P95 对照 → 处理 | 排队峰值对照 → 处理 | 文件完成对照 → 处理 |
| --- | ---: | ---: | ---: |
| 8 / 7.6 Mbps | 1,504 → 150 ms | 1,566 → 66 ms | 6.398 → 6.711 s |
| 30 / 7.6 Mbps | 664 → 101 ms | 580 → 18 ms | 1.771 → 6.662 s |
| 30 / 28.5 Mbps | 520 → 104 ms | 459 → 19 ms | 1.771 → 1.856 s |

第一组尾延迟下降约 90%，总耗时增加约 4.9%。这些数字只表示改善空间。目标实现需从信用返回、等待年龄和排空信号推断共享瓶颈，测试不得给它输入代理速率。固定限速与已知容量两组作为负对照和参照保留。

### E3　上下载同时发生时的突降

[双向基准](../../scripts/bench-peer-relay.ts)通过[上传夹具](../../scripts/peer-upload-fixture.ts)运行隔离 Host、SDK、真实 PTY 与 WebSocket。这次限速在设备与 Relay 之间。上传、下载各三份 4 MiB，每 250 ms 发编号回显与授权读取，验证文件、命令回执和事件。

| 每向带宽与传播 RTT | 回显 P50 / P95 | 授权读取 P95 | 代理峰值 | 总耗时 | 五轮回显数 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 8 Mbps，80 ms | 158 / 217 ms | 216 ms | 468 ms | 13.109 s | 262 |
| 30 Mbps，120 ms | 167 / 189 ms | 184 ms | 124 ms | 3.723 s | 71 |
| 30 → 4 → 30 Mbps，120 ms | 186 / 763 ms | 752 ms | 851 ms | 7.312 s | 143 |

第 1 秒降速，第 4 秒恢复，五次最慢回显均发于第 1.004–1.251 秒。三组按全部样本合并计算的回显 P95 分别为 239、190、763 ms。骤降组有一轮调度偏差最高 40 ms。必须保留降速后首秒数据。E1 的共享调度无法单独解释或解决此处的设备端双向排队。

### E4　可靠性复现

| 条件 | 观察与对照 | 证据界限 |
| --- | --- | --- |
| 连接只收每 15 秒一次的 13 字节 SSE 注释，默认超时 | 收到 14 条后在 209.991 秒重置。静默连接及每 60 秒额外探测的同流连接在 227 秒观察结束时仍在 | 普通 [Host 空闲心跳](../../apps/host/src/server.ts#L508)为 110 秒。信用和其他上行可避免此条件 |
| 实际关停主 Relay，保留另一注册 | 5/5 经备用区读到授权，533–558 ms，中位 544 ms，含固定等待 140 ms。连接 getter 为真，状态为错误，另一次观察到 35.9 秒仍矛盾 | 只测到读取成功，未测硬断后的首条应用事件和界面 |
| 把已连接设备的 `bufferedAmount` 固定在 524,289 字节 | 三轮各 10 个小响应均继续调用 `send`。另一台设备读取成功 | 只复现软水位决策，没有测得真实内核积压或突破硬上限 |

### E5　保留的能力和未知项

- [区域择优](../../scripts/bench-relay-regions.ts)五轮各切一次，授权读取中位数 116 → 9 ms，触发读取到观察到新 SSE 请求中位 2,215 ms。两笔预期写入及事件与暂停的 1 MiB 文件完整。主动择优、断线恢复和用户看到新事件是三个计时项。
- 双 Host 模拟 NAT 单次观测中，Peer Relay 建立 1,931 ms，UDP 中断后备用 WebSocket 读取 202 ms，映射恢复到 Direct 事件请求 1,105 ms。命令执行一次，撤权后读取返回 401。不能换算为公网分位数。
- 公共健康入口六次 HTTP/2 响应均为 200，入口为 LAX，五次热连接首字节中位 191 ms。该接口不经过配对 Host，无法定位 Durable Object 或推算业务 RTT。
- Linux ARM64 核对同版本归档后，现有自托管服务 30 项、传输集成 10 项测试通过。Mac 对应定向测试当时等待共享槽超时。这些结果均早于改造。尚无生产 Worker 源码、版本绑定、账单、真实蜂窝跨网与新版客户端验收证据。

## 外部方案怎样进入设计

以下为 2026 年 12 月 29 日核对的一手资料。每项采用可验证的机制，并标出适用边界。

| 参照 | 采用的机制 | Ramulus 的取舍与验证 |
| --- | --- | --- |
| Tailscale [连接升级](https://tailscale.com/docs/reference/connection-types)与[区域表](https://tailscale.com/docs/reference/derp-servers) | 先有可用路径，持续寻找直连和 Peer Relay，缓存端点并分层故障转移 | 保持已验证通道可用，储存带期限的候选。缓存不提供访问权。验 A09–A12 |
| Tailscale [DERP 写循环](https://github.com/tailscale/tailscale/blob/main/derp/derpserver/derpserver.go#L2598-L2650) | 控制优先、限制每轮工作、继续处理未完成队列 | 借用调度原则，可靠密文不能套用数据报丢弃逻辑。验 A03、A05 |
| [RFC 8290](https://www.rfc-editor.org/rfc/rfc8290.html#section-3) 与 [RFC 9218](https://www.rfc-editor.org/rfc/rfc9218.html#section-10) | 字节亏额轮转、稀疏请求优先、避免长流饥饿 | 端点已知流身份，按真实会话和字节分配。只在加密前延后生产，保留可靠 FIFO。验 A05–A06 |
| [RFC 9000 第 4 节](https://www.rfc-editor.org/rfc/rfc9000.html#section-4) | 同时限制单流和整个连接的资源 | 保留对端给出的硬信用，新增本地调度预算，不能把本地速率估计当成接收信用。验 A05、A08 |
| [Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/tunnel-availability/) | 四条出站连接分布在至少两个数据中心 | 首轮用两个独立注册域。现有[同键注册替换](../../apps/relay/src/service.ts#L522)使重复拨同一实例互相顶掉。验 A10 |
| [Cloudflare DO 休眠接口](https://developers.cloudflare.com/durable-objects/api/state/)、[计费](https://developers.cloudflare.com/durable-objects/platform/pricing/)和[版本切换](https://developers.cloudflare.com/durable-objects/deployments/durable-objects-code-updates/) | 自动回复时间戳、活跃时长与消息分账、混合版本 | 保留静态探测，要求独立命名空间核对生命周期及费用。验 A02、A14 |
| iroh [按流选路](https://www.iroh.computer/blog/iroh-1-5-0)与[多路径](https://www.iroh.computer/blog/noq-announcement) | 各路径维护独立状态，业务流可指定路径 | 优先选择新请求的路径，已有流固定到原路径，控制与授权始终重新验证。验 A09、A15 |
| [NetBird 自托管 Relay](https://docs.netbird.io/selfhosted/maintenance/scaling/set-up-external-relays) | 在支持的部署竞速 QUIC 与 WebSocket，兼容受限出口 | 只竞速连接与身份验证，WSS 可独立工作，反向代理和禁 UDP 必测。验 A15 |
| [RFC 9110 第 9.2.2 节](https://www.rfc-editor.org/rfc/rfc9110.html#section-9.2.2) 与 [RFC 9001 第 9.2 节](https://www.rfc-editor.org/rfc/rfc9001.html#section-9.2) | 限制自动重试和早期数据的使用 | 保持应用回执恢复，原生试点禁用业务 0-RTT。验 A11、A15 |
