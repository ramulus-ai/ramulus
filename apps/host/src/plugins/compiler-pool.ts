import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pluginSourceLimits } from "@ramulus/core";
import type { PluginBuilder } from "../application/plugins/build.ts";
import { compilerProgram } from "./compile-worker.ts";
import { darwinPluginProcess, packageMetadata, verifyLauncher } from "./darwin-sandbox.ts";
import { systemDeclarations } from "./system-declarations.ts";

type Scope = NonNullable<Parameters<PluginBuilder>[2]>;
type Worker = {
  child: ChildProcessWithoutNullStreams;
  closed: Promise<void>;
  workspace: string;
  draft: string;
  idle?: ReturnType<typeof setTimeout>;
  count: number;
  job?: { finish: (value: string | null, reason?: unknown) => void };
};

/** The process holds the pinned TypeScript library, never an author module or
 * callable guest. Every input creates a fresh virtual project, parser and checker.
 * Workers are private to one Host, principal, workspace and draft. */
export class CompilerPool {
  static #active = 0;
  readonly #workers = new Map<string, Worker>();
  #closed = false;
  readonly #maxRssMiB: number;
  constructor(maxRssMiB = 512) {
    if (!Number.isInteger(maxRssMiB) || maxRssMiB < 1 || maxRssMiB > 512) throw Error("quota_exceeded");
    this.#maxRssMiB = maxRssMiB;
  }

  get size() {
    return this.#workers.size;
  }
  #retire(key: string, worker: Worker, reason: unknown = Error("interrupted")) {
    if (this.#workers.get(key) !== worker) return;
    this.#workers.delete(key);
    clearTimeout(worker.idle);
    worker.child.kill("SIGKILL");
    worker.job?.finish(null, reason);
  }
  close() {
    this.#closed = true;
    this.clear();
  }
  clear(workspace?: string, draft?: string) {
    for (const [key, worker] of this.#workers)
      if ((!workspace || worker.workspace === workspace) && (!draft || draft === worker.draft))
        this.#retire(key, worker);
  }
  #start(key: string, scope: Scope) {
    const typescript = createRequire(import.meta.url).resolve("typescript");
    const args = [
      "--max-old-space-size=384",
      "--permission",
      `--allow-fs-read=${dirname(typescript)}`,
      "--input-type=commonjs",
      "-e",
      compilerProgram,
      typescript,
      String(this.#maxRssMiB),
    ];
    const dir = dirname(typescript);
    const launch =
      process.platform === "darwin"
        ? darwinPluginProcess(args, [
            typescript,
            packageMetadata(typescript),
            ...readdirSync(dir)
              .filter((name) => /^lib\.[a-z0-9.]+\.d\.ts$/.test(name))
              .map((name) => join(dir, name)),
          ])
        : {
            executable: process.execPath,
            args,
            cwd: dir,
            env: process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {},
          };
    const child = spawn(launch.executable, launch.args, {
      cwd: launch.cwd,
      windowsHide: true,
      env: launch.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const closed = new Promise<void>((done) => child.once("close", () => done()));
    const worker: Worker = { workspace: scope.workspace, draft: scope.draft, child, closed, count: 0 };
    this.#workers.set(key, worker);
    const stop = () => this.#retire(key, worker);
    child.once("error", stop);
    child.once("exit", (code) => {
      if (code === 10) this.#retire(key, worker, Error("quota_exceeded"));
      else if (code === 9) this.#retire(key, worker, Error("digest_mismatch"));
      else stop();
    });
    child.stdin.once("error", stop);
    child.stdout.once("error", stop);
    child.stderr.once("error", stop);
    child.stderr.resume();
    let declarationsSent = false;
    let chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (data: Buffer) => {
      const job = worker.job;
      size += data.length;
      if (!job) return stop();
      if (size > 4 * pluginSourceLimits.bytes) return this.#retire(key, worker, Error("quota_exceeded"));
      const end = data.indexOf(10);
      if (end !== -1 && end !== data.length - 1) return stop();
      chunks.push(data);
      if (end === -1) return;
      const result = Buffer.concat(chunks, size).toString("utf8").slice(0, -1);
      size = 0;
      chunks = [];
      // Only the child can distinguish a real host entry from a comment or
      // an unused import. Serve its pinned types once per compiler lifetime.
      if (result === "host-types") {
        if (declarationsSent) return stop();
        declarationsSent = true;
        void systemDeclarations().then(
          (bytes) => {
            if (this.#workers.get(key) === worker && worker.job === job) child.stdin.write(`${bytes}\n`);
          },
          (error) => this.#retire(key, worker, error),
        );
        return;
      }
      job.finish(result);
    });
    return worker;
  }
  async run(scope: Scope, request: string, signal: AbortSignal) {
    signal.throwIfAborted();
    const key = JSON.stringify([scope.workspace, scope.owner, scope.draft]);
    // Cold compilers must verify the independent launcher even after a bundle update.
    if (process.platform === "darwin" && process.versions.electron && !this.#workers.has(key))
      await verifyLauncher(signal);
    if (this.#closed) throw Error("interrupted");
    if (CompilerPool.#active >= 2) throw Error("quota_exceeded");
    if (!this.#workers.has(key) && this.#workers.size >= 2) {
      for (const [id, candidate] of this.#workers)
        if (!candidate.job) {
          this.#retire(id, candidate);
          break;
        }
      if (this.#workers.size >= 2) throw Error("quota_exceeded");
    }
    const worker = this.#workers.get(key) ?? this.#start(key, scope);
    if (worker.job) throw Error("quota_exceeded");
    clearTimeout(worker.idle);
    return new Promise<string>((resolve, reject) => {
      const abort = () => this.#retire(key, worker, signal.reason);
      const timeout = setTimeout(() => this.#retire(key, worker, Error("runner_timeout")), 30000);
      CompilerPool.#active++;
      worker.job = {
        finish: (value, reason) => {
          delete worker.job;
          clearTimeout(timeout);
          signal.removeEventListener("abort", abort);
          if (value === null) {
            reject(reason);
            return;
          }
          if (++worker.count >= 128) this.#retire(key, worker);
          else {
            worker.idle = setTimeout(() => this.#retire(key, worker), 20000);
            worker.idle.unref();
          }
          resolve(value);
        },
      };
      signal.addEventListener("abort", abort, { once: true });
      worker.child.stdin.write(`${request}\n`);
    }).finally(async () => {
      // Retired workers keep their budget until the OS has reaped the
      // process. A successful warm worker can accept the next revision.
      if (this.#workers.get(key) !== worker) await worker.closed;
      CompilerPool.#active--;
    });
  }
}
