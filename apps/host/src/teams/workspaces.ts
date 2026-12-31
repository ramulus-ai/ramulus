import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, relative, sep } from "node:path";
import type { Repo } from "../storage/repo.ts";

export function canonical(path: string) {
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
