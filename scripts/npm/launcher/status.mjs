import { execFile } from "node:child_process";
import { on } from "node:events";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";
import timers from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify, transferableAbortController } from "node:util";
import { parentPort, Worker, workerData } from "node:worker_threads";
import { t } from "./assets.mjs";

const readers = new WeakMap();
const readerEntry = new URL("../cli/host-service.mjs", import.meta.url);

export function running(state) {
  return state?.connection === "connected" && state.state === "running";
}

const wrongHost = () =>
  new Error(
    t("Cannot verify this Host or port. Try another --port.", "无法验证当前 Host 或端口。请用 --port 指定其他端口。"),
  );

// Reuse the CLI's service control, including its local nonce/instance check.
// Only the reader is reusable. Every inspection observes the current service.
async function readStatus(env, signal) {
  signal.throwIfAborted();
  let read = readers.get(env);
  if (!read) {
    if (existsSync(readerEntry)) {
      const { createCliStatusReader } = await import("../cli/host-service.mjs");
      signal.throwIfAborted();
      read = readers.get(env) ?? createCliStatusReader(env);
    } else {
      // A launcher staged over a pre-reader CLI can only query that CLI.
      // Never retry a broken reader or an authentication failure this way.
      const cli = fileURLToPath(new URL("../cli/main.mjs", import.meta.url));
      read = async (signal) => {
        const pending = promisify(execFile)(process.execPath, [cli, "host", "status", "--json"], {
          env,
          timeout: 15_000,
          killSignal: "SIGKILL",
          windowsHide: true,
        });
        // Node 24's execFile treats signal abort as SIGTERM regardless of killSignal.
        const cancel = () => pending.child.kill("SIGKILL");
        signal.addEventListener("abort", cancel, { once: true });
        try {
          return JSON.parse((await pending).stdout);
        } finally {
          signal.removeEventListener("abort", cancel);
        }
      };
    }
    readers.set(env, read);
  }
  return read(signal);
}

export async function inspect(env, startupSignal) {
  let state;
  let timer;
  try {
    // Foreground probes share their caller's absolute deadline. Preserve the
    // old 15s bound on a standalone status check, including module loading.
    if (startupSignal) state = await readStatus(env, startupSignal);
    else {
      const abort = new AbortController();
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          abort.abort();
          reject(abort.signal.reason);
        }, 15_000);
      });
      state = await Promise.race([readStatus(env, abort.signal), deadline]);
    }
  } catch {
    throw new Error(t("Cannot inspect local Host. Run host doctor.", "无法检查本机 Host。请运行 host doctor。"));
  } finally {
    clearTimeout(timer);
  }
  if (!state?.baseUrl || !["connected", "unreachable"].includes(state.connection))
    throw new Error(t("Unknown Host state.", "Host 状态未知。"));
  if (running(state) && (!state.instance?.id || !state.instance.hostId)) throw wrongHost();
  if (env.RAMULUS_HOST_URL) {
    const expected = new URL(env.RAMULUS_HOST_URL);
    if (expected.hostname === "localhost") expected.hostname = "127.0.0.1";
    if (expected.origin !== state.baseUrl) throw wrongHost();
  }
  return state;
}

const earlyExit = () => new Error(t("Host exited before startup.", "Host 在启动完成前退出。"));

// Older bundled readers ignore cancellation, and service control can coalesce
// concurrent reads. Give each foreground startup its own in-process reader
// so terminating it also releases pending sockets without affecting other callers.
if (import.meta.main && parentPort) {
  for await (const _ of on(parentPort, "message")) {
    parentPort.postMessage(await inspect(workerData.env, workerData.signal));
  }
}

function foregroundReader(env, signal) {
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { env: { ...env }, signal },
    transferList: [signal],
  });
  const replies = on(worker, "message", { close: ["exit"] });
  return {
    async read() {
      worker.postMessage(null);
      const reply = await replies.next();
      if (reply.done) throw earlyExit();
      return reply.value[0];
    },
    close: () => worker.terminate(),
  };
}

// The foreground child binds before it can answer the nonce challenge. Its
// listening line follows initialization, after the temporary 503 responses.
// Only a fresh authenticated observation after that bind can establish readiness.
async function waitForListener(stdout, origin, signal) {
  const lines = createInterface({ input: stdout, crlfDelay: Infinity, signal });
  try {
    for await (const line of lines) {
      const match = /^Ramulus(?: Nightly)? Host .+ listening on (\S+)$/.exec(line);
      if (!match) continue;
      if (match[1] !== origin) throw wrongHost();
      return;
    }
    throw earlyExit();
  } finally {
    lines.close();
    // Keep draining the child's otherwise private output for its lifetime.
    stdout.resume();
  }
}

// One deadline covers the child's bind, backoff and any pending probe.
export async function waitForForeground({ env, home, pid, stdout, stopped }, probe = inspect, timeoutMs = 20_000) {
  const abort = transferableAbortController();
  const { signal } = abort;
  let reader;
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(t("Host startup timed out.", "Host 启动超时。"))), timeoutMs);
  });
  const exited = stopped.then(() => {
    throw earlyExit();
  });
  async function observe() {
    const origin = new URL(env.RAMULUS_HOST_URL).origin;
    if (stdout) await waitForListener(stdout, origin, signal);
    signal.throwIfAborted();
    if (probe === inspect && existsSync(readerEntry)) reader = foregroundReader(env, signal);
    for (let delay = stdout ? 0 : 100; ; delay = delay ? Math.min(1000, delay * 2) : 100) {
      if (delay) await timers.setTimeout(delay, undefined, { signal });
      signal.throwIfAborted();
      const state = reader ? await reader.read() : await probe(env, signal);
      signal.throwIfAborted();
      const { instance, diagnostics } = state;
      const occupant = diagnostics?.occupant?.pid;
      if (
        !Number.isSafeInteger(pid) ||
        pid <= 0 ||
        state.home !== home ||
        state.baseUrl !== origin ||
        state.startup === "suppressed" ||
        state.state === "cleanup_failed" ||
        state.operation?.settled === false ||
        instance?.managed ||
        (instance?.pid != null && instance.pid !== pid) ||
        (occupant != null && occupant !== pid)
      )
        throw wrongHost();
      if (state.state === "unconfirmed") {
        // Port diagnostics can misidentify our own still-starting Node process.
        if (state.connection === "unreachable" && (diagnostics?.issue === "unresponsive" || occupant === pid)) continue;
        throw wrongHost();
      }
      if (!running(state)) continue;
      if (!instance?.id || !instance.hostId || (instance.pid == null && !stdout)) throw wrongHost();
      // Readiness is published after teardown. Keep the child's exit and
      // the original startup deadline in the race until then.
      if (reader) {
        const closing = reader;
        reader = undefined;
        await closing.close();
      }
      return state;
    }
  }
  try {
    return await Promise.race([exited, deadline, observe()]);
  } finally {
    clearTimeout(timer);
    abort.abort();
    if (reader) await reader.close();
  }
}
