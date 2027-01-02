import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { pluginNodeRelease } from "./node-release.ts";

declare const __RAMULUS_BUNDLED_PLUGIN_RUNTIME__: boolean;

export function bundledPluginRuntime() {
  return typeof __RAMULUS_BUNDLED_PLUGIN_RUNTIME__ !== "undefined" && __RAMULUS_BUNDLED_PLUGIN_RUNTIME__;
}

export function independentPluginNode() {
  return Boolean(process.versions.electron) || bundledPluginRuntime();
}

// Desktop supervisors may select a Host patch outside the app. Always anchor
// the toolchain to the running installation. A standalone bundle owns its
// sibling plugin-runtime directory even when started by a different Node.
export function pluginNode(): string {
  const executable = realpathSync(process.execPath);
  if (!independentPluginNode()) return executable;
  const host = process.versions.electron
    ? join(dirname(executable), process.platform === "darwin" ? "../Resources/host" : "resources/host")
    : import.meta.dirname;
  const node = join(host, "plugin-runtime", process.platform === "win32" ? "node.exe" : "node");
  if (realpathSync(node) !== node) throw Error("isolation_unavailable");
  return node;
}

export function interrupted(signal: unknown) {
  return signal === "SIGTERM" || signal === "SIGINT" || signal === "SIGHUP";
}

/** A release pin is only a candidate. Qualification probes the actual policy,
 * compiler and guest before the Host can advertise script execution. */
export function supportsScriptRuntime() {
  return (
    Boolean(pluginNodeRelease.digest) &&
    (independentPluginNode() || process.versions.node === pluginNodeRelease.version)
  );
}

export async function verifyLauncher(signal: AbortSignal) {
  if (!supportsScriptRuntime()) throw Error("isolation_unavailable");
  signal.throwIfAborted();
  try {
    const node = pluginNode();
    if (process.platform === "darwin") {
      await promisify(execFile)(
        "/usr/bin/codesign",
        [
          "--verify",
          "--strict",
          "-R",
          independentPluginNode()
            ? pluginNodeRelease.requirement
            : `=anchor apple generic and identifier "node" and certificate leaf[subject.OU] = "${pluginNodeRelease.team}"`,
          node,
        ],
        { env: {}, cwd: "/", signal, timeout: 6000, killSignal: "SIGKILL", maxBuffer: 8192 },
      );
    } else {
      const hash = createHash("sha256");
      const input = createReadStream(node, {
        signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
        highWaterMark: 1024 * 1024,
      });
      for await (const bytes of input) hash.update(bytes);
      if (hash.digest("hex") !== pluginNodeRelease.digest) throw Error("isolation_unavailable");
    }
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && "signal" in error && interrupted(error.signal)) throw Error("interrupted");
    if (error instanceof Error && (error.name === "AbortError" || ("killed" in error && error.killed)))
      throw Error("runner_timeout");
    throw Error("isolation_unavailable");
  }
  signal.throwIfAborted();
}

export function packageMetadata(entry: string) {
  return join(dirname(dirname(entry)), "package.json");
}
