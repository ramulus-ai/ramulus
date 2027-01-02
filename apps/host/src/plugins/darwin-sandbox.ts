import { execFile } from "node:child_process";
import { realpathSync } from "node:fs";
import { release } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { pluginNodeRelease } from "./node-release.ts";

// The supervisor may switch to a Host patch outside the app. Keep plugin
// executables anchored to the running Electron installation across that switch.
export function pluginNode(): string {
  const executable = realpathSync(process.execPath);
  if (!process.versions.electron) return executable;
  const node = join(dirname(executable), "../Resources/host/plugin-runtime/node");
  if (realpathSync(node) !== node) throw Error("isolation_unavailable");
  return node;
}

export function interrupted(signal: unknown) {
  return signal === "SIGTERM" || signal === "SIGINT" || signal === "SIGHUP";
}

/** Restricted qualification target. No guest, client, environment
 * variable or market policy can enable this adapter or name a launcher. */
export function supportsDarwinRuntime() {
  return (
    process.platform === "darwin" &&
    process.arch === "arm64" &&
    (Boolean(process.versions.electron) || process.versions.node === pluginNodeRelease.version) &&
    release() === "27.3.0"
  );
}

export async function verifyLauncher(signal: AbortSignal) {
  if (!supportsDarwinRuntime()) throw Error("isolation_unavailable");
  signal.throwIfAborted();
  try {
    await promisify(execFile)(
      "/usr/bin/codesign",
      [
        "--verify",
        "--strict",
        "-R",
        process.versions.electron
          ? pluginNodeRelease.requirement
          : `=anchor apple generic and identifier "node" and certificate leaf[subject.OU] = "${pluginNodeRelease.team}"`,
        pluginNode(),
      ],
      // Use the same signature deadline on cold qualification and on every
      // launch. A busy machine can spend several seconds reading signed pages.
      { env: {}, cwd: "/", signal, timeout: 6000, killSignal: "SIGKILL", maxBuffer: 8192 },
    );
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof Error && "signal" in error && interrupted(error.signal)) throw Error("interrupted");
    if (error instanceof Error && "killed" in error && error.killed) throw Error("runner_timeout");
    throw Error("isolation_unavailable");
  }
  signal.throwIfAborted();
}

/**
 * Hosts supply runtime files from the installed toolchain. No source paths or
 * guest strings go in the profile. Parameters also handle double quotes in paths.
 * Keep both the lexical and physical paths for package manager symlinks.
 */
export function darwinPluginProcess(args: string[], files: readonly string[]) {
  if (process.platform !== "darwin") throw Error("isolation_unavailable");
  const bindings: string[] = [];
  const parameter = (path: string) => {
    const key = `P${bindings.length}`;
    bindings.push("-D", `${key}=${path}`);
    return `(param "${key}")`;
  };
  const binary = pluginNode();
  const exe = parameter(binary);
  const inputs = new Set(files.flatMap((file) => [file, realpathSync(file)]));
  const parents = new Set<string>();
  for (const file of [binary, ...inputs]) {
    for (let path = dirname(file); path !== "/"; path = dirname(path)) parents.add(path);
  }
  const profile = `(version 1)
    (deny default)
    (allow process-exec (literal ${exe}))
    (allow sysctl-read)
    (allow file-map-executable (literal ${exe}))
    (allow file-read* (literal ${exe} "/" "/dev/null" "/dev/urandom" "/dev/random"))
    (allow file-write-data (literal "/dev/null"))
    (allow file-read-metadata (literal ${[...parents].map(parameter).join(" ")}))
    ${inputs.size ? `(allow file-read* (literal ${[...inputs].map(parameter).join(" ")}))` : ""}`;
  return {
    executable: "/usr/bin/sandbox-exec",
    args: [...bindings, "-p", profile, binary, "--openssl-config=/dev/null", ...args],
    cwd: "/",
    env: {} as NodeJS.ProcessEnv,
  };
}

/** A fixed probe with Node permissions deliberately absent. Reject a
 * launcher that starts but cannot enforce the operating-system boundary.
 * It receives no plugin text, directory, environment or real service URL. */
export async function checkDarwinSandbox(signal: AbortSignal) {
  const probe = `
    const fs=require("node:fs");
    const {spawnSync}=require("node:child_process");
    if(Object.keys(process.env).length) process.exit(1);
    try { fs.statSync("/usr/bin/true"); process.exit(2); }
    catch(error) { if(error.code!=="EPERM") process.exit(3); }
    if(spawnSync(process.execPath,["--version"],{timeout:1000}).error?.code!=="EPERM") process.exit(4);
    const server=require("node:net").createServer();
    server.once("error",error=>{
      if(error.code!=="EPERM") process.exit(5);
      process.stdout.write("confined");
    });
    server.listen(0,"127.0.0.1",()=>server.close(()=>process.exit(6)));
  `;
  const { executable, args, cwd, env } = darwinPluginProcess(["--input-type=commonjs", "-e", probe], []);
  const { stdout } = await promisify(execFile)(executable, args, {
    cwd,
    env,
    signal,
    timeout: 6000,
    killSignal: "SIGKILL",
    maxBuffer: 2048,
  });
  if (stdout !== "confined") throw Error("isolation_unavailable");
}

/** Separate from guest execution. Only the copied Pi runtime can read its
 * directory and only the ephemeral local provider is reachable. */
export function darwinPiReviewProcess({
  root,
  profile,
  port,
  args,
}: {
  root: string;
  profile: string;
  port: number;
  args: string[];
}) {
  if (process.platform !== "darwin" || process.versions.electron || !Number.isInteger(port) || port < 1 || port > 65535)
    throw Error("isolation_unavailable");
  const binary = realpathSync(process.execPath);
  const parents = new Set<string>();
  for (const file of [binary, root, profile]) {
    for (let p = dirname(file); p !== "/"; p = dirname(p)) parents.add(p);
  }
  const bindings = [binary, root, profile, ...parents].flatMap((value, i) => ["-D", `P${i}=${value}`]);
  const policy = `(version 1)
   (deny default)
   (allow process-exec (literal (param "P0")))
   (allow sysctl-read)
   (allow file-map-executable (literal (param "P0")))
   (allow file-read* (literal (param "P0") "/" "/dev/null" "/dev/urandom" "/dev/random")
    (subpath (param "P1")) (subpath (param "P2")))
   (allow file-read-metadata (literal ${[...parents].map((_, i) => `(param "P${i + 3}")`).join(" ")}))
   (allow file-write-data (literal "/dev/null"))
   (allow file-write* (subpath (param "P2")))
   (allow network-outbound (remote tcp "localhost:${port}"))`;
  return {
    executable: "/usr/bin/sandbox-exec",
    args: [...bindings, "-p", policy, binary, "--openssl-config=/dev/null", "--max-old-space-size=160", ...args],
    cwd: "/",
    env: {},
  };
}

export function packageMetadata(entry: string) {
  return join(dirname(dirname(entry)), "package.json");
}
