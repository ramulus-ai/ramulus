import { describe, expect, it, vi } from "vitest";
import {
  type CommandOutputEvent,
  CommandOutputHub,
  type CommandOutputSnapshot,
  capWireToolOutput,
} from "./command-output-hub.ts";

describe("CommandOutputHub & capWireToolOutput", () => {
  it("joins split surrogate pairs across subscriber flushes and ring wrap", () => {
    vi.useFakeTimers();
    const hub = new CommandOutputHub({ maxTailBytes: 1024, throttleMs: 10 });
    try {
      const events: CommandOutputEvent[] = [];
      hub.subscribe("a", "tool", (event) => events.push(event));
      hub.append("a", "tool", `${"x".repeat(1023)}\ud83d`);
      vi.advanceTimersByTime(500);
      expect(hub.snapshot("a", "tool")).toMatchObject({ totalBytes: 1023, text: "x".repeat(1023) });
      hub.append("a", "tool", "\ude0a");
      vi.advanceTimersByTime(500);
      hub.reconcile("a", "tool", `${"x".repeat(1023)}😊!`);
      expect(hub.complete("a", "tool")).toMatchObject({ totalBytes: 1028, text: `${"x".repeat(1019)}😊!` });
      expect(events.map((e) => e.delta)).toEqual(["x".repeat(1023), "😊", "!"]);
    } finally {
      hub.clear();
      vi.useRealTimers();
    }
  });

  it("settles an unpaired final unit once and lets a final result replace a pending fragment", () => {
    const hub = new CommandOutputHub();
    hub.append("a", "lone", "\ud83d");
    expect(hub.complete("a", "lone")).toMatchObject({ text: "\ufffd", totalBytes: 3 });
    hub.append("a", "pair", "\ud83d");
    hub.reconcile("a", "pair", "😊");
    expect(hub.complete("a", "pair")).toMatchObject({ text: "😊", totalBytes: 4 });
    hub.append("a", "clear", "\ud83d");
    hub.reconcile("a", "clear", "");
    expect(hub.complete("a", "clear")).toMatchObject({ text: "", totalBytes: 0 });
  });

  it.each([64, 512, 4096])("defers a 1 MiB stream of %i-byte chunks until the first read", (size) => {
    const hub = new CommandOutputHub();
    const chunk = "x".repeat(size);
    const count = (1024 * 1024) / size;
    const decode = vi.spyOn(Buffer.prototype, "toString");
    try {
      for (let i = 0; i < count; i++) hub.append("a", "tool", chunk);
      const writes = decode.mock.calls.length;
      const first = hub.snapshot("a", "tool");
      const second = hub.snapshot("a", "tool");
      const reads = decode.mock.calls.length;
      expect(writes).toBe(0);
      expect(reads).toBe(1);
      expect(second).toBe(first);
      expect(Object.isFrozen(first)).toBe(true);
      expect(first).toMatchObject({
        text: "x".repeat(64 * 1024),
        seq: count,
        totalBytes: 1024 * 1024,
        truncated: true,
      });
    } finally {
      decode.mockRestore();
    }
  });

  it.each([64, 512, 4096])("keeps a slow reader's reconnect independent across %i-byte chunks", (size) => {
    vi.useFakeTimers();
    const hub = new CommandOutputHub();
    try {
      const live = vi.fn<(event: CommandOutputEvent) => void>();
      const slow = vi.fn<(event: CommandOutputEvent) => void>();
      const replaced = vi.fn<(snapshot: CommandOutputSnapshot) => void>();
      const leaveLive = hub.trySubscribe("a", "tool", live, replaced);
      const disconnect = hub.subscribe("a", "tool", slow);
      hub.append("a", "tool", "start");
      vi.advanceTimersByTime(50);

      // The old connection still holds its first update when the new one opens.
      const chunks = Array.from({ length: (64 * 1024) / size }, (_, i) => `🚀${String(i).padStart(size - 7, ".")}界`);
      const last = chunks.pop()!;
      for (const chunk of chunks) hub.append("a", "tool", chunk);
      const leaveSlow = hub.trySubscribe("a", "tool", slow, replaced);
      const held = hub.snapshot("a", "tool");
      disconnect();
      disconnect();
      expect(hub.subscriberCount("a", "tool")).toBe(2);
      hub.append("a", "tool", last);
      hub.append("a", "tool", "!");
      vi.advanceTimersByTime(50);
      // One byte past the window cuts into the leading four-byte character.
      const fullTail = chunks.join("") + last;
      const trimmed = fullTail.slice("🚀".length);
      expect(live.mock.calls[1]?.[0].delta).toBe(`${trimmed}!`);
      expect(slow.mock.calls[1]?.[0].delta).toBe(`${last}!`);
      hub.reconcile("a", "tool", `start${fullTail}?`);
      expect(replaced).toHaveBeenCalledTimes(2);
      expect(replaced.mock.calls[0]?.[0]).toBe(replaced.mock.calls[1]?.[0]);
      expect(replaced.mock.calls[0]?.[0].text).toBe(`${trimmed}?`);
      hub.append("a", "tool", "end");
      const done = hub.complete("a", "tool", 23);
      expect(done).toMatchObject({ text: `${trimmed}?end`, totalBytes: 65536 + 9, truncated: true, exitCode: 23 });
      expect(Buffer.byteLength(done!.text)).toBe(64 * 1024);
      expect(held?.text).toBe(`start${chunks.join("")}`);
      expect(hub.complete("a", "tool", 0)).toBe(done);
      hub.clear();
      for (const reader of [live, slow]) {
        expect(reader.mock.calls.map(([event]) => event.type)).toEqual(["delta", "delta", "complete"]);
        expect(reader.mock.calls[2]?.[0]).toMatchObject({ delta: "end", exitCode: 23, seq: done?.seq });
      }
      leaveLive?.();
      leaveSlow?.();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      hub.clear();
      vi.useRealTimers();
    }
  });

  it("does not reuse a stale wrapped delta or repeat a nested exit during delivery", () => {
    vi.useFakeTimers();
    const hub = new CommandOutputHub({ maxTailBytes: 1024 });
    try {
      const next = "b".repeat(1024);
      const received: CommandOutputEvent[] = [];
      const last = vi.fn();
      hub.subscribe("a", "tool", (event) => {
        if (!event.completed) hub.append("a", "tool", next);
      });
      hub.subscribe("a", "tool", (event) => {
        received.push(event);
        if (!event.completed) hub.complete("a", "tool", 17);
      });
      hub.subscribe("a", "tool", last);
      hub.append("a", "tool", "a".repeat(1024));
      vi.advanceTimersByTime(100);
      expect(received).toMatchObject([
        { type: "delta", seq: 2, delta: next },
        { type: "complete", seq: 3, delta: "", exitCode: 17 },
      ]);
      expect(last).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ delta: next, exitCode: 17, seq: 3 }));
    } finally {
      hub.clear();
      vi.useRealTimers();
    }
  });

  it("delivers a correction before exit even if a snapshot callback completes the command", () => {
    const hub = new CommandOutputHub();
    const received: (CommandOutputEvent | CommandOutputSnapshot)[] = [];
    hub.append("a", "tool", "original");
    hub.trySubscribe(
      "a",
      "tool",
      () => {},
      () => hub.complete("a", "tool", 7),
    );
    hub.trySubscribe(
      "a",
      "tool",
      (event) => received.push(event),
      (snapshot) => received.push(snapshot),
    );
    hub.reconcile("a", "tool", "");
    expect(received).toMatchObject([
      { text: "", seq: 2, completed: false },
      { type: "complete", delta: "", seq: 3, exitCode: 7 },
    ]);
    hub.clear();
  });

  it("cancels an evicted reader during exit without detaching a replacement under the same key", () => {
    const hub = new CommandOutputHub({ maxCommands: 8 });
    try {
      for (let i = 0; i < 7; i++) {
        hub.subscribe("a", String(i), () => {});
        hub.append("a", String(i), "pinned");
      }
      const reader = vi.fn();
      hub.subscribe("a", "tool", () => {
        hub.append("a", "new", "evict");
        hub.subscribe("a", "tool", reader);
        cancel();
      });
      const cancel = hub.subscribe("a", "tool", reader);
      hub.append("a", "tool", "old");
      hub.complete("a", "tool", 9);
      expect(reader).not.toHaveBeenCalled();
      hub.append("a", "tool", "new");
      cancel();
      expect(hub.subscriberCount("a", "tool")).toBe(1);
      hub.complete("a", "tool", 0);
      expect(reader).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ delta: "new", exitCode: 0 }));
    } finally {
      hub.clear();
    }
  });

  it("preserves UTF-8 through wrap, mid-burst joins and an immediate nonzero exit", () => {
    vi.useFakeTimers();
    try {
      const hub = new CommandOutputHub({ maxTailBytes: 1024 });
      const first: CommandOutputEvent[] = [];
      const second: CommandOutputEvent[] = [];
      hub.subscribe("a", "tool", (event) => first.push(event));
      hub.append("a", "tool", "a".repeat(1023));
      hub.subscribe("a", "tool", (event) => second.push(event));
      hub.append("a", "tool", "😊测试");
      vi.advanceTimersByTime(50);
      expect(first[0]?.delta).toBe(`${"a".repeat(1014)}😊测试`);
      expect(first[0]?.delta).toBe(hub.snapshot("a", "tool")?.text);
      expect(second[0]?.delta).toBe("😊测试");
      hub.append("a", "tool", "z".repeat(1015));
      const done = hub.complete("a", "tool", 17);
      expect(done).toMatchObject({
        text: `测试${"z".repeat(1015)}`,
        totalBytes: 2048,
        truncated: true,
        exitCode: 17,
        completed: true,
      });
      expect(first.at(-1)).toMatchObject({ type: "complete", delta: "z".repeat(1015), exitCode: 17 });
      expect(second.at(-1)).toEqual(first.at(-1));
      hub.append("a", "tool", "late");
      expect(hub.complete("a", "tool", 0)).toBe(done);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("corrects pending output and delivers only verified suffixes after a reader has seen progress", () => {
    const hub = new CommandOutputHub();
    const events: CommandOutputEvent[] = [];
    hub.subscribe("a", "tool", (event) => events.push(event));
    hub.append("a", "tool", "old".repeat(50000));
    hub.reconcile("a", "tool", "new");
    expect(hub.complete("a", "tool", 2)).toMatchObject({ text: "new", truncated: false, totalBytes: 3 });
    expect(events).toMatchObject([{ type: "complete", delta: "new", exitCode: 2 }]);
    hub.append("a", "other", "原");
    hub.subscribe("a", "other", (event) => events.push(event));
    hub.reconcile("a", "other", "原文");
    expect(hub.complete("a", "other")).toMatchObject({ text: "原文", totalBytes: 6 });
    expect(events.at(-1)?.delta).toBe("文");
    for (const changed of [true, false]) {
      const id = String(changed);
      const body = "界".repeat(24000);
      hub.append("a", id, `A${body}`);
      const replace = vi.fn();
      hub.trySubscribe("a", id, (event) => events.push(event), replace);
      hub.append("a", id, "pending");
      hub.reconcile("a", id, `${(changed ? "B" : "A") + body}pending!`);
      if (changed) {
        expect(replace).toHaveBeenCalledExactlyOnceWith(hub.snapshot("a", id));
        expect(hub.snapshot("a", id)).toMatchObject({ truncated: true, completed: false, seq: 3 });
      } else expect(replace).not.toHaveBeenCalled();
      hub.complete("a", id);
      expect(events.at(-1)?.delta).toBe(changed ? "" : "pending!");
    }
  });

  it("replaces already delivered text for active readers once, including an authoritative clear", () => {
    vi.useFakeTimers();
    const hub = new CommandOutputHub();
    try {
      const events: CommandOutputEvent[] = [];
      const first = vi.fn();
      const second = vi.fn();
      const cancelled = vi.fn();
      hub.trySubscribe("a", "tool", (event) => events.push(event), first);
      hub.append("a", "tool", "seen");
      vi.advanceTimersByTime(50);
      hub.trySubscribe("a", "tool", () => {}, second);
      const leave = hub.trySubscribe("a", "tool", () => {}, cancelled);
      leave?.();
      hub.append("a", "tool", "pending");
      hub.reconcile("a", "tool", "");
      const corrected = hub.snapshot("a", "tool");
      expect(corrected).toMatchObject({ text: "", totalBytes: 0, truncated: false, completed: false, seq: 3 });
      expect(first.mock.calls[0]?.[0]).toBe(corrected);
      expect(second.mock.calls[0]?.[0]).toBe(corrected);
      hub.complete("a", "tool", 4);
      hub.reconcile("a", "tool", "late");
      expect(events).toMatchObject([
        { type: "delta", delta: "seen", seq: 1 },
        { type: "complete", delta: "", totalBytes: 0, exitCode: 4, seq: 4 },
      ]);
      expect(first).toHaveBeenCalledTimes(1);
      expect(second).toHaveBeenCalledTimes(1);
      expect(cancelled).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      hub.clear();
      vi.useRealTimers();
    }
  });

  it("bounds one oversized chunk and drops the pending timer when its last reader leaves", () => {
    vi.useFakeTimers();
    try {
      const hub = new CommandOutputHub({ maxTailBytes: 1024 });
      const listener = vi.fn();
      const leave = hub.subscribe("a", "tool", listener);
      hub.append("a", "tool", "界".repeat(3000));
      leave();
      expect(vi.getTimerCount()).toBe(0);
      expect(hub.snapshot("a", "tool")).toMatchObject({ text: "界".repeat(341), totalBytes: 9000 });
      expect(listener).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps all 128 subscribed commands live when another command writes", () => {
    vi.useFakeTimers();
    const hub = new CommandOutputHub();
    try {
      const events = Array.from({ length: 128 }, () => [] as CommandOutputEvent[]);
      for (const [i, received] of events.entries()) {
        hub.subscribe("a", String(i), (event) => received.push(event));
        hub.append("a", String(i), "start");
      }
      hub.append("a", "unobserved", "no slot");
      expect(hub.snapshot("a", "unobserved")).toBeNull();
      const waiting: CommandOutputEvent[] = [];
      const corrected = vi.fn();
      hub.trySubscribe("a", "next", (event) => waiting.push(event), corrected);
      hub.append("a", "next", "界");
      expect(hub.activeCount()).toBe(128);
      expect(hub.snapshot("a", "next")).toMatchObject({ text: "", totalBytes: 3, truncated: true, completed: false });
      vi.advanceTimersByTime(50);
      for (const received of events) {
        expect(received).toMatchObject([{ type: "delta", delta: "start", completed: false }]);
      }

      // A real completion frees a pinned slot even before its SSE listener detaches.
      hub.append("a", "0", "end");
      hub.complete("a", "0", 17);
      expect(events[0]?.at(-1)).toMatchObject({ type: "complete", delta: "end", exitCode: 17 });
      hub.append("a", "next", "tail");
      expect(hub.activeCount()).toBe(128);
      expect(hub.snapshot("a", "next")).toMatchObject({ text: "tail", totalBytes: 7, truncated: true, seq: 2 });
      vi.advanceTimersByTime(50);
      expect(waiting).toMatchObject([{ type: "delta", delta: "tail", seq: 2 }]);
      hub.reconcile("a", "next", "界tail!");
      expect(corrected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: "界tail!", truncated: false }));
      expect(hub.complete("a", "next", 0)).toMatchObject({ text: "界tail!", totalBytes: 8, truncated: false });
      expect(waiting.at(-1)).toMatchObject({ type: "complete", delta: "", exitCode: 0 });
      expect(hub.snapshot("a", "1")?.completed).toBe(false);
    } finally {
      hub.clear();
      vi.useRealTimers();
    }
  });

  it("delivers the actual exit once to waiting readers without borrowing another command's tail", () => {
    const hub = new CommandOutputHub({ maxCommands: 8 });
    try {
      for (let i = 0; i < 8; i++) {
        hub.subscribe("a", String(i), () => {});
        hub.append("a", String(i), "running");
      }
      const events: CommandOutputEvent[] = [];
      const leave = hub.subscribe("a", "overflow", (event) => events.push(event));
      const cancelled = vi.fn();
      const cancel = hub.subscribe("a", "overflow", cancelled);
      hub.append("a", "overflow", "progress");
      cancel();
      hub.reconcile("a", "overflow", "结束");
      expect(events).toEqual([]);
      const done = hub.complete("a", "overflow", 9);
      expect(events).toMatchObject([{ type: "complete", delta: "", truncated: true, totalBytes: 6, exitCode: 9 }]);
      expect(cancelled).not.toHaveBeenCalled();
      leave();
      hub.append("a", "overflow", "late");
      expect(hub.complete("a", "overflow", 0)).toBe(done);
      expect(hub.subscriberCount("a", "overflow")).toBe(0);
      expect(hub.activeCount()).toBe(8);
      expect(hub.snapshot("a", "0")).toMatchObject({ text: "running", completed: false });
    } finally {
      hub.clear();
    }
  });

  it("resumes admission after the last reader leaves and prunes completed overflow metadata", () => {
    let now = 0;
    const hub = new CommandOutputHub({ maxCommands: 8, now: () => now, completedTtlMs: 1000 });
    try {
      const leave = hub.subscribe("a", "0", () => {});
      const last = hub.subscribe("a", "0", () => {});
      hub.append("a", "0", "running");
      for (let i = 1; i < 8; i++) {
        hub.subscribe("a", String(i), () => {});
        hub.append("a", String(i), "running");
      }
      const stop = hub.subscribe("a", "overflow", () => {});
      hub.append("a", "overflow", "omitted");
      hub.complete("a", "overflow", 2);
      stop();
      leave();
      hub.append("a", "new", "still full");
      expect(hub.snapshot("a", "new")).toBeNull();
      now += 1001;
      last();
      hub.append("a", "new", "admitted");
      expect(hub.snapshot("a", "overflow")).toBeNull();
      expect(hub.snapshot("a", "new")?.text).toBe("admitted");
    } finally {
      hub.clear();
    }
  });

  it("caps oversized tool output cleanly at the wire boundary without corrupting multibyte UTF-8", () => {
    const small = "ok short output";
    expect(capWireToolOutput(small, 1024)).toEqual({
      text: small,
      truncated: false,
      fullBytes: Buffer.byteLength(small, "utf8"),
    });

    const huge = "中文输出日志Line\n".repeat(6000);
    const capped = capWireToolOutput(huge, 4096);
    expect(capped.truncated).toBe(true);
    expect(capped.fullBytes).toBe(Buffer.byteLength(huge, "utf8"));
    expect(Buffer.byteLength(capped.text, "utf8")).toBeLessThanOrEqual(4096);
    expect(capped.text).not.toContain("\uFFFD");
    expect(capped.text).toContain("bytes omitted at wire boundary");

    // Tight custom budget must strictly respect maxBytes without inflating.
    const tight = capWireToolOutput("中文输出".repeat(100), 120);
    expect(tight.truncated).toBe(true);
    expect(Buffer.byteLength(tight.text, "utf8")).toBeLessThanOrEqual(120);
    expect(tight.text).not.toContain("\uFFFD");
  });

  it("coalesces throttled live output deltas only for active subscribers and bounds rolling tail memory", async () => {
    const hub = new CommandOutputHub({ maxTailBytes: 1024, throttleMs: 25 });
    const events: CommandOutputEvent[] = [];

    // Subscribing before output arrives must NOT create a phantom command entry.
    const unsub = hub.subscribe("agent-1", "tool-1", (ev) => events.push(ev));
    expect(hub.activeCount()).toBe(0);
    expect(hub.subscriberCount("agent-1", "tool-1")).toBe(1);

    // Rapid burst of 20 chunks collapses into a single throttled, bounded delivery.
    for (let i = 0; i < 20; i += 1) {
      hub.append("agent-1", "tool-1", `line-${i}:${"x".repeat(120)}\n`);
    }
    await vi.waitFor(() => expect(events.length).toBe(1), { timeout: 1_000 });
    expect(events[0]?.type).toBe("delta");
    expect(Buffer.byteLength(events[0]?.delta ?? "", "utf8")).toBeLessThanOrEqual(1024);
    expect(events[0]?.delta).toContain("line-19:");

    // Rolling tail stays strictly within maxTailBytes.
    const snap = hub.snapshot("agent-1", "tool-1");
    expect(snap).not.toBeNull();
    expect(snap?.truncated).toBe(true);
    expect(Buffer.byteLength(snap?.text ?? "", "utf8")).toBeLessThanOrEqual(1024);

    // Completion flushes immediately, and post-complete appends are ignored.
    hub.complete("agent-1", "tool-1", 0);
    const seqAfterComplete = hub.snapshot("agent-1", "tool-1")?.seq;
    hub.append("agent-1", "tool-1", "late-chunk-ignored");
    expect(hub.snapshot("agent-1", "tool-1")?.seq).toBe(seqAfterComplete);
    expect(events.at(-1)?.type).toBe("complete");
    expect(events.at(-1)?.exitCode).toBe(0);

    unsub();
    expect(hub.subscriberCount("agent-1", "tool-1")).toBe(0);
  });
});
