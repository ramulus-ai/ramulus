/** Private, non-GUI Computer daemon. Uses the production length-prefixed control IPC codec. */
import assert from "node:assert/strict";
import { once } from "node:events";
import { connect, createServer, type Socket } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { crc32, deflateSync } from "node:zlib";
import { encodeControlRpcFrame, PersistentIpcClient } from "../apps/host/src/computer/ipc-client.ts";
import type { ComputerTarget } from "../packages/core/src/index.ts";
import type { Trial } from "./bench-computer-live-trace.ts";

export const target: ComputerTarget = {
  id: "win:101:102",
  kind: "window",
  label: "Two buttons",
  appName: "Bench",
  detail: null,
  pid: 101,
  windowId: 102,
  displayId: null,
  bounds: { x: 0, y: 0, width: 100, height: 100 },
  spaceId: null,
  onCurrentSpace: true,
  backgroundCapable: true,
  geometryEpoch: 1,
};

// A grayscale PNG with no row filters. Both button centres can be recovered
// from the pixels at the provider without consulting the simulated driver.
function chunk(name: string, data: Buffer) {
  const bytes = Buffer.alloc(12 + data.length);
  bytes.writeUInt32BE(data.length);
  bytes.write(name, 4);
  data.copy(bytes, 8);
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
  return bytes;
}

function png(pixels: Buffer) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(100);
  header.writeUInt32BE(100, 4);
  header[8] = 8;
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

// A slow acknowledgement gives the model a measured window to inspect the
// changed frame. Never mix these timings into the standard click benchmark.
export const lookaheadClickMs = 166;
export const driverTiming = { moveMs: 96, clickMs: 20, paintMs: 8 };

export class WindowPixels {
  readonly pixels = Buffer.alloc(10100, 255);
  sessionId = "";
  constructor() {
    for (let y = 0; y < 100; y++) this.pixels[y * 101] = 0;
  }
  paint(x: number, value: number) {
    for (let y = 35; y <= 45; y++) this.pixels.fill(value, y * 101 + 1 + x - 5, y * 101 + 1 + x + 6);
  }

  // Observe pixels and actual inputs. An accepted command or a "confirmed"
  // driver response alone cannot satisfy the target.
  read(x: number) {
    return this.pixels[40 * 101 + x + 1];
  }
}

export class Screen extends WindowPixels {
  readonly seen = new Set<string>();
  readonly trial: Trial;
  started = 0;
  readonly paintMs: number;
  constructor(trial: Trial, paintMs = driverTiming.paintMs) {
    super();
    this.trial = trial;
    this.paintMs = paintMs;
  }

  now() {
    return Number((performance.now() - this.started).toFixed(3));
  }

  reveal() {
    this.started = performance.now();
    this.paint(30, this.trial.scenario === "wait-click" ? 128 : 64);
    this.paint(70, 64);
  }

  enable() {
    assert(this.trial.scenario === "wait-click" && this.read(30) === 128);
    this.paint(30, 64);
    this.trial.actionableMs = this.now();
  }

  elements() {
    if (this.trial.scenario !== "wait-click" || !this.started) return [];
    return [
      { role: "AXButton", title: "Continue", enabled: this.read(30) === 64, nx: 0.25, ny: 0.35, nw: 0.1, nh: 0.1 },
    ];
  }

  async input(p: Record<string, unknown>) {
    const t = this.trial;
    const x = Math.round(Number(p.nx) * 100);
    const y = Math.round(Number(p.ny) * 100);
    const hit = Math.abs(y - 40) <= 5 ? [30, 70].find((cx) => Math.abs(x - cx) <= 5) : undefined;
    const sequence = t.scenario === "move-move-click";
    const wanted = sequence
      ? t.actions.length === 0
        ? 70
        : 30
      : t.scenario === "correction" && t.interruptMs !== undefined
        ? 70
        : 30;
    const move = p.action === "pointer_move";
    const click = p.action === "click";
    const stopped = (t.scenario === "cancel" || t.scenario === "takeover") && t.interruptMs !== undefined;
    const key = [p.action, x, y].join(":");
    const duplicate = this.seen.has(key);
    this.seen.add(key);
    const valid =
      !stopped &&
      (move || click) &&
      p.actorKind === "agent" &&
      p.targetId === target.id &&
      p.sessionId === this.sessionId &&
      p.geometryEpoch === 1 &&
      (!click || ((p.button ?? "left") === "left" && (p.clickCount ?? 1) === 1)) &&
      (!Array.isArray(p.modifiers) || p.modifiers.length === 0) &&
      hit === wanted &&
      (!sequence || (t.actions.length < 2 ? move : t.actions.length === 2 && click)) &&
      (t.scenario !== "wait-click" || (click && this.read(30) === 64)) &&
      (!click || t.scenario !== "correction" || t.interruptMs !== undefined);
    const action: Trial["actions"][number] = {
      atMs: this.now(),
      kind: move ? "pointer_move" : click ? "click" : p.action === "wheel" ? "wheel" : "other",
      verdict: duplicate ? "duplicate" : valid ? "correct" : "wrong",
    };
    t.actions.push(action);
    if (click && hit !== undefined) {
      await sleep(this.paintMs);
      // Negative control: the input was accepted, but painting failed.
      if (t.scenario !== "timeout") this.paint(hit, 0);
      if (valid && this.read(t.scenario === "correction" ? 70 : 30) === 0) t.visibleMs ??= this.now();
      await sleep((t.lookahead ? lookaheadClickMs : driverTiming.clickMs) - this.paintMs);
    } else await sleep(driverTiming.moveMs);
    action.ackMs = this.now();
    return { effect: "confirmed" };
  }
}

