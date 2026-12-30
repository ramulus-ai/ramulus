import { lstat, opendir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { LibrarySkillStorage } from "@ramulus/core";
import type { SkillStoreService } from "./skill-store.ts";

/** On-demand logical sizes only. Never follow links or infer that an archive is safe to delete. */
export async function inspectSkillStorage(
  store: Pick<SkillStoreService, "rootDir">,
  references: readonly { digest: string; refs: number }[],
  signal?: AbortSignal,
): Promise<LibrarySkillStorage> {
  const root = join(dirname(store.rootDir), "skill-history");
  const pending = new Set(references.map((item) => item.digest));
  const report: LibrarySkillStorage = {
    revisionReferences: references.reduce((sum, item) => sum + item.refs, 0),
    referencedSnapshots: pending.size,
    storedSnapshots: 0,
    storedBytes: 0,
    outsideHistorySnapshots: 0,
    outsideHistoryBytes: 0,
    missingSnapshots: null,
    complete: true,
  };
  // Keep the diagnostic bounded even if another program has populated the archive directory.
  let remaining = 50_000;
  async function scan(dir: string, depth: number, outside = false): Promise<void> {
    if (depth > 64) {
      report.complete = false;
      return;
    }
    for await (const child of await opendir(dir)) {
      signal?.throwIfAborted();
      if (--remaining < 0) {
        report.complete = false;
        return;
      }
      const path = join(dir, child.name);
      if (depth === 0 && !/^[0-9a-f]{64}$/.test(child.name)) continue;
      if (child.isDirectory()) {
        if (depth === 0) {
          report.storedSnapshots++;
          const untracked = !pending.delete(child.name);
          if (untracked) report.outsideHistorySnapshots++;
          await scan(path, depth + 1, untracked);
        } else await scan(path, depth + 1, outside);
      } else if (depth > 0 && child.isFile()) {
        const stat = await lstat(path);
        if (!stat.isFile()) {
          report.complete = false;
          continue;
        }
        report.storedBytes += stat.size;
        if (outside) report.outsideHistoryBytes += stat.size;
      } else report.complete = false;
    }
  }
  try {
    const stat = await lstat(root).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") throw err;
      return null;
    });
    if (stat?.isDirectory()) await scan(root, 0);
    else if (stat) report.complete = false;
  } catch {
    signal?.throwIfAborted();
    report.complete = false;
  }
  if (report.complete) report.missingSnapshots = pending.size;
  return report;
}
