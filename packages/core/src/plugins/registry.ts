import { z } from "zod";
import { restrictedPluginBuild } from "./channel.ts";
import { PluginDirectoryInfo } from "./directory.ts";
import { PluginGithubOrigin } from "./github-source.ts";
import type { PluginDraft } from "./protocol.ts";
import { PluginImportTicket, PluginSourceBundle, pluginSourceManifest, verifyPluginBundle } from "./source-bundle.ts";
import { containsSensitivePluginText, pluginSourceLimits, pluginSourceTitle } from "./source-files.ts";
import { decodePluginJson, PluginDigest, PluginLocalId, PluginRef } from "./values.ts";

export const pluginRepository = "ramulus-ai/community-plugins";
export const pluginRegistryLimit = 2 * 1024 * 1024;
const label = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => s === s.trim() && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(s));
const slug = PluginLocalId.refine((s) => !!pluginSourceTitle(s));
const list = z
  .array(z.string().regex(/^[a-zA-Z][a-zA-Z0-9.-]{0,63}$/))
  .max(64)
  .refine((xs) => xs.every((x, i) => !i || x > (xs[i - 1] ?? "")));
export const PluginCredit = z.strictObject({
  summary: label,
  attribution: label,
  license: z.enum(["Apache-2.0", "MIT", "BSD-2-Clause", "BSD-3-Clause", "ISC", "0BSD"]),
});
export const PluginCredits = z.record(slug, PluginCredit);

// Host-owned, revision-local attribution. Copies may retain this without
// gaining an upstream binding, access to the account or permission to run.
export const PluginRegistryCredit = PluginCredit.pick({ attribution: true, license: true }).extend({
  kind: z.literal("registry"),
  // Restricted mobile builds neither accept community credits nor ship the repository address.
  repository: restrictedPluginBuild ? z.never() : z.literal(pluginRepository),
  path: PluginGithubOrigin.shape.path,
  commit: PluginGithubOrigin.shape.commit.optional(),
  sourceDigest: PluginDigest,
});
export const PluginProvenance = z.discriminatedUnion("kind", [
  PluginRegistryCredit,
  PluginGithubOrigin.pick({ repository: true, path: true, commit: true, sourceDigest: true }).extend({
    kind: z.literal("author"),
  }),
  PluginDirectoryInfo.pick({ name: true }).extend({
    kind: z.literal("directory"),
    id: slug,
    sourceDigest: PluginDigest,
  }),
  z.strictObject({ kind: z.literal("sync"), sourceDigest: PluginDigest }),
]);
export type PluginProvenance = z.infer<typeof PluginProvenance>;

export function canSyncPlugin(draft: PluginDraft) {
  return draft.revision > 0 && draft.sourceOrigin?.kind !== "directory" && draft.provenance?.kind !== "directory";
}

// The catalog ID becomes an object key and must survive decodePluginJson.
export const PluginContribution = PluginCredit.extend({
  slug: slug.refine((value) => value !== "constructor" && value !== "prototype"),
}).refine((value) => !containsSensitivePluginText(value.attribution) && !containsSensitivePluginText(value.summary));
export type PluginContribution = z.infer<typeof PluginContribution>;
export function canContributePlugin(draft: PluginDraft) {
  return (
    !draft.sourceOrigin &&
    !draft.provenance &&
    draft.status === "ready" &&
    draft.revision > 0 &&
    draft.previewRevision === draft.revision &&
    !!draft.sourceDigest &&
    !!draft.previewDigest
  );
}

export function pluginContributionPath(slugName: string, files: PluginDraft["files"]) {
  const file = files[0];
  return files.length === 1 && file
    ? `plugins/${slugName}${file.path.endsWith(".tsx") ? ".tsx" : ".ts"}`
    : `plugins/${slugName}/`;
}

/** Only append a new credit. Preserve the existing authors' text, key order and line endings. */
export function pluginContributionCatalog(input: PluginContribution, catalog: string) {
  const { slug, ...credit } = PluginContribution.parse(input);
  const credits = decodePluginJson(catalog, PluginCredits, pluginRegistryLimit);
  if (Object.hasOwn(credits, slug)) throw Error("catalog_conflict");
  const existing = Object.values(credits);
  if (
    existing.length >= 4096 ||
    existing.some((c) => containsSensitivePluginText(c.attribution) || containsSensitivePluginText(c.summary))
  )
    throw Error("invalid_metadata");
  const end = catalog.lastIndexOf("}");
  const newline = catalog.includes("\r\n") ? "\r\n" : "\n";
  const entry = JSON.stringify({ [slug]: credit }, null, 2)
    .slice(2, -2)
    .replaceAll("\n", newline);
  const prefix = catalog.slice(0, end).trimEnd();
  const merged = prefix + (existing.length ? "," : "") + newline + entry + newline + catalog.slice(end);
  const bytes = new TextEncoder().encode(merged);
  if (bytes.length > pluginRegistryLimit) throw Error("quota_exceeded");
  return bytes;
}

export async function verifyPluginContribution(
  draft: PluginDraft,
  bundle: PluginSourceBundle,
  hash: (value: string) => Promise<string>,
) {
  if (
    !canContributePlugin(draft) ||
    draft.sourceDigest !== bundle.sourceDigest ||
    draft.title !== bundle.title ||
    pluginSourceManifest(draft.files) !== pluginSourceManifest(bundle.files)
  )
    throw Error("draft_conflict");
  await verifyPluginBundle(bundle, hash);
  if (bundle.files.some((file) => containsSensitivePluginText(file.source))) throw Error("invalid_source");
}

