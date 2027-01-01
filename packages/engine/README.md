# @ramulus/engine

[简体中文](README.zh-CN.md)

Built-in direct-provider Agent executor (`id: "ramulus"`).

> [!NOTE]
> **Product status: Disconnected (preserved in-repo).** The built-in Agent harness (`@ramulus/engine`) is currently disconnected from `apps/host` and all product surfaces (Workbench, Onboarding, Settings, Accounts, Library, CLI, and fixtures). Ramulus currently focuses exclusively on native external Agent CLIs and Custom ACP Agents (`@ramulus/agents`). This package and its unit tests remain intact in the repository for potential future reactivation.

Private Hosts import `@ramulus/engine/providers` for plugin reviews. This entry keeps the Agent executor and Pi runtime out of the plugin bundle. OpenAI-compatible callers can pass the result of `requestOpenAiCompletion` to a bounded response decoder. Native Anthropic and Gemini streams support `requireCompleteText` for explicit completion checks.

Implements the shared `AgentAdapter` / `AgentSession` contract with zero external CLI dependency. When wired, it executes inside the Host using credentials resolved from the Host `SecretVault` (honoring per-workspace/project/agent `authBindingOverride` priority) or local gateways (such as Magpie, Ollama and LM Studio); does not own authorization.

The retained `ask_user` tool supports individual and whole-request skips. A skipped request returns a non-error tool result. A cancelled turn still follows the normal interruption path.

Visual tools require a publishing callback or a session token. When the caller supplies a Library snapshot, it must also include an enabled built-in `ramulus-genui` skill.

## Code Mode

By default, the engine sends a single tool definition, `codemode`, to the model. Scripts can call `tools.ask_user`, `tools.update_plan`, `tools.spawn_subagent` and, when skills are available, `tools.load_skill` alongside file, command, Python, web, image and MCP tools. Subagents use the same entry point with their own permissions and tool selection. Set `toolMode: "direct"` on the adapter to keep the previous flat tool interface.

Pass an async JavaScript function body as the tool's `code` argument. Use `return await api("read")` for a signature or `return await api({ query: "search" })` for discovery. This script returns only a package name and its dependency count.

```js
const manifest = JSON.parse(await tools.read({ path: "package.json" }));
return { name: manifest.name, dependencies: Object.keys(manifest.dependencies ?? {}).length };
```

- Pi names `read`, `write`, `edit`, `bash`, `grep`, `find` and `ls` map to the corresponding engine tools. The original names remain callable. `read` returns unnumbered text or an image block, `bash` returns `{ output, exit_code }`, and MCP results include `content`, `structuredContent` and `isError`. Use `image(block)` to show an image.
- The Pi QuickJS worker has no ambient Node, filesystem or network access. Every nested call uses the session's tool selection, permissions, approvals and hooks. Tool events report nested progress, locations and file diffs. Await all calls. Up to four independent reads run concurrently and writes run in order. A failed script does not undo completed actions. Check interrupted operations before retrying.
- Each script has 32 MiB of VM memory, 64 tool calls and 64 discovery calls. The default deadline is 120 seconds and the maximum is 300 seconds. Pi's first-line `// @options: {"timeout_ms":30000,"max_output_tokens":2000}` can lower the output budget from 32,000 characters.
- Plan updates emit `plan.updated` as each call completes. Use `return await tools.ask_user({ questions: [{ prompt: "Which file?" }] })` to pass the reply back to the model. The script deadline includes time waiting for answers and subagents. Ending the script cancels outstanding requests.
- Share small JSON values with `store(key, value)` and `load(key)`. Use `await storedKeys()` to recall keys from earlier scripts after compaction. Delete with `store(key, undefined)`. Up to 128 keys are available. Only successful scripts commit changes. Children have separate stores.
- The adapter defaults to `codeModeStore: "memory"`. Resuming or forking starts with an empty store. Set `codeModeStore: "session"` to save up to 64 KiB of JSON in the local session log. A same-workspace resume or fork restores the state at the selected turn, including across compaction. Stored data stays out of model requests unless a script outputs it. The log retains old values after deletion, so keep credentials and sensitive inputs out of persistent stores. Script source and selected output are always part of the transcript.

## Reuse a Pi profile

Pi import is opt-in and read-only. Pass `pi: {}` to use `PI_CODING_AGENT_DIR` or the default `~/.pi/agent`. Supply `agentDir` for a specific profile. Inspect a profile without starting servers or executing its extensions with `loadPiProfile(cwd, pi)`.

```ts
import { createEngineAdapter, loadPiProfile } from "@ramulus/engine";

const pi = { agentDir };
const profile = await loadPiProfile(cwd, pi);
const adapter = createEngineAdapter({ dataDir, pi });
const session = await adapter.start({ cwd, permissionMode: "ask", model: null, effort: null });
```

