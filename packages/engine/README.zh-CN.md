# @ramulus/engine

[English](README.md)

内置直连 Provider 的 Agent 执行器（`id: "ramulus"`）。

> [!NOTE]
> **产品状态：当前已断开（仓库内保留）。** 内置 Agent Harness（`@ramulus/engine`）目前已在产品层面从 `apps/host` 及全部交互表面（Workbench、Onboarding、设置、账号与凭据、Library、CLI 与测试夹具）彻底断开，不对外展示或透出。Ramulus 当前专注于原生外部 Agent CLI 与自定义 ACP Agent（`@ramulus/agents`）。本包代码与单元测试继续完整保留在仓库中，以便未来按需重新接入。

私有 Host 通过 `@ramulus/engine/providers` 处理插件审查。此入口只加载模型适配器，避免把内置 Agent 执行器和 Pi 运行时打入插件包。兼容 OpenAI 的请求通过 `requestOpenAiCompletion` 交给限额解析器。Anthropic 和 Gemini 原生流支持用 `requireCompleteText` 检查回复是否完整。

实现共享的 `AgentAdapter` / `AgentSession` 契约，零外部 CLI 依赖。接入后在 Host 内部运行，使用从 Host `SecretVault` 解析的凭据（遵循按 Workspace/Project/Agent 优先级的 `authBindingOverride`）或本地网关（如 Magpie、Ollama、LM Studio）；本包本身不拥有授权决策权。

保留的 `ask_user` 工具支持逐题和整组跳过。跳过整组时返回非错误的工具结果。取消回合仍沿用原有中断流程。

可视化工具需要发布回调或会话令牌。调用方提供 Library 快照时，快照还须包含已启用的内置 `ramulus-genui` 技能。

## Code Mode

引擎默认只向模型发送一个工具定义 `codemode`。脚本可以调用 `tools.ask_user`、`tools.update_plan`、`tools.spawn_subagent`，有可用技能时还可以调用 `tools.load_skill`。文件、命令、Python、网络、图片和 MCP 工具使用同一入口。子 Agent 也通过这个入口调用各自权限范围内的工具。在适配器上设置 `toolMode: "direct"` 可沿用原来的平铺工具接口。

工具的 `code` 参数接收 JavaScript 异步函数体。用 `return await api("read")` 查看签名，用 `return await api({ query: "search" })` 搜索工具。这段脚本只向模型返回包名和依赖数量。

```js
const manifest = JSON.parse(await tools.read({ path: "package.json" }));
return { name: manifest.name, dependencies: Object.keys(manifest.dependencies ?? {}).length };
```

- Pi 的 `read`、`write`、`edit`、`bash`、`grep`、`find` 和 `ls` 映射到对应的引擎工具，也可继续使用原名。`read` 返回不带行号的文本或图片块，`bash` 返回 `{ output, exit_code }`，MCP 结果包含 `content`、`structuredContent` 和 `isError`。用 `image(block)` 展示图片。
- Pi 的 QuickJS 工作线程无法直接使用 Node、文件系统或网络。每次嵌套调用都经过会话的工具筛选、权限、审批和钩子。工具事件报告嵌套进度、位置和文件差异。请等待所有调用结束。独立读取最多四路并发，写入按顺序执行。脚本失败不会撤销已完成的操作。重试前请检查中断操作的实际结果。
- 每段脚本有 32 MiB 虚拟机内存，最多调用工具 64 次、查询工具 64 次。默认时限 120 秒，最长 300 秒。可在首行写入 Pi 的 `// @options: {"timeout_ms":30000,"max_output_tokens":2000}` 调低默认的 32,000 字符输出预算。
- 每次更新计划都会立即发出 `plan.updated` 事件。使用 `return await tools.ask_user({ questions: [{ prompt: "选择哪个文件？" }] })` 将回答传回模型。等待回答和子 Agent 的时间计入脚本时限。脚本结束时会取消尚未完成的请求。
- 用 `store(key, value)` 和 `load(key)` 共享小型 JSON 数据。压缩上下文后，可用 `await storedKeys()` 查看之前脚本保存的键名。用 `store(key, undefined)` 删除，最多保留 128 个键。仅在脚本成功后提交更改，子任务各自隔离。
- 适配器默认使用 `codeModeStore: "memory"`，恢复或分叉会话时从空存储开始。设置 `codeModeStore: "session"` 可将最多 64 KiB 的 JSON 写入本地会话日志。同一工作区内恢复或分叉会话时，会还原所选轮次的状态，压缩上下文后仍可恢复。只有脚本主动输出的存储内容才会进入模型请求。删除后旧值仍会留在日志中，请勿持久化凭据或敏感输入。脚本源码和主动输出的内容始终属于会话记录。

