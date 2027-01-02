import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";
import { workerMemory } from "./worker-memory.ts";

function worker(platform: string, maxRSS: number, readings: string[]) {
  const fs = {
    openSync: vi.fn(() => 4),
    readSync: vi.fn((_fd: number, buf: Buffer) => buf.write(readings.shift() ?? "")),
  };
  const process = {
    platform,
    resourceUsage: () => ({ maxRSS }),
    exit(code: number) {
      throw Error(`exit ${code}`);
    },
  };
  const check = runInNewContext(`const ceiling=192; ${workerMemory} checkMemory`, { process, fs, Buffer });
  return { check, fs };
}

it("counts only the executable's Linux high-water mark and rechecks before admitting results", () => {
  const { check, fs } = worker("linux", 600 * 1024, [
    "Name:\tnode\nVmHWM:\t 50176 kB\nVmRSS:\t 37568 kB\n",
    "VmHWM:\t196608 kB\n",
    "VmHWM:\t196609 kB\nVmRSS:\t 1024 kB\n",
  ]);
  expect(fs.openSync).toHaveBeenCalledWith("/proc/self/status", "r");
  check();
  expect(check).toThrow("exit 10");
  expect(fs.openSync).toHaveBeenCalledTimes(1);
});

it("rejects invalid readings and keeps the fast path for unaffected workers", () => {
  expect(() => worker("linux", 600 * 1024, ["VmRSS: 1024 kB\n"])).toThrow("exit 10");
  expect(worker("linux", 1024, []).fs.openSync).not.toHaveBeenCalled();
  for (const platform of ["darwin", "win32"]) {
    expect(() => worker(platform, 193 * 1024, [])).toThrow("exit 10");
  }
});
