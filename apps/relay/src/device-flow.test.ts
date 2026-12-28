import { EventEmitter } from "node:events";
import {
  closeRelayFetch,
  createRelayFetch,
  encodeSessionFrame,
  generateRelayKey,
  getRelayFetchTelemetry,
  prepareRelayFetch,
  RELAY_PATH,
  RELAY_PING,
  RELAY_PONG,
  RELAY_PROTOCOL,
  RELAY_TOKEN_PROTOCOL,
  startRelayHost,
  suspendRelayFetch,
} from "@ramulus/relay-transport";
import { afterEach, expect, it, vi } from "vitest";
import { type WebSocket as ServerSocket, WebSocketServer } from "ws";
import { createRelayServer, type RelayServerOptions } from "./service.ts";

const hostId = "flow-host";
const relayUrl = "wss://relay.invalid";
const route = { registrationToken: "r".repeat(32), accessToken: "a".repeat(32) };

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

// Replace just the WebSocket boundary. Run the actual upgrade, authentication,
// mux, stream credits, device keepalive and passive reaper on the same clock.
async function memoryRelay(options: RelayServerOptions = {}) {
  vi.useFakeTimers({ toFake: ["Date", "performance", "setInterval", "clearInterval", "setTimeout", "clearTimeout"] });
  const server = createRelayServer({ routes: new Map([[hostId, route]]), ...options });
  vi.spyOn(WebSocketServer.prototype, "handleUpgrade").mockImplementation((req, socket, _head, accept) => {
    accept(socket as unknown as ServerSocket, req);
  });
  const devices: MemorySocket[] = [];
  let owner!: MemorySocket;
  class MemorySocket extends EventTarget {
    static OPEN = 1;
    protocol = RELAY_PROTOCOL;
    readyState = 1;
    bufferedAmount = 0;
    readonly uplink: string[] = [];
    readonly downlink: string[] = [];
    readonly received: number[] = [];
    readonly peer = Object.assign(new EventEmitter(), {
      readyState: 1,
      bufferedAmount: 0,
      terminate: () => this.close(),
      close: () => this.close(),
      send: (frame: string | Uint8Array, options?: unknown, callback?: () => void) => {
        if (typeof frame !== "string") this.received.push(frame[0]!);
        const data = typeof frame === "string" ? frame : Uint8Array.from(frame).buffer;
        this.downlink.push(typeof frame === "string" ? frame : "binary");
        queueMicrotask(() => {
          if (this.readyState === 1) this.dispatchEvent(new MessageEvent("message", { data }));
          if (typeof options === "function") options();
          else callback?.();
        });
      },
    });
    constructor(url: URL, init: string[] | { protocols: string[]; headers: Record<string, string> }) {
      super();
      if (url.searchParams.get("role") === "device") devices.push(this);
      else owner = this;
      const { protocols, headers } = Array.isArray(init) ? { protocols: init, headers: {} } : init;
      const req = { url: url.href, headers: { ...headers, "sec-websocket-protocol": protocols.join(", ") } };
      queueMicrotask(() => (server.server as EventEmitter).emit("upgrade", req, this.peer, Buffer.alloc(0)));
    }
    send(frame: string | Uint8Array) {
      this.uplink.push(typeof frame === "string" ? frame : "binary");
      queueMicrotask(() => this.peer.emit("message", frame, typeof frame !== "string"));
    }
    close() {
      if (this.readyState !== 1) return;
      this.readyState = this.peer.readyState = 3;
      this.peer.emit("close");
      this.dispatchEvent(new Event("close"));
    }
  }
  vi.stubGlobal("fetch", () => Promise.reject(new Error("No external network")));
  vi.stubGlobal("WebSocket", MemorySocket);
  const key = await generateRelayKey();
  let connected!: () => void;
  let fail!: (err: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    connected = resolve;
    fail = reject;
  });
  let body!: ReadableStreamDefaultController<Uint8Array>;
  const host = startRelayHost({
    relayUrl,
    hostId,
    registrationToken: route.registrationToken,
    privateKey: key.privateKey,
    onStateChange: (state) => {
      if (state.connected) connected();
      if (state.state === "error") fail(new Error("Host failed to connect"));
    },
    fetch: () =>
      new Response(
        new ReadableStream({
          start: (controller) => {
            body = controller;
          },
        }),
        {
          headers: { "content-type": "text/event-stream" },
        },
      ),
  });
  await ready;
  const fetch = createRelayFetch({ relayUrl, hostId, accessToken: route.accessToken, hostPublicKey: key.publicKey });
  return {
    devices,
    async openDevice() {
      const device = new MemorySocket(new URL(`${RELAY_PATH}?role=device&host=${hostId}`, relayUrl), [
        RELAY_PROTOCOL,
        RELAY_TOKEN_PROTOCOL + route.accessToken,
      ]);
      await vi.advanceTimersByTimeAsync(0);
      expect(device.downlink).toContain("ready");
      const sid = devices.length;
      return {
        device,
        forward: (payload: Uint8Array) => owner.peer.emit("message", encodeSessionFrame(sid, payload), true),
      };
    },
    fetch,
    push: (bytes: Uint8Array) => body.enqueue(bytes),
    async close() {
      closeRelayFetch(fetch);
      await host.close();
      await server.close();
    },
  };
}