- The Pi SDK resolves settings, enabled skills, prompt templates and installed package resources. Missing packages are skipped. Review `profile.diagnostics`, `profile.commands` and `profile.extensions`. Project `.pi` resources require `trustedProject` to resolve to the exact workspace. Only set it after reviewing that project's settings and resources. The engine's existing workspace `AGENTS.md` behavior is independent.
- `settings.json` supplies the default provider, model, thinking level, `defaultTools` selection and skill command preference. Explicit model settings and existing provider, skill and server names take precedence. `SYSTEM.md` replaces the base role. Global instructions and `APPEND_SYSTEM.md` supplement it. Skills appear in a compact catalog with bounded Markdown references under `references/`. Use `/skill:name` for explicit invocation or `/template "first argument" second` for a prompt. Templates support positional, all-argument, default and slice substitutions.
- Set `codemode.inlineBudget` in Pi settings to include more tool declarations in the initial prompt. The default budget is zero. The engine always shows the `read` signature when available. Pi's `defaultTools` leaves session controls available, and the adapter's `toolMode` determines the model-facing interface. Use `await api("docs")` to discover an MCP server's tools and `await describeNamespace("mcp__docs")` for its full instructions.
- `profile.configuredProviders` includes provider IDs even when credentials or a supported route are missing. Selecting such an ID explicitly fails before sending the conversation to another gateway.
- Inspect `profile.models` for supported chat models. Pi's SDK combines its built-in catalog with user-level `models.json`, including per-model API roots, headers, limits and `modelOverrides`. Supported APIs are `openai-completions`, `openai-responses`, `anthropic-messages` and `google-generative-ai`. Responses and customized OpenAI compatibility settings use Pi's streaming adapters. Mixed routes, model-specific headers and Responses use the configured catalog during a probe. A catalog entry alone does not verify network access.
- A default provider of `openai`, `anthropic`, `google`, `deepseek`, `groq`, `openrouter` or `xai` can use the corresponding API key environment variable without a models file. Google uses `GEMINI_API_KEY`. Custom endpoints need explicit credentials when authentication is required. Keys and headers accept literals and references such as `$API_KEY`. Shell commands and references to Ramulus credentials are excluded. Pi OAuth, `auth.json`, provider extensions and other APIs stay with Pi. Supply `resolveProviders` for an existing engine provider. An unavailable Pi default provider requires explicit selection.
- To connect reviewed `mcp.json` entries at session startup, set `allowMcpServers: ["docs"]`. The engine supports stdio and streamable HTTP, with hidden tools excluded. Use environment references for stdio variables. Custom working directories, credential commands and OAuth are unsupported. A trusted project can replace an allowed server definition. Review its command and endpoint before enabling it.
- For a reviewed absolute file path from `profile.extensions`, pass `native: { extensions: [reviewedFile], allow: ["lookup"] }` inside `pi`. In a writable session, the engine starts a Node worker with an in-memory Pi session, a limited environment and only the selected files. Call `await tools.pi__lookup(args)` in Code Mode. Pi validates arguments and runs its tool hooks. Closing the engine session or switching to read-only shuts down the worker. **Only load trusted code.** Registration and startup run before individual tool approvals. The worker has native Node access outside the QuickJS sandbox.
- To reuse a same-workspace Pi `ExtensionToolContext`, pass `native: { context: ctx, allow: ["lookup"] }`. The caller owns its lifetime. Both modes delegate through `ctx.executeTool` with cancellation and exclude native tools from read-only turns. The bridge covers extension tools. Pi UI, commands and provider plugins require their native runtime.

## Capabilities

The retained engine keeps explicit reasoning levels on OpenAI-compatible requests. Only an unsupported parameter triggers a retry without that field. Rejected levels surface as errors. Pi uses the SDK’s model-specific levels. Both transports can include the requested and serialized levels in `StreamTurnResult.effortDelivery`. This package remains disconnected from the product executor list.