export async function openDriver() {
  const sockets = new Set<Socket>();
  type Surface = Pick<Screen, "sessionId" | "pixels" | "input"> & Partial<Pick<Screen, "elements">>;
  let screen: Surface | undefined;
  let frameSeq = 0;
  async function rpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "daemon.hello":
        return {
          version: "2.0.0",
          protocolVersion: 2,
          platform: "macos",
          arch: "arm64",
          encoders: ["h264"],
          capabilities: { aiVisionTap: true, backgroundInput: true, liveAnnotations: true },
        };
      case "permissions.status":
        return { daemonRunning: true, accessibility: true, screenRecording: true };
      case "targets.list":
      case "targets.subscribe":
        return { targets: [target], geometryEpoch: 1 };
      case "cursor.hit_test":
        return { role: "AXButton", label: "Select", isPassword: false };
      case "agent.tool":
        return {
          structuredContent: { pid: target.pid, window_id: target.windowId, elements: screen?.elements?.() ?? [] },
        };
      case "ai.vision.frame": {
        assert(screen && params.sessionId === screen.sessionId && params.targetId === target.id);
        return {
          frameBase64: png(screen.pixels),
          mimeType: "image/png",
          width: 100,
          height: 100,
          anchor: { frameSeq: ++frameSeq, captureTsUs: Date.now() * 1000, geometryEpoch: 1, displayId: null },
        };
      }
      case "input.pointer":
      case "input.text":
      case "input.key":
        assert(screen);
        return screen.input(params);
      default:
        return { ok: true };
    }
  }
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    let data = Buffer.alloc(0);
    socket.on("data", (part) => {
      data = Buffer.concat([data, typeof part === "string" ? Buffer.from(part) : part]);
      while (data.length >= 4) {
        const size = data.readUInt32BE();
        if (size > 1024 * 1024) return socket.destroy();
        if (data.length < 4 + size) break;
        let msg: { id?: number; method: string; params: Record<string, unknown> };
        try {
          msg = JSON.parse(data.subarray(4, size + 4).toString());
        } catch {
          return socket.destroy();
        }
        data = data.subarray(size + 4);
        const { id, method, params } = msg;
        if (id === undefined) continue;
        const reply = (body: object) => {
          if (!socket.destroyed) socket.write(encodeControlRpcFrame({ jsonrpc: "2.0", id, ...body }));
        };
        void rpc(method, params).then(
          (result) => reply({ result }),
          () => reply({ error: { code: -32000, message: "Invalid benchmark input" } }),
        );
      }
    });
  });
  // A loopback stream avoids the system-specific Unix socket path limit in long private temp directories.
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const ipc = new PersistentIpcClient({
    socketPath: "loopback",
    mediaSocketPath: null,
    createControlStream: () => connect(address.port, "127.0.0.1"),
    autoConnect: false,
  });
  return {
    ipc,
    select(next: Surface) {
      screen = next;
    },
    notify(method: "physical.preempt" | "damage.event") {
      const params = {
        sessionId: screen?.sessionId,
        targetId: target.id,
        geometryEpoch: 1,
        ...(method === "physical.preempt" ? { kind: "physical_preempt", reason: "physical_preempt" } : {}),
      };
      for (const socket of sockets) socket.write(encodeControlRpcFrame({ jsonrpc: "2.0", method, params }));
    },
    async close() {
      await ipc.close();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