## 复用 Pi 配置

Pi 导入须显式启用，仅读取原配置。传入 `pi: {}` 会使用 `PI_CODING_AGENT_DIR` 或默认的 `~/.pi/agent`，也可用 `agentDir` 指定目录。用 `loadPiProfile(cwd, pi)` 可预览资源，预览期间不会启动服务器或执行扩展。

```ts
import { createEngineAdapter, loadPiProfile } from "@ramulus/engine";

const pi = { agentDir };
const profile = await loadPiProfile(cwd, pi);
const adapter = createEngineAdapter({ dataDir, pi });
const session = await adapter.start({ cwd, permissionMode: "ask", model: null, effort: null });
```

- Pi SDK 解析设置、已启用的技能、提示词模板和已安装包中的资源，跳过缺失的包。可查看 `profile.diagnostics`、`profile.commands` 和 `profile.extensions`。只有当 `trustedProject` 解析后与当前工作区完全一致时才读取项目 `.pi` 资源。请先审查该项目的配置和资源。引擎原有的工作区 `AGENTS.md` 加载逻辑独立生效。
- `settings.json` 提供默认供应商、模型、思考级别、`defaultTools` 工具选择和技能命令偏好。显式模型设置及已有的同名供应商、技能和服务器优先。`SYSTEM.md` 替换基础角色，全局指令和 `APPEND_SYSTEM.md` 追加到提示词。技能以精简目录呈现，支持加载 `references/` 下大小和数量受限的 Markdown 参考文件。用 `/skill:name` 显式调用技能，用 `/template "第一个参数" 第二个参数` 调用模板。模板支持位置参数、全部参数、默认值和切片替换。
- 在 Pi 设置中调整 `codemode.inlineBudget` 可在初始提示词中展示更多工具声明。默认预算为零。`read` 可用时始终展示其签名。Pi 的 `defaultTools` 会保留会话控制能力，模型可直接调用的工具由适配器的 `toolMode` 决定。用 `await api("docs")` 查询 MCP 服务器的工具，用 `await describeNamespace("mcp__docs")` 获取完整的服务器指令。
- `profile.configuredProviders` 列出已配置的供应商 ID，包括缺少凭据或可用路由的供应商。显式选择不可用的供应商时，引擎会报错，避免把对话发往其他网关。
- 在 `profile.models` 中查看支持的聊天模型。Pi SDK 将内建模型目录与用户目录的 `models.json` 合并，支持按模型设置 API 地址、请求头、用量上限和 `modelOverrides`。支持 `openai-completions`、`openai-responses`、`anthropic-messages` 和 `google-generative-ai`。Responses 和自定义 OpenAI 兼容设置使用 Pi 的流式适配器。混合路由、按模型设置请求头以及 Responses 使用配置中的模型目录进行探测。目录中存在模型并不代表已验证网络连通性。
- 若默认供应商是 `openai`、`anthropic`、`google`、`deepseek`、`groq`、`openrouter` 或 `xai`，没有模型配置文件时也能使用对应的 API 密钥环境变量。Google 使用 `GEMINI_API_KEY`。自定义地址若需要认证，请显式配置凭据。密钥和请求头支持字面量及 `$API_KEY` 等环境变量引用。排除取密命令和 Ramulus 凭据引用。Pi 的 OAuth、`auth.json`、供应商扩展和其他 API 仍由 Pi 管理。已有引擎供应商可通过 `resolveProviders` 提供。Pi 默认供应商不可用时需显式选择模型。
- 设置 `allowMcpServers: ["docs"]`，可在会话启动时连接已审查的 `mcp.json` 条目。引擎支持标准输入输出和流式 HTTP，排除隐藏工具。标准输入输出服务的变量使用环境变量引用。暂不支持自定义运行目录、取密命令和 OAuth。受信任项目可以替换已允许的服务器定义，启用前请核对其命令和地址。
- 从 `profile.extensions` 中选取并审查文件绝对路径，在 `pi` 中传入 `native: { extensions: [reviewedFile], allow: ["lookup"] }`。可写会话会启动独立的 Node 工作线程，使用内存中的 Pi 会话和受限的环境变量，只加载选定的文件。在 Code Mode 中调用 `await tools.pi__lookup(args)`，Pi 会校验参数并运行工具钩子。关闭会话或切换为只读时，引擎会停止工作线程。**请仅加载受信任的代码。** 注册和启动发生在单次工具审批之前，工作线程能在 QuickJS 沙箱外使用原生 Node 能力。
- 若要复用同一工作区的 Pi `ExtensionToolContext`，传入 `native: { context: ctx, allow: ["lookup"] }`，由调用方管理其生命周期。两种方式都通过 `ctx.executeTool` 调用并支持取消，只读会话均禁用原生工具。当前接入范围为扩展工具，Pi 界面、命令和供应商插件仍需原生运行时。

