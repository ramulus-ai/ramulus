import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { BunProcess, bunEnvironment } from "./bun-process.ts";
import { systemDirectory, systemRoot } from "./bun-windows.ts";

it("keeps worker data, temporary files and the tool search path separate from the Host", () => {
  const directory = join(tmpdir(), "worker with spaces");
  const env = bunEnvironment(directory);
  expect(env).toMatchObject({
    HOME: directory,
    TMPDIR: directory,
    BUN_INSTALL_AUTO: "disable",
    BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
  });
  expect(env.NODE_V8_COVERAGE).toBeUndefined();
  expect(env.NODE_OPTIONS).toBeUndefined();
  if (process.platform === "win32") {
    expect(env).toMatchObject({
      SystemRoot: systemRoot,
      PATH: systemDirectory,
      USERPROFILE: directory,
      APPDATA: directory,
      LOCALAPPDATA: directory,
      TMP: directory,
      TEMP: directory,
    });
  } else expect(env.PATH).toBe("/usr/bin:/bin:/usr/sbin:/sbin");
});

it("settles the init request when stdin reports an asynchronous pipe error", async () => {
  const root = mkdtempSync(join(tmpdir(), "bun-process-pipe-"));
  const onClose = vi.fn();
  const process = new BunProcess({ binary: "/usr/bin/true", version: "1.4.2", root }, onClose);
  try {
    await expect(process.ready).rejects.toThrow();
    await process.exited;
    expect(process.stopped).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  } finally {
    process.stop();
    rmSync(root, { recursive: true, force: true });
  }
}, 10000);

it.skipIf(process.platform === "win32")("keeps a replacement directory at the old worker path", async () => {
  const root = mkdtempSync(join(tmpdir(), "bun-worker-replaced-"));
  const binary = join(root, "worker");
  writeFileSync(binary, "#!/bin/sh\nexec /bin/sleep 15\n", { mode: 0o700 });
  const worker = new BunProcess({ binary, version: "1.4.2", root }, () => {});
  try {
    const path = join(root, readdirSync(root).find((file) => file.startsWith("worker-"))!);
    renameSync(path, join(root, "moved"));
    mkdirSync(path);
    writeFileSync(join(path, "worker.mjs"), "keep");
    worker.stop();
    await worker.exited;
    expect(readFileSync(join(path, "worker.mjs"), "utf8")).toBe("keep");
  } finally {
    worker.stop();
    rmSync(root, { recursive: true, force: true });
  }
});

// Give the real supervisor a non-cooperating process. These tests do not
// need a Bun installation or permission to execute an actual plugin.
it.skipIf(process.platform === "win32").each([
  { fault: "silent init", body: "exec /bin/sleep 15", timeout: true },
  { fault: "exited leader", body: "/bin/sleep 15 &\necho $! > ../child.pid\nexit 1", timeout: false },
])(
  "reclaims its process group after $fault",
  async ({ body, timeout }) => {
    const root = mkdtempSync(join(tmpdir(), "bun-process-supervisor-"));
    const binary = join(root, "worker");
    writeFileSync(binary, `#!/bin/sh\n${body}\n`, { mode: 0o700 });
    const stopped = vi.fn();
    const start = performance.now();
    const worker = new BunProcess({ binary, version: "1.4.2", root }, stopped);
    try {
      await expect(worker.ready).rejects.toThrow("outcome_unknown");
      await worker.exited;
      if (timeout) expect(performance.now() - start).toBeGreaterThanOrEqual(4900);
      else {
        const child = Number(readFileSync(join(root, "child.pid"), "utf8"));
        expect(child).toBeGreaterThan(1);
        await vi.waitFor(() => expect(() => process.kill(child, 0)).toThrow(/ESRCH/), { timeout: 2000 });
      }
      expect(stopped).toHaveBeenCalledTimes(1);
      expect(readdirSync(root).filter((file) => file.startsWith("worker-"))).toEqual([]);
    } finally {
      worker.stop();
      rmSync(root, { force: true, recursive: true });
    }
  },
  10000,
);
