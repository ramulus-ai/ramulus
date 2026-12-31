import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { openWorkspaceFile, resolveInside } from "../workspace/files.ts";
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
