import { lstat, readlink, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import type { WorktreeDependencyCheck, WorktreeDependencyPlan } from "@ramulus/core";
import type { packageClosure } from "./sparse-packages.ts";

type Issue = WorktreeDependencyCheck["issues"][number];

// A filter must select exactly one directory. No embedded quotes, glob patterns,
// traversal, pnpm selector operators or arbitrary command fragments.
export function literalFilter(dir: string): boolean {
  return (
    !dir.includes("...") &&
    dir.split("/").every((part) => /^[a-zA-Z0-9_@-][a-zA-Z0-9_.@-]*$/.test(part) && !part.endsWith("."))
  );
}

export function dependencyRecipe(
  targets: readonly string[],
  packageManager: unknown,
  blobs: ReadonlyMap<string, string>,
): WorktreeDependencyPlan | null {
  const lockfileBlob = blobs.get("pnpm-lock.yaml");
  if (!lockfileBlob || !blobs.has("pnpm-workspace.yaml") || !targets.length || !targets.every(literalFilter))
    return null;
  if (packageManager !== undefined && (typeof packageManager !== "string" || !packageManager.startsWith("pnpm@")))
    return null;
  // pnpm 10 interprets ./dir... as a path filter without traversing its
  // dependencies. The braces delimit the path before the graph operator.
  const filters = targets.map((dir) => `--filter "{${dir}}..."`).join(" ");
  const command = `pnpm ${filters} --fail-if-no-match install --frozen-lockfile --prefer-offline`;
  if (command.length + " --offline --ignore-scripts".length > 2000) return null;
  return { manager: "pnpm", command, lockfileBlob };
}

const MAX_LINKS = 2048;

async function fileKind(path: string) {
  try {
    const st = await lstat(path);
    if (st.isSymbolicLink()) return "link";
    if (st.isDirectory()) return "directory";
    if (st.isFile()) return "file";
    return "other";
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unreadable";
  }
}

/** Check the importer's own link. Node resolution can accidentally walk into
 * another checkout. Do not follow or disclose the destination of a foreign link. */
export async function inspectDependencyLinks(
  root: string,
  commit: string,
  graph: ReturnType<typeof packageClosure>,
  install: WorktreeDependencyPlan,
  changed: string[],
): Promise<WorktreeDependencyCheck> {
  const { targets, dependencies, localLinks } = graph;
  const issues: Issue[] = changed.map((path) => ({ kind: "changed_input", path }));
  let checkedLinks = 0;
  const finish = (): WorktreeDependencyCheck => {
    const blocked = issues.some((issue) => issue.kind !== "missing_link");
    const status = blocked
      ? "blocked"
      : issues.length
        ? "missing_links"
        : checkedLinks
          ? "links_verified"
          : "no_local_links";
    if (blocked) issues.sort((a, b) => Number(a.kind === "missing_link") - Number(b.kind === "missing_link"));
    return { commit, targets, checkedLinks, status, issues: issues.slice(0, 64), ...(!blocked ? { install } : {}) };
  };
  if (localLinks.length > MAX_LINKS) {
    issues.push({ kind: "unsupported", path: "node_modules" });
    return finish();
  }
  const base = await realpath(root);
  const known = new Map<string, Awaited<ReturnType<typeof fileKind>>>();
  async function probe(path: string) {
    const cached = known.get(path);
    if (cached) return cached;
    const kind = await fileKind(join(base, path));
    known.set(path, kind);
    return kind;
  }
  async function validate(path: string, expected: "file" | "directory", optional = false) {
    const kind = await probe(path);
    if (kind === expected) return true;
    if (!(optional && kind === "missing")) {
      issues.push({
        kind: kind === "missing" ? "missing_input" : kind === "unreadable" ? "unreadable" : "unsafe_path",
        path,
      });
    }
    return false;
  }
  for (const file of ["pnpm-workspace.yaml", "pnpm-lock.yaml"]) await validate(file, "file");
  for (const file of ["package.json", ".npmrc", ".pnpmfile.cjs"]) await validate(file, "file", true);
  // Check directory components before inspecting a descendant. node_modules
  // must be checkout-local even when registry packages use a global store.
  for (const dir of [".", ...targets, ...dependencies]) {
    let prefix = "";
    let safe = true;
    if (dir !== ".") {
      for (const part of dir.split("/")) {
        prefix += prefix ? `/${part}` : part;
        if (!(await validate(prefix, "directory"))) {
          safe = false;
          break;
        }
      }
      if (safe) await validate(`${dir}/package.json`, "file");
    }
    if (safe) await validate(dir === "." ? "node_modules" : `${dir}/node_modules`, "directory", true);
  }
  if (issues.length) return finish();
  for (const { importer, name, target } of localLinks) {
    if (!/^(?:@[a-zA-Z0-9_~-][a-zA-Z0-9._~-]*\/)?[a-zA-Z0-9_~-][a-zA-Z0-9._~-]*$/.test(name) || name.length > 214) {
      issues.push({ kind: "unsupported", path: `${importer}/package.json` });
      continue;
    }
    const modules = importer === "." ? "node_modules" : `${importer}/node_modules`;
    const path = `${modules}/${name}`;
    if (name.startsWith("@")) {
      const scope = `${modules}/${name.split("/")[0]}`;
      const kind = await probe(scope);
      if (kind !== "directory" && kind !== "missing") {
        issues.push({ kind: kind === "unreadable" ? "unreadable" : "unsafe_path", path: scope });
        continue;
      }
    }
    checkedLinks++;
    const kind = await probe(path);
    if (kind === "missing") {
      issues.push({ kind: "missing_link", path, expected: target });
    } else if (kind === "unreadable") {
      issues.push({ kind: "unreadable", path });
    } else {
      try {
        const link = join(base, path);
        const expected = resolve(base, target);
        const destination = kind === "link" ? await readlink(link) : null;
        // Reject indirection like "foreign-symlink/../target" before following it.
        if (destination !== expected && destination !== relative(dirname(link), expected)) {
          issues.push({ kind: "wrong_link", path, expected: target });
        } else if ((await realpath(link)) !== expected) {
          issues.push({ kind: "wrong_link", path, expected: target });
        }
      } catch {
        issues.push({ kind: "unreadable", path });
      }
    }
  }
  return finish();
}
