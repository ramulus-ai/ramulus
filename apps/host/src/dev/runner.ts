// Smart two-tier development runner for @ramulus/host:
// - Watches apps/host/src and all transitive workspace:* dependency src/ trees with debounce.
// - L1 changes (HTTP routes, commands, workspace reads, scopes): in-process hot-swap (<50ms,
//   preserves open PTY terminals, active Agent sessions, SSE streams, and SQLite).
// - L2 changes (kernel, storage, runtime, adapters, workspace packages): graceful restart with
//   warm executor cache (~300ms) and optional defer-while-Agent-busy protection.
import { type ChildProcess, spawn } from "node:child_process";
import { type FSWatcher, watch } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildReloadGraph, canonicalPath, classifyReload, discoverWatchedDirs, isWatchedSourceFile } from "./graph.ts";
import type { DevChildMessage, DevParentMessage } from "./protocol.ts";

interface ReadyInfo {
  pid: number;
  url: string | null;
  instanceId: string;
  hydratedExecutors: boolean;
  startupMs: number;
}

export type DevRunnerEvent =
  | { type: "ready"; info: ReadyInfo; restart: boolean; durationMs: number; files: string[] }
  | { type: "hotSwapped"; ok: boolean; generation: number; durationMs: number; files: string[]; error?: string }
  | { type: "deferred"; activeTurns: number; files: string[] }
  | { type: "crashed"; code: number | null; signal: NodeJS.Signals | null; stderr: string };

export interface HostDevRunnerOptions {
  /** Path to `apps/host` package root. Defaults to the package owning this module. */
  hostDir?: string;
  /** Explicit private source Host, also exercised by the isolated acceptance harness. */
  pluginScripts?: boolean;
  /** Arguments forwarded to `apps/host/src/main.ts` (e.g. `--port`, `--listen`). */
  args?: string[];
  env?: NodeJS.ProcessEnv;
  debounceMs?: number;
  shutdownTimeoutMs?: number;
  deferBusy?: boolean;
  ttyKeys?: boolean;
  quietChildStdio?: boolean;
  log?: (line: string) => void;
  onEvent?: (event: DevRunnerEvent) => void;
}

export interface HostDevRunner {
  start(): Promise<ReadyInfo | null>;
  triggerHotSwap(): Promise<boolean>;
  triggerRestart(reason?: string): Promise<ReadyInfo | null>;
  /** Injects a file change batch directly (primarily for deterministic tests). */
  notifyChanges(files: readonly string[]): Promise<void>;
  setDeferBusy(enabled: boolean): void;
  isDeferBusy(): boolean;
  current(): ReadyInfo | null;
  stop(): Promise<void>;
}

const DEFAULT_HOST_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

interface PendingReply {
  resolve: (msg: DevChildMessage) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export function createHostDevRunner(options: HostDevRunnerOptions = {}): HostDevRunner {
  const hostDir = canonicalPath(options.hostDir ?? DEFAULT_HOST_DIR);
  const repoRoot = canonicalPath(resolve(hostDir, "../.."));
  const srcDir = canonicalPath(join(hostDir, "src"));
  const mainEntry = canonicalPath(join(srcDir, options.pluginScripts ? "private-plugins.ts" : "main.ts"));
  const debounceMs = options.debounceMs ?? 120;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 8_000;
  const args = [...(options.pluginScripts ? ["start"] : []), ...(options.args ?? [])];
  const baseEnv = options.env ?? process.env;
  const log = options.log ?? ((line: string) => console.log(line));
  const emit = options.onEvent ?? (() => {});
  const quietChild = options.quietChildStdio === true;

  let deferBusy = options.deferBusy ?? baseEnv.RAMULUS_DEV_DEFER_BUSY === "1";
  let child: ChildProcess | null = null;
  const stoppingChildren = new WeakSet<ChildProcess>();
  let currentReady: ReadyInfo | null = null;
  let watchers: FSWatcher[] = [];
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let deferPollTimer: ReturnType<typeof setInterval> | null = null;
  const pendingChanges = new Set<string>();
  let deferredFiles: string[] | null = null;
  let busyReload = false;
  let stopped = false;
  let nextRequestId = 1;
  const replies = new Map<number, PendingReply>();
  let restoreTty: (() => void) | null = null;

  const formatFiles = (files: readonly string[]) => {
    const shown = files.slice(0, 4).map((f) => {
      const rel = relative(repoRoot, f);
      return rel.startsWith("..") ? f : rel;
    });
    return files.length > 4 ? `${shown.join(", ")} (+${files.length - 4})` : shown.join(", ");
  };

  function clearDeferPoll() {
    if (deferPollTimer) {
      clearInterval(deferPollTimer);
      deferPollTimer = null;
    }
    deferredFiles = null;
  }

  function rejectPendingReplies(reason: string) {
    for (const [id, entry] of replies) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
      replies.delete(id);
    }
  }

