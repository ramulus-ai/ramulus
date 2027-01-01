import { z } from "zod";
import { PluginGithubOrigin, samePluginGithubSource } from "./github-source.ts";
import { PluginImportTicket, PluginSourceBundle } from "./source-bundle.ts";
import { pluginSourceTitle } from "./source-files.ts";
import { PluginDigest, PluginLocalId } from "./values.ts";

const slug = PluginLocalId.refine((s) => !!pluginSourceTitle(s));
export const PluginDirectoryInfo = z.strictObject({
  sourceId: PluginLocalId,
  name: z
    .string()
    .min(1)
    .max(80)
    .refine((s) => s.trim() === s && !/[\p{Cs}\p{Cc}\p{Cf}]/u.test(s)),
});
export const PluginDirectoryItem = z.strictObject({ id: slug, folder: z.boolean() });
export type PluginDirectoryItem = z.infer<typeof PluginDirectoryItem>;
export const PluginDirectoryListing = z.strictObject({ list: z.literal(true), after: slug.optional() });
export const PluginDirectoryPage = PluginDirectoryInfo.extend({
  entries: z.array(PluginDirectoryItem).max(32),
  next: slug.optional(),
});
export type PluginDirectoryPage = z.infer<typeof PluginDirectoryPage>;
export const PluginDirectorySelection = z.strictObject({ sourceId: PluginLocalId, id: slug });
export type PluginDirectorySelection = z.infer<typeof PluginDirectorySelection>;
export const PluginDirectoryQuery = z.union([PluginDirectoryListing, PluginDirectorySelection]);
export type PluginDirectoryQuery = z.infer<typeof PluginDirectoryQuery>;
const PluginDirectoryOrigin = PluginDirectoryInfo.extend({
  kind: z.literal("directory"),
  id: slug,
  sourceDigest: PluginDigest,
});
export const PluginDirectoryReview = z.strictObject({
  bundle: PluginSourceBundle,
  ticket: PluginImportTicket,
  origin: PluginDirectoryOrigin,
});
export type PluginDirectoryReview = z.infer<typeof PluginDirectoryReview>;
export const PluginSourceOrigin = z.union([PluginGithubOrigin, PluginDirectoryOrigin]);
export type PluginSourceOrigin = z.infer<typeof PluginSourceOrigin>;
export const PluginSourceBaseline = z.union([
  PluginGithubOrigin.extend({ revision: z.int().positive() }),
  PluginDirectoryOrigin.extend({ revision: z.int().positive() }),
]);
export function samePluginSource(a: PluginSourceOrigin, b: PluginSourceOrigin) {
  if (a.kind === "directory" || b.kind === "directory")
    return a.kind === "directory" && b.kind === "directory" && a.sourceId === b.sourceId && a.id === b.id;
  return samePluginGithubSource(a, b);
}
