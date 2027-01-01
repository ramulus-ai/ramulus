import type { PluginDraft } from "./protocol.ts";
import {
  PluginContribution,
  PluginCredits,
  pluginContributionFiles,
  pluginContributionPath,
  pluginRegistryLimit,
  verifyPluginContribution,
} from "./registry.ts";
import { type PluginSourceBundle, verifyPluginBundle } from "./source-bundle.ts";
import { containsSensitivePluginText, pluginSourceEntry, pluginSourceTitle } from "./source-files.ts";
import { decodePluginJson } from "./values.ts";

/** The selected checkout item retains its actual name, even for a folder
 * containing just plugin.ts. Never derive the old layout from file count. */
export type PluginContributionBase = { name: string; bundle: PluginSourceBundle };

function tree(root: string, bundle: PluginSourceBundle) {
  return new Map(bundle.files.map((file) => [root.endsWith("/") ? root + file.path : root, file]));
}

function lines(text: string | undefined, prefix: string) {
  if (!text) return { count: 0, body: "" };
  const complete = text.endsWith("\n");
  const content = complete ? text.slice(0, -1) : text;
  let count = 1;
  const body =
    prefix +
    content.replaceAll("\n", () => {
      count++;
      return `\n${prefix}`;
    });
  return { count, body: body + (complete ? "\n" : "\n\\ No newline at end of file\n") };
}

// Full-file hunks include the exact old lines. Git can check the base and
// reverse the patch, including empty files, CRLF and missing final newlines.
function filePatch(path: string, before?: string, after?: string) {
  const a = JSON.stringify(`a/${path}`),
    b = JSON.stringify(`b/${path}`);
  let header = `diff --git ${a} ${b}\n`;
  if (before === undefined) header += "new file mode 100644\n";
  if (after === undefined) header += "deleted file mode 100644\n";
  if (!before && !after) return header;
  const old = lines(before, "-"),
    next = lines(after, "+");
  const range = (n: number) => (n ? `1,${n}` : "0,0");
  return (
    header +
    `--- ${before === undefined ? "/dev/null" : a}\n+++ ${after === undefined ? "/dev/null" : b}\n` +
    `@@ -${range(old.count)} +${range(next.count)} @@\n` +
    old.body +
    next.body
  );
}

/** Use the same reviewed files as a new contribution ZIP. Keep the original
 * catalog bytes for Git, including a UTF-8 BOM and the final newline state. */
export async function pluginContributionCreate(
  draft: PluginDraft,
  bundle: PluginSourceBundle,
  input: PluginContribution,
  catalog: string,
  hash: (value: string) => Promise<string>,
) {
  const contribution = PluginContribution.parse(input);
  const bom = catalog.startsWith("\uFEFF") ? "\uFEFF" : "";
  const entries = await pluginContributionFiles(draft, bundle, contribution, hash, catalog.slice(bom.length));
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const changes: { path: string; kind: "added" | "modified" }[] = [];
  let patch = "";
  for (const [path, bytes] of Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const isCatalog = path === "catalog.json";
    if (isCatalog && bytes.length + (bom ? 3 : 0) > pluginRegistryLimit) throw Error("quota_exceeded");
    changes.push({ path, kind: isCatalog ? "modified" : "added" });
    patch += filePatch(path, isCatalog ? catalog : undefined, (isCatalog ? bom : "") + decoder.decode(bytes));
  }
  return { contribution, changes, patch };
}

/** A source-only update to one existing entry. The catalog supplies the
 * immutable ID and credit for review. It never enters the patch. */
export async function pluginContributionUpdate(
  draft: PluginDraft,
  bundle: PluginSourceBundle,
  catalog: string,
  base: PluginContributionBase,
  hash: (value: string) => Promise<string>,
) {
  const slug = base.name.replace(/\.tsx?$/, "");
  const directory = slug === base.name;
  const credits = decodePluginJson(catalog, PluginCredits, pluginRegistryLimit);
  if (!Object.hasOwn(credits, slug)) throw Error("catalog_missing");
  const contribution = PluginContribution.parse({ slug, ...credits[slug] });
  await verifyPluginBundle(base.bundle, hash);
  const previous = base.bundle.files;
  if (
    base.bundle.title !== pluginSourceTitle(slug) ||
    (directory
      ? !pluginSourceEntry(
          previous.map((f) => f.path),
          true,
        )
      : previous.length !== 1 || previous[0]?.path !== base.name) ||
    previous.some((file) => containsSensitivePluginText(file.source))
  )
    throw Error("invalid_source");
  await verifyPluginContribution(draft, bundle, hash);
  const before = tree(`plugins/${base.name}${directory ? "/" : ""}`, base.bundle);
  const after = tree(pluginContributionPath(slug, bundle.files), bundle);
  const changes: { path: string; kind: "added" | "modified" | "removed" }[] = [];
  let patch = "";
  // The Host lists the entry first while directory imports sort by path.
  // Keep removals ahead of new files when the layout changes.
  const paths = new Set([...before.keys()].sort().concat([...after.keys()].sort()));
  for (const path of paths) {
    const old = before.get(path),
      next = after.get(path);
    if (old?.blobId === next?.blobId) continue;
    changes.push({ path, kind: !old ? "added" : !next ? "removed" : "modified" });
    patch += filePatch(path, old?.source, next?.source);
  }
  return { contribution, changes, patch };
}
