import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  type FSWatcher,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  watch,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pluginSourceLimits, validPluginPaths } from "@ramulus/core";

export const sourceHash = (value: string) => createHash("sha256").update(value).digest("hex");

export function validWatchPaths(paths: string[]) {
  return paths.length > 0 && validPluginPaths(paths) && paths.every((path) => path.split("/").length <= 8);
}

function directoryId(path: string) {
  const info = lstatSync(path, { bigint: true });
  // Windows ACLs do not map to POSIX permission bits. Keep the canonical-path
  // and directory-identity checks there, while enforcing private mode bits on
  // Unix where they are meaningful.
  if (
    !info.isDirectory() ||
    realpathSync.native(path) !== path ||
    (process.platform !== "win32" && (info.mode & 0o077n) !== 0n)
  )
    throw Error("unsafe_directory");
  return `${info.dev}/${info.ino}`;
}

// File notifications never supply a path to read. The only inputs are
// explicitly named package files inside a fresh private authoring directory.
export class DraftFiles {
  readonly root: string;
  readonly #dirs = new Map<string, string>();
  readonly #paths: string[];
  constructor(parent: string, paths: string[], initial: ReadonlyMap<string, string>) {
    if (!validWatchPaths(paths)) throw Error("invalid_source");
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const base = realpathSync.native(parent);
    if (lstatSync(parent).isSymbolicLink()) throw Error("unsafe_directory");
    directoryId(base);
    this.root = mkdtempSync(join(base, "edit-"));
    this.#paths = paths.slice();
    this.#dirs.set(this.root, directoryId(this.root));
    for (const name of this.#paths) {
      let dir = this.root;
      for (const part of name.split("/").slice(0, -1)) {
        dir = join(dir, part);
        if (!this.#dirs.has(dir)) {
          mkdirSync(dir, { mode: 0o700 });
          this.#dirs.set(dir, directoryId(dir));
        }
      }
      const source = initial.get(name);
      if (source !== undefined) writeFileSync(join(this.root, name), source, { flag: "wx", mode: 0o600 });
    }
  }
  #check() {
    for (const [dir, id] of this.#dirs) if (directoryId(dir) !== id) throw Error("unsafe_directory");
  }
  observe(change: () => void) {
    const watchers: FSWatcher[] = [];
    for (const dir of this.#dirs.keys()) {
      try {
        const watcher = watch(dir, change);
        watcher.on("error", () => {
          watcher.close();
          change();
        });
        watchers.push(watcher);
      } catch {
        // A periodic rescan also covers overflow and unavailable file events.
        change();
      }
    }
    return () => {
      for (const watcher of watchers) watcher.close();
    };
  }
  fingerprint() {
    this.#check();
    return this.#paths
      .map((name) => {
        const info = lstatSync(join(this.root, name), { bigint: true, throwIfNoEntry: false });
        if (!info) return "-";
        if (!info.isFile() || info.nlink !== 1n) throw Error("invalid_source");
        return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join("/");
      })
      .join(",");
  }
  read() {
    this.#check();
    let bytes = 0;
    const changed = new Map<string, string>();
    for (const name of this.#paths) {
      const path = join(this.root, name);
      const info = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (!info) continue; // Renames and a missing new file do not authorize a deletion.
      bytes += Number(info.size);
      if (
        !info.isFile() ||
        info.nlink !== 1n ||
        info.size > BigInt(pluginSourceLimits.fileBytes) ||
        bytes > pluginSourceLimits.bytes
      )
        throw Error("invalid_source");
      // O_NOFOLLOW is unavailable on Windows. The surrounding lstat, realpath,
      // directory identity and post-open inode checks retain the boundary checks
      // there, while Unix still gets the kernel-level no-follow guarantee.
      const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const stable = () => {
          const current = fstatSync(fd, { bigint: true });
          if (
            !current.isFile() ||
            current.nlink !== 1n ||
            current.ino !== info.ino ||
            current.dev !== info.dev ||
            current.ctimeNs !== info.ctimeNs ||
            current.size !== info.size ||
            directoryId(dirname(path)) !== this.#dirs.get(dirname(path)) ||
            realpathSync.native(path) !== path
          )
            throw Error("source_changed");
        };
        stable();
        const buffer = Buffer.alloc(Number(info.size) + 1);
        let offset = 0;
        while (offset < buffer.length) {
          const read = readSync(fd, buffer, offset, buffer.length - offset, null);
          if (!read) break;
          offset += read;
        }
        stable();
        const after = lstatSync(path, { bigint: true });
        if (offset !== Number(info.size) || after.ino !== info.ino || after.dev !== info.dev || !after.isFile())
          throw Error("source_changed");
        changed.set(
          name,
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, offset)),
        );
      } finally {
        closeSync(fd);
      }
    }
    this.#check();
    return changed;
  }
}
