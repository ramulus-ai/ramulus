import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { resolveRamulusPaths } from "@ramulus/host-service/paths";
import { unzipSync } from "fflate";
import { readBytes } from "./github-source.ts";

// Only private plugin builds import the installer. The release pin never comes
// from a plugin, workspace, registry, environment override, or a mutable tag.
export const release = Object.freeze({
  platform: "darwin",
  arch: "arm64",
  version: "1.4.2",
  team: "7FRXF46ZSN",
  bytes: 61884464,
  digest: "35d20dd0263e5c950194434b925454fdfa9ba6e4467da960410fa05b08a7a5b5",
  archiveBytes: 25377591,
  archiveDigest: "90987a3a16d7db556d886ac3d551e7b6d3edf0a1cf43acaed622e8676be1d12f",
  url: "https://github.com/oven-sh/bun/releases/download/bun-v1.4.2/bun-darwin-aarch64.zip",
});
const supported = () => {
  if (process.platform !== release.platform || process.arch !== release.arch) throw Error("isolation_unavailable");
};
export const cacheRoot = () => join(resolveRamulusPaths(process.env).runtimesDir, "plugin-bun");
export const localBun = () => join(homedir(), ".bun", "bin", "bun");

export async function verify(binary: string) {
  supported();
  const file = await lstat(binary);
  if (!file.isFile() || file.size !== release.bytes || file.mode & 0o022 || !(file.mode & 0o100))
    throw Error("isolation_unavailable");
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(binary)) hash.update(bytes);
  if (hash.digest("hex") !== release.digest) throw Error("digest_mismatch");
  await promisify(execFile)(
    "/usr/bin/codesign",
    [
      "--verify",
      "--strict",
      "-R",
      `=anchor apple generic and certificate leaf[subject.OU] = "${release.team}"`,
      binary,
    ],
    { timeout: 5000, env: {} },
  );
  return file.size;
}

async function download(request: typeof fetch) {
  const signal = AbortSignal.timeout(90000);
  const init = { signal, redirect: "manual", credentials: "omit", referrerPolicy: "no-referrer" } as const;
  let response = await request(release.url, init);
  if (response.status === 302) {
    await response.body?.cancel();
    const location = new URL(response.headers.get("location") ?? "");
    if (
      location.origin !== "https://release-assets.githubusercontent.com" ||
      location.username ||
      location.password ||
      location.hash
    )
      throw Error("invalid_source");
    response = await request(location, init);
  }
  return readBytes(response, release.archiveBytes);
}

function unpack(archive: Uint8Array) {
  // Check the exact archive before parsing it. Only one known file is extracted, in memory.
  if (
    archive.byteLength !== release.archiveBytes ||
    createHash("sha256").update(archive).digest("hex") !== release.archiveDigest
  )
    throw Error("digest_mismatch");
  const name = "bun-darwin-aarch64/bun";
  const files = unzipSync(archive, { filter: (entry) => entry.name === name && entry.originalSize === release.bytes });
  const file = files[name];
  if (file?.length !== release.bytes) throw Error("digest_mismatch");
  return file;
}

export async function cachedBun(root: string) {
  const binary = join(root, release.digest, "bun");
  await verify(binary);
  return binary;
}

/** The operator can explicitly import a signed binary or the official release zip.
 * The startup path only seeds a missing cache from the fixed local binary. */
export async function installBun(root: string, from: string, request: typeof fetch = fetch) {
  supported();
  if (from !== "download" && !isAbsolute(from)) throw Error("invalid_source");
  const directory = join(root, release.digest);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || info.mode & 0o022) throw Error("invalid_source");
  const stage = await mkdtemp(join(directory, ".preparing-"));
  const binary = join(stage, "bun");
  try {
    if (from === "download") {
      await writeFile(binary, unpack(await download(request)), { flag: "wx", mode: 0o500 });
    } else {
      const file = await lstat(from);
      if (!file.isFile()) throw Error("invalid_source");
      if (file.size === release.archiveBytes)
        await writeFile(binary, unpack(await readFile(from)), { flag: "wx", mode: 0o500 });
      else if (file.size === release.bytes) await copyFile(from, binary);
      else throw Error("digest_mismatch");
    }
    await chmod(binary, 0o500);
    await verify(binary);
    const destination = join(directory, "bun");
    await rename(binary, destination);
    return destination;
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

export async function resolveBun(mode: "start" | "doctor", root = cacheRoot(), local = localBun()) {
  supported();
  try {
    return await cachedBun(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (mode === "start") return installBun(root, local);
  await verify(local);
  return local;
}
