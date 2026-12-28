import { type Server, Socket } from "node:net";
import { setImmediate } from "node:timers/promises";
import { listenAtomicIpcServer } from "@ramulus/host-service/ipc-endpoint";
import {
  computePtyHolderClientProof,
  type HolderAdoptedTerminal,
  PTY_HOLDER_MAX_FRAME_BYTES,
  PTY_HOLDER_PROTOCOL_VERSION,
  type PtyHolderServerMessage,
} from "@ramulus/host-service/pty-holder";
import { TERMINAL_SCROLLBACK_LENGTH, TerminalScrollback } from "@ramulus/host-service/pty-vt";
import { afterEach, expect, it, vi } from "vitest";
import { PtyHolderClient, type PtyHolderEvent } from "./pty-holder-client.ts";
import { startPtyHolderDaemon } from "./pty-holder-daemon.ts";
import { PtyHolderWriter } from "./pty-holder-writer.ts";
import { type TerminalStreamMessage, Terminals } from "./terminals.ts";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node-pty", () => ({ spawn }));
vi.mock("../util/pty-spawn.ts", () => ({ ensureSpawnHelper() {} }));
vi.mock(import("@ramulus/host-service/ipc-endpoint"), async (original) => ({
  ...(await original()),
  listenAtomicIpcServer: vi.fn(),
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function connection() {
  const socket = new Socket();
  const frames: PtyHolderServerMessage[] = [];
  const state = { blocked: false };
  vi.spyOn(socket, "write").mockImplementation((frame) => {
    frames.push(JSON.parse(frame.toString()));
    return !state.blocked;
  });
  return { socket, state, frames };
}

function output(id: string, data: string, cursor: number): PtyHolderServerMessage {
  return { type: "event", event: "data", id, data, cursor, lastActivityAt: cursor };
}

it("honors repeated backpressure per socket without duplicating the accepted frame or passing the exit", async () => {
  const slow = connection();
  const fast = connection();
  const writer = new PtyHolderWriter(slow.socket);
  const other = new PtyHolderWriter(fast.socket);
  slow.state.blocked = true;
  for (let i = 0; i < 100; i++) {
    writer.write(output("one", "猫", i + 1));
    other.write(output("two", "x", i + 1));
  }
  const exit = { type: "event", event: "exit", id: "one", cursor: 100, exitCode: 23, exitedAt: 123 } as const;
  writer.write(exit);
  expect(slow.frames).toEqual([output("one", "猫", 1)]);
  expect(fast.frames).toHaveLength(100);
  expect(slow.socket.listenerCount("drain")).toBe(1);
  slow.socket.emit("drain");
  expect(slow.frames).toHaveLength(2);
  expect(slow.socket.listenerCount("drain")).toBe(1);
  slow.state.blocked = false;
  const ready = writer.ready;
  slow.socket.emit("drain");
  await ready;
  expect(slow.frames).toEqual([...Array.from({ length: 100 }, (_, i) => output("one", "猫", i + 1)), exit]);
  expect(slow.socket.listenerCount("drain")).toBe(0);
  slow.socket.destroy();
  fast.socket.destroy();
});

it("counts socket and queued UTF-8 bytes against the cap and releases stalled writers", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const full = connection();
  const writer = new PtyHolderWriter(full.socket);
  full.state.blocked = true;
  writer.write(output("t", "x", 1));
  Object.defineProperty(full.socket, "writableLength", { value: PTY_HOLDER_MAX_FRAME_BYTES - 64 * 1024 - 1000 });
  writer.write(output("t", "猫".repeat(200), 201));
  expect(full.socket.destroyed).toBe(false);
  writer.write(output("t", "猫".repeat(200), 401));
  expect(full.socket.destroyed).toBe(true);
  await writer.ready;
  expect(full.frames).toHaveLength(1);
  const stalled = connection();
  const waiting = new PtyHolderWriter(stalled.socket);
  stalled.state.blocked = true;
  waiting.write(output("t", "first", 5));
  vi.advanceTimersByTime(9_999);
  waiting.write(output("t", "later", 10));
  expect(stalled.socket.destroyed).toBe(false);
  vi.advanceTimersByTime(1);
  await waiting.ready;
  expect(stalled.socket.destroyed).toBe(true);
  expect(stalled.socket.listenerCount("drain")).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

it("bounds the entire RPC pause even when partial drains keep accepting one frame", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { socket, state, frames } = connection();
  const writer = new PtyHolderWriter(socket);
  state.blocked = true;
  for (let i = 1; i <= 4; i++) writer.write(output("t", "x", i));
  const ready = writer.ready;
  vi.advanceTimersByTime(6_000);
  socket.emit("drain");
  expect(writer.ready).toBe(ready);
  expect(socket.isPaused()).toBe(true);
  vi.advanceTimersByTime(4_000);
  expect(socket.destroyed).toBe(true);
  await ready;
  socket.emit("drain");
  expect(frames).toHaveLength(2);
  expect(socket.listenerCount("drain")).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
});

async function holderFixture() {
  let server!: Server;
  vi.mocked(listenAtomicIpcServer).mockImplementation(async (options) => {
    server = options.server;
    return { endpointPath: options.endpointPath, close: async () => {} };
  });
  const keyHex = "01".repeat(32);
  const daemon = await startPtyHolderDaemon({ keyHex, endpointPath: "test", idleExitMs: 0 });
  async function attach(instanceId: string, dataEpoch = "epoch", resumeOnly = false) {
    const client = connection();
    server.emit("connection", client.socket);
    const challenge = client.frames[0];
    if (challenge?.type !== "challenge") throw new Error("Missing challenge");
    const fields = {
      protocolVersion: PTY_HOLDER_PROTOCOL_VERSION,
      clientNonce: "aa".repeat(32),
      hostId: "host",
      dataEpoch,
      instanceId,
    };
    const proof = computePtyHolderClientProof(keyHex, { ...fields, serverNonce: challenge.nonce });
    const send = (msg: object) => client.socket.emit("data", Buffer.from(`${JSON.stringify(msg)}\n`));
    send({ type: "auth", ...fields, proof, resumeOnly });
    await setImmediate();
    return { ...client, send };
  }
  return { daemon, attach };
}

it("only lets a disconnected instance resume without taking over an active Host or changing its timeline", async () => {
  const { daemon, attach } = await holderFixture();
  try {
    const first = await attach("first");
    expect(first.frames[1]?.type).toBe("auth_ok");
    first.socket.destroy();
    await setImmediate();
    const resumed = await attach("first", "epoch", true);
    expect(resumed.frames[1]).toMatchObject({ type: "auth_ok", timelineReset: false });
    const next = await attach("second");
    expect(resumed.socket.destroyed).toBe(true);
    expect((await attach("first", "epoch", true)).frames[1]?.type).toBe("auth_error");
    expect(next.socket.destroyed).toBe(false);
    next.socket.destroy();
    await setImmediate();
    expect((await attach("first", "epoch", true)).frames[1]?.type).toBe("auth_error");
    expect((await attach("second", "changed", true)).frames[1]?.type).toBe("auth_error");
    expect((await attach("second", "epoch", true)).frames[1]?.type).toBe("auth_ok");
  } finally {
    await daemon.close();
  }
});

it("does not let a disconnected reset claim a newer Host when the old PTY exits", async () => {
  let exit!: (value: { exitCode: number }) => void;
  const kill = vi.fn();
  spawn.mockReturnValue({
    pid: 18,
    kill,
    onData: () => ({ dispose() {} }),
    onExit(callback: typeof exit) {
      exit = callback;
      return { dispose() {} };
    },
  });
  const { daemon, attach } = await holderFixture();
  try {
    const first = await attach("first");
    first.send({
      type: "req",
      id: "spawn",
      method: "spawn",
      params: { info: { id: "t" }, shell: "mock", args: [], env: {}, cols: 80, rows: 24 },
    });
    await vi.waitFor(() => expect(first.frames.at(-1)).toMatchObject({ type: "res", ok: true }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const resetting = await attach("reset", "other");
    expect(kill).toHaveBeenCalledOnce();
    resetting.socket.destroy();
    const current = await attach("current");
    exit({ exitCode: 0 });
    await setImmediate();
    expect(current.socket.destroyed).toBe(false);
    expect(resetting.frames).toHaveLength(1);
    current.send({ type: "req", id: "check", method: "ping" });
    await setImmediate();
    expect(current.frames.at(-1)).toMatchObject({ type: "res", id: "check", ok: true, result: { totalCount: 0 } });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    await daemon.close();
  }
});

it("preserves the Holder's real replay window, cursor gap and exit across a blocked Host takeover", async () => {
  let data!: (value: string) => void;
  let exit!: (value: { exitCode: number }) => void;
  const dispose = vi.fn();
  const pause = vi.fn();
  const resume = vi.fn();
  spawn.mockReturnValue({
    pid: 17,
    pause,
    resume,
    onData(callback: typeof data) {
      data = callback;
      return { dispose };
    },
    onExit(callback: typeof exit) {
      exit = callback;
      return { dispose };
    },
  });
  const { daemon, attach } = await holderFixture();
  try {
    const first = await attach("first");
    first.send({
      type: "req",
      id: "1",
      method: "spawn",
      params: { info: { id: "t" }, shell: "sh", args: [], env: {}, cols: 80, rows: 24 },
    });
    await vi.waitFor(() => expect(first.frames.at(-1)).toMatchObject({ type: "res", ok: true }));
    first.state.blocked = true;
    first.send({ type: "req", id: "pause", method: "pause", params: { id: "t" } });
    await setImmediate();
    expect(pause).toHaveBeenCalledOnce();
    first.send({ type: "req", id: "resume", method: "resume", params: { id: "t" } });
    await setImmediate();
    // Live output can block the writer again before the decoded RPC wakes.
    first.socket.emit("drain");
    data("a");
    await setImmediate();
    expect(resume).not.toHaveBeenCalled();
    const suffix = "猫".repeat(TERMINAL_SCROLLBACK_LENGTH + 16);
    data(suffix);
    exit({ exitCode: 7 });
    expect(first.frames.at(-1)).toMatchObject({ event: "data", cursor: 1 });
    const next = await attach("second");
    expect(first.socket.destroyed).toBe(true);
    first.socket.emit("drain");
    await setImmediate();
    expect(resume).not.toHaveBeenCalled();
    expect(first.frames.at(-1)).toMatchObject({ event: "data", cursor: 1 });
    next.send({ type: "req", id: "2", method: "adoptAll" });
    await setImmediate();
    const reply = next.frames.at(-1);
    if (reply?.type !== "res" || !reply.ok) throw new Error("Missing adoption");
    const [adopted] = reply.result as HolderAdoptedTerminal[];
    expect(adopted?.snapshot.info).toMatchObject({ running: false, exitCode: 7 });
    vi.spyOn(PtyHolderClient.prototype, "connectIfRunning").mockResolvedValue(true);
    vi.spyOn(PtyHolderClient.prototype, "adoptAll").mockResolvedValue([adopted!]);
    const host = new Terminals({
      holder: { serviceDir: "test", platform: "win32", hostId: "host", dataEpoch: "epoch", instanceId: "second" },
    });
    expect(await host.initHolder()).toMatchObject({ adoptedCount: 1, fallbackReason: null });
    const { snapshot, replay } = adopted!;
    expect(host.readBuffer("t", { since: 1 })).toMatchObject({
      truncated: true,
      cursor: snapshot.cursor,
      info: { exitCode: 7 },
    });
    expect(host.readBuffer("t", { since: snapshot.cursor - 2 })).toMatchObject({ truncated: false, text: "猫猫" });
    expect(snapshot.startOffset).toBe(17);
    expect(snapshot.cursor).toBe(suffix.length + 1);
    const ring = new TerminalScrollback();
    ring.hydrate(replay, snapshot.cursor, snapshot.modes);
    expect(ring.readReplay(1)).toMatchObject({ cursor: snapshot.cursor, truncated: true, data: suffix.slice(16) });
    expect(ring.readReplay(snapshot.cursor - 2)).toMatchObject({ truncated: false, data: "猫猫" });
  } finally {
    await daemon.close();
  }
});

it("registers every terminal before fetching deferred replay so concurrent live output and exit survive", async () => {
  vi.spyOn(PtyHolderClient.prototype, "connectIfRunning").mockResolvedValue(true);
  const deferred = ["first", "second"].map((id) => ({
    snapshot: {
      info: { id, running: true },
      cursor: 7,
      startOffset: 0,
      pid: 1,
      modes: { ...new TerminalScrollback().modes, bracketedPaste: true },
    },
    replay: "",
    replayDeferred: true,
  })) as HolderAdoptedTerminal[];
  vi.spyOn(PtyHolderClient.prototype, "adoptAll").mockResolvedValue(deferred);
  vi.spyOn(PtyHolderClient.prototype, "readReplay").mockImplementation(async function (this: PtyHolderClient, id) {
    if (id === "first") {
      const emit = (this as unknown as { options: { onEvent(event: PtyHolderEvent): void } }).options.onEvent;
      emit?.({ type: "event", event: "data", id: "second", cursor: 8, data: "!", lastActivityAt: 11 });
      emit?.({ type: "event", event: "exit", id: "second", cursor: 8, exitCode: 7, exitedAt: 12 });
      emit?.({ type: "event", event: "data", id, cursor: 8, data: "+", lastActivityAt: 11 });
    }
    return { replay: id === "first" ? "1234567" : "1234567!", cursor: id === "first" ? 7 : 8 };
  });
  const host = new Terminals({
    holder: { serviceDir: "test", platform: "win32", hostId: "host", dataEpoch: "epoch", instanceId: "new" },
  });
  expect(await host.initHolder()).toMatchObject({ adoptedCount: 2, fallbackReason: null });
  // Older Holders may only include VT mode flags in the adoption snapshot.
  expect(host.getModes("first")?.bracketedPaste).toBe(true);
  expect(host.readBuffer("first")).toMatchObject({ text: "1234567+", cursor: 8 });
  expect(host.readBuffer("second")).toMatchObject({ text: "1234567!", cursor: 8, info: { exitCode: 7 } });
});

function surviving(replay: string, cursor = replay.length): HolderAdoptedTerminal {
  return {
    snapshot: {
      info: { id: "t", workspaceId: "w", running: true, exitCode: null },
      cursor,
      pid: 17,
      startOffset: cursor - replay.length,
    },
    replay,
  } as HolderAdoptedTerminal;
}

async function recoveryFixture() {
  const connect = vi.spyOn(PtyHolderClient.prototype, "connectIfRunning").mockResolvedValue(true);
  const adopt = vi.spyOn(PtyHolderClient.prototype, "adoptAll").mockResolvedValue([surviving("ab")]);
  const valid = vi.fn(() => true);
  const changes = vi.fn();
  const host = new Terminals({
    holder: {
      serviceDir: "test",
      platform: "win32",
      hostId: "host",
      dataEpoch: "epoch",
      instanceId: "same",
      isWorkspaceValid: valid,
    },
    onChange: changes,
  });
  await host.initHolder();
  const client = connect.mock.contexts[0] as unknown as {
    options: { onDisconnect(reason: string): void; onEvent(event: PtyHolderEvent): void };
  };
  const messages: TerminalStreamMessage[] = [];
  host.attach("t", (message) => messages.push(message), { since: 2 });
  return {
    host,
    connect,
    adopt,
    changes,
    valid,
    messages,
    disconnect: () => client.options.onDisconnect("socket_closed"),
    emit: client.options.onEvent,
  };
}

it("resumes existing viewers and their pauses once, deduplicating replay, overlapping frames and exit", async () => {
  const { host, connect, adopt, changes, messages, disconnect, emit } = await recoveryFixture();
  const pause = vi.spyOn(PtyHolderClient.prototype, "pause").mockReturnValue(true);
  const resume = vi.spyOn(PtyHolderClient.prototype, "resume").mockReturnValue(true);
  const token = Symbol();
  host.setBackpressure("t", token, true);
  host.claimSize("t", "viewer");
  adopt.mockResolvedValue([surviving("ab猫")]);
  disconnect();
  disconnect();
  expect(host.info("t")?.running).toBe(true);
  expect(messages).toEqual([]);
  expect(await host.initHolder()).toMatchObject({ fallbackReason: null, adoptedCount: 1 });
  expect(connect).toHaveBeenCalledTimes(2);
  expect(connect).toHaveBeenLastCalledWith({ resumeOnly: true });
  expect(pause).toHaveBeenCalledTimes(2);
  host.setBackpressure("t", token, false);
  expect(resume).toHaveBeenCalledOnce();
  expect(host.getSizeOwner("t")).toBe("viewer");
  emit({ type: "event", event: "data", id: "t", cursor: 3, data: "猫", lastActivityAt: 1 });
  emit({ type: "event", event: "data", id: "t", cursor: 5, data: "猫🪴", lastActivityAt: 2 });
  const exit = { type: "event", event: "exit", id: "t", exitCode: 9, cursor: 5, exitedAt: 3 } as const;
  changes.mockClear();
  emit(exit);
  emit(exit);
  emit({ type: "event", event: "data", id: "t", cursor: 6, data: "!", lastActivityAt: 4 });
  expect(changes).toHaveBeenCalledOnce();
  expect(messages).toEqual([
    { type: "data", data: "猫", cursor: 3 },
    { type: "data", data: "🪴", cursor: 5 },
    { type: "exit", exitCode: 9, cursor: 5 },
  ]);
  expect(host.readBuffer("t", { since: 2 })).toMatchObject({ text: "猫🪴", cursor: 5, truncated: false });
  disconnect();
  expect(connect).toHaveBeenCalledTimes(2);
  await host.detachAll();
});

it("orders deferred catch-up and concurrent exit, keeping the previous cursor visible while reading", async () => {
  const { host, adopt, messages, disconnect, emit } = await recoveryFixture();
  adopt.mockResolvedValue([{ ...surviving("", 4), replayDeferred: true }]);
  vi.spyOn(PtyHolderClient.prototype, "readReplay").mockImplementation(async () => {
    emit({ type: "event", event: "data", id: "t", cursor: 6, data: "ef", lastActivityAt: 1 });
    emit({ type: "event", event: "exit", id: "t", cursor: 6, exitCode: 7, exitedAt: 2 });
    expect(host.readBuffer("t")).toMatchObject({ cursor: 2, text: "ab" });
    expect(messages).toEqual([]);
    return { replay: "abcde", cursor: 5 };
  });
  disconnect();
  await host.initHolder();
  expect(messages).toEqual([
    { type: "data", data: "cdef", cursor: 6 },
    { type: "exit", exitCode: 7, cursor: 6 },
  ]);
  expect(host.readBuffer("t")).toMatchObject({ cursor: 6, text: "abcdef", info: { running: false, exitCode: 7 } });
  await host.detachAll();
});

it("retries a disconnect during deferred replay once without publishing the unfinished window", async () => {
  const { host, adopt, connect, messages, disconnect, emit } = await recoveryFixture();
  adopt.mockResolvedValueOnce([{ ...surviving("", 3), replayDeferred: true }]).mockResolvedValue([surviving("abcd")]);
  vi.spyOn(PtyHolderClient.prototype, "readReplay").mockImplementationOnce(async () => {
    emit({ type: "event", event: "data", id: "t", cursor: 4, data: "d", lastActivityAt: 1 });
    disconnect();
    throw new Error("disconnected");
  });
  disconnect();
  await host.initHolder();
  expect(connect).toHaveBeenCalledTimes(3);
  expect(messages).toEqual([{ type: "data", data: "cd", cursor: 4 }]);
  adopt.mockRejectedValue(new Error("disconnected"));
  disconnect();
  await host.initHolder();
  expect(connect).toHaveBeenCalledTimes(5);
  expect(messages.at(-1)).toEqual({ type: "exit", exitCode: null, cursor: 4 });
  await host.detachAll();
});

it("reports an over-window gap and replays the retained tail before the exit missed during disconnect", async () => {
  const { host, adopt, messages, disconnect } = await recoveryFixture();
  const cursor = TERMINAL_SCROLLBACK_LENGTH + 8;
  const item = surviving("tail", cursor);
  adopt.mockResolvedValue([
    {
      ...item,
      snapshot: { ...item.snapshot, pid: null, info: { ...item.snapshot.info, running: false, exitCode: 8 } },
    },
  ]);
  disconnect();
  await host.initHolder();
  expect(messages).toEqual([
    { type: "data", data: expect.stringMatching(/tail$/), cursor, truncated: true },
    { type: "exit", exitCode: 8, cursor },
  ]);
  expect(host.readReplay("t", 2)).toMatchObject({ cursor, truncated: true, data: "tail" });
  const replay: TerminalStreamMessage[] = [];
  host.attach("t", (m) => replay.push(m), { since: 2 })();
  expect(replay).toEqual(messages);
  const recent: TerminalStreamMessage[] = [];
  host.attach("t", (m) => recent.push(m), { since: cursor - 2 })();
  expect(recent[0]).toEqual({ type: "data", data: "il", cursor });
  expect(host.readBuffer("t", { since: cursor - 2 })).toMatchObject({ text: "il", truncated: false });
  await host.detachAll();
});

it.each(["gone", "missing", "mismatch", "revoked", "close", "detach", "shutdown"])(
  "does not revive a terminal after %s during recovery",
  async (reason) => {
    const { host, connect, adopt, valid, messages, disconnect } = await recoveryFixture();
    const close = vi.spyOn(PtyHolderClient.prototype, "closeTerminal").mockReturnValue(true);
    const shutdown = vi.spyOn(PtyHolderClient.prototype, "shutdownHolder").mockResolvedValue();
    let reconnect!: (connected: boolean) => void;
    connect.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        reconnect = resolve;
      }),
    );
    disconnect();
    if (reason === "close") {
      close.mockReturnValueOnce(false);
      host.close("t");
    }
    if (reason === "detach") await host.detachAll();
    const closing = reason === "shutdown" ? host.closeAll({ killHolder: true }) : null;
    if (reason === "revoked") valid.mockReturnValue(false);
    if (reason === "missing") adopt.mockResolvedValue([]);
    if (reason === "mismatch") adopt.mockResolvedValue([{ ...surviving("secret"), activityToken: "other" }]);
    reconnect(reason !== "gone");
    await host.initHolder();
    await closing;
    if (["gone", "missing", "mismatch"].includes(reason)) {
      expect(messages).toEqual([{ type: "exit", exitCode: null, cursor: 2 }]);
      expect(host.info("t")?.running).toBe(false);
    } else {
      expect(messages).toEqual([]);
      expect(host.info("t")).toBeNull();
    }
    if (reason === "close") expect(close).toHaveBeenCalledTimes(2);
    else if (reason === "revoked" || reason === "shutdown") expect(close).toHaveBeenCalledOnce();
    else expect(close).not.toHaveBeenCalled();
    expect(shutdown).toHaveBeenCalledTimes(reason === "shutdown" ? 1 : 0);
    await host.detachAll();
  },
);
