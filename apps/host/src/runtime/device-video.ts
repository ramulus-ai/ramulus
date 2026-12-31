import { spawn } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { homedir } from "node:os";
import { NATIVE_VIDEO_HEADER, NATIVE_VIDEO_LEASE_MS, NativeVideoPackets } from "@ramulus/core";
import { resolveExecutableComputerBinary } from "../extensions/computer.ts";
import { stripHostInternalChildEnv } from "../util/child-env.ts";
import { openDeviceInput } from "./device-input.ts";
import { nativeRun } from "./native-tools.ts";

type Env = NodeJS.ProcessEnv;
const KEY_INTERVAL_MS = 200;
const DISPLAY_LIMIT_MS = 1800;
// Leave room for an IDR before the client's 3.5 s packet deadline.
const REFRESH_LIMIT_MS = 3000;
const diagnostics = channel("ramulus.device.video");
type StopReason =
  | "no-readers"
  | "display-changed"
  | "display-check"
  | "display-timeout"
  | "keyframe-pipe"
  | "encoder-exit"
  | "producer-mismatch"
  | "startup"
  | "stream-error";
type Display = { width: number; height: number; rotation: number };
type Target = {
  id: string;
  avd: string;
  serial: string;
  transport: string[];
  adb: string;
  binary: string;
  env: Env;
};
type Viewer = {
  controller: ReadableStreamDefaultController<Uint8Array>;
  retire(): void;
  waiting: boolean;
  skipped: number;
};

function alternateAdb(env: Env) {
  return env.ADB_SERVER_SOCKET || env.ANDROID_ADB_SERVER_ADDRESS || env.ANDROID_ADB_SERVER_PORT;
}

export function videoBinary(env: Env) {
  // An alternative ADB server can resolve the same serial to a different machine.
  if (process.platform !== "darwin" || alternateAdb(env)) return null;
  return resolveExecutableComputerBinary(env);
}

export function emulatorDisplay(text: string): Display {
  const line = text.split(/\r?\n/).find((v) => v.trimStart().startsWith("Viewport INTERNAL: displayId=0,"));
  const match = line?.match(/orientation=([0-3]), logicalFrame=\[0, 0, (\d+), (\d+)\].*deviceSize=\[(\d+), (\d+)\]/);
  if (!match) throw new Error("unknown display");
  const [, rotation, logicalWidth, logicalHeight, width, height] = match.map(Number);
  if (rotation === undefined || !width || !height || logicalWidth !== width || logicalHeight !== height)
    throw new Error("unsupported display");
  // InputReader reports deviceSize in the rotated viewport. The emulator
  // framebuffer stays in the panel's natural orientation.
  return rotation % 2 ? { width: height, height: width, rotation } : { width, height, rotation };
}

async function display(
  { env, adb, transport }: Target,
  signal: AbortSignal,
  checkRenderer = false,
  timeout = DISPLAY_LIMIT_MS,
) {
  const viewport = "dumpsys input | grep 'Viewport INTERNAL: displayId=0,'";
  // The EGL backend is fixed at boot. Read it once with the initial viewport,
  // never on rotation polls or on behalf of a second viewer.
  const command = checkRenderer ? `getprop ro.hardware.egl && ${viewport}` : viewport;
  const result = await nativeRun(env, adb, [...transport, "shell", command], { signal, limit: 4096, timeout });
  const text = result.toString();
  if (checkRenderer) {
    // Guest ANGLE can run without host GL/EGL. Asking the emulator console
    // to start WebRTC readback in that mode can terminate the whole AVD.
    if (!/^emulation\r?\n/.test(text)) throw new Error("unsupported emulator graphics");
  }
  return emulatorDisplay(text);
}

async function consoleCommand({ env, adb, serial }: Target, args: string[], signal?: AbortSignal) {
  const data = await nativeRun(env, adb, ["-s", serial, "emu", ...args], { signal, limit: 1024, timeout: 2000 });
  return data.toString().split(/\r?\n/)[0]?.trim();
}

async function verify(target: Target, signal?: AbortSignal) {
  if ((await consoleCommand(target, ["avd", "name"], signal)) !== target.avd) throw new Error("unavailable");
}

// Each device has one encoder. A slow viewer must wait for another independent
// picture after losing a reference. It cannot hold up other viewers.
class VideoSource {
  readonly viewers = new Set<Viewer>();
  private lifetime = new AbortController();
  private rotationTimer?: ReturnType<typeof setInterval>;
  private dispatch?: ReturnType<typeof openDeviceInput>;
  private checking = false;
  private recovery: "checking" | "keyframe" | undefined;
  private requestKey: (() => void) | undefined;
  private size?: Display;
  private creation: Promise<string | undefined> | undefined;
  private ownsProducer = false;
  private requesting = false;
  private lastKey = -Infinity;
  private keyTimer: ReturnType<typeof setTimeout> | undefined;
  private displayedRotation: number | undefined;
  readonly target: Target;
  private readonly remove: (release: Promise<void>) => void;
  constructor(target: Target, remove: (release: Promise<void>) => void) {
    this.target = target;
    this.remove = remove;
  }

