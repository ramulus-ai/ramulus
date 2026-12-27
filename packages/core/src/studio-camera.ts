import { z } from "zod";

// Sequence zero carries ftyp + moov. Every subsequent part is one keyframe-aligned moof + mdat.
// Counts include initialization. Times are relative to the first camera frame, in milliseconds.
export const studioCameraLimits = {
  maxBytes: 8 * 1024 * 1024,
  maxInFlight: 4,
  maxCount: 43_201,
  offlineBytes: 64 * 1024 * 1024,
} as const;
const ms = z.number().int().min(0).max(86_400_000);
const count = z.number().int().min(0).max(studioCameraLimits.maxCount);
const sequence = count.max(studioCameraLimits.maxCount - 1);
const offsetMs = z.number().int().min(-120000).max(120000);
const version = z.number().int().nonnegative();
const uploadId = z.string().uuid();
const takeId = z.string().regex(/^take-[1-9]\d{0,6}$/);
const id = z.string().regex(/^vs-[a-f0-9-]{36}$/);
const sessionId = z.string().min(1).max(180);

export const StudioCameraUpload = z.object({
  uploadId,
  sessionId,
  segment: z.number().int().positive(),
  maxBytes: z.literal(studioCameraLimits.maxBytes),
  maxInFlight: z.literal(studioCameraLimits.maxInFlight),
});
export type StudioCameraUpload = z.infer<typeof StudioCameraUpload>;
export const StudioCameraReceipt = z.object({
  uploadId,
  state: z.enum(["complete", "prefix", "cancelled"]),
  version,
  count,
  durationMs: ms,
});
export type StudioCameraReceipt = z.infer<typeof StudioCameraReceipt>;

export const StudioCameraPart = z
  .object({
    seq: sequence,
    startMs: ms,
    endMs: ms,
    bytes: z.number().int().min(1).max(studioCameraLimits.maxBytes),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict()
  .refine((part) =>
    part.seq === 0
      ? part.startMs === 0 && part.endMs === 0
      : part.endMs > part.startMs && part.endMs - part.startMs <= 10_000 && (part.seq !== 1 || part.startMs === 0),
  );
export type StudioCameraPart = z.infer<typeof StudioCameraPart>;

const scope = { id, uploadId };
export const StudioCameraCommand = z.discriminatedUnion("action", [
  z.object({ action: z.literal("init"), ...scope, sessionId, offsetMs, format: z.literal("avc-fmp4") }).strict(),
  z.object({ action: z.literal("append"), ...scope, part: StudioCameraPart }).strict(),
  z.object({ action: z.literal("status"), ...scope, count: count.optional() }).strict(),
  z
    .object({
      action: z.literal("finalize"),
      ...scope,
      takeId,
      version,
      mode: z.enum(["complete", "prefix"]),
      count: count.min(2),
      durationMs: ms.positive(),
    })
    .strict(),
  z.object({ action: z.literal("cancel"), ...scope, takeId, version }).strict(),
  // A failed recording with no playable screen has no take id to cancel.
  z
    .object({
      action: z.literal("abandon"),
      ...scope,
      sessionId,
      version,
      confirmedBytes: z.number().int().nonnegative(),
    })
    .strict(),
  // A local operator may explicitly release a legacy, single-file pending take.
  z.object({ action: z.literal("discard"), id, takeId, version }).strict(),
]);
export type StudioCameraCommand = z.infer<typeof StudioCameraCommand>;

export const StudioCameraConfirmation = z.object({
  id,
  uploadId: uploadId.optional(),
  state: z.enum(["reserved", "receiving", "complete", "prefix", "cancelled"]),
  version,
  takeId: takeId.optional(),
  offsetMs: offsetMs.optional(),
  screenMs: ms,
  recoverableMs: ms,
  contiguous: count,
  received: z.array(sequence).max(studioCameraLimits.maxCount),
  missing: z.array(sequence).max(studioCameraLimits.maxCount),
  gaps: z.array(z.object({ startMs: ms, endMs: ms })).max(studioCameraLimits.maxCount),
  bytes: z.number().int().nonnegative(),
  lowSpace: z.boolean(),
});
export type StudioCameraConfirmation = z.infer<typeof StudioCameraConfirmation>;
