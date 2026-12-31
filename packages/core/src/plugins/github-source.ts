import { z } from "zod";
import { PluginImportTicket, PluginSourceBundle } from "./source-bundle.ts";
import { pluginFileTitle, pluginSourceTitle } from "./source-files.ts";
import { PluginDigest } from "./values.ts";

const segment = (v: string) =>
  !!v &&
  v !== "." &&
  v !== ".." &&
  v.length <= 128 &&
  v.normalize("NFC") === v &&
  !/[\\/%?#\p{Cc}\p{Cf}\p{Cs}]/u.test(v);
/** Inspect the raw path before URL parsers can fold dot segments or a port.
 * Branches, query strings, credentials and encoded separators never enter a request. */
export function parsePluginGithubLink(raw: string) {
  if (raw.length > 2048 || /[\p{Cc}\p{Cf}\p{Cs}\\?#]/u.test(raw)) return;
  const match =
    /^https:\/\/github\.com\/([a-zA-Z0-9][a-zA-Z0-9-]{0,38})\/([a-zA-Z0-9_.-]{1,100})\/(blob|tree)\/([a-fA-F0-9]{40})\/(.+)$/.exec(
      raw,
    );
  if (!match) return;
  const [, owner, repo, kind, commit, path] = match;
  if (!repo || !owner || !path || !commit || !segment(repo) || owner.endsWith("-") || repo.endsWith(".git")) return;
  let parts: string[];
  try {
    parts = path.split("/").map((s) => decodeURIComponent(s));
  } catch {
    return;
  }
  if (parts.length > (kind === "tree" ? 13 : 14) || !parts.every(segment)) return;
  const name = parts.at(-1);
  if (!name || !(kind === "tree" ? pluginSourceTitle(name) : pluginFileTitle(name))) return;
  return {
    repository: `${owner}/${repo}`,
    kind: kind === "tree" ? ("tree" as const) : ("blob" as const),
    commit: commit.toLowerCase(),
    parts,
    name,
  };
}
export const PluginGithubLink = z
  .string()
  .max(2048)
  .refine((raw) => !!parsePluginGithubLink(raw));
export const PluginGithubOrigin = z.strictObject({
  kind: z.enum(["author", "registry"]),
  repositoryId: z.int().positive(),
  ownerId: z.int().positive(),
  repository: z.string().min(3).max(140),
  path: z.string().min(1).max(2048),
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  sourceDigest: PluginDigest,
});
export type PluginGithubOrigin = z.infer<typeof PluginGithubOrigin>;
export function samePluginGithubSource(a: PluginGithubOrigin, b: PluginGithubOrigin) {
  return (
    a.kind === b.kind &&
    a.repositoryId === b.repositoryId &&
    a.ownerId === b.ownerId &&
    a.repository.toLowerCase() === b.repository.toLowerCase() &&
    a.path === b.path &&
    // An immutable author permalink cannot acquire a different set of bytes.
    (a.kind !== "author" || a.commit !== b.commit || a.sourceDigest === b.sourceDigest)
  );
}
export const PluginGithubReview = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("ready"),
    ticket: PluginImportTicket,
    origin: PluginGithubOrigin,
    bundle: PluginSourceBundle,
  }),
  z.strictObject({ status: z.literal("limited"), retryAt: z.int().positive() }),
  z.strictObject({ status: z.literal("unavailable") }),
]);
export type PluginGithubReview = z.infer<typeof PluginGithubReview>;
