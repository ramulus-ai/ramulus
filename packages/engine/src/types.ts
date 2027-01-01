// Shared internal and public types for @ramulus/engine.
import type { Api, Model } from "@earendil-works/pi-ai";
import type { CodemodeStoreWrites } from "@earendil-works/pi-codemode";
import type { DiscoveryNamespace } from "@earendil-works/pi-codemode/discovery";
import type { AgentErrorCode, AuthSource, EffortDelivery, GenuiPublishInput, GenuiSurfaceMeta } from "@ramulus/core";

export type EngineProviderKind = "anthropic" | "openai-compatible" | "gemini";

export interface EngineProviderConfig {
  id: string;
  provider: string;
  kind: EngineProviderKind;
  label: string;
  source: AuthSource;
  apiKey: string;
  baseUrl: string;
  openAiBaseUrlIsApiRoot?: boolean;
  modelRoutes?: ReadonlyMap<string, EngineProviderConfig>;
  catalogOnly?: boolean;
  piModel?: Model<Api>;
  headers?: Record<string, string> | undefined;
  /** Optional bounded output budget for direct provider calls. */
  maxTokens?: number | undefined;
  /** OpenAI-compatible gateways may use the legacy completion field name. */
  openAiMaxTokensField?: "max_tokens" | "max_completion_tokens" | undefined;
  /** Optional static fallback model IDs if /models endpoint isn't available. */
  defaultModels?: string[] | undefined;
}

export interface EngineBeforeMutateContext {
  cwd: string;
  sessionId: string;
}

export interface EnginePublishGenuiContext {
  env: NodeJS.ProcessEnv;
  sessionId: string;
  signal: AbortSignal;
}

export interface DirectComputerHttpRequest {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  body?: unknown;
  headers?: Record<string, string> | undefined;
  signal: AbortSignal;
}

export interface DirectComputerHttpResponse {
  status: number;
  ok: boolean;
  bodyText: string;
  json: unknown;
}

export interface DirectComputerTransport {
  request(req: DirectComputerHttpRequest): Promise<DirectComputerHttpResponse>;
  close?(): Promise<void> | void;
}

export interface EngineAdapterOptions {
  toolMode?: "codemode" | "direct";
  codeModeStore?: "memory" | "session";
  pi?: import("./pi.ts").PiImportOptions;
  /** Host-owned data directory where built-in engine sessions are persisted. */
  dataDir: string;
  /** Dynamic provider resolver (combines Host SecretVault, local services, and host env). */
  resolveProviders?: (env?: NodeJS.ProcessEnv) => Promise<EngineProviderConfig[]>;
  env?: NodeJS.ProcessEnv | undefined;
  /** Optional hook invoked immediately before built-in tools mutate a file on disk. */
  onBeforeMutateFile?: ((absPath: string, ctx: EngineBeforeMutateContext) => Promise<void> | void) | undefined;
  /** Optional Host-authorized callback invoked by the `create_genui` built-in tool. */
  onPublishGenui?:
    | ((input: GenuiPublishInput, ctx: EnginePublishGenuiContext) => Promise<GenuiSurfaceMeta>)
    | undefined;
  /** Optional persistent transport client for the direct `computer_action` tool (bypasses shell/CLI overhead). */
  directComputerTransport?: DirectComputerTransport | undefined;
  /** Optional custom fetch implementation (used by providers and web tools for deterministic testing). */
  fetch?: typeof globalThis.fetch | undefined;
  /** Optional SSE idle timeout in milliseconds (default 90_000). */
  streamIdleTimeoutMs?: number | undefined;
  /** Optional max transient retries per LLM request (default 2). */
  maxRetries?: number | undefined;
}

export interface EngineImagePart {
  mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif";
  /** Inline base64 data (used in-memory or for tiny images). */
  base64?: string | undefined;
  /** Optional on-disk path for compact JSONL persistence and lazy rehydration. */
  filePath?: string | undefined;
  name?: string | undefined;
}

export interface EngineDocumentPart {
  mimeType: "application/pdf";
  /** Inline base64 data (used in-memory when dispatching to Anthropic/Gemini). */
  base64?: string | undefined;
  /** Optional on-disk path for compact JSONL persistence and lazy rehydration. */
  filePath?: string | undefined;
  name?: string | undefined;
}

export interface EngineToolCall {
  id: string;
  name: string;
  argumentsJson: string;
  /** Optional Gemini 2.5+/3+ thinking signature required during multi-step function-call loops. */
  thoughtSignature?: string | undefined;
}

export type EngineMessage =
  | { role: "system"; content: string; turnIndex?: number | undefined }
  | {
      role: "user";
      text: string;
      images?: EngineImagePart[] | undefined;
      documents?: EngineDocumentPart[] | undefined;
      isCompactionSummary?: boolean | undefined;
      codeState?: CodemodeStoreWrites;
      timestamp: number;
      turnIndex?: number | undefined;
    }
  | {
      role: "assistant";
      text: string;
      reasoning?: string | undefined;
      /** Optional Anthropic extended-thinking block signature for multi-step tool-use replay. */
      reasoningSignature?: string | undefined;
      responseReasoning?: ResponseReasoning;
      toolCalls?: EngineToolCall[] | undefined;
      timestamp: number;
      turnIndex?: number | undefined;
    }
  | {
      role: "tool";
      toolCallId: string;
      name: string;
      codeState?: CodemodeStoreWrites;
      content: string;
      isError?: boolean | undefined;
      /** Optional images returned by read_image or multimodal MCP tools. */
      images?: EngineImagePart[] | undefined;
      timestamp: number;
      turnIndex?: number | undefined;
    };

export interface EngineToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  namespace?: DiscoveryNamespace;
}

export interface StreamTurnRequest {
  provider: EngineProviderConfig;
  model: string;
  effort: string | null;
  systemPrompt: string;
  messages: EngineMessage[];
  tools: EngineToolDefinition[];
  signal: AbortSignal;
  onTextDelta: (delta: string) => void;
  onReasoningDelta: (delta: string) => void;
  /** Raw response bytes consumed from the provider stream. */
  onBytes?: ((bytes: number) => void) | undefined;
  onRetry?:
    | ((info: {
        attempt: number;
        maxAttempts: number;
        delayMs: number;
        message: string;
        code?: AgentErrorCode | null;
      }) => void)
    | undefined;
  fetch?: typeof globalThis.fetch | undefined;
  /** Optional SSE idle timeout in milliseconds (default 90_000). */
  idleTimeoutMs?: number | undefined;
  /** Optional max transient retries before failing (default 2). */
  maxRetries?: number | undefined;
  /** Prevent compatibility fallbacks from issuing a second provider request. */
  singleRequest?: boolean | undefined;
  /** Reject malformed or incomplete native Anthropic and Gemini text streams. */
  requireCompleteText?: boolean | undefined;
}

interface ResponseReasoning {
  provider: string;
  model: string;
  signatures: string[];
}

export interface StreamTurnResult {
  effortDelivery?: EffortDelivery;
  text: string;
  reasoning: string;
  reasoningSignature?: string | undefined;
  responseReasoning?: ResponseReasoning;
  toolCalls: EngineToolCall[];
  usage: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    costUsd?: number | null | undefined;
  };
  stopReason: "end_turn" | "tool_use" | "max_tokens";
}
