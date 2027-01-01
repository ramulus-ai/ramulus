# @ramulus/agents

[English](README.md)

[AI 账号中心](../../docs/zh-CN/product/ai-account-center.md)要求适配器区分稳定身份、共享登录切换与隔离启动。只有能独立于共享登录精确选定身份的适配器才能实现 `pinAccount`。

用户可以用 `CLAUDE_CONFIG_DIR`、`GEMINI_CLI_HOME` 或 `PI_CODING_AGENT_DIR` 指定平时登录的目录。适配器报告实际检测到的原生登录或环境变量凭据。只有明确检查某个单独配置的账号时，Host 才会把对应的原生登录标为独立账号。

内置适配器声明自己会读取的终端凭据和登录选项。选用单独保存的账号时，Host 清空这些变量，保留用户为该账号明确指定的值。Pi 的登录检查和启动共用同一份服务商列表。单凭终端令牌无法确认所保存账号的身份。

Hermes 优先使用指定的 `HERMES_HOME`。Windows 默认使用 `%LOCALAPPDATA%\hermes`，其他系统默认使用 `~/.hermes`。每次只检查一个登录目录。新建账号即使不复制偏好，也能复用已安装的运行依赖。凭据、网关、历史记录和记忆由各账号分别保存。

对于绑定到 Host 的 Codex Agent，Ramulus 通过线程级 Shell 设置传递 CLI 路径、会话身份、Agent 凭据、Host 连接与作用域信息。即使 Codex 仅继承核心变量，CLI 也能保持会话绑定。适配器保留用户配置文件和通用继承策略。

Library 的目标来自已注册的外部执行器。Factory Droid 支持全局和项目 `.factory/droids` 目录中的原生子 Agent 角色。更新导入角色时，原生同步在原文件中保留专属元数据。

外部 Agent 适配器、协议与原生会话集成，涵盖 21 个内置外部 Agent 适配器以及 Custom ACP。

每个适配器都会运行用户已安装的 Agent CLI，并直接通过该 CLI 已提供的结构化协议通信。Ramulus 不会修改 Agent 的原生配置，Agent 也保留自己的会话与历史记录。参见 [Agent 接入](../../docs/zh-CN/architecture/agent-integration.md) 与 [原生能力](../../docs/zh-CN/architecture/native-capabilities.md)。

Codex 记录原生线程、回合协议以及匹配该回合的改道事件返回的模型。磁盘导入将 `turn_context` 记录与紧随其后的用户回合关联。运行信息不使用目录默认值填充。

- 入口：`src/index.ts`
- Workspace 依赖：`@ramulus/core`（契约：`src/agent-protocol.ts`）
- 协议与配置依赖包括 `@agentclientprotocol/sdk`（ACP v1）和 `yaml`（MiniMax 配置）。

## 公共 API

[Pi 审查适配器](src/pi-review.ts)通过独立的 `@ramulus/agents/pi-review` 入口提供给通过环境检查的私人 Host。它用合成数据和原生 RPC 检查本机自包含的 Pi 程序包，每轮把核验过的字节复制到独立目录，使用一次性配置。Host 提供系统沙箱和单次获准的模型调用。Pi 不携带工具、扩展、MCP、项目上下文、账号凭据或持久会话。失败时常规 Pi 适配器仍可用。

```ts
import { createAgentAdapters, createFakeAdapter, fakeText } from "@ramulus/agents";

// 按执行器选择器顺序返回已安装外部 CLI 的注册项。
const adapters: AgentAdapter[] = createAgentAdapters({ env: process.env });

// 用于 Host 测试的确定性进程内适配器。
const fake = createFakeAdapter({ turns: [fakeText("t1", "hello")] });
```

同时导出：`createAcpAdapter(config, { env })` 及 `opencodeConfig`/`geminiConfig`（每个 ACP Agent 对应一项配置）、`AgentError`（带类型化的 `code`/`retryable`），以及 `binaryOverrideVar(id)`。

`env` 是用于发现及每次派生 CLI 进程时的完整环境变量表；默认值为 `process.env`。

连接本机回环地址上的 Ramulus Host 时，会话优先采用自身环境中的代理排除规则，其次是 Host 环境，最后是自定义 ACP 的默认配置。如果选中的配置只设置了 `NO_PROXY` 或 `no_proxy`，会话会把同一个值传给两个变量，避免低优先级的规则生效。显式空值、`*` 和同一层分别指定的两个值均会保留。只有三处都没配置时，会话才默认排除 `127.0.0.1,localhost,::1,[::1]`，让自行加载代理的 CLI 也能直连本机 Host 和网关。探测、安装和普通命令继续使用原有环境。

| id         | 名称        | 协议                | 命令行                                                                                                                                                                                                                                                         |
| ---------- | ----------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `codex`    | Codex       | app-server JSON-RPC | `codex app-server`                                                                                                                                                                                                                                             |
| `claude`   | Claude Code | stream-json         | `claude --print --input-format stream-json --output-format stream-json --verbose --include-partial-messages --forward-subagent-text --permission-prompts host --permission-prompt-tool stdio --permission-mode <mode> [--model m] [--effort e] (--session-id <uuid> \| --resume <id>)` |
| `opencode` | OpenCode    | ACP                 | `opencode acp`                                                                                                                                                                                                                                                 |
| `gemini`   | Gemini CLI  | ACP                 | `gemini --acp`                                                                                                                                                                                                                                                 |
| `pi`       | Pi          | RPC                 | `pi --mode rpc [--session <id>]`                                                                                                                                                                                                                               |

**二进制路径覆盖。** `RAMULUS_AGENT_<ID>_BIN`（例如 `RAMULUS_AGENT_CODEX_BIN=/opt/codex`）用于替换单个执行器的 PATH 查找。夹具测试（fixture tests）即通过它来运行模拟 CLI。

并发启动时，执行器先对候选路径去重，每条命令每批最多检查八个候选路径，并保留 PATH 和启动器的查找顺序。同一受管程序的并发启动共用一次脚本首行读取，清除程序缓存时也会清除这一结果。同一次启动中指向相同目录的临时目录变量只需检查一次，下次启动会重新检查目录是否已删除或重建。

### 其他 ACP Agent

以下注册项使用已安装的 CLI，并共享 ACP 会话、取消、权限请求、权限模式与恢复处理逻辑。

| 执行器             | Agent              | 命令                           | 原生权限模式 |
| ------------------ | ------------------ | ------------------------------ | ------------ |
| `copilot`          | GitHub Copilot CLI | `copilot --acp --stdio`        | `read-only`（审批兜底）、`ask`、`auto`、`full`（ACP `configOption` `allow_all`：`off` / `auto` / `on`；动态 `modelEffortOptions`、`--add-dir` 原生 `.github/skills` 与 `.github/agents`、隔离发现） |
| `cline`            | Cline              | `cline --acp`                  | `read-only`、`ask`、`full`（在线 ACP `session/set_mode` `plan`/`act` 配合布尔 `configOption` `auto_approve`：`false` / `true`；动态 `modelEffortOptions`、隔离发现） |
| `grok`             | Grok Build         | `grok agent --no-leader stdio` | `read-only`（审批兜底）、`ask`、`auto`、`full`（在 `session/new`/`resume`/`load`/`fork` 时通过 ACP 会话 `_meta` 传递 `autoMode` / `yoloMode` 与 `_meta.rules`；`--plugin-dir` 会话级 Hook 与子代理；`/compact`） |
| `qoder`            | Qoder              | `qodercli --acp`               | `read-only`（审批兜底）、`ask`、`auto`、`full`（ACP `session/set_mode`：`default` / `auto`·`acceptEdits` / `yolo`；`--plugin-dir` + `--append-system-prompt` 原生 Skill 与子代理；支持 `modelEffortOptions` 与隔离的 `--config-dir` 发现） |
| `goose`            | Goose              | `goose acp`                    | `read-only`（聊天模式或审批兜底）、`ask`、`auto`、`full`（ACP `session/set_mode`：`approve` / `smart_approve` / `auto`；`/compact`；支持 `modelEffortOptions` 与隔离 XDG 发现） |
| `omp`              | Oh My Pi           | `omp acp`                      | `read-only`、`ask`、`auto`、`full`（在线 `session/set_mode` `plan`/`default` + 启动参数 `--approval-mode=always-ask\|write\|yolo`；`--append-system-prompt` + `--skill` + `--add-dir` 原生暂存；支持 `modelEffortOptions`） |
| `deepseek-harness` | DeepSeek Harness   | `dsh --profile acp`            | `read-only`、`ask`、`auto`、`full`（启动环境变量 `DSH_PERMISSION_MODE=read-only\|workspace-write\|danger-full-access`） |
| `devin`            | Devin              | `devin acp`                    | `read-only`、`ask`、`auto`、`full`（ACP `session/set_mode`：`plan` / `ask` / `smart`·`accept-edits` / `bypass`；`/compact`；`speed` 极速档位；支持 `modelEffortOptions` 与隔离 XDG 发现） |
| `agy`              | Antigravity        | `agy acp --disable-telemetry`  | `read-only`、`ask`、`auto`、`full`（ACP `session/set_mode` `plan`/`default`/`auto` + 启动参数 `--dangerously-skip-permissions` 或在线 `yolo`） |
| `kiro`             | Kiro               | `kiro-cli acp`                 | `read-only`（审批兜底）、`ask`、`auto`、`full`（ACP `session/set_mode` `default`/`auto` + 保留 v3 引擎优先尝试在线 `trust-all`/`yolo`/`bypass`/`full`，缺失时再回退 `--trust-all-tools`） |
| `kimi`             | Kimi Code          | `kimi acp`                     | `read-only`、`ask`、`auto`、`full`（ACP `session/set_mode` `plan`/`default`/`auto`/`yolo`；`/compact`；支持 `modelEffortOptions` 及声明时启用原生 `fork`） |
| `codebuddy`        | CodeBuddy          | `codebuddy --acp`              | `read-only`、`ask`、`auto`、`full`（ACP `session/set_mode` `plan`/`default`/`acceptEdits` + 启动参数 `--dangerously-skip-permissions`，支持在线回退 `bypassPermissions`/`bypass_permissions`/`fullAccess`/`yolo`；`--plugin-dir` + `--append-system-prompt` + `--add-dir` 原生 Skill 与子代理；ACP 自定义网关启动时在内存中回填 `models.json` 的 API Key） |
| `hermes`           | Hermes Agent       | `hermes acp`                   | `read-only`（审批兜底）、`ask`、`auto`、`full`（ACP `session/set_mode` `default` / `accept_edits` / `dont_ask`；`/compress`；会话级 `thought_level` 及声明时启用原生 `fork`） |
| `kilo` | Kilo | `kilo acp` | `plan` 配合只读工具白名单，`code` 配合启动时的审批策略 |
| `factory-droid` | Factory Droid | `droid exec --output-format acp-daemon` | `--use-spec` 规划、交互审批、`--auto low` 或显式完全访问 |
| `minimax-code` | MiniMax Code | `mcode acp` | 分别设置 `plan` / `default` 模式与 `permissionMode` 审批选项 |

