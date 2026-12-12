// Static runtime import-graph analysis for two-tier Host dev reload:
// - L1 (hotFiles): stateless HTTP/command/workspace handlers reachable only from server.ts -> in-process hot swap.
// - L2 (kernelFiles & workspace packages): stateful kernel, DB, runtime, terminals, adapters -> graceful restart.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";

export interface ReloadGraph {
  srcDir: string;
  serverEntry: string;
  mainEntry: string;
  kernelFiles: ReadonlySet<string>;
  hotFiles: ReadonlySet<string>;
}

export type ReloadDecision = { kind: "hot"; files: string[] } | { kind: "restart"; files: string[]; reason: string };

const SOURCE_EXTENSIONS = new Set([".ts", ".mts", ".js", ".mjs"]);

export function canonicalPath(filePath: string): string {
  const abs = resolve(filePath);
  try {
    return realpathSync(abs);
  } catch {
    return abs;
  }
}

function isWithinDir(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

/** True for source files that should trigger dev reloads (skips tests, fixtures, temp files). */
export function isWatchedSourceFile(filePath: string): boolean {
  const ext = extname(filePath);
  if (!SOURCE_EXTENSIONS.has(ext)) return false;
  const normalized = filePath.replaceAll("\\", "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  if (base.startsWith(".")) return false;
  if (/\.(?:test|spec)\.[cm]?[jt]sx?$/.test(base)) return false;
  if (normalized.includes("/testing/") || normalized.includes("/node_modules/") || normalized.includes("/dist/")) {
    return false;
  }
  return true;
}

/** Strips line and block comments while preserving string and template literal contents. */
function stripComments(source: string): string {
  let out = "";
  let i = 0;
  let quote: "'" | '"' | "`" | null = null;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
    }
    out += ch;
    i++;
  }
  return out;
}

function isTypeOnlyNamedClause(clause: string): boolean {
  const trimmed = clause.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return true;
  const parts = inner
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length > 0 && parts.every((part) => /^type\s+/.test(part));
}

