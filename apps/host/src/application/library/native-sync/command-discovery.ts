import { lstatSync, opendirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { getNativeSyncSpec } from "@ramulus/agents";
import { type CommandDiscovery, LibraryAsset, LibraryAssets, libraryAssetKey } from "@ramulus/core";
import { parseFrontmatter } from "@ramulus/profile";
import { CommandError } from "../../command-error.ts";
import type { CommandStore } from "../../ports.ts";
import { workspaceRoots } from "./assets.ts";
import { sha256Hex } from "./markers.ts";

type Item = CommandDiscovery["items"][number];

/** Only round-trip fields we can represent. Do not drop model, tool or execution restrictions. */
function parseCommand(name: string, workspaceId: string | null, executor: string, content: string): Item["candidate"] {
  const raw = content.replaceAll("\r\n", "\n");
  let description = "",
    text = "",
    argumentHint: unknown;
  if (executor === "gemini") {
    const fields = new Map<string, string>();
    for (const line of raw.split("\n")) {
      if (!line.trim() || line.trimStart().startsWith("#")) continue;
      const match = /^\s*(prompt|description)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*$/.exec(line);
      if (!match?.[1] || !match[2] || fields.has(match[1])) return;
      fields.set(match[1], match[2].startsWith("'") ? match[2].slice(1, -1) : JSON.parse(match[2]));
    }
    description = fields.get("description") ?? "";
    text = fields.get("prompt")?.replaceAll("{{args}}", "$ARGUMENTS") ?? "";
  } else {
    const { data, body } = parseFrontmatter(raw);
    if (raw.startsWith("---\n") && body.startsWith("---\n")) return;
    if (Object.keys(data).some((k) => k !== "description" && (k !== "argument-hint" || executor !== "claude"))) return;
    if (data.description !== undefined && typeof data.description !== "string") return;
    description = data.description ?? "";
    argumentHint = data["argument-hint"];
    text = executor === "claude" ? body.replace(/\$ARGUMENTS\[(\d+)\]/g, (_, index) => `$${Number(index) + 1}`) : body;
  }
  const parsed = LibraryAsset.safeParse({
    kind: "command",
    name,
    workspaceId,
    disabled: true,
    executors: [],
    description,
    text,
    ...(argumentHint !== undefined ? { argumentHint } : {}),
  });
  if (parsed.success && parsed.data.kind === "command") return parsed.data;
  return;
}

/** Resolve roots exclusively from the Host. Content, scope and relative path all
 * participate in the reviewed version. Scans never create a directory or receipt. */
export function discoverCommands(
  repo: CommandStore,
  workspaceId: string | null,
  home: string,
  env: NodeJS.ProcessEnv,
): CommandDiscovery {
  const workspace = workspaceId === null ? null : repo.workspace(workspaceId);
  if (workspaceId && (!workspace || workspace.archived || workspace.unavailable))
    throw new CommandError("not_found", "Workspace unavailable");
  const managed = new Set(
    repo
      .nativeApplied()
      .filter((r) => r.id.startsWith("asset:"))
      .map((r) => r.path),
  );
  const assets = repo.librarySettings().nativeAssets ?? [];
  const items: Item[] = [];
  let partial = false,
    remaining = 2 * 1024 * 1024,
    visits = 1024;
  const seen = new Set<string>();
  const localDir = (dir: string) => lstatSync(dir, { throwIfNoEntry: false })?.isDirectory();
  for (const executor of ["claude", "opencode", "pi", "factory-droid", "gemini"]) {
    const spec = getNativeSyncSpec(executor);
    const subdir = workspaceRoots[executor];
    if (!spec || !subdir) continue;
    const ext = executor === "gemini" ? ".toml" : ".md";
    const prefix = executor === "pi" ? "prompts" : "commands";
    const root = workspace ? join(workspace.path, subdir) : spec.configRoot(home, env);
    const visit = (dir: string, relative: string, depth: number) => {
      if (!localDir(dir)) return;
      const handle = opendirSync(dir);
      try {
        for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
          if (--visits < 0 || remaining <= 0 || items.length >= 256) {
            partial = true;
            break;
          }
          if (entry.name.startsWith(".")) continue;
          const path = join(dir, entry.name);
          const file = relative + entry.name;
          if (entry.isDirectory() && executor === "claude" && depth < 2) {
            visit(path, `${file}/`, depth + 1);
            continue;
          }
          if (!entry.name.endsWith(ext) || managed.has(path) || seen.has(path)) continue;
          const stat = lstatSync(path);
          if (!stat.isFile() || stat.size > 65536 || stat.size > remaining) {
            partial = true;
            continue;
          }
          remaining -= stat.size;
          seen.add(path);
          const raw = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
          const version = sha256Hex(JSON.stringify([workspaceId, executor, path, raw]));
          const name = file.slice(0, -ext.length);
          let candidate: Item["candidate"];
          try {
            candidate = parseCommand(name, workspaceId, executor, raw);
          } catch {
            candidate = undefined;
          }
          const item = { executor, file: `${prefix}/${file}`, version };
          if (!candidate) {
            items.push({ ...item, state: "unsupported" });
            continue;
          }
          const key = libraryAssetKey(candidate);
          const current = assets.find((a) => libraryAssetKey(a) === key);
          const prior = items.find((x) => x.candidate?.name === name);
          const other = current?.kind === "command" ? current : prior?.candidate;
          const state = !other
            ? "available"
            : other.text === candidate.text &&
                other.description === candidate.description &&
                other.argumentHint === candidate.argumentHint
              ? "duplicate"
              : "conflict";
          if (prior && !current && state === "conflict") prior.state = "conflict";
          items.push({ ...item, candidate, state });
        }
      } finally {
        handle.closeSync();
      }
    };
    try {
      if (workspace && !localDir(workspace.path)) {
        partial = true;
        continue;
      }
      if (localDir(root)) visit(join(root, prefix), "", 0);
    } catch {
      partial = true;
    }
  }
  return { partial, items: items.sort((a, b) => a.file.localeCompare(b.file) || a.executor.localeCompare(b.executor)) };
}

export function importDiscoveredCommand(repo: CommandStore, scan: CommandDiscovery, version: string, name?: string) {
  const source = scan.items.find((i) => i.version === version)?.candidate;
  if (!source) throw new CommandError("library_changed", "Command changed or unavailable");
  const settings = repo.librarySettings();
  const item = { ...source, name: name ?? source.name };
  const assets = LibraryAssets.safeParse([...(settings.nativeAssets ?? []), item]);
  if (!assets.success) throw new CommandError("invalid", "Choose an unused command name");
  repo.saveLibrarySettings({ ...settings, nativeAssets: assets.data });
  return { name: item.name };
}
