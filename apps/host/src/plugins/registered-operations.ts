import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, realpath, rm, writeFile } from "node:fs/promises";
import { request as http } from "node:http";
import { request as https } from "node:https";
import { isIPv4 } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { decodePluginJson, PluginDigest, PluginLocalId, type PluginOperation } from "@ramulus/core";
import { z } from "zod";
import type { RegisteredOperations } from "../application/plugins/operations.ts";

const inspect = promisify(execFile);
async function verifyExecutable(path: string, bytes: Buffer) {
  // Staging verified bytes protects against path replacement but does not
  // transfer OS metadata. Reject quarantined downloads and script wrappers
  // before copying, and require an intact native signature.
  if (
    process.platform !== "darwin" ||
    bytes.length < 32 ||
    ![0xcffaedfe, 0xcafebabe, 0xcafebabf].includes(bytes.readUInt32BE())
  )
    changed();
  const opts = { env: {}, timeout: 3000, maxBuffer: 16384 };
  const { stdout } = await inspect("/usr/bin/xattr", [path], opts);
  if (stdout.split("\n").includes("com.apple.quarantine")) changed();
  await inspect("/usr/bin/codesign", ["--verify", "--strict", path], opts);
}

const plain = z
  .string()
  .min(1)
  .refine((v) => !/[\p{Cc}\p{Cf}]/u.test(v));
const absolute = plain.max(4096).refine((v) => isAbsolute(v) && resolve(v) === v);
const target = { id: PluginLocalId, directory: absolute };
const config = z.strictObject({
  operations: z
    .array(
      z.discriminatedUnion("kind", [
        z.strictObject({
          ...target,
          kind: z.literal("program"),
          program: absolute,
          sha256: PluginDigest,
          args: z.array(plain.max(256)).max(16),
        }),
        z.strictObject({ ...target, kind: z.literal("health"), url: plain.max(1024).refine(internal) }),
      ]),
    )
    .min(1)
    .max(32),
});

function internal(value: string) {
  try {
    const url = new URL(value);
    if (
      url.href !== value ||
      !isIPv4(url.hostname) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !/^\/[a-zA-Z0-9_./-]*$/.test(url.pathname)
    )
      return false;
    const [a, b = 0] = url.hostname.split(".").map(Number);
    if (a === 127) return url.protocol === "http:" || url.protocol === "https:";
    return url.protocol === "https:" && (a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31));
  } catch {
    return false;
  }
}

const hash = (value: Buffer) => createHash("sha256").update(value).digest("hex");
const changed = (): never => {
  throw Error("scope_changed");
};
async function read(path: string, max: number, executable = false) {
  if ((await realpath(path)) !== path) changed();
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      !stat.size ||
      stat.size > max ||
      stat.mode & 0o022 ||
      (stat.uid !== 0 && stat.uid !== userInfo().uid) ||
      (executable && (!(stat.mode & 0o111) || stat.mode & 0o6000))
    )
      changed();
    const bytes = Buffer.alloc(stat.size);
    let n = 0;
    while (n < stat.size) {
      const { bytesRead } = await handle.read(bytes, n, stat.size - n, n);
      if (!bytesRead) changed();
      n += bytesRead;
    }
    if (executable) await verifyExecutable(path, bytes);
    const after = await lstat(path);
    if (after.dev !== stat.dev || after.ino !== stat.ino || after.ctimeMs !== stat.ctimeMs || after.size !== stat.size)
      changed();
    return bytes;
  } finally {
    await handle.close();
  }
}

async function probe(address: string, signal: AbortSignal) {
  const url = new URL(address);
  return new Promise<boolean>((resolve, reject) => {
    // No proxy, cookies, credentials, DNS, redirects, request body or response data.
    const request = (url.protocol === "https:" ? https : http)(
      url,
      {
        agent: false,
        method: "HEAD",
        signal,
        maxHeaderSize: 8192,
      },
      (response) => {
        const status = response.statusCode ?? 0;
        response.destroy();
        resolve(status >= 200 && status < 300);
      },
    );
    request.once("error", reject);
    request.end();
  });
}

function launch(path: string, args: string[], cwd: string, signal: AbortSignal) {
  return new Promise<boolean>((resolve, reject) => {
    const child = spawn(path, args, { cwd, env: {}, shell: false, stdio: "ignore", detached: true });
    const stop = () => {
      if (child.pid)
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
    };
    const finish = () => signal.removeEventListener("abort", stop);

    child.once("error", (error) => {
      finish();
      reject(error);
    });
    child.once("close", (code) => {
      finish();
      // A standalone check cannot leave background work in its process group.
      // A detached descendant can still escape, so this is not a sandbox.
      if (child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
            reject(Error("interrupted"));
            return;
          }
        }
      }
      if (signal.aborted || code === null) reject(Error("interrupted"));
      else resolve(code === 0);
    });
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
}

export async function readOperations(path: string): Promise<RegisteredOperations> {
  if (!absolute.safeParse(path).success) changed();
  const original = await read(path, 65536);
  const { operations } = decodePluginJson(new TextDecoder("utf-8", { fatal: true }).decode(original), config, 65536);
  const roots = new Map<string, string>();
  const rootIdentity = async (directory: string) => {
    const stat = await lstat(directory, { bigint: true });
    if (!stat.isDirectory() || (await realpath(directory)) !== directory) changed();
    return JSON.stringify([String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]);
  };
  const registered = new Map<string, PluginOperation>();
  const key = (directory: string, id: string) => JSON.stringify([directory, id]);
  for (const { directory, id, ...target } of operations) {
    if (registered.has(key(directory, id)) || path.startsWith(directory + sep) || directory === sep) changed();
    if (!roots.has(directory)) roots.set(directory, await rootIdentity(directory));
    if (target.kind === "program") {
      if (operations.some((entry) => target.program.startsWith(entry.directory + sep))) changed();
      if (hash(await read(target.program, 32 * 1024 * 1024, true)) !== target.sha256) changed();
      registered.set(key(directory, id), { ...target, principal: String(userInfo().uid) });
    } else registered.set(key(directory, id), target);
  }
  return {
    lookup: (directory, id) => registered.get(key(directory, id)),
    async run(directory, id, cancel, dispatch) {
      const target = registered.get(key(directory, id));
      if (!target) return changed();
      const signal = AbortSignal.any([cancel, AbortSignal.timeout(10000)]);
      const check = async () => {
        if (!(await read(path, 65536)).equals(original) || (await rootIdentity(directory)) !== roots.get(directory))
          changed();
        signal.throwIfAborted();
        dispatch();
      };
      if (target.kind === "health") {
        await check();
        return probe(target.url, signal);
      }
      // Execute only the reviewed bytes. A path swap after the check cannot
      // replace the image. This opt-in adapter is for standalone executables.
      const image = await read(target.program, 32 * 1024 * 1024, true);
      if (hash(image) !== target.sha256) changed();
      const staging = await mkdtemp(join(tmpdir(), "ramulus-operation-"));
      try {
        const executable = join(staging, "run");
        await writeFile(executable, image, { flag: "wx", mode: 0o500 });
        await check();
        return await launch(executable, target.args, directory, signal);
      } finally {
        await rm(staging, { recursive: true, force: true });
      }
    },
  };
}
