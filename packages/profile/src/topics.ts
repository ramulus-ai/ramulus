// Offline Concept & Topic Help catalog powering `ramulus help <topic> [--json]` (Spec S1 H3).
// Loaded directly from portable Markdown files under the unified root `builtins/topics/` directory.
// Read-only product explanations; supplies no grants and performs no effects.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { resolveBuiltinsDir } from "./builtins-dir.ts";
import { parseFrontmatter, type YamlValue } from "./frontmatter.ts";

export interface HelpTopic {
  id: string;
  title: string;
  summary: string;
  relatedFamilies: readonly string[];
  relatedSkills: readonly string[];
  body: string;
}

function asString(value: YamlValue | undefined): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function asStringArray(value: YamlValue | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function asOrder(value: YamlValue | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : Number.MAX_SAFE_INTEGER;
}

export function loadHelpTopics(builtinsDir = resolveBuiltinsDir()): readonly HelpTopic[] {
  const topicsDir = join(builtinsDir, "topics");
  if (!existsSync(topicsDir)) return [];

  const entries = readdirSync(topicsDir, { withFileTypes: true })
    .filter((entry) => !entry.name.startsWith(".") && entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name)
    .sort();

  const parsed: Array<{ order: number; topic: HelpTopic }> = [];
  for (const filename of entries) {
    const raw = readFileSync(join(topicsDir, filename), "utf8");
    const { data, body } = parseFrontmatter(raw);
    const id = asString(data.id) ?? basename(filename, ".md");
    const title = asString(data.title) ?? id;
    const summary = asString(data.summary) ?? "";
    parsed.push({
      order: asOrder(data.order),
      topic: {
        id,
        title,
        summary,
        relatedFamilies: asStringArray(data.relatedFamilies),
        relatedSkills: asStringArray(data.relatedSkills),
        body,
      },
    });
  }

  parsed.sort((a, b) => a.order - b.order || a.topic.id.localeCompare(b.topic.id));
  return parsed.map((item) => item.topic);
}

export const HELP_TOPICS: readonly HelpTopic[] = loadHelpTopics();

export function getHelpTopic(id: string, builtinsDir?: string): HelpTopic | null {
  const list = builtinsDir ? loadHelpTopics(builtinsDir) : HELP_TOPICS;
  return list.find((t) => t.id === id) ?? null;
}
