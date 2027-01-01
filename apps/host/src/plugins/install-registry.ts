import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { decodeRegistry, pluginBundleBytes, pluginRegistryLimit, pluginRepository } from "@ramulus/core";
import { digestOf } from "../application/plugins/build.ts";
import { readBytes } from "./github-source.ts";
import { verifyRegistryBundle } from "./registry.ts";
import { bundledRegistryDigest, bundledRegistryIndex, communityDistribution } from "./registry-release.ts";

async function regular(path: string, max: number) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > max) throw Error("invalid_source");
  const data = await readFile(path);
  if (data.length > max) throw Error("quota_exceeded");
  return new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(data);
}

/** Only copy files named by the product pin. Switch a whole generation with
 * one rename. Never invalidate an older Host reading its own pinned tree. */
export async function installRegistry(input: string, root: string, pin: string) {
  const index = await regular(join(input, "registry.json"), pluginRegistryLimit);
  if (digestOf(index) !== pin) throw Error("digest_mismatch");
  const registry = decodeRegistry(index);
  if (registry.entries.length && !(await lstat(join(input, "sources"))).isDirectory()) throw Error("invalid_source");
  await mkdir(root, { recursive: true });
  const pending = await mkdtemp(join(root, ".staging-"));
  const dest = join(root, pin);
  try {
    await mkdir(join(pending, "sources"));
    for (const entry of registry.entries) {
      const path = join("sources", `${entry.bundleDigest}.json`);
      const raw = await regular(join(input, path), pluginBundleBytes);
      await verifyRegistryBundle(raw, entry);
      await writeFile(join(pending, path), raw, { flag: "wx" });
    }
    await writeFile(join(pending, "registry.json"), index, { flag: "wx" });
    try {
      await rename(pending, dest);
    } catch (error) {
      if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      if (
        !(await lstat(dest)).isDirectory() ||
        !(await lstat(join(dest, "sources"))).isDirectory() ||
        (await regular(join(dest, "registry.json"), pluginRegistryLimit)) !== index
      )
        throw Error("digest_mismatch");
      for (const entry of registry.entries) {
        const path = join(dest, "sources", `${entry.bundleDigest}.json`);
        await verifyRegistryBundle(await regular(path, pluginBundleBytes), entry);
      }
    }
    return registry.entries.length;
  } finally {
    await rm(pending, { recursive: true, force: true });
  }
}

/** Explicit build step for qualified distributions. No mutable branch,
 * user token, package manager or plugin execution is involved. */
export async function installCommunityRegistry(root: string, request: typeof fetch = fetch) {
  if (digestOf(bundledRegistryIndex) !== bundledRegistryDigest) throw Error("digest_mismatch");
  const { entries } = decodeRegistry(bundledRegistryIndex);
  const signal = AbortSignal.timeout(90000);
  await mkdir(root, { recursive: true });
  const staging = await mkdtemp(join(root, ".community-"));
  try {
    await mkdir(join(staging, "sources"));
    await writeFile(join(staging, "registry.json"), bundledRegistryIndex, { flag: "wx" });
    for (const entry of entries) {
      const file = `sources/${entry.bundleDigest}.json`;
      const response = await request(
        `https://raw.githubusercontent.com/${pluginRepository}/${communityDistribution}/${file}`,
        {
          signal,
          redirect: "error",
          credentials: "omit",
          referrerPolicy: "no-referrer",
        },
      );
      await writeFile(join(staging, file), await readBytes(response, pluginBundleBytes), { flag: "wx" });
    }
    return await installRegistry(staging, root, bundledRegistryDigest);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

type SnapshotArguments = {
  input: string;
  root: string;
  pin?: string;
};

function option(args: readonly string[], name: string) {
  const prefix = `--${name}=`;
  const matches = args.filter((arg) => arg.startsWith(prefix));
  if (matches.length > 1) throw Error("usage");
  const value = matches[0]?.slice(prefix.length);
  if (value === "") throw Error("usage");
  return value;
}

export function parseSnapshotArgs(argv: readonly string[]): SnapshotArguments {
  const allowed = new Set(["root", "pin"]);
  const seen = new Set<string>();
  for (const arg of argv) {
    if (!arg.startsWith("--")) continue;
    const name = arg.slice(2).split("=", 1)[0] ?? "";
    if (!allowed.has(name) || seen.has(name) || !arg.includes("=")) throw Error("usage");
    seen.add(name);
  }
  const positional = argv.filter((arg) => !arg.startsWith("--"));
  const input = positional.length === 1 ? positional[0] : undefined;
  if (!input) throw Error("usage");
  const pin = option(argv, "pin");
  if (pin !== undefined && !/^[a-f0-9]{64}$/.test(pin)) throw Error("invalid_pin");
  const root = option(argv, "root");
  return {
    input: resolve(input),
    root: root ? resolve(root) : defaultRegistryRoot(),
    ...(pin ? { pin } : {}),
  };
}

export function defaultRegistryRoot() {
  return fileURLToPath(new URL("../../../../dist/plugin-registry/", import.meta.url));
}

async function resolveSnapshotPin(input: string, expected?: string) {
  const index = await regular(join(input, "registry.json"), pluginRegistryLimit);
  const pin = digestOf(index);
  if (expected && expected !== pin) throw Error("digest_mismatch");
  return pin;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const argv = process.argv.slice(2);
    if (argv[0] === "--community") {
      if (argv.length > 2 || (argv.length === 2 && !argv[1]?.startsWith("--root="))) throw Error("usage");
      const output = option(argv, "root");
      const root = output ? resolve(output) : defaultRegistryRoot();
      const count = await installCommunityRegistry(root);
      console.log(JSON.stringify({ count, digest: bundledRegistryDigest, root }));
    } else {
      const args = parseSnapshotArgs(argv);
      const pin = await resolveSnapshotPin(args.input, args.pin);
      const count = await installRegistry(args.input, args.root, pin);
      console.log(JSON.stringify({ count, digest: pin, root: args.root }));
    }
  } catch (error) {
    console.error(JSON.stringify({ error: error instanceof Error ? error.message : "invalid_snapshot" }));
    process.exitCode = 2;
  }
}
