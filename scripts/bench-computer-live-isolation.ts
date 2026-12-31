/** Process boundary for synthetic Computer benchmarks. Host modules load only in the isolated worker. */
import assert from "node:assert/strict";
import { execFileSync, fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function readTrace(file: string, destination?: string): unknown {
  const output = destination ? statSync(destination, { throwIfNoEntry: false }) : undefined;
  const stat = statSync(file);
  assert(!output || output.dev !== stat.dev || output.ino !== stat.ino, "Keep output separate from source traces");
  assert(stat.isFile() && stat.size <= 16 * 1024 * 1024, "Expected a JSON trace file up to 16 MiB");
  return JSON.parse(readFileSync(file, "utf8"));
}

export function count(text: string, min: number, max: number) {
  assert(/^\d+$/.test(text) && Number(text) >= min && Number(text) <= max, `Expected integer in [${min}, ${max}]`);
  return Number(text);
}

export async function isolated<T extends object>(worker: "live" | "standard", request: object, deadlineMs: number) {
  const git = (...params: string[]) =>
    execFileSync("git", params, { encoding: "utf8", cwd: import.meta.dirname }).trim();
  const revision = git("rev-parse", "HEAD");
  const dirty = Boolean(git("status", "--porcelain"));
  const home = mkdtempSync(join(tmpdir(), "live-"));
  try {
    // Allowlist the environment BEFORE importing Host modules. In particular,
    // no outer sockets, operator tokens, agent homes or provider keys survive.
    const child = fork(
      new URL(
        worker === "live" ? "./bench-computer-live-loopback.ts" : "./bench-computer-standard-loopback.ts",
        import.meta.url,
      ),
      [],
      {
        execArgv: [],
        stdio: ["ignore", "ignore", "inherit", "ipc"],
        env: {
          HOME: home,
          TMPDIR: home,
          TMP: home,
          TEMP: home,
          USERPROFILE: home,
          RAMULUS_HOME: home,
          RAMULUS_SPACES_DIR: join(home, "spaces"),
          RAMULUS_AGENT_HOLDER: "off",
          RAMULUS_PTY_HOLDER: "off",
          RAMULUS_COMPUTER_AUTOSTART: "0",
          ...(worker === "live" ? { OPENAI_API_KEY: "loopback-placeholder" } : {}),
          NODE_ENV: "test",
          PATH: process.env.PATH,
          ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}),
        },
      },
    );
    let result: T | undefined;
    child.on("message", (message) => {
      result = message as typeof result;
    });
    const terminate = () => child.kill("SIGKILL");
    const timer = setTimeout(terminate, 90000 + deadlineMs);
    process.once("SIGINT", terminate);
    process.once("SIGTERM", terminate);
    try {
      const exited = once(child, "close");
      child.send(request);
      const [exit] = await exited;
      assert(exit === 0 && result, "Isolated benchmark failed or exceeded its deadline");
    } finally {
      process.off("SIGINT", terminate);
      process.off("SIGTERM", terminate);
      clearTimeout(timer);
    }
    return { result, revision, dirty };
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 2 });
  }
}