定时只读轮次使用 Oh My Pi 原生工具白名单（`read`、`grep`、`glob`、`ask`）及 `always-ask` 策略，生成报告后可直接结束，无须提交计划。这些轮次不加载 MCP 和扩展工具。交互式只读轮次保留原生规划模式。切换启动设置时，Host 会恢复同一原生会话。

使用完整 CLI 包 `@kilocode/cli`、`droid` 和 `@minimax-ai/code`。内置的 Kilo、Factory Droid 和 MiniMax Code 适配器只支持通过 Host 的回环接口连接 Magpie。`magpie_gateway` 方式在限定范围内读取本机模型目录，并按绑定在私有目录中生成原生配置。仅 Kilo 支持通过 `KILO_MAGPIE_TOKEN` 接收网关密钥。Factory Droid 仍需独立登录或提供 `FACTORY_API_KEY`。MiniMax Code 为每个绑定使用独立的 `MINIMAX_DATA_DIR`。MiniMax Code 只在内存中预留探测会话。CLI 要求认证目录由账号独占，因此已有 OAuth 凭据由原生 CLI 原地读取，临时档案不链接或复制该目录。

通过 Magpie 启动或恢复 ACP 进程前，适配器会重新读取网关列表，再写入隔离配置。如果已运行的进程没有新选的路由且支持恢复会话，适配器会请求沿用原生会话重新启动。读取历史无需连接网关。

对于这三种适配器，Host 会传入 `RAMULUS_MAGPIE_ACP_URL`、`RAMULUS_MAGPIE_ACP_BINDING` 和可选的 `RAMULUS_MAGPIE_API_KEY`。适配器在获取模型或写入配置前拒绝远程地址，并在启动 CLI 前移除这些变量。探测 Magpie 时使用的临时档案不包含网关密钥、Sync 口令、存储凭据或私有同步文件。

所选模型能否调用由对应运行时决定。断开 Magpie 会恢复 CLI 默认配置，保留原生登录状态及保险库凭据。重新使用原有账号即可找回该档案的原生会话。

对于远程 Magpie 凭据（`provider: "magpie"`、`kind: "custom_gateway"`），Host 验证网关时复用本机 Magpie 的模型目录解析器，限制响应大小，忽略包含密钥的模型 ID。没有可用模型时，凭据保持未验证状态。Host 的 `AuthResolver` 从 `SecretVault` 读取密钥，并按兼容执行器的要求设置启动环境变量。Codex、OpenCode 和 Pi 接收 `OPENAI_BASE_URL` 和 `OPENAI_API_KEY`。Claude Code 接收去掉末尾 `/v1` 的 `ANTHROPIC_BASE_URL` 和 `ANTHROPIC_API_KEY`。

### Custom ACP Agent 与官方 ACP Registry

- `src/custom-acp.ts` 根据用户注册的 `CustomAcpAgent` 记录（本地二进制、`npx`、`uvx` 或经校验的二进制文件）动态构建 `AcpAgentConfig`、`AgentManifestEntry` 与 `AgentAdapter` 实例，并提供 `testCustomAcpConnection()` 用于无提示词的 ACP `initialize` 握手校验（`shell: false`）。
- `src/acp-registry.ts` 拉取官方 ACP Registry 目录（`https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`），强制执行仅 HTTPS、有界重定向、体积限制与私网 IP SSRF 防护，将官方 ID 映射到 Ramulus 一等内置 Agent，并在解压经校验的二进制归档时执行默认拒绝（fail-closed）的 SHA-256 校验以及 zip-slip/realpath 路径约束检查。

二进制渠道要求上游在下载前提供有效的 SHA-256。独立可用的 `npx` 和 `uvx` 渠道仍会显示。自定义 ACP 可选择隔离 HOME 与 XDG 路径。升级时，与三个新适配器同名的已有自定义 ID 会保留原有配置，直至用户显式移除。

全部 16 个额外内置 ACP Agent（`copilot`、`cline`、`grok`、`qoder`、`goose`、`omp`、`deepseek-harness`、`devin`、`agy`、`kiro`、`kimi`、`codebuddy`、`hermes`、`kilo`、`factory-droid`、`minimax-code`）以及 Custom ACP Agent 均通过隔离的私有发现目录发布其原生 ACP 会话声明的模型列表（省略用户 MCP 服务器与 Hook、不复制明文凭据、也不修改用户配置）。所有适配器都将推理深度与 Fast 档位统一规范映射到 Ramulus 的正交标准语言（`efforts` 按升序使用 `off / auto / minimal / low / medium / on / high / xhigh / max / ultra`，Fast 档位统一使用 `capabilities.fastTier` / `ModelOption.supportsFast` / `ModelSelection.fast`），并在应用时双向还原为各 Agent 的原生线协议：合并在 `thought_level` 中的 `*-fast` 档位（如 OpenCode Codex 模型）会拆解为基础 `efforts` + `supportsFast`，独立的 ACP 速度配置项（如 Devin 的 `speed`：`standard` / `fast`·`ultrafast`）直接绑定到 `fast`，非标准位置或布尔型的思考配置项会自动识别，成对的 `<base>-thinking` / `<base>-fast`·`<base>-highspeed` 兄弟模型（如 Devin Claude 4.6 思考变体、OpenCode Anthropic Fast 模型、Kimi K3.1 Pro Highspeed 与 Cline GLM Fast）会自动折叠回基础模型。各模型的推理深度与 Fast 支持均提前预热，避免点击模型时再冷启动 CLI 等待：Antigravity 从 `models.availableModels` 直接推导族内档位，Grok Build 读取 `_meta.reasoningEfforts`，Devin 并行执行 `devin models list --format json` 一次性推导全族档位与 Fast 支持，Hermes 将会话级 `reasoning_effort` 绑定到当前已配置模型且不强制触发不支持的 ACP 切模型，快速切换型 ACP Agent（`kimi`、`goose`、`deepseek-harness`、`codebuddy`）在系统负载允许时通过同一探测会话逐个读取模型档位，而大目录或慢切换型 ACP Agent（`opencode`、`omp`、`qoder`、`kiro` 以及动态 Custom ACP）提供单会话后台 `prewarmModelEfforts()`，由 Host `Executors` 在有界并发下后台预热并持久化到 `executor-cache.json`（跨刷新与重启保留；仅对尚未预热的模型按需回退到 `modelEffortOptions()`）。只要声明了 `sessionCapabilities.fork`，就会动态启用原生 `fork`（包括 OpenCode、Qoder、Oh My Pi、Antigravity、Kimi Code 与 Hermes Agent）。当 Agent 支持时，适配器会关闭或删除每次探测会话，等待进程（以及如 Hermes 网关之类的脱离守护进程）退出，并清理探测目录。Grok Build 在 `session/new` 时通过 `_meta.rules` 原生注入 Library 指令与暂存的 Skill 清单。Antigravity 禁用后台 CLI 自动更新（`AGY_CLI_DISABLE_AUTO_UPDATE=true`），通过 `_meta.antigravity.systemPrompt.append` 原生注入 Library 指令，完整支持三种权限模式（`ask` → `default`、`auto` → `auto`/`accept-edits`、`full` → `--dangerously-skip-permissions` 或在线 `yolo`），并在绑定到 Host SecretVault 的 Gemini API Key 时暂存隔离的 `modelProvider: "gemini"` 主目录。Pi（`pi --mode rpc`）根据 `thinkingLevelMap` 精确推导每个模型的推理深度，通过 `--tools read,grep,find,ls` 真实强制 `read-only` 模式，流式转发工具增量输出与 `exitCode`，以 `scope: "turn"` 累加多步轮次 `usage`，并按 Pi 的 Streamable HTTP、`timeout`（秒）与 `toolExposure` 规范注册 Library MCP 服务器。

## Library 资源

对固定修订的技能，Host 可以提供经核验的来源目录。直接暂存和技能路由都会保留完整目录，包括附件与脚本。这些路径仅供本次启动使用。原生写入回执用于说明文件状态，会话采纳单独记录。

Host 会为 Ramulus Agent 提供其采纳的指令文本、多文件 Skill（`SKILL.md` 及 `references/*.md`）、可选子代理定义、MCP 服务器和经批准的 Hook。这些资源限定在 Host 暂存目录内的本次原生启动作用域中，并在会话恢复时重新提供。项目和用户的原生配置继续生效，且永远不会被修改。

每个适配器都会如实上报其 `skillInjectionMode`（`native-root`、`native-flag`、`isolated-home`、`native-config`、`acp-meta`、`prompt-fallback` 或 `builtin`），以便 Workbench 与 CLI 准确呈现 Skill 的注入方式。当 Host 提供 `cliShimDir` 与 `Ramulus-Agent` 环境变量时，适配器会将 `cliShimDir` 前置到派生子进程的 `PATH` 中，使 `ramulus` 在不改动用户 Shell 或全局 PATH 的前提下被确定性解析。

