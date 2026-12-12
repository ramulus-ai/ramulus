import { describe, expect, it } from "vitest";
import { AgentEventQueue } from "./agent-event-queue.ts";

describe("Agent output backpressure", () => {
  it("releases at the low water mark and drains all buffered events after end", async () => {
    const queue = new AgentEventQueue();
    const flow: boolean[] = [];
    queue.onPressureChange = (paused) => flow.push(paused);
    const text = "x".repeat(140_000);
    for (const callId of ["a", "b", "c"])
      queue.push({ type: "tool.updated", callId, title: null, diffs: null, outputDelta: text });
    const drained = queue.drain;
    expect(drained).toBeDefined();
    const it = queue[Symbol.asyncIterator]();
    await it.next();
    await it.next();
    expect(flow).toEqual([true]);
    queue.end();
    await drained;
    expect(flow).toEqual([true, false]);
    expect(await it.next()).toMatchObject({ value: { callId: "c" } });
    expect((await it.next()).done).toBe(true);
  });
});
