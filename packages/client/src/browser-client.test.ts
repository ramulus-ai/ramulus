import { BROWSER_STREAM_TYPE, BrowserRoutes, encodeBrowserFrame, encodeBrowserVideoFrame } from "@ramulus/core";
import { expect, it, vi } from "vitest";
import { type BrowserVideoPlayback, createBrowserClient } from "./browser-client.ts";
import { HostRequestError } from "./errors.ts";

function captureSocket(opened: (url: string) => void): typeof WebSocket {
  return class extends EventTarget {
    constructor(url: string) {
      super();
      opened(url);
    }
    close() {}
  } as unknown as typeof WebSocket;
}

it.each([
  ["https://host.example", "", "wss://host.example"],
  ["https://web.example", "https://host.example", "wss://host.example"],
  ["https://web.example", "http://127.0.0.1:4317", "ws://127.0.0.1:4317"],
  ["https://web.example", "http://[::1]:4317", "ws://[::1]:4317"],
  ["http://web.example", "http://192.168.1.2:4317", "ws://192.168.1.2:4317"],
])("opens a Browser stream from %s to %s", async (page, baseUrl, expected) => {
  vi.stubGlobal("location", new URL(page));
  const streamPath = BrowserRoutes.stream("session");
  const request = vi.fn(async (_path: string) =>
    Response.json({ id: "ticket", sessionId: "session", wsPath: streamPath, expiresAt: Date.now() + 30_000 }),
  );
  const opened = vi.fn();
  const client = createBrowserClient({ baseUrl, request });
  const stream = client.connectStream!("session", { onFrame: vi.fn() }, { WebSocketImpl: captureSocket(opened) });
  try {
    await vi.waitFor(() => expect(opened).toHaveBeenCalledWith(`${expected}${streamPath}?ticket=ticket`));
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.lastCall?.[0]).toBe(BrowserRoutes.streamTicket("session"));
  } finally {
    stream.close();
    vi.unstubAllGlobals();
  }
});

it("keeps Browser frames and input on HTTP from HTTPS to LAN, then switches to WSS on a verified HTTPS route", async () => {
  vi.stubGlobal("location", new URL("https://web.example"));
  let origin = "http://192.168.1.2:4317";
  let restart!: () => void;
  const opened = vi.fn();
  const request = vi.fn(async (path: string) => {
    if (path.startsWith(BrowserRoutes.screenshot("s"))) return Response.json({ base64: "shot", mime: "image/jpeg" });
    if (path === BrowserRoutes.input("s")) return Response.json({ ok: true });
    return Response.json({
      id: "ticket",
      sessionId: "s",
      wsPath: BrowserRoutes.stream("s"),
      expiresAt: Date.now() + 30_000,
    });
  });
  const client = createBrowserClient({
    baseUrl: "https://ramulus-host.invalid",
    getDirectBaseUrl: () => origin,
    getRouteKind: () => "lan",
    onRouteChange: (fn) => {
      restart = fn;
    },
    request,
  });
  const onFrame = vi.fn();
  const stream = client.connectStream!("s", { onFrame }, { WebSocketImpl: captureSocket(opened) });
  try {
    await vi.waitFor(() => expect(onFrame).toHaveBeenCalledWith(expect.objectContaining({ dataBase64: "shot" })));
    await stream.sendInput({ kind: "text", text: "hello" });
    expect(request.mock.calls.map(([path]) => path.split("?")[0])).toEqual([
      BrowserRoutes.screenshot("s"),
      BrowserRoutes.input("s"),
    ]);
    expect(opened).not.toHaveBeenCalled();
    origin = "https://host.example";
    restart();
    await vi.waitFor(() =>
      expect(opened).toHaveBeenCalledWith(`wss://host.example${BrowserRoutes.stream("s")}?ticket=ticket`),
    );
    origin = "http://host.local:4317";
    restart();
    await vi.waitFor(() => expect(onFrame).toHaveBeenCalledTimes(2));
    expect(opened).toHaveBeenCalledOnce();
    expect(request.mock.calls.filter(([path]) => path === BrowserRoutes.streamTicket("s"))).toHaveLength(1);
  } finally {
    stream.close();
    vi.unstubAllGlobals();
  }
});

it.each(["http://host.example/stream", "//other.example/stream"])(
  "falls back without sending a ticket to a different origin at %s",
  async (wsPath) => {
    const opened = vi.fn();
    const onFrame = vi.fn();
    const client = createBrowserClient({
      baseUrl: "https://host.example",
      request: async (path) =>
        path === BrowserRoutes.streamTicket("s")
          ? Response.json({ id: "ticket", sessionId: "s", wsPath, expiresAt: Date.now() + 30_000 })
          : Response.json({ base64: "shot", mime: "image/jpeg" }),
    });
    const stream = client.connectStream!("s", { onFrame }, { WebSocketImpl: captureSocket(opened) });
    try {
      await vi.waitFor(() => expect(onFrame).toHaveBeenCalled());
      expect(opened).not.toHaveBeenCalled();
    } finally {
      stream.close();
    }
  },
);

class ResponsiveSocket extends EventTarget {
  readyState = 1;
  send = vi.fn((raw: string) => {
    const { type, id } = JSON.parse(raw);
    if (type === "ping")
      this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "pong", id }) }));
  });
  close = vi.fn();
}

it.each(["connecting", "ready", "slow", "static"])(
  "bounds the Browser WebSocket first-frame wait when %s",
  async (state) => {
    vi.useFakeTimers();
    let socket!: TestSocket;
    class TestSocket extends ResponsiveSocket {
      constructor() {
        super();
        socket = this;
      }
    }
    const screenshot = vi.fn(async () => Response.json({ base64: "fallback", mime: "image/jpeg" }));
    const client = createBrowserClient({
      baseUrl: "https://host.example",
      request: async (path) =>
        path === BrowserRoutes.streamTicket("s")
          ? Response.json({
              id: "ticket",
              sessionId: "s",
              wsPath: BrowserRoutes.stream("s"),
              expiresAt: Date.now() + 30_000,
            })
          : screenshot(),
    });
    const onFrame = vi.fn();
    const stream = client.connectStream!(
      "s",
      { onFrame },
      { WebSocketImpl: TestSocket as unknown as typeof WebSocket },
    );
    try {
      await vi.advanceTimersByTimeAsync(0);
      if (state !== "connecting") {
        socket.dispatchEvent(new Event("open"));
        socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "ready" }) }));
      }
      const jpeg = new Uint8Array([255, 216, 255, 192, 0, 7, 8, 1, 44, 1, 244, 255, 217]);
      const sendFrame = () =>
        socket.dispatchEvent(new MessageEvent("message", { data: encodeBrowserFrame(jpeg, 500, 300) }));
      if (state === "static") sendFrame();
      await vi.advanceTimersByTimeAsync(1_499);
      expect(screenshot).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      if (state !== "static") expect(screenshot).toHaveBeenCalledOnce();
      if (state === "slow") sendFrame();
      await vi.advanceTimersByTimeAsync(8_500);
      if (state === "static") {
        expect(socket.close).not.toHaveBeenCalled();
        expect(screenshot).not.toHaveBeenCalled();
        expect(onFrame).toHaveBeenCalledOnce();
      } else if (state === "slow") {
        expect(socket.close).not.toHaveBeenCalled();
        expect(screenshot).toHaveBeenCalledOnce();
        expect(onFrame).toHaveBeenCalledTimes(2);
      } else {
        expect(socket.close).toHaveBeenCalledOnce();
        const count = onFrame.mock.calls.length;
        sendFrame();
        expect(onFrame).toHaveBeenCalledTimes(count);
        expect(onFrame).toHaveBeenCalledWith(expect.objectContaining({ dataBase64: "fallback" }));
      }
    } finally {
      stream.close();
      vi.useRealTimers();
    }
  },
);

it.each(["recover", "timeout", "close", "reroute"])(
  "bounds direct recovery during screenshot polling (%s)",
  async (outcome) => {
    vi.useFakeTimers();
    const sockets: TestSocket[] = [];
    class TestSocket extends ResponsiveSocket {
      constructor() {
        super();
        sockets.push(this);
      }
    }
    const screenshot = vi.fn(async () => Response.json({ base64: "shot", mime: "image/jpeg" }));
    const input = vi.fn(async () => Response.json({ ok: true }));
    const onReady = vi.fn();
    const onReconnecting = vi.fn();
    const onFrame = vi.fn();
    let reroute!: () => void;
    const client = createBrowserClient({
      baseUrl: "https://host.example",
      onRouteChange: (restart) => {
        reroute = restart;
      },
      request: async (path) => {
        if (path === BrowserRoutes.input("s")) return input();
        if (path === BrowserRoutes.streamTicket("s")) {
          return Response.json({
            id: "ticket",
            sessionId: "s",
            wsPath: BrowserRoutes.stream("s"),
            expiresAt: Date.now() + 30_000,
          });
        }
        return screenshot();
      },
    });
    const stream = client.connectStream!(
      "s",
      { onFrame, onReady, onReconnecting },
      { WebSocketImpl: TestSocket as unknown as typeof WebSocket },
    );
    try {
      await vi.advanceTimersByTimeAsync(10_000);
      expect(sockets[0]?.close).toHaveBeenCalledOnce();
      expect(screenshot).toHaveBeenCalled();
      screenshot.mockClear();
      if (outcome === "close") stream.close();
      if (outcome === "reroute") reroute();
      await vi.advanceTimersByTimeAsync(5_000);
      if (outcome === "close" || outcome === "reroute") {
        expect(sockets).toHaveLength(outcome === "close" ? 1 : 2);
        expect(onReconnecting).toHaveBeenCalledTimes(outcome === "close" ? 0 : 1);
        expect(screenshot).toHaveBeenCalledTimes(outcome === "close" ? 0 : 3);
        return;
      }
      const probe = sockets[1]!;
      probe.dispatchEvent(new Event("open"));
      const receive = (data: unknown) => probe.dispatchEvent(new MessageEvent("message", { data }));
      receive(JSON.stringify({ type: "ready" }));
      receive(encodeBrowserVideoFrame(new Uint8Array([1]), 500, 300, false));
      expect(onReady).toHaveBeenCalledOnce();
      expect(onFrame.mock.lastCall?.[0]).toMatchObject({ dataBase64: "shot" });
      await stream.sendInput({ kind: "text", text: "a" });
      expect(input).toHaveBeenCalledOnce();
      expect(probe.send).not.toHaveBeenCalled();
      screenshot.mockClear();
      if (outcome === "recover") {
        receive(encodeBrowserFrame(new Uint8Array([255, 216, 255, 192, 0, 7, 8, 1, 44, 1, 244, 255, 217]), 500, 300));
        expect(onReady).toHaveBeenLastCalledWith({ sessionId: "s", backend: "cdp" });
        await stream.sendInput({ kind: "text", text: "b" });
        expect(probe.send).toHaveBeenCalledOnce();
        expect(input).toHaveBeenCalledOnce();
      }
      await vi.advanceTimersByTimeAsync(30_000);
      expect(sockets).toHaveLength(2);
      expect(probe.close).toHaveBeenCalledTimes(outcome === "recover" ? 0 : 1);
      expect(screenshot.mock.calls.length > 0).toBe(outcome === "timeout");
    } finally {
      stream.close();
      vi.useRealTimers();
    }
  },
);

