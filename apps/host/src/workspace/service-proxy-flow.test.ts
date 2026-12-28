import { Readable, Writable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { WorkspaceServiceProxy } from "./service-proxy.ts";

const request = vi.hoisted(() => vi.fn());
vi.mock("node:http", () => ({ request }));

afterEach(() => {
  vi.useRealTimers();
  request.mockReset();
});

function proxyResponse(source: Readable, statusCode = 200, method = "GET", upload?: ReadableStream<Uint8Array>) {
  const proxy = new WorkspaceServiceProxy();
  const { hostname } = proxy.register({
    workspaceId: "ws",
    project: "test",
    service: "http",
    port: 1234,
    targetHost: "127.0.0.1",
  });
  const client = new AbortController();
  const upstream = Object.assign(new Writable({ autoDestroy: false, write: (_chunk, _encoding, done) => done() }), {
    setTimeout: vi.fn(),
  });
  request.mockImplementationOnce((_options, onResponse) => {
    queueMicrotask(() => {
      if (!upstream.destroyed)
        onResponse(Object.assign(source, { statusCode, headers: { "content-type": "text/event-stream" } }));
    });
    return upstream;
  });
  const req = new Request(`http://${hostname}/`, {
    method,
    signal: client.signal,
    ...(upload && { body: upload, duplex: "half" as const }),
  });
  return { response: proxy.handleFetch(req, "127.0.0.1"), upstream, client };
}

it("bounds unread bytes separately from Node buffering and returns the complete 8 MiB in order", async () => {
  const data = Buffer.alloc(8 * 1024 * 1024);
  for (let i = 0; i < data.length; i += 4096) data.writeUInt32LE(i, i);
  let produced = 0;
  const block = 96 * 1024;
  const source = new Readable({
    highWaterMark: 64 * 1024,
    read() {
      if (produced === data.length) return void this.push(null);
      const part = data.subarray(produced, produced + block);
      produced += part.length;
      this.push(part);
    },
  });
  const response = await proxyResponse(source).response;
  const reader = response!.body!.getReader();
  await setImmediate();
  const queued = produced - source.readableLength;
  expect(queued).toBeGreaterThan(0);
  expect(queued).toBeLessThanOrEqual(256 * 1024 + 64 * 1024);
  expect(source.readableLength).toBeLessThanOrEqual(source.readableHighWaterMark + block);
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    expect(value.byteLength).toBeLessThanOrEqual(64 * 1024);
    expect(data.subarray(received, received + value.byteLength).equals(value)).toBe(true);
    received += value.byteLength;
    if (received <= 64 * 1024) {
      await setImmediate();
      expect(produced - source.readableLength).toBe(queued);
    }
  }
  expect(received).toBe(data.length);
});

it.each(["cancel", "abort", "error", "aborted", "close"])("propagates %s after a short SSE frame", async (kind) => {
  const source = new Readable({ read() {} });
  const cancel = vi.fn();
  const link = proxyResponse(source, 200, "POST", new ReadableStream({ cancel }));
  const response = await link.response;
  const reader = response!.body!.getReader();
  source.push(Buffer.from("data: one\n\n"));
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: one\n\n");
  const pending = reader.read();
  if (kind === "cancel") {
    await reader.cancel();
    expect((await pending).done).toBe(true);
  } else {
    if (kind === "abort") link.client.abort();
    if (kind === "error") source.destroy(new Error("upstream failed"));
    if (kind === "aborted") source.emit("aborted");
    if (kind === "close") source.destroy();
    await expect(pending).rejects.toThrow();
  }
  await setImmediate();
  expect(source.destroyed).toBe(true);
  expect(link.upstream.destroyed).toBe(true);
  expect(cancel).toHaveBeenCalledOnce();
});

it.each([
  ["HEAD", 200],
  ["GET", 204],
  ["GET", 205],
  ["GET", 304],
] as const)("drains a bodyless %s %i without constructing a body", async (method, status) => {
  const source = Object.assign(Readable.from([Buffer.from("ignored")]), { complete: true });
  const response = await proxyResponse(source, status, method).response;
  expect(response?.status).toBe(status);
  expect(response?.body).toBeNull();
  await setImmediate();
  expect(source.readableEnded).toBe(true);
});

