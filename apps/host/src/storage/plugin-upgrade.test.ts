import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { listAppliedMigrations, openDb } from "./db.ts";

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "ramulus-plugin-upgrade-"));
  roots.push(root);
  return { root, file: join(root, "host.db") };
}
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

const tables = [
  "plugin_deliveries",
  "plugin_installations",
  "plugin_skill_revisions",
  "plugin_generations",
  "plugin_state",
  "plugin_events",
  "plugin_records",
  "plugin_run_audit",
] as const;

it.each(tables)("refuses to silently recreate a lost %s table in a committed database", (table) => {
  const { file } = fixture();
  const db = openDb(file);
  db.exec(`DROP TABLE ${table}`);
  db.close();
  expect(() => openDb(file)).toThrow(table);
  const after = new Database(file, { readonly: true, fileMustExist: true });
  try {
    expect(after.prepare("SELECT name FROM sqlite_master WHERE name=?").get(table)).toBeUndefined();
  } finally {
    after.close();
  }
});

const run = JSON.stringify({ status: "outcome_unknown" });
function seed(file: string, version: 34 | 35) {
  const db = openDb(file, { targetVersion: version });
  try {
    db.exec("DROP TABLE plugin_run_audit");
    if (version === 34) {
      for (const table of tables) if (table !== "plugin_run_audit") db.exec(`DROP TABLE ${table}`);
    } else {
      db.prepare("INSERT INTO plugin_records VALUES('w','run','uncertain','author',?)").run(run);
      db.exec("INSERT INTO plugin_state VALUES('installation','w','author','visits',4,'19',2)");
    }
    db.exec(`INSERT INTO library_entries VALUES ('owned', 7, '{"revision":3}');
      INSERT INTO library_entry_revisions VALUES ('owned', 3, '{"kind":"skill"}')`);
  } finally {
    db.close();
  }
}

function state(db: Database.Database, start: 34 | 35, version: number) {
  expect(db.pragma("user_version", { simple: true })).toBe(version);
  expect(db.pragma("quick_check", { simple: true })).toBe("ok");
  expect(db.prepare("SELECT * FROM library_entries").raw().all()).toEqual([["owned", 7, '{"revision":3}']]);
  expect(db.prepare("SELECT * FROM library_entry_revisions").raw().all()).toEqual([["owned", 3, '{"kind":"skill"}']]);
  for (const table of tables) {
    const exists = !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table);
    expect(exists, table).toBe(version >= (table === "plugin_run_audit" ? 36 : 35));
  }
  if (start === 35) {
    expect(db.prepare("SELECT revision,value FROM plugin_state").get()).toEqual({ revision: 4, value: "19" });
    expect(db.prepare("SELECT data FROM plugin_records WHERE id='uncertain'").get()).toEqual({ data: run });
    if (version >= 36)
      expect(db.prepare("SELECT run_id,actor_kind,command_id FROM plugin_run_audit").all()).toEqual([
        { run_id: "uncertain", actor_kind: null, command_id: null },
      ]);
  }
}

it.each([
  [34, "step-35", 34],
  [34, "writing-35", 34],
  [34, "committed-35", 35],
  [34, "writing-36", 35],
  [34, "committed-36", 36],
  [35, "writing-36", 35],
  [35, "verifying-36", 36],
] as const)(
  "recovers a v%i database after a forced exit at %s, including restoration of the original snapshot",
  (start, phase, intermediate) => {
    const { root, file } = fixture();
    seed(file, start);
    const child = fileURLToPath(new URL("../testing/plugin-upgrade-crash-child.ts", import.meta.url));
    const result = spawnSync(process.execPath, [child, root, phase], {
      cwd: root,
      encoding: "utf8",
      timeout: 20000,
      killSignal: "SIGKILL",
      maxBuffer: 16384,
      env: {
        HOME: root,
        TMPDIR: root,
        TMP: root,
        TEMP: root,
        ...(process.platform === "win32" ? { SystemRoot: process.env.SystemRoot } : {}),
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.stdout, result.stderr).toContain(`reached ${phase}\n`);
    if (process.platform === "win32") expect(result.status).not.toBe(0);
    else expect(result.signal).toBe("SIGKILL");
    const raw = new Database(file, { readonly: true, fileMustExist: true });
    try {
      state(raw, start, intermediate);
    } finally {
      raw.close();
    }
    let snapshot: string;
    const next = openDb(file, { targetVersion: 36 });
    try {
      state(next, start, 36);
      const steps = listAppliedMigrations(next).filter((row) => row.version > start);
      expect(steps.map((row) => row.version)).toEqual(start === 34 ? [35, 36] : [36]);
      const backups = new Set(steps.map((step) => step.backupPath));
      expect(backups.size).toBe(1);
      snapshot = steps[0]!.backupPath!;
      expect(snapshot).toBeTruthy();
    } finally {
      next.close();
    }
    const dir = join(root, "restored");
    mkdirSync(dir);
    const restored = join(dir, "host.db");
    copyFileSync(snapshot, restored);
    const old = new Database(restored, { readonly: true, fileMustExist: true });
    try {
      state(old, start, start);
    } finally {
      old.close();
    }
    const reopened = openDb(restored, { targetVersion: 36 });
    try {
      state(reopened, start, 36);
    } finally {
      reopened.close();
    }
  },
  30000,
);
