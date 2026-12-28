import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { localBun, verify } from "./bun-install.ts";
import { bunWorker } from "./bun-worker.ts";

import { supportsDarwinRuntime } from "./quickjs-runner.ts";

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
