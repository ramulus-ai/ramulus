// A Host-local deletion or uninstall survives a restore of host.db in the same data
// directory. No private values, actor IDs or paths enter the journal.
import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { CommandError } from "../application/command-error.ts";
import { digestOf } from "../application/plugins/build.ts";
import type { PluginRemoval, PluginStore } from "../application/plugins/ports.ts";
import { restoreRemoval } from "../application/plugins/removal.ts";
import type { Db } from "./db.ts";

// A legacy marker represents a data deletion. After the first uninstall
// retain both the last removed generation and the last actual data deletion.
// A subsequent keep-data uninstall must not undo an earlier erasure.
type Retirement = { generation: number; owner: string; erasedThrough: number };
type Epoch = { version: number; tag: string; removal?: Retirement };
const erasedThrough = (epoch: Epoch | null) => epoch?.removal?.erasedThrough ?? epoch?.version ?? 0;
type Scope = { workspace: string; installation: string };
type Intent = { scope: string; created: boolean };
const digest = (value: unknown) => digestOf(JSON.stringify(value));

function syncDirectory(dir: string) {
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function validate(value: unknown): Epoch {
  const item = value as Epoch;
  if (
    !item ||
    !Number.isSafeInteger(item.version) ||
    item.version < 1 ||
    typeof item.tag !== "string" ||
    !/^[a-f0-9]{32}$/.test(item.tag)
  )
    throw Error("invalid_epoch");
  const epoch: Epoch = { version: item.version, tag: item.tag };
  if (item.removal !== undefined) {
    if (!item.removal) throw Error("invalid_epoch");
    const { generation, owner, erasedThrough } = item.removal;
    if (
      !Number.isSafeInteger(generation) ||
      generation < 2 ||
      typeof owner !== "string" ||
      !/^[a-f0-9]{64}$/.test(owner) ||
      !Number.isSafeInteger(erasedThrough) ||
      erasedThrough < 0 ||
      erasedThrough > item.version
    )
      throw Error("invalid_epoch");
    epoch.removal = { generation, owner, erasedThrough };
  }
  return epoch;
}

function same(a: Epoch | null, b: Epoch | null) {
  return (
    a?.tag === b?.tag &&
    a?.version === b?.version &&
    a?.removal?.generation === b?.removal?.generation &&
    a?.removal?.owner === b?.removal?.owner &&
    erasedThrough(a) === erasedThrough(b)
  );
}

/** Restores may skip events. A pending commit must be the immediate
 * successor of the last marker and cannot reverse a deletion or uninstall. */
function advances(previous: Epoch | null, next: Epoch, adjacent = false) {
  const version = previous?.version ?? 0;
  const before = erasedThrough(previous);
  const after = erasedThrough(next);
  const old = previous?.removal;
  const current = next.removal;
  if (next.version <= version || (adjacent && next.version !== version + 1)) return false;
  if (after !== before && after <= version) return false;
  if (old && (!current || old.owner !== current.owner || current.generation < old.generation)) return false;
  if (after === before && current?.generation === old?.generation) return false;
  return true;
}

export function erasePluginValues(db: Db, workspace: string, installation: string) {
  db.stmt("DELETE FROM plugin_state WHERE workspace=? AND installation=?").run(workspace, installation);
  // Drop private history pointers for every viewer. Reconciliation and
  // receipt records remain authoritative and cannot be replayed as effects.
  const owners = db
    .stmt<[string], { owner: string }>("SELECT DISTINCT owner FROM plugin_records WHERE kind='recent' AND workspace=?")
    .all(workspace);
  for (const { owner } of owners)
    db.stmt("DELETE FROM plugin_records WHERE kind='recent' AND workspace=? AND id=?").run(
      workspace,
      digest([owner, installation]),
    );
}

export class PluginErasures {
  readonly #dir: string;
  readonly #db: Db;
  readonly #host: string;
  readonly #store: PluginStore;
  readonly #warn: () => void;
  readonly #pending = new Map<string, Intent>();
  readonly #checked = new Set<string>();
  readonly #checking = new Set<string>();
  readonly #blocked = new Set<string>();
  constructor(db: Db, host: string, dir: string, warn: () => void, store: PluginStore) {
    this.#store = store;
    this.#db = db;
    this.#host = host;
    this.#dir = join(dir, "plugin-deletions-v1");
    this.#warn = warn;
  }
  #scope(workspace: string, installation: string) {
    return digest([this.#host, workspace, installation]);
  }
  #directory() {
    const entry = lstatSync(this.#dir, { throwIfNoEntry: false });
    if (entry && !entry.isDirectory()) throw Error("invalid_directory");
    return !!entry;
  }
  #load(scope: string, pending = false) {
    const file = join(this.#dir, pending ? `${scope}.pending` : scope);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return null;
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 384) throw Error("invalid_marker");
    const raw = JSON.parse(readFileSync(file, "utf8"));
    const epoch = validate(raw);
    if (raw.check !== digest([scope, epoch])) throw Error("invalid_marker");
    return epoch;
  }
  #epoch(workspace: string, installation: string) {
    const row = this.#db
      .stmt<[string, string], { data: string }>(
        "SELECT data FROM plugin_records WHERE workspace=? AND kind='stateEpoch' AND id=?",
      )
      .get(workspace, installation);
    return row ? validate(JSON.parse(row.data)) : null;
  }
  #apply(workspace: string, installation: string, epoch: Epoch, current: Epoch | null) {
    if (erasedThrough(epoch) > (current?.version ?? 0)) erasePluginValues(this.#db, workspace, installation);
    this.#db
      .stmt(`INSERT INTO plugin_records (workspace,kind,id,owner,data) VALUES (?,'stateEpoch',?,'host',?)
      ON CONFLICT(workspace,kind,id) DO UPDATE SET data=excluded.data`)
      .run(workspace, installation, JSON.stringify(epoch));
  }
  #commit(scope: string) {
    renameSync(join(this.#dir, `${scope}.pending`), join(this.#dir, scope));
    syncDirectory(this.#dir);
  }
  recover() {
    // An uninstall can have a marker even if the plugin never saved a value.
    // A later first activation also checks a pre-installation backup.
    if (
      !this.#db.stmt("SELECT 1 FROM plugin_state LIMIT 1").get() &&
      !this.#db.stmt("SELECT 1 FROM plugin_records WHERE kind='stateEpoch' LIMIT 1").get()
    ) {
      try {
        if (!this.#directory()) return;
      } catch {
        this.#warn();
      }
    }
    const rows = this.#db
      .stmt<[], Scope>(`SELECT installation,workspace FROM plugin_state
      UNION SELECT id AS installation,workspace FROM plugin_records WHERE kind IN ('installation','stateEpoch')`)
      .all();
    for (const row of rows) {
      try {
        this.ensure(row.workspace, row.installation);
      } catch {
        /* The affected scope is locked. The core Host can still boot. */
      }
    }
  }
  locked(workspace: string, installation: string) {
    return this.#blocked.size > 0 && this.#blocked.has(this.#scope(workspace, installation));
  }
  // A snapshot may predate even the first installation. Keep the old
  // generation out of circulation and invalidate approvals in that snapshot.
  // Read-only previews never create records. The first write binds the
  // marker and the new installation in the same transaction.
  initialGeneration(workspace: string, installation: string, subject: string): number | null {
    const scope = this.#scope(workspace, installation);
    if (this.#blocked.has(scope)) return null;
    try {
      if (this.#db.inTransaction) this.ensure(workspace, installation);
      let last = this.#epoch(workspace, installation);
      if (!this.#db.inTransaction && !this.#checked.has(scope) && this.#directory()) {
        if (this.#load(scope, true)) return null;
        last = this.#load(scope);
      }
      if (this.#store.dataBytes(workspace, installation)) return null;
      const removed = last?.removal;
      if (!removed) return 0;
      return removed.owner === digest([scope, subject]) ? removed.generation : null;
    } catch {
      return null;
    }
  }
  ensure(workspace: string, installation: string) {
    const scope = this.#scope(workspace, installation);
    if (this.#checked.has(scope) || this.#checking.has(scope) || this.#pending.has(scope)) return;
    if (this.#blocked.has(scope)) throw Error("state_conflict");
    try {
      const current = this.#epoch(workspace, installation);
      let last: Epoch | null = null;
      if (this.#directory()) {
        last = this.#load(scope);
        const pending = this.#load(scope, true);
        if (pending) {
          // Committed before a crash, or an uncertain rollback. Never
          // physically erase on the basis of an uncommitted intent.
          if (!same(current, pending) || !advances(last, pending, true)) throw Error("indeterminate");
          this.#commit(scope);
          last = pending;
        }
      }
      if (!same(current, last)) {
        if (!last || !advances(current, last)) throw Error("inconsistent_history");
        const { removal } = last;
        this.#db.transaction(() => {
          if (removal && removal.generation !== current?.removal?.generation)
            restoreRemoval(
              this.#store,
              workspace,
              installation,
              removal.generation,
              (subject) => digest([scope, subject]) === removal.owner,
            );
          this.#apply(workspace, installation, last, current);
        })();
      }
      // Several reads can observe the same uncommitted marker. Only the
      // outer Host commit makes that verification valid for later requests.
      if (this.#db.inTransaction) this.#checking.add(scope);
      else this.#checked.add(scope);
    } catch {
      this.#blocked.add(scope);
      this.#warn();
      throw Error("state_conflict");
    }
  }
  prepare(workspace: string, installation: string, removal?: PluginRemoval) {
    if (!this.#db.inTransaction) throw Error("missing_transaction");
    const scope = this.#scope(workspace, installation);
    try {
      this.#prepare(scope, workspace, installation, removal);
    } catch {
      throw new CommandError("state_conflict", "Plugin data recovery could not be verified");
    }
  }
  #prepare(scope: string, workspace: string, installation: string, removal?: PluginRemoval) {
    if (this.#pending.has(scope)) throw Error("state_conflict");
    if (!this.#directory()) {
      mkdirSync(this.#dir, { mode: 0o700 });
      syncDirectory(dirname(this.#dir));
    }
    const current = this.#epoch(workspace, installation);
    const previous = this.#load(scope);
    const pending = this.#load(scope, true);
    if (!same(current, previous) || (this.#blocked.has(scope) && !pending)) throw Error("state_conflict");
    const version = (current?.version ?? 0) + 1;
    const retirement = removal
      ? {
          generation: removal.generation,
          owner: digest([scope, removal.operator]),
          erasedThrough: removal.deleteData ? version : erasedThrough(current),
        }
      : current?.removal && { ...current.removal, erasedThrough: version };
    const epoch = validate({ version, tag: pending?.tag ?? randomBytes(16).toString("hex"), removal: retirement });
    // An explicit retry can resolve only the same interrupted choice.
    if (!advances(previous, epoch, true) || (pending && !same(pending, epoch))) throw Error("state_conflict");
    if (!pending) {
      const path = join(this.#dir, `${scope}.pending`);
      const tmp = `${path}.${epoch.tag}`;
      try {
        writeFileSync(tmp, JSON.stringify({ ...epoch, check: digest([scope, epoch]) }), {
          flag: "wx",
          mode: 0o600,
          flush: true,
        });
        renameSync(tmp, path);
      } catch (error) {
        try {
          unlinkSync(tmp);
        } catch {
          /* No installed intent. */
        }
        throw error;
      }
    }
    this.#pending.set(scope, { scope, created: !pending });
    syncDirectory(this.#dir);
    this.#apply(workspace, installation, epoch, current);
  }
  settle(committed: boolean) {
    if (committed) for (const scope of this.#checking) this.#checked.add(scope);
    this.#checking.clear();
    if (!this.#pending.size) return;
    const changes = [...this.#pending.values()];
    this.#pending.clear();
    for (const { scope, created } of changes) {
      try {
        if (committed) {
          this.#commit(scope);
          this.#blocked.delete(scope);
          this.#checked.add(scope);
        } else if (created) {
          unlinkSync(join(this.#dir, `${scope}.pending`));
          syncDirectory(this.#dir);
        }
      } catch {
        this.#blocked.add(scope);
        this.#checked.delete(scope);
        this.#warn();
      }
    }
  }
}
