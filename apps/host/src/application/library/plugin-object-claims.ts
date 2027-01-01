import { randomUUID } from "node:crypto";
import { lstatSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { BundleVersion, PluginRecord } from "../plugins/ports.ts";
import type { CommandStore } from "../ports.ts";
import { containedPluginPath, flushDirectory, pluginTree } from "./plugin-files.ts";

type Kind = "bundle" | "skill";
const week = 7 * 86400000;
const ticket = z.strictObject({
  createdAt: z.int().positive(),
  pid: z.int().positive().max(0x7fffffff),
  identity: z.string().regex(/^\d+:\d+:\d+$/),
  token: z.uuid(),
  checkedAt: z.int().positive().optional(),
});
type Ticket = z.infer<typeof ticket>;
const location = { workspace: "@native", kind: "nativeObject", owner: "native" } as const;
function identity(path: string) {
  const s = lstatSync(path, { bigint: true });
  if (!s.isDirectory() || s.ino === 0n) throw Error("Unknown plugin object");
  return [s.dev, s.ino, s.birthtimeNs].join(":");
}
function abandoned(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}
function objectId(kind: Kind, digest: string, name: string) {
  return [kind, digest, name].join(".");
}

// A new directory can outlive the process between atomic publication and
// the Library transaction. Collection requires both the SQLite ticket and
// its unconsumed file, so restoring either half alone cannot authorize it.
export class NativeObjectClaims {
  readonly #repo: CommandStore;
  constructor(repo: CommandStore) {
    this.#repo = repo;
  }
  #marker(root: string, id: string) {
    const m = /^(bundle|skill)\.([a-f0-9]{64})\.([a-z0-9][a-z0-9-]{0,63})$/.exec(id);
    if (!m?.[1] || !m[2] || !m[3]) throw Error("Invalid plugin object");
    const dir = containedPluginPath(dirname(root), join(root, m[1], m[2], m[3]));
    const marker = join(dirname(dir), `.pending-${m[3]}`);
    return { marker, dir, digest: m[2] };
  }
  #matches(marker: string, data: Ticket) {
    const stat = lstatSync(marker, { throwIfNoEntry: false });
    return (
      !!stat?.isFile() &&
      stat.nlink === 1 &&
      stat.size === data.token.length &&
      readFileSync(marker, "utf8") === data.token
    );
  }

  // Invalidate a previous publisher's claim before checking an existing
  // directory for reuse. The subsequent tree read must still pass in full.
  release(root: string, kind: Kind, digest: string, name: string) {
    const id = objectId(kind, digest, name);
    const store = this.#repo.plugins;
    if (!store.record(location.workspace, location.kind, id)) return;
    this.#repo.write(() => {
      const row = store.record(location.workspace, location.kind, id);
      if (!row || row.owner !== location.owner) return;
      const { marker } = this.#marker(root, id);
      store.eraseRecord(row.workspace, row.kind, id);
      const parsed = ticket.safeParse(row.data);
      if (parsed.success && this.#matches(marker, parsed.data)) {
        unlinkSync(marker);
        flushDirectory(dirname(marker));
      }
    });
  }
  // Consume the on-disk ticket before committing. If the commit then fails,
  // retaining the directory is safe. A restored older database has no proof.
  adopt(root: string, version: BundleVersion) {
    this.release(root, "bundle", version.digest, version.record.name);
    for (const member of version.members) {
      if (member.skillDigest) this.release(root, "skill", member.skillDigest, member.name);
    }
  }

  reserve(root: string, kind: Kind, digest: string, name: string, temporary: string) {
    const id = objectId(kind, digest, name);
    const { marker } = this.#marker(root, id);
    let object: string;
    try {
      object = identity(temporary);
    } catch {
      return;
    }
    const data = { pid: process.pid, identity: object, token: randomUUID(), createdAt: Date.now() };
    // No bookkeeping for an unidentifiable volume or an earlier repair.
    if (!ticket.safeParse(data).success || lstatSync(marker, { throwIfNoEntry: false })) return;
    this.#repo.write(() => {
      const store = this.#repo.plugins;
      store.saveRecord({ ...location, id, data }, true);
      if (store.referencesNativeObject(digest)) {
        store.eraseRecord(location.workspace, location.kind, id);
        return;
      }
      writeFileSync(marker, data.token, { flag: "wx", mode: 0o600, flush: true });
      flushDirectory(dirname(marker));
    });
  }

  collect(root: string, now: number) {
    const before = now - week;
    if (!Number.isSafeInteger(before) || before <= 0) return;
    let budget = 4;
    for (const row of this.#repo.plugins.pendingNativeObjects(before)) {
      if (!budget) break;
      try {
        const data = ticket.parse(row.data);
        if (data.createdAt > before || !abandoned(data.pid)) {
          this.#defer(row, now);
          continue;
        }
        budget--;
        this.#reap(root, row, data, before);
      } catch {
        // Corrupt history, ambiguous ownership and inaccessible volumes are retained.
        this.#defer(row, now);
      }
    }
  }

  #current(row: PluginRecord) {
    const latest = this.#repo.plugins.record(row.workspace, row.kind, row.id);
    return latest?.owner === location.owner && JSON.stringify(latest.data) === JSON.stringify(row.data);
  }

  #defer(row: PluginRecord, now: number) {
    // A reused PID or offline volume must not monopolize every startup batch.
    try {
      this.#repo.write(() => {
        if (!this.#current(row) || !row.data || typeof row.data !== "object" || Array.isArray(row.data)) return;
        this.#repo.plugins.saveRecord({ ...row, data: { ...row.data, checkedAt: now } });
      });
    } catch {
      // A concurrent publisher can supersede the ticket.
    }
  }

  #reap(root: string, row: PluginRecord, data: Ticket, before: number) {
    const store = this.#repo.plugins;
    const { dir, digest, marker } = this.#marker(root, row.id);
    const parent = dirname(dir);
    const retired = join(parent, `.retiring-${data.token}`);
    const present = (path: string) => !!lstatSync(path, { throwIfNoEntry: false });
    const live = present(dir);
    const path = live ? dir : retired;
    const owned = (p: string) => {
      const st = lstatSync(p, { throwIfNoEntry: false });
      return !!st?.isDirectory() && st.mtimeMs <= before && identity(p) === data.identity;
    };
    // Neither 32 MiB tree walk holds the SQLite writer. Only move the
    // verified directory while the ticket and reference checks are serialized.
    const exists = present(path);
    const verified =
      this.#matches(marker, data) &&
      !(live && present(retired)) &&
      (!exists || (owned(path) && pluginTree(path) === digest));
    const moved = this.#repo.write(() => {
      if (!this.#current(row)) return false;
      store.eraseRecord(row.workspace, row.kind, row.id);
      if (!verified || !this.#matches(marker, data) || store.referencesNativeObject(digest)) return false;
      if (!exists) {
        if (!present(dir) && !present(retired)) {
          unlinkSync(marker);
          flushDirectory(parent);
        }
        return false;
      }
      if (!owned(path) || present(live ? retired : dir)) return false;
      if (live) {
        renameSync(dir, retired);
        flushDirectory(parent);
      }
      // Keep proof across a crash between the move and final verification.
      store.saveRecord(row, true);
      return true;
    });
    if (!moved) return;
    const intact = owned(retired) && pluginTree(retired) === digest;
    this.#repo.write(() => {
      if (!this.#current(row)) return;
      store.eraseRecord(row.workspace, row.kind, row.id);
      if (!this.#matches(marker, data) || present(dir)) return;
      if (!intact || !owned(retired) || store.referencesNativeObject(digest)) {
        if (live && present(retired) && identity(retired) === data.identity) {
          renameSync(retired, dir);
          flushDirectory(parent);
        }
        return;
      }
      rmSync(retired, { recursive: true });
      unlinkSync(marker);
      flushDirectory(parent);
    });
  }
}
