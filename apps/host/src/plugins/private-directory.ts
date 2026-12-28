import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import {
  decodePluginJson,
  PluginDirectoryInfo,
  type PluginDirectoryPage,
  type PluginDirectorySelection,
  PluginSourcePath,
  pluginDirectorySource,
  pluginSingleSource,
  pluginSourceLimits,
  pluginSourceTitle,
} from "@ramulus/core";
import { z } from "zod";
import { digestOf } from "../application/plugins/build.ts";
import type { PluginDirectory } from "../application/plugins/directory-port.ts";

const config = PluginDirectoryInfo.extend({
  root: z
    .string()
    .min(1)
    .max(4096)
    .refine((s) => isAbsolute(s) && resolve(s) === s),
});
const hash = async (text: string) => digestOf(text);
const utf8 = new TextDecoder("utf8", { fatal: true, ignoreBOM: true });
const invalid = () => {
  throw Error("invalid_source");
};

async function checked(path: string, directory: boolean, max: number) {
  const before = await lstat(path, { bigint: true });
  if (
    (directory ? !before.isDirectory() : !before.isFile() || before.nlink !== 1n || before.size > max) ||
    (await realpath(path)) !== path
  )
    invalid();
  const same = (next: typeof before) =>
    next.dev === before.dev &&
    next.ino === before.ino &&
    next.ctimeNs === before.ctimeNs &&
    next.size === before.size &&
    next.nlink === before.nlink;
  return {
    size: Number(before.size),
    same,
    async check() {
      if (!same(await lstat(path, { bigint: true })) || (await realpath(path)) !== path) invalid();
    },
  };
}
async function readFile(path: string, max: number, signal: AbortSignal) {
  const canonical = await realpath(path).catch(() => invalid());
  signal.throwIfAborted();
  const stat = await checked(canonical, false, max);
  const file = await open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!stat.same(await file.stat({ bigint: true }))) invalid();
    const buf = Buffer.alloc(stat.size + 1);
    let total = 0;
    while (total < buf.length) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(buf, total, buf.length - total, total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total !== stat.size || !stat.same(await file.stat({ bigint: true }))) invalid();
    await stat.check();
    return { source: utf8.decode(buf.subarray(0, total)), check: stat.check };
  } finally {
    await file.close();
  }
}

/** Enumerate only the configured root. A stable slug survives conversion
 * from one file to a directory. Collisions make just that slug unavailable. */
async function candidates(root: string, signal: AbortSignal) {
  // macOS commonly exposes /var as a symlink to /private/var. Resolve the
  // configured root once, then perform all identity checks on the canonical
  // path. Nested symlinks still fail in checked(), so this only accepts the
  // harmless spelling alias for the configured root itself.
  const canonicalRoot = await realpath(root).catch(() => invalid());
  const stat = await checked(canonicalRoot, true, 0);
  const names = new Map<string, { path: string; folder: boolean } | null>();
  let count = 0;
  for await (const entry of await opendir(canonicalRoot)) {
    signal.throwIfAborted();
    if (++count > 4096) invalid();
    const folder = entry.isDirectory();
    const id = folder ? entry.name : entry.name.replace(/\.tsx?$/i, "");
    const key = id.toLowerCase();
    if (!pluginSourceTitle(key)) continue;
    if (names.has(key) || key !== id || (!folder && (!entry.isFile() || !/\.tsx?$/.test(entry.name))))
      names.set(key, null);
    else names.set(key, { path: entry.name, folder });
  }
  await stat.check();
  return names;
}
export function privateDirectory(input: z.infer<typeof config>): PluginDirectory {
  const { sourceId, name, root } = config.parse(input);
  return {
    sourceId,
    name,
    async list(after, signal) {
      const all = await candidates(root, signal);
      const ids = [...all.keys()].filter((id) => all.get(id) && (!after || id > after)).sort();
      const entries = ids.slice(0, 32).map((id) => ({ id, folder: all.get(id)?.folder ?? false }));
      const page: PluginDirectoryPage = { sourceId, name, entries };
      if (ids.length > 32) page.next = ids[31];
      return page;
    },
    async read(selection: PluginDirectorySelection, signal) {
      if (selection.sourceId !== sourceId) throw Error("scope_changed");
      const item = (await candidates(root, signal)).get(selection.id);
      if (!item) throw Error("source_ref_invalid");
      const canonicalRoot = await realpath(root).catch(() => invalid());
      const base = join(canonicalRoot, item.path);
      if (!item.folder) {
        const { source } = await readFile(base, pluginSourceLimits.fileBytes, signal);
        return pluginSingleSource(item.path, source, hash);
      }
      const files: { path: string; source: string }[] = [];
      const checks: (() => Promise<void>)[] = [];
      let remaining = pluginSourceLimits.bytes;
      async function collect(relative: string) {
        signal.throwIfAborted();
        if (relative.length > 256 || relative.split("/").length > 13 || checks.length > 416) invalid();
        const dir = join(base, relative);
        const stat = await checked(dir, true, 0);
        checks.push(stat.check);
        let empty = true;
        for await (const e of await opendir(dir)) {
          signal.throwIfAborted();
          empty = false;
          const path = relative ? [relative, e.name].join("/") : e.name;
          if (e.isDirectory()) {
            await collect(path);
            continue;
          }
          if (!e.isFile() || files.length >= pluginSourceLimits.files || !PluginSourcePath.safeParse(path).success)
            invalid();
          const file = await readFile(join(base, path), Math.min(remaining, pluginSourceLimits.fileBytes), signal);
          remaining -= Buffer.byteLength(file.source);
          checks.push(file.check);
          files.push({ path, source: file.source });
        }
        if (empty) invalid();
      }
      await collect("");
      for (const check of checks) {
        signal.throwIfAborted();
        await check();
      }
      return pluginDirectorySource(selection.id, files, hash);
    },
  };
}
export async function readDirectoryConfig(path: string) {
  const { source } = await readFile(path, 8192, AbortSignal.timeout(2000));
  return privateDirectory(decodePluginJson(source, config, 8192));
}
