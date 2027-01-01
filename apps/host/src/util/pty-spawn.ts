import { accessSync, chmodSync, constants, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import type { Worker } from "node:worker_threads";
import type { IPty } from "node-pty";

/**
 * The system ConPTY path in node-pty 1.1.0 enumerates console processes
 * concurrently with closing the console. Its helper can lose that race.
 * Use the matching bundled ConPTY only for intact Windows prebuilds.
 */
export function windowsPtyOptions(): { useConptyDll?: true } {
  if (process.platform !== "win32" || (process.arch !== "x64" && process.arch !== "arm64")) return {};
  try {
    const root = dirname(createRequire(import.meta.url).resolve("node-pty/package.json"));
    // node-pty prefers locally built bindings, which may have a different layout.
    if (["Release", "Debug"].some((dir) => existsSync(join(root, "build", dir, "conpty.node")))) return {};
    const base = join(root, "prebuilds", `win32-${process.arch}`);
    // The native loader combines paths into a MAX_PATH buffer.
    const files = [
      join(base, "conpty.node"),
      join(base, "conpty", "conpty.dll"),
      join(base, "conpty", "OpenConsole.exe"),
    ];
    if (files.every((file) => file.length < 260 && existsSync(file))) return { useConptyDll: true };
  } catch {
    // Custom packages can omit the package.json export.
  }
  return {};
}

/**
 * node-pty 1.1.0 leaves a conout worker and input pipe referenced after a
 * natural exit. The public kill() would also target the already-exited PID.
 * Keep the version-specific cleanup here, after the last output was drained.
 */
export function releaseWindowsPtyOnExit(pty: IPty): void {
  if (process.platform !== "win32") return;
  const agent = (
    pty as IPty & {
      _agent?: {
        _conoutSocketWorker?: { dispose?(): void; _worker?: Worker };
        inSocket?: { destroy?(): void };
        outSocket?: { destroyed: boolean };
        exitCode?: number;
      };
    }
  )._agent;
  if (!agent?._conoutSocketWorker?.dispose) return;
  // ConPTY can finish before its worker forwards the last buffered write.
  // A worker error without a listener would bring down the entire Host.
  // Only absorb a broken pipe on this PTY's already-closed output path.
  let exited = false;
  const worker = agent._conoutSocketWorker._worker;
  if (worker && worker.listenerCount("error") === 0) {
    worker.once("error", (error) => {
      const brokenPipe = error instanceof Error && "code" in error && error.code === "EPIPE";
      if (brokenPipe && (exited || agent.outSocket?.destroyed || agent.exitCode !== undefined)) return;
      throw error;
    });
  }
  pty.onExit(() => {
    exited = true;
    agent.inSocket?.destroy?.();
    agent._conoutSocketWorker?.dispose?.();
  });
}

/** ConPTY supports Ctrl-C input and termination, but node-pty rejects POSIX signal names on Windows. */
export function signalPty(
  pty: Pick<IPty, "write" | "kill">,
  signal: "SIGINT" | "SIGTERM" | "SIGKILL",
  platform = process.platform,
): boolean {
  try {
    if (signal === "SIGINT") pty.write("\x03");
    else if (platform === "win32") pty.kill();
    else pty.kill(signal);
    return true;
  } catch {
    return false;
  }
}

/** The node-pty 1.1.0 macOS prebuild can ship without its helper's execute bit. */
export function ensureSpawnHelper(): void {
  // A package reinstall can replace the helper while a long-lived Host is running.
  if (process.platform !== "darwin") return;
  const root = dirname(createRequire(import.meta.url).resolve("node-pty/package.json"));
  const helper = join(root, "prebuilds", `darwin-${process.arch}`, "spawn-helper");
  if (existsSync(helper)) {
    try {
      accessSync(helper, constants.X_OK);
    } catch {
      chmodSync(helper, 0o755);
    }
  }
}
