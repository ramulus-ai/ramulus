import {
  type Api,
  type AssistantMessage,
  clampThinkingLevel,
  type Message,
  type Model,
  normalizeContext,
  type OpenAIResponsesOptions,
} from "@earendil-works/pi-ai";
import { AgentFailure, canonicalizeEffort, classifyAgentFailure } from "@ramulus/core";
import type { EngineMessage, StreamTurnRequest, StreamTurnResult } from "./types.ts";

function piMessage(message: EngineMessage, model: Model<Api>): Message {
  if (message.role === "system") return { ...message, timestamp: 0 };
  if (message.role === "assistant") {
    const content: AssistantMessage["content"] = [];
    const prior = message.responseReasoning;
    if (model.api === "openai-responses" && prior?.provider === model.provider && prior.model === model.id) {
      for (const thinkingSignature of prior.signatures)
        content.push({ type: "thinking", thinking: "", thinkingSignature });
    } else if (model.api === "openai-completions" && message.reasoning && !prior) {
      content.push({ type: "thinking", thinking: message.reasoning });
    }
    if (message.text) content.push({ type: "text", text: message.text });
    for (const call of message.toolCalls ?? []) {
      let args = {};
      try {
        args = JSON.parse(call.argumentsJson);
      } catch {}
      content.push({ type: "toolCall", name: call.name, id: call.id, arguments: args });
    }
    const counts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 };
    return {
      role: "assistant",
      api: model.api,
      provider: model.provider,
      model: model.id,
      content,
      stopReason: message.toolCalls?.length ? "toolUse" : "stop",
      usage: { ...counts, cost: { ...counts, total: 0 } },
      timestamp: message.timestamp,
    };
  }
  const content = [
    { type: "text" as const, text: message.role === "user" ? message.text : message.content },
    ...(message.images ?? []).flatMap((part) =>
      part.base64 ? [{ type: "image" as const, mimeType: part.mimeType, data: part.base64 }] : [],
    ),
  ];
  return message.role === "user"
    ? { role: "user", content, timestamp: message.timestamp }
    : {
        role: "toolResult",
        toolCallId: message.toolCallId,
        toolName: message.name,
        content,
        isError: !!message.isError,
        timestamp: message.timestamp,
      };
}

function piResult(message: AssistantMessage): StreamTurnResult {
  const signatures = message.content.flatMap((block) =>
    block.type === "thinking" && block.thinkingSignature ? [block.thinkingSignature] : [],
  );
  const toolCalls = message.content.flatMap((block) => {
    if (block.type !== "toolCall") return [];
    if (block.argumentsError) throw new AgentFailure("protocol_error", "Pi received invalid tool arguments.");
    return [{ name: block.name, id: block.id, argumentsJson: JSON.stringify(block.arguments) }];
  });
  const { input, output, cacheRead, cacheWrite, cost } = message.usage;
  return {
    text: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""),
    reasoning: message.content.flatMap((block) => (block.type === "thinking" ? [block.thinking] : [])).join(""),
    ...(signatures.length && message.api === "openai-responses"
      ? {
          responseReasoning: { provider: message.provider, model: message.model, signatures },
        }
      : {}),
    toolCalls,
    stopReason: toolCalls.length ? "tool_use" : message.stopReason === "length" ? "max_tokens" : "end_turn",
    usage: {
      inputTokens: input + cacheRead + cacheWrite,
      outputTokens: output,
      cacheReadTokens: cacheRead,
      cacheWriteTokens: cacheWrite,
      costUsd: cost.total || null,
    },
  };
}

export async function streamPiOpenAi(
  req: StreamTurnRequest,
  model: Model<Api>,
  effort: string | null,
  httpError: (status: number, body: string, label: string, retryAfter: string | null) => AgentFailure,
): Promise<StreamTurnResult> {
  const context = normalizeContext({
    systemPrompt: req.systemPrompt,
    messages: req.messages.map((message) => piMessage(message, model)),
    tools: req.tools.map(({ name, description, inputSchema }) => ({ name, description, parameters: inputSchema })),
  });
  const controller = new AbortController();
  const timeout = req.idleTimeoutMs ?? 90_000;
  const timer = timeout > 0 ? setTimeout(() => controller.abort(), timeout) : undefined;
  const signal = AbortSignal.any([controller.signal, req.signal]);
  const headers = new Headers(req.provider.headers);
  if (req.provider.apiKey && !headers.has("authorization"))
    headers.set("Authorization", `Bearer ${req.provider.apiKey}`);
  headers.set("Content-Type", "application/json");
  let status = 0;
  let retryAfter: string | null = null;
  const requested = effort === "ultra" ? "max" : effort;
  const level =
    requested === "minimal" ||
    requested === "low" ||
    requested === "medium" ||
    requested === "high" ||
    requested === "xhigh" ||
    requested === "max"
      ? clampThinkingLevel(model, requested)
      : "off";
  let sent: string | null = null;
  const options = {
    apiKey: req.provider.apiKey || "unused",
    signal,
    maxRetries: 0,
    maxTokens: model.maxTokens,
    cacheRetention: "none",
    ...(level !== "off" ? { reasoningEffort: level } : {}),
    onPayload(payload) {
      const body = payload as { reasoning_effort?: unknown; reasoning?: { effort?: unknown } };
      const wire = body.reasoning_effort ?? body.reasoning?.effort;
      sent = typeof wire === "string" ? canonicalizeEffort(wire) || null : null;
    },
    fetch: async (url, init) => {
      const response = await (req.fetch ?? globalThis.fetch)(url, { ...init, headers, redirect: "error" });
      status = response.status;
      retryAfter = response.headers.get("retry-after");
      timer?.refresh();
      return response;
    },
    onProviderStreamEvent() {
      timer?.refresh();
    },
  } satisfies OpenAIResponsesOptions;
  try {
    const stream =
      model.api === "openai-responses"
        ? (await import("@earendil-works/pi-ai/api/openai-responses")).stream(
            model as Model<"openai-responses">,
            context,
            options,
          )
        : (await import("@earendil-works/pi-ai/api/openai-completions")).stream(
            model as Model<"openai-completions">,
            context,
            options,
          );
    let emittedText = false;
    let emittedThinking = false;
    for await (const event of stream) {
      if (controller.signal.aborted) throw new AgentFailure("transport_lost", "Pi provider stream stalled.", true);
      req.signal.throwIfAborted();
      if (event.type === "text_delta") {
        emittedText = true;
        req.onTextDelta(event.delta);
      } else if (event.type === "thinking_delta") {
        emittedThinking = true;
        req.onReasoningDelta(event.delta);
      } else if (event.type === "done") {
        const result = piResult(event.message);
        if (!emittedText && result.text) req.onTextDelta(result.text);
        if (!emittedThinking && result.reasoning) req.onReasoningDelta(result.reasoning);
        if (effort) result.effortDelivery = { requested: req.effort, sent };
        return result;
      } else if (event.type === "error") {
        const message = event.error.errorMessage ?? "Pi provider request failed.";
        if (status >= 400) throw httpError(status, message, req.provider.label, retryAfter);
        throw new AgentFailure(classifyAgentFailure(message, status ? "protocol_error" : "network_error"), message);
      }
    }
    throw new AgentFailure("transport_lost", "Pi provider stream ended without a result.", true);
  } finally {
    clearTimeout(timer);
  }
}