it.each([false, true])("keeps a 240s downlink alive across idle sweeps (credit frames: %s)", async (credits) => {
  const link = await memoryRelay();
  try {
    const events = await link.fetch("https://ramulus.invalid/api/events");
    const reader = events.body!.getReader();
    const device = link.devices[0]!;
    await vi.advanceTimersByTimeAsync(0);
    expect(device.uplink).toContain(RELAY_PING);
    expect(device.downlink).toContain(RELAY_PONG);
    device.uplink.length = device.downlink.length = 0;
    const chunk = new Uint8Array(credits ? 32 * 1024 : 15);
    for (let i = 0; i < 16; i++) {
      await vi.advanceTimersByTimeAsync(15_000);
      expect(
        getRelayFetchTelemetry(link.fetch)?.connected,
        `At ${(i + 1) * 15}s the device sent ${JSON.stringify(device.uplink)} after opening`,
      ).toBe(true);
      link.push(chunk);
      expect((await reader.read()).value?.length).toBe(chunk.length);
    }
    await vi.advanceTimersByTimeAsync(0);
    expect(device.uplink.filter((f) => f === "binary")).toHaveLength(credits ? 4 : 0);
    expect(device.uplink.filter((f) => f === RELAY_PING)).toHaveLength(credits ? 0 : 2);
    expect(device.downlink.filter((f) => f === RELAY_PONG)).toHaveLength(credits ? 0 : 2);
    await reader.cancel();
  } finally {
    await link.close();
  }
});

it("keeps the normal idle cadence and stops pings during suspension and at idle expiry", async () => {
  const link = await memoryRelay();
  try {
    await prepareRelayFetch(link.fetch, new AbortController().signal);
    const idle = link.devices[0]!;
    await vi.advanceTimersByTimeAsync(600_000);
    expect(idle.uplink.filter((frame) => frame === RELAY_PING)).toHaveLength(1 + Math.floor(600_000 / 28_000));
    expect(idle.readyState).toBe(3);
    await prepareRelayFetch(link.fetch, new AbortController().signal);
    const suspended = link.devices[1]!;
    expect(suspendRelayFetch(link.fetch, 120_000)).toBe(true);
    const sent = suspended.uplink.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(suspended.uplink).toHaveLength(sent);
    expect(suspended.readyState).toBe(3);
  } finally {
    await link.close();
  }
});

it("reaps a half-open device even when the Host continues writing downstream", async () => {
  const link = await memoryRelay();
  try {
    const { device, forward } = await link.openDevice();
    for (let i = 0; i < 13; i++) {
      await vi.advanceTimersByTimeAsync(15_000);
      forward(Uint8Array.of(i));
    }
    expect(device.received).toHaveLength(13);
    expect(device.uplink).toEqual([]);
    expect(device.readyState).toBe(1);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(device.readyState).toBe(3);
  } finally {
    await link.close();
  }
});

