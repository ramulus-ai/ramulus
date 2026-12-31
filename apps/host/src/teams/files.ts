import { realpathSync, statSync } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import type { Repo } from "../storage/repo.ts";
import { openWorkspaceFile, resolveInside } from "../workspace/files.ts";
import { requireTeam, TeamFault } from "./proofs.ts";

function canonical(path: string) {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}
function inside(root: string, child: string) {
  const r = relative(root, child);
  return !r || (!r.startsWith(`..${sep}`) && r !== ".." && !r.includes(":"));
}
export function teamSpaces(repo: Repo, hostId: string, dataDir: string, personalDir: string) {
  const projects = new Set(
    repo
      .projects()
      .filter((p) => !p.personal)
      .map((p) => p.id),
  );
  const home = canonical(homedir());
  const all = repo.workspaces().map((w) => ({ ...w, root: canonical(w.path) }));
  const excluded = [
    dataDir,
    personalDir,
    ...all.filter((w) => w.role || !projects.has(w.projectId)).map((w) => w.path),
  ].map((p) => canonical(p) ?? p);
  return all.flatMap((w) => {
    if (w.hostId !== hostId || w.archived || w.unavailable || w.role || !projects.has(w.projectId)) return [];
    const path = w.root;
    if (
      !path ||
      path === dirname(path) ||
      (home && inside(path, home)) ||
      excluded.some((p) => inside(p, path) || inside(path, p))
    )
      return [];
    if (all.some((other) => other.id !== w.id && inside(path, other.root ?? other.path))) return [];
    try {
      const stat = statSync(path, { bigint: true });
      if (!stat.isDirectory()) return [];
      return [{ id: w.id, name: w.name, path, identity: JSON.stringify([path, String(stat.dev), String(stat.ino)]) }];
    } catch {
      return [];
    }
  });
}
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
