import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { digestOf } from "../application/plugins/build.ts";
import { type Db, openDb } from "./db.ts";
import { PluginErasures } from "./plugin-erasures.ts";
import { Repo } from "./repo.ts";

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanup.splice(0).reverse()) fn();
});
const key = {
  workspace: "w-synthetic",
  installation: "private-installation",
  subject: "local-operator",
  key: "private.1.total",
};
const { workspace, installation } = key;
const peer = { ...key, subject: "browser:other" };
const neighbor = { ...key, workspace: "w-neighbor" };
const other = { ...key, installation: "other-copy" };
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "plugin-erasure-"));
  const journal = join(dir, "plugin-deletions-v1");
  const warn = vi.fn();
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  function open(name = "host.db", host = "h-one") {
    const file = join(dir, name);
    const db = openDb(file);
    cleanup.push(() => {
      if (db.open) db.close();
    });
    const repo = new Repo(db, () => {
      throw Error("unexpected workspace read");
    });
    repo.plugins.protectRestores(host, dir, warn);
    return {
      db,
      repo,
      store: repo.plugins,
      put: (value: string) => repo.write(() => repo.plugins.setState(key, 0, value)),
      erase: () => repo.write(() => repo.plugins.deleteData(workspace, installation)),
    };
  }
  return { dir, journal, warn, open, ...open() };
}
function count(db: Db) {
  return db.stmt<[], { n: number }>("SELECT count(*) AS n FROM plugin_state").get()?.n;
}

it("shares one byte budget across subjects without mixing same-name values or charging neighboring installations", () => {
  const f = setup();
  const quota = 10 * 1024 * 1024;
  const filler = { ...key, key: "synthetic-padding" };
  const padding = quota - Buffer.byteLength(filler.key) - 2 * Buffer.byteLength(key.key) - 4;
  f.repo.write(() => {
    f.store.setState(filler, 0, "x".repeat(padding));
    f.store.setState(key, 0, "10");
    f.store.setState(peer, 0, "é");
    f.store.setState(other, 0, "113");
    f.store.setState(neighbor, 0, "114");
  });
  expect(f.store.dataBytes(workspace, installation)).toBe(quota);
  expect(() =>
    f.repo.write(() => {
      f.store.setState(key, 1, "11");
      f.store.setState(peer, 1, "123");
    }),
  ).toThrow("quota_exceeded");
  expect(f.store.state(key)).toEqual({ value: "10", revision: 1 });
  expect(f.store.state(peer)).toEqual({ value: "é", revision: 1 });
  expect(f.store.state(other)?.value).toBe("113");
  expect(f.store.state(neighbor)?.value).toBe("114");
  // Simulate an older writer that enforced independent per-subject budgets.
  f.db.stmt("UPDATE plugin_state SET bytes=bytes+2,value='1234' WHERE subject=?").run(peer.subject);
  expect(f.store.dataBytes(workspace, installation)).toBe(quota + 2);
  expect(() => f.repo.write(() => f.store.setState(key, 1, "100"))).toThrow("quota_exceeded");
  f.repo.write(() => f.store.setState(peer, 1, "123"));
  expect(f.store.dataBytes(workspace, installation)).toBe(quota + 1);
  f.repo.write(() => f.store.setState(key, 1, "1"));
  expect(f.store.dataBytes(workspace, installation)).toBe(quota);
});

it("keeps a concurrent WAL read consistent and does not restore erased values on the next read", async () => {
  const f = setup();
  f.repo.write(() => {
    f.store.setState(key, 0, "10");
    f.store.setState(peer, 0, "20");
    f.store.setState(neighbor, 0, "30");
  });
  const reader = new Database(join(f.dir, "host.db"), { readonly: true });
  const read = reader
    .prepare("SELECT value FROM plugin_state WHERE workspace=? AND installation=? ORDER BY value")
    .pluck();
  try {
    reader.exec("BEGIN");
    expect(read.all(workspace, installation)).toEqual(["10", "20"]);
    await f.db.backup(join(f.dir, "concurrent.db"));
    f.erase();
    expect(f.store.dataBytes(workspace, installation)).toBe(0);
    expect(read.all(workspace, installation)).toEqual(["10", "20"]);
    reader.exec("COMMIT");
    expect(read.all(workspace, installation)).toEqual([]);
    const restored = f.open("concurrent.db");
    expect(restored.store.dataBytes(workspace, installation)).toBe(0);
    expect(restored.store.state(neighbor)?.value).toBe("30");
  } finally {
    reader.close();
  }
});