it("waits for low water on every enqueue and drains once in order without blocking other devices", async () => {
  const link = await memoryRelay({ highWaterMark: 1024, lowWaterMark: 512 });
  try {
    const slow = await link.openDevice();
    const fast = await link.openDevice();
    const before = vi.getTimerCount();
    slow.device.peer.bufferedAmount = 1025;
    const sequence = Array.from({ length: 100 }, (_, i) => i);
    for (const i of sequence) {
      slow.forward(Uint8Array.of(i));
      fast.forward(Uint8Array.of(i));
    }
    expect(fast.device.received).toEqual(sequence);
    expect(slow.device.received).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(before + 1);
    slow.device.peer.bufferedAmount = 513;
    await vi.advanceTimersByTimeAsync(15);
    slow.forward(Uint8Array.of(100));
    expect(slow.device.received).toHaveLength(0);
    slow.device.peer.bufferedAmount = 512;
    await vi.advanceTimersByTimeAsync(30);
    expect(slow.device.received).toEqual([...sequence, 100]);
    expect(vi.getTimerCount()).toBe(before);
  } finally {
    await link.close();
  }
});

it("enforces both the byte cap and no-progress deadline independently for each paused device", async () => {
  const link = await memoryRelay({ highWaterMark: 1024, hardBufferCap: 80_000, backpressureTimeoutMs: 60 });
  try {
    const full = await link.openDevice();
    const stalled = await link.openDevice();
    full.device.peer.bufferedAmount = stalled.device.peer.bufferedAmount = 1024;
    full.forward(new Uint8Array(40_000));
    full.forward(new Uint8Array(40_000));
    expect(full.device.readyState).toBe(3);
    stalled.forward(Uint8Array.of(1));
    await vi.advanceTimersByTimeAsync(45);
    expect(stalled.device.readyState).toBe(1);
    stalled.forward(Uint8Array.of(2));
    await vi.advanceTimersByTimeAsync(15);
    expect(stalled.device.readyState).toBe(3);
    expect(stalled.device.received).toEqual([]);
  } finally {
    await link.close();
  }
});

it("resumes a queue created after the last send reached high water, keeping edge control available", async () => {
  const link = await memoryRelay({ highWaterMark: 1024, lowWaterMark: 512 });
  try {
    const { device, forward } = await link.openDevice();
    const send = device.peer.send;
    vi.spyOn(device.peer, "send").mockImplementationOnce((frame, opts, done) => {
      send(frame, opts, done);
      device.peer.bufferedAmount = 1024;
    });
    forward(Uint8Array.of(1));
    device.peer.bufferedAmount = 750;
    forward(Uint8Array.of(2));
    device.send(RELAY_PING);
    await vi.advanceTimersByTimeAsync(15);
    expect(device.received).toEqual([1]);
    expect(device.downlink.at(-1)).toBe(RELAY_PONG);
    device.peer.bufferedAmount = 0;
    await vi.advanceTimersByTimeAsync(15);
    expect(device.received).toEqual([1, 2]);
  } finally {
    await link.close();
  }
});

it("reserves an edge reply without letting probes exceed the device cap", async () => {
  const link = await memoryRelay({ highWaterMark: 1024, hardBufferCap: 80_000 });
  try {
    const { device, forward } = await link.openDevice();
    device.peer.bufferedAmount = 79_995;
    forward(Uint8Array.of(0));
    device.send(RELAY_PING);
    await vi.advanceTimersByTimeAsync(0);
    expect(device.downlink.at(-1)).toBe(RELAY_PONG);
    expect(device.readyState).toBe(1);
    device.peer.bufferedAmount += RELAY_PONG.length;
    device.send(RELAY_PING);
    await vi.advanceTimersByTimeAsync(0);
    expect(device.readyState).toBe(3);
    expect(device.received).toEqual([]);
  } finally {
    await link.close();
  }
});
