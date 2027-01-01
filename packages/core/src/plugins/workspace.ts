import { z } from "zod";
import { PluginDigest, PluginPath, PluginRef } from "./values.ts";

const bytes = z
  .string()
  .max(2 * 1024 * 1024)
  .refine((value) => new TextEncoder().encode(value).byteLength <= 2 * 1024 * 1024);
const PluginWorkspaceVersion = z.string().regex(/^(?:sha256:[0-9a-f]{24}|stat:[0-9]+:[0-9]+|[0-9a-f]{64})$/);

/** A relative, user-selected root inside a Host workspace. The empty string is
 * the workspace root itself and is intentionally the only special value. */
export const PluginWorkspaceRootPath = z
  .string()
  .max(256)
  .refine((path) => path === "" || PluginPath.safeParse(path).success);
export type PluginWorkspaceRootPath = z.infer<typeof PluginWorkspaceRootPath>;

const PluginWorkspaceOperationType = z.enum(["create", "replace", "rename", "delete"]);
export const PluginWorkspaceOperation = z.discriminatedUnion("type", [
  z
    .strictObject({
      type: z.literal("create"),
      path: PluginPath,
      kind: z.enum(["file", "dir"]),
      text: bytes.optional(),
    })
    .superRefine((operation, ctx) => {
      if (operation.kind === "file" && operation.text === undefined)
        ctx.addIssue({ code: "custom", path: ["text"], message: "file creation requires text" });
      if (operation.kind === "dir" && operation.text !== undefined)
        ctx.addIssue({ code: "custom", path: ["text"], message: "directory creation cannot include text" });
    }),
  z.strictObject({
    type: z.literal("replace"),
    path: PluginPath,
    text: bytes,
    /** Required for an existing file. It may be omitted when the file was
     * created earlier in the same plan and therefore has no prior version. */
    expectedVersion: PluginWorkspaceVersion.optional(),
  }),
  z.strictObject({
    type: z.literal("rename"),
    from: PluginPath,
    to: PluginPath,
    expectedVersion: PluginWorkspaceVersion.optional(),
  }),
  z.strictObject({ type: z.literal("delete"), path: PluginPath, expectedVersion: PluginWorkspaceVersion.optional() }),
]);
export type PluginWorkspaceOperation = z.infer<typeof PluginWorkspaceOperation>;

export const PluginWorkspaceReviewRequest = z.strictObject({
  runId: PluginRef,
  rootPath: PluginWorkspaceRootPath,
});
export type PluginWorkspaceReviewRequest = z.infer<typeof PluginWorkspaceReviewRequest>;

export const PluginWorkspaceChange = z.strictObject({
  type: PluginWorkspaceOperationType,
  path: PluginPath,
  from: PluginPath.optional(),
  to: PluginPath.optional(),
  beforeVersion: PluginWorkspaceVersion.optional(),
  before: bytes.optional(),
  after: bytes.optional(),
});
export type PluginWorkspaceChange = z.infer<typeof PluginWorkspaceChange>;

export const PluginWorkspacePreview = PluginWorkspaceReviewRequest.extend({
  handle: PluginRef,
  workspaceId: PluginRef,
  rootDigest: PluginDigest,
  treeDigest: PluginDigest,
  requestDigest: PluginDigest,
  expiresAt: z.int().positive(),
  changes: z.array(PluginWorkspaceChange).min(1).max(64),
});
export type PluginWorkspacePreview = z.infer<typeof PluginWorkspacePreview>;
