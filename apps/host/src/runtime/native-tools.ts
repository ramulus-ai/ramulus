import { execFile } from "node:child_process";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { NativePackage } from "@ramulus/core";
import { androidSdkRoot } from "./android-sdk.ts";
import { resolveExecutablesOnPath } from "./manager.ts";

const sdkDirs = {
  adb: "platform-tools",
  emulator: "emulator",
  sdkmanager: join("cmdline-tools", "latest", "bin"),
  avdmanager: join("cmdline-tools", "latest", "bin"),
};
export function nativeBinary(
  id: NativePackage | "sdkmanager" | "avdmanager" | "brew" | "winget",
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
) {
  const find = (path: NodeJS.ProcessEnv) =>
    resolveExecutablesOnPath(id, path, { platform }).find(
      (p) => isAbsolute(p) && (platform !== "win32" || /\.exe$/i.test(p)),
    );
  const direct = find(env);
  if (direct) return { file: direct, status: "found" as const };
  if (id === "adb" || id === "emulator" || id === "sdkmanager" || id === "avdmanager") {
    const root = androidSdkRoot(env, platform);
    const at = (dir: string) => find({ PATH: dir, PATHEXT: env.PATHEXT });
    const file = at(join(root, sdkDirs[id]));
    if (file) return { file, status: "sdk" as const };
    // Some Android Studio installations have only versioned command-line tools.
    if (id === "sdkmanager" || id === "avdmanager") {
      const tools = join(root, "cmdline-tools");
      try {
        const versions = readdirSync(tools)
          .filter((name) => /^\d+(?:\.\d+)*$/.test(name))
          .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
        for (const version of versions) {
          const candidate = at(join(tools, version, "bin"));
          if (candidate) return { file: candidate, status: "sdk" as const };
        }
      } catch {
        // Missing or inaccessible SDK. The official setup guide is still available.
      }
    }
  }
  return null;
}

// No shell, inherited workspace cwd, or interactive stdin. Never relay subprocess
// diagnostics (they can contain device identifiers, account info or log payloads).
export function nativeRun(
  env: NodeJS.ProcessEnv,
  file: string,
  args: string[],
  options: { signal?: AbortSignal | undefined; timeout?: number; limit?: number; stdin?: string | Buffer } = {},
) {
  return new Promise<Buffer>((resolve, reject) => {
    const proc = execFile(
      file,
      args,
      {
        env,
        cwd: homedir(),
        windowsHide: true,
        encoding: "buffer",
        timeout: options.timeout ?? 6500,
        signal: options.signal,
        maxBuffer: options.limit ?? 1024 * 1024,
        killSignal: "SIGKILL",
      },
      (error, stdout) => {
        if (error) reject(new Error(error.killed || error.name === "AbortError" ? "interrupted" : "failed"));
        else resolve(stdout);
      },
    );
    // A tool can reject its arguments before consuming a bounded input.
    proc.stdin?.on("error", () => reject(new Error("interrupted")));
    proc.stdin?.end(options.stdin);
  });
}
