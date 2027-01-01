import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  opendirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { BundleVersion, PendingDelivery } from "../plugins/ports.ts";
import type { NativeObjectClaims } from "./plugin-object-claims.ts";
import { rewriteSkillFrontmatterName, type SkillStoreService, shouldIgnoreSkillInstallEntry } from "./skill-store.ts";

export function resourceDigest(resource: unknown) {
  return createHash("sha256").update(JSON.stringify(resource)).digest("hex");
}

export function containedPluginPath(root: string, path: string) {
  const rel = relative(resolve(root), resolve(path));
  if (isAbsolute(rel) || rel.split(sep).includes("..")) throw new Error("Plugin path outside source");
  let cur = resolve(root);
  for (const part of rel.split(sep)) {
    cur = join(cur, part);
    if (lstatSync(cur, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Plugin link rejected");
  }
  return cur;
}

export function flushDirectory(dir: string) {
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Hash length-framed names, file content hashes and empty directories. Fail closed on partial reads. */
export function pluginTree(
  root: string,
  options: { copyTo?: string; filter?: boolean; rewriteName?: string; textOnly?: boolean } = {},
) {
  const hash = createHash("sha256");
  let files = 0;
  let bytes = 0;
  let dirs = 0;
  const visit = (rel: string, depth: number) => {
    const dir = join(root, rel);
    if (depth > 32 || ++dirs > 1024) throw new Error("Plugin directory exceeds size limits");
    if (!lstatSync(dir).isDirectory()) throw new Error("Plugin directory or link rejected");
    const target = options.copyTo ? join(options.copyTo, rel) : null;
    if (target) mkdirSync(target, { mode: 0o700 });
    for (const name of readdirSync(dir).sort()) {
      if (options.filter && shouldIgnoreSkillInstallEntry(name)) continue;
      const path = join(dir, name);
      const child = rel ? `${rel}/${name}` : name;
      const st = lstatSync(path);
      if (st.isDirectory()) {
        hash.update(JSON.stringify([child, "dir"]));
        visit(child, depth + 1);
        continue;
      }
      if (!st.isFile() || st.nlink !== 1) throw new Error("Plugin link or special file rejected");
      if (++files > 500 || bytes + st.size > 32 * 1024 * 1024) throw new Error("Plugin directory exceeds size limits");
      let data: Buffer = readFileSync(path);
      if (options.textOnly && (!/\.(?:md|txt)$/i.test(child) || data.includes(0)))
        throw new Error("Skill requires explicit recovery");
      if (child === "SKILL.md" && options.rewriteName) {
        data = Buffer.from(rewriteSkillFrontmatterName(data.toString("utf8"), options.rewriteName));
      }
      bytes += data.byteLength;
      if (bytes > 32 * 1024 * 1024) throw new Error("Plugin directory exceeds size limits");
      hash.update(JSON.stringify([child, createHash("sha256").update(data).digest("hex")]));
      if (target) writeFileSync(join(target, name), data, { flag: "wx", mode: 0o600, flush: true });
    }
    if (target) flushDirectory(target);
  };
  visit("", 0);
  return hash.digest("hex");
}

export function existingTree(path: string) {
  return lstatSync(path, { throwIfNoEntry: false }) ? pluginTree(path) : null;
}

function objectPath(root: string, digest: string) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid plugin digest");
  return join(root, digest);
}

export class PluginFiles {
  private readonly root: string;
  private readonly skills: SkillStoreService;
  readonly #claims: NativeObjectClaims | undefined;
  constructor(skills: SkillStoreService, claims?: NativeObjectClaims) {
    this.#claims = claims;
    this.skills = skills;
    this.root = join(dirname(skills.rootDir), "plugin-objects");
  }

  adopt(version: BundleVersion) {
    this.#claims?.adopt(this.root, version);
  }

  collectUncommitted(now: number) {
    this.#claims?.collect(this.root, now);
  }

  #scratch(kind: "stage" | "revision", destination: string) {
    const library = dirname(this.root);
    let staging = containedPluginPath(library, join(this.root, ".staging"));
    mkdirSync(staging, { recursive: true, mode: 0o700 });
    // Some installations mount the object store or the live Skill directory
    // separately. Create the candidate on the target device before copying.
    const device = lstatSync(destination).dev;
    if (lstatSync(staging).dev !== device) {
      staging = containedPluginPath(library, join(destination, ".ramulus-plugin-staging"));
      mkdirSync(staging, { recursive: true, mode: 0o700 });
      if (lstatSync(staging).dev !== device) throw new Error("Plugin staging filesystem mismatch");
    }
    const dir = mkdtempSync(join(staging, `.${kind}-${process.pid}-`));
    try {
      writeFileSync(join(dir, ".owner"), basename(dir), { flag: "wx", mode: 0o600, flush: true });
      flushDirectory(dir);
      flushDirectory(staging);
      return dir;
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  }

  /** Only unpublished scratch directories created by this protocol. An
   * unknown owner, live or reused PID, or interrupted ownership check retains
   * the scratch. Immutable revisions and delivery backups are outside it. */
  collectScratch(now: number) {
    if (!Number.isSafeInteger(now)) return;
    let budget = 8;
    for (const path of [
      join(this.root, ".staging"),
      join(this.root, "bundle", ".ramulus-plugin-staging"),
      join(this.root, "skill", ".ramulus-plugin-staging"),
      join(this.skills.rootDir, ".ramulus-plugin-staging"),
    ]) {
      if (!budget) break;
      try {
        const staging = containedPluginPath(dirname(this.root), path);
        if (existsSync(staging)) budget -= this.#collect(staging, now, budget);
      } catch {
        /* A missing or redirected volume cannot authorize collection elsewhere. */
      }
    }
  }

  #collect(staging: string, now: number, budget: number) {
    const entries = opendirSync(staging);
    let removed = 0;
    try {
      for (let remaining = 128; remaining > 0 && removed < budget; remaining--) {
        const entry = entries.readSync();
        if (!entry) break;
        const match = /^\.(?:stage|revision)-([1-9]\d{0,9})-[A-Za-z0-9]{6}$/.exec(entry.name);
        if (!match || !entry.isDirectory()) continue;
        try {
          const dir = containedPluginPath(staging, join(staging, entry.name));
          const marker = join(dir, ".owner");
          const stat = lstatSync(marker);
          if (
            !stat.isFile() ||
            stat.nlink !== 1 ||
            stat.size !== entry.name.length ||
            now - Math.max(stat.mtimeMs, lstatSync(dir).mtimeMs) < 86400000 ||
            readFileSync(marker, "utf8") !== entry.name
          )
            continue;
          try {
            process.kill(Number(match[1]), 0);
            continue;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
          }
          rmSync(dir, { recursive: true });
          removed++;
        } catch {
          // Retain unrecognized or inaccessible work for a later startup.
        }
      }
    } finally {
      entries.closeSync();
    }
    return removed;
  }

  /** Discard preliminary copies without registering objects or replacing live files. */
  inspect<T>(
    source: string,
    name: string,
    kind: "bundle" | "skill",
    read: (candidate: { dir: string; digest: string; destination: string }) => T,
    rewriteName?: string,
  ) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error("Invalid plugin name");
    const temp = this.#scratch("stage", dirname(this.root));
    try {
      const dir = join(temp, name);
      const digest = pluginTree(source, {
        copyTo: dir,
        filter: kind === "bundle",
        ...(rewriteName ? { rewriteName } : {}),
      });
      const destination = containedPluginPath(
        dirname(this.root),
        join(objectPath(join(this.root, kind), digest), name),
      );
      return read({ dir, digest, destination });
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }

  /** Publish only fully copied, synced objects. No live Library path is changed here. */
  stage(
    source: string,
    name: string,
    kind: "bundle" | "skill",
    options: { rewriteName?: string; repair?: boolean } = {},
  ) {
    const { rewriteName, repair } = options;
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw new Error("Invalid plugin name");
    const store = containedPluginPath(dirname(this.root), join(this.root, kind));
    mkdirSync(store, { recursive: true, mode: 0o700 });
    const rel = relative(realpathSync(source), realpathSync(store));
    if (!isAbsolute(rel) && rel.split(sep)[0] !== "..") throw new Error("Plugin source contains its object store");
    const temp = this.#scratch("stage", store);
    try {
      const copyTo = join(temp, name);
      const digest = pluginTree(source, { copyTo, filter: kind === "bundle", ...(rewriteName ? { rewriteName } : {}) });
      const parent = containedPluginPath(store, objectPath(store, digest));
      const dir = join(parent, name);
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      this.#claims?.release(this.root, kind, digest, name);
      const current = existingTree(dir);
      if (current !== digest) {
        let preserved: string | undefined;
        if (current !== null) {
          // An explicit repair can supply the same release again. Never
          // overwrite the damaged object, even if the clean copy is valid.
          if (!repair || pluginTree(copyTo) !== digest) throw new Error("Plugin object digest mismatch");
          const quarantine = mkdtempSync(join(parent, ".damaged-"));
          preserved = join(quarantine, name);
          renameSync(dir, preserved);
        }
        try {
          if (preserved) {
            flushDirectory(dirname(preserved));
            flushDirectory(parent);
          }
          if (!repair && current === null) this.#claims?.reserve(this.root, kind, digest, name, copyTo);
          renameSync(copyTo, dir);
          flushDirectory(parent);
          flushDirectory(store);
          if (pluginTree(dir) !== digest) throw new Error("Plugin object digest mismatch");
        } catch (error) {
          if (preserved && !lstatSync(dir, { throwIfNoEntry: false })) {
            renameSync(preserved, dir);
            flushDirectory(parent);
          }
          throw error;
        }
      }
      return { digest, dir };
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }

  /** Only touch Host-owned paths while recovering. Never read the old
   * checkout, an arbitrary registry path or a publisher's remote source. */
  verifyBundle(name: string, digest: string, path: string) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) throw Error("Invalid plugin name");
    const library = dirname(this.root);
    const legacy = join(library, "plugins", name);
    const object = join(objectPath(join(this.root, "bundle"), digest), name);
    const installed = resolve(path);
    const migrated = installed === resolve(legacy);
    if (!migrated && installed !== resolve(object)) throw Error("Plugin path changed");
    const checked = containedPluginPath(library, installed);
    if (pluginTree(checked, { filter: migrated }) !== digest) throw Error("Plugin object digest mismatch");
  }

  verifySkill(name: string, digest: string, textOnly = false) {
    const path = this.skillObject(digest, name);
    if (textOnly) {
      if (pluginTree(path, { textOnly }) !== digest) throw Error("Plugin Skill revision digest mismatch");
      return;
    }
    const current = existingTree(path);
    if (current === digest) return;
    // A missing object can be reconstructed from an identical local Skill.
    // Preserve mismatched objects and user edits for explicit recovery.
    if (current !== null) throw Error("Plugin Skill revision digest mismatch");
    const projection = this.projectionPath(name);
    if (existingTree(projection) !== digest || this.stage(projection, name, "skill").digest !== digest)
      throw Error("Plugin Skill revision missing");
  }

  projectionPath(name: string) {
    return containedPluginPath(dirname(this.root), this.skills.skillDirPath(name));
  }

  skillObject(digest: string, name: string) {
    this.skills.skillDirPath(name);
    return containedPluginPath(dirname(this.root), join(objectPath(join(this.root, "skill"), digest), name));
  }

  /** Never symlink an immutable object into an editable native home. */
  copyRevision(name: string, digest: string, dest: string) {
    const source = this.skillObject(digest, name);
    const library = dirname(this.root);
    const rel = relative(library, dest);
    if (!isAbsolute(rel) && rel.split(sep)[0] !== "..") containedPluginPath(library, dest);
    if (pluginTree(source) !== digest) throw new Error("Plugin Skill revision digest mismatch");
    if (existingTree(dest) === digest) return;
    if (existsSync(dest)) throw new Error("Plugin Skill projection changed locally");
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    // Native homes and even the Library Skill directory can be mount
    // points. The final rename must stay on the destination filesystem.
    const local = resolve(dirname(dest)) === resolve(this.skills.rootDir);
    const temp = local
      ? this.#scratch("revision", this.skills.rootDir)
      : mkdtempSync(join(dirname(dest), ".revision-"));
    try {
      const copyTo = join(temp, "files");
      if (pluginTree(source, { copyTo }) !== digest) throw new Error("Plugin Skill revision digest mismatch");
      renameSync(copyTo, dest);
      flushDirectory(dirname(dest));
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }

  #backup(item: PendingDelivery) {
    return containedPluginPath(
      dirname(this.root),
      join(this.skills.rootDir, `.previous-${resourceDigest([item.id, item.generation, item.name])}`),
    );
  }

  /** A quarantine advances the generation. Recover a verified backup under
   * the previous generation's name before its delivery is superseded. */
  restoreBefore(item: PendingDelivery) {
    if (!item.before) return;
    const dest = this.projectionPath(item.name);
    if (lstatSync(dest, { throwIfNoEntry: false })) return;
    const backup = this.#backup(item);
    if (existingTree(backup) !== item.before) return;
    renameSync(backup, dest);
    flushDirectory(this.skills.rootDir);
  }

  /** An interruption between the two renames leaves an identifiable backup beside the destination. */
  deliver(item: PendingDelivery) {
    const dest = this.projectionPath(item.name);
    const root = this.skills.rootDir;
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const backup = this.#backup(item);
    const current = existingTree(dest);
    const saved = existingTree(backup);
    if (saved && saved !== item.before) throw new Error("Backup changed locally");
    if (current !== item.after) {
      if (current !== item.before && !(current === null && saved === item.before)) {
        throw new Error("Skill changed locally");
      }
      if (current && saved) throw new Error("Skill delivery conflict");
      if (current) {
        renameSync(dest, backup);
        flushDirectory(root);
      }
      try {
        if (item.after) this.copyRevision(item.name, item.after, dest);
      } catch (error) {
        if (!lstatSync(dest, { throwIfNoEntry: false }) && existsSync(backup)) renameSync(backup, dest);
        throw error;
      }
    }
    if (existingTree(dest) !== item.after) throw new Error("Skill delivery conflict");
    if (existsSync(backup) && existingTree(backup) === item.before) rmSync(backup, { recursive: true });
    flushDirectory(root);
  }
}
