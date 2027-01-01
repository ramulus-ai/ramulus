import { lstatSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { CommandStore, NativeAppliedRecord } from "../../ports.ts";
import { containedPluginPath, pluginTree, resourceDigest } from "../plugin-files.ts";
import { sha256Hex } from "./markers.ts";

// This namespace cannot be a workspace id. It is never returned by the run,
// activity or event APIs. The Host serializes native writes.
const namespace = "@native";
const kind = "nativeSwap";
interface Swap {
  receipt: NativeAppliedRecord;
  pid: number;
  staging: string;
  parentId: string;
  stagingId: string;
  before: { id: string; hash: string } | null;
  after: string;
  previousCopy?: Projection;
  candidateCopy?: Projection;
}

function exists(path: string) {
  return !!lstatSync(path, { throwIfNoEntry: false });
}
function identity(path: string) {
  const file = lstatSync(path, { bigint: true });
  return `${file.dev}:${file.ino}:${file.birthtimeNs}`;
}

export function nativeSkillHash(path: string) {
  const file = lstatSync(path);
  if (file.isSymbolicLink()) return resourceDigest(["link", readlinkSync(path)]);
  if (file.isDirectory()) return pluginTree(path);
  if (!file.isFile() || file.nlink !== 1 || file.size > 4 * 1024 * 1024) throw Error("Unexpected native file");
  return sha256Hex(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path)));
}
function exact(path: string, id: string, hash: string) {
  try {
    return identity(path) === id && nativeSkillHash(path) === hash;
  } catch {
    return false;
  }
}

interface Projection {
  link: string;
  digest: string;
  identity: string;
  parentId: string;
}

export function nativeSkillLink(path: string) {
  const target = readlinkSync(path);
  // Junctions on Windows can be returned with the extended path prefix.
  const normal =
    process.platform === "win32" && target.startsWith("\\\\?\\") ? target.slice(4).replace(/^UNC\\/i, "\\\\") : target;
  return resolve(dirname(path), normal);
}

function projection(library: string | undefined, receipt?: NativeAppliedRecord): Projection | undefined {
  const link = receipt?.meta?.link;
  const digest = receipt?.meta?.pluginDigest;
  if (
    !library ||
    !receipt ||
    !link ||
    !digest ||
    basename(link) !== basename(receipt.path) ||
    dirname(dirname(link)) !== join(library, "canonical-skills", "native", resourceDigest(receipt.id))
  )
    return;
  try {
    const path = containedPluginPath(library, link);
    return { link: path, digest, identity: identity(path), parentId: identity(dirname(path)) };
  } catch {
    return;
  }
}

function intact(library: string | undefined, receipt: NativeAppliedRecord, proof: Projection) {
  if (!library || !proof?.link) return false;
  try {
    if (
      basename(proof.link) !== basename(receipt.path) ||
      dirname(dirname(proof.link)) !== join(library, "canonical-skills", "native", resourceDigest(receipt.id))
    )
      return false;
    const path = containedPluginPath(library, proof.link);
    return identity(dirname(path)) === proof.parentId && exact(path, proof.identity, proof.digest);
  } catch {
    return false;
  }
}

// Only retire the exact private copy whose managed link we just removed.
// Never scan the projection store for unreferenced paths. Users can move
// links outside the set of managed native targets.
function retire(library: string | undefined, receipt: NativeAppliedRecord, proof?: Projection) {
  if (!proof || !intact(library, receipt, proof)) return;
  try {
    rmSync(proof.link, { recursive: true });
    removeEmpty(dirname(proof.link));
  } catch {
    /* Keep an unavailable or edited copy. */
  }
}

export function retireNativeSkillLink(library: string, receipt: NativeAppliedRecord) {
  retire(library, receipt, projection(library, receipt));
}

function received(path: string, receipt: NativeAppliedRecord, id: string, library?: string, copy?: Projection) {
  try {
    if (identity(path) !== id) return false;
    const meta = receipt.meta;
    if (!meta?.pluginDigest || !meta.link) return nativeSkillHash(path) === receipt.hash;
    // A symlink is only a reference. Check the bytes behind the link as
    // well as its destination before accepting the new revision.
    if (
      !library ||
      !lstatSync(path).isSymbolicLink() ||
      nativeSkillLink(path) !== meta.link ||
      basename(meta.link) !== basename(receipt.path) ||
      dirname(dirname(meta.link)) !== join(library, "canonical-skills", "native", resourceDigest(receipt.id))
    )
      return false;
    if (copy) return copy.link === meta.link && copy.digest === meta.pluginDigest && intact(library, receipt, copy);
    return pluginTree(containedPluginPath(library, meta.link)) === meta.pluginDigest;
  } catch {
    return false;
  }
}
function target(receipt: NativeAppliedRecord) {
  return receipt.meta?.router === "index" ? join(receipt.path, "SKILL.md") : receipt.path;
}
function removeEmpty(path: string) {
  try {
    rmdirSync(path);
  } catch {
    /* Preserve unknown files. */
  }
}

