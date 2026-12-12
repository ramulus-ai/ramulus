import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createHostComputerDaemonManager,
  DESKTOP_COMPUTER_OWNER_PID_FILE,
  resolveCanonicalComputerSocketPaths,
} from "./daemon-manager.ts";

describe.skipIf(process.platform === "win32")("HostComputerDaemonManager", () => {
  let dir: string;
  let desktopDir: string;
  let binary: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "ramulus-host-comp-"));
    desktopDir = join(dir, "desktop");
    binary = join(dir, "ramulus-computer");
    await writeFile(
      binary,
      `#!${process.execPath}
const net = require("node:net");
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "stop") process.exit(0);
const sockIdx = args.indexOf("--socket");
const sock = sockIdx >= 0 ? args[sockIdx + 1] : null;
if (!sock) process.exit(1);
try { fs.unlinkSync(sock); } catch {}
const server = net.createServer((c) => c.end());
server.listen(sock);
const shutdown = () => {
  server.close(() => {
    try { fs.unlinkSync(sock); } catch {}
    process.exit(0);
  });
};
process.stdin.resume();
process.stdin.on("end", shutdown);
process.on("SIGTERM", shutdown);
`,
      { mode: 0o700 },
    );
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  });

  it("spawns a fallback embedded daemon on the canonical socket when Desktop is absent and cleans up on stop", async () => {
    const manager = createHostComputerDaemonManager({
      home: dir,
      desktopDir,
      env: { RAMULUS_COMPUTER_BIN: binary },
    });
    const expected = resolveCanonicalComputerSocketPaths(desktopDir);
    expect(manager.socketPath).toBe(expected.socketPath);
    expect(manager.isOwnedByHost()).toBe(false);

    try {
      const ok = await manager.ensureRunning();
      expect(ok).toBe(true);
      expect(manager.isOwnedByHost()).toBe(true);
    } finally {
      await manager.stop(2_000);
      await rm(manager.socketPath, { force: true });
      await rm(manager.mediaSocketPath, { force: true });
    }
    expect(manager.isOwnedByHost()).toBe(false);
  });

  it("yields ownership without spawning when a live Desktop owner PID marker is present", async () => {
    await import("node:fs/promises").then((fs) => fs.mkdir(desktopDir, { recursive: true }));
    await writeFile(join(desktopDir, DESKTOP_COMPUTER_OWNER_PID_FILE), `${process.pid}\n`);

    const manager = createHostComputerDaemonManager({
      home: dir,
      desktopDir,
      env: { RAMULUS_COMPUTER_BIN: binary },
    });
    const ok = await manager.ensureRunning(AbortSignal.timeout(250));
    expect(ok).toBe(false);
    expect(manager.isOwnedByHost()).toBe(false);
    await manager.stop();
  });

  it("reuses an already-listening socket without spawning a duplicate daemon", async () => {
    const paths = resolveCanonicalComputerSocketPaths(desktopDir);
    await import("node:fs/promises").then((fs) => fs.mkdir(desktopDir, { recursive: true }));
    const existing = createServer((c) => c.end());
    await new Promise<void>((resolve) => existing.listen(paths.socketPath, resolve));
    try {
      const manager = createHostComputerDaemonManager({
        home: dir,
        desktopDir,
        env: { RAMULUS_COMPUTER_BIN: binary },
      });
      const ok = await manager.ensureRunning();
      expect(ok).toBe(true);
      expect(manager.isOwnedByHost()).toBe(false);
      await manager.stop();
    } finally {
      await new Promise<void>((resolve) => existing.close(() => resolve()));
      await rm(paths.socketPath, { force: true });
    }
  });

  it("keeps Unix computer socket paths within macOS sun_path budget (<= 96 bytes) even under long desktopDir and TMPDIR", () => {
    const prevTmp = process.env.TMPDIR;
    process.env.TMPDIR = "/var/tmp/ramulus-dev/verification/super-long-nested-temp-directory-name-for-socket/tmp";
    try {
      const longDesktopDir = "/var/tmp/ramulus-dev/verification/super-long-nested-home-directory-for-socket/desktop";
      const paths = resolveCanonicalComputerSocketPaths(longDesktopDir, "darwin");
      expect(Buffer.byteLength(paths.socketPath, "utf8")).toBeLessThanOrEqual(96);
      expect(Buffer.byteLength(paths.mediaSocketPath, "utf8")).toBeLessThanOrEqual(96);
      expect(paths.mediaSocketPath.startsWith("/tmp/rc-")).toBe(true);
    } finally {
      if (prevTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmp;
    }
  });

  it("handles concurrent stop() during ensureRunning() without leaking an orphan daemon", async () => {
    const manager = createHostComputerDaemonManager({
      home: dir,
      desktopDir,
      env: { RAMULUS_COMPUTER_BIN: binary },
    });
    const startPromise = manager.ensureRunning();
    const stopPromise = manager.stop(2_000);
    await Promise.all([startPromise, stopPromise]);
    expect(manager.isOwnedByHost()).toBe(false);
    await rm(manager.socketPath, { force: true });
    await rm(manager.mediaSocketPath, { force: true });
  });
});
