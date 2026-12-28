import { type ChildProcessByStdio, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { ServiceStopped, type TrustedCall, type TrustedModule } from "../application/plugins/trusted-runtime.ts";
import { BunReply, bunProtocol } from "./bun-reply.ts";
import { bunWorker, trustedSdk } from "./bun-worker.ts";
import { readScriptArtifact } from "./portable-builder.ts";

const { frame } = bunProtocol;
const emptyBuffer = Buffer.alloc(0);
const decode = new TextDecoder("utf8", { fatal: true });
type Pending = {
  service: boolean;
  decoder?: BunReply;
  signal?: AbortSignal;
  credit: number;
  settle: (value: unknown, failed: boolean) => void;
};
type Subject = Pick<TrustedCall, "installation" | "generation" | "serviceExpiresAt">;
export interface BunConfig {
  binary: string;
  version: string;
  root: string;
}
const write = (file: string, source: string) => writeFileSync(file, source, { mode: 0o600, flag: "wx" });
export class BunProcess {
  readonly id = randomUUID();
  readonly #process: ChildProcessByStdio<Writable, Readable, null>;
  readonly #dir: string;
  readonly #pending = new Map<string, Pending>();
  readonly loaded = new Map<string, { generation: number; digest: string; ready: Promise<void> }>();
  readonly ready: Promise<void>;
  readonly exited: Promise<void>;
  #buffer: Buffer = emptyBuffer;
  #heartbeat: ReturnType<typeof setInterval> | undefined;
  #probing = false;
  #closed = false;
  #closing = false;
  get stopped() {
    return this.#closed || this.#closing;
  }
  constructor(config: BunConfig, onClose: () => void) {
    mkdirSync(config.root, { recursive: true, mode: 0o700 });
    this.#dir = mkdtempSync(join(config.root, "worker-"));
    const file = join(this.#dir, "worker.mjs");
    const settings = join(this.#dir, "bunfig.toml");
    try {
      write(file, bunWorker);
      write(settings, '[install]\nauto = "disable"\noffline = true\n');
      this.#process = spawn(config.binary, ["--no-install", "--no-env-file", `--config=${settings}`, file], {
        cwd: this.#dir,
        detached: true,
        windowsHide: true,
        env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: this.#dir, TMPDIR: this.#dir, BUN_INSTALL_AUTO: "disable" },
        stdio: ["pipe", "pipe", "ignore"],
      });
    } catch (err) {
      rmSync(this.#dir, { recursive: true, force: true });
      throw err;
    }
    const child = this.#process;
    this.#onStop = onClose;
    this.exited = new Promise((resolve) => child.once("close", () => resolve()));
    child.once("error", () => this.stop());
    child.stdin.on("error", () => this.stop());
    child.stdout.on("error", () => this.stop());
    child.stdout.on("data", (bytes: Buffer) => this.#read(bytes));
    child.once("exit", () => this.stop());
    child.once("close", () => {
      this.stop();

      try {
        rmSync(this.#dir, { recursive: true, force: true });
      } catch {
        /* Do not fail the Host on cleanup. */
      }
    });
    this.ready = this.#request("init", { protocol: 1, version: config.version }, 5000)
      .then((response) => {
        if (JSON.stringify(response) !== JSON.stringify(bunProtocol)) throw Error("incompatible_contract");
      })
      .catch((error) => {
        this.stop();
        throw error;
      });
    // The process may exit before the owner finishes async directory checks.
    void this.ready.catch(() => {});
  }
  readonly #onStop: () => void;
  #watch() {
    if (this.#heartbeat || this.stopped) return;
    this.#heartbeat = setInterval(() => {
      if (this.#probing || this.stopped || !this.#pending.size) return;
      this.#probing = true;
      void this.#request("ping", {}, 5000)
        .then(
          (ok) => {
            if (ok !== true) this.stop();
          },
          () => this.stop(),
        )
        .finally(() => {
          this.#probing = false;
        });
    }, 1000);
    this.#heartbeat.unref();
  }
  #read(bytes: Buffer) {
    if (this.#closed) return;
    // Most pipe reads contain complete replies. Only join a split frame.
    this.#buffer = this.#buffer.length ? Buffer.concat([this.#buffer, bytes]) : bytes;
    try {
      for (;;) {
        const end = this.#buffer.indexOf(10);
        if (end < 0) {
          if (this.#buffer.length > frame) this.stop();
          return;
        }
        if (end >= frame) throw Error();
        const line = this.#buffer.subarray(0, end);
        this.#buffer = end + 1 === this.#buffer.length ? emptyBuffer : this.#buffer.subarray(end + 1);
        const reply = JSON.parse(decode.decode(line));
        if (reply.runtime !== this.id || typeof reply.id !== "string") throw Error("invalid_frame");
        const pending = this.#pending.get(reply.id);
        if (!pending) continue;
        if (pending.signal?.aborted) {
          if (pending.service && reply.stopped === true && Object.keys(reply).length === 3) {
            pending.settle(new ServiceStopped(), true);
            continue;
          }
          if (Object.hasOwn(reply, "error") || Object.hasOwn(reply, "result")) {
            if (pending.service) this.stop();
            else pending.settle(undefined, true);
          }
          continue;
        }
        if (!pending.decoder) {
          if (Object.hasOwn(reply, "result") === Object.hasOwn(reply, "error")) throw Error("invalid_frame");
          pending.settle(reply.result, Object.hasOwn(reply, "error"));
          continue;
        }
        const result = pending.decoder.receive(reply);
        if (result.done) pending.settle(result.value, result.failed);
        else if (result.credit) {
          // Return encoded bytes only after consuming the fragment. Batch small credits.
          pending.credit += end + 1;
          if (pending.credit >= frame) {
            this.#write(JSON.stringify({ id: reply.id, runtime: this.id, method: "credit", params: pending.credit }));
            pending.credit = 0;
          }
        }
      }
    } catch {
      this.stop();
    }
  }
  /** Writable#write can report a closed pipe asynchronously. Funnel every
   * protocol frame through one callback so the owning process is stopped and
   * all pending calls settle instead of hanging on a lost pipe. */
  #write(line: string) {
    if (this.#closed) return false;
    try {
      return this.#process.stdin.write(`${line}\n`, (error) => {
        if (error) this.stop();
      });
    } catch {
      this.stop();
      return false;
    }
  }
  #request(
    method: string,
    params: unknown,
    ms: number,
    subject?: Subject,
    signal?: AbortSignal,
    decoder?: BunReply,
    beforeSend?: () => void,
  ) {
    const id = randomUUID();
    const packet = {
      id,
      runtime: this.id,
      installation: subject?.installation,
      generation: subject?.generation,
      method,
      params,
    };
    const line = JSON.stringify(packet);
    return new Promise<unknown>((resolve, reject) => {
      signal?.throwIfAborted();
      if (this.#closed || (this.#closing && method !== "dispose")) throw Error("interrupted");
      const cost = Buffer.byteLength(line) + 1;
      if (cost > frame || this.#process.stdin.writableLength + cost > frame * 6) throw Error("quota_exceeded");
      beforeSend?.();
      const timeout = setTimeout(() => this.stop(), ms);
      let grace: ReturnType<typeof setTimeout> | undefined;
      let cancelled = false;
      const cancel = () => {
        cancelled = true;
        clearTimeout(timeout);
        grace = setTimeout(() => this.stop(), 2000);
        this.#write(JSON.stringify({ id, method: "abort", runtime: this.id }));
      };
      const settle = (value: unknown, failed: boolean) => {
        if (!this.#pending.delete(id)) return;
        if (!this.#pending.size) {
          clearInterval(this.#heartbeat);
          this.#heartbeat = undefined;
        }
        signal?.removeEventListener("abort", cancel);
        clearTimeout(timeout);
        clearTimeout(grace);
        if (failed && value instanceof ServiceStopped) reject(value);
        else if (signal?.aborted) reject(signal.reason);
        else if (failed) reject(Error(this.#closed ? "outcome_unknown" : "interrupted"));
        else resolve(value);
      };
      this.#pending.set(id, {
        settle,
        service: method === "invoke" && !!subject?.serviceExpiresAt,
        credit: 0,
        ...(decoder ? { decoder } : {}),
        ...(signal ? { signal } : {}),
      });
      if (method === "load" || method === "invoke") this.#watch();
      signal?.addEventListener("abort", cancel, { once: true });
      // The signal can abort after the first check and before the listener is
      // attached. Settle without writing a request in that case. If the abort
      // event raced with this branch, `cancelled` prevents a late request from
      // being written after its caller has already gone away.
      if (signal?.aborted || cancelled) {
        settle(undefined, true);
        return;
      }
      if (cancelled || signal?.aborted) {
        settle(undefined, true);
        return;
      }
      this.#write(line);
    });
  }
  async load(call: TrustedModule, directory: string, dataDirectory: () => Promise<string>) {
    const { installation, generation, digest } = call;
    const current = this.loaded.get(installation);
    if (current) {
      if (current.generation !== generation || current.digest !== digest) throw Error("generation_conflict");
      return current.ready;
    }
    const ready = this.#load(call, directory, dataDirectory);
    this.loaded.set(installation, { generation, digest, ready });
    try {
      await ready;
    } catch (error) {
      this.stop();
      throw error;
    }
  }
  async #load(call: TrustedModule, directory: string, prepareData: () => Promise<string>) {
    await this.ready;
    call.check();
    const dataDirectory = await prepareData();
    call.check();
    const { host } = readScriptArtifact(call.program);
    if (!host) throw Error("incompatible_contract");
    const dir = mkdtempSync(join(this.#dir, "module-"));
    write(join(dir, "api.mjs"), trustedSdk);
    for (const [i, text] of host.modules.entries()) write(join(dir, `m${i}.mjs`), text);
    const tools = host.tools.map((tool) => tool.id).sort();
    call.check();
    const result = await this.#request(
      "load",
      { directory, dataDirectory, tools, digest: call.digest, path: join(dir, "m0.mjs"), split: host.split },
      30000,
      call,
      undefined,
      undefined,
      () => call.dispatch?.("loading"),
    );
    if (JSON.stringify(result) !== JSON.stringify(tools)) throw Error("incompatible_contract");
  }
  invoke(call: TrustedCall) {
    call.check();
    const entry = call.action.entries[0];
    if (entry?.kind !== "host") throw Error("incompatible_contract");
    return this.#request(
      "invoke",
      { action: call.action.id, input: call.input, digest: call.digest, stream: entry.stream, service: entry.service },
      call.serviceExpiresAt !== undefined ? Math.max(1, call.serviceExpiresAt - Date.now()) + 2500 : 30000,
      call,
      call.signal,
      new BunReply(entry.stream, call.progress),
      () => call.dispatch?.("invoking"),
    );
  }
  async dispose() {
    if (this.stopped) return;
    this.#closing = true;
    try {
      await this.#request("dispose", {}, 2000);
    } catch {
      /* shutdown remains bounded */
    } finally {
      this.stop();
    }
  }
  stop() {
    if (this.#closed) return;
    this.#closed = true;
    this.#buffer = emptyBuffer;
    clearInterval(this.#heartbeat);
    this.#onStop();
    for (const request of this.#pending.values()) request.settle(undefined, true);
    if (this.#process.pid) {
      try {
        process.kill(-this.#process.pid, "SIGKILL");
      } catch {
        this.#process.kill("SIGKILL");
      }
    }
    this.#process.stdin.destroy();
    this.#process.stdout.destroy();
  }
}
