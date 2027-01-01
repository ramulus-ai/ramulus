import { isUtf8 } from "node:buffer";
import { lstatSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { ChangeArea, TeamFileWrite } from "@ramulus/core";
import { readChanges, readDiff } from "../workspace/changes.ts";
import {
  FileAccessError,
  hashTextVersion,
  openWorkspaceFile,
  readWorkspaceTree,
  resolveInside,
  writeText,
} from "../workspace/files.ts";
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
      requireTeam(result.bytesRead === buf.length && !buf.includes(0) && isUtf8(buf), 413, "team_file_limit");
      return { entries: [], text: buf.toString("utf8"), size: buf.length, version: hashTextVersion(buf) };
    } finally {
      await fh.close();
    }
  } catch (err) {
    if (err instanceof TeamFault) throw err;
    throw new TeamFault(404);
  }
}

// Apply the same path, encoding and size rules as the reader. The personal
// writer handles version comparison, staging, mode preservation and replacement.
export async function writeTeamFile(root: string, input: TeamFileWrite, authorize: (commit: boolean) => void) {
  const { path, text, expectedVersion } = input;
  requireTeam(path.split("/").every(visible), 404);
  requireTeam(
    !text.includes("\0") && Buffer.byteLength(text) <= 262144 && Buffer.from(text).toString() === text,
    413,
    "team_file_limit",
  );
  const abs = join(root, path);
  try {
    const before = lstatSync(abs, { bigint: true });
    const current = await teamFiles(root, path);
    requireTeam(current.text !== null && current.version === expectedVersion, 409, "team_file_conflict");
    const saved = await writeText(root, path, text, expectedVersion, (target, prepared) => {
      requireTeam(target === abs && canonical(abs) === abs, 404);
      const st = lstatSync(abs, { bigint: true });
      requireTeam(st.isFile() && st.nlink === 1n, 404);
      requireTeam(
        st.dev === before.dev &&
          st.ino === before.ino &&
          st.ctimeNs === before.ctimeNs &&
          st.mtimeNs === before.mtimeNs,
        409,
        "team_file_conflict",
      );
      if (prepared)
        requireTeam(
          dirname(prepared) === dirname(abs) && canonical(prepared) === prepared && lstatSync(prepared).nlink === 1,
          404,
        );
      authorize(!!prepared);
    });
    return { version: saved.version, size: saved.size };
  } catch (error) {
    if (error instanceof TeamFault) throw error;
    if (error instanceof FileAccessError && error.status === 409) throw new TeamFault(409, "team_file_conflict");
    throw new TeamFault(404);
  }
}
