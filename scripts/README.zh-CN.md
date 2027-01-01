# scripts

[English](README.md)

`distribution-notices.mjs` 根据各端实际安装的生产依赖生成发布包的 `legal/` 目录。应完整保留该目录，包括 `computer-LICENSE.md`。`linux-source` 目标在驱动源码归档中保留 `native/computer/LICENSE.md` 的原有路径。包内 Markdown 链接到本地许可证，品牌目录和发布指南则指向产品源码对应的提交。源码归档缺少 Git 元数据或指南尚未提交时使用 `main`。对上游发布包缺少的授权文件，按版本保留补充声明。详见[发版清单](../docs/zh-CN/engineering/releases.md)。

仓库级构建、检查、打包、测试与验证脚本。当根目录 `package.json` 中的脚本逻辑超出单行命令时，应沉淀到此目录。

安装本地 FFmpeg 和 FFprobe 后，运行 `node scripts/studio-fixtures.mjs generate <new-directory>` 可生成 6 秒的 Garden 视频、带标记版本、指针事件、独立麦克风和系统测试音及测量清单。运行 `node scripts/studio-fixtures.mjs inspect <file> [F1|A01|A03|A04|A06|A12]` 可检查文件，并按需断言预期结果。A01 测量第 1 至第 4 秒的第一声道。A03 检查 GIF 延时和循环。A04 检查 1080p30 的 MP4。A06 和 A12 接收已应用运镜的时间线 JSON。这些探测不操作编辑器，也不采集真实设备输入。

运行 `node scripts/studio-recording-fixture.mjs inspect <成片> <屏幕矩形> <相机矩形> <秒数>`。两个矩形分别选在成片对应亮块的内部，用成片像素填写 `x,y,width,height`。三个秒数用逗号分隔，间隔至少 2 秒。每处仅解码前后各约一秒。正数表示相对屏幕滞后。三处声音和相机偏差都可明确测得且均在 ±80 毫秒以内才通过。对原始校准片使用 `912,492,96,96 - 1,5,9` 时，由于没有相机证据，预期退出码为 1。运行 `node --test scripts/studio-recording-fixture.test.mjs` 检查合成对照样例。

使用 `node scripts/studio-recording-fixture.mjs generate F5.mp4` 生成 12 秒的 1080p30 循环校准片。四个靶心的横坐标为 96 或 1824，纵坐标为 96 或 984。九个方块从左到右按二进制高位在前显示从零开始的帧号。第 1、5 和 9 秒时，中心小方块亮起 200 毫秒，同时发出低音量的 1 kHz 短音。请使用独立测试窗口和合成素材。长录实测需明确授权，录制屏幕、拍到同一亮块的相机画面和一路声音。在最终合成片的起点附近、中间和末尾附近各选一次脉冲，计时扣除暂停时长。

## 设备视频呈现

在隔离的桌面端基准测试中，只让一个渲染进程持续绘制。录制 Chromium 跟踪时启用 `benchmark`、`viz`、`graphics.pipeline` 和 `blink.user_timing`。在测试程序里，每次完成视频画布绘制后立即调用 `performance.mark("preview-" + frame.timestamp)`。从采样前开始录制，直到最后一次显示回报到达。测时期间避免同步读取像素或额外请求动画帧。采样循环调用 `requestAnimationFrame` 本身就可能触发一次刷新，掩盖实际的等待。应在绘制时记录时钟，另做像素采样。

运行 `trace_processor_shell -q scripts/device-video-presentation.sql recording.trace > frames.csv`。每行保留解码时间戳（微秒）和跟踪时间（纳秒）。两种时钟的起点不同。只有帧生成、画面合并、缓冲区交换和显示回报能唯一对应时，才记录呈现时间。统计不同的呈现时间，标出零间隔，单独报告未匹配的绘制。用带编号的画面确认内容变化。绘制和合成回报都无法证明物理上屏效果。

跟踪中有主帧编号时，从包含绘制标记的 `ProxyMain::BeginMainFrame` 出发，用 `main_frame_pipeline.main_frame_id` 关联 `SendBeginMainFrame` 和生成画面的 `MainFrame.Draw`。标记所在的刷新周期可能还在提交上一帧。只接受状态为 `STATE_PRESENTED_ALL`，且起始帧来源、序号和聚合后的显示编号都一致的 `PipelineReporter`。部分呈现回报可能具有完全相同的时间。关联不完整或有歧义时保留为未匹配。仅在整份跟踪缺少主帧编号时，才沿用同一起始帧内按时间匹配的旧规则。