it("replays a committed deletion over an older WAL backup only for that Host, workspace and installation", async () => {
  const f = setup();
  const owner = "browser:other";
  const id = digestOf(JSON.stringify([owner, installation]));
  f.repo.write(() => {
    for (const address of [key, peer, neighbor, other]) f.store.setState(address, 0, "129340785");
    f.store.saveRecord({ workspace, owner, id, kind: "recent", data: [{ runId: "old" }] });
    f.store.saveRecord({ workspace, owner, id: "retained-receipt", kind: "effect", data: { status: "unknown" } });
  });
  expect(existsSync(f.journal)).toBe(false);
  await f.db.backup(join(f.dir, "earlier.db"));
  copyFileSync(join(f.dir, "earlier.db"), join(f.dir, "other-host.db"));
  f.erase();
  expect(count(f.db)).toBe(2);
  expect(f.store.record(workspace, "recent", id)).toBeNull();
  const names = readdirSync(f.journal);
  expect(names).toHaveLength(1);
  expect(names[0]).toMatch(/^[a-f0-9]{64}$/);
  expect(readFileSync(join(f.journal, names[0]!), "utf8")).not.toMatch(
    /w-synthetic|private-installation|129340785|browser|total/,
  );
  f.put("789");
  f.db.close();
  const newer = f.open();
  expect(newer.store.state(key)).toEqual({ revision: 1, value: "789" });
  const foreign = f.open("other-host.db", "h-two");
  expect(foreign.store.state(key)?.value).toBe("129340785");
  const restored = f.open("earlier.db");
  expect(count(restored.db)).toBe(2);
  for (const address of [key, peer]) expect(restored.store.state(address)).toBeNull();
  expect(restored.store.privateFields(key)).toEqual([]);
  expect(restored.store.record(workspace, "recent", id)).toBeNull();
  expect(restored.store.record(workspace, "effect", "retained-receipt")?.data).toEqual({ status: "unknown" });
  for (const address of [neighbor, other]) expect(restored.store.state(address)?.value).toBe("129340785");
  restored.put("42");
  restored.db.close();
  expect(f.open("earlier.db").store.state(key)?.value).toBe("42");
  expect(f.warn).not.toHaveBeenCalled();
});

it("does not erase a rolled back change or let an old image revive the first or second set of values", async () => {
  const f = setup();
  f.put("2");
  await f.db.backup(join(f.dir, "first.db"));
  f.erase();
  f.put("3");
  await f.db.backup(join(f.dir, "second.db"));
  expect(() =>
    f.repo.write(() => {
      f.store.deleteData(workspace, installation);
      expect(f.store.state(key)).toBeNull();
      throw Error("injected");
    }),
  ).toThrow("injected");
  expect(f.store.state(key)?.value).toBe("3");
  expect(readdirSync(f.journal)).toHaveLength(1);
  f.db.close();
  const current = f.open();
  expect(current.store.state(key)?.value).toBe("3");
  current.erase();
  current.put("4");
  expect(f.open("first.db").store.state(key)).toBeNull();
  expect(f.open("second.db").store.state(key)).toBeNull();
  expect(current.store.state(key)?.value).toBe("4");
  expect(readdirSync(f.journal)).toHaveLength(1);
  expect(f.warn).not.toHaveBeenCalled();
});

it.each([true, false])("recovers an interruption after intent flush, SQLite commit %s", (commit) => {
  const f = setup();
  f.put("51");
  const journal = new PluginErasures(f.db, "h-one", f.dir, f.warn, f.store);
  f.db.exec("BEGIN IMMEDIATE");
  journal.prepare(workspace, installation);
  f.db.exec(commit ? "COMMIT" : "ROLLBACK");
  f.db.close(); // Crash before the normal transaction completion hook.
  expect(readdirSync(f.journal)[0]).toMatch(/\.pending$/);
  const recovered = f.open();
  if (commit) {
    expect(recovered.store.state(key)).toBeNull();
    expect(f.warn).not.toHaveBeenCalled();
  } else {
    expect(count(recovered.db)).toBe(1);
    expect(() => recovered.store.state(key)).toThrow("state_conflict");
    expect(() => recovered.store.privateFields(key)).toThrow("state_conflict");
    expect(() => recovered.put("67")).toThrow("state_conflict");
    expect(f.warn).toHaveBeenCalledTimes(1);
    recovered.erase(); // An explicit, fresh human delete resolves uncertainty.
    expect(count(recovered.db)).toBe(0);
  }
  recovered.put("81");
  recovered.db.close();
  expect(f.open().store.state(key)?.value).toBe("81");
  expect(readdirSync(f.journal)[0]).not.toMatch(/\.pending$/);
});

it("keeps newer values out of a restored, empty namespace until it can safely rebind the first write", async () => {
  const f = setup();
  await f.db.backup(join(f.dir, "empty.db"));
  f.put("4");
  f.erase();
  const empty = f.open("empty.db");
  expect(() =>
    empty.repo.write(() => {
      empty.store.setState(key, 0, "6");
      throw Error("abort");
    }),
  ).toThrow("abort");
  expect(empty.put("7")).toBe(1);
  empty.db.close();
  expect(f.open("empty.db").store.state(key)?.value).toBe("7");
});

