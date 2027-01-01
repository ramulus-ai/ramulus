import { expect, it, vi } from "vitest";
import { readReviewResponse } from "./review-response.ts";

function event(delta: unknown, finish_reason: string | null = null) {
  return `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\r\n\r\n`;
}
const delta = event({ role: "assistant", content: "你好" });
const finish = event({}, "stop");
const done = "data: [DONE]\n\n";
const counts = 'data: {"choices":[],"usage":{"prompt_tokens":31,"completion_tokens":2,"other":"private"}}\n\n';
const read = (text: string, onBytes = vi.fn(), split = false) =>
  readReviewResponse(
    new ReadableStream<Uint8Array>({
      start(c) {
        const bytes = new TextEncoder().encode(text);
        if (split) for (const byte of bytes) c.enqueue(Uint8Array.of(byte));
        else c.enqueue(bytes);
        c.close();
      },
    }),
    "text/event-stream",
    new AbortController().signal,
    onBytes,
  );

it("counts UTF-8 bytes across split events and projects only reported usage", async () => {
  const onBytes = vi.fn();
  const result = await read(
    `: keepalive\r\n${delta}${event({ content: "!" })}${finish}${counts}${done}`,
    onBytes,
    true,
  );
  expect(onBytes.mock.calls).toEqual([[6], [7]]);
  expect(result).toEqual({ answer: "你好!", usage: { inputTokens: 31, outputTokens: 2 } });
  expect(await read(delta + finish + done)).toEqual({ answer: "你好" });
});

it.each([
  ["truncated", delta + finish],
  ["unfinished", delta + done],
  ["refused", delta + event({ refusal: "no" }, "stop") + done],
  ["tool", delta + event({ tool_calls: [{ id: "tool" }] }, "stop") + done],
  ["forged", delta + finish + event({ content: "hidden" }) + done],
  ["excess", event({ content: "你".repeat(5600) }, "stop") + done],
  ["over budget", delta + finish + counts.replace('"completion_tokens":2', '"completion_tokens":1025') + done],
  ["wrong order", delta + counts + finish + done],
  ["duplicate", delta + finish + counts + counts + done],
  ["error event", `${delta + finish}event: error\n${done}`],
  ["event flood", event({}).repeat(2049) + delta + finish + done],
  ["wire quota", `:${"a".repeat(524288)}\n${delta}${finish}${done}`],
])("rejects %s without treating a partial answer as final", async (_name, body) => {
  await expect(read(body)).rejects.toThrow();
});
