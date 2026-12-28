// Test-only process. All fault injection stays inside this private fixture.
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { basename, dirname, join } from "node:path";
import { PluginFiles } from "../application/library/plugin-files.ts";
import { LibraryPluginService } from "../application/library/plugins.ts";
import { SkillStoreService } from "../application/library/skill-store.ts";
import { openDb } from "../storage/db.ts";
import { Repo } from "../storage/repo.ts";

const [root, point] = process.argv.slice(2);
if (!root || !point || !basename(root).startsWith("ramulus-plugins-") || process.cwd() !== fs.realpathSync(root))
  throw new Error("Missing isolated plugin fixture");

function interrupt(phase: string) {
  if (phase !== point) return;
  fs.writeSync(1, `reached ${phase}\n`);
  // Do not unwind JS finally blocks, close SQLite or run shutdown hooks.
  process.kill(process.pid, "SIGKILL");
  throw new Error("Crash did not terminate the fixture");
}

const home = join(root, "home");
const dataDir = join(root, "host");
const db = openDb(join(dataDir, "host.db"));
const repo = new Repo(db, () => {
  throw new Error("Unexpected workspace lookup");
});
const skills = new SkillStoreService(dataDir);
// Observe the real filesystem protocol. For the separate-device cases the
// shared staging area reports a different device and rejects cross-device moves.
const separate = point.startsWith("volume");
const common = join(dataDir, "library", "plugin-objects", ".staging");
const stat = fs.lstatSync;
if (separate)
  fs.lstatSync = new Proxy(stat, {
    apply(target, receiver, args) {
      const result = Reflect.apply(target, receiver, args);
      if (args[0] === common && result) result.dev = typeof result.dev === "bigint" ? result.dev + 1n : result.dev + 1;
      return result;
    },
  });
const temporary = fs.mkdtempSync;
fs.mkdtempSync = new Proxy(temporary, {
  apply(target, receiver, args) {
    const dir = Reflect.apply(target, receiver, args);
    if (basename(String(dir)).startsWith(".stage-")) interrupt("beforeOwner");
    return dir;
  },
});
const write = fs.writeFileSync;
fs.writeFileSync = (path, data, options) => {
  write(path, data, options);
  if (basename(String(path)) === ".owner") interrupt("ownerWritten");
  if (String(path).includes(".stage-") && basename(String(path)) === "asset.txt") interrupt("copyInterrupted");
};
const move = fs.renameSync;
fs.renameSync = (from, to) => {
  if (basename(dirname(String(from))).startsWith(".stage-")) interrupt("staged");
  if (separate && String(from).startsWith(common)) throw Object.assign(Error("Wrong volume"), { code: "EXDEV" });
  if (
    basename(dirname(String(from))).startsWith(".stage-") &&
    basename(dirname(dirname(String(from)))) === ".ramulus-plugin-staging"
  )
    interrupt("volumeStaged");
  if (
    basename(dirname(String(from))).startsWith(".revision-") &&
    basename(dirname(dirname(String(from)))) === ".ramulus-plugin-staging"
  )
    interrupt("volumeRevision");
  move(from, to);
  if (basename(dirname(String(from))).startsWith(".stage-")) interrupt("published");
  if (basename(String(to)).startsWith(".previous-")) interrupt("previousMoved");
  if (String(to) === skills.skillDirPath("summary-card")) interrupt("newMoved");
};
syncBuiltinESMExports();

const activate = repo.plugins.activateBundle.bind(repo.plugins);
repo.plugins.activateBundle = (previous, version, deliveries) => {
  const generation = activate(previous, version, deliveries);
  interrupt(previous === 0 ? "migrating" : "pointerWritten");
  return generation;
};
const save = repo.saveLibraryEntry.bind(repo);
repo.saveLibraryEntry = (...args) => {
  const result = save(...args);
  interrupt("libraryWritten");
  return result;
};
const deliver = PluginFiles.prototype.deliver;
PluginFiles.prototype.deliver = function (item) {
  interrupt("committed");
  deliver.call(this, item);
  interrupt("delivered");
};
const finish = repo.plugins.finishDelivery.bind(repo.plugins);
repo.plugins.finishDelivery = (...args) => {
  const result = finish(...args);
  interrupt("receiptWritten");
  return result;
};
const plugins = new LibraryPluginService({ repo, skillStore: skills, dataDir, home, env: {}, checkPath: false });
if (point !== "migrating") await plugins.update("review-kit");
throw new Error("Fixture missed its interruption point");
