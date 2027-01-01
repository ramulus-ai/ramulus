import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect, it, vi } from "vitest";
import { localBun, verify } from "./bun-install.ts";
import { bunWorker } from "./bun-worker.ts";

import { supportsDarwinRuntime } from "./quickjs-runner.ts";

function directoryId(path: string) {
  const st = lstatSync(path, { bigint: true });
  return `${st.dev}:${st.ino}`;
}

it.runIf(supportsDarwinRuntime()).each(["intact", "replaced"])(
  "reclaims only its own %s module stage on loss of the Host pipe",
  async (state) => {
    const binary = localBun();
    await verify(binary);
    const root = mkdtempSync(join(tmpdir(), "bun-stages-"));
    const cwd = mkdtempSync(join(root, "worker-"));
    const stage = mkdtempSync(join(cwd, "module-"));
    const sibling = mkdtempSync(join(root, "worker-"));
    const file = join(cwd, "worker.mjs");
    const entry = join(stage, "m0.mjs");
    writeFileSync(file, bunWorker);
    writeFileSync(join(cwd, "bunfig.toml"), "");
    writeFileSync(join(stage, "api.mjs"), "");
    writeFileSync(entry, 'export default async()=>({tools:{read:async()=>(await import("./m1.mjs")).value}})');
    writeFileSync(join(stage, "m1.mjs"), 'export const value="lazy"');
    writeFileSync(join(sibling, "m0.mjs"), "keep");
    const worker = spawn(binary, ["--no-env-file", "--no-install", file, directoryId(cwd)], {
      detached: true,
      cwd,
      env: { PATH: "/usr/bin:/bin", HOME: cwd, TMPDIR: cwd, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const signal = AbortSignal.timeout(10000);
    const exited = once(worker, "exit", { signal });
    void exited.catch(() => {});
    const lines = createInterface({ input: worker.stdout });
    const send = async (method: string, params: object) => {
      const received = once(lines, "line", { signal });
      const frame = { runtime: "test", installation: "one", generation: 1, id: method, method, params };
      worker.stdin.write(`${JSON.stringify(frame)}\n`);
      return JSON.parse((await received)[0]).result;
    };
    try {
      expect(await send("init", { protocol: 1, version: "1.4.2" })).toMatchObject({ protocol: 1 });
      expect(
        await send("load", { path: entry, stage: directoryId(stage), moduleCount: 2, tools: ["read"], split: true }),
      ).toEqual(["read"]);
      expect(await send("invoke", { action: "read" })).toBe("lazy");
      if (state === "replaced") {
        renameSync(stage, join(root, "old"));
        symlinkSync(sibling, stage);
      }
      worker.stdin.end();
      await exited;
      expect(existsSync(file)).toBe(false);
      expect(existsSync(cwd)).toBe(state === "replaced");
      expect(readFileSync(join(sibling, "m0.mjs"), "utf8")).toBe("keep");
      if (state === "replaced") expect(lstatSync(stage).isSymbolicLink()).toBe(true);
    } finally {
      lines.close();
      if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  },
  15000,
);

it.runIf(supportsDarwinRuntime())(
  "reaps descendants in the worker group if the Host pipe disappears without dispose",
  async () => {
    const binary = localBun();
    await verify(binary);
    const cwd = mkdtempSync(join(tmpdir(), "plugin-parent-"));
    const file = join(cwd, "worker.mjs");
    writeFileSync(
      file,
      `${bunWorker}
      import {spawn} from "node:child_process";
      const child=spawn("/bin/sleep",["30"],{stdio:"ignore"});
      child.once("spawn",()=>process.stdout.write(String(child.pid)+"\\n"));
    `,
    );
    const worker = spawn(binary, ["--no-env-file", "--no-install", file], {
      detached: true,
      cwd,
      env: { PATH: "/usr/bin:/bin", HOME: cwd, TMPDIR: cwd },
      stdio: ["pipe", "pipe", "ignore"],
    });
    const exited = once(worker, "exit", { signal: AbortSignal.timeout(10000) });
    let reaped = false;
    void exited.catch(() => {});
    try {
      const [ready] = await once(worker.stdout, "data", { signal: AbortSignal.timeout(7000) });
      expect(Number(ready.toString())).toBeGreaterThan(1);
      const group = worker.pid;
      if (!group || group <= 1) throw Error("missing worker");
      expect(process.kill(-group, 0)).toBe(true);
      // No Host-side signal. Losing the only writer must also stop sleep.
      worker.stdin.end();
      await exited;
      await vi.waitFor(
        () => expect(() => process.kill(-group, 0)).toThrow(expect.objectContaining({ code: "ESRCH" })),
        { timeout: 2500 },
      );
      reaped = true;
    } finally {
      if (!reaped && worker.pid && worker.pid > 1) {
        try {
          process.kill(-worker.pid, "SIGKILL");
        } catch (e) {
          expect(e).toMatchObject({ code: "ESRCH" });
        }
      }
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  30000,
);
