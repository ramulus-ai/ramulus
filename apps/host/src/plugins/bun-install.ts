import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { resolveRamulusPaths } from "@ramulus/host-service/paths";
import { unzipSync } from "fflate";
import { systemDirectory, systemRoot } from "./bun-windows.ts";
import { pluginNode } from "./darwin-sandbox.ts";
import { readBytes } from "./github-source.ts";

// Match the official oven-sh/bun release archive, then its single executable.
// Use the baseline x64 builds so older processors do not require AVX2.
const version = "1.4.2";
function pin(
  platform: string,
  arch: string,
  stem: string,
  bytes: number,
  digest: string,
  archiveBytes: number,
  archiveDigest: string,
) {
  const binary = platform === "win32" ? "bun.exe" : "bun";
  return Object.freeze({
    platform,
    arch,
    version,
    binary,
    bytes,
    digest,
    archiveBytes,
    archiveDigest,
    team: platform === "darwin" ? "7FRXF46ZSN" : "",
    entry: `${stem}/${binary}`,
    url: `https://github.com/oven-sh/bun/releases/download/bun-v${version}/${stem}.zip`,
  });
}
const releases = [
  pin(
    "darwin",
    "arm64",
    "bun-darwin-aarch64",
    61884464,
    "35d20dd0263e5c950194434b925454fdfa9ba6e4467da960410fa05b08a7a5b5",
    25377591,
    "90987a3a16d7db556d886ac3d551e7b6d3edf0a1cf43acaed622e8676be1d12f",
  ),
  pin(
    "darwin",
    "x64",
    "bun-darwin-x64-baseline",
    69333264,
    "2fa513af22ac59e03aae640cad302e73cb1ddb0f6398501e2ddccf7dcd613596",
    28440543,
    "bad5bbd6cf14d0980d115f5954c9ff904df619d5e994d2da1ffccd3f316300b0",
  ),
  pin(
    "linux",
    "arm64",
    "bun-linux-aarch64",
    79420872,
    "616f267a34278ff5ac282df37ffdfba1d7141f4f6926bca99af2cd6ef3ad32b1",
    36602920,
    "54328bbc2d9c8e0c9f892c544d66c57a83b84139e34909e5ee81758f1ac8fda7",
  ),
  pin(
    "linux",
    "x64",
    "bun-linux-x64-baseline",
    79500640,
    "a83d263767d839e4d2649ca8e35d07159c7afc99afdc96d731ced29e056dda0c",
    36646949,
    "c678040f14fe0440eb839d37cbd0ce4c051a32da72806ac97de6a6aab6bf728f",
  ),
  pin(
    "win32",
    "x64",
    "bun-windows-x64-baseline",
    86096984,
    "15277c59ccd6c6c20f8dc9716c2b59c1776320d606b6a8658f70be8799519ca4",
    39807490,
    "78c221c2376f79731ccf4e4af0b3bb46d81fefa3296c5abee09ad8a1b21e68c6",
  ),
];
export function getBunRelease(platform: string, arch: string) {
  return releases.find((target) => target.platform === platform && target.arch === arch);
}

// A built-in-only Host must still load on unsupported targets.
export const release =
  getBunRelease(process.platform, process.arch) ?? pin(process.platform, process.arch, "", 0, "", 0, "");
let glibc: boolean | undefined;
const supported = () => {
  if (!release.digest) throw Error("isolation_unavailable");
  if (process.platform === "linux") {
    glibc ??= Boolean(
      (process.report?.getReport() as { header?: { glibcVersionRuntime?: string } })?.header?.glibcVersionRuntime,
    );
    if (!glibc) throw Error("isolation_unavailable");
  }
};
export const cacheRoot = () => join(resolveRamulusPaths(process.env).runtimesDir, "plugin-bun");
export const localBun = () => join(homedir(), ".bun", "bin", release.binary);
export const bundledBun = (node = pluginNode()) => join(dirname(node), release.binary);

export async function bunPrincipal() {
  if (process.platform !== "win32") return userInfo().uid;
  // Windows returns uid -1 for every account. Bind consent to the token SID.
  const { stdout } = await promisify(execFile)(join(systemDirectory, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], {
    env: { SystemRoot: systemRoot },
    windowsHide: true,
    timeout: 3000,
    maxBuffer: 4096,
  });
  const sid = /,"(S-1-\d+(?:-\d+)+)"$/.exec(stdout.trim())?.[1];
  if (!sid || sid.length > 128) throw Error("isolation_unavailable");
  return sid;
}

export async function verify(binary: string) {
  supported();
  const file = await lstat(binary);
  if (
    !file.isFile() ||
    file.size !== release.bytes ||
    (process.platform !== "win32" && (file.mode & 0o022 || !(file.mode & 0o100)))
  )
    throw Error("isolation_unavailable");
  const hash = createHash("sha256");
  for await (const bytes of createReadStream(binary)) hash.update(bytes);
  if (hash.digest("hex") !== release.digest) throw Error("digest_mismatch");
  if (process.platform === "darwin")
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
  const signal = AbortSignal.timeout(240000);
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
  const name = release.entry;
  const files = unzipSync(archive, { filter: (entry) => entry.name === name && entry.originalSize === release.bytes });
  const file = files[name];
  if (file?.length !== release.bytes) throw Error("digest_mismatch");
  return file;
}

export async function cachedBun(root: string) {
  const binary = join(root, release.digest, release.binary);
  await verify(binary);
  return binary;
}

/** The operator can explicitly import a pinned binary or the official release zip.
 * The startup path only seeds a missing cache from the fixed local binary. */
export async function installBun(root: string, from: string, request: typeof fetch = fetch) {
  supported();
  if (from !== "download" && !isAbsolute(from)) throw Error("invalid_source");
  const directory = join(root, release.digest);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || (process.platform !== "win32" && (info.uid !== process.getuid?.() || info.mode & 0o022)))
    throw Error("invalid_source");
  const stage = await mkdtemp(join(directory, ".preparing-"));
  const binary = join(stage, release.binary);
  const mode = process.platform === "win32" ? 0o600 : 0o500;
  try {
    if (from === "download") {
      await writeFile(binary, unpack(await download(request)), { flag: "wx", mode });
    } else {
      const file = await lstat(from);
      if (!file.isFile()) throw Error("invalid_source");
      if (file.size === release.archiveBytes)
        await writeFile(binary, unpack(await readFile(from)), { flag: "wx", mode });
      else if (file.size === release.bytes) await copyFile(from, binary);
      else throw Error("digest_mismatch");
    }
    await chmod(binary, mode);
    await verify(binary);
    const destination = join(directory, release.binary);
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
