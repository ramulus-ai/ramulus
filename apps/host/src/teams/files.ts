import { lstat, readdir, realpath } from "node:fs/promises";
import { join } from "node:path";
import type { ChangeArea } from "@ramulus/core";
import { readChanges, readDiff } from "../workspace/changes.ts";
import { openWorkspaceFile, readWorkspaceTree, resolveInside } from "../workspace/files.ts";
import { requireTeam, TeamFault } from "./proofs.ts";
import { canonical } from "./workspaces.ts";

function visible(name: string) {
  return (
    name !== "" &&
    !name.startsWith(".") &&
    !/[\\/:\0]/.test(name) &&
    !/[ .]$/.test(name) &&
    !/^(?:node_modules|id_rsa|id_ed25519|credentials(?:\..*)?|secrets?(?:\..*)?)$|\.(?:key|pem|pfx|p12|env)$/i.test(
      name,
    )
  );
}
// Direct reads, search and Git share the same name and link rules.
async function regularFile(root: string, path: string) {
  const abs = join(root, path);
  const stat = await lstat(abs).catch(() => null);
  return stat?.isFile() && stat.nlink === 1 && (await realpath(abs).catch(() => null)) === abs;
}

async function filterFiles<T>(root: string, entries: T[], pathOf: (value: T) => string, signal: AbortSignal) {
  const allowed: T[] = [];
  for (let start = 0; start < entries.length; start += 32) {
    signal.throwIfAborted();
    const batch = entries.slice(start, start + 32);
    const checks = await Promise.all(batch.map((entry) => regularFile(root, pathOf(entry))));
    allowed.push(...batch.filter((_, index) => checks[index]));
  }
  return allowed;
}

export async function teamTree(root: string, signal: AbortSignal) {
  const { tree } = await readWorkspaceTree(root, {
    signal,
    maxFiles: 10000,
    maxDirectories: 2000,
    followLinks: false,
    include: (name, path) => visible(name) && path.length <= 2048,
  });
  tree.files = await filterFiles(root, tree.files, (path) => path, signal);
  return tree;
}

export async function teamChanges(root: string, signal: AbortSignal) {
  const { files, branch } = await readChanges(root, signal);
  const candidates = files.filter(({ path }) => path.length <= 2048 && path.split("/").every(visible));
  return { branch, files: await filterFiles(root, candidates, (entry) => entry.path, signal) };
}

export async function teamDiff(root: string, path: string, area: ChangeArea, signal: AbortSignal) {
  requireTeam(path.split("/").every(visible), 404);
  // A diff may include prior lines. Only allow current, readable text files,
  // never a directory pathspec, removed file, link or arbitrary Git object.
  requireTeam(await regularFile(root, path), 404);
  const before = await teamFiles(root, path);
  requireTeam(before.text !== null, 404);
  const diff = await readDiff(root, path, area, signal);
  requireTeam(await regularFile(root, path), 404);
  requireTeam(!diff.patch || Buffer.byteLength(diff.patch) <= 262144, 413, "team_file_limit");
  return diff;
}

export async function teamFiles(root: string, path: string) {
  try {
    requireTeam(!path || path.split("/").every(visible), 404);
    const target = await resolveInside(root, path);
    requireTeam(target.root === root && target.abs === join(root, path), 404);
    const before = await lstat(target.abs, { bigint: true });
    if (before.isDirectory()) {
      const entries = (await readdir(target.abs, { withFileTypes: true }))
        .filter((e) => visible(e.name) && (e.isDirectory() || e.isFile()))
        .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
        .slice(0, 1000)
        .map((e) => ({ name: e.name, directory: e.isDirectory() }));
      requireTeam(canonical(target.abs) === target.abs, 404);
      return { entries, text: null };
    }
    requireTeam(before.isFile() && before.nlink === 1n, 404);
    const { fh, abs } = await openWorkspaceFile(root, path);
    try {
      const st = await fh.stat({ bigint: true });
      requireTeam(
        abs === target.abs &&
          st.ino === before.ino &&
          st.dev === before.dev &&
          st.nlink === 1n &&
          canonical(abs) === abs,
        404,
      );
      requireTeam(st.size <= 262144n, 413, "team_file_limit");
      const buf = Buffer.alloc(Number(st.size));
      const result = await fh.read(buf, 0, buf.length, 0);
      requireTeam(result.bytesRead === buf.length && !buf.includes(0), 413, "team_file_limit");
      return { entries: [], text: buf.toString("utf8") };
    } finally {
      await fh.close();
    }
  } catch (err) {
    if (err instanceof TeamFault) throw err;
    throw new TeamFault(404);
  }
}