| Agent       | 指令与 Skill 来源                                                                                                                                                                            | MCP 注册方式                                            |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Codex       | app-server 开发者指令、进程级 Skill 根目录（通用内置 Skill + `ramulus-env` + 含 `SKILL.md` 与 `references/*.md` 的用户 Skill）以及暂存的 `agents/*.toml` 子代理                                                | app-server thread 配置                                  |
| Claude Code | 追加提示词文件、包含原生 Skill 的附加目录（通用内置 Skill + `ramulus-env` + 含 `SKILL.md` 与 `references/*.md` 的用户 Skill）以及暂存的 `.claude/agents/*.md` 子代理                                           | 附加 MCP 配置（配合 `--settings` 工具拒绝规则）         |
| OpenCode    | 进程配置（`OPENCODE_CONFIG_CONTENT`），包含指令文件、Skill 根目录（通用内置 Skill + `ramulus-env` + 含 `SKILL.md` 与 `references/*.md` 的用户 Skill）及内联 `agent` 子代理                                      | ACP 会话 MCP 服务器                                     |
| Gemini CLI  | Agent 私有 Gemini 主目录视图中的扩展（通用内置 Skill + `ramulus-env` + 含 `SKILL.md` 与 `references/*.md` 的用户 Skill）以及 `.gemini/agents/*.md` 子代理                                                      | ACP 会话 MCP 服务器                                     |
| Pi          | 追加提示词文件与显式 Skill 文件（`--skill <ramulus-env>` 索引加上每个通用内置 Skill 的一个直接 `--skill` 路径，再加用户路由器/直连/桩参数）                                  | 使用内置 MCP 注册 API 的 Pi 会话扩展                    |
| Generic ACP | 暂存目录（`ramulus-env` + 用户 Skill），通过 `--plugin-dir` + `--append-system-prompt`（`qoder`、`codebuddy`）、`--append-system-prompt` + `--skill`（`omp`）、`--add-dir` `.github/skills` 与 `.github/agents`（`copilot`）、ACP v1 `systemPrompt`（声明支持时）、`_meta.antigravity.systemPrompt.append`（`agy`）、`_meta.rules`（`grok`），或首轮 `<ramulus-library-context>` + 压缩后提醒（`prompt-fallback`）传递 | ACP 会话 MCP 服务器（按声明的 `mcpCapabilities` 门控） |

MCP 支持 stdio、Streamable HTTP 与旧版 SSE（支持可选自定义请求头、`startupTimeoutSec` 与 `disabledTools`）。Library 仅保存环境变量名或 Vault 凭据 ID，由 Agent 在启动时解析或接收对应值。

**双路由器 Skill 暂存（`src/internal/skill-router.ts`、`src/internal/library.ts`）：** `stageLibrary()` 会将 `library.skills` 严格划分为内置系统 Skill（`source === "builtin"`）与用户 Library/Profile/Suite Skill（`source !== "builtin"`）：

- **原生 Skill 发现与备用索引** — `stageSystemSkillRouter` 将完整指南保存在 `<skillsRoot>/ramulus-env/.skills/<name>/`。`stageLibrary` 在原生根目录下为每个通用指南创建链接，不支持链接时复制文件。各 Agent 可复用按内容摘要索引的缓存。索引描述最多 1024 个 UTF-8 字节。没有生效的内置 Skill 时移除索引。不生成系统斜杠命令占位文件。 Codex、Claude Code、Gemini、OpenCode、Kilo、Copilot、Qoder 和 CodeBuddy 使用进程私有的 Skill 根目录。Pi 的 `--skill` 指向文件，Oh My Pi 的 `--skill=` 指向目录。仅支持提示词的 ACP 在首次提示和压缩后收到精简名录和 `.skills/<name>/SKILL.md` 入口。保留的 `@ramulus/engine` 通过 `load_skill` 按需读取。
- **可选的用户 Library Skill 路由器（`SKILL_ROUTER_NAME = "ramulus-skills"`）：** 由 `library.skillRouter?.enabled` 独立控制，`stageSkillsWithRouter` 会将可路由的用户 Skill 折叠到 `<skillsRoot>/ramulus-skills/`（采用 `.skills/<slug>` 存储，并可为 Claude Code、Codex `agents/openai.yaml`、Pi 与 DeepSeek Harness 生成 `disable-model-invocation: true` 斜杠桩）。
- **Generic ACP 压缩后提醒（`src/acp.ts`）：** 不具备原生系统提示词追加能力的 Generic ACP 执行器会在第 1 轮收到 `<ramulus-library-context>`，以紧凑单行方式列出 `ramulus-env` 及用户 Skill；每当会话发出 `compaction_update` 时，适配器会为下一轮提示词重新装填一条精简的 L0 + `ramulus-env` 提醒（`buildGenericAcpCompactionReminder`），确保长对话压缩后仍保有 Ramulus 环境感知。

`src/native-sync-spec.ts` 与 `src/internal/subagents.ts` 为全部 21 个外部 Agent 声明了原生配置目标与子代理格式，供 Host 的可选 Native Sync 引擎使用。

| Agent            | 原生命令 Hook 事件                                                                                                                                                     | 注册方式                                                    |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| Codex            | `PreToolUse`、`PostToolUse`、`UserPromptSubmit`、`Stop`、`SessionStart`、`PermissionRequest`                                                                           | app-server 启动定义以及匹配处理程序指纹的按线程信任授权     |
| Claude Code      | `PreToolUse`、`PostToolUse`、`UserPromptSubmit`、`Stop`、`SessionStart`                                                                                                | 按 Agent 生成的 `--settings` 文件                           |
| Gemini CLI       | `AfterAgent`                                                                                                                                                           | Agent 私有 Gemini 主目录视图中的扩展 `hooks/hooks.json`     |
| Grok Build / Agy | `PreToolUse`、`PostToolUse`、`UserPromptSubmit`、`Stop`、`SessionStart`（`grok`）/ `PreToolUse`、`PostToolUse`、`PreInvocation`、`Stop`、`SessionStart`（`agy`）       | 会话级 `--plugin-dir`（`grok`）/ 隔离 `--gemini-dir` 覆层（`agy`）+ 可选开启的 Host Native Sync Hook 配置 |
| Factory Droid | `PreToolUse`、`PostToolUse`、`UserPromptSubmit`、`SessionStart`、`Stop` | 与当前网关配置合并的私有 `--settings` 文件 |
| OpenCode、Pi     | 不可用                                                                                                                                                                 | 其插件接口暴露的是编程式回调                                |

Gemini CLI 的 ACP 路径会派发 `AfterAgent` 并使用自身的工具执行路径。Workbench 会按各 Agent 集成实际支持的能力展示可用事件。工具匹配器接受精确名称，其中 `Shell` 会映射到执行器的原生 Shell 工具。适配器会将秒级超时转换为目标运行时的单位。Hook 命令接收对应运行时的原生负载，并遵循其输出与权限规则。Gemini CLI 读取命令时会应用自身的扩展变量替换。

## 声明式注册表与原生全局优先软件管理

`src/registry.ts` 按规范展示顺序（`codex`、`claude`、`agy`、`pi`、`opencode`、`gemini`、`grok`、`copilot`、`kiro`、`kimi`、`codebuddy`、`hermes`、`cline`、`omp`、`goose`、`devin`、`qoder`、`deepseek-harness`、`kilo`、`factory-droid`、`minimax-code`，与 `packages/core/src/agent-manifest.ts` 中的 `EXECUTOR_DISPLAY_ORDER` 一致；`packages/engine` 中的内置 `ramulus` Harness 当前已从产品表面断开）为全部 21 个内置外部 Agent 适配器定义声明式 `AgentManifest` 条目：分类、原生配置文件、登录方式、配置隔离环境变量（`KIRO_HOME`、`KIMI_CODE_HOME`、`CODEBUDDY_CONFIG_DIR`、`HERMES_HOME` 等），以及原生安装/升级配方。允许执行的认证 PTY 命令白名单位于 `apps/host/src/application/agents/auth-service.ts`。

`src/software/` 实现了来源探测（`provenance.ts`）、声明式安装/升级/卸载/版本检查配方（`recipes.ts`）以及白名单进程运行器（`runner.ts`，`shell: false`、脱敏日志尾部、中止与进程组回收）。安装默认走官方全局渠道（`native_default`：Homebrew / 全局 npm / 官方安装器）；升级沿已探测的来源原地执行。Kilo 和 Factory Droid 还支持从官方 npm 包锁定的依赖中选择对应平台的发行包，校验后安装，无需运行安装后脚本。MiniMax Code 通过官方 npm 安装流程准备原生 SQLite 依赖。沙箱化的 `ramulus_managed` 发行版（`src/managed-binary.ts`）仍保留用于原子切换与版本回滚。二进制解析器按以下顺序查找：显式覆盖（`RAMULUS_AGENT_<ID>_BIN`）、托管版本选择、PATH 与用户的 `.local/bin`。参见 [CLI 命令](../../apps/cli/README.zh-CN.md)。

有专用版本源时，按实际安装渠道检查版本，覆盖 Homebrew 的公式和桶、npm 包以及 Antigravity、Devin、Kimi Code 和 Kiro 的原生版本源。运行器使用各 CLI 支持的非交互参数。读取版本或安装脚本遇到临时网络错误时，会在时限内重试一次。首次用 npm 安装时，可按需切换至用户目录和官方源，两种回退可以任意顺序组合。升级保留原安装目录。换用其他包管理器前会先检查命令是否已经安装。

安装或升级 Oh My Pi 的 npm 包之前，运行器会核对目标版本的最低 Bun 要求和 PATH 中首先命中的 Bun 版本。在 Linux 的 PRoot 环境中，运行器为 OpenCode 和 Claude Code 的 npm 安装后脚本临时加载兼容代码，触发脚本自身的文件复制逻辑。这样既能保持启动程序可用，也能让 npm 在升级时移除旧的可执行文件。

## 会话行为

当原生模型目录支持已配置的推理档位时，Claude Code 和 OpenCode 会通过 `nativeDefaultEffort` 报告该档位。用户的显式选择优先。若 OpenCode 只报告通用的 `default` 变体，适配器会按顺序读取所配置模型的变体后缀、推理选项或旧版默认变体，并通过 ACP 选择匹配的档位。清除手动选择后会恢复原生默认值，用户配置文件保持不变。Pi 以 RPC 返回的实际状态为准，只有模型的 `thinkingLevelMap` 支持时才会提供 `xhigh` 或 `max`。

