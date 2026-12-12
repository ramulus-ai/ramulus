// Universal per-turn workspace file checkpoints (works on both Git and non-Git workspaces)
// and OS execution sandbox metadata shared across Core, Host, Engine, Client SDK, and Workbench UI.
import { z } from "zod";
import { Id } from "./model.ts";

export const CheckpointChangeKind = z.enum(["created", "modified", "deleted"]);
export type CheckpointChangeKind = z.infer<typeof CheckpointChangeKind>;

export const CheckpointFileChange = z.object({
  /** Workspace-relative POSIX path. */
  path: z.string().min(1).max(2048),
  kind: CheckpointChangeKind,
  beforeSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  afterSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .nullable(),
  beforeSize: z.number().int().nonnegative().nullable(),
  afterSize: z.number().int().nonnegative().nullable(),
});
export type CheckpointFileChange = z.infer<typeof CheckpointFileChange>;

export const TurnCheckpoint = z.object({
  id: Id,
  agentId: Id,
  workspaceId: Id,
  turnId: Id,
  createdAt: z.number().int(),
  revertedAt: z.number().int().nullable(),
  files: z.array(CheckpointFileChange),
});
export type TurnCheckpoint = z.infer<typeof TurnCheckpoint>;

export const CheckpointRevertConflict = z.object({
  path: z.string().min(1),
  reason: z.enum(["modified_by_user", "missing_blob", "path_outside_workspace"]),
});
export type CheckpointRevertConflict = z.infer<typeof CheckpointRevertConflict>;

export const CheckpointRevertInput = z.object({
  /** Overwrite files even if human edits occurred after the AI turn completed. */
  force: z.boolean().optional(),
});
export type CheckpointRevertInput = z.infer<typeof CheckpointRevertInput>;

export const CheckpointRevertResult = z.object({
  ok: z.boolean(),
  checkpointId: Id,
  restoredPaths: z.array(z.string()),
  deletedPaths: z.array(z.string()),
  conflicts: z.array(CheckpointRevertConflict),
  revertedAt: z.number().int().nullable(),
});
export type CheckpointRevertResult = z.infer<typeof CheckpointRevertResult>;

export const SandboxBackend = z.enum(["seatbelt", "bubblewrap", "windows_restricted", "none"]);
export type SandboxBackend = z.infer<typeof SandboxBackend>;

export const CheckpointRoutes = {
  agentCheckpoints: (agentId: string) => `/api/agents/${encodeURIComponent(agentId)}/checkpoints`,
  revertCheckpoint: (checkpointId: string) => `/api/checkpoints/${encodeURIComponent(checkpointId)}/revert`,
} as const;