最后三列分别记录提交给合成器的时间（`submit_ns`，取 `STEP_SUBMIT_COMPOSITOR_FRAME` 的开始时间）、`Graphics.Pipeline.DrawAndSwap` 的开始时间（`draw_swap_ns`），以及该区间内属于它的 `WaitForPresentation` 标记（`wait_ns`）。缺少子标记或子标记不唯一时仅将 `wait_ns` 留空。没有唯一呈现链路的绘制不记录分段时间。

连续性报告将分段耗时列在 `presentationMs` 中。`confirmed` 只统计每个不同画面首次可见的回报。一次刷新内多次绘制时，`superseded` 统计较早的绘制，`replacements` 统计最后一次绘制。这两组按已知编号的绘制次数计数，包括重复画面。各段耗时使用该次绘制自己的时间戳。同一次刷新内绘制三次，会得到两次被覆盖的绘制和一次最终绘制。分别检查 `count` 和 `waitCount`，只有后者参与 `drawSwapToWait` 和 `waitToReport` 统计。读取旧版六列 CSV 时，`presentationMs` 为空。

固定 60 Hz 测试运行 `node scripts/device-video-cadence.mjs source.json frames.csv`。源文件是测量区间内的 `[picture_id, capture_us]` 二元组组成的 JSON 数组。从源画面像素独立读取编号。续期时重叠的关键帧可能让 WebCodecs 时间戳递增，画面却没有变化。用这些时间戳生成编号还会掩盖解码前的丢帧。先处理画面编号回绕，再截取区间。保留重复编号和原始采集时间，时间戳允许相等但不得倒退。不同编号共用采集时间时，将该时间戳标为歧义，不把对应回报归给其中任何一个编号。

在匹配合成器回报之前，根据录制时钟和预先设定的首尾留量确定测量区间。按首次和末次成功匹配裁切，可能会隐藏长时间未确认的绘制。将这些绘制保留在 CSV 中，对应的画面编号也应保留在源文件中。回报不完整时，将确认帧率标为下限。仅凭绘制未匹配无法判断屏幕是否跳过了该画面。

源记录中跳过的编号计为未观察到，已发布却没有对应呈现回报的编号计为缺失。在固定 60 Hz 显示器上，同一次刷新可能收到多个时间相同或几乎相同的回报。与组内首个时间戳相差不超过 5 微秒的回报合并为一组，只计最后一次绘制。若倒序超过该范围，则拒绝该记录。

`drawToReportP50Ms`、`drawToReportP95Ms` 和 `drawToReportMaxMs` 统计从画布绘制到该帧合成器回报的耗时。每个编号只取首次确认呈现的记录，排除同次刷新内被覆盖的画面、编号不明确的画面和未匹配的绘制。无有效画面时这三项为空。报告耗时时应同时列出缺失数量，以便判断跟踪是否完整。

帧率以源记录的时间跨度计算。对照按编号跨度推算的帧率（`sourceFps`）与实际观察到的不同画面帧率（`observedFps`），分别检查源端和合成端画面变化间隔的 P95 和最大值。重复画面不会缩短间隔。停顿后密集发布可能让平均帧率恢复正常，仍需检查长间隔。最长连续段要求每次刷新都出现下一编号，为实测显示时钟和跟踪时间取整保留 3 微秒误差。 `sourceGapsOver25Ms` 和 `reportGapsOver25Ms` 分别统计源端和合成器相邻不同画面间隔超过 25 毫秒的次数，即超过 60 Hz 下的一个半刷新周期。两个计数独立，不能相减来推算传输丢帧。

按各编号能确认的最后一个环节，将 `missing` 分为三类。`withoutDraw` 表示没有可唯一归属的绘制记录，包含采集时间戳冲突的情况。`drawnWithoutReport` 表示已绘制但没有唯一匹配的呈现回报。`mergedOnly` 表示已匹配回报，但在每一次对应的刷新中都被后续绘制覆盖。同一编号只要有一次确认呈现，就不再计入这三类。大量绘制缺少回报时，先核对跟踪记录，不能直接把回报间隔当作可见卡顿。

在帧间隔分析命令末尾加上 `--require-60hz` 后仍会输出完整报告，若 `continuous60Hz` 为假则以状态码 1 退出。整个样本须连续覆盖至少 7,200 个刷新间隔，首尾在内的每个编号都须恰好确认一次。出现歧义、未匹配、合并、重复或无法识别的回报均不通过。对每个源样本，用实际经过的采集时间减去按 60 Hz 推算的时间。偏差的最大值和最小值之差（`sourcePhaseRangeMs`）须小于一次刷新间隔。停顿一帧后即使补发恢复平均帧率，仍不能通过。

