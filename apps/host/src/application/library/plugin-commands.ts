import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { LibraryAsset, type PluginComponent } from "@ramulus/core";
import { parseFrontmatter } from "@ramulus/profile";

type CommandAsset = Extract<LibraryAsset, { kind: "command" }>;

/** Inspect conventional Claude command directories without traversing a link or
 * silently dropping execution restrictions expressed in unknown frontmatter. */
export function inspectCommands(root: string, namespace: string, format: string, expand: (body: string) => string) {
  const commands: CommandAsset[] = [];
  const components: PluginComponent[] = [];
  const walk = (prefix: string) => {
    const directory = join(root, "commands", prefix);
    const stat = lstatSync(directory, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory()) {
      components.push({ kind: "command", path: `commands/${prefix}`, state: "unsupported", reason: "path" });
      return;
    }
    for (const child of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (child.name.startsWith(".")) continue;
      const file = prefix + child.name;
      if (child.isDirectory() && !prefix) {
        walk(`${file}/`);
        continue;
      }
      const path = `commands/${file}`;
      const reject = (reason: NonNullable<PluginComponent["reason"]>) =>
        components.push({ kind: "command", path, state: "unsupported", reason });
      if (format !== "claude") {
        reject("format");
        continue;
      }
      if (!child.isFile() || !file.endsWith(".md") || lstatSync(join(root, path)).size > 64 * 1024) {
        reject("path");
        continue;
      }
      const raw = readFileSync(join(root, path), "utf8");
      const { body, data } = parseFrontmatter(raw);
      if (Object.keys(data).some((key) => !["description", "argument-hint"].includes(key))) {
        reject("metadata");
        continue;
      }
      const name = `${namespace}/${file.slice(0, -3)}`;
      const parsed = LibraryAsset.safeParse({
        kind: "command",
        name,
        workspaceId: null,
        executors: ["claude"],
        disabled: false,
        text: expand(body),
        description: data.description ?? name,
        ...(data["argument-hint"] ? { argumentHint: data["argument-hint"] } : {}),
      });
      if (!parsed.success || parsed.data.kind !== "command") {
        reject(body.trim() ? "path" : "empty");
        continue;
      }
      commands.push(parsed.data);
      components.push({ kind: "command", path, state: "supported" });
    }
  };
  walk("");
  return { commands, components };
}
