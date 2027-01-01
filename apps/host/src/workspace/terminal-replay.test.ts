import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import { PassThrough } from "node:stream";
import {
  decodeTerminalServerPacket,
  TERMINAL_WS_PROTOCOL,
  TERMINAL_WS_TICKET_PREFIX,
  TerminalInfo,
} from "@ramulus/core";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";
import type { DeviceAccess } from "../connections/devices.ts";
import { TerminalWsGateway } from "./terminal-ws.ts";
import { Terminals } from "./terminals.ts";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node-pty", () => ({ spawn }));
vi.mock("../util/pty-spawn.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../util/pty-spawn.ts")>()),
  ensureSpawnHelper: vi.fn(),
  windowsPtyOptions: () => ({}),
}));

function nextPty() {
  const events = new EventEmitter();
  const subscribe = (event: string) => (listener: () => void) => {
    events.on(event, listener);
    return { dispose: () => events.off(event, listener) };
  };
  const write = vi.fn();
  spawn.mockReturnValueOnce({
    onData: subscribe("data"),
    onExit: subscribe("exit"),
    write,
    kill: () => events.emit("exit", { exitCode: 0 }),
  });
  return {
    write,
    output: (data: string) => events.emit("data", data),
    exit: () => events.emit("exit", { exitCode: 0 }),
  };
}

afterEach(() => {
  spawn.mockReset();
  vi.restoreAllMocks();
});

it("resumes a binary WebSocket replay at the raw PTY offset and preserves live device queries", async () => {
  const terminals = new Terminals();
  const pty = nextPty();
  const { id, workspaceId } = await terminals.create("workspace", "/work", { cols: 80, rows: 24 });
  const gateway = new TerminalWsGateway({ terminals, devices: {} as DeviceAccess });
  const issue = () => gateway.issueStreamTicket(id, { workspaceId, writable: true, deviceGrantId: null });
  function attach(since?: number, ticket = issue()) {
    expect(ticket.rawReplayCursors).toBe(true);
    const packets: ReturnType<typeof decodeTerminalServerPacket>[] = [];
    const socket = Object.assign(new EventEmitter(), {
      readyState: WebSocket.OPEN,
      bufferedAmount: 0,
      close: (): boolean => socket.emit("close"),
      send: (packet: Uint8Array, _opts: unknown, done: () => void) => {
        packets.push(decodeTerminalServerPacket(packet));
        done();
      },
    });
    vi.spyOn(WebSocketServer.prototype, "handleUpgrade").mockImplementationOnce((request, _socket, _head, accept) => {
      accept(socket as unknown as WebSocket, request);
    });
    const req = {
      url: since === undefined ? ticket.wsPath : `${ticket.wsPath}?since=${since}`,
      headers: { "sec-websocket-protocol": `${TERMINAL_WS_PROTOCOL}, ${TERMINAL_WS_TICKET_PREFIX}${ticket.ticket}` },
    } as IncomingMessage;
    expect(gateway.handleUpgrade(req, new PassThrough(), Buffer.alloc(0))).toBe(true);
    return { packets, close: socket.close };
  }

  try {
    const first = "123456\r\n".repeat(4096);
    const raw = `${first}KEEP\x1b[6nTAIL`;
    pty.output(raw);
    const uninterrupted = attach();
    expect(uninterrupted.packets).toEqual([
      { type: "data", cursor: first.length, data: first },
      { type: "data", cursor: raw.length, data: "KEEPTAIL" },
    ]);
    const frame = uninterrupted.packets[0];
    if (frame?.type !== "data") throw new Error("Missing first data frame");
    uninterrupted.close();
    const resumed = attach(frame.cursor);
    expect(resumed.packets).toEqual(uninterrupted.packets.slice(1));
    const live = `${first}\x1b[6n`;
    pty.output(live);
    expect(resumed.packets.slice(1)).toEqual([
      { type: "data", cursor: raw.length + first.length, data: first },
      { type: "data", cursor: raw.length + live.length, data: "\x1b[6n" },
    ]);
    resumed.close();
    const pending = issue();
    const next = nextPty();
    await terminals.restart(id);
    next.output("NEW OUTPUT");
    const replacement = attach(3, pending);
    expect(replacement.packets).toEqual([{ type: "data", cursor: 10, data: "NEW OUTPUT" }]);
    replacement.close();
    const current = attach(3);
    expect(current.packets).toEqual([{ type: "data", cursor: 10, data: " OUTPUT" }]);
    current.close();
  } finally {
    gateway.shutdown();
    await terminals.closeAll();
  }
});

it("changes process generation only on restart and starts the same terminal with empty history and working input", async () => {
  const onChange = vi.fn();
  const terminals = new Terminals({ now: () => 500, onChange });
  const first = nextPty();
  const initial = await terminals.create("workspace", "/work", { cols: 80, rows: 24 });
  const { id } = initial;
  try {
    expect(TerminalInfo.parse(initial).generation).toBe(0);
    const { generation: _generation, ...legacy } = initial;
    expect(TerminalInfo.parse(legacy).generation).toBeUndefined();
    first.output("\x1b]2;old\x07old output");
    terminals.reportActivity(id, { state: "needs-input" });
    first.exit();
    expect(terminals.rename(id, { customTitle: "build" })).toMatchObject({
      generation: 0,
      running: false,
      oscTitle: "old",
    });
    const second = nextPty();
    const restarted = TerminalInfo.parse(await terminals.restart(id));
    expect(restarted).toMatchObject({
      id,
      createdAt: initial.createdAt,
      customTitle: "build",
      generation: 1,
      cursor: 0,
      running: true,
      exitCode: null,
      oscTitle: null,
      activity: null,
    });
    expect(onChange).toHaveBeenLastCalledWith({ kind: "upserted", terminal: restarted });
    const reader = vi.fn();
    const detach = terminals.attach(id, reader);
    expect(reader).not.toHaveBeenCalled();
    second.output("new");
    expect(terminals.info(id)).toMatchObject({ generation: 1, cursor: 3 });
    expect(reader).toHaveBeenCalledWith({ type: "data", data: "new", cursor: 3 });
    terminals.write(id, "ls\r");
    expect(second.write).toHaveBeenCalledWith("ls\r");
    detach();
    nextPty();
    expect(await terminals.restart(id)).toMatchObject({ id, generation: 2, cursor: 0, running: true });
    second.output("late");
    expect(terminals.readReplay(id)?.data).toBe("");
  } finally {
    await terminals.closeAll();
  }
});