`breaks60Hz` 统计相邻的不同确认画面之间有几次节奏中断。`firstBreak` 标出首次中断前后的编号、期间是否有重复或未知回报，以及采集、绘制和回报三个环节各自的时间间隔。每个环节只在自己的时钟上计算差值。即使没有中断，也可能因缺失首尾画面或源端时间偏差过大而未通过。授权续期、画面内容与绝对延迟另行核实。

### Android 渲染等待

在 Android 客户系统的 Perfetto 记录中启用目标应用的 `view`、`gfx`、进程信息和 `sched/sched_switch`、`sched/sched_waking`。运行 `trace_processor_shell -q scripts/device-video-android.sql guest.pftrace > waits.csv`，按 `app` 和进程实例 `upid` 筛选。所有时间都使用客户系统的纳秒时钟。

每行对应主线程一次超过 60 Hz 单帧预算的 `postAndWait`。只有同一进程恰好有一次已开始且尚未结束的 `DrawFrames` 才计算重叠时间。`matches` 为零或大于一时保留该次等待，归因列为空。将 `sampled_ns` 与 `overlap_ns` 对照，检查调度采样是否完整。空值表示没有匹配记录。`dequeue_ns` 是等待缓冲区与该区间重叠的时间，可能同时处于休眠状态，不能与调度时间相加。另行核对丢失的跟踪事件、设备负载以及桌面端呈现。

运行 `node --test scripts/device-video-presentation.test.mjs` 检查两套跟踪查询和刷新间隔统计。

## 仓库工具