it("keeps writes after the last real erasure when a later uninstall retains data", async () => {
  const f = setup();
  const remove = (generation: number, deleteData: boolean) =>
    f.repo.write(() =>
      f.store.recordRemoval(workspace, installation, { generation, deleteData, operator: key.subject }),
    );
  const snapshot = async (name: string) => {
    await f.db.backup(join(f.dir, name));
  };
  f.put("11");
  await snapshot("original.db");
  f.erase(); // Deletion-only marker from the first journal format.
  f.put("22");
  await snapshot("after-delete.db");
  remove(2, false);
  expect(f.open("original.db").store.state(key)).toBeNull();
  expect(f.open("after-delete.db").store.state(key)?.value).toBe("22");
  await snapshot("retained.db");
  remove(4, true);
  f.put("33");
  await snapshot("new-value.db");
  remove(6, false);
  expect(f.open("retained.db").store.state(key)).toBeNull();
  expect(f.open("new-value.db").store.state(key)?.value).toBe("33");
  f.erase();
  await snapshot("no-data.db");
  const cleared = f.open("no-data.db");
  expect(cleared.store.initialGeneration(workspace, installation, key.subject)).toBe(6);
  expect(cleared.store.initialGeneration(workspace, installation, peer.subject)).toBeNull();
  expect(f.warn).not.toHaveBeenCalled();
});

it("does not cache a generation bound by an aborted activation in a pre-install backup", async () => {
  const f = setup();
  await f.db.backup(join(f.dir, "pre-install.db"));
  f.repo.write(() =>
    f.store.recordRemoval(workspace, installation, { generation: 9, operator: key.subject, deleteData: true }),
  );
  const restored = f.open("pre-install.db");
  const check = () => restored.store.initialGeneration(workspace, installation, key.subject);
  expect(check()).toBe(9);
  const count = () => restored.db.stmt("SELECT 1 FROM plugin_records WHERE kind='stateEpoch'").get();
  expect(count()).toBeUndefined();
  expect(() =>
    restored.repo.write(() => {
      expect(check()).toBe(9);
      expect(check()).toBe(9);
      expect(count()).toBeDefined();
      throw Error("aborted");
    }),
  ).toThrow("aborted");
  expect(count()).toBeUndefined();
  expect(restored.repo.write(check)).toBe(9);
  expect(count()).toBeDefined();
  expect(f.warn).not.toHaveBeenCalled();
});

it("retains a single bounded marker for large generation numbers and rejects rewinding the generation", () => {
  const f = setup();
  const remove = (generation: number, operator = key.subject) =>
    f.repo.write(() => f.store.recordRemoval(workspace, installation, { generation, deleteData: false, operator }));
  const generation = 1_234_567_890;
  remove(generation);
  expect(() => remove(generation - 1)).toThrow();
  expect(() => remove(generation + 1, peer.subject)).toThrow();
  expect(readdirSync(f.journal)).toHaveLength(1);
  const marker = join(f.journal, readdirSync(f.journal)[0]!);
  const saved = readFileSync(marker, "utf8");
  expect(saved.length).toBeGreaterThan(256);
  expect(saved).not.toMatch(/w-synthetic|private-installation|local-operator/);
  f.db.close();
  const reopened = f.open();
  expect(reopened.store.initialGeneration(workspace, installation, key.subject)).toBe(generation);
  expect(f.warn).not.toHaveBeenCalled();
  reopened.db.close();
  writeFileSync(marker, saved + " ".repeat(512));
  expect(f.open().store.stateLocked(workspace, installation)).toBe(true);
});

it("does not replace a newer marker with an old pending commit even if its matching database is restored", async () => {
  const f = setup();
  f.erase();
  const marker = join(f.journal, readdirSync(f.journal)[0]!);
  const old = readFileSync(marker);
  f.put("91");
  await f.db.backup(join(f.dir, "old.db"));
  f.erase();
  const latest = readFileSync(marker);
  writeFileSync(`${marker}.pending`, old);
  const restored = f.open("old.db");
  expect(restored.store.stateLocked(workspace, installation)).toBe(true);
  expect(() => restored.erase()).toThrow();
  expect(readFileSync(marker)).toEqual(latest);
  expect(readFileSync(`${marker}.pending`)).toEqual(old);
  expect(count(restored.db)).toBe(1);
});

it("refuses malformed, missing or redirected markers without damaging other namespaces or the database", () => {
  const f = setup();
  f.put("2");
  f.erase();
  f.put("8");
  f.repo.write(() => f.store.setState(other, 0, "27"));
  f.db.close();
  const name = join(f.journal, readdirSync(f.journal)[0]!);
  writeFileSync(name, "invalid");
  for (const scenario of ["invalid", "missing", "redirected"]) {
    if (scenario === "missing") rmSync(name);
    if (scenario === "redirected") {
      if (process.platform === "win32") break;
      symlinkSync(join(f.dir, "host.db"), name);
    }
    const recovered = f.open();
    expect(() => recovered.store.state(key)).toThrow("state_conflict");
    expect(recovered.store.state(other)?.value).toBe("27");
    expect(count(recovered.db)).toBe(2);
    recovered.db.close();
  }
  expect(f.warn).toHaveBeenCalled();
});
