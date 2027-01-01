// Only used by plugin-upgrade.test.ts. Interrupt a real SQLite migration
// without running catch, finally, rollback or close in the migrating process.
import { realpathSync, writeSync } from "node:fs";
import { basename, join } from "node:path";
import { MIGRATIONS, openDb } from "../storage/db.ts";

const [root, phase] = process.argv.slice(2);
if (!root || !phase || !basename(root).startsWith("ramulus-plugin-upgrade-") || realpathSync(root) !== process.cwd())
  throw new Error("Missing isolated upgrade fixture");

function interrupt(point: string) {
  if (phase !== point) return;
  writeSync(1, `reached ${phase}\n`);
  process.kill(process.pid, "SIGKILL");
  throw new Error("The child survived its interruption");
}

openDb(join(root, "host.db"), {
  targetVersion: 36,
  migrations: MIGRATIONS.map((step) => ({
    ...step,
    up(db) {
      step.up(db);
      interrupt(`writing-${step.version}`);
    },
  })),
  onMigrationProgress(event) {
    interrupt(`${event.phase}-${event.currentVersion}`);
  },
});
throw new Error("The upgrade passed its interruption point");
