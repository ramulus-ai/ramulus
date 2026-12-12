import { AgentFailure } from "@ramulus/core";
import { describe, expect, it } from "vitest";
import { isContextLengthFailure, streamProviderTurn } from "./providers.ts";
import type { EngineProviderConfig, StreamTurnRequest } from "./types.ts";

function sseResponse(events: string[], status = 200, headers: Record<string, string> = {}): Response {
  const payload = events.join("");
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "content-type": "text/event-stream", ...headers },
  });
}

function makeReq(
  provider: EngineProviderConfig,
  fetchFn: typeof fetch,
  overrides: Partial<StreamTurnRequest> = {},
): StreamTurnRequest {
  return {
    provider,
    model: provider.defaultModels?.[0] ?? "test-model",
    effort: null,
    systemPrompt: "You are a test assistant.",
    messages: [{ role: "user", text: "hi", timestamp: Date.now() }],
    tools: [],
    signal: new AbortController().signal,
    onTextDelta: () => {},
    onReasoningDelta: () => {},
    fetch: fetchFn,
    maxRetries: 0,
    ...overrides,
  };
}

describe("engine provider error classification, SSE error parsing, and retry notices", () => {
  const openai: EngineProviderConfig = {
    id: "openai-test",
    provider: "openai",
    kind: "openai-compatible",
    label: "OpenAI",
    source: "host_env",
    apiKey: "sk-test",
    baseUrl: "https://api.example.test/v1",
    defaultModels: ["gpt-5"],
  };

  const anthropic: EngineProviderConfig = {
    id: "anthropic-test",
    provider: "anthropic",
    kind: "anthropic",
    label: "Anthropic",
    source: "host_env",
    apiKey: "sk-ant-test",
    baseUrl: "https://api.anthropic.test",
    defaultModels: ["claude-sonnet-4"],
  };

  const gemini: EngineProviderConfig = {
    id: "gemini-test",
    provider: "google",
    kind: "gemini",
    label: "Gemini",
    source: "host_env",
    apiKey: "gm-test",
    baseUrl: "https://generativelanguage.test",
    defaultModels: ["gemini-2.5-pro"],
  };

  it("unwraps OpenAI JSON billing error and surfaces clean message, nativeCode, and detail", async () => {
    const fetchFn: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: {
            code: "insufficient_quota",
            type: "insufficient_quota",
            message: "You exceeded your current quota, please check your plan and billing details.",
          },
        }),
        { status: 429, headers: { "content-type": "application/json" } },
      );

    let caught: unknown;
    try {
      await streamProviderTurn(makeReq(openai, fetchFn));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AgentFailure);
    const failure = caught as AgentFailure;
    expect(failure.code).toBe("billing_required");
    expect(failure.retryable).toBe(false);
    expect(failure.nativeCode).toBe("insufficient_quota");
    expect(failure.message).toContain("HTTP 429");
    expect(failure.message).toContain("You exceeded your current quota");
    expect(failure.detail).toContain("insufficient_quota");
  });

  it("invokes onRetry with structured attempt/delay and succeeds after transient 429", async () => {
    let calls = 0;
    const retries: Array<{ attempt: number; maxAttempts: number; delayMs: number; message: string }> = [];
    const fetchFn: typeof fetch = async () => {
      calls++;
      if (calls === 1) {
        return new Response(JSON.stringify({ error: { code: "rate_limit_exceeded", message: "Too many requests" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "0" },
        });
      }
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"Recovered!"},"finish_reason":null}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n',
        "data: [DONE]\n\n",
      ]);
    };

    const res = await streamProviderTurn(
      makeReq(openai, fetchFn, {
        maxRetries: 2,
        onRetry: (info) => retries.push(info),
      }),
    );
    expect(res.text).toBe("Recovered!");
    expect(calls).toBe(2);
    expect(retries).toHaveLength(1);
    expect(retries[0]?.attempt).toBe(1);
    expect(retries[0]?.maxAttempts).toBe(2);
    expect(retries[0]?.message).toContain("Too many requests");
  });

  it("detects mid-stream OpenAI SSE error envelopes as context_overflow", async () => {
    const fetchFn: typeof fetch = async () =>
      sseResponse([
        'data: {"error":{"code":"context_length_exceeded","message":"This model\'s maximum context length is 128000 tokens"}}\n\n',
      ]);

    let caught: unknown;
    try {
      await streamProviderTurn(makeReq(openai, fetchFn));
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(AgentFailure);
    expect((caught as AgentFailure).code).toBe("context_overflow");
    expect(isContextLengthFailure(caught)).toBe(true);
  });

  it("classifies Anthropic SSE billing_error and overloaded_error accurately", async () => {
    const billingFetch: typeof fetch = async () =>
      sseResponse([
        'event: error\ndata: {"type":"error","error":{"type":"billing_error","message":"Your credit balance is too low"}}\n\n',
      ]);
    await expect(streamProviderTurn(makeReq(anthropic, billingFetch))).rejects.toMatchObject({
      code: "billing_required",
      nativeCode: "billing_error",
      retryable: false,
    });

    const overloadedFetch: typeof fetch = async () =>
      sseResponse([
        'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
      ]);
    await expect(streamProviderTurn(makeReq(anthropic, overloadedFetch))).rejects.toMatchObject({
      code: "overloaded",
      nativeCode: "overloaded_error",
      retryable: true,
    });
  });

  it("classifies Gemini SSE error frames and SAFETY blocks as content_filtered without emitting prose", async () => {
    const sseErrFetch: typeof fetch = async () =>
      sseResponse([
        'data: {"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Quota exceeded for model"}}\n\n',
      ]);
    await expect(streamProviderTurn(makeReq(gemini, sseErrFetch))).rejects.toMatchObject({
      code: "rate_limited",
      retryable: true,
    });

    const safetyFetch: typeof fetch = async () =>
      sseResponse(['data: {"promptFeedback":{"blockReason":"SAFETY"}}\n\n']);
    const deltas: string[] = [];
    await expect(
      streamProviderTurn(makeReq(gemini, safetyFetch, { onTextDelta: (d) => deltas.push(d) })),
    ).rejects.toMatchObject({
      code: "content_filtered",
      nativeCode: "SAFETY",
      retryable: false,
    });
    expect(deltas).toHaveLength(0);

    const candidateSafetyFetch: typeof fetch = async () =>
      sseResponse(['data: {"candidates":[{"finishReason":"PROHIBITED_CONTENT","content":{"parts":[]}}]}\n\n']);
    await expect(streamProviderTurn(makeReq(gemini, candidateSafetyFetch))).rejects.toMatchObject({
      code: "content_filtered",
      nativeCode: "PROHIBITED_CONTENT",
      retryable: false,
    });
  });

  it("classifies fetch transport failures as retryable network_error", async () => {
    const fetchFn: typeof fetch = async () => {
      throw new TypeError("fetch failed: ECONNRESET");
    };
    await expect(streamProviderTurn(makeReq(openai, fetchFn))).rejects.toMatchObject({
      code: "network_error",
      retryable: true,
    });
  });
});
