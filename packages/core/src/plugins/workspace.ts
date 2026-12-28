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

export const PluginWorkspaceRootRequest = z.strictObject({
  rootPath: PluginWorkspaceRootPath,
});
export type PluginWorkspaceRootRequest = z.infer<typeof PluginWorkspaceRootRequest>;

export const PluginWorkspaceBatchRequest = z.strictObject({
  handle: PluginRef,
  operations: z.array(PluginWorkspaceOperation).min(1).max(64),
});
export type PluginWorkspaceBatchRequest = z.infer<typeof PluginWorkspaceBatchRequest>;

export const PluginWorkspaceChange = z.strictObject({
  type: PluginWorkspaceOperationType,
  path: PluginPath,
  from: PluginPath.optional(),
  to: PluginPath.optional(),
  beforeVersion: PluginWorkspaceVersion.nullable().optional(),
  afterBytes: z.int().nonnegative().optional(),
});
export type PluginWorkspaceChange = z.infer<typeof PluginWorkspaceChange>;

export const PluginWorkspaceRoot = z.strictObject({
  handle: PluginRef,
  workspaceId: PluginRef,
  rootPath: PluginWorkspaceRootPath,
  rootDigest: PluginDigest,
  treeDigest: PluginDigest,
  expiresAt: z.int().positive(),
});
export type PluginWorkspaceRoot = z.infer<typeof PluginWorkspaceRoot>;

export const PluginWorkspacePreview = z.strictObject({
  handle: PluginRef,
  workspaceId: PluginRef,
  rootPath: PluginWorkspaceRootPath,
  rootDigest: PluginDigest,
  treeDigest: PluginDigest,
  requestDigest: PluginDigest,
  expiresAt: z.int().positive(),
  operations: z.array(PluginWorkspaceOperation).min(1).max(64),
  changes: z.array(PluginWorkspaceChange).min(1).max(64),
});
export type PluginWorkspacePreview = z.infer<typeof PluginWorkspacePreview>;

/** Result returned by the command receipt after a batch has been committed. */
export const PluginWorkspaceApplyResult = z.strictObject({
  handle: PluginRef,
  requestDigest: PluginDigest,
  applied: z
    .string()
    .regex(/^[0-9]+$/)
    .transform((value) => Number(value)),
  rootDigest: PluginDigest,
  treeDigest: PluginDigest,
});
export type PluginWorkspaceApplyResult = z.infer<typeof PluginWorkspaceApplyResult>;

export const PluginWorkspaceApplyRequest = PluginWorkspaceBatchRequest.extend({
  requestDigest: PluginDigest,
});
export type PluginWorkspaceApplyRequest = z.infer<typeof PluginWorkspaceApplyRequest>;