/** Without a caller-selected catalog, produce a fragment that cannot replace the repository catalog. */
export async function pluginContributionFiles(
  draft: PluginDraft,
  bundle: PluginSourceBundle,
  input: PluginContribution,
  hash: (value: string) => Promise<string>,
  catalog?: string,
): Promise<Record<string, Uint8Array>> {
  const { slug, ...credit } = PluginContribution.parse(input);
  await verifyPluginContribution(draft, bundle, hash);
  const root = pluginContributionPath(slug, bundle.files);
  const encoder = new TextEncoder();
  const entries: Record<string, Uint8Array> =
    catalog === undefined
      ? { "catalog.entry.json": encoder.encode(`${JSON.stringify({ [slug]: credit }, null, 2)}\n`) }
      : { "catalog.json": pluginContributionCatalog(input, catalog) };
  for (const file of bundle.files)
    entries[bundle.files.length === 1 ? root : root + file.path] = encoder.encode(file.source);
  return entries;
}

export const PluginRegistryEntry = PluginCredit.extend({
  id: slug,
  path: z.string().max(52),
  title: label.refine((s) => s.length <= 128),
  files: z.int().min(1).max(pluginSourceLimits.files),
  bytes: z.int().min(1).max(pluginSourceLimits.bytes),
  sourceDigest: PluginDigest,
  bundleDigest: PluginDigest,
  features: list,
  risks: list,
  actions: list.refine((xs) => xs.length > 0),
}).refine((e) => e.id === e.path || ((`${e.id}.ts` === e.path || `${e.id}.tsx` === e.path) && e.files === 1));
export type PluginRegistryEntry = z.infer<typeof PluginRegistryEntry>;
const commit = z.string().regex(/^[a-f0-9]{40}$/);
export const PluginRegistry = z
  .strictObject({
    format: z.literal("ramulus.plugins.registry.v1"),
    repositoryId: z.int().positive().nullable(),
    ownerId: z.int().positive().nullable(),
    commit: commit.nullable(),
    revision: z.int().nonnegative(),
    entries: z
      .array(PluginRegistryEntry)
      .max(4096)
      .refine((xs) => xs.every((x, i) => !i || x.id > (xs[i - 1]?.id ?? ""))),
  })
  .refine((r) =>
    r.revision > 0
      ? !!(r.repositoryId && r.ownerId && r.commit)
      : r.repositoryId === null && r.ownerId === null && r.commit === null,
  );
export type PluginRegistry = z.infer<typeof PluginRegistry>;
export const decodeRegistry = (raw: string) => decodePluginJson(raw, PluginRegistry, pluginRegistryLimit);
/** An operator's editable draft. Never part of a published or cached index. */
export const PluginRegistryCopy = z.strictObject({
  entryId: slug,
  draftId: PluginRef,
  title: z.string().min(1).max(128),
  revision: z.int().positive(),
  sourceDigest: PluginDigest,
  baselineDigest: PluginDigest,
  commit,
  removed: z.literal(true).optional(),
});
export type PluginRegistryCopy = z.infer<typeof PluginRegistryCopy>;

/** A contribution uses the exact bytes from the published commit. The index
 * sorts by ID and cannot reproduce the original key order or whitespace. */
export function pluginCatalogMatches(registry: PluginRegistry, catalog: string) {
  if (!registry.commit) return false;
  try {
    const credits = decodePluginJson(catalog, PluginCredits, pluginRegistryLimit);
    return (
      Object.keys(credits).length === registry.entries.length &&
      registry.entries.every((entry) => {
        const credit = credits[entry.id];
        return (
          Object.hasOwn(credits, entry.id) &&
          credit?.attribution === entry.attribution &&
          credit.summary === entry.summary &&
          credit.license === entry.license &&
          !containsSensitivePluginText(credit.attribution) &&
          !containsSensitivePluginText(credit.summary)
        );
      })
    );
  } catch {
    return false;
  }
}

export const PluginRegistryPage = z
  .strictObject({
    registry: PluginRegistry,
    /** Present only on an explicit contribution read. Never persisted in the registry cache. */
    catalog: (restrictedPluginBuild ? z.never() : z.string().max(pluginRegistryLimit)).optional(),
    local: (restrictedPluginBuild
      ? z.never()
      : z.strictObject({ seq: z.int().nonnegative(), copies: z.array(PluginRegistryCopy).max(100) })
    ).optional(),
    status: z.enum(["bundled", "cached", "current", "offline", "limited"]),
    checkedAt: z.int().nonnegative(),
    retryAt: z.int().positive().optional(),
    online: z.boolean(),
    /** The product includes metadata only. Selecting a source may require a download. */
    indexOnly: z.literal(true).optional(),
  })
  .refine(
    (page) =>
      page.catalog === undefined ||
      (page.online && page.status === "current" && pluginCatalogMatches(page.registry, page.catalog)),
  );
export type PluginRegistryPage = z.infer<typeof PluginRegistryPage>;
export const PluginRegistrySelection = z.strictObject({
  revision: z.int().nonnegative(),
  id: slug,
  bundleDigest: PluginDigest,
});
export type PluginRegistrySelection = z.infer<typeof PluginRegistrySelection>;

export const PluginRegistryMode = z.enum(["local", "bundled", "refresh", "automatic", "contribution"]);
export type PluginRegistryMode = z.infer<typeof PluginRegistryMode>;
export const PluginRegistryReview = z.strictObject({
  bundle: PluginSourceBundle,
  origin: PluginGithubOrigin.optional(),
  ticket: PluginImportTicket,
});
export type PluginRegistryReview = z.infer<typeof PluginRegistryReview>;