function isRuntimeClause(kind: "import" | "export", rawClause: string): boolean {
  const clause = rawClause.trim();
  if (!clause) return true;
  if (/^type(?:\s+\{|\s+\*|\s+[A-Za-z_$])/.test(clause)) return false;
  if (clause.startsWith("{")) return !isTypeOnlyNamedClause(clause);
  // Default + named: `import Foo, { type Bar } from "..."` still imports runtime default Foo.
  if (kind === "import" && clause.includes("{")) {
    const beforeBrace = clause.slice(0, clause.indexOf("{")).replace(/,\s*$/, "").trim();
    if (!beforeBrace) return !isTypeOnlyNamedClause(clause.slice(clause.indexOf("{")));
    return true;
  }
  return true;
}

/** Extracts relative runtime import/re-export specifiers (`./...` or `../...`) from TS/JS source. */
export function extractRuntimeRelativeImports(source: string): string[] {
  const clean = stripComments(source);
  const specifiers = new Set<string>();

  // 1. Static `import <clause> from "..."` and `export <clause> from "..."`
  // Binding clauses never contain `;` or quotes, so this cannot cross an earlier bare `import "..."`.
  const fromPattern = /(?:^|[;\n])\s*(import|export)\s+([^;"'`]+?)\s+from\s+["'](\.[^"']+)["']/g;
  for (const match of clean.matchAll(fromPattern)) {
    const kind = match[1] as "import" | "export";
    const clause = match[2] ?? "";
    const spec = match[3];
    if (spec && isRuntimeClause(kind, clause)) specifiers.add(spec);
  }

  // 2. Side-effect `import "./..."`
  const sideEffectPattern = /(?:^|[;\n])\s*import\s+["'](\.[^"']+)["']/g;
  for (const match of clean.matchAll(sideEffectPattern)) {
    if (match[1]) specifiers.add(match[1]);
  }

  // 3. Literal dynamic `import("./...")`
  const dynamicPattern = /\bimport\s*\(\s*["'](\.[^"']+)["']\s*\)/g;
  for (const match of clean.matchAll(dynamicPattern)) {
    if (match[1]) specifiers.add(match[1]);
  }

  return [...specifiers];
}

function resolveLocalImport(fromFile: string, specifier: string, srcDir: string): string | null {
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [base, `${base}.ts`, `${base}.mts`, `${base}.js`, join(base, "index.ts")];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const resolved = canonicalPath(candidate);
    if (isWithinDir(srcDir, resolved)) return resolved;
  }
  return null;
}

function readRelativeEdges(filePath: string, srcDir: string): string[] {
  try {
    const source = readFileSync(filePath, "utf8");
    const edges: string[] = [];
    for (const spec of extractRuntimeRelativeImports(source)) {
      const target = resolveLocalImport(filePath, spec, srcDir);
      if (target) edges.push(target);
    }
    return edges;
  } catch {
    return [];
  }
}

/**
 * Splits Host source files into stateful L2 kernel files and stateless L1 hot-swappable files.
 * Any file reachable from `main.ts` (other than `server.ts`) stays in L2 so class identities
 * (`CommandError`, `RuntimeError`, `ViewerError`, `TerminalUnavailableError`, etc.) stay singletons.
 */
export function buildReloadGraph(rawSrcDir: string): ReloadGraph {
  const srcDir = canonicalPath(rawSrcDir);
  const mainEntry = canonicalPath(join(srcDir, "main.ts"));
  const serverEntry = canonicalPath(join(srcDir, "server.ts"));

  const kernelFiles = new Set<string>([mainEntry]);
  const kernelQueue: string[] = [];
  for (const edge of readRelativeEdges(mainEntry, srcDir)) {
    if (edge === serverEntry) continue;
    if (!kernelFiles.has(edge)) {
      kernelFiles.add(edge);
      kernelQueue.push(edge);
    }
  }
  while (kernelQueue.length > 0) {
    const current = kernelQueue.shift();
    if (!current) continue;
    for (const edge of readRelativeEdges(current, srcDir)) {
      if (!kernelFiles.has(edge)) {
        kernelFiles.add(edge);
        kernelQueue.push(edge);
      }
    }
  }

  const hotFiles = new Set<string>();
  const hotQueue: string[] = [];
  if (existsSync(serverEntry) && !kernelFiles.has(serverEntry)) {
    hotFiles.add(serverEntry);
    hotQueue.push(serverEntry);
  }
  while (hotQueue.length > 0) {
    const current = hotQueue.shift();
    if (!current) continue;
    for (const edge of readRelativeEdges(current, srcDir)) {
      if (kernelFiles.has(edge) || hotFiles.has(edge)) continue;
      hotFiles.add(edge);
      hotQueue.push(edge);
    }
  }

  return { srcDir, serverEntry, mainEntry, kernelFiles, hotFiles };
}

/** Decides whether a batch of changed files can hot-swap in-process (L1) or needs a full restart (L2). */
export function classifyReload(changedFiles: readonly string[], graph: ReloadGraph): ReloadDecision {
  const normalized = [...new Set(changedFiles.map(canonicalPath))];
  if (normalized.length === 0) return { kind: "restart", files: [], reason: "manual restart" };
  const devDir = canonicalPath(join(graph.srcDir, "dev"));
  for (const file of normalized) {
    if (isWithinDir(devDir, file)) {
      return { kind: "restart", files: normalized, reason: "dev reload infrastructure changed" };
    }
    if (!graph.hotFiles.has(file)) {
      const reason = graph.kernelFiles.has(file)
        ? "stateful Host kernel changed"
        : isWithinDir(graph.srcDir, file)
          ? "unclassified Host source changed"
          : "workspace dependency changed";
      return { kind: "restart", files: normalized, reason };
    }
  }
  return { kind: "hot", files: normalized };
}

/** Discovers `apps/host/src` plus all transitive `workspace:*` dependency `src/` directories. */
export function discoverWatchedDirs(hostPackageDir: string): string[] {
  const root = canonicalPath(hostPackageDir);
  const dirs = new Set<string>();
  const hostSrc = canonicalPath(join(root, "src"));
  if (existsSync(hostSrc)) dirs.add(hostSrc);

  const visitedPkgDirs = new Set<string>([root]);
  const queue: string[] = [root];
  while (queue.length > 0) {
    const pkgDir = queue.shift();
    if (!pkgDir) continue;
    let manifest: { dependencies?: Record<string, string> };
    try {
      manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as {
        dependencies?: Record<string, string>;
      };
    } catch {
      continue;
    }
    for (const [name, spec] of Object.entries(manifest.dependencies ?? {})) {
      if (!spec.startsWith("workspace:")) continue;
      const depLink = join(pkgDir, "node_modules", ...name.split("/"));
      if (!existsSync(depLink)) continue;
      const depDir = canonicalPath(depLink);
      if (visitedPkgDirs.has(depDir)) continue;
      visitedPkgDirs.add(depDir);
      queue.push(depDir);
      const depSrc = canonicalPath(join(depDir, "src"));
      if (existsSync(depSrc)) dirs.add(depSrc);
    }
  }
  return [...dirs];
}
