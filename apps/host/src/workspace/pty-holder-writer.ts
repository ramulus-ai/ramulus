import type { Socket } from "node:net";
import { PTY_HOLDER_MAX_FRAME_BYTES, type PtyHolderServerMessage } from "@ramulus/host-service/pty-holder";

// Leave room for exit, metadata and RPC frames without reordering them. A
// dead reader must detach before the Host's 15s RPC deadline. Held PTYs and
// their independent cursor windows survive an IPC disconnect.
const CONTROL_RESERVE_BYTES = 64 * 1024;
const DRAIN_TIMEOUT_MS = 10_000;

/** One FIFO per socket, never one per terminal or a global producer pause. */
export class PtyHolderWriter {
  readonly socket: Socket;
  private readonly pending = new Set<Buffer>();
  private pendingBytes = 0;
  private timeout: NodeJS.Timeout | undefined;
  private resume: (() => void) | undefined;
  private waiting: Promise<void> | undefined;

  constructor(socket: Socket) {
    this.socket = socket;
    socket.once("close", this.clear);
  }

  // An RPC already decoded from a large input chunk must also wait. In
  // particular, don't start shutdown while its acknowledgement would queue.
  get ready() {
    return this.waiting;
  }

  write(message: PtyHolderServerMessage) {
    const socket = this.socket;
    if (socket.destroyed || !socket.writable) return;
    const wire = Buffer.from(`${JSON.stringify(message)}\n`);
    const reserve = message.type === "event" && message.event === "data" ? CONTROL_RESERVE_BYTES : 0;
    if (socket.writableLength + this.pendingBytes + wire.length + reserve > PTY_HOLDER_MAX_FRAME_BYTES) {
      // Never discard a frame and then claim a later cursor on this connection.
      socket.destroy();
      return;
    }
    if (this.waiting) {
      this.pending.add(wire);
      this.pendingBytes += wire.length;
    } else {
      this.send(wire);
    }
  }

  private send(wire: Buffer): boolean {
    try {
      if (this.socket.write(wire)) return true;
      // false means this frame was accepted and only subsequent writes wait.
      if (!this.waiting) {
        this.socket.pause();
        this.waiting = new Promise<void>((resolve) => {
          this.resume = resolve;
        });
        // A partial drain can immediately hit backpressure again. The Host's
        // RPC deadline keeps running until the socket can accept input.
        this.timeout = setTimeout(() => this.socket.destroy(), DRAIN_TIMEOUT_MS).unref();
      }
      this.socket.once("drain", this.drain);
    } catch {
      this.socket.destroy();
    }
    return false;
  }

  private drain = () => {
    if (this.socket.destroyed || !this.socket.writable) return;
    for (const wire of this.pending) {
      this.pending.delete(wire);
      this.pendingBytes -= wire.length;
      if (!this.send(wire)) return;
    }
    this.clear();
    this.socket.resume();
  };

  private clear = () => {
    clearTimeout(this.timeout);
    this.socket.off("drain", this.drain);
    this.pending.clear();
    this.pendingBytes = 0;
    this.resume?.();
    this.resume = undefined;
    this.waiting = undefined;
  };
}
