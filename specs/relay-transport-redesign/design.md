# 总体设计与可靠性

[提案](proposal.md) · [需求](spec.md) · [调度](scheduling.md) · [选路](routing.md) · [验收](acceptance.md)

## 一条请求怎样走

以四台设备共用一个 Host 为例。前三台下载附件，第四台打开终端。设备 SDK 先按权限和偏好选择已验证路径。Host 授权后把文件交给各自的流处理器。流有信用才向当前注册连接申请下一小段发送机会。第四台的终端回显可以在下一次调度发出。已经交给内核的字节无法抢占，所以限制提前写入量与选择优先级同等重要。

```mermaid
flowchart TB
  SDK["设备 SDK · 路由选择、游标、回执"] --> W["已验证 WSS · 默认可用路径"]
  SDK --> D["已授权 Direct 或 Peer Relay"]
  W --> R["Relay · 会话映射、字节上限、设备写队列"]
  R --> S["每个注册一条 Host WSS"]
  S --> M["每设备独立 Noise 与 RelayMux"]
  D --> H["Host · 授权、处理与持久化"]
  M --> H
  H --> F["响应生产者 · 分类与流信用"]
  F --> G["共享出口 · 按设备与字节准入"]
  G --> N["原会话的有序写入与 Noise 加密"]
  N --> S
  S --> R
  R --> W
  W --> SDK
```

图中下行调度只画 WSS。Direct 与 Peer Relay 各自拥有底层队列。区域 A 与 B 的注册、调度与统计相互独立。若它们共享住宅上行，多开路径可能加重排队。首版同一文件固定一条路径，热备不复制大流，另做共用上行的双区竞争试验。

## 责任和代码入口

