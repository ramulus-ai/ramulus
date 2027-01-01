import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { accessSync, chmodSync, constants, existsSync } from "node:fs";
import { join } from "node:path";
import type { IPty } from "node-pty";
import { afterEach, expect, it, vi } from "vitest";
import { ensureSpawnHelper, releaseWindowsPtyOnExit, signalPty, windowsPtyOptions } from "./pty-spawn.ts";

const packagePath = vi.hoisted(() => vi.fn(() => "node-pty/package.json"));
vi.mock("node:module", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:module")>()),
  createRequire: () => ({ resolve: packagePath }),
}));

vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  existsSync: vi.fn(() => true),
  accessSync: vi.fn(),
  chmodSync: vi.fn(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.mocked(existsSync).mockReset();
  packagePath.mockReset();
  vi.clearAllMocks();
});

it.each(["arm64", "x64"])("selects the matching Windows terminal worker prebuild on %s", (arch) => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" }, arch: { value: arch } }));
  const dir = join("node-pty", "prebuilds", `win32-${arch}`);
  const files = [join(dir, "conpty.node"), join(dir, "conpty", "conpty.dll"), join(dir, "conpty", "OpenConsole.exe")];
  const installed = new Set(files);
  vi.mocked(existsSync).mockImplementation((file) => installed.has(String(file)));
  expect(windowsPtyOptions()).toEqual({ useConptyDll: true });
  for (const file of files) {
    installed.delete(file);
    expect(windowsPtyOptions()).toEqual({});
    installed.add(file);
  }
  for (const build of ["Release", "Debug"]) {
    const binding = join("node-pty", "build", build, "conpty.node");
    installed.add(binding);
    expect(windowsPtyOptions()).toEqual({});
    installed.delete(binding);
  }
  packagePath.mockReturnValueOnce(join("x".repeat(230), "package.json"));
  vi.mocked(existsSync).mockImplementation((file) => String(file).includes("prebuilds"));
  expect(windowsPtyOptions()).toEqual({});
  packagePath.mockImplementationOnce(() => {
    throw new Error("no package export");
  });
  expect(windowsPtyOptions()).toEqual({});
});

it("leaves non-Windows terminal worker selection to node-pty", () => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "linux" } }));
  expect(windowsPtyOptions()).toEqual({});
  expect(packagePath).not.toHaveBeenCalled();
});

it("repairs the macOS helper if reinstalling node-pty dropped execute permission between sign-ins", () => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "darwin" } }));
  ensureSpawnHelper();
  expect(chmodSync).not.toHaveBeenCalled();

  vi.mocked(accessSync).mockImplementationOnce(() => {
    throw Object.assign(new Error("Permission denied"), { code: "EACCES" });
  });
  ensureSpawnHelper();
  expect(accessSync).toHaveBeenCalledTimes(2);
  expect(accessSync).toHaveBeenLastCalledWith(expect.stringMatching(/spawn-helper$/), constants.X_OK);
  expect(chmodSync).toHaveBeenCalledWith(expect.stringMatching(/spawn-helper$/), 0o755);
});

it("does not probe the macOS helper on other platforms", () => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  ensureSpawnHelper();
  expect(accessSync).not.toHaveBeenCalled();
  expect(chmodSync).not.toHaveBeenCalled();
});

it("sends Windows terminal interrupts as input and terminates without POSIX signal arguments", () => {
  const pty = { write: vi.fn(), kill: vi.fn() };
  expect(signalPty(pty, "SIGINT", "win32")).toBe(true);
  expect(pty.write).toHaveBeenCalledWith("\x03");
  expect(pty.kill).not.toHaveBeenCalled();
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    expect(signalPty(pty, signal, "win32")).toBe(true);
    expect(pty.kill).toHaveBeenLastCalledWith();
    expect(signalPty(pty, signal, "linux")).toBe(true);
    expect(pty.kill).toHaveBeenLastCalledWith(signal);
  }
  pty.kill.mockImplementationOnce(() => {
    throw new Error("closed");
  });
  expect(signalPty(pty, "SIGKILL", "win32")).toBe(false);
});

it("limits Windows terminal worker pipe errors to shutdown of the affected PTY", () => {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  const open = () => {
    const worker = new EventEmitter();
    const destroy = vi.fn();
    const dispose = vi.fn();
    const outSocket = { destroyed: false };
    const exit = new EventEmitter();
    const pty = {
      _agent: { inSocket: { destroy }, outSocket, _conoutSocketWorker: { dispose, _worker: worker } },
      onExit: (callback: () => void) => exit.once("exit", callback),
    };
    releaseWindowsPtyOnExit(pty as unknown as IPty);
    return { worker, destroy, dispose, outSocket, exit };
  };
  const broken = Object.assign(new Error("pipe"), { code: "EPIPE" });
  const first = open();
  const other = open();
  first.exit.emit("exit");
  expect(first.destroy).toHaveBeenCalledOnce();
  expect(first.dispose).toHaveBeenCalledOnce();
  expect(() => first.worker.emit("error", broken)).not.toThrow();
  expect(() => other.worker.emit("error", broken)).toThrow(broken);
  const draining = open();
  draining.outSocket.destroyed = true;
  expect(() => draining.worker.emit("error", broken)).not.toThrow();
  const unrelated = open();
  unrelated.exit.emit("exit");
  expect(() => unrelated.worker.emit("error", new Error("unrelated"))).toThrow("unrelated");
});

it.runIf(process.platform === "win32")(
  "releases Windows terminal workers after successive natural exits",
  () => {
    // Run outside Vitest. Its own workers would hide a leaked ConPTY thread.
    const script = `
      import assert from "node:assert/strict";
      import pty from "node-pty";
      import { releaseWindowsPtyOnExit, windowsPtyOptions } from "./pty-spawn.ts";
      for (let i = 0; i < 2; i++) {
        const term = pty.spawn(process.execPath, ["-e", "console.log('done');process.exitCode=23"], i ? windowsPtyOptions() : {});
        releaseWindowsPtyOnExit(term);
        let output = "";
        term.onData(data => { output += data });
        const result = await new Promise(resolve => term.onExit(resolve));
        assert.equal(result.exitCode, 23);
        assert.match(output, /done/);
      }
      // No forced exit. A leaked worker will keep this child alive.
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
      cwd: import.meta.dirname,
      windowsHide: true,
      timeout: 28_000,
      encoding: "utf8",
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
  },
  35_000,
);

it.runIf(process.platform === "win32")(
  "closes the Windows terminal worker without a console enumeration race",
  () => {
    const script = `
      import assert from "node:assert/strict";
      import pty from "node-pty";
      import { releaseWindowsPtyOnExit, windowsPtyOptions } from "./pty-spawn.ts";
      const options = windowsPtyOptions();
      if (!options.useConptyDll) process.exit(77);
      const term = pty.spawn(process.execPath, ["-e", "console.log('running');setInterval(()=>{},1000)"], options);
      releaseWindowsPtyOnExit(term);
      const exited = new Promise(resolve => term.onExit(resolve));
      let output = "";
      await new Promise(resolve => term.onData(data => {
        output += data;
        if (output.includes("running")) resolve();
      }));
      term.kill();
      await exited;
      assert.throws(() => process.kill(term.pid, 0), { code: "ESRCH" });
    `;
    const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
      cwd: import.meta.dirname,
      windowsHide: true,
      timeout: 28_000,
      encoding: "utf8",
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("AttachConsole failed");
  },
  35_000,
);
