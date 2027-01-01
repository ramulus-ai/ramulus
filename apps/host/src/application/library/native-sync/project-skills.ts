import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { LibrarySkill, ProjectSkillComparison } from "@ramulus/core";
import type { NativeAppliedRecord } from "../../ports.ts";
import { pluginTree } from "../plugin-files.ts";
import { materializePinnedSkill } from "../skill-history.ts";
import { copySkillDirFiltered, type SkillStoreService } from "../skill-store.ts";
import { sha256Hex } from "./markers.ts";
import type { NativePluginSkills } from "./plugin-skills.ts";
import {
  atDestination,
  type ProjectDelivery,
  type ProjectItem,
  projectConflict,
  projectDestination,
  projectFailure,
  projectRecord,
} from "./project-ownership.ts";
import { nativeSkillLink } from "./skill-swap.ts";
import { fingerprints } from "./skill-variants.ts";

export interface ProjectSkill {
  entryId: string;
  skill: LibrarySkill;
  revision: number;
  executor: string;
  pinned: boolean;
}

export function projectSkillTree(path: string) {
  const files = fingerprints(path, true);
  if (!files) throw new Error("Unable to verify all files in this Skill");
  return { files, hash: sha256Hex(JSON.stringify([...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))) };
}

function inspect(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (stat.isSymbolicLink()) {
    const source = resolve(dirname(path), readlinkSync(path));
    return { mode: "link", hash: sha256Hex(source), source, files: null };
  }
  if (!stat.isDirectory()) throw new Error("Expected a Skill directory");
  return { mode: "copy", ...projectSkillTree(path), source: null };
}

/** Plugin deliveries have isolated projections and a complete package digest.
 * A dangling or redirected link is not evidence of an installed revision. */
export function verifiedPluginSkill(record: NativeAppliedRecord) {
  const meta = record.meta;
  if (!meta?.pluginDigest || meta.pluginDigest !== record.hash) return false;
  try {
    if (meta.delivery === "link")
      return !!meta.link && nativeSkillLink(record.path) === meta.link && pluginTree(meta.link) === meta.pluginDigest;
    return meta.delivery === "copy" && pluginTree(record.path) === meta.pluginDigest;
  } catch {
    return false;
  }
}

export function verifiedProjectSkill(record: NativeAppliedRecord) {
  if (record.meta?.pluginDigest) return verifiedPluginSkill(record);
  try {
    const root = record.meta?.root;
    if (!root || !atDestination(record, root, record.path)) return false;
    const disk = inspect(record.path);
    return (
      disk &&
      disk.mode === record.meta?.mode &&
      disk.hash === record.hash &&
      (!disk.source ||
        (disk.source === record.meta?.source && projectSkillTree(disk.source).hash === record.meta?.sourceHash))
    );
  } catch {
    return false;
  }
}

export function compareProjectSkill(path: string, source: string) {
  try {
    const own = inspect(path);
    if (!own?.files) return { comparison: "unknown" as const };
    const wanted = projectSkillTree(source);
    const changedFiles = [...new Set([...own.files.keys(), ...wanted.files.keys()])]
      .filter((name) => own.files.get(name) !== wanted.files.get(name))
      .sort();
    return {
      comparison: changedFiles.length ? ("different" as const) : ("same" as const),
      changedFiles: changedFiles.slice(0, 24),
    };
  } catch {
    return { comparison: "unknown" as const };
  }
}

/** Only compare ordinary text from two unchanged trees. The request supplies no
 * paths and a file added after the conflict cannot be read using its old ID. */