标准实时协同可向当前原生回合发送受保护的观察。Codex 使用带预期回合标识和唯一客户端标识的 `turn/steer`，收到匹配的根消息后才允许继续发送。旧版服务端可以通过唯一文本标记回传。Pi 使用 RPC `steer`，在根级 `message_start` 中匹配标记。图片因工具运行而等待时，Pi 为操作结果额外预留一个位置。只有取消整个回合时才会清除 Pi 待处理的引导消息。两个适配器都保留原生队列设置，观察更新不会被计为操作者改口。图片以内嵌方式传输，可能出现在原生历史中。

实时协同中改口时，Codex 通过 `turn/steer` 的 `clientUserMessageId` 传递 Host 消息标识。原生用户消息出现 `clientId` 字段后，即便首条消息的值为空，会话也会声明 `expectsSteerEcho`。旧版服务端省略此字段时，仍沿用原生确认机制。适配器等待同一线程和回合中匹配的 `userMessage.clientId`，再等新的助手消息开始。输入匹配时适配器会立即发出 `turn.steerEcho`，无须等待追加指令调用返回。只有新的助手消息能携带 `afterInputId`。再次改口会重置关联。普通追加指令不发送此标识。 若发送操作者修订前已无活动回合，或服务器明确返回“no active turn to steer”，Codex 可通过 `onTurnUnavailable` 通知主机，调用仍会失败。传输失败和其他 RPC 错误均不会触发此通知。

适配器通过 `tasks.updated` 上报所属原生会话的活跃作业。子 Agent 保留独立生命周期。工具返回、命令耗时和回合结束都不能证明进程的执行结果。

- 在 `exec_command` 等待结果期间，Codex 也会列出前台进程。适配器等到后续终端交互或发起命令的回合结束，再通过 `thread/backgroundTerminals/list` 同时核对调用 ID 和进程 ID。恢复空闲会话时可直接恢复仍在运行的终端。没有后续交互的后台进程可能到回合结束后才会显示。
- Claude Code 只在收到明确的后台标志、转入后台的事件或 `background_tasks_changed` 快照后，才上报根会话的 Bash 作业。存在运行 ID 时按运行 ID 匹配，排除前台命令与系统维护任务。
- Grok Build 跨回合跟踪原生 Bash 任务通知，在恢复会话或收到截断快照时通过 `_x.ai/task/list` 核对任务。Antigravity 将会话记录中运行中的根命令与原生任务 ID 和系统结束消息关联。无法唯一匹配命令时省略来源链接。
- Kimi Code 将主 Agent 原生日志中的后台进程启动与结束事件关联到当前连接的 ACP 调用。适配器核对索引中的会话和工作区，忽略未匹配的历史记录。
- 对于支持的本地 Hermes 网关，适配器读取原生运行进程记录，核实宿主机上的活跃进程属于该网关和根会话。Hermes 提供进程启动时间和 Linux PID 命名空间时会一并核对。仅在有活跃作业时持续复核，无法验证归属时撤下任务。
- Oh My Pi 使用 Bash 和 Eval 作业事件及快照。OpenCode、Kilo 和 MiniMax Code 在对应 ACP 版本提供结构化后台进程结果时接入。OpenCode 忽略同一 Shell ID 结束后迟到的运行状态。这些结果仅在当前回合内有效。适配器在回合结束时撤下任务，不推断执行成功。

工作区会话发现从 Kilo、MiniMax Code、Cline 的 SQLite 数据库及 Gemini CLI、CodeBuddy 的会话文件读取元数据。当 SQLite 很快返回繁忙或锁定错误时，适配器会以只读方式重试一次。若争用持续，则返回可重试错误，避免再启动一个 CLI。旧版数据库结构仍可回退到 ACP。回放和恢复仍由原生协议处理。支持改名的 Cline 版本通过 `history --json update` 回写显式标题。用量扫描新增 Kilo、MiniMax Code、Factory Droid 和 CodeBuddy，Host 根据已跟踪会话对原生记录去重。

Codex 手动与自动压缩均从 `thread/tokenUsage/updated` 读取重新计算的窗口用量。输入和输出均为零时，`last.totalTokens` 给出窗口用量，累计值可能保持不变。适配器将生成摘要的请求消耗与压缩后的窗口用量分开处理。

Codex 将每次新的模型调用计入当前轮次，忽略重复上报的线程累计值。Claude 优先采用最终结果中的整轮用量。两者的输入均包含缓存读取与写入，最近一次请求的用量另用于计算上下文占用。

Codex 以原生线程 ID 标识子任务。如果线程 ID 延迟返回，适配器会按调用 ID 暂存创建时的指令和模型，收到线程 ID 后再关联。等待、列举和关闭操作不会创建子任务或更改其名称。即使追加指令的回执包含上一次的结果，子任务也会保留原标题并单独记录新指令。

当 ACP 同时提供启动调用和子会话时，后续消息按会话 ID 归属。如果内容先以调用 ID 到达，Host 会沿用原来的卡片和会话。元数据更新和迟到的 Pi 消息结束通知不会启动新回合。Claude Code 只在同一父级下存在唯一匹配的活跃启动调用时补全缺失的工具 ID。相同任务并发时，适配器会等待明确的关联信息。

当 Host 事件队列达到高水位线时，原生适配器会暂停 stdout 或 ACP 输入流，并在队列排空后恢复。Codex 在子代理没有实时事件时会使用分页子回合读取，并在同一父会话的所有子代理之间共享两个读取槽位。Antigravity（`agy`）异步启动 `invoke_subagent` 且不会通过 ACP 流式推送子步骤；`AgySubagentTracker`（`src/internal/agy-subagents.ts`）通过父会话的 `transcript_full.jsonl` / `transcript.jsonl` 将父级 `invoke_subagent` 启动关联到子 `conversationId`，并增量追踪每个子对话记录（推理、工具调用、差异、计划、嵌套子代理、后台任务以及发回父级的 `send_message` 报告），同时具备有界的回合结束前排空与清理机制。

原生目录同时返回 `priority` 和 `fast` 时，适配器只提供一个 `supportsFast` 标志。仅由适配器把 `fast` 转为原生请求格式。运行中的 Codex 会话关闭加速时，会发送一次 `default`。

