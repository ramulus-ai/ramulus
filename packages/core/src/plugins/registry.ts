import { z } from "zod";
import { PluginGithubOrigin } from "./github-source.ts";
import { PluginImportTicket, PluginSourceBundle } from "./source-bundle.ts";
import { pluginSourceLimits, pluginSourceTitle } from "./source-files.ts";
import { decodePluginJson, PluginDigest, PluginLocalId } from "./values.ts";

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
export const PluginRegistryPage = z.strictObject({
  registry: PluginRegistry,
  status: z.enum(["bundled", "cached", "current", "offline", "limited"]),
  checkedAt: z.int().nonnegative(),
  retryAt: z.int().positive().optional(),
  online: z.boolean(),
});
export type PluginRegistryPage = z.infer<typeof PluginRegistryPage>;
export const PluginRegistrySelection = z.strictObject({
  revision: z.int().nonnegative(),
  id: slug,
  bundleDigest: PluginDigest,
});
export type PluginRegistrySelection = z.infer<typeof PluginRegistrySelection>;

export const PluginRegistryMode = z.enum(["local", "bundled", "refresh", "automatic"]);
export type PluginRegistryMode = z.infer<typeof PluginRegistryMode>;
export const PluginRegistryReview = z.strictObject({
  bundle: PluginSourceBundle,
  origin: PluginGithubOrigin.optional(),
  ticket: PluginImportTicket,
});
export type PluginRegistryReview = z.infer<typeof PluginRegistryReview>;