## 能力

保留的引擎向 OpenAI 兼容端点发送显式指定的推理档位。仅当端点不支持该参数时，才去掉该字段重试。档位值被拒绝时返回错误。Pi 采用 SDK 提供的各模型档位。两条路径都可以通过 `StreamTurnResult.effortDelivery` 返回请求档位和实际编码的档位。该包仍未接入产品执行器列表。

- **双模式助手、渐进式 Skill、Hook 与多模态附件（`src/index.ts`、`src/hooks.ts`）**：自动识别 `"coding"`（Git 仓库，自动加载有界的 `AGENTS.md`）与 `"general"`（日常知识工作），或遵循显式传入的 `StartOptions.assistantMode`。支持 `imageInput: true`、`fileAttachment: true`、`questions: true`（`ask_user`）、`nativeSubagents: true`（带只读隔离与用量汇总的并行 `spawn_subagent`），以及 `skillInjectionMode: "builtin"`（始终注入来自 `library.instructions` 的精简 L0 环境引导，并配合渐进式披露的 `load_skill` + `references/*.md`；其中 `source === "builtin"` 的 Ramulus 内置 Skill 始终保持在每项一行的紧凑 `load_skill` 目录中，绝不整段内联塞入系统提示词，而用户 Library Skill 沿用小体量内联、大体量渐进加载策略）。执行经操作者批准的 Workspace Library Hook（`session-start`、`on-prompt`、`before-tool`、`after-tool`、`turn-end`）。在 JSONL 中持久化轻量的媒体路径引用，并在调用 Provider 时按需水合近期媒体。
- **Provider 适配（`src/providers.ts`）**：带空闲停滞超时、瞬态错误重试退避与预估美元成本统计的流式 SSE 客户端，支持：
  - **Anthropic Messages API**：提示词缓存（`cache_control: ephemeral`）、扩展思考（`effort` -> `thinking.budget_tokens`，保留 `signature` 回放）、原生 PDF `document` 块、工具结果图片以及角色交替合并。
  - **OpenAI 与 OpenAI 兼容网关**：`/v1/chat/completions`、`/v1/models`、`/v1/images/generations`、推理深度发现、为非 OpenAI 推理网关保留 `reasoning_content`、`stream_options` 回退，以及工具图片跟进片段。
  - **Google Gemini**：`streamGenerateContent`（支持多工具 `functionResponse` 批处理）、`thoughtSignature` 保留、JSON Schema 清洗、`thinkingConfig`、`finishReason` 处理、缓存 token 计费、原生 PDF `inlineData` 以及 Imagen 图像生成。