  function sendRequest<T extends DevChildMessage["type"]>(
    type: "dev.hotSwap" | "dev.queryStatus",
    expected: T,
    timeoutMs = 5_000,
  ): Promise<Extract<DevChildMessage, { type: T }>> {
    const proc = child;
    if (!proc?.connected || proc.exitCode !== null) {
      return Promise.reject(new Error("Host child is not connected"));
    }
    const requestId = nextRequestId++;
    return new Promise((resolveReply, rejectReply) => {
      const timer = setTimeout(() => {
        replies.delete(requestId);
        rejectReply(new Error(`Timed out waiting for ${expected}`));
      }, timeoutMs);
      replies.set(requestId, {
        resolve: (msg) => {
          if (msg.type === expected) resolveReply(msg as Extract<DevChildMessage, { type: T }>);
          else rejectReply(new Error(`Unexpected IPC message ${msg.type}`));
        },
        reject: rejectReply,
        timer,
      });
      const payload: DevParentMessage = { type, requestId };
      proc.send(payload, (err) => {
        if (!err) return;
        clearTimeout(timer);
        replies.delete(requestId);
        rejectReply(err);
      });
    });
  }

  async function queryStatus(): Promise<{ activeTurns: number; openTerminals: number } | null> {
    try {
      const status = await sendRequest("dev.queryStatus", "dev.status", 1_500);
      return { activeTurns: status.activeTurns, openTerminals: status.openTerminals };
    } catch {
      return null;
    }
  }