- Codex 使用 `commandActions`（`read`、`search`、`listFiles`）与严格保守的只读 Shell 分类器对 `commandExecution` 归类，使纯文件读取、目录列举和搜索以 `read`/`search` 和规范化路径位置呈现，而非笼统归为 `execute`；联网活动按完成条目定型（`openPage` → `fetch`，搜索/页内查找 → `search`）；同时原生映射 `serviceTiers` / `additionalSpeedTiers`、`item/plan/delta`、`agentMessage.questions`、`imageGeneration`、`item/mcpToolCall/progress`、`item/fileChange/outputDelta`、`item/reasoning/summaryPartAdded`、`model/rerouted` 与 `applyNetworkPolicyAmendment`。
- ACP 会话声明 `plan`（`plan_update`/`plan_removed`）、`elicitation`（会话级与请求级）与 `subagents`；按服务端能力透传 `sessionCapabilities.systemPrompt`、`additionalDirectories`、`session/close`、`promptCapabilities.embeddedContext`（`resource` 块）与 `mcpCapabilities`；在 `tool_call_update` 中流式转发增量 `outputDelta` 与细化的 `toolKind`/`locations`；并在 `current_mode_update`/`config_option_update` 时向 Host 发出 `session.mode`/`session.model` 同步事件。
- **单会话单进程。** 每个会话独占一个长生命周期 CLI 进程（五种协议都在单一连接上承载多轮对话）。对于 Claude Code，这能在多轮之间保持原生会话、提示词缓存和会话级权限规则处于热态；若按回合重启进程，每次都需重新加载会话并丢失“本次会话允许”的授权。
- **进程组管理。** 在 Unix 上 CLI 运行于独立进程组。`close()` 会发送 SIGTERM，若 2 秒后进程仍存活则发送 SIGKILL。CLI 退出时，适配器会终止其进程组中的其余成员，使继承的管道得以关闭。Host 的 `exit` 钩子也会清理仍在追踪中的进程组。协议探测复用相同的清理逻辑。
- **原生 ID。** 一旦 `start()`/`resume()` 完成，`nativeRef()` 即返回原生 ID（Codex thread ID、Claude session UUID、ACP `sessionId`、Pi `sessionId`）；当该 ID 首次确定或变化时会发出 `session.ref`。
- **回合契约。** 每个回合都以且仅以一个 `turn.done` 或一个 `error` 结束（失败回合始终发出结构化 `error` 事件，包含 `code`、已脱敏的清晰 `message`、`retryable`，以及可选的 `detail`、`nativeCode` 与 `retryAfterSec`）。回合中非致命的重试提示与运行时警告通过 `status.notice`（`level: "retry" | "warning" | "info"`）发出。回合进行中若进程退出或 ACP 连接断开，会产生一个 `transport_lost` 错误并结束事件流；若发生在空闲时则直接结束事件流。所有未决请求都会通过 `request.cancelled` 撤回。
- **类型化错误。** 启动（`start()`/`resume()`）与回合执行阶段均通过 `@ramulus/core` 的统一错误分类器将失败归类为规范的 `AgentErrorCode` 值：`auth_required`、`billing_required`、`rate_limited`、`overloaded`、`context_overflow`、`model_unavailable`、`session_expired`、`content_filtered`、`invalid_request`、`network_error`、`library_configuration`、`start_failed`、`transport_lost`、`protocol_error`、`unsupported` 与 `internal`。适配器会解包嵌套的 JSON/RPC 错误信封（包括 ACP 对象型 `RequestError.data`）、剥离 ANSI 转义序列，并对 `message` 与 `detail` 进行凭据脱敏。
- **文本键。** `text.*`/`reasoning.*` 的键在单个流式条目内保持稳定：Codex 使用 item ID，Claude 使用 `<message id>:<content index>`，ACP 使用 `messageId` 或按段生成的键，Pi 使用 `<turn>:<message>:<content index>`。
- **输入处理。** 适配器会将 `TurnInput.text` 与非图片附件摘要组合（`composeTurnText`），以原生方式发送多模态附件（Codex 使用 `localImage`，Claude Code 使用 `image` 与 PDF `document` 块，支持时 ACP 使用 `image` 与 `resource` 内容块，Pi 使用图片附件），并为 Codex 斜杠调用的 Skill 发送结构化的 `UserInput.skill` 输入。文件引用表现为 `@path` 或带引号的 `@"path with spaces"`；Host 也会保留其结构化元数据供 Workbench 文件查看器使用。
- **操作确认。** Pi 和 Codex 连续观察时本地执行的语音动作，以及 Pi 本地执行的键入动作，可携带一次性 `openingReceipt` 回调。如果主机回执与受保护的结果图已就绪，适配器会将它们追加到首次请求，省去一次排队更新。对于连续观察时由主机本地执行的语音动作，主机将原图保留在历史记录里，发送给模型的指令和相应改口中均不附带动作前的原图。原生计划和首次请求的回执互斥。
- **Pi 实时计划。** 在符合条件且权限为 `auto` 的标准实时操作回合中，私有 RPC 扩展通常提供一次 `ramulus_live_plan` 调用。只有主助手可以在参数生成期间提前等待首个控件。Pi 推理时命令行可预加载，标准输入保持为空。原生参数校验和权限钩子通过后，`execute` 才会写入步骤。扩展可把有标记的受保护 RPC 画面随工具结果返回，用户纠正仍走原生队列。改口、取消、进程退出或回合结束会撤销绑定，其他回合保留原来的工具集。 下一步按名称等待控件时，Pi 可在输入期间用当前图像模型发起一次独立的定位请求，禁用工具。这会增加模型用量。结果匹配可提前唤醒控件查询。目标改变、用户改口或取消时建议失效。预测不会改变已提交的步骤。
- **Pi 观察顺序。** 工具调用前已进入原生队列的被动画面，可能在工具回执之后才交付。若仍有消息排队，Pi 最多等 240 毫秒让待核实的输入回执附上新图，通常只等 80 毫秒。若成功回执已经包含同一窗口的紧接下一帧，且后面正好是原被动画面，适配器核对调用、文字和图像后，从本轮模型上下文中省略这张旧图。保留 Pi 原始历史、用户消息和人工操作。
- **Pi 双按钮操作。** `upcomingWait` 同时给出两个索引时，本回合改用 `ramulus_live_click_wait_click`，参数只含两个有序的按钮名称。Pi 可与主请求同时启动禁用工具的定位请求，即使之后助手只回复文字也要计入这次请求。完整的参数对象一次展开为点击、等待第二个按钮启用（最多五秒）和再次点击。适配器核对流式调用、最终消息、权限钩子处理后的参数、受保护视图和模型身份后，才将步骤写入命令行。第二次点击发出后，工具最多等候 500 毫秒，以便附上该点击的受保护回执画面。输入期间的画面仍立即送给 Pi。用户改口会结束等待，指令仍进入原生队列。
- **Pi 提前定位等待目标。** 收到 `upcomingWait` 后，Pi 核对发出的请求中最后一条用户消息的绑定图像与控件视图。只有等待目标索引时，等主模型开始生成 `ramulus_live_plan` 参数，再请同一模型定位一个中心点。纯文字回复不产生额外请求。若获批的三步计划匹配指定的等待目标，且两个按钮各自唯一，完整计划保留用户指定的等待上限，第二次点击后也可用最多 500 毫秒合并受保护的回执画面。窗口变化、画面或输入编号倒退、用户改口都会结束等待。两次点击均无需等待图像定位完成。只有摘要时，Pi 将视图保留在内存中，等待原生工具获批。只在获批的计划先点击已启用的按钮、等待另一枚未启用的按钮、再点击第二枚按钮，且两个名称各自唯一时，才在提交计划的同时启动定位。定位请求禁用工具，限时八秒，不重试。回答最多保留五秒，取消或回合结束时立即作废。已完成的用量单独记录。计划匹配且新画面确认同一按钮仍未启用后，才可向主机提示。控件信息缺失或输入期间采集的画面晚到时，须等待匹配的回执。目标变化、人工介入或画面序列断开会使提示失效。该回合已启动此请求时，不再另发输入期间的定位请求。
- **Pi 依次指向。** 只移动指针的 `ramulus_live_point` 和 `ramulus_live_plan` 每轮二选一。对二至八个明确目标，Pi 向同一图像模型发起一次禁用工具和重试的图像定位请求。通常在原生 `execute` 中启动。有 `upcomingPoints` 时，可在规划期间核实出站请求中的图像和按钮列表后提前启动。若短名称按钮组成完整的矩形阵列，定位结果须逐行精确匹配行号、列号和名称。其他绑定列表按行返回全图千分比整数坐标 X,Y。预测点与目标按钮的归一化距离不得超过 0.04，且必须比其他已投影的按钮更靠近目标。通过复核后，发送方使用受保护的精确中心。未绑定的描述继续使用归一化 JSON 坐标对。只有原生调用获批，且名称、顺序、模型和画面均吻合，才能开始下发移动。执行前若已核实完整列表，所有移动通过同一个主机计划提交。列表仍在生成时，匹配的工具调用开始生成时可额外预热一个标准输入为空的命令行进程。唯一的发送方收到首批回执后才能提交第二批动作。改口或回合结束会清理未使用的进程。
- **已绑定的指向请求。** 主机将操作列表与窗口图片绑定后，Pi 的 Live 工具只提供依次指向。图片缺失或不匹配时，两条 Live 路径都不可用。扩展保留其他工具、原生审批和原始历史。较长阵列按升序列出合法首格，不泄露请求顺序。同一运行、会话、目标、显示器和几何版本下，前后帧衔接且图片完全相同时，连续两条用户消息可在出站请求中共用一张图。保留之前的文字，并从两个视图中去掉相同控件的中心坐标。
- **流式阵列。** 对已绑定的六个或八个矩形阵列按钮，只要求提供 `startCell`。两位数字分别代表用户所列首个目标的行、列，均从 1 开始。批准该调用表示按用户绑定的顺序执行整组移动。只有首格完全匹配时才能在独立定位前执行第一步，后续每次移动都需要各自通过校验的定位行，最后一步还需核实最终回复。此字段不可与任何其他字段混用。 精确匹配阵列后，Pi 只在本次出站工具定义中提供适用的参数，不修改原生注册内容或其他工具。
- **阵列顺序。** 对已绑定的完整矩形阵列，主规划可仅提供 `cells`，按用户指定的顺序为每个按钮提供两位行列号，用单个空格分隔。行和列均从 1 开始。使用名称时省略此字段。原始参数全文、最终调用和获批输入须一致，并逐项精确匹配受保护的全部格子。出现额外字段、重复键、格子不符或模型、画面、几何变化时拒绝。独立定位滞后时，依据已核实的顺序，收到前一步回执后可逐个下发非末次移动。末步仍须等待全部独立定位核实成功。定位失败会停止尚未下发的动作。
- **首次移动。** 对已绑定的按钮列表，扩展先核实原始用户投影，再从发给规划模型的副本中去掉中心坐标。可选的 `first` 字段用整数百分比 `X%,Y%` 表示首个中心。流式参数、最终调用和获批执行的参数必须一致。独立定位尚未确认首行时，若首点唯一匹配且在同样的误差范围内，可先移动一次。最近按钮正确但偏差超限时，等待独立定位。格式错误、目标冲突或匹配不唯一会终止执行。独立定位仍须核实包含首点的完整序列。发送方收到回执后才推进，绝不重复移动。
- **指向回执。** 一个发送方等上一批回执后合并新完成的坐标行，每批使用不同的计划编号。按未绑定的视觉描述定位时，获批的工具可以在等待首个坐标期间启动第二个命令行进程，保持标准输入为空。较长的列表仍在生成且有一批动作在执行时，Pi 可为后续批次再启动一个空闲进程。等待输入的进程最多两个。只有发送方收到前一批回执后才能写入动作，回合结束时关闭未使用的进程。分片缺少模型标识时，仅凭定位结果只能提前下发首个坐标。最后一步须等模型正常结束且全文与分片一致。八秒预算限制定位生成，正常结束后的移动仍受原画面有效期约束。收到中断、异常或不确定结果时丢弃未发动作。最后一批回执到达后，Pi 最多等 500 毫秒，将图像未变、智能体移动次数和位置吻合的受保护画面附在工具结果中。图像或控件变化、人工操作及未匹配的回执仍走原有引导队列。已发送的移动仍需独立核实效果。
- **Pi 结果汇报。** 对已绑定的按钮列表或明确的点击、等待、再点击序列，Pi 在 OpenAI Responses 和 Chat Completions 传输上，仅对匹配的工具结果和紧随其后的受保护观察请求 `tool_choice: "none"`。新指令到来时立即取消该选择。其他工具和后续回合保留原有设置。
- **原生默认值。** Codex 探测时结合 `config/read` 返回的模型和推理档位修正目录推荐值。配置的模型不在目录中时，不会选中其他模型。
- **实时推理强度。** 当 Codex 声明支持 `step_model_switching` 且用户未禁用时，适配器为该会话启用此功能，并通过 `turn/settings/update` 更新后续步骤。已经开始的推理沿用原档位。若探测超时，下次调整的强度将在下一轮开始时生效，届时适配器会恢复同一原生会话并重新探测。用户明确禁用或原生端不支持该方法时不会触发此类重试。
- **模型选择。** Codex 在新建或恢复会话、开始轮次和运行中调整推理强度时，按所选模型声明的档位处理。若无法获取目录，或目录未列出所选路由或其支持的档位，适配器会原样发送显式选择的 `max`、`ultra` 等档位。若模型明确声明档位列表为空，则不覆盖推理强度。查询失败后，下次修改模型或推理强度时会重试。Claude Code 在首次发送消息前按模型声明的档位校准启动参数。Pi 在覆盖强度前读取模型的思考档位，恢复会话时也会检查配置中的默认值。ACP 适配器支持独立思考选项、与 Fast 合并的档位和成对的思考模型。Claude Code 和 Pi 可以在同一轮的步骤之间切换档位。OpenCode、Grok Build、GitHub Copilot、CodeBuddy、Goose 和 DeepSeek Harness 可通过原生 ACP 选项实现相同行为。其他 ACP 适配器在发送下一条消息前应用调整。只有在同一轮后续模型请求中确认新档位后，才能启用 `liveEffort`。需要更改启动参数时，适配器会恢复同一原生会话。
- **推理强度回报。** Codex、Claude Code、Pi 和 ACP 提供每次发送时的配置档位。Pi 和 ACP 还会在原生端提供设置回读时记录该值。缺少能力声明时保留显式偏好。模型声明的上限可以降低本次下发的档位，用户偏好保持不变。`auto/name` 等网关组与 `name` 等直连模型分别匹配。
- **ACP 思考强度。** 可用选项取决于 CLI 版本、账号和模型。自定义 Agent 可以单独提供思考开关，无需提供模型选择器。模型系列缺少独立的强度开关时，Ramulus 仅选择原生 Agent 列出的变体。后台探测会在原生端确认选中模型后再缓存档位。用户明确选择了提供商和模型时，Ramulus 会在启动 Copilot 时传入这项选择。Oh My Pi 有时确认了调整，推理时却仍沿用旧档位。因此在 CLI 支持恢复时，Host 会在下一条消息前恢复原会话。

