import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { LibraryEntry, LibrarySkill } from "@ramulus/core";
import { CommandError } from "../command-error.ts";
import type { CommandStore, SkillRevision } from "../ports.ts";
import { LibraryFileStage } from "./file-stage.ts";
import { fingerprints } from "./native-sync/skill-variants.ts";
import { PluginFiles, pluginTree } from "./plugin-files.ts";
import { assertSafeSkillRelPath, copySkillDirFiltered, SkillStoreService } from "./skill-store.ts";

function tree(path: string) {
  const files = fingerprints(path, true);
  if (!files) throw new Error("Cannot read the complete Skill directory");
  const digest = createHash("sha256")
    .update(JSON.stringify([...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))))
    .digest("hex");
  return { digest, count: [...files.keys()].filter((p) => !p.endsWith("/")).length };
}

function archive(store: SkillStoreService, digest: string) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid Skill snapshot ID");
  return join(dirname(store.rootDir), "skill-history", digest);
}

function checkedArchive(store: SkillStoreService, ref?: SkillRevision | null) {
  if (ref) {
    const path = archive(store, ref.digest);
    if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory() && tree(path).digest === ref.digest) return path;
  }
  throw new CommandError("invalid_revision", "The complete Skill revision is unavailable. No files were replaced.");
}

/** DB rows own the mapping from entry and revision to immutable file content. The
 * content store is never used as a writable symlink destination. */
