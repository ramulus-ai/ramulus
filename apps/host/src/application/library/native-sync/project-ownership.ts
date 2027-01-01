import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { NativeSyncProblem, ProjectSkillComparison } from "@ramulus/core";
import type { CommandStore, NativeAppliedRecord } from "../../ports.ts";
import { sha256Hex } from "./markers.ts";

/** Keep disk locations and deferred reads private. Dropping an old problem releases its reader. */
export const comparisonReaders = new WeakMap<NativeSyncProblem, () => ProjectSkillComparison>();

export interface ProjectDelivery {
  repo: CommandStore;
  workspaceId: string;
  primary: string;
  roots: readonly string[];
  activeRoots: ReadonlySet<string>;
  exclude: Set<string>;
  problems: NativeSyncProblem[];
  now: number;
  backup: (file: string) => boolean;
  backupFiles: (files: string[]) => boolean;
  force: ReadonlySet<string>;
}

export type ProjectItem = Pick<NativeAppliedRecord, "kind" | "entryId" | "entryKey"> & {
  name: string;
  revision?: number | undefined;
  executors?: string[] | undefined;
};

/** Check each existing parent without traversing symlinks in the repository. */
export function projectDestination(root: string, path: string): string {
  const rel = relative(root, path);
  if (!rel || isAbsolute(rel) || rel.split(sep).includes("..")) throw new Error("Invalid project destination");
  let parent = root;
  for (const part of relative(root, dirname(path)).split(sep).filter(Boolean)) {
    parent = join(parent, part);
    const info = lstatSync(parent, { throwIfNoEntry: false });
    if (info && !info.isDirectory()) throw new Error("Expected regular project directories");
  }
  return join(realpathSync(root), rel);
}

export function projectRecord(
  ctx: ProjectDelivery,
  root: string,
  executor: string,
  item: ProjectItem,
  path: string,
  hash: string,
  fields: Record<string, string>,
): NativeAppliedRecord {
  const key = `ws:${ctx.workspaceId}:${executor}`;
  const rel = relative(root, path);
  const mirror = root !== ctx.primary;
  return {
    id: `${key}:${item.kind}:${item.entryKey}${mirror ? `:${sha256Hex(root)}` : ""}`,
    executor: key,
    kind: item.kind,
    entryKey: item.entryKey,
    entryId: item.entryId,
    path,
    hash,
    syncedAt: ctx.now,
    meta: {
      ...fields,
      projectVersion: "2",
      root,
      destination: projectDestination(root, path),
      ...(item.revision !== undefined ? { revision: String(item.revision) } : {}),
      ...(mirror ? { mirrorFile: rel } : {}),
    },
  };
}

export function atDestination(record: NativeAppliedRecord, root: string, path: string) {
  return (
    record.meta?.projectVersion === "2" &&
    record.meta.root === root &&
    resolve(record.path) === path &&
    record.meta.destination === projectDestination(root, path)
  );
}

/** An explicit choice applies only to the reviewed file, resource, revision and proposed bytes. */
export function projectConflict(
  ctx: ProjectDelivery,
  executor: string,
  item: ProjectItem,
  path: string,
  code: NativeSyncProblem["code"],
  current: string | null,
  desired: string | null,
  message: string,
  options: {
    compare?: (() => ProjectSkillComparison) | undefined;
    changes?: string[];
    replace?: boolean;
    importCopy?: boolean;
  } = {},
): boolean {
  const version = sha256Hex(JSON.stringify([ctx.workspaceId, executor, item, path, code, current, desired]));
  const id = `project:${version}`;
  if (options.replace && ctx.force.has(id)) return true;
  const problem: NativeSyncProblem = {
    id,
    workspaceId: ctx.workspaceId,
    executor: item.executors?.[0] ?? executor,
    ...(item.executors?.length ? { affectedExecutors: item.executors } : {}),
    kind: item.kind,
    entryId: item.entryId,
    name: item.name,
    path,
    code,
    message,
    detectedAt: ctx.now,
    projectReview: {
      changedFiles: options.changes?.slice(0, 24) ?? [],
      canReplace: !!options.replace,
      canImportCopy: !!options.importCopy,
      ...(options.compare ? { canCompare: true } : {}),
      ...(item.revision !== undefined ? { revision: item.revision } : {}),
    },
  };
  if (options.compare) comparisonReaders.set(problem, options.compare);
  ctx.problems.push(problem);
  return false;
}

export function projectFailure(
  ctx: ProjectDelivery,
  executor: string,
  item: ProjectItem,
  path: string,
  error: unknown,
) {
  projectConflict(
    ctx,
    executor,
    item,
    path,
    "io_error",
    null,
    null,
    error instanceof Error ? error.message : String(error),
  );
}