## 权限模式

Codex 和 Claude Code 使用 `requiresUserInput` 标记 MCP 的交互确认。即使原生提示只提供一个接受按钮，也需要用户本人确认已完成外部操作。

输入框中的权限选择器（始终询问 `ask` / 自动判断 `auto` / 完全访问 `full`）用于选择 Agent 自身的模式。`capabilities().permissionModes` 仅列出该 Agent 原生可表达的模式；`start()` 对其他模式会以 `unsupported` 拒绝。只有当用户显式选择了 `full` 时才会传递绕过确认的设置。

| Ramulus         | Codex（审批预设）                                               | Claude Code（`--permission-mode`） | Gemini CLI（`session/set_mode`） | OpenCode（`OPENCODE_CONFIG_CONTENT`） | Pi                   |
| --------------- | --------------------------------------------------------------- | ---------------------------------- | -------------------------------- | ------------------------------------- | -------------------- |
| `ask` 始终询问  | "Read Only"：`approvalPolicy: on-request`、`sandbox: read-only` | `manual`（控制面：`default`）      | `default`                        | `permission: "ask"`                   | —                    |
| `auto` 自动判断 | "Default"：`on-request`、`workspace-write`                      | `auto`                             | `autoEdit`                       | 原生配置（不覆盖）                    | 遵循其自身规则与扩展 |
| `full` 完全访问 | "Full Access"：`never`、`danger-full-access`                    | `bypassPermissions`                | `yolo`                           | `permission: "allow"`                 | —                    |

- Codex：在 `thread/start`/`thread/resume` 时应用；`setPermissionMode` 会在下一次 `turn/start` 时发送对应的 `approvalPolicy`/`sandboxPolicy` 覆盖（Codex 会将其作用于该回合及后续回合）。
- Claude Code：通过启动标志传递；`setPermissionMode` 发送 `control_request` `set_permission_mode`。
- ACP `session/set_mode`（`gemini`、`goose`、`qoder`、`devin`、`kimi`、`hermes`，以及 `agy`/`kiro`/`codebuddy` 的 `ask`/`auto` 与在线 `full` 回退）：若当前模式不一致，则在 `session/new`/`resume`/`load` 之后应用，并通过 `setPermissionMode` 在线切换。若 Agent 未声明该模式则以 `unsupported` 失败。
  - 注意：Goose 的 `auto` 表示“自动批准工具调用”（对应 `full`），`smart_approve` 映射到 `auto`，`approve` 映射到 `ask`。Devin 原生提供全部四档模式（`plan` → `read-only`、`ask` → `ask`、`smart`/`accept-edits` → `auto`、`bypass` → `full`）。
- ACP `session/set_config_option`（`copilot`、`cline`、`opencode`）：Copilot 通过 `allow_all`（`off` / `auto` / `on`）在线应用，Cline 将 `modes`（`plan`/`act`）与布尔项 `auto_approve`（`false`/`true`）联动在线应用，OpenCode 通过 `mode`（`plan`/`build`）配置项配合 `OPENCODE_CONFIG_CONTENT.permission` 应用。
- ACP 启动期覆盖（`opencode`、`omp`、`deepseek-harness`、`grok` 的 `ask`/`auto`/`full` 会话 `_meta`，以及 `agy`/`kiro`/`codebuddy` 的 `full`）：通过进程启动标志、环境变量覆盖或会话 `_meta` 应用（`OPENCODE_CONFIG_CONTENT.permission`、`--approval-mode` 配合 `omp` 在线 `plan`/`default`、`DSH_PERMISSION_MODE`、`grok` 的 `_meta.autoMode`/`_meta.yoloMode`、`agy`/`codebuddy` 的 `--dangerously-skip-permissions`、`kiro` 的 `--trust-all-tools`）。当两个档位共享完全相同的启动参数（例如 `omp`、`opencode` 与 `deepseek-harness` 的 `read-only` 与 `ask`）或 `agy`/`kiro`/`codebuddy` 声明了匹配的在线 `full` 模式时，`setPermissionMode` 会直接在线切换而不重启；否则在跨启动配置切换时返回 `false`，由 Host 回收空闲进程并干净地恢复同一原生会话。
- Pi 自身没有权限系统；扩展可通过扩展 UI 的 `confirm` 发起确认。因此只提供 `auto`。

## 能力矩阵