function readComparison(
  root: string,
  path: string,
  destination: string,
  ownHash: string,
  source: string,
  sourceHash: string,
): ProjectSkillComparison {
  const verify = () => {
    if (
      projectDestination(root, path) !== destination ||
      !lstatSync(path).isDirectory() ||
      !lstatSync(source).isDirectory()
    )
      throw Error("Directory changed");
    const own = projectSkillTree(path),
      wanted = projectSkillTree(source);
    if (own.hash !== ownHash || wanted.hash !== sourceHash) throw Error("Files changed");
    return { own, wanted };
  };
  const { own, wanted } = verify();
  const out: ProjectSkillComparison = { files: [], omitted: 0 };
  let remaining = 48 * 1024;
  const read = (base: string, file: string, present: boolean) => {
    if (!present) return "";
    const bytes = readFileSync(join(base, file));
    if (bytes.length > remaining || bytes.includes(0)) return null;
    const text = new TextDecoder("utf-8", { fatal: false }).decode(bytes);
    if (text.includes("\ufffd") || text.split("\n").length > 400) return null;
    remaining -= bytes.length;
    return text;
  };
  for (const file of new Set([...own.files.keys(), ...wanted.files.keys()])) {
    if (file.endsWith("/") || own.files.get(file) === wanted.files.get(file)) continue;
    if (!/\.(md|mdx|txt)$/i.test(file) || out.files.length >= 12) {
      out.omitted++;
      continue;
    }
    const project = read(path, file, own.files.has(file));
    const library = read(source, file, wanted.files.has(file));
    if (project === null || library === null || project === library) {
      out.omitted++;
      continue;
    }
    out.files.push({ path: file, project, library });
  }
  verify();
  return out;
}

export function syncProjectSkills(
  ctx: ProjectDelivery,
  store: SkillStoreService,
  plugins: NativePluginSkills,
  executor: string,
  subdir: string,
  items: ProjectSkill[],
  delivery: "link" | "copy",
) {
  const previous = ctx.repo.nativeApplied(`ws:${ctx.workspaceId}:${executor}`).filter((r) => r.kind === "skill");
  if (!items.length && !previous.length) return;
  const groups = new Map<string, ProjectSkill[]>();
  for (const item of items) {
    const matches = groups.get(item.skill.name) ?? [];
    matches.push(item);
    groups.set(item.skill.name, matches);
  }
  for (const root of ctx.roots) {
    const local = previous.filter((r) => dirname(resolve(r.path)) === join(root, subdir));
    const desired = ctx.activeRoots.has(root) ? groups : new Map<string, ProjectSkill[]>();
    for (const name of new Set([...desired.keys(), ...local.map((r) => r.entryKey)])) {
      const path = join(root, subdir, name);
      const prev = local.find((r) => r.entryKey === name && resolve(r.path) === path);
      const group = desired.get(name) ?? [];
      const target = group[0];
      const item: ProjectItem = {
        kind: "skill",
        entryKey: name,
        name,
        entryId: target?.entryId ?? prev?.entryId ?? null,
        revision: target?.revision,
        executors: group.map((t) => t.executor),
      };
      try {
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)) throw new Error("Invalid Skill directory name");
        // Only the plugin delivery owner can change package-backed Skills.
        // It checks parent paths, pins, local edits and in-flight readers.
        if (target && ctx.repo.libraryEntry(target.entryId)?.pluginBundle) {
          const written = plugins.deliver(
            {
              workspaceId: ctx.workspaceId,
              root,
              mirror: root !== ctx.primary,
              executor,
              entryId: target.entryId,
              revision: target.revision,
              ...(executor === "shared-agents" ? { affectedExecutors: group.map((t) => t.executor) } : {}),
              name,
              path,
              delivery,
              now: ctx.now,
              problems: ctx.problems,
            },
            prev,
          );
          if (written && root === ctx.primary) ctx.exclude.add(`${subdir}/${name}/`);
          continue;
        }
        const destination = projectDestination(root, path);
        if (
          !target &&
          prev &&
          (prev.meta?.pluginDigest || (prev.entryId && ctx.repo.libraryEntry(prev.entryId)?.pluginBundle))
        ) {
          plugins.withdraw(prev);
          continue;
        }
        const current = inspect(path);
        const owned =
          !!prev &&
          atDestination(prev, root, path) &&
          prev.meta?.mode === current?.mode &&
          prev.hash === current?.hash &&
          prev.entryId === item.entryId &&
          (!current.source || current.source === prev.meta?.source);
        if (!target) {
          if (current && !owned) {
            projectConflict(
              ctx,
              executor,
              item,
              path,
              "user_modified",
              current.hash,
              null,
              "The project copy has changed and was kept.",
            );
          } else if (current && owned) {
            retire(path, current.hash);
          }
          if (prev) ctx.repo.deleteNativeApplied(prev.id);
          continue;
        }
        if (group.some((t) => t.entryId !== target.entryId || t.revision !== target.revision)) {
          projectConflict(
            ctx,
            executor,
            item,
            path,
            "user_owned_clash",
            current?.hash ?? null,
            null,
            "Targets require different Skill revisions at the same path.",
          );
          continue;
        }
        const source = resolve(
          target.pinned
            ? materializePinnedSkill(store, ctx.repo, target.entryId, target.revision)
            : store.ensureMaterialized(target.skill),
        );
        const sourceTree = projectSkillTree(source);
        const sameSource = prev?.meta?.source === source && prev.meta.sourceHash === sourceTree.hash;
        const unchanged =
          owned &&
          sameSource &&
          (current.mode === delivery || (delivery === "link" && prev?.meta?.fallback === "copy"));
        if (current && !owned) {
          const changes = compareProjectSkill(path, source).changedFiles;
          if (
            !projectConflict(
              ctx,
              executor,
              item,
              path,
              prev?.meta?.projectVersion ? "user_modified" : "user_owned_clash",
              current.hash,
              sha256Hex(JSON.stringify([delivery, source, sourceTree.hash])),
              "A project Skill already exists. Its files were kept.",
              {
                changes: changes ?? [],
                compare:
                  current.files && changes?.length
                    ? () => readComparison(root, path, destination, current.hash, source, sourceTree.hash)
                    : undefined,
                replace: !!current.files,
                importCopy:
                  !!current.files &&
                  !target.pinned &&
                  !target.skill.linkedDir &&
                  !!prev &&
                  prev.entryId === target.entryId &&
                  prev.meta?.mode === "copy" &&
                  atDestination(prev, root, path),
              },
            )
          )
            continue;
          const files = [...(current.files?.keys() ?? [])].filter((p) => !p.endsWith("/")).map((p) => join(path, p));
          if (!files.length || !ctx.backupFiles(files)) throw new Error("Could not back up the project Skill");
        }
        // A managed link follows changes in its own target. Only replace it when its destination or mode changes.
        const keep = unchanged || (owned && current.source === source && delivery === "link");
        const result = keep ? current : replaceSkill(root, path, destination, source, delivery, current?.hash ?? null);
        if (!result) throw new Error("The project Skill was not written");
        const record = projectRecord(ctx, root, executor, item, path, result.hash, {
          mode: result.mode,
          source,
          sourceHash: sourceTree.hash,
          ...(result.mode !== delivery ? { fallback: "copy" } : {}),
        });
        if (!unchanged || prev?.meta?.revision !== String(target.revision)) ctx.repo.saveNativeApplied(record);
        if (root === ctx.primary) ctx.exclude.add(`${subdir}/${name}/`);
      } catch (error) {
        projectFailure(ctx, executor, item, path, error);
      }
    }
  }
}

