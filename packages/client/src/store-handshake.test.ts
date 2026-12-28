import { expect, it, vi } from "vitest";
import { createHostClient, SILENT_RECONNECT_GRACE_MS } from "./host-client.ts";
import { createHostStore } from "./store.ts";

it.each(["direct", "shared"])("keeps backoff and outage grace across handshake-only EOFs (%s)", async (mode) => {
  vi.useFakeTimers();
  const jitter = vi.spyOn(Math, "random").mockReturnValue(0.5);
  const start = Date.now();
  const attempts: number[] = [];
  const postMessage = vi.fn();
  const encoder = new TextEncoder();
  let holdOpen = false;
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const client = createHostClient({
    baseUrl: "http://127.0.0.1",
    fetch: async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname === "/api/snapshot") {
        return Response.json({
          seq: 3,
          host: { id: "h", kind: "local", status: "online", name: "Host", version: "0.0.0" },
          agents: [],
          projects: [],
          workspaces: [],
          library: [],
          executors: [],
        });
      }
      if (pathname !== "/api/events") throw new Error(`Unexpected request: ${pathname}`);
      attempts.push(Date.now() - start);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
          controller.enqueue(encoder.encode(": connected\n\n"));
          if (!holdOpen) controller.close();
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    },
  });
  const store = createHostStore(client, {
    treeCacheKey: null,
    sharedSseKey: mode === "shared" ? "test" : null,
    sharedSseEnv: {
      locks: { request: async (_name, _options, callback) => callback({}) },
      createChannel: () => ({ postMessage, setHandler() {}, close() {} }),
    },
  });
  try {
    store.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(SILENT_RECONNECT_GRACE_MS);
    expect(attempts).toEqual([0, 150, 450, 1050, 2250, 4650]);
    expect(store.getState()).toMatchObject({ connection: "reconnecting", disconnectNoticeVisible: true });
    expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "heartbeat" }));

    holdOpen = true;
    await store.recheck?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState().connection).toBe("reconnecting");
    if (mode === "shared") expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ kind: "open" }));
    postMessage.mockClear();
    stream.enqueue(encoder.encode(": ping\n\n"));
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getState()).toMatchObject({ connection: "live", disconnectNoticeVisible: false });
    if (mode === "shared") {
      expect(postMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "heartbeat" }));
    }

    stream.close();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(150);
    expect(attempts.at(-1)).toBe(SILENT_RECONNECT_GRACE_MS + 150);
    expect(store.getState().connection).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(200);
    expect(store.getState().connection).toBe("live");
  } finally {
    store.dispose?.();
    jitter.mockRestore();
    vi.useRealTimers();
  }
});