  async function stopChild(): Promise<void> {
    const proc = child;
    child = null;
    currentReady = null;
    rejectPendingReplies("Host is restarting");
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    stoppingChildren.add(proc);
    await new Promise<void>((resolveExit) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolveExit();
      };
      const killTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          log(`[dev:host] shutdown exceeded ${shutdownTimeoutMs}ms, sending SIGKILL`);
          proc.kill("SIGKILL");
        }
      }, shutdownTimeoutMs);
      proc.once("exit", done);
      if (proc.connected) {
        const msg: DevParentMessage = { type: "dev.shutdown" };
        proc.send(msg, (err) => {
          if (err && proc.exitCode === null) proc.kill("SIGTERM");
        });
      } else {
        proc.kill("SIGTERM");
      }
    });
  }

  function spawnChild(isRestart: boolean, triggerFiles: string[]): Promise<ReadyInfo | null> {
    if (stopped) return Promise.resolve(null);
    const startMs = performance.now();
    let stderrTail = "";
    let readyResolved = false;

    const childEnv: NodeJS.ProcessEnv = { ...baseEnv, RAMULUS_HOST_DEV: "1" };
    delete childEnv.RAMULUS_HOST_HOT_SWAP;
    delete childEnv.RAMULUS_MANAGED_INSTANCE_ID;
    delete childEnv.RAMULUS_MANAGED_HOST_ID;
    const proc = spawn(process.execPath, [mainEntry, ...args], {
      cwd: hostDir,
      stdio: ["ignore", quietChild ? "ignore" : "inherit", "pipe", "ipc"],
      env: childEnv,
    });
    child = proc;

    proc.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stderrTail = (stderrTail + text).slice(-4096);
      if (!quietChild) process.stderr.write(chunk);
    });

    return new Promise<ReadyInfo | null>((resolveStart) => {
      const finish = (info: ReadyInfo | null) => {
        if (readyResolved) return;
        readyResolved = true;
        resolveStart(info);
      };

      proc.on("message", (raw: DevChildMessage | null) => {
        if (!raw || typeof raw !== "object") return;
        if (raw.type === "dev.ready") {
          const info: ReadyInfo = {
            pid: raw.pid,
            url: raw.url,
            instanceId: raw.instanceId,
            hydratedExecutors: raw.hydratedExecutors,
            startupMs: raw.startupMs,
          };
          if (child === proc) currentReady = info;
          const durationMs = Math.round(performance.now() - startMs);
          if (isRestart) {
            const label = triggerFiles.length ? ` · ${formatFiles(triggerFiles)}` : "";
            const cacheNote = info.hydratedExecutors ? ", executors warm" : "";
            log(`[dev:host] ↻ restarted in ${durationMs}ms (pid ${info.pid}${cacheNote})${label}`);
          } else {
            const cacheNote = info.hydratedExecutors ? " · executors warm" : "";
            log(`[dev:host] ready in ${durationMs}ms (pid ${info.pid}${cacheNote})`);
          }
          emit({ type: "ready", info, restart: isRestart, durationMs, files: triggerFiles });
          finish(info);
          return;
        }
        if ("requestId" in raw) {
          const waiter = replies.get(raw.requestId);
          if (waiter) {
            clearTimeout(waiter.timer);
            replies.delete(raw.requestId);
            waiter.resolve(raw);
          }
        }
      });

      proc.once("exit", (code, signal) => {
        if (child === proc) {
          child = null;
          currentReady = null;
          rejectPendingReplies("Host exited");
        }
        if (!readyResolved) {
          emit({ type: "crashed", code, signal, stderr: stderrTail });
          if (!stopped) {
            if (/EADDRINUSE/.test(stderrTail)) {
              log(
                "[dev:host] ✗ listen address is already in use — stop the existing local Host (Settings → Local Host or `pnpm ramulus host review stop`) or pass `--port <n>`",
              );
            } else if (/already has an active instance/.test(stderrTail)) {
              log(
                "[dev:host] ✗ Host data directory is locked by another instance — stop the existing Host or set a separate RAMULUS_HOME",
              );
            } else {
              log(
                `[dev:host] ✗ startup failed (${signal ?? `exit ${code}`}) — waiting for file changes… (press 'r' to retry)`,
              );
            }
          }
          finish(null);
        } else if (!stopped && !stoppingChildren.has(proc) && child === null && code !== 0 && code !== null) {
          emit({ type: "crashed", code, signal, stderr: stderrTail });
          log(`[dev:host] ✗ Host exited unexpectedly (${signal ?? `exit ${code}`}) — waiting for file changes…`);
        }
      });
    });
  }

  async function processChangeBatch(files: string[], forceRestart = false): Promise<void> {
    if (stopped) return;
    if (busyReload) {
      for (const f of files) pendingChanges.add(f);
      return;
    }
    busyReload = true;
    try {
      const normalized = [...new Set(files.map(canonicalPath))];
      const graph = buildReloadGraph(srcDir);
      const decision = forceRestart
        ? { kind: "restart" as const, files: normalized, reason: "manual restart" }
        : classifyReload(normalized, graph);

      if (decision.kind === "hot" && child && currentReady) {
        try {
          const result = await sendRequest("dev.hotSwap", "dev.hotSwapped", 5_000);
          emit({
            type: "hotSwapped",
            ok: result.ok,
            generation: result.generation,
            durationMs: result.durationMs,
            files: decision.files,
            ...(result.error ? { error: result.error } : {}),
          });
          if (result.ok) {
            log(
              `[dev:host] ⚡ hot-swapped in ${result.durationMs}ms (gen #${result.generation}, state preserved) · ${formatFiles(decision.files)}`,
            );
          } else {
            log(
              `[dev:host] ✗ hot-swap failed (previous routes still active) · ${formatFiles(decision.files)}\n${result.error ?? ""}`,
            );
          }
          return;
        } catch (error) {
          log(
            `[dev:host] hot-swap IPC unavailable (${error instanceof Error ? error.message : String(error)}), falling back to restart`,
          );
        }
      }

      // L2 full restart path
      if (!forceRestart && deferBusy && child && currentReady) {
        const status = await queryStatus();
        if (status && status.activeTurns > 0) {
          deferredFiles = [...new Set([...(deferredFiles ?? []), ...decision.files])];
          emit({ type: "deferred", activeTurns: status.activeTurns, files: deferredFiles });
          log(
            `[dev:host] ⏸ deferred restart (${status.activeTurns} active Agent turn${status.activeTurns > 1 ? "s" : ""}) · ${formatFiles(deferredFiles)} — press 'r' to restart now, or it will restart when idle`,
          );
          if (!deferPollTimer) {
            deferPollTimer = setInterval(() => {
              if (stopped || busyReload || !deferredFiles) return;
              void queryStatus().then((latest) => {
                if (stopped || busyReload || !deferredFiles) return;
                if (!latest || latest.activeTurns === 0) {
                  const filesToRestart = deferredFiles;
                  clearDeferPoll();
                  void processChangeBatch(filesToRestart, true);
                }
              });
            }, 1_000);
            deferPollTimer.unref?.();
          }
          return;
        }
      }

      clearDeferPoll();
      const restartReason = decision.kind === "restart" ? decision.reason : "hot-swap fallback";
      if (child && currentReady) {
        const status = await queryStatus();
        if (status && (status.activeTurns > 0 || status.openTerminals > 0)) {
          const details: string[] = [];
          if (status.activeTurns > 0) details.push(`${status.activeTurns} active turn(s)`);
          if (status.openTerminals > 0) details.push(`${status.openTerminals} terminal(s)`);
          log(`[dev:host] restarting (${restartReason}; closing ${details.join(", ")})…`);
        }
      }
      await stopChild();
      await spawnChild(true, decision.files);
    } finally {
      busyReload = false;
      if (!stopped && pendingChanges.size > 0) {
        const next = [...pendingChanges];
        pendingChanges.clear();
        void processChangeBatch(next);
      }
    }
  }

  function scheduleFileChange(fullPath: string) {
    if (stopped || !isWatchedSourceFile(fullPath)) return;
    pendingChanges.add(fullPath);
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      const batch = [...pendingChanges];
      pendingChanges.clear();
      if (batch.length > 0) void processChangeBatch(batch);
    }, debounceMs);
    debounceTimer.unref?.();
  }

  function startWatchers(): number {
    const dirs = discoverWatchedDirs(hostDir);
    for (const dir of dirs) {
      try {
        const watcher = watch(dir, { recursive: true }, (_event, filename) => {
          if (stopped || !filename) return;
          scheduleFileChange(canonicalPath(join(dir, filename)));
        });
        watcher.on("error", (error) => {
          if (!stopped)
            log(`[dev:host] watcher error (${dir}): ${error instanceof Error ? error.message : String(error)}`);
        });
        watchers.push(watcher);
      } catch (error) {
        log(`[dev:host] failed to watch ${dir}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return dirs.length;
  }

  function installTtyKeys() {
    if (options.ttyKeys === false || !process.stdin.isTTY) return;
    const stdin = process.stdin;
    const prevRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (key: string) => {
      if (key === "\u0003" || key === "q") {
        void stop().then(() => process.exit(0));
      } else if (key === "r") {
        log("[dev:host] manual restart requested");
        clearDeferPoll();
        void processChangeBatch([], true);
      } else if (key === "h") {
        void triggerHotSwap();
      } else if (key === "p") {
        deferBusy = !deferBusy;
        log(`[dev:host] defer-restart-while-busy: ${deferBusy ? "ON" : "OFF"}`);
        if (!deferBusy && deferredFiles) {
          const filesToRestart = deferredFiles;
          clearDeferPoll();
          void processChangeBatch(filesToRestart, true);
        }
      } else if (key === "c") {
        process.stdout.write("\x1bc");
      }
    };
    stdin.on("data", onData);
    restoreTty = () => {
      stdin.off("data", onData);
      if (stdin.isTTY) stdin.setRawMode(prevRaw ?? false);
      stdin.pause();
    };
  }

  async function triggerHotSwap(): Promise<boolean> {
    if (stopped || !child || !currentReady) {
      log("[dev:host] cannot hot-swap while Host is not running");
      return false;
    }
    try {
      const result = await sendRequest("dev.hotSwap", "dev.hotSwapped", 5_000);
      emit({
        type: "hotSwapped",
        ok: result.ok,
        generation: result.generation,
        durationMs: result.durationMs,
        files: [],
        ...(result.error ? { error: result.error } : {}),
      });
      if (result.ok) {
        log(`[dev:host] ⚡ manual hot-swap complete in ${result.durationMs}ms (gen #${result.generation})`);
      } else {
        log(`[dev:host] ✗ manual hot-swap failed:\n${result.error ?? ""}`);
      }
      return result.ok;
    } catch (error) {
      log(`[dev:host] ✗ manual hot-swap failed: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  async function stop(): Promise<void> {
    if (stopped) return;
    stopped = true;
    clearDeferPoll();
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    restoreTty?.();
    restoreTty = null;
    for (const watcher of watchers) watcher.close();
    watchers = [];
    await stopChild();
  }

  return {
    async start() {
      const watchedCount = startWatchers();
      const graph = buildReloadGraph(srcDir);
      const keyHint =
        options.ttyKeys !== false && process.stdin.isTTY
          ? " · keys: [r] restart · [h] hot-swap · [p] defer-busy · [c] clear · [q] quit"
          : "";
      log(
        `[dev:host] watching ${watchedCount} source dirs (${graph.hotFiles.size} L1 hot-swap, ${graph.kernelFiles.size} L2 kernel)${deferBusy ? " · defer-busy ON" : ""}${keyHint}`,
      );
      installTtyKeys();
      return spawnChild(false, []);
    },
    triggerHotSwap,
    async triggerRestart() {
      clearDeferPoll();
      await processChangeBatch([], true);
      return currentReady;
    },
    async notifyChanges(files) {
      await processChangeBatch([...files], false);
    },
    setDeferBusy(enabled) {
      deferBusy = enabled;
    },
    isDeferBusy: () => deferBusy,
    current: () => currentReady,
    stop,
  };
}