  input(args: string[], timeout: number) {
    // A cancellation must still be able to release a held pointer.
    if (
      this.recovery &&
      (args[0] === "tap" || args[0] === "swipe" || (args[0] === "motionevent" && args[1] !== "CANCEL"))
    )
      return Promise.reject(new Error("unavailable"));
    return this.dispatch?.(args, timeout);
  }

  private key() {
    if (
      this.lifetime.signal.aborted ||
      this.recovery === "checking" ||
      this.requesting ||
      !this.requestKey ||
      this.keyTimer !== undefined
    )
      return;
    // A static producer may send only heartbeats. Wake once when the
    // throttle expires, even if no further video packet arrives.
    const delay = this.lastKey + KEY_INTERVAL_MS - performance.now();
    if (delay > 0) {
      this.keyTimer = setTimeout(() => {
        this.keyTimer = undefined;
        const waiting = [...this.viewers].some((v) => v.waiting && (v.controller.desiredSize ?? 0) > 0);
        if (waiting || this.recovery === "keyframe" || this.displayedRotation !== this.size?.rotation) this.key();
      }, Math.ceil(delay));
    } else {
      this.requesting = true;
      this.requestKey();
    }
  }

  private send(packet: Uint8Array<ArrayBuffer>) {
    // Drain the encoder during a slow check. A delta after a skipped
    // reference cannot be forwarded, even if orientation stayed the same.
    if (this.recovery === "checking") return;
    const flags = packet[4] ?? 0;
    const key = !!(flags & 1);
    const idle = packet.length === NATIVE_VIDEO_HEADER;
    if (this.recovery === "keyframe") {
      if (!key || idle) return;
      this.recovery = undefined;
      if (diagnostics.hasSubscribers) diagnostics.publish({ event: "display-resumed" });
    }
    if (key) {
      clearTimeout(this.keyTimer);
      this.keyTimer = undefined;
      this.requesting = false;
      this.lastKey = performance.now();
    }
    if (!idle && this.size) {
      this.displayedRotation = this.size.rotation;
      packet[4] = flags | (this.size.rotation << 1);
    }
    let shared = true;
    for (const viewer of this.viewers) {
      if ((viewer.controller.desiredSize ?? 0) <= 0) {
        if (!idle) viewer.waiting = true;
        if (++viewer.skipped > 120) viewer.retire();
        continue;
      }
      if (viewer.waiting && !key) {
        this.key();
        continue;
      }
      viewer.waiting = false;
      viewer.skipped = 0;
      // The browser transfers each packet's ArrayBuffer into WebCodecs. A
      // single packet object cannot be shared between readers because the
      // first transfer would detach every other viewer's buffer. Keep the
      // one-viewer path zero-copy and give each additional reader ownership
      // of its own byte range.
      viewer.controller.enqueue(shared ? packet : packet.slice());
      shared = false;
    }
  }

