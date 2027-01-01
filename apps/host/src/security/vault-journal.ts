// Only encrypted envelopes live here. SQLite holds the digest of the committed envelope.
// The single Host writer stages one transition per outer Repo.write, even for a batch of internal keys.
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

export function generation(envelope: string | null): string | null {
  return envelope === null ? null : createHash("sha256").update(envelope).digest("hex");
}

function read(path: string): string | null {
  try {
    if (!lstatSync(path).isFile()) throw new Error("Invalid vault file");
    return readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function syncDirectory(path: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(dirname(path), "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function replace(path: string, contents: string): void {
  const tmp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, contents, { mode: 0o600, flag: "wx", flush: true });
    renameSync(tmp, path);
    syncDirectory(path);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      /* Not created or already published. */
    }
    throw error;
  }
}

export class VaultJournal {
  readonly #path: string;
  readonly #prepared: string;
  readonly #backup: string;

  constructor(path: string) {
    this.#path = path;
    this.#prepared = `${path}.prepared`;
    this.#backup = `${path}.backup`;
  }

  current(): string | null {
    return read(this.#path);
  }

  backup(): string | null {
    return read(this.#backup);
  }

  /** Reconcile only envelopes belonging to this transaction. Never guess based on timestamps. */
  reconcile(committed: string | null): void {
    const record = read(this.#prepared);
    if (record === null) return;
    const { previous, next, v } = JSON.parse(record);
    if (v !== 1 || (previous !== null && typeof previous !== "string") || typeof next !== "string") {
      throw new Error("Invalid vault journal");
    }
    const oldId = generation(previous);
    const newId = generation(next);
    if (committed !== oldId && committed !== newId) throw new Error("Unrelated vault generation");
    const current = this.current();
    if (current !== null && current !== previous && current !== next) throw new Error("Vault changed during recovery");
    const desired: string | null = committed === newId ? next : previous;
    if (desired !== current) {
      if (desired === null) {
        unlinkSync(this.#path);
        syncDirectory(this.#path);
      } else replace(this.#path, desired);
    }
    if (desired !== null) this.ensureBackup(desired);
    unlinkSync(this.#prepared);
    syncDirectory(this.#path);
  }

  ensureBackup(contents: string): void {
    if (this.backup() !== contents) replace(this.#backup, contents);
  }

  prepare(committed: string | null, next: string): void {
    const previous = this.current();
    if (generation(previous) !== committed || read(this.#prepared) !== null) throw new Error("Vault has changed");
    const journal = JSON.stringify({ v: 1, previous, next });
    replace(this.#prepared, journal);
    if (read(this.#prepared) !== journal || this.current() !== previous) throw new Error("Vault publication conflict");
    replace(this.#path, next);
    if (this.current() !== next) throw new Error("Vault publication incomplete");
  }

  /** The caller has decrypted and checked the backup against the current SQLite version. */
  restore(backup: string, observed: string | null): void {
    if (read(this.#prepared) !== null || this.current() !== observed || this.backup() !== backup)
      throw new Error("Vault changed during restore");
    if (observed !== null) {
      // Preserve the exact damaged bytes, including invalid UTF-8.
      renameSync(this.#path, `${this.#path}.damaged-${randomUUID()}`);
      syncDirectory(this.#path);
    }
    replace(this.#path, backup);
  }
}
