// Test-only process. The parent owns the temporary Host, database and both homes.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { NativeSyncService } from "../application/library/native-sync/service.ts";
import { openDb } from "../storage/db.ts";
import { Repo } from "../storage/repo.ts";

const [root, point, path] = process.argv.slice(2);
if (
  !root ||
  !point ||
  !path ||
  !basename(root).startsWith("ramulus-plugin-targets-") ||
  fs.realpathSync(root) !== process.cwd()
)
  throw new Error("Missing isolated delivery fixture");
const home = join(root, "home");
const rel = relative(home, path);
if (!rel || isAbsolute(rel) || rel.split(sep).includes("..")) throw new Error("Unexpected delivery target");
const dataDir = join(root, "host");
const db = openDb(join(dataDir, "host.db"));
const repo = new Repo(db, () => {
  throw new Error("Unexpected workspace lookup");
});
function stop(phase: string) {
  if (phase !== point) return;
  fs.writeSync(1, `reached ${phase}\n`);
  process.kill(process.pid, "SIGKILL");
  throw new Error("Fixture still running");
}

const move = fs.renameSync;
fs.renameSync = (from, to) => {
  if (String(from) === path && basename(String(to)) === "previous") stop("prepared");
  move(from, to);
  if (String(from) === path && basename(String(to)) === "previous") stop("previousMoved");
  if (
    String(to) === path &&
    basename(String(from)) === "candidate" &&
    basename(dirname(String(from))).startsWith(".ramulus-skill-")
  )
    stop("installed");
};
syncBuiltinESMExports();
const save = repo.saveNativeApplied.bind(repo);
repo.saveNativeApplied = (receipt) => {
  save(receipt);
  const target = receipt.meta?.router === "index" ? join(receipt.path, "SKILL.md") : receipt.path;
  if (target === path && repo.plugins.record("@native", "nativeSwap", receipt.id)) stop("receiptWritten");
};
const native = new NativeSyncService({ dataDir, home, repo, env: { HOME: home }, checkPath: false });
await native.syncNow();
throw new Error("Fixture missed its interruption point");