it("skips the ticket entirely for a viewer disposed during mount", async () => {
  const request = vi.fn(async () => streamTicket());
  const client = createBrowserClient({ baseUrl: "https://host.example", request });
  const stream = client.connectStream!("s", { onFrame: vi.fn() }, { WebSocketImpl: captureSocket(vi.fn()) });
  stream.close();
  await Promise.resolve();
  expect(request).not.toHaveBeenCalled();
});

function directFallback(pairedStream?: ReadableStream<Uint8Array>) {
  const sockets: EventTarget[] = [];
  class Socket extends EventTarget {
    constructor() {
      super();
      sockets.push(this);
    }
    close() {}
  }
  const callbacks = {
    hasPendingInput: vi.fn(() => false),
    onFrame: vi.fn(),
    onClose: vi.fn(),
    onReconnecting: vi.fn(),
    onInputError: vi.fn(),
    onError: vi.fn(),
  };
  const input = vi.fn(async (_init?: RequestInit) => Response.json({ ok: true }));
  const lease = vi.fn(async (_init?: RequestInit) =>
    Response.json({
      id: "grant",
      sessionId: "s",
      holderKind: "human",
      holderId: "operator",
      expiresAt: Date.now() + 60_000,
    }),
  );
  const ticket = vi.fn(async () => streamTicket());
  const screenshot = vi.fn(async () =>
    Response.json({ base64: "shot", mime: "image/jpeg", width: 640, height: 480, streamHttp: !!pairedStream }),
  );
  const client = createBrowserClient({
    baseUrl: "https://host.example",
    getRouteKind: () => (pairedStream ? "tailscale" : null),
    request: async (path, init) => {
      if (path === BrowserRoutes.input("s")) return input(init);
      if (path === BrowserRoutes.lease("s")) return lease(init);
      if (path === BrowserRoutes.streamTicket("s")) return ticket();
      if (pairedStream && path === BrowserRoutes.streamHttp("s"))
        return new Response(pairedStream, { headers: { "content-type": BROWSER_STREAM_TYPE } });
      return screenshot();
    },
  });
  const stream = client.connectStream!("s", callbacks, { WebSocketImpl: Socket as unknown as typeof WebSocket });
  return { stream, sockets, input, lease, screenshot, ticket, ...callbacks };
}

function streamTicket() {
  return Response.json({
    id: "ticket",
    sessionId: "s",
    wsPath: BrowserRoutes.stream("s"),
    expiresAt: Date.now() + 30_000,
  });
}

const liveJpeg = new Uint8Array([255, 216, 255, 192, 0, 7, 8, 1, 44, 1, 244, 255, 217]);
const livePacket = () => encodeBrowserFrame(liveJpeg, 1000, 600);

async function scrollingSocket(wheelSamples?: boolean, controlReceipts?: boolean) {
  const fixture = directFallback();
  await vi.advanceTimersByTimeAsync(0);
  const send = vi.fn((raw: string) => JSON.parse(raw));
  const socket = Object.assign(fixture.sockets[0]!, { send, readyState: 1, bufferedAmount: 0 });
  const receive = (message: object) =>
    socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(message) }));
  socket.dispatchEvent(new Event("open"));
  socket.dispatchEvent(new MessageEvent("message", { data: livePacket().buffer }));
  receive({ type: "ready", wheelStream: "scroll", wheelSamples, controlReceipts });
  const wheel = { kind: "wheel", nx: 0.4, ny: 0.5, deltaX: -2, deltaY: 20 } as const;
  const posted = () => fixture.input.mock.calls.map(([init]) => JSON.parse(String(init?.body)));
  return { ...fixture, wheel, socket, send, receive, posted };
}

