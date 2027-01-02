import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect, it, vi } from "vitest";
import { localBun, release, verify } from "./bun-install.ts";
import { bunEnvironment } from "./bun-process.ts";
import { bunWorker } from "./bun-worker.ts";

const installed = !!release.digest && statSync(localBun(), { throwIfNoEntry: false })?.size === release.bytes;

function directoryId(path: string) {
  const st = lstatSync(path, { bigint: true });
  return `${st.dev}:${st.ino}`;
}

it.runIf(installed).each(["intact", "replaced"])(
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
      detached: process.platform !== "win32",
      windowsHide: true,
      cwd,
      env: bunEnvironment(cwd),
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
        symlinkSync(sibling, stage, process.platform === "win32" ? "junction" : "dir");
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

it.runIf(installed)(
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
      const child=process.platform==="win32"
        ? spawn(process.execPath,["--no-install","--no-env-file","-e","setTimeout(()=>{},30000)"],{stdio:"ignore",windowsHide:true})
        : spawn("/bin/sleep",["30"],{stdio:"ignore"});
      child.once("spawn",()=>process.stdout.write(String(child.pid)+"\\n"));
    `,
    );
    const worker = spawn(binary, ["--no-env-file", "--no-install", file], {
      detached: process.platform !== "win32",
      windowsHide: true,
      cwd,
      env: bunEnvironment(cwd),
      stdio: ["pipe", "pipe", "ignore"],
    });
    const exited = once(worker, "exit", { signal: AbortSignal.timeout(10000) });
    let reaped = false;
    let target: number | undefined;
    void exited.catch(() => {});
    try {
      const [ready] = await once(worker.stdout, "data", { signal: AbortSignal.timeout(7000) });
      expect(Number(ready.toString())).toBeGreaterThan(1);
      const group = worker.pid;
      if (!group || group <= 1) throw Error("missing worker");
      // Probe the child on Windows and the entire process group on POSIX.
      target = process.platform === "win32" ? Number(ready.toString()) : -group;
      expect(process.kill(target, 0)).toBe(true);
      // No Host-side signal. Losing the only writer must also stop the child.
      worker.stdin.end();
      await exited;
      await vi.waitFor(
        () => expect(() => process.kill(target!, 0)).toThrow(expect.objectContaining({ code: "ESRCH" })),
        { timeout: 3500 },
      );
      reaped = true;
    } finally {
      if (!reaped && worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
      if (!reaped && target) {
        try {
          process.kill(target, "SIGKILL");
        } catch (e) {
          expect(e).toMatchObject({ code: "ESRCH" });
        }
      }
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  30000,
);
