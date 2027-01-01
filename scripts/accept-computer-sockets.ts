import { createHash } from "node:crypto";
import { lstatSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { dirname, join } from "node:path";

export function resolveIsolatedComputerSocketPaths(desktopDir: string): {
  socketPath: string;
  mediaSocketPath: string;
} {
  if (process.platform === "win32") {
    const hash = createHash("sha256").update(desktopDir).digest("hex").slice(0, 12);
    return {
      socketPath: `\\\\.\\pipe\\ramulus-computer-${hash}`,
      mediaSocketPath: `\\\\.\\pipe\\ramulus-computer-media-${hash}`,
    };
  }
  const directControl = join(desktopDir, "computer.sock");
  const directMedia = join(desktopDir, "computer-media.sock");
  if (Buffer.byteLength(directMedia, "utf8") <= 96) {
    return { socketPath: directControl, mediaSocketPath: directMedia };
  }
  // macOS sockaddr_un.sun_path limit is 104 bytes; use `/tmp` (independent of TMPDIR)
  // to match daemon-manager.ts & desktop/computer.ts across up and restart-host.
  const hash = createHash("sha256").update(desktopDir).digest("hex").slice(0, 12);
  return {
    socketPath: join("/tmp", `rc-${hash}.sock`),
    mediaSocketPath: join("/tmp", `rc-${hash}-m.sock`),
  };
}

// A long home path puts both Unix sockets outside the environment root. A
// forced group shutdown can leave either one behind. Only ECONNREFUSED proves
// a socket is stale. A timeout or permission error must leave it alone.
async function removeStaleComputerSocket(path: string, createdAt: number): Promise<void> {
  const before = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!before?.isSocket() || Number(before.uid) !== process.getuid?.() || before.ctimeMs < BigInt(createdAt)) return;
  const refused = await new Promise<boolean>((resolve) => {
    const socket = createConnection(path);
    const finish = (stale: boolean) => {
      socket.destroy();
      resolve(stale);
    };
    socket.once("connect", () => finish(false));
    socket.once("error", (error: NodeJS.ErrnoException) => finish(error.code === "ECONNREFUSED"));
    socket.setTimeout(500, () => finish(false));
  });
  if (!refused) return;
  // A restarted driver can replace an endpoint while the probe is in flight.
  const now = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (now?.isSocket() && now.dev === before.dev && now.ino === before.ino && now.ctimeNs === before.ctimeNs) {
    try {
      unlinkSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

export async function cleanupIsolatedComputerSockets(homeDir: string, createdAt: number): Promise<void> {
  if (process.platform === "win32" || !Number.isSafeInteger(createdAt) || createdAt <= 0) return;
  const paths = resolveIsolatedComputerSocketPaths(join(homeDir, "desktop"));
  if (dirname(paths.socketPath) !== "/tmp") return;
  await Promise.all(Object.values(paths).map((path) => removeStaleComputerSocket(path, createdAt)));
}