it("matches a held grant and a lost click response without replaying or restoring the socket uplink", async () => {
  vi.useFakeTimers();
  const { stream, lease, input, receive, posted, send } = await scrollingSocket(true, true);
  try {
    stream.prepareInput?.();
    lease.mockImplementationOnce(() => new Promise(() => {}));
    const granted = vi.fn();
    const pending = stream.takeControl!().then(granted);
    const grant = {
      id: "live",
      sessionId: "s",
      holderKind: "human",
      holderId: "operator",
      expiresAt: Date.now() + 60_000,
    };
    expect(JSON.parse(String(lease.mock.calls[0]?.[0]?.body))).toEqual({ receipt: { streamId: "scroll", id: 1 } });
    receive({ type: "control_ack", id: 1, result: { ...grant, sessionId: "other" } });
    receive({ type: "control_ack", id: 1, result: { ok: true } });
    receive({ type: "control_ack", id: 2, result: grant });
    await vi.advanceTimersByTimeAsync(100);
    expect(granted).not.toHaveBeenCalled();
    receive({ type: "control_ack", id: 1, result: grant });
    await pending;
    expect(granted).toHaveBeenCalledExactlyOnceWith(grant);
    expect(lease.mock.calls[0]?.[0]?.signal?.aborted).toBe(true);
    input.mockRejectedValueOnce(new TypeError("Lost response"));
    const click = { kind: "click", nx: 0.5, ny: 0.2, clicks: 1, button: "left" } as const;
    const done = vi.fn();
    const write = stream.sendInput(click).then(done);
    expect(posted()).toEqual([{ ...click, receipt: { streamId: "scroll", id: 2 } }]);
    receive({ type: "control_ack", id: 1, result: grant });
    receive({ type: "wheel_ack", seq: 2 });
    receive({ type: "control_ack", id: 2, result: grant });
    await vi.advanceTimersByTimeAsync(120);
    expect(done).not.toHaveBeenCalled();
    receive({ type: "control_ack", id: 2, result: { ok: true } });
    await write;
    await stream.sendInput({ kind: "text", text: "next" });
    expect(posted()[1]).toMatchObject({ kind: "text", receipt: { id: 3 } });
    expect(input).toHaveBeenCalledTimes(2);
    expect(lease).toHaveBeenCalledOnce();
    expect(send.mock.results.every(({ value }) => value.type !== "input")).toBe(true);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("counts a matching grant as downlink activity on a static page without trusting a stale confirmation", async () => {
  vi.useFakeTimers();
  const { stream, lease, receive, onReconnecting } = await scrollingSocket(true, true);
  try {
    stream.prepareInput?.();
    lease.mockImplementationOnce(() => new Promise(() => {}));
    const pending = stream.takeControl!();
    const grant = {
      id: "live",
      sessionId: "s",
      holderKind: "human",
      holderId: "operator",
      expiresAt: Date.now() + 60_000,
    };
    receive({ type: "control_ack", id: 1, result: grant });
    await pending;
    await vi.advanceTimersByTimeAsync(900);
    expect(onReconnecting).not.toHaveBeenCalled();
    expect(stream.canPipelineWheel).toBe(true);
    stream.prepareInput?.();
    receive({ type: "control_ack", id: 1, result: grant });
    await vi.advanceTimersByTimeAsync(900);
    expect(onReconnecting).toHaveBeenCalledOnce();
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("keeps plain HTTP for older Hosts and never retries a denied or unconfirmed operation", async () => {
  vi.useFakeTimers();
  const old = await scrollingSocket(true);
  const { stream, input, receive } = await scrollingSocket(true, true);
  try {
    await old.stream.takeControl!();
    expect(old.lease.mock.calls[0]?.[0]?.body).toBe("{}");
    old.stream.prepareInput?.();
    const key = { kind: "text", text: "a" } as const;
    await old.stream.sendInput(key);
    expect(old.posted()).toEqual([key]);
    stream.prepareInput?.();
    const denied = new HostRequestError(403, "forbidden", "Denied");
    input.mockRejectedValueOnce(denied);
    await expect(stream.sendInput(key)).rejects.toBe(denied);
    const lost = new TypeError("Lost response");
    input.mockRejectedValueOnce(lost);
    const unknown = expect(stream.sendInput(key)).rejects.toBe(lost);
    receive({ type: "control_ack", id: 1, result: { ok: true } });
    await vi.advanceTimersByTimeAsync(200);
    await unknown;
    expect(input).toHaveBeenCalledTimes(2);
  } finally {
    old.stream.close();
    stream.close();
    vi.useRealTimers();
  }
});

it("keeps the original coordinates and reversal in one negotiated slow HTTP write", async () => {
  vi.useFakeTimers();
  const { stream, wheel, send, input, posted, receive } = await scrollingSocket(true);
  try {
    stream.prepareInput?.();
    await vi.advanceTimersByTimeAsync(120);
    receive({ type: "pong", id: 1 });
    input.mockImplementationOnce(() => new Promise(() => {}));
    await stream.sendInput(wheel);
    await vi.advanceTimersByTimeAsync(200);
    expect(posted()).toMatchObject([{ seq: 1, y: 20 }]);
    expect(stream.canBatchWheel).toBe(true);
    const done = vi.fn();
    input.mockImplementationOnce(() => new Promise(() => {}));
    const first = stream.sendInput(wheel).then(done);
    receive({ type: "wheel_ack", seq: 1 });
    await vi.advanceTimersByTimeAsync(16);
    const second = stream.sendInput({ ...wheel, nx: 0.7, deltaY: -30 }).then(done);
    await vi.advanceTimersByTimeAsync(17);
    expect(posted()).toHaveLength(1);
    const third = stream.sendInput({ ...wheel, deltaY: -10 }).then(done);
    expect(posted()[1]).toMatchObject({
      seq: 4,
      start: 1,
      x: -8,
      y: 0,
      samples: [
        { nx: 0.4, ny: 0.5, x: -4, y: 40, intervalMs: 16 },
        { nx: 0.7, ny: 0.5, x: -6, y: 10, intervalMs: 17 },
      ],
    });
    receive({ type: "wheel_ack", seq: 3 });
    await vi.advanceTimersByTimeAsync(0);
    expect(done).not.toHaveBeenCalled();
    const tail = stream.sendInput(wheel);
    receive({ type: "wheel_ack", seq: 4 });
    await Promise.all([first, second, third]);
    expect(done).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(40);
    await tail;
    expect(posted()[2]).toMatchObject({ seq: 5, y: 20 });
    expect(posted()[2].samples).toBeUndefined();
    // An isolated movement has no packet to share and goes immediately.
    await stream.sendInput(wheel);
    expect(posted()[3]).toMatchObject({ seq: 6, y: 40 });
    receive({ type: "pong", id: 2 });
    await stream.sendInput(wheel);
    expect(send.mock.results.at(-1)?.value.action).toMatchObject({ seq: 7, y: 60 });
    expect(stream.canBatchWheel).toBe(false);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it.each(["close", "abort", "legacy", "fast"])("handles a pending wheel sample on %s", async (mode) => {
  vi.useFakeTimers();
  const { stream, wheel, posted, receive, input } = await scrollingSocket(mode === "legacy" ? undefined : true);
  try {
    const controller = new AbortController();
    stream.prepareInput?.();
    await vi.advanceTimersByTimeAsync(mode === "fast" ? 15 : 120);
    receive({ type: "pong", id: 1 });
    input.mockImplementationOnce(() => new Promise(() => {}));
    await stream.sendInput(wheel, controller.signal);
    await vi.advanceTimersByTimeAsync(200);
    const move = stream.sendInput(wheel, controller.signal);
    receive({ type: "wheel_ack", seq: 1 });
    if (mode === "close" || mode === "abort") {
      if (mode === "close") stream.close();
      else controller.abort();
      await expect(move).rejects.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(50);
      expect(posted()).toHaveLength(1);
    } else {
      expect(stream.canBatchWheel).toBe(false);
      expect(posted()).toHaveLength(2);
      await move;
    }
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("learns the HTTP delay when the first probe is lost and flushes on socket recovery", async () => {
  vi.useFakeTimers();
  const { stream, wheel, posted, receive, input, send } = await scrollingSocket(true);
  try {
    stream.prepareInput?.();
    input.mockImplementationOnce(() => new Promise(() => {}));
    input.mockImplementationOnce(() => new Promise(() => {}));
    const first = stream.sendInput(wheel);
    await vi.advanceTimersByTimeAsync(100);
    const second = stream.sendInput(wheel);
    receive({ type: "wheel_ack", seq: 1 });
    await first;
    expect(stream.canBatchWheel).toBe(true);
    const third = stream.sendInput(wheel);
    await vi.advanceTimersByTimeAsync(10);
    const fourth = stream.sendInput(wheel);
    expect(posted()).toHaveLength(2);
    receive({ type: "pong", id: 1 });
    await stream.sendInput(wheel);
    expect(posted()[2]).toMatchObject({ seq: 4, y: 80, samples: [{ y: 60, intervalMs: 10 }] });
    expect(send.mock.results.at(-1)?.value.action).toMatchObject({ seq: 5, y: 100 });
    receive({ type: "wheel_ack", seq: 5 });
    receive({ type: "wheel_ack", seq: 2 });
    await Promise.all([second, third, fourth]);
    await vi.advanceTimersByTimeAsync(300);
    expect(posted()).toHaveLength(3);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("shortens a sustained stall deadline with negotiated samples and retries only on progress", async () => {
  vi.useFakeTimers();
  const { stream, wheel, posted, receive, send } = await scrollingSocket(true);
  try {
    stream.prepareInput?.();
    await vi.advanceTimersByTimeAsync(120);
    receive({ type: "pong", id: 1 });
    for (let i = 1; i <= 20; i++) {
      await stream.sendInput(wheel);
      await vi.advanceTimersByTimeAsync(17);
      if (i >= 8) receive({ type: "wheel_ack", seq: i - 7 });
    }
    await vi.advanceTimersByTimeAsync(49);
    expect(posted()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(posted()).toMatchObject([{ seq: 20, y: 400 }]);
    const probes = () => send.mock.results.filter(({ value }) => value.type === "ping" && value.id === 2);
    await vi.advanceTimersByTimeAsync(150);
    expect(probes()).toHaveLength(1);
    receive({ type: "wheel_ack", seq: 20 });
    expect(probes()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(180);
    receive({ type: "wheel_ack", seq: 20 });
    expect(probes()).toHaveLength(2);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it.each([true, false])(
  "rechecks on slow HTTP progress without trusting it as a socket echo (pong: %s)",
  async (pong) => {
    vi.useFakeTimers();
    const { stream, wheel, receive, posted, send, onReconnecting } = await scrollingSocket(true);
    try {
      stream.prepareInput?.();
      await vi.advanceTimersByTimeAsync(120);
      receive({ type: "pong", id: 1 });
      stream.prepareInput?.();
      const attempts = () => send.mock.results.filter(({ value }) => value.type === "ping" && value.id === 2);
      await vi.advanceTimersByTimeAsync(99);
      await stream.sendInput(wheel);
      expect(attempts()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      await stream.sendInput(wheel);
      await stream.sendInput(wheel);
      expect(attempts()).toHaveLength(2);
      expect(posted()).toMatchObject([{ seq: 1 }, { seq: 2 }, { seq: 3 }]);
      if (pong) {
        receive({ type: "pong", id: 2 });
        await stream.sendInput(wheel);
        expect(send.mock.results.at(-1)?.value).toMatchObject({ type: "input", action: { seq: 4 } });
        expect(posted()).toHaveLength(3);
      } else {
        await vi.advanceTimersByTimeAsync(799);
        expect(onReconnecting).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(onReconnecting).toHaveBeenCalledOnce();
      }
    } finally {
      stream.close();
      vi.useRealTimers();
    }
  },
);

it("keeps wheel motion asynchronous and recovers just the latest unconfirmed position", async () => {
  vi.useFakeTimers();
  const { stream, wheel, send, receive, posted, onReconnecting } = await scrollingSocket();
  try {
    for (let i = 1; i <= 3; i++) {
      await stream.sendInput(wheel);
      expect(send.mock.results.at(-1)?.value.action).toMatchObject({
        kind: "wheel_position",
        streamId: "scroll",
        seq: i,
        start: 1,
        x: -2 * i,
        y: 20 * i,
      });
      await vi.advanceTimersByTimeAsync(70);
      if (i === 2) receive({ type: "wheel_ack", seq: 1 });
    }
    receive({ type: "wheel_ack", seq: 1 });
    receive({ type: "wheel_ack", seq: 9 });
    await vi.advanceTimersByTimeAsync(109);
    expect(posted()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(posted()).toEqual([send.mock.results[2]?.value.action]);
    await stream.sendInput(wheel);
    expect(posted()[1]).toMatchObject({ seq: 4, start: 1, x: -8, y: 80 });
    receive({ type: "pong", id: 1 });
    await stream.sendInput(wheel);
    receive({ type: "wheel_ack", seq: 5 });
    await vi.advanceTimersByTimeAsync(500);
    expect(posted()).toHaveLength(2);
    expect(onReconnecting).not.toHaveBeenCalled();
    stream.prepareInput?.();
    receive({ type: "pong", id: 2 });
    await stream.sendInput(wheel);
    expect(send.mock.results.at(-1)?.value.action).toMatchObject({ seq: 6, start: 6, x: -2, y: 20 });
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("rechecks the uplink during a recovering swipe and cancels a superseded correction", async () => {
  vi.useFakeTimers();
  const { stream, wheel, receive, input, socket, posted } = await scrollingSocket();
  const frame = () => socket.dispatchEvent(new MessageEvent("message", { data: livePacket().buffer }));
  try {
    expect(stream.canPipelineWheel).toBe(false);
    stream.prepareInput?.();
    await vi.advanceTimersByTimeAsync(20);
    receive({ type: "pong", id: 1 });
    await stream.sendInput(wheel);
    await vi.advanceTimersByTimeAsync(79);
    expect(posted()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(stream.canPipelineWheel).toBe(true);
    expect(posted()).toHaveLength(1);
    const correction = input.mock.calls[0]?.[0]?.signal;
    frame();
    await vi.advanceTimersByTimeAsync(900);
    await stream.sendInput(wheel);
    receive({ type: "pong", id: 2 });
    expect(stream.canPipelineWheel).toBe(true);
    receive({ type: "pong", id: 3 });
    expect(stream.canPipelineWheel).toBe(false);
    stream.prepareInput?.();
    expect(correction?.aborted).toBe(true);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("detects a stalled train of wheel receipts before a second long round trip", async () => {
  vi.useFakeTimers();
  const { stream, receive, wheel, posted } = await scrollingSocket();
  try {
    stream.prepareInput?.();
    await vi.advanceTimersByTimeAsync(180);
    receive({ type: "pong", id: 1 });
    for (let i = 1; i <= 16; i++) {
      await stream.sendInput(wheel);
      await vi.advanceTimersByTimeAsync(17);
      if (i >= 11) receive({ type: "wheel_ack", seq: i - 10 });
    }
    expect(posted()).toEqual([]);
    await vi.advanceTimersByTimeAsync(66);
    expect(posted()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(posted()).toMatchObject([{ seq: 16, start: 1, y: 320 }]);
    receive({ type: "pong", id: 2 });
    stream.prepareInput?.();
    await vi.advanceTimersByTimeAsync(180);
    receive({ type: "pong", id: 3 });
    await stream.sendInput(wheel);
    await vi.advanceTimersByTimeAsync(185);
    receive({ type: "wheel_ack", seq: 17 });
    await vi.advanceTimersByTimeAsync(300);
    expect(posted()).toHaveLength(1);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("keeps the measured timeout when many acknowledgements arrive together after a pause", async () => {
  vi.useFakeTimers();
  const { stream, wheel, receive, posted, send } = await scrollingSocket(true);
  try {
    stream.prepareInput?.();
    await vi.advanceTimersByTimeAsync(120);
    receive({ type: "pong", id: 1 });
    for (let i = 1; i <= 32; i++) {
      await stream.sendInput(wheel);
      await vi.advanceTimersByTimeAsync(15);
      if (i % 8 === 0) {
        for (let id = i - 7; id <= i - 4; id++) receive({ type: "wheel_ack", seq: id });
      }
    }
    await vi.advanceTimersByTimeAsync(199);
    expect(posted()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(posted()).toMatchObject([{ seq: 32, y: 640 }]);
    const pings = () => send.mock.results.filter(({ value }) => value.type === "ping" && value.id === 2);
    await vi.advanceTimersByTimeAsync(99);
    receive({ type: "wheel_ack", seq: 29 });
    expect(pings()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    receive({ type: "wheel_ack", seq: 30 });
    receive({ type: "wheel_ack", seq: 31 });
    expect(pings()).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(200);
    expect(pings()).toHaveLength(2);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("counts a burst following a regular receipt as a single interval when the uplink then fails", async () => {
  vi.useFakeTimers();
  const { stream, wheel, receive, posted } = await scrollingSocket(true);
  try {
    stream.prepareInput?.();
    await vi.advanceTimersByTimeAsync(120);
    receive({ type: "pong", id: 1 });
    for (let i = 0; i < 14; i++) await stream.sendInput(wheel);
    receive({ type: "wheel_ack", seq: 1 });
    await vi.advanceTimersByTimeAsync(17);
    for (let id = 2; id <= 8; id++) receive({ type: "wheel_ack", seq: id });
    await vi.advanceTimersByTimeAsync(99);
    expect(posted()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(posted()).toMatchObject([{ seq: 14, y: 280 }]);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("keeps the longer grace period after an isolated pair of wheel receipts", async () => {
  vi.useFakeTimers();
  const { stream, wheel, receive, posted } = await scrollingSocket();
  try {
    for (let i = 0; i < 7; i++) await stream.sendInput(wheel);
    receive({ type: "wheel_ack", seq: 1 });
    await vi.advanceTimersByTimeAsync(17);
    receive({ type: "wheel_ack", seq: 2 });
    await vi.advanceTimersByTimeAsync(99);
    expect(posted()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(posted()).toMatchObject([{ seq: 7, y: 140 }]);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it.each(["abort", "close", "denied", "key"])("retires an unconfirmed wheel on %s", async (reason) => {
  vi.useFakeTimers();
  const { stream, wheel, receive, posted } = await scrollingSocket();
  const claim = new AbortController();
  try {
    await stream.sendInput(wheel, claim.signal);
    if (reason === "abort") claim.abort();
    if (reason === "close") stream.close();
    if (reason === "denied") receive({ type: "input_error", message: "denied" });
    if (reason === "key") await stream.sendInput({ kind: "text", text: "once" });
    await vi.advanceTimersByTimeAsync(500);
    expect(posted()).toEqual([]);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it.each(["ack", "lost", "pending", "close", "denied"])(
  "keeps an unconfirmed swipe at its original target across a new touch (%s)",
  async (result) => {
    vi.useFakeTimers();
    const { stream, wheel, receive, input, posted, send, onInputError } = await scrollingSocket();
    try {
      if (result === "pending") input.mockImplementationOnce(() => new Promise(() => {}));
      await stream.sendInput(wheel);
      await vi.advanceTimersByTimeAsync(result === "pending" ? 190 : 20);
      stream.prepareInput?.();
      expect(stream.canPipelineWheel).toBe(false);
      const right = stream.sendInput({ ...wheel, nx: 0.8, deltaY: -30 });
      expect(posted()).toHaveLength(result === "pending" ? 1 : 0);
      if (result === "close") stream.close();
      if (result === "denied") receive({ type: "input_error", message: "denied" });
      if (result === "pending" || result === "ack") {
        receive({ type: "wheel_ack", seq: 1 });
        receive({ type: "pong", id: 1 });
      }
      await vi.advanceTimersByTimeAsync(result === "lost" ? 160 : 0);
      await right;
      if (result === "lost") {
        expect(posted()).toMatchObject([
          { seq: 1, start: 1, nx: 0.4, y: 20 },
          { seq: 2, start: 2, nx: 0.8, y: -30 },
        ]);
      } else if (result === "pending" || result === "ack") {
        expect(send.mock.results.at(-1)?.value.action).toMatchObject({ seq: 2, start: 2, nx: 0.8, y: -30 });
        receive({ type: "wheel_ack", seq: 2 });
        if (result === "pending") expect(input.mock.calls[0]?.[0]?.signal?.aborted).toBe(true);
      } else {
        expect(send.mock.results.filter(({ value }) => value.type === "input")).toHaveLength(1);
        expect(posted()).toHaveLength(0);
      }
      expect(onInputError).toHaveBeenCalledTimes(result === "denied" ? 1 : 0);
    } finally {
      stream.close();
      vi.useRealTimers();
    }
  },
);

it("unblocks exactly the confirmed HTTP position without mistaking a receipt for an uplink echo", async () => {
  vi.useFakeTimers();
  const { stream, receive, wheel, input, onInputError } = await scrollingSocket();
  const failures: ((error: Error) => void)[] = [];
  input.mockImplementation(() => new Promise((_, reject) => failures.push(reject)));
  try {
    stream.prepareInput?.();
    const finished: number[] = [];
    const requests = [1, 2, 3].map((id) => stream.sendInput(wheel).then(() => finished.push(id)));
    receive({ type: "wheel_ack", seq: 3 });
    receive({ type: "wheel_ack", seq: 3 });
    receive({ type: "wheel_ack", seq: 4 });
    await vi.advanceTimersByTimeAsync(0);
    expect(finished).toEqual([3]);
    expect(input.mock.calls.map(([init]) => init?.signal?.aborted)).toEqual([false, false, true]);
    expect(stream.canPipelineWheel).toBe(true);
    receive({ type: "wheel_ack", seq: 1 });
    receive({ type: "wheel_ack", seq: 2 });
    await Promise.all(requests);
    expect(finished).toEqual([3, 1, 2]);
    for (const reject of failures) reject(new Error("late response"));
    await vi.advanceTimersByTimeAsync(300);
    expect(input).toHaveBeenCalledTimes(3);
    expect(onInputError).not.toHaveBeenCalled();
    receive({ type: "pong", id: 1 });
    expect(stream.canPipelineWheel).toBe(false);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it.each(["receipt", "missing", "abort", "close", "denied"])(
  "keeps an exact socket receipt eligible after a lost HTTP response (%s)",
  async (outcome) => {
    vi.useFakeTimers();
    const { stream, receive, wheel, input } = await scrollingSocket();
    const failure =
      outcome === "denied" ? new HostRequestError(403, "forbidden", "Denied") : new TypeError("Failed to fetch");
    input.mockRejectedValueOnce(failure);
    const controller = new AbortController();
    try {
      stream.prepareInput?.();
      const finish = vi.fn();
      const result = stream.sendInput(wheel, controller.signal).then(() => finish("ok"), finish);
      await vi.advanceTimersByTimeAsync(0);
      if (outcome === "denied") {
        expect(finish).toHaveBeenCalledExactlyOnceWith(failure);
        return;
      }
      receive({ type: "wheel_ack", seq: 2 });
      await vi.advanceTimersByTimeAsync(100);
      expect(finish).not.toHaveBeenCalled();
      if (outcome === "receipt") receive({ type: "wheel_ack", seq: 1 });
      if (outcome === "abort") controller.abort();
      if (outcome === "close") stream.close();
      if (outcome === "missing") await vi.advanceTimersByTimeAsync(80);
      await result;
      const expected =
        outcome === "receipt"
          ? "ok"
          : outcome === "missing"
            ? failure
            : expect.objectContaining({ name: "AbortError" });
      expect(finish).toHaveBeenCalledExactlyOnceWith(expected);
      expect(input).toHaveBeenCalledOnce();
    } finally {
      stream.close();
      vi.useRealTimers();
    }
  },
);

it("resumes the same swipe on a recovered socket while earlier HTTP positions drain", async () => {
  vi.useFakeTimers();
  const { stream, receive, wheel, input, posted, send } = await scrollingSocket();
  input.mockImplementation(() => new Promise(() => {}));
  try {
    stream.prepareInput?.();
    const first = stream.sendInput(wheel);
    const second = stream.sendInput(wheel);
    receive({ type: "pong", id: 1 });
    receive({ type: "wheel_ack", seq: 2 });
    await second;
    expect(stream.canPipelineWheel).toBe(true);
    await stream.sendInput(wheel);
    expect(send.mock.results.at(-1)?.value.action).toMatchObject({ start: 1, seq: 3, y: 60 });
    expect(posted()).toHaveLength(2);
    receive({ type: "wheel_ack", seq: 3 });
    expect(input.mock.calls[0]?.[0]?.signal?.aborted).toBe(false);
    receive({ type: "wheel_ack", seq: 1 });
    await first;
    expect(stream.canPipelineWheel).toBe(false);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("preserves an outstanding cumulative distance across a slow frame", async () => {
  vi.useFakeTimers();
  const { stream, wheel, input, posted, receive } = await scrollingSocket();
  try {
    input.mockImplementationOnce(() => new Promise(() => {}));
    await stream.sendInput(wheel);
    await vi.advanceTimersByTimeAsync(550);
    await stream.sendInput(wheel);
    expect(posted()).toMatchObject([
      { start: 1, seq: 1, y: 20 },
      { start: 1, seq: 2, y: 40 },
    ]);
    receive({ type: "wheel_ack", seq: 1 });
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("keeps a static page alive on fresh HTTP wheel receipts but requires a pong to restore socket input", async () => {
  vi.useFakeTimers();
  const { stream, wheel, receive, posted, onReconnecting } = await scrollingSocket();
  try {
    stream.prepareInput?.();
    for (let seq = 1; seq <= 3; seq++) {
      await stream.sendInput(wheel);
      receive({ type: "wheel_ack", seq });
      await vi.advanceTimersByTimeAsync(900);
      expect(onReconnecting).not.toHaveBeenCalled();
      expect(stream.canPipelineWheel).toBe(true);
    }
    expect(posted()).toHaveLength(3);
    await stream.sendInput(wheel);
    receive({ type: "wheel_ack", seq: 3 });
    receive({ type: "wheel_ack", seq: 10 });
    await vi.advanceTimersByTimeAsync(900);
    expect(onReconnecting).toHaveBeenCalledOnce();
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("rechecks a one-way socket without counting retransmissions in the next scroll deadline", async () => {
  vi.useFakeTimers();
  const { stream, wheel, receive, send, socket, posted } = await scrollingSocket();
  try {
    stream.prepareInput?.();
    await vi.advanceTimersByTimeAsync(300);
    expect(send).toHaveBeenCalledOnce();
    await stream.sendInput(wheel);
    receive({ type: "wheel_ack", seq: 1 });
    expect(send.mock.results.map(({ value }) => value)).toEqual(Array(2).fill({ type: "ping", id: 1 }));
    await stream.sendInput(wheel);
    receive({ type: "wheel_ack", seq: 2 });
    await vi.advanceTimersByTimeAsync(310);
    receive({ type: "wheel_ack", seq: 2 });
    socket.bufferedAmount = 20_000;
    await stream.sendInput(wheel);
    receive({ type: "wheel_ack", seq: 3 });
    expect(send).toHaveBeenCalledTimes(2);
    socket.bufferedAmount = 0;
    receive({ type: "pong", id: 1 });
    await stream.sendInput(wheel);
    expect(send.mock.results.at(-1)?.value).toMatchObject({ type: "input", action: { seq: 4 } });
    // The pong may answer either attempt. Keep the original 180 ms
    // budget until a probe with a known send time succeeds.
    await vi.advanceTimersByTimeAsync(179);
    expect(posted()).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1);
    expect(posted().at(-1)).toMatchObject({ seq: 4 });
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("checks an idle uplink before the press and keeps dragging and typing ordered on HTTP", async () => {
  vi.useFakeTimers();
  const { stream, receive, posted, send } = await scrollingSocket();
  try {
    await vi.advanceTimersByTimeAsync(200);
    const point = { nx: 0.3, ny: 0.2, button: "left", clicks: 1 } as const;
    const actions = [
      { kind: "pointer_down", ...point },
      { kind: "pointer_move", nx: 0.5, ny: 0.2 },
      { kind: "pointer_up", ...point, nx: 0.5 },
      { kind: "text", text: "once" },
    ] as const;
    for (const action of actions) await stream.sendInput(action);
    expect(posted()).toEqual(actions);
    expect(send.mock.results.map((entry) => entry.value)).toEqual([{ type: "ping", id: 1 }]);
    receive({ type: "pong", id: 1 });
    const key = { kind: "text", text: "new" } as const;
    await stream.sendInput(key);
    expect(send.mock.results.at(-1)?.value).toEqual({ type: "input", action: key });
    expect(posted()).toHaveLength(4);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("routes input on a backed-up socket through HTTP once and propagates cancellation", async () => {
  vi.useFakeTimers();
  const { stream, socket, input, posted, send } = await scrollingSocket();
  const claim = new AbortController();
  try {
    socket.bufferedAmount = 32 * 1024;
    const action = { kind: "text", text: "one" } as const;
    await stream.sendInput(action, claim.signal);
    expect(posted()).toEqual([action]);
    expect(send.mock.results.map((entry) => entry.value.type)).toEqual(["ping"]);
    claim.abort();
    expect(input.mock.calls[0]?.[0]?.signal?.aborted).toBe(true);
    await expect(stream.sendInput(action, claim.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(posted()).toEqual([action]);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("waits for a paired route before requesting a ticket and never connects to the placeholder origin", async () => {
  vi.useFakeTimers();
  let route: "tailscale" | null = null;
  const opened = vi.fn();
  const client = createBrowserClient({
    baseUrl: "https://ramulus-host.invalid",
    getRouteKind: () => route,
    getDirectBaseUrl: () => route && "https://verified.example",
    request: async (path) => {
      if (path === BrowserRoutes.streamTicket("s")) return streamTicket();
      route = "tailscale";
      return Response.json({ base64: "preview", mime: "image/jpeg" });
    },
  });
  const onFrame = vi.fn();
  const stream = client.connectStream!("s", { onFrame }, { WebSocketImpl: captureSocket(opened) });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(onFrame).toHaveBeenCalledOnce();
    expect(opened).toHaveBeenCalledExactlyOnceWith(`wss://verified.example${BrowserRoutes.stream("s")}?ticket=ticket`);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("detects a half-open Browser socket, keeps quiet pages alive and never replays the last input", async () => {
  vi.useFakeTimers();
  const { stream, sockets, onReconnecting, screenshot, input, onFrame } = directFallback();
  try {
    await vi.advanceTimersByTimeAsync(0);
    const send = vi.fn((raw: string) => JSON.parse(raw));
    const socket = Object.assign(sockets[0]!, { send, readyState: 1 });
    socket.dispatchEvent(new Event("open"));
    socket.dispatchEvent(new MessageEvent("message", { data: livePacket().buffer }));
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(3000);
      const ping = send.mock.results.at(-1)?.value;
      expect(ping?.type).toBe("ping");
      socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "pong", id: ping.id }) }));
    }
    expect(onReconnecting).not.toHaveBeenCalled();
    expect(screenshot).not.toHaveBeenCalled();
    await stream.sendInput({ kind: "text", text: "once" });
    await vi.advanceTimersByTimeAsync(3500);
    // Incoming pictures can continue when only the uplink has failed.
    socket.dispatchEvent(new MessageEvent("message", { data: livePacket().buffer }));
    await vi.advanceTimersByTimeAsync(2500);
    expect(onReconnecting).toHaveBeenCalledOnce();
    expect(screenshot).toHaveBeenCalled();
    expect(input).not.toHaveBeenCalled();
    const count = onFrame.mock.calls.length;
    socket.dispatchEvent(new MessageEvent("message", { data: livePacket().buffer }));
    expect(onFrame).toHaveBeenCalledTimes(count);
    await stream.sendInput({ kind: "text", text: "new" });
    expect(input).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(600);
    expect(sockets).toHaveLength(2);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("checks the replacement uplink before sending input and stops retrying a one-way socket while idle", async () => {
  vi.useFakeTimers();
  const { stream, sockets, ticket, input } = directFallback();
  const open = (index: number) => {
    const socket = Object.assign(sockets[index]!, { readyState: 1, send: vi.fn() });
    socket.dispatchEvent(new Event("open"));
    socket.dispatchEvent(new MessageEvent("message", { data: livePacket().buffer }));
    return socket;
  };
  try {
    await vi.advanceTimersByTimeAsync(0);
    open(0);
    await vi.advanceTimersByTimeAsync(6_600);
    const second = open(1);
    expect(second.send).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ type: "ping", id: 1 }));
    await stream.sendInput({ kind: "text", text: "once" });
    expect(input).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ticket).toHaveBeenCalledTimes(2);
    await stream.sendInput({ kind: "text", text: "retry" });
    await vi.advanceTimersByTimeAsync(50);
    const third = open(2);
    third.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "pong", id: 1 }) }));
    const action = { kind: "text", text: "restored" } as const;
    await stream.sendInput(action);
    expect(third.send).toHaveBeenLastCalledWith(JSON.stringify({ type: "input", action }));
    expect(input).toHaveBeenCalledTimes(2);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("checks touch control before release and uses HTTP exactly once if the echo is missing", async () => {
  vi.useFakeTimers();
  const { stream, sockets, onReconnecting, screenshot, input } = directFallback();
  const tap = { kind: "click", nx: 0.2, ny: 0.3, clicks: 1, button: "left" } as const;
  try {
    await vi.advanceTimersByTimeAsync(0);
    const send = vi.fn((raw: string) => JSON.parse(raw));
    const socket = Object.assign(sockets[0]!, { send, readyState: 1 });
    const pong = (id: number) =>
      socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "pong", id }) }));
    stream.prepareInput?.();
    expect(send).not.toHaveBeenCalled();
    socket.dispatchEvent(new Event("open"));
    socket.dispatchEvent(new MessageEvent("message", { data: livePacket().buffer }));
    stream.prepareInput?.();
    expect(send.mock.results[0]?.value).toEqual({ type: "ping", id: 1 });
    pong(1);
    await stream.sendInput(tap);
    expect(send.mock.results[1]?.value).toEqual({ type: "input", action: tap });
    expect(input).not.toHaveBeenCalled();

    // Cross a regular heartbeat. Neither a second contact nor an old pong
    // should change the probe id or give this action back to the socket.
    await vi.advanceTimersByTimeAsync(2_950);
    stream.prepareInput?.();
    await vi.advanceTimersByTimeAsync(75);
    stream.prepareInput?.();
    pong(1);
    await stream.sendInput(tap);
    expect(input).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(180);
    expect(screenshot).toHaveBeenCalledOnce();
    expect(onReconnecting).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(645);
    expect(onReconnecting).toHaveBeenCalledOnce();
    pong(2);
    await vi.advanceTimersByTimeAsync(600);
    expect(sockets).toHaveLength(2);
    expect(input).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledTimes(3);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it.each(["frame", "timeout", "close"])(
  "gives a pending control request one bounded touch probe (%s)",
  async (result) => {
    vi.useFakeTimers();
    const { stream, socket, wheel, posted, onReconnecting, hasPendingInput } = await scrollingSocket();
    try {
      hasPendingInput.mockReturnValue(true);
      stream.prepareInput?.();
      await vi.advanceTimersByTimeAsync(1250);
      expect(onReconnecting).not.toHaveBeenCalled();
      expect(posted()).toEqual([]);
      if (result === "frame") {
        hasPendingInput.mockReturnValue(false);
        await stream.sendInput(wheel);
        expect(posted()).toEqual([expect.objectContaining({ kind: "wheel_position", y: 20 })]);
        socket.dispatchEvent(new MessageEvent("message", { data: livePacket().buffer }));
        await vi.advanceTimersByTimeAsync(1750);
        expect(onReconnecting).not.toHaveBeenCalled();
        expect(posted()).toHaveLength(1);
      } else if (result === "close") {
        socket.dispatchEvent(Object.assign(new Event("close"), { code: 1006 }));
        expect(onReconnecting).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(1750);
        expect(onReconnecting).toHaveBeenCalledOnce();
      } else {
        await vi.advanceTimersByTimeAsync(1749);
        expect(onReconnecting).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(onReconnecting).toHaveBeenCalledOnce();
      }
    } finally {
      stream.close();
      vi.useRealTimers();
    }
  },
);

it.each([false, true])(
  "keeps a long swipe on HTTP with fresh pictures and a missing echo (prior pong: %s)",
  async (warm) => {
    vi.useFakeTimers();
    const { stream, sockets, onReconnecting, screenshot, input } = directFallback();
    const wheel = { kind: "wheel", nx: 0.4, ny: 0.5, deltaX: 0, deltaY: 20 } as const;
    try {
      await vi.advanceTimersByTimeAsync(0);
      const send = vi.fn((raw: string) => JSON.parse(raw));
      const socket = Object.assign(sockets[0]!, { send, readyState: 1 });
      socket.dispatchEvent(new Event("open"));
      const frame = () => socket.dispatchEvent(new MessageEvent("message", { data: livePacket().buffer }));
      frame();
      const pong = (id: number) =>
        socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "pong", id }) }));
      if (warm) {
        await vi.advanceTimersByTimeAsync(3000);
        pong(1);
      }
      stream.prepareInput?.();
      for (let n = 0; n < 65; n++) {
        await stream.sendInput(wheel);
        await vi.advanceTimersByTimeAsync(100);
        frame();
      }
      expect(input).toHaveBeenCalledTimes(65);
      expect(screenshot).not.toHaveBeenCalled();
      expect(onReconnecting).not.toHaveBeenCalled();
      const latest = warm ? 4 : 3;
      expect(send.mock.results.map((call) => call.value.type)).toEqual(Array(latest).fill("ping"));
      pong(latest - 1);
      await stream.sendInput(wheel);
      expect(input).toHaveBeenCalledTimes(66);
      pong(latest);
      await stream.sendInput(wheel);
      expect(send).toHaveBeenLastCalledWith(JSON.stringify({ type: "input", action: wheel }));
    } finally {
      stream.close();
      vi.useRealTimers();
    }
  },
);

it("does not overwrite live frames with a late touch preview or carry a probe past close", async () => {
  vi.useFakeTimers();
  const { stream, sockets, onFrame, onReconnecting, screenshot, input } = directFallback();
  let complete!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    complete = resolve;
  });
  try {
    await vi.advanceTimersByTimeAsync(0);
    const socket = Object.assign(sockets[0]!, { send: vi.fn(), readyState: 1 });
    socket.dispatchEvent(new Event("open"));
    const frame = () => socket.dispatchEvent(new MessageEvent("message", { data: livePacket().buffer }));
    frame();
    stream.prepareInput?.();
    await stream.sendInput({ kind: "text", text: "one" });
    frame();
    await vi.advanceTimersByTimeAsync(200);
    expect(screenshot).not.toHaveBeenCalled();
    screenshot.mockImplementationOnce(() => pending);
    await stream.sendInput({ kind: "text", text: "two" });
    await stream.sendInput({ kind: "text", text: "three" });
    await vi.advanceTimersByTimeAsync(200);
    expect(screenshot).toHaveBeenCalledOnce();
    frame();
    complete(Response.json({ base64: "late", mime: "image/jpeg" }));
    await vi.advanceTimersByTimeAsync(0);
    expect(onFrame).toHaveBeenCalledTimes(3);
    expect(input).toHaveBeenCalledTimes(3);
    stream.close();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onReconnecting).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(1);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("keeps the fast socket retry while a paired HTTP stream carries motion and input", async () => {
  vi.useFakeTimers();
  const cancel = vi.fn();
  const { stream, sockets, input, onFrame } = directFallback(
    new ReadableStream({ start: (controller) => controller.enqueue(livePacket()), cancel }),
  );
  try {
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.dispatchEvent(new Event("open"));
    sockets[0]!.dispatchEvent(new MessageEvent("message", { data: livePacket().buffer }));
    sockets[0]!.dispatchEvent(Object.assign(new Event("close"), { code: 1006 }));
    await vi.advanceTimersByTimeAsync(600);
    expect(onFrame).toHaveBeenLastCalledWith(expect.objectContaining({ jpeg: liveJpeg }));
    expect(sockets).toHaveLength(2);
    const send = vi.fn();
    const retry = Object.assign(sockets[1]!, { readyState: 1, send });
    retry.dispatchEvent(new Event("open"));
    await stream.sendInput({ kind: "text", text: "during recovery" });
    expect(input).toHaveBeenCalledOnce();
    expect(cancel).not.toHaveBeenCalled();
    retry.dispatchEvent(new MessageEvent("message", { data: livePacket().buffer }));
    expect(cancel).toHaveBeenCalledOnce();
    await stream.sendInput({ kind: "text", text: "after recovery" });
    expect(send).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({ type: "input", action: { kind: "text", text: "after recovery" } }),
    );
    expect(input).toHaveBeenCalledOnce();
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("allows activity to recover a socket after the first retry failed under continuous HTTP delivery", async () => {
  vi.useFakeTimers();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const { stream, sockets, input } = directFallback(
    new ReadableStream({
      start: (c) => {
        controller = c;
        c.enqueue(livePacket());
      },
    }),
  );
  try {
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.dispatchEvent(new Event("open"));
    sockets[0]!.dispatchEvent(new MessageEvent("message", { data: livePacket().buffer }));
    sockets[0]!.dispatchEvent(Object.assign(new Event("close"), { code: 1006 }));
    await vi.advanceTimersByTimeAsync(600);
    sockets[1]!.dispatchEvent(new Event("error"));
    await stream.sendInput({ kind: "text", text: "early" });
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(3_000);
      controller.enqueue(new Uint8Array(8));
    }
    expect(sockets).toHaveLength(2);
    await stream.sendInput({ kind: "text", text: "later" });
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(3);
    expect(input).toHaveBeenCalledTimes(2);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("pauses a silent paired HTTP picture and recovers via a preview without replaying input", async () => {
  vi.useFakeTimers();
  const cancel = vi.fn();
  const { stream, sockets, input, onReconnecting, onFrame, screenshot } = directFallback(
    new ReadableStream({ start: (c) => c.enqueue(livePacket()), cancel }),
  );
  try {
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]!.dispatchEvent(new Event("error"));
    await vi.advanceTimersByTimeAsync(5_000);
    sockets[1]!.dispatchEvent(new Event("error"));
    await stream.sendInput({ kind: "text", text: "one" });
    await vi.advanceTimersByTimeAsync(179);
    expect(onFrame).toHaveBeenLastCalledWith(expect.objectContaining({ jpeg: liveJpeg }));
    expect(screenshot).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(4_820);
    expect(onFrame).toHaveBeenLastCalledWith(expect.objectContaining({ dataBase64: "shot" }));
    expect(screenshot).toHaveBeenCalledTimes(2);
    expect(onReconnecting).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onReconnecting).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(onFrame).toHaveBeenLastCalledWith(expect.objectContaining({ dataBase64: "shot" }));
    expect(input).toHaveBeenCalledOnce();
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it.each(["lan", "tailscale", "relay"] as const)(
  "recovers %s JPEG push after an interruption while keeping the preview usable during upgrade",
  async (route) => {
    vi.useFakeTimers();
    vi.stubGlobal("location", new URL("https://viewer.example"));
    const readers: ReadableStreamDefaultController<Uint8Array>[] = [];
    const shots = vi.fn(async () => Response.json({ base64: "preview", mime: "image/jpeg", streamHttp: true }));
    const actions = vi.fn(async () => Response.json({ ok: true }));
    const client = createBrowserClient({
      getRouteKind: () => route,
      isRelayMetered: () => false,
      getDirectBaseUrl: () => (route === "relay" ? null : "http://192.168.1.12:4317"),
      request: async (path) => {
        if (path === BrowserRoutes.input("s")) return actions();
        if (path.startsWith(BrowserRoutes.screenshot("s"))) return shots();
        if (path !== BrowserRoutes.streamHttp("s")) throw Error("Unexpected ticket");
        return new Response(
          new ReadableStream({
            start: (controller) => {
              readers.push(controller);
            },
          }),
          {
            headers: { "content-type": BROWSER_STREAM_TYPE },
          },
        );
      },
    });
    const onFrame = vi.fn();
    const stream = client.connectStream!("s", { onFrame });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(readers).toHaveLength(1);
      readers[0]!.enqueue(livePacket());
      await vi.advanceTimersByTimeAsync(2000);
      expect(shots).toHaveBeenCalledTimes(route === "relay" ? 0 : 1);
      readers[0]!.error(new TypeError("network changed"));
      await vi.advanceTimersByTimeAsync(2000);
      expect(readers).toHaveLength(2);
      expect(onFrame).toHaveBeenLastCalledWith(expect.objectContaining({ dataBase64: "preview" }));
      await stream.sendInput({ kind: "text", text: "sent once" });
      await vi.advanceTimersByTimeAsync(100);
      readers[1]!.enqueue(livePacket());
      await vi.advanceTimersByTimeAsync(0);
      const captures = shots.mock.calls.length;
      await vi.advanceTimersByTimeAsync(6000);
      expect(onFrame).toHaveBeenLastCalledWith(expect.objectContaining({ jpeg: liveJpeg }));
      expect(shots).toHaveBeenCalledTimes(captures);
      expect(actions).toHaveBeenCalledOnce();
      expect(readers).toHaveLength(2);
    } finally {
      stream.close();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  },
);

it.each(["resume", "offline", "cold"] as const)(
  "bounds faster previews after a live socket drops (%s)",
  async (state) => {
    vi.useFakeTimers();
    const { stream, sockets, ticket, screenshot, onFrame, input } = directFallback();
    try {
      await vi.advanceTimersByTimeAsync(0);
      const socket = sockets[0];
      if (!socket) throw new Error("Missing browser socket");
      socket.dispatchEvent(new Event("open"));
      if (state !== "cold") socket.dispatchEvent(new MessageEvent("message", { data: livePacket().buffer }));
      onFrame.mockClear();
      ticket.mockRejectedValue(new TypeError("offline"));
      screenshot.mockRejectedValue(new TypeError("offline"));
      socket.dispatchEvent(Object.assign(new Event("close"), { code: 1006 }));
      await vi.advanceTimersByTimeAsync(5_500);
      expect(screenshot).toHaveBeenCalledTimes(state === "cold" ? 5 : 8);
      if (state === "resume") {
        screenshot.mockResolvedValueOnce(Response.json({ base64: "fresh", mime: "image/jpeg" }));
        await vi.advanceTimersByTimeAsync(200);
        expect(onFrame).toHaveBeenCalledOnce();
        expect(ticket).toHaveBeenCalledTimes(3);
        // A successful preview restores normal backoff even inside the early window.
        screenshot.mockClear();
        await vi.advanceTimersByTimeAsync(1_700);
        expect(screenshot).toHaveBeenCalledTimes(2);
      } else {
        await vi.advanceTimersByTimeAsync(7_000);
        expect(ticket).toHaveBeenCalledTimes(2);
        screenshot.mockClear();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(screenshot).toHaveBeenCalledTimes(2);
      }
      expect(input).not.toHaveBeenCalled();
      stream.close();
      screenshot.mockClear();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(screenshot).not.toHaveBeenCalled();
    } finally {
      stream.close();
      vi.useRealTimers();
    }
  },
);

it("refreshes once at release on direct HTTP and tries a live stream after screenshots recover", async () => {
  vi.useFakeTimers();
  const { stream, sockets, input, screenshot, onReconnecting, onInputError, onError } = directFallback();
  const offline = () => {
    for (let i = 0; i < 3; i++) screenshot.mockRejectedValueOnce(new Error("unavailable"));
  };
  try {
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]?.dispatchEvent(new Event("error"));
    await vi.advanceTimersByTimeAsync(200);
    expect(screenshot).toHaveBeenCalledOnce();
    const point = { button: "left", clicks: 1, nx: 0.2, ny: 0.4 } as const;
    await stream.sendInput({ kind: "pointer_down", ...point });
    await vi.advanceTimersByTimeAsync(100);
    await stream.sendInput({ kind: "pointer_up", ...point });
    expect(screenshot).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(300);
    expect(screenshot).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(4_500);
    expect(sockets).toHaveLength(2);
    sockets[1]?.dispatchEvent(new Event("error"));
    offline();
    const beforeOutage = screenshot.mock.calls.length;
    await vi.advanceTimersByTimeAsync(450);
    expect(screenshot).toHaveBeenCalledTimes(beforeOutage + 1);
    expect(onReconnecting).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(450);
    expect(screenshot).toHaveBeenCalledTimes(beforeOutage + 2);
    expect(onReconnecting).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_100);
    expect(onReconnecting).toHaveBeenCalledOnce();
    expect(sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_500);
    expect(sockets).toHaveLength(3);
    sockets[2]?.dispatchEvent(new Event("error"));
    offline();
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(sockets).toHaveLength(3);
    expect(input).toHaveBeenCalledTimes(2);
    // Even if only the socket path breaks, a later interaction can restore
    // it. No idle probing, no replay, and no media teardown on input errors.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sockets).toHaveLength(3);
    await stream.sendInput({ kind: "click", ...point });
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(4);
    expect(input).toHaveBeenCalledTimes(3);
    sockets[3]?.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify({ type: "input_error", message: "busy" }) }),
    );
    expect(onInputError).toHaveBeenCalledWith(new Error("busy"));
    expect(onError).not.toHaveBeenCalled();
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("keeps an interrupted socket usable over HTTP without duplicating a slow release capture", async () => {
  vi.useFakeTimers();
  const { stream, sockets, screenshot, onClose } = directFallback();
  let finish!: () => void;
  try {
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]?.dispatchEvent(new Event("open"));
    sockets[0]?.dispatchEvent(Object.assign(new Event("close"), { code: 1006 }));
    await vi.advanceTimersByTimeAsync(400);
    expect(onClose).not.toHaveBeenCalled();
    expect(screenshot).toHaveBeenCalledOnce();
    const point = { button: "left", clicks: 1, nx: 0.2, ny: 0.4 } as const;
    await stream.sendInput({ kind: "pointer_down", ...point });
    await vi.advanceTimersByTimeAsync(150);
    expect(screenshot).toHaveBeenCalledOnce();
    screenshot.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finish = () => resolve(Response.json({ base64: "late", mime: "image/jpeg" }));
        }),
    );
    await stream.sendInput({ kind: "pointer_up", ...point });
    expect(screenshot).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(400);
    finish();
    await vi.advanceTimersByTimeAsync(100);
    expect(screenshot).toHaveBeenCalledTimes(2);
    await stream.sendInput({ kind: "pointer_down", ...point });
    await vi.advanceTimersByTimeAsync(180);
    expect(screenshot).toHaveBeenCalledTimes(3);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("previews during a slow ticket request and ignores its late result after close", async () => {
  vi.useFakeTimers();
  let grant!: (response: Response) => void;
  const { stream, sockets, onFrame, ticket } = directFallback();
  ticket.mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      grant = resolve;
    }),
  );
  try {
    await vi.advanceTimersByTimeAsync(1_500);
    expect(onFrame).toHaveBeenCalledOnce();
    stream.close();
    grant(streamTicket());
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sockets).toHaveLength(0);
    expect(onFrame).toHaveBeenCalledOnce();
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("retires hung tickets even when the transport ignores cancellation and discards late grants", async () => {
  vi.useFakeTimers();
  const { stream, sockets, onFrame, input, ticket } = directFallback();
  const grants: ((response: Response) => void)[] = [];
  ticket.mockImplementation(() => new Promise<Response>((resolve) => grants.push(resolve)));
  try {
    await vi.advanceTimersByTimeAsync(60_000);
    expect(grants).toHaveLength(2);
    expect(onFrame).toHaveBeenCalled();
    await stream.sendInput({ kind: "text", text: "once" });
    await vi.advanceTimersByTimeAsync(100);
    expect(input).toHaveBeenCalledOnce();
    expect(grants).toHaveLength(3);
    grants[0]!(streamTicket());
    grants[1]!(streamTicket());
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(0);
    grants[2]!(streamTicket());
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(1);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("retries a timed-out ticket once while the preview remains usable", async () => {
  vi.useFakeTimers();
  const { stream, sockets, onFrame, ticket } = directFallback();
  ticket.mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    throw new DOMException("Host request timed out", "TimeoutError");
  });
  try {
    await vi.advanceTimersByTimeAsync(1_500);
    expect(onFrame).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(5_499);
    expect(ticket).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(1);
    sockets[0]?.dispatchEvent(new Event("error"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ticket).toHaveBeenCalledTimes(2);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("keeps screenshots active after decoder failure until the socket supplies a JPEG", async () => {
  vi.useFakeTimers();
  let socket!: TestSocket;
  class TestSocket extends ResponsiveSocket {
    constructor() {
      super();
      socket = this;
    }
  }
  const screenshot = vi.fn(async () => Response.json({ base64: "preview", mime: "image/jpeg" }));
  const client = createBrowserClient({
    baseUrl: "https://host.example",
    request: async (path) =>
      path === BrowserRoutes.streamTicket("s")
        ? Response.json({
            id: "ticket",
            sessionId: "s",
            wsPath: BrowserRoutes.stream("s"),
            expiresAt: Date.now() + 30_000,
          })
        : screenshot(),
  });
  const onFrame = vi.fn();
  const stream = client.connectStream!("s", { onFrame }, { WebSocketImpl: TestSocket as unknown as typeof WebSocket });
  try {
    await vi.advanceTimersByTimeAsync(0);
    socket.dispatchEvent(new Event("open"));
    const receive = (data: Uint8Array) => socket.dispatchEvent(new MessageEvent("message", { data }));
    stream.sendCapabilities?.({ h264: true });
    const video = encodeBrowserVideoFrame(new Uint8Array([1]), 500, 300, true);
    receive(video);
    expect(onFrame).toHaveBeenCalledOnce();
    stream.sendCapabilities?.({ h264: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(onFrame.mock.lastCall?.[0]).toMatchObject({ dataBase64: "preview" });
    receive(video);
    expect(onFrame).toHaveBeenCalledTimes(2);
    receive(encodeBrowserFrame(new Uint8Array([255, 216, 255, 192, 0, 7, 8, 1, 44, 1, 244, 255, 217]), 500, 300));
    expect(onFrame.mock.lastCall?.[0]).toMatchObject({ width: 500, height: 300 });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(screenshot).toHaveBeenCalledOnce();
    expect(socket.close).not.toHaveBeenCalled();
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("does not retry a rejected Browser ticket or send input after rejection", async () => {
  const denied = new HostRequestError(403, "forbidden", "denied");
  const request = vi.fn(async () => {
    throw denied;
  });
  const callbacks = { onFrame: vi.fn(), onError: vi.fn(), onClose: vi.fn() };
  const client = createBrowserClient({ baseUrl: "https://host.example", request });
  const connection = client.connectStream!("s", callbacks, { WebSocketImpl: captureSocket(vi.fn()) });
  try {
    await vi.waitFor(() => expect(callbacks.onClose).toHaveBeenCalledOnce());
    await connection.sendInput({ kind: "text", text: "late" });
    expect(request).toHaveBeenCalledOnce();
    expect(callbacks.onError).toHaveBeenCalledExactlyOnceWith(denied);
  } finally {
    connection.close();
  }
});

it("cancels a pending screenshot when a slow direct socket delivers its first image", async () => {
  vi.useFakeTimers();
  let socket!: TestSocket;
  class TestSocket extends EventTarget {
    constructor() {
      super();
      socket = this;
    }
    close() {}
  }
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>((resolve) => {
    finish = resolve;
  });
  let signal: AbortSignal | null | undefined;
  const client = createBrowserClient({
    baseUrl: "https://host.example",
    request: async (path, options) => {
      if (path === BrowserRoutes.streamTicket("s")) {
        return Response.json({ id: "ticket", sessionId: "s", wsPath: BrowserRoutes.stream("s"), expiresAt: 30_000 });
      }
      signal = options?.signal;
      return pending;
    },
  });
  const onFrame = vi.fn();
  const stream = client.connectStream!("s", { onFrame }, { WebSocketImpl: TestSocket as unknown as typeof WebSocket });
  try {
    await vi.advanceTimersByTimeAsync(1500);
    expect(signal?.aborted).toBe(false);
    const jpeg = new Uint8Array([255, 216, 255, 192, 0, 7, 8, 1, 44, 1, 244, 255, 217]);
    socket.dispatchEvent(new MessageEvent("message", { data: encodeBrowserFrame(jpeg, 500, 300) }));
    expect(signal?.aborted).toBe(true);
    finish(Response.json({ base64: "stale", mime: "image/jpeg" }));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(onFrame).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ jpeg }));
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("refreshes after Relay input even while a periodic screenshot is in flight", async () => {
  vi.useFakeTimers();
  let resolveOldShot!: (response: Response) => void;
  const oldShot = new Promise<Response>((resolve) => {
    resolveOldShot = resolve;
  });
  const shot = (base64: string) => Response.json({ base64, mime: "image/jpeg" });
  let shots = 0;
  const client = createBrowserClient({
    getRouteKind: () => "relay",
    request: async (path) => {
      if (path.startsWith(BrowserRoutes.screenshot("session"))) return ++shots === 1 ? oldShot : shot("new");
      expect(path).toBe(BrowserRoutes.input("session"));
      return Response.json({ ok: true });
    },
  });
  const onFrame = vi.fn();
  const stream = client.connectStream!("session", { onFrame });
  try {
    await stream.sendInput({ kind: "text", text: "typed" });
    await vi.advanceTimersByTimeAsync(250);
    expect(shots).toBe(1);
    resolveOldShot(shot("old"));
    await vi.advanceTimersByTimeAsync(0);
    expect(shots).toBe(2);
    expect(onFrame).toHaveBeenLastCalledWith(expect.objectContaining({ dataBase64: "new" }));
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it.each([
  { metered: true, cadence: 2_500 },
  { metered: false, cadence: 750 },
])("uses the Relay screenshot budget when metered=$metered", async ({ metered, cadence }) => {
  vi.useFakeTimers();
  const request = vi.fn(async (_path: string) =>
    Response.json({ base64: "shot", mime: "image/jpeg", width: 390, height: 844 }),
  );
  const streamRequest = vi.fn(async () => new Response(null, { status: 204 }));
  const client = createBrowserClient({
    getRouteKind: () => "relay",
    isRelayMetered: () => metered,
    request: (path) => (path === BrowserRoutes.streamHttp("session") ? streamRequest() : request(path)),
  });
  const onFrame = vi.fn();
  const stream = client.connectStream!("session", { onFrame });
  try {
    await vi.advanceTimersByTimeAsync(cadence - 1);
    expect(streamRequest).toHaveBeenCalledTimes(metered ? 0 : 1);
    expect(onFrame).toHaveBeenCalledWith(expect.objectContaining({ width: 390, height: 844 }));
    expect(request).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.every(([path]) => new URLSearchParams(path.split("?")[1]).has("quality"))).toBe(metered);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("signals a polling interruption once per outage, tolerates jitter and rejects late screenshots", async () => {
  vi.useFakeTimers();
  const shot = () => Response.json({ base64: "shot", mime: "image/jpeg" });
  const request = vi.fn(async () => shot());
  const unavailable = new HostRequestError(503, "unavailable", "Unavailable");
  const onFrame = vi.fn();
  const onReconnecting = vi.fn();
  const onError = vi.fn();
  const client = createBrowserClient({ getRouteKind: () => "relay", request });
  const start = Date.now();
  const stream = client.connectStream!("s", { onFrame, onReconnecting, onError });
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(onFrame.mock.lastCall?.[0]).toMatchObject({ inputExpiresAt: start + 6_000 });
    request.mockRejectedValueOnce(unavailable);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onFrame).toHaveBeenCalledTimes(2);
    request.mockRejectedValue(unavailable);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(onReconnecting).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(57_500);
    expect(onReconnecting).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    expect(onFrame).toHaveBeenCalledTimes(2);

    let finish!: (value: Response) => void;
    const delayed = new Promise<Response>((resolve) => {
      finish = resolve;
    });
    request.mockImplementationOnce(() => delayed).mockImplementationOnce(async () => shot());
    await vi.advanceTimersByTimeAsync(9_000);
    finish(shot());
    await vi.advanceTimersByTimeAsync(0);
    expect(onFrame).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onFrame).toHaveBeenCalledTimes(3);
    request.mockResolvedValueOnce(Response.json({ base64: "", mime: "image/jpeg" }));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onReconnecting).toHaveBeenCalledTimes(2);
    request.mockRejectedValueOnce(new HostRequestError(403, "forbidden", "Denied"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(onError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 403 }));
    expect(onFrame).toHaveBeenCalledTimes(3);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("upgrades once after the first authenticated screenshot confirms an unmetered route", async () => {
  vi.useFakeTimers();
  let metered = true;
  const streamRequest = vi.fn(async () => new Response(null, { status: 204 }));
  const client = createBrowserClient({
    getRouteKind: () => "relay",
    isRelayMetered: () => metered,
    request: async (path) => {
      if (path === BrowserRoutes.streamHttp("s")) return streamRequest();
      metered = false;
      return Response.json({ base64: "shot", mime: "image/jpeg" });
    },
  });
  const stream = client.connectStream!("s", { onFrame: vi.fn() });
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    expect(streamRequest).toHaveBeenCalledOnce();
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it("uses change-driven Relay JPEG frames, releasing a static stream while hidden and reopening on resume", async () => {
  vi.useFakeTimers();
  const doc = Object.assign(new EventTarget(), { hidden: false });
  vi.stubGlobal("document", doc);
  const jpeg = new Uint8Array([255, 216, 255, 192, 0, 7, 8, 1, 44, 1, 244, 255, 217]);
  const packet = encodeBrowserFrame(jpeg, 1000, 600);
  const cancel = vi.fn();
  const request = vi.fn(async (path: string) => {
    expect(path).toBe(BrowserRoutes.streamHttp("s"));
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(packet.slice(0, 3));
          c.enqueue(packet.slice(3));
          c.enqueue(encodeBrowserFrame(new Uint8Array(), 0, 0));
        },
        cancel,
      }),
      { headers: { "content-type": BROWSER_STREAM_TYPE } },
    );
  });
  const client = createBrowserClient({ getRouteKind: () => "relay", isRelayMetered: () => false, request });
  const onFrame = vi.fn();
  const stream = client.connectStream!("s", { onFrame });
  try {
    await vi.advanceTimersByTimeAsync(5_000);
    expect(request).toHaveBeenCalledOnce();
    expect(onFrame).toHaveBeenCalledOnce();
    expect(onFrame).toHaveBeenCalledWith(
      expect.objectContaining({ jpeg, width: 500, height: 300, viewportWidth: 1000, viewportHeight: 600 }),
    );
    doc.hidden = true;
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(40_000);
    expect(cancel).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
    doc.hidden = false;
    doc.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(0);
    expect(request).toHaveBeenCalledTimes(2);
    expect(onFrame).toHaveBeenCalledTimes(2);
  } finally {
    stream.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
  expect(cancel).toHaveBeenCalledTimes(2);
});

it("cancels a silent stream, then resumes screenshot fallback without delaying continuous input", async () => {
  vi.useFakeTimers();
  const cancel = vi.fn();
  const shots = vi.fn(async () => Response.json({ base64: "shot", mime: "image/jpeg" }));
  const client = createBrowserClient({
    getRouteKind: () => "relay",
    isRelayMetered: () => false,
    request: async (path) => {
      if (path === BrowserRoutes.streamHttp("s"))
        return new Response(new ReadableStream({ cancel }), { headers: { "content-type": BROWSER_STREAM_TYPE } });
      if (path === BrowserRoutes.input("s")) return Response.json({ ok: true });
      return shots();
    },
  });
  const stream = client.connectStream!("s", { onFrame: vi.fn() });
  try {
    await vi.advanceTimersByTimeAsync(10_000);
    expect(cancel).toHaveBeenCalledOnce();
    expect(shots).toHaveBeenCalledOnce();
    for (let i = 0; i < 5; i++) {
      await stream.sendInput({ kind: "text", text: "a" });
      await vi.advanceTimersByTimeAsync(10);
    }
    expect(shots).toHaveBeenCalledTimes(2);
  } finally {
    stream.close();
    vi.useRealTimers();
  }
});

it.each(["idle", "timeout", "route", "stalled", "scroll", "touch", "loopback"])(
  "keeps Browser JPEG until WebRTC paint and retires the right peer on %s",
  async (scenario) => {
    vi.useFakeTimers();
    let socket!: Socket;
    let peer!: Peer;
    let restart!: () => void;
    class Socket extends EventTarget {
      readyState = 1;
      send = vi.fn((data: string) => JSON.parse(data));
      close = vi.fn();
      constructor() {
        super();
        socket = this;
      }
      receive(data: object) {
        this.dispatchEvent(
          new MessageEvent("message", { data: data instanceof ArrayBuffer ? data : JSON.stringify(data) }),
        );
      }
    }
    class Peer {
      receiver = { jitterBufferTarget: null as number | null };
      addTransceiver = vi.fn(() => {
        if (scenario === "timeout") Object.freeze(this.receiver);
        return { receiver: scenario === "route" ? {} : this.receiver };
      });
      createOffer = vi.fn(async () => ({ type: "offer", sdp: "video" }));
      setLocalDescription = vi.fn();
      setRemoteDescription = vi.fn(async () => {});
      close = vi.fn();
      ontrack?: (event: { track: EventTarget & { kind: string } }) => void;
      constructor() {
        peer = this;
      }
    }
    vi.stubGlobal("RTCPeerConnection", Peer);
    const onFrame = vi.fn();
    const onVideoTrack = vi.fn<(playback: BrowserVideoPlayback) => void>();
    const client = createBrowserClient({
      baseUrl: scenario === "loopback" ? "http://127.0.0.1:4317" : "https://host.lan",
      onRouteChange: (fn) => {
        restart = fn;
      },
      request: async () =>
        Response.json({
          id: "viewer",
          sessionId: "s",
          wsPath: BrowserRoutes.stream("s"),
          expiresAt: Date.now() + 30_000,
        }),
    });
    const stream = client.connectStream!(
      "s",
      { onFrame, onVideoTrack },
      { WebSocketImpl: Socket as unknown as typeof WebSocket },
    );
    try {
      await vi.advanceTimersByTimeAsync(0);
      socket.dispatchEvent(new Event("open"));
      if (scenario === "loopback") {
        expect(socket.send).not.toHaveBeenCalled();
        return;
      }
      expect(socket.send).toHaveReturnedWith({ type: "capabilities", h264: false, webrtc: true });
      const jpeg = encodeBrowserFrame(
        new Uint8Array([255, 216, 255, 192, 0, 7, 8, 1, 44, 1, 244, 255, 217]),
        1200,
        720,
      ).buffer;
      socket.receive({ type: "rtc_start", id: 7, width: 1200, height: 720 });
      await vi.advanceTimersByTimeAsync(0);
      expect(peer.addTransceiver).toHaveBeenCalledWith("video", { direction: "recvonly" });
      expect(peer.receiver.jitterBufferTarget).toBe(scenario === "timeout" || scenario === "route" ? null : 0);
      expect(socket.send).toHaveReturnedWith({ type: "rtc_offer", id: 7, sdp: "video" });
      socket.receive({ type: "rtc_answer", id: 6, sdp: "old" });
      expect(peer.setRemoteDescription).not.toHaveBeenCalled();
      socket.receive({ type: "rtc_answer", id: 7, sdp: "new" });
      expect(peer.setRemoteDescription).toHaveBeenCalledWith({ type: "answer", sdp: "new" });
      peer.ontrack?.({ track: Object.assign(new EventTarget(), { kind: "video" }) });
      const playback = onVideoTrack.mock.calls[0]![0];
      socket.receive(jpeg);
      expect(onFrame).toHaveBeenCalledOnce();
      if (scenario !== "timeout") {
        playback.presented();
        expect(socket.send).toHaveReturnedWith({ type: "rtc_playing", id: 7 });
        socket.receive(jpeg);
        expect(onFrame).toHaveBeenCalledOnce();
      }
      const original = socket;
      if (scenario === "route") restart();
      else if (scenario === "scroll") {
        socket.receive({ type: "ready", wheelStream: "scroll" });
        let seq = 0;
        const move = async (ms: number) => {
          await vi.advanceTimersByTimeAsync(ms);
          await stream.sendInput({ kind: "wheel", nx: 0.4, ny: 0.5, deltaX: 0, deltaY: 12 });
          socket.receive({ type: "wheel_ack", seq: ++seq });
        };
        // A quiet gap starts another gesture. A new paint restarts the
        // stall budget even if confirmations continue uninterrupted.
        for (const delay of [0, 90, 110, 0, 0, 90]) await move(delay);
        expect(playback.signal.aborted).toBe(false);
        playback.presented();
        await move(90);
        await move(89);
        expect(playback.signal.aborted).toBe(false);
        await move(1);
        expect(socket.send).toHaveReturnedWith({ type: "rtc_failed", id: 7 });
        expect(socket.close).not.toHaveBeenCalled();
        await stream.sendInput({ kind: "wheel", nx: 0.4, ny: 0.5, deltaX: 0, deltaY: 12 });
        expect(socket.send.mock.results.at(-1)?.value).toMatchObject({ type: "input", action: { seq: seq + 1 } });
      } else if (scenario === "touch") {
        stream.prepareInput?.();
        socket.receive({ type: "pong", id: 1 });
        stream.prepareInput?.();
        for (let i = 0; i < 4; i++) {
          await vi.advanceTimersByTimeAsync(500);
          playback.presented();
          expect(playback.signal.aborted).toBe(false);
        }
        socket.receive({ type: "rtc_stop", id: 7 });
      } else if (scenario === "idle") socket.receive({ type: "rtc_stop", id: 7 });
      else {
        if (scenario === "timeout") await vi.advanceTimersByTimeAsync(4_000);
        else {
          await vi.advanceTimersByTimeAsync(350);
          playback.presented();
          await vi.advanceTimersByTimeAsync(599);
          expect(playback.signal.aborted).toBe(false);
          await vi.advanceTimersByTimeAsync(1);
        }
        expect(socket.send).toHaveReturnedWith({ type: "rtc_failed", id: 7 });
      }
      expect(playback.signal.aborted).toBe(true);
      expect(peer.close).toHaveBeenCalledOnce();
      playback.presented();
      original.receive(jpeg);
      expect(onFrame).toHaveBeenCalledTimes(scenario === "route" ? 1 : 2);
    } finally {
      stream.close();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  },
);

it("negotiates H.264 capabilities, demultiplexes binary H.264 + JPEG frames, and surfaces stream_mode", async () => {
  const sent: string[] = [];
  let wsInstance: FakeWs | null = null;
  class FakeWs extends EventTarget {
    binaryType = "blob";
    readyState = 0;
    url: string;
    constructor(url: string) {
      super();
      this.url = url;
      wsInstance = this;
    }
    send(data: string) {
      sent.push(data);
    }
    close() {
      this.readyState = 3;
    }
  }
  const client = createBrowserClient({
    baseUrl: "http://127.0.0.1:4317",
    request: async (path) => {
      if (path.includes("stream-ticket")) {
        return Response.json({
          id: "t-1",
          sessionId: "s",
          wsPath: BrowserRoutes.stream("s"),
          expiresAt: Date.now() + 60_000,
        });
      }
      return Response.json({ ok: true });
    },
  });
  const onFrame = vi.fn();
  const onStreamMode = vi.fn();
  let displayHz: 60 | 120 = 120;
  const conn = client.connectStream!(
    "s",
    { onFrame, onStreamMode, getDisplayHz: () => displayHz },
    { WebSocketImpl: FakeWs as unknown as typeof WebSocket },
  );
  conn.sendCapabilities?.({ h264: true });
  await vi.waitFor(() => expect(wsInstance).not.toBeNull());
  wsInstance!.readyState = 1;
  wsInstance!.dispatchEvent(new Event("open"));
  expect(sent).toEqual([JSON.stringify({ type: "capabilities", h264: true })]);

  wsInstance!.dispatchEvent(
    new MessageEvent("message", { data: JSON.stringify({ type: "stream_mode", mode: "dynamic_h264", fps: 60 }) }),
  );
  expect(onStreamMode).toHaveBeenCalledWith({ mode: "dynamic_h264", fps: 60 });

  const idr = new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0, 0x2a, 0, 0, 0, 1, 0x65, 0x88]);
  const delta = new Uint8Array([0, 0, 0, 1, 0x41, 0x9a]);
  const jpeg = new Uint8Array([
    0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x02, 0xd0, 0x05, 0x00, 0x01, 0x01, 0x11, 0x00, 0xff, 0xd9,
  ]);
  wsInstance!.dispatchEvent(
    new MessageEvent("message", { data: encodeBrowserVideoFrame(idr, 1280, 720, true).buffer }),
  );
  wsInstance!.dispatchEvent(
    new MessageEvent("message", { data: encodeBrowserVideoFrame(delta, 1280, 720, false).buffer }),
  );
  displayHz = 60;
  wsInstance!.dispatchEvent(new MessageEvent("message", { data: encodeBrowserFrame(jpeg, 1280, 720).buffer }));
  expect(sent.slice(1).map((message) => JSON.parse(message))).toEqual([
    { type: "display", displayHz: 120 },
    { type: "display", displayHz: 60 },
  ]);

  expect(onFrame).toHaveBeenCalledTimes(3);
  expect(onFrame.mock.calls[0]?.[0]).toMatchObject({
    h264: idr,
    isKeyframe: true,
    mime: "video/h264",
    viewportWidth: 1280,
    viewportHeight: 720,
  });
  expect(onFrame.mock.calls[1]?.[0]).toMatchObject({ h264: delta, isKeyframe: false, mime: "video/h264" });
  expect(onFrame.mock.calls[2]?.[0]).toMatchObject({ jpeg, mime: "image/jpeg", width: 1280, height: 720 });
  conn.close();
});