`pr-visual.mjs`（`pnpm pr:visual`）生成私有预览，按明确请求发布选定的附件，并检查 PR 正文。详见 [PR 视觉证据](../docs/zh-CN/engineering/verification.md#pr-视觉证据)。

在 macOS 上，可对运行中的桌面端及其 Host 执行 `node scripts/desktop-resources.mjs --main <electron-pid> --host <host-pid> > samples.jsonl`。默认每 60 秒读取一次进程计数器，持续 24 小时。短测可用 `--seconds 120 --interval 5`。每条样本分别报告主进程、渲染进程组、GPU 进程和 Host 的累计覆盖时间、单核 CPU 百分比与 RSS 合计值（MiB）。GPU 进程的 CPU 指标只反映其占用的 CPU 时间。需另行记录被测版本和工作负载。目标进程被替换、任一组覆盖率低于 90% 或超出可选预算时，采样脚本以失败状态退出。`--max-cpu` 限制各组平均 CPU 百分比之和，`--max-growth` 限制总 RSS 终值相对初值的增量（MiB）。进程变化或采样长时间中断的区间不计入 CPU 统计。停止采样不会关闭桌面端或 Host。

[发版指南](../docs/zh-CN/engineering/releases.md) · `pnpm release plan beta|stable [--scope full|host-npm]` 只读预览版本与变更；`pnpm release prepare <频道或标签> [摘要] [--scope full|host-npm]` 触发统一的 `.github/workflows/release.yml` 构建 GitHub Draft Release。`runtime-pins.json` 统一钉死 5 平台 `uv`、`ripgrep` 和 `jq` 版本及 SHA-256，供 `stage-release-runtimes.sh` 与 `distribution-notices.mjs` 共用。`release-signing.mjs` 在 `beta` 与 `stable` 的 `full` 发布中均要求 Mac 签名与公证，并在配置齐全时启用 Windows 签名。`release-channels.mjs` 生成并校验 `channels.json` 与 `SHA256SUMS`；人工公开 Draft Release 后，`.github/workflows/post-release.yml` 在不可变标签上调用 `release-publish-npm.mjs` 与 `release-cloudflare.mjs` 经 OIDC 批量打包发布 5 个 npm 包并同步 `releases.ramulus.dev`（边缘路由见 [infra/releases-worker](../infra/releases-worker/README.md)）。

[CI 脚本](ci/)无需 `pnpm install` 即可计算 PR/主干验证范围（`plan.mjs`，含 `tabletAudit`、`multiHostSmoke`、`electronSmoke`）、本地分层验证计划（`verify-plan.mjs`）与变更感知的 Nightly 范围（`nightly-plan.mjs`）、执行集成与 Nightly 门禁（`gate.mjs`、`nightly-gate.mjs`）、冒烟验证跨平台 SQLite WAL/`VACUUM INTO` 与 `node-pty`（`smoke-platform.mjs`）、在无头 Xvfb 下冒烟验证构建态 Electron 桌面端与 preload 桥（`smoke-electron.mjs`）、汇总并按预算守门客户端产物体积（`bundle-sizes.mjs --enforce-budget`）与耗时（`timings.mjs`）、缓存 Linux `ffmpeg` 安装包（`install-ffmpeg.sh`）、输出带摘要的 npm（`audit-npm.mjs`）与 Cargo RustSec/OSV（`audit-cargo.mjs`）漏洞审计并校验发布提交。[验证指南](../docs/zh-CN/engineering/verification.md#ci-覆盖范围)说明各事件对应的检查与主干规则的首次配置。用 `pnpm exec node --test scripts/ci/*.test.mjs` 测试规则，过程不更改 GitHub 配置。

[运行器选择脚本](ci/macos-runner.mjs)只读查询 GitHub Actions 的历史记录，为 CI 和 Nightly 的 macOS 检查选择 Apple 芯片或 Intel 托管运行器。

使用[维护者 Mac 补跑](../docs/zh-CN/engineering/verification.md#维护者-mac-补跑)时，[maintainer-mac.mjs](ci/maintainer-mac.mjs) 在托管 Linux 上核对手动请求，[run-maintainer-mac.sh](ci/run-maintainer-mac.sh) 在一次性虚拟机里启动只执行本次获准任务的临时运行器。

日常运行 `pnpm verify:local`。用 `pnpm verify:budget` 查看共享验证名额。`pnpm accept:env` 与 `pnpm accept:mobile boot|build` 不占用这套名额。`pnpm verify:remote plan` 预览范围，`run` 请求授权的开发检查，`status` 和 `collect` 按编号查询并收集证据。优先复用 PR CI。`verify.ts` 的 `verify:fast`、`verify:changed` 和 `verify` 供本地复现。详见[验证指南](../docs/zh-CN/engineering/verification.md)。

`computer-test.mjs`（`pnpm computer:test`）基于 `cargo metadata` 在本地执行定向 Rust 测试（`--changed` / `-p <crate>`，并附带 `cargo check -p ramulus-computer`），在 CI（`--ci`）中自动发现全部 15 个工作区 crate 内与当前 OS 兼容的 crate 并优先通过 `cargo-nextest`（配合 `native/computer/.config/nextest.toml`）执行。

`doctor-dev.mjs`（`pnpm doctor:dev`）检查钉死的 Node/pnpm/Git 版本及可选工具链（Rust/nextest、Chrome/Chromium、Android SDK、Xcode simctl）。

`check-architecture.ts`（`pnpm lint:arch`）校验 pnpm catalog 与 `workspace:*` 依赖规范、保证工作区依赖图无环、强制执行跨包分层规则（[分层架构](../docs/zh-CN/architecture/layering.md)），并对 Host `application/` 层向基础设施模块的运行时导入执行棘轮管控。

`check-licenses.ts`（`pnpm check:licenses`）校验所有工作区清单均声明 `Apache-2.0`，并按仓库的 SPDX 许可证策略审计 `node_modules/.pnpm` 中的全部已解析依赖（已接入 `pnpm check:ci`）。

同一命令还会离线运行 `integration-icons.ts`，检查两套文件类型图标、每份 Agent 和供应商 SVG 的 SHA-256（换行符统一为 LF）、[来源清单](integration-icons.tsv)与[署名](../THIRD_PARTY_NOTICES.md#file-icons-and-integration-artwork)。如需复核上游图形，可运行 `node scripts/integration-icons.ts <目录>`。在该目录中，将解压自 `material-icon-theme@5.41.0`、`@lobehub/icons-static-svg@1.107.0` 和 `@lobehub/icons-static-svg@1.80.0` 的 `icons/` 目录依次命名为 `material/`、`lobe/` 和 `lobe-qwen/`，将[指定版本的 ACP Registry 源码](https://github.com/agentclientprotocol/registry/tree/04610330fb6ad51d21f1ada2366ba0ef7bc9f9c7)放入 `acp/`。

另将[指定版本的 Paseo 源码](https://github.com/getpaseo/paseo/tree/06cd31178e1c36ac8ec71663a2bbc9d765df5a86)放入 `paseo/`，将 [Pi 浅色背景原图](https://pi.dev/logo-on-light.svg)保存到 `pi/logo-on-light.svg`。将 [Magpie 喜鹊原图](https://github.com/yetone/magpie/blob/df03aeb35157271e6fb4e6d1087c91763a5a013e/site/public/img/magpie.svg)保存到 `magpie/site/public/img/magpie.svg`。只需准备清单列出的文件。Pi 的网址不含版本号，脚本会核对固定的 SHA-256，再将原图网格映射至本地 24 单位画布，比对三条路径和颜色（`rescaled`）。

其余比对类型包括规范化后标记一致（`svg`）、路径一致（`paths`）、使用部分上游路径（`subset`）和证据不足（`unverified`）。9 个来源待查的工作台供应商图标在主分支首个提交中就已存在。按图形顺序比对 SVG 坐标，未在 Simple Icons 16.40.0、Lobe Icons 1.50.0、1.80.0、1.100.0、1.107.0 及上述 ACP Registry 版本中找到完全匹配项。这无法证明作者身份。工作台中的 Groq 和 OpenRouter 图标也与设计目录中的同名文件不同。取得原始素材或作者的创作说明后再更新清单。另行核对[品牌使用授权](../docs/zh-CN/engineering/publication.md#公开源码)。

`dev.ts`（`pnpm dev:all`）联动启动两级热重载 Host 与 Desktop（加 `--web` 同时启动 Web/H5），支持可选的 `--defer-busy` 与 `--takeover` 参数。

**在 PRoot 下使用 Firefox ESR（可选）。** 在 UserLAnd 的 Debian arm64 环境中，开启沙箱的 Firefox 打开已安装字体时可能收到 `ENOSYS`。如果本机工作台标签页崩溃或文字缺失，请保持沙箱开启，在本机 X11 会话中以普通用户身份进入可信的源码目录，运行 `bash scripts/firefox-proot/open.sh 5173`。请把 `5173` 换成 `pnpm dev:all --web` 输出的端口或其他可信的本机工作台端口。脚本会打开 `http://127.0.0.1:PORT/`，再次运行会复用窗口。请单独启动服务，只传端口号，妥善保管配对链接。

脚本需要 `firefox-esr`、`wmctrl`、`curl`、`util-linux`、`build-essential`、`libfreetype-dev`、`fonts-dejavu-core` 和 `fonts-noto-cjk`。运行 `bash scripts/firefox-proot/test.sh` 即可在不启动 Firefox 的情况下检查字体回退、共享内存标志和输入校验。升级浏览器或 PRoot 后请重新验证。

每次冷启动都会编译一个[小型兼容库](firefox-proot/compat.c)，仅供本次 Firefox 进程树使用。它按固定清单只读映射公开的系统字体，仅在遇到特定的 FreeType 错误时从内存重试，并向 libc 传递全部 32 位共享内存标志。专用配置目录 `~/.ramulus-firefox-proot/PORT` 保存站点数据和 `startup.log`。该配置关闭进程预启动、磁盘缓存和数据提交，减少动画并采用每秒 24 帧的软件渲染。首次启动时设置 `LANGUAGE=zh_CN` 可优先使用简体中文。关闭此浏览器并用常规入口打开即可停用兼容库。默认浏览器配置、Host 和已打包的客户端保持不变。

每个隔离 Host 使用独立的 `native-home` 进行资源库扫描、备份和原生技能投递。验证同步时，在该目录内准备模拟执行器目录。验收工具及生成的 CLI 入口会清除外层发行标识，Nightly 会话可以在不改变资料目录归属的情况下验证源码 Host。

`accept-env.ts`（`pnpm accept:env up|status|cli|restart-host|fault|smoke|down`）一键拉起、巡检并清理隔离的测试端口验收环境（默认 `dev-h5` 热更新开发态 H5 + 隔离测试端口 Host，按需支持 `prod-h5`、`host-only`，以及仅在触及 T3/T5 边界时才启用的 `desktop` 与 `multi-host` 多 Host / `--peers` / 本地隔离 `--relay`），内置仓库外 `RAMULUS_HOME`、外层 Ramulus 会话令牌剥离、`inner-ramulus` CLI 封装、临时 Git 工作区预置、开发态 H5 代理实时弱网/断流故障注入（`fault`）、一键端到端巡检（`smoke`，支持 `--browser-smoke`、`--tablet-cdp`、`--prod-h5`、`--multi-host` 且失败自动保留日志）、定向重启 Host/Peer/Relay 校验以及空闲 TTL 自动回收看门狗。

用 `--plugin-scripts local --plugin-directory <配置文件绝对路径>` 验证[只读目录](../docs/zh-CN/engineering/plugin-distribution.md)。启动时校验配置，重启沿用原参数，复用时核对路径。请使用独立目录和合成插件样本。

用 `--plugin-scripts local --plugin-operations <absolute-config-file>` 验证[本机登记的检查](../docs/zh-CN/architecture/plugins.md#本机登记的检查)。私有登记文件放在验收工作区之外，每项操作绑定该工作区规范根目录，只使用合成目标。验收工具在 Host 加载登记表前创建工作区目录。

执行 `pnpm accept:env up --name plugin-check --plugin-scripts` 可用私人源码 Host 请求全部可选连接器，详见[运行时验收](../docs/zh-CN/architecture/plugins.md#创作与恢复)。指定 `--plugin-scripts local` 可在同一源码入口中排除 GitHub、Magpie 和 Pi。验收环境在重启时保留该配置，复用时检查是否一致，可以与 `--hot-reload` 组合使用。省略该选项可验证仅提供内置动作的普通 Host。不支持脚本验收的平台会在创建环境前退出。

脚本模式下，验收工具在首次启动、重启及复用时还会通过隔离 CLI 查询 `plugin capabilities`，逐一检查主 Host 与对等 Host。仅提供内置动作的 Host 即使健康也不能通过脚本检查。可查看对应 Host 的日志并用 `pnpm accept:env down --name plugin-check` 关闭环境。

`accept-tablet.ts`（`pnpm accept:tablet --env <name> | --url <webUrl> --out <dir> [--driver auto|ramulus|cdp] [--skip-screenshots] [--json]`）通过外层 `ramulus browser`（Ramulus 会话内）或独立无头 Chrome CDP（`--driver cdp`，支持 CI 与独立终端）对隔离 `accept:env` Web/H5 实例执行标准横屏与竖屏平板矩阵巡检（`860 × 640`、`1024 × 640`、`1180 × 820`、`820 × 1180`），覆盖粗指针触控、浅色/深色、玉绿色板与 `zh-CN`/`en` 双语，自动硬断言左下角菜单零纵向溢出、不撞顶栏、英文底栏零截断、语言/显示原地钻取、切换左侧导航栏无感重锚、再点关闭、`medium-sheet` 顶栏 `inert` 与零控制台报错，并输出 PNG 截图供人工看图复核。

`accept-mobile.ts`（`pnpm accept:mobile doctor|devices|boot|build|install|launch|connect|open-url|screenshot|ui-tree|tap|swipe|type|key|webview-eval|webview-console|appearance|font-scale|logs|shutdown`）直接基于系统 Android SDK（`adb` / `emulator` + `adb forward` 调试 WebView CDP）与 Xcode（`xcrun simctl` / `xcodebuild`，打开 Simulator.app 时通过外层 `ramulus computer` 桥接 `ui-tree`/`tap`/`swipe`/`type`/`key`）驱动原生移动端模拟器，零外部编排依赖；通过 `adb reverse`（Android）或共享回环（iOS）配合一次性 `ramulus://invite#...` 深链直连 `pnpm accept:env` 隔离 Host。仅在触及 T3 `@ramulus/mobile` 原生桥/系统栏/输入法/深链边界时使用。

在 iOS 上，`pnpm accept:mobile launch --platform ios --device <UDID> --timeout 4m` 直接在指定模拟器上启动已安装的应用。按名称选择时，仍需查询已启动的设备。查询和启动默认共用两分钟，CI 为冷启动预留四分钟。只有收到目标应用的进程 ID 才算启动成功。超时会标明失败阶段并停止后续深链交付。重试前请先检查设备状态。

在搭载 Apple 芯片的 Mac 上，`boot --platform android --headless` 为新建的测试手机申请 2 个虚拟 CPU 和 2 GiB 内存。模拟器可能会按系统镜像的最低要求上调内存（实测 Android 36 镜像为 2.5 GiB）。已有 AVD 文件保留原有资源配置。无窗口启动时使用 `-feature -ModemSimulator` 避免 Cuttlefish 调制解调器空转。测试蜂窝网络时请去掉 `--headless` 启动模拟器。

如果 `boot` 返回 `reused: false`，请在测试结束后用 `pnpm accept:mobile shutdown --platform android --device <序列号>` 关闭模拟器。`adb emu avd stop` 只会暂停虚拟机，QEMU 仍会占用内存。