function retire(path: string, hash: string) {
  const old = join(dirname(path), `.ramulus-old-${randomUUID()}`);
  renameSync(path, old);
  try {
    if (inspect(old)?.hash !== hash) throw new Error("The project Skill changed before removal");
  } catch (error) {
    renameSync(old, path);
    throw error;
  }
  rmSync(old, { recursive: true, force: true });
}

function replaceSkill(
  root: string,
  path: string,
  destination: string,
  source: string,
  delivery: string,
  before: string | null,
) {
  const tmp = join(dirname(path), `.ramulus-new-${randomUUID()}`);
  const old = join(dirname(path), `.ramulus-old-${randomUUID()}`);
  let moved = false;
  let placed = false;
  mkdirSync(dirname(path), { recursive: true });
  try {
    if (delivery === "link") {
      try {
        symlinkSync(source, tmp, process.platform === "win32" ? "junction" : "dir");
      } catch {
        copySkillDirFiltered(source, tmp);
      }
    } else copySkillDirFiltered(source, tmp);
    const staged = inspect(tmp);
    if (!staged || projectDestination(root, path) !== destination || (inspect(path)?.hash ?? null) !== before)
      throw new Error("The project Skill changed during delivery");
    if (before !== null) {
      renameSync(path, old);
      moved = true;
      if (inspect(old)?.hash !== before) throw new Error("The project Skill changed during delivery");
    }
    renameSync(tmp, path);
    placed = true;
    if (moved) rmSync(old, { recursive: true, force: true });
    return staged;
  } catch (error) {
    if (moved && !placed) renameSync(old, path);
    throw error;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