/** Completion is recorded only for the exact inode and bytes moved out of the
 * private staging directory. Never install a waiting candidate during recovery.
 * If a move was incomplete, restore the old target before normal reconciliation. */
function settle(repo: CommandStore, swap: Swap, library?: string) {
  const { receipt, staging, before, after } = swap;
  const path = target(receipt);
  const parent = dirname(path);
  if (
    dirname(staging) !== parent ||
    !/^\.ramulus-skill-[a-zA-Z0-9]{6}$/.test(basename(staging)) ||
    !lstatSync(parent).isDirectory() ||
    identity(parent) !== swap.parentId ||
    !lstatSync(staging).isDirectory() ||
    identity(staging) !== swap.stagingId
  )
    throw Error("Native delivery directory changed");
  const backup = join(staging, "previous");
  const candidate = join(staging, "candidate");
  const installed = !exists(candidate) && received(path, receipt, after, library, swap.candidateCopy);
  if (before && exists(backup) && identity(backup) === before.id) {
    // Restore the actual original even if an editor wrote through an open
    // descriptor during the move. Never delete a modified backup.
    if (!exists(path)) renameSync(backup, path);
    else if (
      installed &&
      exact(backup, before.id, before.hash) &&
      (!swap.previousCopy ||
        (nativeSkillLink(backup) === swap.previousCopy.link && intact(library, receipt, swap.previousCopy)))
    ) {
      rmSync(backup, { recursive: true });
      if (swap.previousCopy?.link !== receipt.meta?.link) retire(library, receipt, swap.previousCopy);
    }
  }
  if (!installed && received(candidate, receipt, after, library, swap.candidateCopy)) {
    rmSync(candidate, { recursive: true });
    if (
      !exists(path) ||
      (before && exact(path, before.id, before.hash) && swap.candidateCopy?.link !== swap.previousCopy?.link)
    ) {
      retire(library, receipt, swap.candidateCopy);
    }
  }
  repo.write(() => {
    if (installed) repo.saveNativeApplied(receipt);
    repo.plugins.eraseRecord(namespace, kind, receipt.id);
  });
  removeEmpty(staging);
  return installed;
}

export function recoverSkillSwaps(repo: CommandStore, library: string) {
  for (const row of repo.plugins.records(kind, namespace)) {
    const swap = row.data as Swap;
    try {
      if (swap.receipt.id !== row.id || swap.receipt.kind !== "skill") continue;
      if (swap.pid !== process.pid) {
        try {
          process.kill(swap.pid, 0);
          continue;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
        }
      }
      settle(repo, swap, library);
    } catch {
      // An unavailable volume or replaced ancestor is never authority to
      // delete anything. A conflicting new write will fail its insert-only claim.
    }
  }
}

export function writeNativeSkill(
  repo: CommandStore,
  path: string,
  previous: ((path: string) => boolean) | undefined,
  prepare: (candidate: string) => NativeAppliedRecord | undefined | void,
  library?: string,
  prior?: NativeAppliedRecord,
) {
  const parent = dirname(path);
  if (!lstatSync(parent).isDirectory()) throw Error("Invalid native directory");
  const staging = mkdtempSync(join(parent, ".ramulus-skill-"));
  const candidate = join(staging, "candidate");
  const backup = join(staging, "previous");
  let journaled = false;
  try {
    const receipt = prepare(candidate);
    if (!receipt) return;
    if (target(receipt) !== path) throw Error("Invalid native receipt");
    const before = previous ? { id: identity(path), hash: nativeSkillHash(path) } : null;
    const previousCopy =
      before && prior?.id === receipt.id && prior.path === path ? projection(library, prior) : undefined;
    const candidateCopy = projection(library, receipt);
    const swap: Swap = {
      ...(previousCopy ? { previousCopy } : {}),
      ...(candidateCopy ? { candidateCopy } : {}),
      receipt,
      staging,
      before,
      after: identity(candidate),
      pid: process.pid,
      parentId: identity(parent),
      stagingId: identity(staging),
    };
    repo.write(() =>
      repo.plugins.saveRecord({ workspace: namespace, owner: "native", kind, id: receipt.id, data: swap }, true),
    );
    journaled = true;
    try {
      if (previous) {
        renameSync(path, backup);
        if (!before || !exact(backup, before.id, before.hash) || !previous(backup))
          throw Error("Native target changed");
      }
      if (exists(path)) throw Error("Native target occupied");
      renameSync(candidate, path);
    } catch (error) {
      settle(repo, swap, library);
      throw error;
    }
    if (!settle(repo, swap, library)) throw Error("Native target changed");
  } finally {
    if (!journaled) {
      if (exists(candidate)) rmSync(candidate, { recursive: true });
      removeEmpty(staging);
    }
  }
}
