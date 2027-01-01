import { posix } from "node:path";

interface Manifest {
  name?: string;
  packageManager?: unknown;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, unknown>;
  peerDependencies?: Record<string, unknown>;
}

export interface LocalPackageLink {
  importer: string;
  name: string;
  target: string;
}

/** Read the length-prefixed blob records in request order. A candidate found
 * only in the current index can be absent from the requested revision. */
export function parsePackageBatch(files: readonly string[], bytes: Buffer): Map<string, Manifest> {
  let offset = 0;
  const manifests = new Map<string, Manifest>();
  for (const file of files) {
    const end = bytes.indexOf(10, offset);
    if (end < 0) throw new Error("Incomplete Git manifest batch");
    const header = bytes.toString("utf8", offset, end);
    offset = end + 1;
    if (header.endsWith(" missing")) continue;
    const size = /^[\da-f]+ blob (\d+)$/.exec(header)?.[1];
    if (!size || bytes[offset + Number(size)] !== 10) throw new Error("Invalid Git manifest batch");
    const content = bytes.toString("utf8", offset, offset + Number(size));
    offset += Number(size) + 1;
    try {
      const data = JSON.parse(content.replace(/^\uFEFF/, ""));
      if (data && typeof data === "object" && !Array.isArray(data)) manifests.set(posix.dirname(file), data);
    } catch {
      // An unrelated fixture may intentionally contain invalid JSON. Selection
      // and explicit local references must resolve to an actual manifest below.
    }
  }
  return manifests;
}

/** Conservative source closure. Follow local manifests without evaluating
 * package-manager plugins, loading the working copy or running install scripts. */
export function packageClosure(manifests: Map<string, Manifest>, selectors: readonly string[]) {
  const byName = new Map<string, string[]>();
  for (const [dir, manifest] of manifests) {
    if (typeof manifest.name !== "string" || !manifest.name) continue;
    const matches = byName.get(manifest.name) ?? [];
    matches.push(dir);
    byName.set(manifest.name, matches);
  }
  function lookup(name: string, from?: string): string {
    const matches = byName.get(name);
    if (matches && matches.length > 1) throw new Error(`Ambiguous local package name: ${name}`);
    const dir = matches?.[0];
    if (!dir) throw new Error(`Missing local package ${name}${from ? ` required by ${from}` : ""}`);
    return dir;
  }
  const selected = new Set<string>();
  for (const selector of selectors) {
    const path = selector.replaceAll("\\", "/");
    if (/^(\/|[A-Za-z]:)/.test(path) || path.split("/").includes(".."))
      throw new Error("Select a package below the repository root");
    const dir = posix.normalize(path).replace(/\/$/, "");
    if (path.startsWith("./") && !manifests.has(dir)) throw new Error(`Missing package.json in ${dir}`);
    if (manifests.has(dir) && byName.get(selector)?.some((other) => other !== dir))
      throw new Error(`Ambiguous local package: ${selector}. Specify a directory starting with ./`);
    const target = manifests.has(dir) ? dir : lookup(selector);
    if (target === "." || target.startsWith("../")) throw new Error("Select a package below the repository root");
    selected.add(target);
  }
  const targets = [...selected].sort();
  const queue = new Set(targets);
  const links = new Map<string, LocalPackageLink[]>();
  if (manifests.has(".")) queue.add(".");
  for (const dir of queue) {
    const manifest = manifests.get(dir);
    if (!manifest) throw new Error(`Missing package.json in ${dir}`);
    for (const group of [
      manifest.dependencies,
      manifest.devDependencies,
      manifest.optionalDependencies,
      manifest.peerDependencies,
    ]) {
      if (!group || typeof group !== "object") continue;
      for (const [name, spec] of Object.entries(group)) {
        if (typeof spec !== "string") continue;
        const workspace = spec.startsWith("workspace:");
        const value = workspace ? spec.slice("workspace:".length) : spec;
        const local = /^(file|link):/.test(value) || /^\.{1,2}\//.test(value);
        let dep: string;
        if (local) {
          const relative = value.replace(/^(file|link):/, "");
          dep = posix.normalize(posix.join(dir, relative)).replace(/\/$/, "");
          if (/^(\/|[A-Za-z]:)/.test(relative) || dep === ".." || dep.startsWith("../") || !manifests.has(dep)) {
            throw new Error(`Cannot resolve local dependency ${name} in ${dir}`);
          }
        } else {
          // workspace:alias@* and workspace:@scope/pkg@^ are package aliases.
          const split = value.lastIndexOf("@");
          const target = workspace && split > 0 ? value.slice(0, split) : name;
          if (!workspace && !byName.has(target)) continue;
          dep = lookup(target, dir);
        }
        // Record every direct link, including aliases, shared targets and cycle edges.
        // A same-name registry dependency or file: copy need not resolve as a link.
        if (
          (workspace || spec.startsWith("link:")) &&
          (group === manifest.dependencies || group === manifest.devDependencies)
        ) {
          const edges = links.get(dir) ?? [];
          edges.push({ importer: dir, name, target: dep });
          links.set(dir, edges);
        }
        if (dep === "." || queue.has(dep)) continue;
        if (dep.trim() !== dep || dep.includes("\\")) throw new Error(`Unsupported local package directory: ${dep}`);
        queue.add(dep);
        if (queue.size > 129) throw new Error("Package closure exceeds the sparse path limit");
      }
    }
  }
  const dependencies = [...queue].filter((dir) => dir !== "." && !selected.has(dir)).sort();
  // The root manifest supplies extra source directories. A filtered install
  // does not normally install its tooling, so start link checks at the targets.
  const importers = new Set(targets);
  const localLinks: LocalPackageLink[] = [];
  for (const dir of importers) {
    for (const edge of links.get(dir) ?? []) {
      localLinks.push(edge);
      importers.add(edge.target);
    }
  }
  return { targets, dependencies, localLinks, packageManager: manifests.get(".")?.packageManager };
}
