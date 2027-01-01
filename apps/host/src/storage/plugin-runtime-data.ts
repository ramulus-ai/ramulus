import { lstatSync, mkdirSync, opendirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { digestOf } from "../application/plugins/build.ts";

const groupKey = /^[0-9a-f]{64}$/;

// Check every component below the configured Host data directory. In
// particular a link in place of a group would redirect all its children.
function directory(path: string, create = false) {
  const entry = lstatSync(path, { throwIfNoEntry: false });
  if (entry && !entry.isDirectory()) throw Error("invalid_runtime_directory");
  if (!entry && create) mkdirSync(path, { mode: 0o700 });
  return !!entry || create;
}

// Only the size is needed for the operator's retention decision. Bound
// synchronous work even when a trusted tool has written an enormous tree.
// Empty files still represent saved state. Never follow a saved symlink.
function savedBytes(paths: string[], warn: () => void) {
  let bytes = 0;
  const limit = 4096;
  let remaining = limit;
  while (paths.length) {
    const path = paths.pop();
    if (!path) break;
    let dir: ReturnType<typeof opendirSync> | undefined;
    try {
      if (!directory(path)) continue;
      dir = opendirSync(path);
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (remaining-- === 0) return Math.max(1, bytes);
        const file = join(path, entry.name);
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (!stat) continue;
        if (stat.isDirectory()) paths.push(file);
        else bytes += Math.max(1, stat.size);
      }
    } catch {
      // A partially unreadable tree must not silently skip restore consent.
      bytes = Math.max(1, bytes);
      warn();
    } finally {
      dir?.closeSync();
    }
  }
  return remaining < limit ? Math.max(1, bytes) : bytes;
}

/** All workspaces, runtime builds and operator groups are below the same
 * Host root. A group key is opaque. Never reconstruct it from today's
 * workspace list or accept a path from a plugin or from a deletion marker. */
export class PluginRuntimeData {
  readonly #dir: string;
  readonly #warn: () => void;
  constructor(dir: string, warn: () => void) {
    this.#dir = dir;
    this.#warn = warn;
  }

  #root(create = false) {
    let root = this.#dir;
    for (const part of ["plugin-runtimes", "bun", "data"]) {
      root = join(root, part);
      if (!directory(root, create)) return;
    }
    return root;
  }

  // Preserve pre-journal directories until the first actual deletion.
  // Later generations can never route back to an old or late writer.
  open(installation: string, scope: string, epoch: number, group: string) {
    if (!groupKey.test(group)) throw Error("invalid_runtime_group");
    const root = this.#root(true);
    if (!root) throw Error("invalid_runtime_directory");
    const parent = join(root, group);
    directory(parent, true);
    const legacy = join(parent, digestOf(installation));
    if (!epoch && directory(legacy)) return legacy;
    const path = join(parent, `${scope}.${epoch}`);
    directory(path, true);
    return path;
  }

  #groups(visit: (parent: string) => void) {
    const root = this.#root();
    if (!root) return;
    for (const name of readdirSync(root)) {
      if (!groupKey.test(name)) continue;
      const parent = join(root, name);
      try {
        if (directory(parent)) visit(parent);
      } catch {
        // A redirected or unavailable group must not block healthy peers.
        this.#warn();
      }
    }
  }

  bytes(installation: string, scope: string, epoch: number) {
    const paths: string[] = [];
    const legacy = digestOf(installation);
    this.#groups((parent) => {
      if (!epoch) paths.push(join(parent, legacy));
      paths.push(join(parent, `${scope}.${epoch}`));
    });
    return savedBytes(paths, this.#warn);
  }

  // Only a verified, committed global erasure authorizes cleanup. Leave
  // failed removals detached and retry them from the journal on startup.
  prune(installation: string, scope: string, epoch: number) {
    if (!epoch) return;
    const legacy = digestOf(installation);
    try {
      this.#groups((parent) => {
        for (const name of readdirSync(parent)) {
          if (name !== legacy) {
            if (!name.startsWith(`${scope}.`)) continue;
            const version = Number(name.slice(scope.length + 1));
            if (!Number.isSafeInteger(version) || version < 0 || version >= epoch || name !== `${scope}.${version}`)
              continue;
          }
          const path = join(parent, name);
          try {
            if (directory(path)) rmSync(path, { recursive: true, force: true });
          } catch {
            this.#warn();
          }
        }
      });
    } catch {
      this.#warn();
    }
  }
}