- **内置工具与容错 MCP（`src/tools.ts`、`src/web-tools.ts`、`src/python-tool.ts`、`@ramulus/mcp-client`）**：
  - 符号链接安全且限定在 Workspace 边界内的 `read_file`（含二进制检测与截断页脚）、`read_image`、`read_attachment_section`、`write_file`、`edit_file`（含歧义检测、`replace_all` 与原子多处 `edits` 的安全替换）、`delete_file`、`move_file`、`list_files`、`glob_files`、支持正则/glob/上下文行的 `grep_search`、流式且带进程组回收的 `run_command` 与基于托管 `uv` 的 `run_python`、级联 `web_search`（Tavily / Brave / Exa / SearXNG / DuckDuckGo 回退）、SSRF 加固的 `fetch_url`、`generate_image`、`ask_user`、`update_plan`、`spawn_subagent` 与 `load_skill`。
  - Shell 与 Python 工具在 Host 排空排队输出时会暂停输出管道。恢复已压缩对话或分叉其当前上下文时会直接定位到保留的消息处；选择历史回合时则读取完整记录。读取器与原子重写均按批次处理 JSONL。
  - 对于尚未存储字节偏移量的大型压缩归档，首次恢复时会重建偏移量；一个带校验和的小型 `.jsonl.resume` 文件使新的 Engine 进程在同一文件修订版本上可直接复用该偏移量。当索引缺失、损坏或不可写时，会自动回退到 JSONL 回放。
  - Workspace 文本搜索流式读取 ripgrep 匹配与上下文行，在达到结果上限后的第一条匹配处立即停止；在未安装 ripgrep 的系统上由内置目录遍历器接管。
  - 连续的只读/隔离工具调用与同级子代理以有界并发并行执行，变更类与交互类工具则有序串行执行。细粒度的作用域会话授权（`computePermissionGrant`）与结构化 `ApprovalRiskView` 共同治理 `ask`/`auto`/`full` 模式。
  - 并行容错的 MCP 服务器启动（`Promise.allSettled`）、服务器指令注入、`mcp_list_resources` / `mcp_read_resource`、多模态 MCP 图片内容提取、有界文本输出以及透明单次重连重试。
- **OS 执行沙箱（`src/sandbox.ts`）**：敏感宿主路径防护（`~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、`~/.docker`、`~/.config/gh`、`~/.config/gcloud`、`~/.npmrc`、`~/.netrc`、`~/.git-credentials`、浏览器配置/Cookie、`<RAMULUS_HOME>/host/vault*`、`<RAMULUS_HOME>/host/token`）、规范化符号链接路径围栏、广泛的密钥环境变量剥离（同时保留作用域限定的 `RAMULUS_AGENT_TOKEN`）、可选网络隔离（`(deny network*)` / `--unshare-net`，无额外依赖包的 `run_python` 默认开启）、如实的沙箱状态与警告上报，以及默认拒绝的 `RAMULUS_ENGINE_REQUIRE_SANDBOX=1` 支持。
- **容错会话持久化（`src/session-store.ts`）**：崩溃容错的 JSONL 会话存储，支持按回合的 `turnIndex` 锚点、保留文件头的原子 `rewrite`、工具调用历史清洗（确保取消/中止后绝不残留悬空 `tool_use`）、边界安全的非破坏性 `compaction` 记录（及自动上下文窗口压缩）、无损回合级 `fork`（`fromTurnIndex` / `fromNativeTurnId`）、基于有界头尾读取与 `(mtimeMs, size)` LRU 缓存的 `listNativeSessions` / `scanAll` / `scanEngineSessions`，以及有界流式 `readNativeHistory` / `readNativeHistoryPage`。读取首页时会构建有界内存回合偏移索引，后续分页在同一文件修订版本上可直接 seek 定位；文件被重写或追加后会在下次读取时自动重建索引。

- 入口：`src/index.ts`
- Workspace 依赖：`@ramulus/core`、`@ramulus/mcp-client`

[源码组织](../../docs/zh-CN/architecture/source-organization.md) · [分层架构](../../docs/zh-CN/architecture/layering.md)
