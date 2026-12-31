import { readSse } from "@ramulus/client";
import { type PluginModelUsage, pluginReviewMaxBytes } from "@ramulus/core";
import { z } from "zod";

// Only the final, validated answer may leave the adapter. Until then the
// operator can see a byte count, never a fragment of an unverified reply.
const message = z.object({
  role: z.literal("assistant"),
  content: z.string().min(1).max(pluginReviewMaxBytes),
  tool_calls: z.array(z.never()).length(0).nullish(),
  function_call: z.null().optional(),
  refusal: z.null().optional(),
});
const usage = z
  .object({
    prompt_tokens: z.int().nonnegative().optional(),
    completion_tokens: z.int().min(0).max(1024),
  })
  .transform(
    ({ prompt_tokens, completion_tokens }): PluginModelUsage => ({
      ...(prompt_tokens === undefined ? {} : { inputTokens: prompt_tokens }),
      outputTokens: completion_tokens,
    }),
  );
const envelope = z.object({ usage: usage.nullish(), error: z.null().optional() });
const response = envelope.extend({
  choices: z.array(z.object({ finish_reason: z.literal("stop"), message })).length(1),
});
const chunk = envelope.extend({
  choices: z
    .array(
      z.object({
        index: z.literal(0).optional(),
        finish_reason: z.literal("stop").nullish(),
        delta: message.extend({
          role: z.literal("assistant").optional(),
          content: z.string().max(pluginReviewMaxBytes).nullish(),
        }),
      }),
    )
    .max(1),
});

function invalid(): never {
  throw Error("Invalid model reply");
}

export async function readReviewResponse(
  body: ReadableStream<Uint8Array>,
  media: string,
  signal: AbortSignal,
  onBytes: (received: number) => void,
): Promise<{ answer: string; usage?: PluginModelUsage }> {
  signal.throwIfAborted();
  if (media === "application/json") {
    // A gateway can return a complete response to the same POST. Never
    // retry a dispatched request to negotiate a different response mode.
    const reader = body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let json = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        size += value.byteLength;
        if (size > 131072) invalid();
        json += decoder.decode(value, { stream: true });
      }
      const result = response.parse(JSON.parse(json + decoder.decode()));
      const answer = result.choices[0]?.message.content;
      if (!answer || Buffer.byteLength(answer) > pluginReviewMaxBytes) invalid();
      return { answer, ...(result.usage ? { usage: result.usage } : {}) };
    } finally {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
  if (media !== "text/event-stream") invalid();
  let stopped = false;
  let answer = "";
  let size = 0;
  let events = 0;
  let counts: PluginModelUsage | undefined;
  for await (const event of readSse(body, signal, { maxBytes: 524288, fatalUtf8: true, readTimeoutMs: 30000 })) {
    signal.throwIfAborted();
    if (event.event !== "message" || ++events > 2048) invalid();
    if (event.data === "[DONE]") {
      if (!stopped || !answer.trim()) invalid();
      return { answer, ...(counts ? { usage: counts } : {}) };
    }
    const part = chunk.parse(JSON.parse(event.data));
    const choice = part.choices[0];
    if (choice) {
      if (stopped) invalid();
      const text = choice.delta.content;
      if (text) {
        size += Buffer.byteLength(text);
        if (size > pluginReviewMaxBytes) invalid();
        answer += text;
        onBytes(size);
      }
      stopped = choice.finish_reason === "stop";
    } else if (!part.usage) invalid();
    if (part.usage) {
      if (!stopped || counts) invalid();
      counts = part.usage;
    }
  }
  signal.throwIfAborted();
  return invalid();
}