| 所有者 | 基线代码 | 修改约束 |
| --- | --- | --- |
| 设备传输 | [保活](../../packages/relay-transport/src/relay.ts#L349-L418)、[收包与挂起](../../packages/relay-transport/src/relay.ts#L525-L595)、[写入与排空](../../packages/relay-transport/src/channel.ts#L526-L612) | 区分收到认证数据、确实发出上行、收到边缘 pong 和 Host 业务进展 |
| Node Relay | [回收](../../apps/relay/src/service.ts#L412-L432)、[下行写循环](../../apps/relay/src/service.ts#L579-L697)、[设备活动](../../apps/relay/src/service.ts#L925-L947) | 管好每个设备 FIFO 与内存，既不解密也不判断业务类别 |
| Host 传输 | [会话表与认证](../../packages/relay-transport/src/relay.ts#L1056-L1112)、[共享排空观测](../../packages/relay-transport/src/channel.ts#L419-L438) | 连接创建时构造预算，认证后把受限接口注入各 Mux，关闭即作废 |
| Host 应用 | [区域注册](../../apps/host/src/connections/relay-runtime.ts#L137-L176)、[状态与能力](../../apps/host/src/connections/relay-runtime.ts#L381-L521)、[状态读取与计量](../../apps/host/src/connections/remote-access.ts#L645-L732) | 每个请求绑定来源区域。权限、层级、配额、计费和公共入口在原有 Host 边界处理 |
| Core 与客户端 | [状态契约](../../packages/core/src/connectivity.ts#L83-L108)、[区域确认](../../packages/client/src/remote-host.ts#L3288)、[请求选路](../../packages/client/src/remote-host.ts#L3760-L3830) | 保留旧契约，SDK 负责恢复。Workbench 经 SDK 消费状态，不能另行拨号 |
| 原生与云 | [Rust 调度](../../native/computer/crates/ramulus-relay-core/src/scheduler.rs#L4-L30)、[逐字节互操作样例](../../packages/relay-transport/src/rust-golden-parity.test.ts#L1-L15) | Rust 按能力独立验收，官方 Worker 与 DO 由托管方提供测试绑定和回退版本 |

## P0.1　双向活性

**不变量。** 下行消息不能证明设备上行仍通，刚提交的上行也不能证明设备还能收到响应。边缘 pong 只表示接入段可用。应用就绪需要通过 Host 身份、实例与授权验证。

1. 每个设备连接保留 `lastAuthenticatedRx`、`lastPong`、`lastWireTx`。传输层在底层二进制和文本 `send` 成功提交后更新最后一项。入队、准备编码、收到下行和复用待决探测都不能更新时间。使用同一单调时钟计算间隔，保留休眠跨越检测。
2. 延续默认 28 秒静默探测，新增上行最迟期限。候选初值为每轮固定抽一次 60–75 秒，区间上界严格低于默认 180 秒回收时限并留出超时余量。下一次唤醒取 `min(max(lastAuthenticatedRx,lastPong) + idleInterval, lastWireTx + maxSilence)`。只有到期才重算，避免每帧建定时器。自定义超短回收期须在双方配置兼容间隔后单测，不能假设设备知道服务端超时。
3. 沿用现有文本 `ping` 与 `pong`。显式探测和定时探测共享一个请求，多个等待者采用最早绝对截止时间。已有探测期间等待其结果或超时，避免零延时轮询。没有匹配的 pong 不续租待决探测。禁用保活的配置保持禁用。
4. 挂起取消探测与定时器。恢复时先检查原有宽限期，验证同一 Host 与当前授权再交付数据。关闭清理等待者，旧连接迟到的回调不能唤醒新连接。Node 保留仅由各方真实上行刷新其 `lastSeen` 的规则，不延长默认回收期。
5. 先覆盖新设备配旧 Relay。老设备仍可能触发误断，对其保留既有重连和事件续接，并记录版本覆盖缺口。官方 DO 需核对休眠自动应答时间戳和回收依据，不能依赖唤醒业务处理器。

## P0.2　单一设备写循环

```mermaid
stateDiagram-v2
  [*] --> Ready
  Ready --> Writing: 有数据且低于高水位
  Ready --> Paused: 已到高水位
  Writing --> Ready: 队列为空或本轮预算耗尽
  Writing --> Paused: 达到高水位
  Paused --> Ready: 降至低水位并主动唤醒
  Ready --> Closed: 关闭或超限
  Writing --> Closed: 写错或关闭
  Paused --> Closed: 超限或停滞
  Closed --> [*]
```

- 每个设备只有一个写循环、一个排空监视器和一个待运行标记。入队前校验 `bufferedAmount + queuedBytes + incomingBytes ≤ hardBufferCap`。使用[现有配置边界](../../apps/relay/src/service.ts#L230-L240)，默认高水位 512 KiB、低水位 256 KiB、硬限 1 MiB。每次写二进制业务帧前检查，包括首帧。未暂停且位于高水位以下时，可写一个合法完整帧越过软线，绝不越过硬限。相等的自定义高低水位以高水位暂停优先。
- 暂停时后续帧只入队。监视器每次重读缓冲值，下降只更新进展时间，降到低水位且低于高水位才解除暂停并唤醒，即使没有下一帧。写预算耗尽主动安排下一轮，需让出事件循环给定时器和其他设备，避免无限微任务链。
- 原有 30 秒无进展超时继续生效。另跟踪最老待发帧的年龄，候选上限为两倍无进展时限，先观测长尾再启用，防范极慢滴流。队列用头索引或双端队列，出队即释放引用。监控字节、帧数及全局内存，容量不足先拒绝新增会话，禁止无界累积小帧对象。
- 失败只关闭该设备并通知 Host，幂等撤销监视器、等待者和待发队列。边缘文本控制保留现有独立有界处理。可靠业务帧不得静默丢弃或调整密文顺序。设备上行到 Host 的既有背压方向独立测试。

## P0.3　状态汇总只有一个来源

将两处直接写全局状态的回调改为 `reduce(previous, routeId, generation, event) → snapshot`。每次收到当前连接的完整快照或明确字段变化，统一派生对外字段。重连、替换与关闭递增代次，旧异步发现和回调无效。整个运行时关闭先停止接收事件，再释放连接。保持 `off`、`unconfigured` 与环境锁定配置的现有优先级。

| 当前注册集 | 对外状态 | 详情 |
| --- | --- | --- |
| 主区在线，任意备用状态 | `connected=true`，`state=connected`，全局错误为空 | 主区为代表区，单独记备用故障 |
| 主区断开或重连，至少一个备用在线 | 同上 | 按配置顺序选首个在线区，保留主区故障详情，禁用不可用的主区专属能力 |
| 全离线，至少一条正在连接 | `false / connecting` | 独立保留最近失败原因，禁止遗留旧区 RTT、层级和配额 |
| 全部失败 | `false / error` | 确定性选择可操作的脱敏错误，标明可恢复性 |
| 关闭或缺少配置 | 沿用 `off`、`unconfigured` 或锁定配置错误 | 停止重试，不把内部 `closed` 加入公开枚举 |

连接 getter、`lastError`、`getRelayStatus()`、SDK 与路由变更通知读取同一代快照。代表区表示 Host 注册可达，不代表每台设备的实际路径。切换代表区要显式清空缺失字段，避免局部合并残留。发现的 Web 邀请地址受可信来源和配置覆盖限制。配额耗尽和设备撤权与注册在线分别呈现，不通过其他区域规避。去重有效路由变更通知，RTT 抖动不能引发反复广播。

计量评审需追到 [Host 返回的会话策略](../../apps/host/src/server.ts#L2070)、[身份能力声明](../../apps/host/src/server.ts#L2229)和[媒体分段请求](../../apps/host/src/server.ts#L7808)，逐一替换依赖单一全局层级的决策。Host 通过原有内部请求上下文传递可信区域信息，不扩展可由设备任意写入的 HTTP 头。

## 协议策略

P0–P2 保留 `ramulus-relay-v2`、4 字节会话前缀、现有 Noise 握手、9 字节 Mux 头和 58 KiB 负载上限。保持已验证的 IK 快路径与 XX 回退，仅允许既有安全读取提前发送。认证失败不得因性能降级而接受身份不匹配的连接。核心路径无新增必需字段、数据库或公网服务。

P3 可选路由信息只通过已授权端点分发。P4 需新的传输能力协商。未知选项沿用既有流程，未知强制语义则放弃候选。所有新字段、期限与开关名都是设计提案。变更公共类型前必须评审兼容、回滚和生命周期，见[分阶段发布](rollout.md)。