export function skillHistory(store: SkillStoreService) {
  return {
    capture(entry: LibraryEntry, pluginDigest?: string | null): SkillRevision | null {
      const skill = entry.resource;
      if (skill.kind !== "skill") return null;
      // Bundle delivery updates the editable directory only after this transaction commits.
      // Snapshot the immutable object registered for this revision, including its assets.
      const source = pluginDigest
        ? new PluginFiles(store).skillObject(pluginDigest, skill.name)
        : store.skillDirPath(skill.name);
      if (pluginDigest && pluginTree(source) !== pluginDigest) throw new Error("Plugin Skill revision digest mismatch");
      if (!existsSync(join(source, "SKILL.md"))) return null;
      if (!skill.linkedDir && lstatSync(source).isSymbolicLink()) return null;
      if (skill.assetFiles?.some((file) => !existsSync(join(source, assertSafeSkillRelPath(file))))) return null;
      const parent = join(dirname(store.rootDir), "skill-history");
      mkdirSync(parent, { recursive: true, mode: 0o700 });
      const disk = !skill.linkedDir ? tree(source) : undefined;
      if (disk && existsSync(archive(store, disk.digest))) {
        checkedArchive(store, disk);
        return { ...disk, origin: entry.origin };
      }
      const temp = mkdtempSync(join(parent, ".capture-"));
      try {
        copySkillDirFiltered(source, temp);
        const captured = tree(temp);
        if (disk && disk.digest !== captured.digest) throw new Error("Skill files changed while capturing revision");
        const path = archive(store, captured.digest);
        if (existsSync(path)) checkedArchive(store, captured);
        else renameSync(temp, path);
        return { ...captured, origin: entry.origin };
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    },
    available(ref: SkillRevision) {
      try {
        checkedArchive(store, ref);
        return true;
      } catch {
        return false;
      }
    },
  };
}

export function materializePinnedSkill(
  store: SkillStoreService,
  repo: Pick<CommandStore, "skillRevision">,
  entryId: string,
  revision: number,
) {
  const ref = repo.skillRevision?.(entryId, revision);
  const source = checkedArchive(store, ref);
  const root = join(dirname(store.rootDir), "canonical-skills");
  const slug = createHash("sha256").update(entryId).digest("hex");
  const dest = join(root, `${slug}-${revision}-${ref?.digest}`);
  if (!lstatSync(dest, { throwIfNoEntry: false })) {
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const temp = mkdtempSync(join(root, ".pinned-"));
    try {
      copySkillDirFiltered(source, temp);
      if (tree(temp).digest !== ref?.digest) throw new Error("Pinned Skill failed verification");
      renameSync(temp, dest);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  if (!lstatSync(dest).isDirectory() || tree(dest).digest !== ref?.digest)
    throw new Error("The pinned Skill copy has local edits");
  return dest;
}

/** Export a restorable directory separately from a portable package manifest.
 * The parent is operator-selected. No previously existing file is replaced. */
export function exportSkillRevision(
  store: SkillStoreService,
  repo: CommandStore,
  entryId: string,
  revision: number,
  parent: string,
) {
  const resource = repo.libraryEntryRevision(entryId, revision);
  const ref = repo.skillRevision?.(entryId, revision);
  if (!ref || resource?.kind !== "skill" || !isAbsolute(parent))
    throw new CommandError("invalid", "Choose an existing absolute folder and a complete Skill revision.");
  const source = checkedArchive(store, ref);
  const folder = realpathSync(parent);
  const root = realpathSync(dirname(store.rootDir));
  if (folder === root || folder.startsWith(root + sep))
    throw new CommandError("invalid", "Choose a folder outside the Library");
  const path = join(folder, `${basename(store.skillDirPath(resource.name))}-rev-${revision}`);
  mkdirSync(path, { mode: 0o700 });
  try {
    copySkillDirFiltered(source, path);
    if (tree(path).digest !== ref.digest) throw new Error("Skill export failed verification");
    return { path, digest: ref.digest, count: ref.count, revision };
  } catch (error) {
    rmSync(path, { recursive: true, force: true });
    throw error;
  }
}

/** Prepare full file changes inside the command transaction, preserving the old
 * directory through the receipt commit. Source installers supply their own stage. */
export function prepareSkillCommand(
  store: SkillStoreService,
  repo: CommandStore,
  skill: LibrarySkill,
  previous?: LibraryEntry,
  restore?: number,
) {
  if (!repo.afterRollback) throw new CommandError("unsupported", "Skill staging unavailable");
  const before = previous?.resource;
  if (skill.linkedDir && !restore) {
    if (before?.kind === "skill" && before.name !== skill.name)
      throw new CommandError("invalid", "Unlink before renaming a linked Skill");
    const existing = lstatSync(store.skillDirPath(skill.name), { throwIfNoEntry: false });
    store.ensureMaterialized(skill);
    if (!existing)
      repo.afterRollback?.(() => {
        if (store.linkedTarget(skill.name) === resolve(skill.linkedDir ?? "")) rmSync(store.skillDirPath(skill.name));
      });
    return;
  }
  const stage = new LibraryFileStage(dirname(store.rootDir));
  repo.afterRollback(() => {
    try {
      stage.rollback();
    } finally {
      stage.close();
    }
  });
  repo.afterCommit(() => stage.close());
  const candidate = new SkillStoreService(stage.root);
  const dir = candidate.skillDirPath(skill.name);
  const target = store.skillDirPath(skill.name);
  try {
    if (!previous && lstatSync(target, { throwIfNoEntry: false }))
      throw new Error("The destination Skill directory already exists");
    if (restore && previous) {
      const ref = repo.skillRevision?.(previous.id, restore);
      copySkillDirFiltered(checkedArchive(store, ref), dir);
      if (tree(dir).digest !== ref?.digest) throw new Error("Skill revision verification failed");
    } else {
      if (before?.kind === "skill" && store.exists(before.name)) {
        const src = store.skillDirPath(before.name);
        copySkillDirFiltered(src, dir);
        if (!before.linkedDir && tree(src).digest !== tree(dir).digest)
          throw new Error("The Skill contains unsupported files");
        for (const path of Object.keys(before.references ?? {})) {
          if (!Object.hasOwn(skill.references ?? {}, path))
            rmSync(join(dir, "references", assertSafeSkillRelPath(path)), { force: true });
        }
      }
      candidate.syncFromResource(skill);
    }
    if (before?.kind === "skill" && before.name !== skill.name) {
      if (existsSync(target)) throw new Error("The destination Skill directory already exists");
      stage.replace(store.skillDirPath(before.name));
    }
    stage.replace(target, dir);
    stage.publish();
  } catch (error) {
    if (error instanceof CommandError) throw error;
    throw new CommandError("library_changed", error instanceof Error ? error.message : String(error));
  }
}

/** Cross-Host plans require verified local bytes, including the live tree for an unpinned target. */
export function matchesSkillRevision(
  store: SkillStoreService,
  ref: SkillRevision | null | undefined,
  liveName?: string,
) {
  if (!ref) return false;
  try {
    checkedArchive(store, ref);
    return !liveName || tree(store.skillDirPath(liveName)).digest === ref.digest;
  } catch {
    return false;
  }
}