  subscribe(signal: AbortSignal) {
    let cancel: () => void;
    let viewer: Viewer;
    return new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          let canceled = false;
          const retire = () => {
            if (!this.viewers.delete(viewer)) return;
            clearTimeout(expiry);
            signal.removeEventListener("abort", retire);
            if (!canceled) controller.close();
            if (!this.viewers.size) this.stop("no-readers");
          };
          viewer = { controller, retire, waiting: true, skipped: 0 };
          cancel = () => {
            // The stream is already closed when the consumer calls cancel.
            canceled = true;
            retire();
          };
          const expiry = setTimeout(retire, NATIVE_VIDEO_LEASE_MS);
          signal.addEventListener("abort", retire, { once: true });
          this.viewers.add(viewer);
          if (this.viewers.size === 1)
            void this.start().catch(() => this.stop(this.rotationTimer ? "stream-error" : "startup"));
        },
        // Also handle a previously full queue becoming writable on a
        // static screen. The encoder supplies its own initial keyframe.
        pull: () => {
          if (viewer.waiting && this.lastKey !== -Infinity) this.key();
        },
        cancel: () => cancel(),
      },
      { highWaterMark: 3 },
    );
  }

  private stop(reason: StopReason, exitCode?: number | null) {
    if (this.lifetime.signal.aborted) return;
    // Publish lifecycle metadata only. Device identities, frames, ADB
    // output and input payloads must stay out of diagnostics.
    if (diagnostics.hasSubscribers) diagnostics.publish({ event: "stopped", reason, exitCode });
    this.lifetime.abort();
    clearInterval(this.rotationTimer);
    clearTimeout(this.keyTimer);
    for (const viewer of this.viewers) viewer.retire();
    this.remove(this.release().catch(() => {}));
  }

  private async release() {
    if (!this.creation) return;
    const handle = await this.creation;
    if (!this.ownsProducer || handle !== this.handle) return;
    // The transport and console must still identify the producer we started.
    await display(this.target, AbortSignal.timeout(2000));
    await verify(this.target);
    await consoleCommand(this.target, ["screenrecord", "webrtc", "stop"]);
  }

  async refresh() {
    const { signal } = this.lifetime;
    if (this.checking || !this.size || signal.aborted) return;
    this.checking = true;
    // Keep just this in-flight transport-pinned query alive a little
    // longer. Do not expose pixels or accept coordinates past the usual
    // deadline until the geometry is confirmed and a fresh IDR arrives.
    const pause = setTimeout(() => {
      if (signal.aborted) return;
      this.recovery = "checking";
      if (diagnostics.hasSubscribers) diagnostics.publish({ event: "display-late" });
    }, DISPLAY_LIMIT_MS);
    try {
      const size = await display(this.target, signal, false, REFRESH_LIMIT_MS);
      if (signal.aborted) return;
      if (size.width !== this.size.width || size.height !== this.size.height) return this.stop("display-changed");
      if (this.recovery === "checking") {
        this.recovery = "keyframe";
        this.requesting = false;
      }
      if (this.recovery || size.rotation !== this.size.rotation) {
        this.size = size;
        this.key();
      }
    } catch (error) {
      this.stop(
        this.recovery === "checking" && error instanceof Error && error.message === "interrupted"
          ? "display-timeout"
          : "display-check",
      );
    } finally {
      clearTimeout(pause);
      this.checking = false;
    }
  }

  private get handle() {
    return `videmulator${this.target.serial.slice("emulator-".length)}`;
  }

  private async start() {
    const { binary, serial, env } = this.target;
    const port = serial.slice("emulator-".length);
    const { signal } = this.lifetime;
    this.size = await display(this.target, signal, true);
    const { width, height } = this.size;
    const run = async () => {
      signal.throwIfAborted();
      const child = spawn(binary, ["--android-emulator-video", port, String(width), String(height)], {
        cwd: homedir(),
        env: stripHostInternalChildEnv(env),
        stdio: ["pipe", "pipe", "ignore"],
      });
      const exit = new Promise<number | null>((resolve) => {
        child.once("close", resolve);
        child.once("error", () => resolve(null));
      });
      child.stdin.on("error", () => this.stop("keyframe-pipe"));
      this.requestKey = () => child.stdin.write("K");
      const kill = () => {
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      };
      signal.addEventListener("abort", kill, { once: true });
      try {
        const packets = new NativeVideoPackets();
        for await (const chunk of child.stdout) {
          signal.throwIfAborted();
          for (const packet of packets.push(chunk, "take")) {
            if (!this.rotationTimer) {
              this.rotationTimer = setInterval(() => void this.refresh(), 1500);
              this.dispatch = openDeviceInput(
                this.target.adb,
                this.target.transport,
                stripHostInternalChildEnv(this.target.env),
                signal,
              );
            }
            this.send(packet);
          }
        }
        return await exit;
      } finally {
        signal.removeEventListener("abort", kill);
        if (child.exitCode === null) kill();
        this.requestKey = undefined;
      }
    };
    const status = await run();
    if (status !== 3 && status !== 4) return this.stop("encoder-exit", status);
    // A missing mapping (3) is ours to create and release. A silent mapping
    // (4) may survive an emulator restart or belong to an idle external viewer.
    // Re-arm it once but do not stop a producer of uncertain ownership.
    this.ownsProducer = status === 3;
    await display(this.target, signal);
    await verify(this.target, signal);
    signal.throwIfAborted();
    this.creation = consoleCommand(this.target, ["screenrecord", "webrtc", "start", "60"]);
    const handle = await this.creation;
    if (handle !== this.handle) return this.stop("producer-mismatch");
    this.requesting = false;
    this.stop("encoder-exit", await run());
  }
}

export class DeviceVideos {
  private sources = new Map<string, VideoSource>();

  private retiring = new Map<string, Promise<void>>();

  async open(target: Target, signal: AbortSignal) {
    await verify(target, signal);
    while (this.retiring.has(target.serial)) await this.retiring.get(target.serial);
    signal.throwIfAborted();
    if ([...this.sources.values()].some((s) => s.target.serial === target.serial && s.target.id !== target.id))
      throw new Error("changed transport");
    let source = this.sources.get(target.id);
    if (source && source.target.avd !== target.avd) throw new Error("changed emulator");
    if ([...this.sources.values()].reduce((n, s) => n + s.viewers.size, 0) >= 8) throw new Error("busy");
    if (!source) {
      if (this.sources.size >= 4) throw new Error("busy");
      source = new VideoSource(target, (release) => {
        this.sources.delete(target.id);
        this.retiring.set(target.serial, release);
        void release.finally(() => this.retiring.delete(target.serial));
      });
      this.sources.set(target.id, source);
    }
    return source.subscribe(signal);
  }

  input(env: Env, id: string, adb: string, args: string[], timeout: number) {
    const source = this.sources.get(id);
    if (alternateAdb(env)) return undefined;
    return source?.target.adb === adb ? source.input(args, timeout) : undefined;
  }

  rotate(id: string) {
    void this.sources.get(id)?.refresh();
  }
}
