import { z } from "zod";
import { PluginSourceBundle } from "./source-bundle.ts";
import { pluginSourceEntry, pluginSourceTitle } from "./source-files.ts";
import { PluginDigest, PluginLocalId, PluginRef } from "./values.ts";

const slug = PluginLocalId.refine((id) => !!pluginSourceTitle(id));
const commit = z.string().regex(/^[0-9a-f]{40}$/);
export const PluginSyncAccount = z.strictObject({
  login: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/),
  id: z.int().positive(),
});
export type PluginSyncAccount = z.infer<typeof PluginSyncAccount>;
export const PluginSyncRepo = z.strictObject({
  name: z
    .string()
    .regex(/^[A-Za-z0-9_.-]{1,100}$/)
    .refine((s) => s !== "." && s !== ".."),
  id: z.int().positive(),
  branch: z
    .string()
    .min(1)
    .max(255)
    .refine(
      (s) => !/[\p{Cc}\p{Cf}\\?#]/u.test(s) && s.split("/").every((part) => !!part && part !== "." && part !== ".."),
    ),
});
export type PluginSyncRepo = z.infer<typeof PluginSyncRepo>;
export const PluginSyncBinding = z.strictObject({
  bindingId: PluginRef,
  account: PluginSyncAccount,
  repository: PluginSyncRepo,
});
export type PluginSyncBinding = z.infer<typeof PluginSyncBinding>;
export const PluginSyncLink = z.strictObject({
  id: slug,
  draftId: PluginRef,
  digest: PluginDigest,
  commit,
  at: z.int().nonnegative(),
});
export type PluginSyncLink = z.infer<typeof PluginSyncLink>;
const bound = { bindingId: PluginRef };
// Page numbers are relative to one immutable branch tip, even when a newer
// commit arrives while a user is choosing an earlier draft.
const cursor = z.strictObject({ tip: commit, page: z.int().positive().max(2_147_483_647) });
export const PluginSyncQuery = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("status") }),
  z.strictObject({ type: z.literal("account"), page: z.int().min(1).max(100).optional() }),
  z.strictObject({ type: z.literal("browse"), ...bound, commit: commit.optional(), cursor: cursor.optional() }),
  z.strictObject({
    type: z.literal("compare"),
    ...bound,
    drafts: z
      .array(PluginRef)
      .min(1)
      .max(8)
      .refine((ids) => new Set(ids).size === ids.length),
  }),
  z.strictObject({ type: z.literal("restore"), ...bound, id: slug, commit }),
]);
export type PluginSyncQuery = z.infer<typeof PluginSyncQuery>;
export const PluginSyncDecision = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("bind"), account: PluginSyncAccount, repository: PluginSyncRepo }),
  z.strictObject({ type: z.literal("create"), account: PluginSyncAccount }),
  z.strictObject({ type: z.literal("stop"), ...bound, draftId: PluginRef }),
  z.strictObject({ type: z.literal("disconnect"), ...bound }),
  z.strictObject({ type: z.literal("apply"), ...bound, handle: PluginRef }),
]);
export type PluginSyncDecision = z.infer<typeof PluginSyncDecision>;
const item = z.strictObject({
  id: slug,
  draftId: PluginRef.optional(),
  revision: z.int().positive().optional(),
  action: z.enum(["push", "pull", "copy", "same", "conflict", "removed"]),
  local: PluginSourceBundle.optional(),
  remote: PluginSourceBundle.optional(),
  remoteKind: z.enum(["file", "directory"]).optional(),
});
export type PluginSyncItem = z.infer<typeof item>;
export const PluginSyncReply = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("status"),
    binding: PluginSyncBinding.nullable(),
    links: z.array(PluginSyncLink),
    drafts: z
      .array(z.strictObject({ draftId: PluginRef, title: z.string().max(128), revision: z.int().positive() }))
      .max(100),
  }),
  z.strictObject({
    type: z.literal("account"),
    account: PluginSyncAccount,
    repositories: z.array(PluginSyncRepo).max(100),
    more: z.boolean(),
  }),
  z.strictObject({
    type: z.literal("browse"),
    commit,
    entries: z.array(slug).max(4096),
    cursor,
    history: z
      .array(z.strictObject({ commit, at: z.int().nonnegative().max(8_640_000_000_000_000).optional() }))
      .max(30),
    more: z.boolean(),
  }),
  z.strictObject({
    type: z.literal("review"),
    ...bound,
    commit,
    items: z.array(item).min(1).max(8),
    handle: PluginRef,
    expiresAt: z.int().positive(),
  }),
]);
export type PluginSyncReply = z.infer<typeof PluginSyncReply>;
export type PluginSyncReview = Extract<PluginSyncReply, { type: "review" }>;

/** A lone plugin.ts can mean plugins/plugin.ts or plugins/plugin/plugin.ts.
 * Preserve the reviewed tree's location until adding modules requires a folder. */
export function pluginSyncFiles(item: PluginSyncItem, side: "local" | "remote") {
  const { id, remoteKind } = item;
  const bundle = item[side];
  if (!bundle) return [];
  slug.parse(id);
  const paths = bundle.files.map((f) => f.path);
  const single = paths.length === 1 && (paths[0] === `${id}.ts` || paths[0] === `${id}.tsx`);
  const folder = !(remoteKind === "file" && single) && !!pluginSourceEntry(paths, true);
  if (side === "remote" && remoteKind && folder !== (remoteKind === "directory")) throw Error("invalid_source");
  return bundle.files.map((file) => {
    if (!folder && file.path !== `${id}.ts` && file.path !== `${id}.tsx`) throw Error("invalid_source");
    return { ...file, path: folder ? `plugins/${id}/${file.path}` : `plugins/${file.path}` };
  });
}
export function pluginSyncAction(
  local: string,
  remote: string | undefined,
  base: string | undefined,
): PluginSyncItem["action"] {
  if (remote === local) return "same";
  if (!remote) return base ? "removed" : "push";
  if (!base) return "conflict";
  if (remote === base) return "push";
  return local === base ? "pull" : "conflict";
}
