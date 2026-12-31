import { z } from "zod";
import { PluginVersionChanges } from "./changes.ts";
import { PluginGuideText } from "./guide.ts";
import {
  PluginSourcePath,
  pluginFileTitle,
  pluginGuidePath,
  pluginSourceEntry,
  pluginSourceLimits,
  pluginSourceTitle,
} from "./source-files.ts";
import { decodePluginJson, PluginDigest, PluginRef } from "./values.ts";

// A transport for editable source only. The manifest never selects a runtime,
// absolute destination, installation, principal, authority or executable.
export const pluginBundleBytes = 5 * 1024 * 1024;
const utf8 = new TextEncoder();

const title = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine((s) => !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(s));
const files = z
  .array(
    z.strictObject({
      path: PluginSourcePath,
      blobId: PluginDigest,
      source: z.string().max(pluginSourceLimits.fileBytes),
    }),
  )
  .min(1)
  .max(pluginSourceLimits.files)
  .refine((entries) => {
    const entryPath = pluginSourceEntry(entries.map((e) => e.path));
    if (!entryPath || !entries.find((e) => e.path === entryPath)?.source.trim()) return false;
    let size = 0;
    for (const entry of entries) {
      const bytes = utf8.encode(entry.source).length;
      size += bytes;
      if (
        size > pluginSourceLimits.bytes ||
        bytes > pluginSourceLimits.fileBytes ||
        (entry.path === pluginGuidePath && !PluginGuideText.safeParse(entry.source).success) ||
        /\p{Cs}/u.test(entry.source) ||
        entry.source.includes("\0")
      )
        return false;
    }
    return true;
  });
export const PluginSourceBundle = z.strictObject({
  format: z.literal("ramulus.plugin.source.v1"),
  title,
  sourceDigest: PluginDigest,
  files,
});
export type PluginSourceBundle = z.infer<typeof PluginSourceBundle>;
export function pluginSourceManifest(files: readonly { path: string; blobId: string }[]) {
  return JSON.stringify(
    [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)).map((f) => [f.path, f.blobId]),
  );
}

/** Repository entries are untrusted source. Keep the name and bytes so local
 * downloads and the in-app copy identify the same draft revision. */
export async function pluginSingleSource(path: string, source: string, hash: (text: string) => Promise<string>) {
  const title = pluginFileTitle(path);
  if (!title || !source.trim() || utf8.encode(source).length > pluginSourceLimits.fileBytes)
    throw Error("invalid_source");

  const files = [{ path, source, blobId: await hash(source) }];
  return PluginSourceBundle.parse({
    format: "ramulus.plugin.source.v1",
    title,
    sourceDigest: await hash(pluginSourceManifest(files)),
    files,
  });
}

/** The caller selects exactly one source directory. Paths are relative to
 * that root and never include the user's local directory name. */
export async function pluginDirectorySource(
  slug: string,
  inputs: readonly { path: string; source: string }[],
  hash: (text: string) => Promise<string>,
) {
  const title = pluginSourceTitle(slug);
  const entry = pluginSourceEntry(
    inputs.map((file) => file.path),
    true,
  );
  if (!title || !entry || !inputs.find((f) => f.path === entry)?.source.trim()) throw Error("invalid_source");
  let bytes = 0;
  for (const file of inputs) {
    const length = utf8.encode(file.source).length;
    bytes += length;
    if (length > pluginSourceLimits.fileBytes || bytes > pluginSourceLimits.bytes) throw Error("quota_exceeded");
  }
  const files = await Promise.all(
    [...inputs]
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      .map(async ({ path, source }) => ({ path, source, blobId: await hash(source) })),
  );
  return PluginSourceBundle.parse({
    format: "ramulus.plugin.source.v1",
    title,
    sourceDigest: await hash(pluginSourceManifest(files)),
    files,
  });
}

/** Validate the whole file set before a user is asked to import or save it.
 * This detects corruption. It grants no publisher identity or execution permission. */
export async function verifyPluginBundle(bundle: PluginSourceBundle, hash: (value: string) => Promise<string>) {
  PluginSourceBundle.parse(bundle);
  if ((await hash(pluginSourceManifest(bundle.files))) !== bundle.sourceDigest) throw Error("digest_mismatch");
  for (const file of bundle.files) if ((await hash(file.source)) !== file.blobId) throw Error("digest_mismatch");
}

/** A local source archive preserves the exact plugin root, including the lock
 * and vendored files. It carries no catalog entry or local draft metadata. */
export async function pluginSourceArchiveFiles(bundle: PluginSourceBundle, hash: (value: string) => Promise<string>) {
  await verifyPluginBundle(bundle, hash);
  const entries: Record<string, Uint8Array> = Object.create(null);
  for (const { path, source } of [...bundle.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)))
    entries[path] = utf8.encode(source);
  return entries;
}

export function decodePluginBundle(raw: string) {
  return decodePluginJson(raw, PluginSourceBundle, pluginBundleBytes);
}
export const PluginImportTicket = z.strictObject({
  compareAccess: z.literal(true).optional(),
  handle: PluginRef,
  sourceDigest: PluginDigest,
  title,
  files: z.int().positive().max(pluginSourceLimits.files),
  expiresAt: z.int().positive(),
});
export type PluginImportTicket = z.infer<typeof PluginImportTicket>;

/** Bind a read-only check to an already staged upstream bundle and a saved draft.
 * Neither source nor a permission grant crosses the wire. */
const comparison = z.strictObject({
  draftId: PluginRef,
  revision: z.int().positive(),
  baseDigest: PluginDigest,
  sourceDigest: PluginDigest,
});
export const PluginSourceComparison = comparison.extend({ handle: PluginRef });
export type PluginSourceComparison = z.infer<typeof PluginSourceComparison>;
export const PluginSourceAccess = comparison.extend({ actions: PluginVersionChanges.shape.actions });
export type PluginSourceAccess = z.infer<typeof PluginSourceAccess>;