it("aborts a full unread queue without imposing an inactivity timeout on quiet SSE", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const source = new Readable({ read() {} });
  const link = proxyResponse(source);
  const response = await link.response;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(source.destroyed).toBe(false);
  source.push(Buffer.alloc(512 * 1024));
  await setImmediate();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(source.destroyed).toBe(true);
  expect(link.upstream.destroyed).toBe(true);
  await expect(response!.arrayBuffer()).rejects.toThrow(/stalled/);
});

it.each(["resume", "stall"])("renews the stall timer after a short SSE read (%s)", async (action) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const source = new Readable({ read() {} });
  const link = proxyResponse(source);
  const reader = (await link.response)!.body!.getReader();
  const first = Buffer.from("data: first\n\n");
  const burst = Buffer.alloc(256 * 1024, 97);
  source.push(first);
  await setImmediate();
  source.push(burst);
  await setImmediate();

  await vi.advanceTimersByTimeAsync(29_000);
  expect(first.equals((await reader.read()).value!)).toBe(true);
  await vi.advanceTimersByTimeAsync(1_001);
  expect(source.destroyed).toBe(false);

  if (action === "stall") {
    await vi.advanceTimersByTimeAsync(28_998);
    expect(source.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(reader.read()).rejects.toThrow(/stalled/);
    expect(link.upstream.destroyed).toBe(true);
    return;
  }

  // A later arrival must not cause the split tail to be copied into a new buffer.
  const next = Buffer.alloc(64 * 1024, 98);
  source.push(next);
  source.push(null);
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    expect(value.buffer === burst.buffer || value.buffer === next.buffer).toBe(true);
    chunks.push(value);
  }
  expect(Buffer.concat(chunks).equals(Buffer.concat([burst, next]))).toBe(true);
});

it("wakes a burst after idle without leaving a second stall timer on the resumed SSE", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const source = new Readable({ read() {} });
  const link = proxyResponse(source);
  const reader = (await link.response)!.body!.getReader();
  await setImmediate();
  const timers = vi.getTimerCount();
  source.push(Buffer.alloc(320 * 1024));
  await setImmediate();
  expect(vi.getTimerCount()).toBe(timers + 1);
  for (let i = 0; i < 5; i++) expect((await reader.read()).value?.byteLength).toBe(64 * 1024);
  expect(vi.getTimerCount()).toBe(timers);
  await vi.advanceTimersByTimeAsync(30_001);
  source.push(Buffer.from("data: awake\n\n"));
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: awake\n\n");
  await reader.cancel();
  expect(link.upstream.destroyed).toBe(true);
});

it("closes an empty 200 and never waits for a full chunk before forwarding EOF", async () => {
  const source = new Readable({
    read() {
      this.push(null);
    },
  });
  const response = await proxyResponse(source).response;
  expect(await response?.text()).toBe("");
});

it("handles a late request error after an abort before headers", async () => {
  const link = proxyResponse(new Readable({ read() {} }));
  await Promise.resolve();
  link.client.abort();
  expect((await link.response)?.status).toBe(499);
  expect(link.upstream.destroyed).toBe(true);
  link.upstream.emit("error", new Error("late error"));
});

it("settles a close without headers once and cancels an unfinished upload", async () => {
  const cancel = vi.fn();
  const link = proxyResponse(new Readable({ read() {} }), 200, "POST", new ReadableStream({ cancel }));
  await Promise.resolve();
  link.upstream.emit("close");
  expect((await link.response)?.status).toBe(502);
  link.client.abort();
  link.upstream.emit("error", new Error("late error"));
  await setImmediate();
  expect(cancel).toHaveBeenCalledOnce();
  expect(link.upstream.destroyed).toBe(true);
});

it("rejects an invalid upstream status without throwing from the HTTP callback", async () => {
  const source = new Readable({ read() {} });
  const link = proxyResponse(source, 600);
  expect((await link.response)?.status).toBe(502);
  expect(source.destroyed).toBe(true);
  expect(link.upstream.destroyed).toBe(true);
});

it("cancels full queues without leaving a stall timer or a readable listener", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const bytes = Buffer.alloc(320 * 1024);
  const initialTimers = vi.getTimerCount();
  for (let i = 0; i < 100; i++) {
    const source = new Readable({ read() {} });
    const link = proxyResponse(source);
    source.push(bytes);
    const response = await link.response;
    await setImmediate();
    expect(vi.getTimerCount()).toBe(initialTimers + 1);
    await response?.body?.cancel();
    expect(source.listenerCount("readable")).toBe(0);
    expect(vi.getTimerCount()).toBe(initialTimers);
  }
});
