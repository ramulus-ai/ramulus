import { lstatSync, realpathSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { reject } from "../application/plugins/context.ts";
import type { PluginFileOperations } from "../application/plugins/ports.ts";
import {
  readText,
  readWorkspaceTree,
  resolveMutationTarget,
  resolveWorkspaceDirectory,
  writeText,
} from "../workspace/files.ts";

function checkPath(rel: string) {
  if (rel.split("/").some((part) => part.toLowerCase() === ".git")) reject("scope_changed");
}

async function resolveTarget(root: string, rel: string) {
  checkPath(rel);
  const target = await resolveMutationTarget(root, rel);
  if (target.root !== root || target.rel !== rel) reject("scope_changed");
  let parent = dirname(target.abs);
  while (parent !== root) {
    const st = lstatSync(parent, { throwIfNoEntry: false });
    if (st && !st.isDirectory()) reject("scope_changed");
    parent = dirname(parent);
  }
  return target;
}

function identity(path: string) {
  const st = lstatSync(path, { bigint: true });
  if (st.isSymbolicLink() || (!st.isDirectory() && (!st.isFile() || st.nlink !== 1n))) reject("scope_changed");
  return [st.dev, st.ino, st.ctimeNs, st.mtimeNs, st.size].join("/");
}

/** Keep the final scope and version checks next to each filesystem effect.
 * Directory deletion uses rmdir, so a racing child can never be removed. */
export const pluginFileOperations: PluginFileOperations = {
  async resolveWorkspaceDirectory(root, rel = "") {
    checkPath(rel);
    const selected = await resolveWorkspaceDirectory(root, rel);
    if (selected.abs !== join(selected.root, rel) || selected.rel !== rel) reject("scope_changed");
    return selected;
  },
  resolveMutationTarget: resolveTarget,
  readWorkspaceTree,
  readText,
  lstat: async (path) =>
    lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    }),
  readDirectory: async (path) => readdir(path),
  async applyWorkspaceChange(root, change, check) {
    const { abs } = await resolveTarget(root, change.path);
    const vacant = (path: string) => {
      if (realpathSync.native(dirname(path)) !== dirname(path) || lstatSync(path, { throwIfNoEntry: false }))
        reject("scope_changed");
    };
    if (change.type === "create") {
      vacant(abs);
      check();
      if (change.after === undefined) await mkdir(abs);
      else await writeFile(abs, change.after, { flag: "wx" });
      return;
    }
    const before = identity(abs);
    const st = await lstat(abs);
    if (st.isDirectory()) {
      if (
        (change.beforeVersion && change.beforeVersion !== `stat:${st.size}:${Math.trunc(st.mtimeMs)}`) ||
        (await readdir(abs)).length
      )
        reject("scope_changed");
    } else if (
      !st.isFile() ||
      !change.beforeVersion ||
      (await readText(root, change.path)).version !== change.beforeVersion
    )
      reject("scope_changed");
    const authorize = (target: string) => {
      if (target !== abs || realpathSync.native(abs) !== abs || before !== identity(abs)) reject("scope_changed");
      check();
    };
    if (change.type === "replace") {
      if (!st.isFile() || change.after === undefined) reject("scope_changed");
      await writeText(root, change.path, change.after, change.beforeVersion, authorize);
    } else if (change.type === "rename") {
      if (!change.to) reject("scope_changed");
      const dest = await resolveTarget(root, change.to);
      vacant(dest.abs);
      authorize(abs);
      renameSync(abs, dest.abs);
    } else {
      authorize(abs);
      if (st.isDirectory()) rmdirSync(abs);
      else unlinkSync(abs);
    }
  },
};