- **Dual-mode assistant, progressive skills, hooks & multimodal attachments (`src/index.ts`, `src/hooks.ts`)**: Auto-detects `"coding"` (Git repositories, auto-loading bounded `AGENTS.md`) vs `"general"` (everyday knowledge work) or honors explicit `StartOptions.assistantMode`. Supports `imageInput: true`, `fileAttachment: true`, `questions: true` (`ask_user`), `nativeSubagents: true` (parallel `spawn_subagent` with read-only scoping and usage rollups), and `skillInjectionMode: "builtin"` (always-on compact L0 Environment Guidance from `library.instructions` plus progressive-disclosure `load_skill` + `references/*.md`, where `source === "builtin"` Ramulus skills always stay in a compact 1-line-per-skill `load_skill` catalog and are never dumped inline into the system prompt, while user Library skills retain inline-when-small / progressive-when-large behavior). Executes operator-approved Workspace Library Hooks (`session-start`, `on-prompt`, `before-tool`, `after-tool`, `turn-end`). Persists lightweight media path references in JSONL and lazily rehydrates recent media for providers.
- **Providers (`src/providers.ts`)**: Streaming SSE clients with idle-stall timeout, transient retry/backoff, and estimated USD cost reporting for:
  - **Anthropic Messages API**: prompt caching (`cache_control: ephemeral`), extended thinking (`effort` -> `thinking.budget_tokens` with `signature` replay), native PDF `document` blocks, tool-result images, and role-alternation merging.
  - **OpenAI & OpenAI-compatible gateways**: `/v1/chat/completions`, `/v1/models`, `/v1/images/generations`, reasoning-effort discovery, `reasoning_content` preservation for non-OpenAI reasoning gateways, `stream_options` fallback, and tool-image follow-up parts.
  - **Google Gemini**: `streamGenerateContent` with multi-tool `functionResponse` batching, `thoughtSignature` preservation, JSON Schema sanitization, `thinkingConfig`, `finishReason` handling, cached token accounting, native PDF `inlineData`, and Imagen image generation.
- **Built-in tools & resilient MCP (`src/tools.ts`, `src/web-tools.ts`, `src/python-tool.ts`, `@ramulus/mcp-client`)**:
  - Symlink-safe, workspace-fenced `read_file` (with binary detection & truncation footers), `read_image`, `read_attachment_section`, `write_file`, `edit_file` (safe replacement with ambiguity detection, `replace_all`, and atomic multi-`edits`), `delete_file`, `move_file`, `list_files`, `glob_files`, regex/glob/context-capable `grep_search`, streaming process-group-reaped `run_command` and managed `uv` `run_python`, cascading `web_search` (Tavily / Brave / Exa / SearXNG / DuckDuckGo fallback), SSRF-hardened `fetch_url`, `generate_image`, `ask_user`, `update_plan`, `spawn_subagent`, and `load_skill`.
  - Shell and Python tools pause their output pipes while the Host drains queued output. Resuming a compacted conversation or forking its current context seeks to the retained messages. Selecting a historical turn reads the full transcript. Readers and atomic rewrites process JSONL in batches.
  - Large compacted archives without a stored byte offset rebuild it on first resume. A small, checksummed `.jsonl.resume` file lets new Engine processes reuse it for the same file revision. A missing, damaged or unwritable index falls back to JSONL replay.
  - Workspace text search streams ripgrep matches and context lines, stopping at the first match beyond the result limit. The built-in directory walker handles systems without ripgrep.
  - Consecutive read-only / isolated tool calls and sibling subagents run in parallel (bounded concurrency), while mutating/interactive tools serialize cleanly. Granular scoped session grants (`computePermissionGrant`) and structured `ApprovalRiskView` govern `ask`/`auto`/`full` modes.
  - Parallel fault-tolerant MCP server startup (`Promise.allSettled`), server instruction injection, `mcp_list_resources` / `mcp_read_resource`, multimodal MCP image content extraction, bounded text outputs, and transparent single-retry reconnection.
- **OS execution sandbox (`src/sandbox.ts`)**: Sensitive host path guard (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, `~/.config/gh`, `~/.config/gcloud`, `~/.npmrc`, `~/.netrc`, `~/.git-credentials`, browser profiles/cookies, `<RAMULUS_HOME>/host/vault*`, `<RAMULUS_HOME>/host/token`), canonical symlink path fencing, broad secret env stripping (preserving scoped `RAMULUS_AGENT_TOKEN`), optional network isolation (`(deny network*)` / `--unshare-net`, enabled by default for package-free `run_python`), honest sandbox status/warnings, and fail-closed `RAMULUS_ENGINE_REQUIRE_SANDBOX=1` support.
- **Resilient session persistence (`src/session-store.ts`)**: Crash-tolerant JSONL sessions with per-turn `turnIndex` anchors, atomic header-preserving `rewrite`, tool-call history sanitization (guaranteeing zero dangling `tool_use` on cancel/abort), boundary-safe non-destructive `compaction` records (plus automatic context-window compaction), lossless turn-level `fork` (`fromTurnIndex` / `fromNativeTurnId`), bounded head/tail + `(mtimeMs, size)` LRU cached `listNativeSessions` / `scanAll` / `scanEngineSessions`, and bounded streaming `readNativeHistory` / `readNativeHistoryPage`. The first page builds a bounded in-memory index of turn offsets. Later pages seek within the same file revision. Rewritten or appended files rebuild the index on their next read.

- Entry: `src/index.ts`
- Workspace dependencies: `@ramulus/core`, `@ramulus/mcp-client`

[Source organization](../../docs/en/architecture/source-organization.md) · [Layering](../../docs/en/architecture/layering.md)