Codex 将 `thread/goal/get`、`set`（含保留状态的 `edit`）、`clear` 和两种变更通知映射为[会话目标](../../docs/zh-CN/architecture/native-capabilities.md#会话目标)。Pi（`@schovest/pi-goal`）与具备结构化目标状态回传的 ACP 运行时（`grok` 的 `_x.ai/session/update` `goal_updated`、`codebuddy` 的 `goalSnapshotReplay` 与 `session_info_update` `_meta["codebuddy.ai/goal*"]`，以及 `devin` 的 `_meta["cognition.ai/goal"]`）会将原生 `NativeGoal` 快照与按动作声明的 `controls` 投影到工作台，并通过各自 RPC / ACP 原生执行受支持的 `updateGoal` 操作。其余通过 Claude Code 与 ACP 发现的命令式目标（`/goal`、`/autopilot`、Goose `/grind`）沿原生提示词通道发送，各运行时自行定义可用操作与扩展。

Codex 在确认暂停或继续时，可能同时上报旧状态下的用量。若命令执行期间收到的状态更新与回执冲突，适配器会回读一次当前目标。回读期间仍会接收原生回合的启动通知，不会重放命令或额外发送提示。

Pi 从 `get_entries` 的当前分支读取 `@schovest/pi-goal` 状态，并在 Pi 保存新会话文件后才发布会话引用。Claude Code 将已确认的任务工具结果投影为计划。ACP 区分明确的空目录、认证失败与超时。Hermes 1.0.2 网关的编辑器菜单缺少 `/goal` 时，适配器会按已验证的特征补录该入口。

|                     | codex                                                  | claude                                               | opencode                                                               | gemini                                    | pi                              |
| ------------------- | ------------------------------------------------------ | ---------------------------------------------------- | ---------------------------------------------------------------------- | ----------------------------------------- | ------------------------------- |
| permissionRequests  | ✓                                                      | ✓                                                    | ✓                                                                      | ✓                                         | ✓（扩展 confirm）               |
| permissionModes     | read-only, ask, auto, full                             | read-only, ask, auto, full                           | read-only, ask, auto, full                                             | read-only, ask, auto, full                | read-only, auto                 |
| questions           | ✓ `item/tool/requestUserInput` + `agentMessage.questions` + MCP 表单采集          | ✓ `AskUserQuestion` + MCP 表单采集                   | ✓ ACP `elicitation/create`（声明时）；`agy` `interaction_`             | ✓ ACP `elicitation/create`（声明时）      | ✓ 扩展 select/input/editor      |
| plans               | ✓ `turn/plan/updated` + `item/plan/delta`              | ✓ `TodoWrite`、`Task*` 与 `ExitPlanMode`             | ✓ `plan` / `plan_update`                                               | ✓ `plan` / `plan_update`                  | —                               |
| cancel              | `turn/interrupt`                                       | `control_request` `interrupt`                        | `session/cancel`                                                       | `session/cancel`                          | `abort`                         |
| steer               | ✓ `turn/steer`                                         | —                                                    | —                                                                      | —                                         | ✓ `steer`                       |
| resume              | ✓ `thread/resume`                                      | ✓ `--resume`                                         | ✓ `session/resume`（或 `load`）                                        | ✓ `session/load`                          | ✓ `--session`                   |
| fork                | ✓ `thread/fork`                                        | ✓ `--resume --fork-session`                          | ✓ `session/fork`（支持时）                                             | ✓（支持时）                               | ✓ `fork`                        |
| compact             | ✓ `thread/compact/start`（等待完成）                   | ✓ `/compact`（等待压缩边界完成）                     | ✓ `/compact` / `/compress`（`opencode`、`agy`、`copilot`、`devin`、`kimi`、`goose`、`grok`、`hermes` 等） | —（除非声明支持） | ✓ `compact`（等待完成并更新用量） |
| attachments         | ✓ `localImage`                                         | ✓ `image` 与 PDF `document` 块                       | ✓ ACP `image` 与 `resource` 块（支持时）                               | ✓ ACP `image` 与 `resource` 块            | ✓ 图片附件                      |
| fastTier            | ✓ `serviceTier: "fast"`                                | ✓ `fastMode` 标志配置                                | ✓ `*-fast` / `speed` / `-highspeed`（声明支持时）                      | —（除非声明支持）                         | —                               |
| nativeSessions      | ✓ `thread/list` + `read`                               | ✓ `~/.claude/projects` JSONL                         | ✓ `session/list`（支持时）                                             | 本地会话元数据与 `session/load` | ✓ `~/.pi/agent/sessions`        |
| nativeTitles        | ✓ `thread.name` + `thread/name/updated` + `thread/sample` | ✓ `session_title_changed` + `generate_session_title` | ✓ `session_info_update` / `session/list` | —                                         | ✓ `get_state().sessionName`     |
| renameNativeSession | ✓ `thread/name/set`                                    | ✓ `control_request` `rename_session`                 | — | —                                         | ✓ `set_session_name`            |
| subagents           | ✓ `collabAgentToolCall` / 子线程                       | ✓ `Task` / `Agent` + `task_*` 流                     | ✓ `opencode/child-session` + ACP 流                                    | ✓ ACP / 工具调用                          | ✓ RPC `parentToolCallId` + 工具 |
| modelCatalog        | ✓ `model/list`                                         | ✓ `initialize` 控制响应                              | ✓ ACP 配置选项                                                         | ✓ ACP 模型状态                            | ✓ `get_available_models`        |

其他 ACP 适配器按协议或已安装的 CLI 提供原生改名。Devin 可声明 `_cognition.ai/session/rename`，Cline 3.0.76 及以上版本支持 `history update`。

### 原生请求映射

Codex 适配器通过 `config/read` 读取工作目录的有效配置。只有未设置 `features.default_mode_request_user_input` 时，才为当前线程启用普通模式下的提问。显式设置优先，读取失败时保留原生行为。异步工具取决于模型目录。Ramulus 不会改写目录，也不会从普通对话文本中推断问题。

Codex 声明 `skipPolicy: "individual"`。跳过的 RPC 问题按原标识返回 `{answers: []}`，全部跳过时也保留所有问题标识。对于 `agentMessage.questions`，Host 仅发送已作答的问题，全部跳过时不发送消息。其他适配器通过 `request` 声明整组跳过。Claude Code 拒绝本次 `AskUserQuestion`，保留当前回合。适配器按工具调用标识匹配随后的错误和拒绝记录，避免将用户主动跳过误报为失败。Pi 取消对话框，ACP 交互返回已取消的结果，MCP 或 ACP 表单请求发送 `action: "cancel"`。权限审批继续使用各自的原生选项。

| Agent  | 原生请求 → 事件                                                                                     | 选项（id → 原生回复）                                                                                                                                                                     |
| ------ | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Codex  | `item/commandExecution/requestApproval` → `permission.requested`                                    | `accept`、`acceptForSession`、`acceptWithExecpolicyAmendment`（提供时）、`decline`、`cancel` → `{decision}`                                                                               |
| Codex  | `item/fileChange/requestApproval`                                                                   | `accept`、`acceptForSession`、`decline`、`cancel` → `{decision}`                                                                                                                          |
| Codex  | `item/permissions/requestApproval`                                                                  | `turn`、`session` → `{permissions: requested, scope}`；`decline` → `{permissions: {}, scope: "turn"}`                                                                                     |
| Codex  | `mcpServer/elicitation/request` → `question.requested`（表单字段）或 `permission.requested`（URL / 无字段表单） | 将必填/选填表单字段解析为 `question.requested`（`{action, content}`）；URL 或无字段表单提供 `accept`（无必填字段）、`decline`、`cancel` → `{action, content, _meta}`                     |
| Codex  | `item/tool/requestUserInput` → `question.requested`                                                 | `{answers: {[id]: {answers: [...]}}}`                                                                                                                                                     |
| Codex | `agentMessage.questions` → `question.requested`（`mode: "message"`） | 选项和自由输入通过 `turn/steer` 或同一原生线程的下一次 `turn/start` 送达。 |
| Codex  | 针对仍未关闭请求的 `serverRequest/resolved` → `request.cancelled`                                   |                                                                                                                                                                                           |
| Claude | `control_request` `can_use_tool` → `permission.requested`                                           | `allow` → `{behavior:"allow", updatedInput}`；`allow_always`（仅在存在 `permission_suggestions` 时）→ `+updatedPermissions`；`deny` → `{behavior:"deny", message}`；`deny_interrupt` → `+interrupt: true` |
| Claude | 针对 `AskUserQuestion` 的 `can_use_tool` → `question.requested`                                     | `{behavior:"allow", updatedInput: {...input, answers: {[question]: "label, label"}}}`                                                                                                     |
| Claude | `control_cancel_request` → `request.cancelled`                                                      |                                                                                                                                                                                           |
| ACP    | `session/request_permission` → 携带 Agent 选项的 `permission.requested`                             | `{outcome: {outcome: "selected", optionId}}`。停止时回复 `{outcome: {outcome: "cancelled"}}`。`$/cancel_request` → `request.cancelled`                                                     |
| ACP    | `elicitation/create`（表单/URL）与 `agy` `interaction_` 请求 → `question.requested`                 | 表单/URL 响应（`{action, content}`）或所选 `optionId`（`agy`）；`elicitation/complete` / `$/cancel_request` → `request.cancelled`                                                           |
| Pi     | `extension_ui_request` `confirm` → `permission.requested`                                           | `confirm`/`reject` → `{confirmed}`                                                                                                                                                        |
| Pi     | `select` / `input` / `editor` → `question.requested`（问题 id 为 `value`）                          | `{value}` 或 `{cancelled: true}`。适配器会撤回超时请求。停止时先发送 `abort`，再以 `{cancelled: true}` 回复所有未决对话框，使 Pi 回到空闲态。                                              |

未知的服务端请求一律回复 JSON-RPC “method not found” 错误，绝不自动批准。

## Windows 启动与隔离

Windows 启动子进程前会重新检查临时目录。若 `TEMP`、`TMP` 或 `TMPDIR` 指定的目录已不存在，子进程会改用可写目录。父进程环境保持不变。

MCP 通过 Node 入口 `@ramulus/agents/launch` 复用 Windows 启动器处理逻辑。`preparePathSpawn` 按显式文件路径或传入的 PATH 查找命令，相对路径以调用方的工作目录为基准。找不到 Windows 启动器时返回 `null`。查找时不使用 Agent 专属覆盖配置或安装目录。其他平台原样传递命令和参数。

每个 Agent 依次检查显式路径或命令、已选托管版本、PATH、原始用户的安装目录（包括 npm 前缀、APPDATA 下的 npm、pnpm、WinGet 和用户级 bin）。显式覆盖无效时停止，并跳过 PATH 中单个不可访问的候选项。每个目录内先找 .exe 和 .com，再找 .cmd 和 .bat，最后检查无扩展入口。PATHEXT 只调整同类顺序。就绪结果的 binary 保留选中的启动器路径。

原生程序、显式 JS 文件、Node 脚本和可完整识别的 npm 转发模板直接接收参数数组。Node 转发优先使用同目录的 node.exe，其次使用 Host 运行时。Electron 先查 PATH 中的 node.exe，最后才以 Node 模式运行自身。带额外初始化的批处理交给系统 cmd.exe，关闭自动运行和延迟展开。参数包含引号、展开符、控制换行、重定向或管道等不安全字符时拒绝执行，请改选原生程序或 JS 入口。未知 POSIX 脚本无法在 Windows 直接运行。启动器不会在子进程失败后换一种方式重放命令。

Windows 目录先尝试联接，再尝试目录符号链接。内置 Skill 可从原始内容重新生成。文件符号链接受限时，Antigravity 设置只提取允许的提供方和主题。其他需要链接的临时普通文件可尝试同卷硬链接并核对文件标识。硬链接共享原文件，原地写入会影响源文件，原子替换后不会跟随，因此持久化 Library 禁用此回退。无法安全链接时停止，保留阶段和系统错误码。请检查权限、启用符号链接或将 TEMP 指向档案同卷的可写 NTFS 目录。不会复制凭据或退回默认账号。

## 发现探测（`probe()`）

Codex 将受管偏好设置同步失败归类为启动失败，并保留原始 RPC 错误码。ACP 刷新令牌时如有明确的网络故障，会报告网络错误。Pi 在无法读取默认模型或部分提供商检查未完成时保留已获取的模型列表。Host 为 Hermes 和 Qoder 预留更长的启动时间，每次探测仍有明确的时间上限。

每次探测都有时限并返回就绪报告。登录状态取自 Agent 自身汇报。OpenCode、Qoder、Devin、Kimi Code、Oh My Pi 和 Hermes Agent 从 ACP 握手读取 CLI 版本，避免重复启动进程。握手未提供版本时，才在剩余时间内运行 `--version`。握手失败时保留原始诊断。Qoder 和 Devin 并行执行 ACP 初始化和登录检查。如果尚未登录或登录报告已包含模型列表，适配器会复用该握手，跳过创建会话和查询推理深度。

登录握手失败时，探测结果记录失败环节。登录和初始化成功但模型目录读取失败时，适配器报告部分就绪并保留已确认的账号。Hermes 探测在切换到临时主目录之前，将 `HERMES_RUNTIME_DIR` 解析为持久化工具目录的实际路径，避免已安装的启动器保存临时解释器路径。模型目录探测仅将模型元数据放入独立缓存，并跳过用户插件。清理时先核对独立网关的主目录、进程标识和空闲退出参数，再停止网关。

OpenCode 对本地存储和原生账号列表使用相同的服务商与连接标记校验。停用的服务商即使指定了活动连接，该连接也不会被视为活动项。选择信息冲突时，禁用定向切换和退出。内置 Antigravity 探测只能观察到登录文件，无法核实隔离的 Google 账号。主机仅在适配器明确支持独立回读身份（`canVerifyProfileIdentity`）时接受 Antigravity 导入。

原生历史保留轮次和条目锚点、按顺序记录的用户输入及工具调用编号。主机只在适配器从完整记录中读到明确终态时才使用 `nativeTerminal`。工具启动后，在收到匹配的结果前一直处于未知状态。记录不完整时可补录显示文字，核对仍处于待确认状态。

所有适配器都会在启动时重新检查临时目录，及时替换已失效的路径。对于已知的、不带线程标识的诊断日志数据库警告，Codex 按可执行文件和配置档案分别保留五分钟内的首次提示。带线程标识的警告仍会逐条显示。

Codex 就绪检查通过同一条 app-server 连接读取账号与模型目录。隔离 Profile 检查仅调用账号与额度 RPC，跳过模型目录拉取。Antigravity（`agy`）将所选档案的凭据文件链接到临时 Gemini 目录，使 `agy usage --json` 仅读取该档案。

**额度适用范围。** 适配器仅在选中唯一账号且响应中的身份标识与其一致时关联读数。Host 按授权域、登录代次、档案和配置修订隔离观测，匿名日志读数单独展示。Codex 普通窗口与 Spark 窗口相互独立。Antigravity 保留模型标识或原生报告的模型系列。范围未知的窗口、附加额度、次数、余额与共享积分均单独处理，不参与百分比窗口的比较。正余量不足 1% 时仍可使用。重置后未读、延后读取或读取失败均不能视为满额。

Claude Code 的预警和拒绝都会产生带 `code: "rate_limited"` 的 `status.notice`。当 `rateLimitStatus` 为 `"allowed_warning"` 或缺少结构化状态时，仅作提示。仅 `"rejected"` 表示本次尝试遭到拒绝，此时可能附带 `retryDelayMs`。可选字段 `rateLimitType` 和 `usedPercent` 保留原生窗口类型与已用百分比。

Host 通过 `GET /v1/magpie/quotas?kept=1` 读取 Magpie 快照，手动重读也使用此入口。只有用户在带有 `gateway.recheckId` 的额度卡上明确操作时，才可请求上游复查。Host 核对当前授权、网关配置修订以及服务商与用户组合的唯一性。使用密钥连接时还会核对写入权限。同一额度卡的各个授权共用 30 秒的复查间隔。请求获受理后仍可能显示先前的读数。结果不明确时，请先重读快照，再决定是否重新请求复查。

对于 Antigravity 隔离账号，Host 通过 `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=true` 请求使用文件存储。登录、探测、额度查询与对话共用该档案的 Gemini 目录。此时适配器不会仅凭 `user_settings.pb` 判定登录成功。请将挂载的档案目录视为私密账号数据。

在 Windows 上，Antigravity 原生 CLI 使用 `USERPROFILE`，即使 Shell 另设了 `HOME`。账号发现、登录检查、用量和历史记录使用同一目录。Windows 凭据管理器可以在没有令牌文件的情况下保存登录状态。适配器通过 ACP 会话确认账号可用。即使 ACP 只返回 `--login`，终端登录命令仍是 `agy acp --login`。

Agent 工具的文件位置和差异记录遵循工作区的路径格式。Windows 上的 `/D:/repo/image.png` 指向 D 盘。显式文件 URL 只解码一次，普通文件名保留百分号和井号。

在 macOS 上，Antigravity 默认账号的后台检查只查看安装信息和登录元数据，不启动 `agy`。本地凭据只能作为登录线索，认证状态仍待确认。选中执行器或手动刷新时，ACP 保留登录用户的主目录以访问钥匙串，会话数据通过 `--gemini-dir` 写入临时目录。隔离账号和显式 API 密钥探测使用各自的私有主目录和文件存储。

ACP 可以在初始化时直接返回模型。如果列举模型必须新建会话，而适配器既不能隔离也不能删除该会话，就会将模型选择和推理档位探测标为不可用。Agent 仍可使用原生默认配置。

ACP 模型发现使用空工作目录且不发送任何提示词。命令发现使用所请求的 Workspace，以便 Agent 扫描项目级命令。OpenCode 使用临时数据库发现模型。如果当前版本不支持删除会话，适配器会先确认 CLI 已打开该临时数据库，再启动探测会话。Gemini、Copilot、Cline、Grok Build、Qoder、Goose、Devin、Antigravity、DeepSeek Harness、Kiro、Kimi Code、CodeBuddy 与 Hermes Agent 使用临时 Agent 数据目录（Qoder 会生成一份剥离 `mcpServers`/`hooks` 且脱敏 Provider API Key 的私有 `settings.json` 副本，确保持久化模型切换绝不触碰 `~/.qoder/settings.json`）。Oh My Pi 使用临时主目录存放日志、会话文件、历史索引和模型缓存，并从所选配置读取设置和凭据，包括原生 `agent.db` 凭据库。适配器通过 `OMP_AGENT_DIR` 和 `PI_CODING_AGENT_DIR` 传递同一个目录，用 `--session-dir` 重定向临时会话。ACP 推理深度选项对应当前选中的原生模型。

OpenCode、Qoder、Goose、Oh My Pi、Devin、Antigravity、DeepSeek Harness、Kiro、Kimi Code、CodeBuddy、Hermes Agent 以及支持 `thought_level` 的 Custom ACP Agent 还可以针对指定模型解析推理深度选项（`modelEffortOptions`）。该查询会在所选 Workspace 下打开一个短暂的隔离会话、激活该模型、读取其 `thought_level` 选项，然后清理探测会话。

| Agent    | 版本               | 登录状态                                                                                               | 模型目录                                                                                                                                                                                                                                            |
| -------- | ------------------ | ------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| codex    | `codex --version`  | `codex login status`                                                                                   | `codex app-server`：`initialize` + `model/list`（剔除隐藏模型）                                                                                                                                                                                     |
| claude   | `claude --version` | `claude auth status --json`（`loggedIn`）                                                              | 使用 `--no-session-persistence` 与 `--settings {"disableAllHooks":true}` 发起 stream-json `initialize` 控制请求（短暂以用户配置启动 Claude Code，使模型列表与真实会话一致，但不会触发任何 Hook；已在 2.1.332 上通过 SessionStart 标记 Hook 验证） |
| opencode | `--version`        | ACP 会话创建会直接上报认证错误                                                                         | 通过发现会话读取 ACP 模型选项后将其删除                                                                                                                                                                                                             |
| gemini   | `--version`        | ACP 会话创建会直接上报认证错误                                                                         | 在一次性 Gemini 主目录中通过发现会话读取 ACP 模型状态                                                                                                                                                                                               |
| pi       | `pi --version`     | `pi --mode rpc --no-session` `get_state`，随后 `pi auth check --provider <p> --model <id> --no-refresh` | `get_available_models`，ID 格式为 `provider/id`                                                                                                                                                                                                     |

## `createFakeAdapter(script)`

`FakeScript` 字段：`id`、`name`、`protocol`、`readiness`（部分 `Readiness`）、`capabilities`（部分字段；默认支持权限请求、全部三种模式、提问、计划、取消与恢复）、`turns`、`startError`（`{code, message}` 使 start/resume 拒绝）。

`turns[i]` 用于编排第 i 次 `send()`，类型为 `FakeStep[]` 或 `(input, index) => FakeStep[]`。若没有任何步骤提前终止回合，则在步骤执行完毕后自动完成回合。步骤类型如下：

| 步骤                                                       | 行为                                                                                                                                     |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `{kind: "event", event}`                                   | 发出事件。`turn.done` 或 `error` 会结束当前回合。                                                                                        |
| `{kind: "permission", title, options?, onAllow?, onDeny?}` | 发出 `permission.requested`（默认选项 `allow`/`deny`），等待 `answer()`；若所选为 `allow_*` 类型则继续执行 `onAllow`，否则执行 `onDeny`。 |
| `{kind: "question", questions, then?}`                     | 发出 `question.requested`，等待 `answer()`，随后执行 `then`。                                                                            |
| `{kind: "sleep", ms}` / `{kind: "hang"}`                   | 可中断等待 / 一直等待直至 `cancel()`。                                                                                                   |
| `{kind: "crash"}`                                          | 发出一个 `transport_lost` 错误，随后结束事件流。                                                                                         |

`cancel()` 会撤回所有未决请求（`request.cancelled`）并将回合标记为 `interrupted`。会话记录保存在 `adapter.sessions` 上，包含 `sent`、`steered`、`answers`、`modes`、`cancelCount` 与 `closed`。`fakeText(key, text)` 可构造逐词的 `text.delta` 步骤及最终的 `text.done`。

## 测试

```sh
pnpm --filter @ramulus/agents test        # 夹具测试（位于 fixtures/ 的模拟 CLI）
RAMULUS_LIVE_AGENTS=1 pnpm --filter @ramulus/agents test   # 附加已安装 CLI 的仅握手检查
```

夹具 CLI（`fixtures/fake-{codex,claude,acp,pi}.mjs`）按各协议的帧结构通信，并记录收到的每一帧。实时检查仅读取版本、登录汇报与模型目录并执行 ACP 初始化，不会发送任何提示词。

使用支持独占写锁的 Codex CLI 单独运行以下回归。它使用临时主目录、独立工作区和本机回环 Responses 服务，无需账号或真实模型。用例先确认子线程写锁阻止第二个进程恢复，再关闭创建进程，立即恢复子线程并验证父子会话都能继续。

```sh
RAMULUS_CODEX_WRITER_TEST=1 pnpm --filter @ramulus/agents test src/codex-writer.live.test.ts --maxWorkers=1
```

## 已知限制

- 本包测试不覆盖真实对话回合、真实权限往返与真实中断；夹具基于已安装版本的源码与类型定义建模（Codex 0.172.0 生成绑定、Claude Code 2.1.332 控制 Schema、ACP SDK 2.0.1、Pi 1.6.0 `rpc-types`）。
- 当启用 Library Skill、Hook、Host socket Profile 或 `fork` 选项时，Codex 会以 `experimentalApi: true` 初始化（其他情况为 `experimentalApi: false`）。Codex 返回的文件差异为放在 `FileDiff.patch` 中的统一差异，此时 `oldText: null` 且 `newText: ""`。
- Claude Code 会传递 `--forward-subagent-text`，连同子代理权限提示一起流式输出子代理的 `text.*`、`reasoning.*` 与 `tool.*` 事件（带 `subagentId`）。Claude Code 不支持中途引导（steer）。
- ACP Agent：Phase 1 不提供客户端 `fs/*` 或 `terminal/*` 能力（由 Agent 使用其自身工具）；当 Agent 提供时，模型与推理深度通过 ACP 配置项（`model`、`thought_level`）或 Gemini 的 `session/set_model` 应用，否则 `start()` 会以 `model_unavailable`/`unsupported` 失败。ACP 的 `tool_call_update` 内容会覆盖先前内容，因此工具输出在 `tool.done` 时落定。ACP 通过 `elicitation/create` + `elicitation/complete`（表单与 URL 模式）以及 Antigravity（`agy`）的 `interaction_` 多选请求支持结构化用户提问。
- Pi 的扩展 `notify`/`setStatus`/`setWidget`/`setTitle` 请求会被忽略。
- 原生 `fork` 已面向 Codex（支持 `excludeTurns`、`deferGoalContinuation`、可选 `lastTurnId` 的 `thread/fork`）、Claude Code（延迟执行的 `--resume --fork-session --resume-session-at --session-id`）、Pi（`clone` / `fork(entryId)`）以及声明了 `sessionCapabilities.fork` 的 ACP Agent（`session/fork`）实现，并在 `probe()` 阶段动态探测 ACP 能力。
