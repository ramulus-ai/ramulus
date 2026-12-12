// HTTP routes for Ramulus Pet v2.0 (Stage 1–3: instances, stream, memory, triggers, workers, delegations, market & voice).
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import {
  AttachmentKind,
  type DeviceGrant,
  isPetPrincipalReadOnly,
  PetAvatarCrop,
  PetAvatarFrameMode,
  PetAvatarMotionStyle,
  PetCustomAvatarKind,
  type PetDelegation,
  PetLayeredSvgPivots,
  PetRoutes,
  PetSpriteSheetSpec,
  type PetTokenPrincipal,
  petFsWorkspaceId,
} from "@ramulus/core";
import { MAX_AVATAR_PACK_BYTES } from "@ramulus/pet";
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { SAFE_INLINE_IMAGE_MIMES } from "../../storage/attachments.ts";
import type { AgentPrincipal } from "../agents/access.ts";
import { CommandError } from "../command-error.ts";
import type { RelayAttachmentInput } from "./delegation.ts";
import type { PetHostService } from "./index.ts";

type PetHttpErrorStatus = 400 | 401 | 403 | 404 | 409 | 413 | 500 | 501 | 503;

export interface PetRouteHelpers {
  grantOf: (c: Context) => DeviceGrant | null | undefined;
  agentPrincipalOf: (c: Context) => AgentPrincipal | null;
  petPrincipalOf: (c: Context) => PetTokenPrincipal | null;
  isInternalRelayHook?: (c: Context) => boolean;
  fail: (c: Context, status: PetHttpErrorStatus, code: string, message: string) => Response;
}

function etagMatches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === "*") return true;
  const target = etag.replace(/^W\//i, "");
  return trimmed.split(",").some((tag) => tag.trim().replace(/^W\//i, "") === target);
}

function jsonWithEtag(
  c: Context,
  data: unknown,
  options?: { hashSource?: unknown; extraHeaders?: Record<string, string> },
): Response {
  const hashInput = options?.hashSource !== undefined ? JSON.stringify(options.hashSource) : JSON.stringify(data);
  const etag = `W/"${createHash("sha1").update(hashInput).digest("base64url").slice(0, 20)}"`;
  if (etagMatches(c.req.header("if-none-match"), etag)) {
    return c.body(null, 304, {
      etag,
      "cache-control": "private, no-cache",
      vary: "Accept-Encoding",
      ...options?.extraHeaders,
    });
  }
  const body = options?.hashSource !== undefined ? JSON.stringify(data) : hashInput;
  return c.body(body, 200, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "private, no-cache",
    etag,
    vary: "Accept-Encoding",
    ...options?.extraHeaders,
  });
}

function handlePetError(c: Context, err: unknown, fail: PetRouteHelpers["fail"]): Response {
  if (err instanceof CommandError) {
    const status: PetHttpErrorStatus =
      err.code === "not_found"
        ? 404
        : err.code === "forbidden" || (err.code === "invalid_path" && /escape/i.test(err.message))
          ? 403
          : err.code === "command_conflict" || err.code === "conflict"
            ? 409
            : err.code === "workspace_unavailable" || err.code === "executor_not_ready"
              ? 503
              : 400;
    return fail(c, status, err.code, err.message);
  }
  return fail(c, 500, "internal_error", err instanceof Error ? err.message : String(err));
}

function requirePetReadAccess(c: Context, helpers: PetRouteHelpers, targetPetId?: string): Response | null {
  const grant = helpers.grantOf(c);
  if (grant && !grant.capabilities.includes("read")) {
    return helpers.fail(c, 403, "forbidden", "Device grant does not include read permission");
  }
  const ap = helpers.agentPrincipalOf(c);
  if (ap && targetPetId !== undefined) {
    return helpers.fail(
      c,
      403,
      "agent_scope_forbidden",
      "Regular Agent sessions cannot inspect or manage Pet internals",
    );
  }
  const petPrincipal = helpers.petPrincipalOf(c);
  if (petPrincipal && targetPetId && petPrincipal.petId !== targetPetId) {
    return helpers.fail(c, 403, "agent_scope_forbidden", "Pet token cannot access another Pet");
  }
  return null;
}

function parseByteRange(
  header: string | null,
  totalSize: number,
): { ok: true; start: number; end: number } | { ok: false } {
  if (!header || !Number.isSafeInteger(totalSize) || totalSize <= 0) return { ok: false };
  const match = /^bytes=([0-9]*)-([0-9]*)$/i.exec(header.trim());
  if (!match) return { ok: false };
  const startRaw = match[1] ?? "";
  const endRaw = match[2] ?? "";
  if (!startRaw && !endRaw) return { ok: false };
  let start: number;
  let end: number;
  if (!startRaw) {
    const suffix = Number(endRaw);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { ok: false };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else if (!endRaw) {
    start = Number(startRaw);
    if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) return { ok: false };
    end = totalSize - 1;
  } else {
    start = Number(startRaw);
    end = Number(endRaw);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= totalSize) {
      return { ok: false };
    }
    end = Math.min(end, totalSize - 1);
  }
  return { ok: true, start, end };
}

export function registerPetRoutes<E extends { Variables: Record<string, unknown> }>(
  app: Hono<E>,
  petService: PetHostService,
  helpers: PetRouteHelpers,
): void {
  const { fail } = helpers;

  // ── Static routes first (before :petId param) ──

  app.get(PetRoutes.pets, (c) => {
    const denied = requirePetReadAccess(c, helpers);
    if (denied) return denied;
    try {
      return jsonWithEtag(c, petService.listPets());
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get(PetRoutes.petDefaults, (c) => {
    const denied = requirePetReadAccess(c, helpers);
    if (denied) return denied;
    try {
      return jsonWithEtag(c, petService.getDefaults());
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  // Stage 2-3 static routes
  app.get(PetRoutes.petDelegationTargets, async (c) => {
    const denied = requirePetReadAccess(c, helpers);
    if (denied) return denied;
    try {
      if (petService.stage23?.listDelegationTargets) {
        return c.json(await petService.stage23.listDelegationTargets());
      }
      return fail(c, 501, "not_implemented", "Inter-Pet delegation targets are enabled in Stage 3 (M2A)");
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get(PetRoutes.petMarket, async (c) => {
    const denied = requirePetReadAccess(c, helpers);
    if (denied) return denied;
    try {
      if (petService.stage23?.listMarket) {
        const q = c.req.query("q");
        const category = c.req.query("category");
        const petId = c.req.query("petId");
        const live = c.req.query("live") === "1" || c.req.query("live") === "true";
        return c.json(
          await petService.stage23.listMarket(
            {
              ...(q !== undefined ? { q } : {}),
              ...(category !== undefined ? { category } : {}),
              ...(petId !== undefined ? { petId } : {}),
              ...(live ? { live: true } : {}),
            },
            c.req.raw.signal,
          ),
        );
      }
      return fail(c, 501, "not_implemented", "Pet Marketplace is enabled in Stage 3 (M2A)");
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.post(PetRoutes.petMarketPreflight, async (c) => {
    const denied = requirePetReadAccess(c, helpers);
    if (denied) return denied;
    try {
      if (petService.stage23?.preflightMarket) {
        const body = await c.req.json().catch(() => null);
        return c.json(await petService.stage23.preflightMarket(body));
      }
      return fail(c, 501, "not_implemented", "Pet Marketplace preflight is enabled in Stage 3 (M2A)");
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.post(PetRoutes.petRelayDelegations, async (c) => {
    const denied = requirePetReadAccess(c, helpers);
    if (denied) return denied;
    if (helpers.petPrincipalOf(c)) {
      return fail(c, 403, "forbidden", "Pet tokens cannot invoke Host-to-Host relay endpoints");
    }
    try {
      if (petService.stage23?.relayCreateDelegation) {
        const body = (await c.req.json().catch(() => null)) as {
          delegation?: PetDelegation;
          attachments?: RelayAttachmentInput[];
        } | null;
        if (!body?.delegation) return fail(c, 400, "invalid_input", "Missing delegation payload");
        return c.json(
          await petService.stage23.relayCreateDelegation({
            delegation: body.delegation,
            ...(body.attachments ? { attachments: body.attachments } : {}),
          }),
        );
      }
      return fail(c, 501, "not_implemented", "Peer Host Pet delegation relay is enabled in Stage 3 (M2A)");
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get("/api/pets/relay/delegations/:delegationId", (c) => {
    const denied = requirePetReadAccess(c, helpers);
    if (denied) return denied;
    if (helpers.petPrincipalOf(c)) {
      return fail(c, 403, "forbidden", "Pet tokens cannot invoke Host-to-Host relay endpoints");
    }
    try {
      if (petService.stage23?.relayGetDelegation) {
        return c.json(petService.stage23.relayGetDelegation(c.req.param("delegationId")));
      }
      return fail(c, 501, "not_implemented", "Peer Host Pet delegation relay is enabled in Stage 3 (M2A)");
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.post("/api/pets/relay/delegations/:delegationId/cancel", async (c) => {
    const denied = requirePetReadAccess(c, helpers);
    if (denied) return denied;
    if (helpers.petPrincipalOf(c)) {
      return fail(c, 403, "forbidden", "Pet tokens cannot invoke Host-to-Host relay endpoints");
    }
    try {
      if (petService.stage23?.relayCancelDelegation) {
        return c.json(await petService.stage23.relayCancelDelegation(c.req.param("delegationId")));
      }
      return fail(c, 501, "not_implemented", "Peer Host Pet delegation relay is enabled in Stage 3 (M2A)");
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.post("/api/pets/relay/delegations/:delegationId/reply", async (c) => {
    const denied = requirePetReadAccess(c, helpers);
    if (denied) return denied;
    if (helpers.petPrincipalOf(c)) {
      return fail(c, 403, "forbidden", "Pet tokens cannot invoke Host-to-Host relay endpoints");
    }
    try {
      if (petService.stage23?.relayReplyDelegation) {
        const body = (await c.req.json().catch(() => null)) as { text?: unknown } | null;
        if (typeof body?.text !== "string" || !body.text.trim()) {
          return fail(c, 400, "invalid_input", "Reply text is required");
        }
        return c.json(await petService.stage23.relayReplyDelegation(c.req.param("delegationId"), body.text));
      }
      return fail(c, 501, "not_implemented", "Peer Host Pet delegation relay is enabled in Stage 3 (M2A)");
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.post("/api/pets/relay/delegations/:delegationId/attachments", async (c) => {
    const denied = requirePetReadAccess(c, helpers);
    if (denied) return denied;
    if (helpers.petPrincipalOf(c)) {
      return fail(c, 403, "forbidden", "Pet tokens cannot invoke Host-to-Host relay endpoints");
    }
    try {
      if (petService.stage23?.relayUploadAttachment) {
        const body = (await c.req.json().catch(() => null)) as RelayAttachmentInput | null;
        if (!body?.name || !body?.sha256 || !body?.contentBase64) {
          return fail(c, 400, "invalid_input", "Missing attachment fields (name, sha256, contentBase64)");
        }
        return c.json(await petService.stage23.relayUploadAttachment(c.req.param("delegationId"), body));
      }
      return fail(c, 501, "not_implemented", "Peer Host Pet delegation relay is enabled in Stage 3 (M2A)");
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get("/api/pets/relay/delegations/:delegationId/artifacts/:name", (c) => {
    const denied = requirePetReadAccess(c, helpers);
    if (denied) return denied;
    if (helpers.petPrincipalOf(c)) {
      return fail(c, 403, "forbidden", "Pet tokens cannot invoke Host-to-Host relay endpoints");
    }
    try {
      if (petService.stage23?.relayGetArtifact) {
        const name = c.req.param("name");
        const art = petService.stage23.relayGetArtifact(c.req.param("delegationId"), name);
        return new Response(new Uint8Array(art.bytes), {
          status: 200,
          headers: {
            "content-type": art.mime,
            "content-length": String(art.bytes.byteLength),
            "x-ramulus-sha256": art.sha256,
            "x-content-type-options": "nosniff",
            "cache-control": "private, no-store",
          },
        });
      }
      return fail(c, 501, "not_implemented", "Peer Host Pet delegation relay is enabled in Stage 3 (M2A)");
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  const limitBody = (maxSize: number) =>
    bodyLimit({ maxSize, onError: (c) => fail(c, 413, "body_too_large", "Request body is too large") });

  // Webhook ingress endpoints (auth middleware exemptions handled in server.ts)
  app.post("/api/hooks/pet/:triggerId", limitBody(32 * 1024), async (c) => {
    if (petService.stage23?.handleDirectWebhook) {
      return petService.stage23.handleDirectWebhook(c);
    }
    return fail(c, 501, "not_implemented", "Pet webhook trigger ingress is enabled in Stage 3 (M2A)");
  });

  app.post("/api/hooks/public/:publicHookId", limitBody(32 * 1024), async (c) => {
    if (!helpers.isInternalRelayHook?.(c)) {
      return fail(c, 403, "forbidden", "Public hook endpoint is reserved for internal Relay bridge delivery");
    }
    if (petService.stage23?.handlePublicWebhookHttp) {
      return petService.stage23.handlePublicWebhookHttp(c);
    }
    return fail(c, 501, "not_implemented", "Relay public webhook ingress is enabled in Stage 3 (M2A)");
  });

  // ── Parameterized :petId routes (Stage 1 Core) ──

  app.get("/api/pets/:petId", (c) => {
    const petId = c.req.param("petId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      const pet = petService.registry.checkAvailability(petId, { throwIfUnavailable: false });
      return jsonWithEtag(c, pet);
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get("/api/pets/:petId/messages", (c) => {
    const petId = c.req.param("petId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      petService.registry.requirePet(petId);
      const beforeRaw = c.req.query("beforeSeq");
      const afterRaw = c.req.query("afterSeq");
      const limitRaw = c.req.query("limit");
      const sinceSeqRaw = c.req.query("sinceSeq");
      const incrementalParam = c.req.query("incremental");
      const incremental = incrementalParam === "1" || incrementalParam === "true";
      const matterId = c.req.query("matterId") || undefined;
      const beforeSeq = beforeRaw !== undefined ? Number.parseInt(beforeRaw, 10) : undefined;
      const afterSeq = afterRaw !== undefined ? Number.parseInt(afterRaw, 10) : undefined;
      const limit = limitRaw !== undefined ? Number.parseInt(limitRaw, 10) : undefined;
      const sinceSeq = sinceSeqRaw !== undefined ? Number.parseInt(sinceSeqRaw, 10) : undefined;
      if (
        beforeSeq === undefined &&
        afterSeq === undefined &&
        sinceSeq !== undefined &&
        Number.isSafeInteger(sinceSeq) &&
        sinceSeq >= 0
      ) {
        const delta = petService.repo.petMessagesDeltaSince(petId, sinceSeq, matterId);
        if (delta?.unchanged) {
          return c.json({
            messages: [],
            hasMore: false,
            hasNewer: false,
            oldestSeq: null,
            newestSeq: null,
            seq: delta.seq,
            unchanged: true,
          });
        }
        if (delta && incremental && delta.messages.length <= 50) {
          return c.json({
            messages: delta.messages,
            hasMore: false,
            hasNewer: false,
            oldestSeq: delta.messages[0]?.seq ?? null,
            newestSeq: delta.messages.at(-1)?.seq ?? null,
            seq: delta.seq,
            incremental: true,
            ...(delta.removedMessageIds.length > 0 ? { removedMessageIds: delta.removedMessageIds } : {}),
          });
        }
      }
      const seq = petService.repo.lastSeq();
      const page = petService.repo.petMessages(petId, {
        ...(beforeSeq !== undefined && Number.isFinite(beforeSeq) ? { beforeSeq } : {}),
        ...(afterSeq !== undefined && Number.isFinite(afterSeq) ? { afterSeq } : {}),
        ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
        ...(matterId ? { matterId } : {}),
      });
      // Hash page content without volatile global `seq` so sibling Agent streaming never breaks Pet 304 cache hits.
      return jsonWithEtag(c, { ...page, seq }, { hashSource: page, extraHeaders: { "x-ramulus-seq": String(seq) } });
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  const JsonPetAttachmentUpload = z.object({
    kind: AttachmentKind.default("image"),
    name: z.string().min(1).max(260),
    mime: z.string().min(1).max(160),
    dataBase64: z.string().min(1),
    thumbBase64: z.string().nullable().optional(),
    sha256: z.string().nullable().optional(),
    width: z.number().int().positive().nullable().optional(),
    height: z.number().int().positive().nullable().optional(),
    lqip: z.string().max(8192).nullable().optional(),
    sourcePath: z.string().max(1024).nullable().optional(),
    lineStart: z.number().int().positive().nullable().optional(),
    lineEnd: z.number().int().positive().nullable().optional(),
    language: z.string().max(64).nullable().optional(),
    url: z.string().max(2048).nullable().optional(),
    selector: z.string().max(512).nullable().optional(),
    lineCount: z.number().int().nonnegative().nullable().optional(),
  });
  const MultipartPetAttachmentMeta = JsonPetAttachmentUpload.omit({ dataBase64: true, thumbBase64: true }).partial();
  const PET_ATTACHMENT_UPLOAD_BODY_BYTES = 70 * 1024 * 1024;

  app.post("/api/pets/:petId/attachments", limitBody(PET_ATTACHMENT_UPLOAD_BODY_BYTES), async (c) => {
    const petId = c.req.param("petId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    if (helpers.petPrincipalOf(c)) {
      return fail(c, 403, "forbidden", "Pet tokens cannot upload user chat attachments");
    }
    try {
      const pet = petService.registry.requirePet(petId);
      if (pet.status === "archived") {
        return fail(c, 400, "archived", "Pet is archived");
      }
      if (!petService.attachments) {
        return fail(c, 503, "unavailable", "Attachment storage is unavailable");
      }
      const scopeWsId = petFsWorkspaceId(petId);
      const ct = c.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
      if (ct === "multipart/form-data") {
        const form = await c.req.formData().catch(() => null);
        if (!form) return fail(c, 400, "bad_request", "Unable to parse upload form");
        const file = form.get("file");
        if (!(file instanceof Blob)) return fail(c, 400, "bad_request", "Missing upload file field");
        const thumbField = form.get("thumb");
        const metaRaw = form.get("meta");
        let metaParsed: z.infer<typeof MultipartPetAttachmentMeta> = {};
        if (typeof metaRaw === "string" && metaRaw.trim()) {
          let metaJson: unknown;
          try {
            metaJson = JSON.parse(metaRaw);
          } catch {
            return fail(c, 400, "bad_request", "Invalid attachment metadata JSON");
          }
          const res = MultipartPetAttachmentMeta.safeParse(metaJson);
          if (!res.success) return fail(c, 400, "bad_request", "Invalid attachment metadata format");
          metaParsed = res.data;
        }
        const bytes = Buffer.from(await file.arrayBuffer());
        const thumbBytes = thumbField instanceof Blob ? Buffer.from(await thumbField.arrayBuffer()) : null;
        const fileName = "name" in file && typeof file.name === "string" && file.name ? file.name : "attachment";
        const ref = await petService.attachments.createAsync(scopeWsId, {
          kind: metaParsed.kind ?? (file.type?.startsWith("image/") ? "image" : "file"),
          name: metaParsed.name ?? fileName,
          mime: metaParsed.mime ?? (file.type || "application/octet-stream"),
          bytes,
          thumbBytes,
          sha256: metaParsed.sha256 ?? null,
          width: metaParsed.width ?? null,
          height: metaParsed.height ?? null,
          lqip: metaParsed.lqip ?? null,
          sourcePath: metaParsed.sourcePath ?? null,
          lineStart: metaParsed.lineStart ?? null,
          lineEnd: metaParsed.lineEnd ?? null,
          language: metaParsed.language ?? null,
          url: metaParsed.url ?? null,
          selector: metaParsed.selector ?? null,
          lineCount: metaParsed.lineCount ?? null,
        });
        c.header("cache-control", "no-store");
        return c.json(ref, 201);
      }

      const parsed = JsonPetAttachmentUpload.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return fail(c, 400, "bad_request", "Invalid attachment upload parameters");
      }
      const data = parsed.data;
      const bytes = Buffer.from(data.dataBase64, "base64");
      const thumbBytes = data.thumbBase64 ? Buffer.from(data.thumbBase64, "base64") : null;
      const ref = await petService.attachments.createAsync(scopeWsId, {
        kind: data.kind,
        name: data.name,
        mime: data.mime,
        bytes,
        thumbBytes,
        sha256: data.sha256 ?? null,
        width: data.width ?? null,
        height: data.height ?? null,
        lqip: data.lqip ?? null,
        sourcePath: data.sourcePath ?? null,
        lineStart: data.lineStart ?? null,
        lineEnd: data.lineEnd ?? null,
        language: data.language ?? null,
        url: data.url ?? null,
        selector: data.selector ?? null,
        lineCount: data.lineCount ?? null,
      });
      c.header("cache-control", "no-store");
      return c.json(ref, 201);
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  // ── Custom Pet Avatar Assets (upload / .rmpet import / immutable cached fetch / export) ──

  const AvatarUploadMetaSchema = z.object({
    kind: PetCustomAvatarKind.default("still"),
    label: z.string().trim().max(64).optional(),
    frameMode: PetAvatarFrameMode.optional(),
    crop: PetAvatarCrop.partial().optional(),
    motionStyle: PetAvatarMotionStyle.optional(),
    dominantGlow: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .nullable()
      .optional(),
    showEffects: z.boolean().optional(),
    allowAccessories: z.boolean().optional(),
    spriteSheet: PetSpriteSheetSpec.optional(),
    pivots: PetLayeredSvgPivots.optional(),
    patLines: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
  });

  const AvatarJsonUploadSchema = AvatarUploadMetaSchema.extend({
    packBase64: z.string().min(1).optional(),
    files: z
      .record(
        z.string().min(1).max(32),
        z.object({
          dataBase64: z.string().min(1),
          mime: z.string().max(120).optional(),
          name: z.string().max(160).optional(),
        }),
      )
      .optional(),
  });

  const PET_AVATAR_UPLOAD_BODY_BYTES = Math.round(MAX_AVATAR_PACK_BYTES * 1.5);

  app.post("/api/pets/:petId/avatar", limitBody(PET_AVATAR_UPLOAD_BODY_BYTES), async (c) => {
    const petId = c.req.param("petId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    const grant = helpers.grantOf(c);
    if (grant && !grant.capabilities.includes("operate")) {
      return fail(c, 403, "forbidden", "Device grant does not include operate permission");
    }
    const petPrincipal = helpers.petPrincipalOf(c);
    if (petPrincipal && (petPrincipal.role !== "main" || isPetPrincipalReadOnly(petPrincipal))) {
      return fail(c, 403, "pet_scope_forbidden", "Uploading a Pet avatar requires a writable Pet Main turn");
    }
    try {
      const pet = petService.registry.requirePet(petId);
      if (pet.status === "archived") {
        return fail(c, 400, "archived", "Pet is archived");
      }
      const ct = c.req.header("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";

      if (ct === "application/zip" || ct === "application/octet-stream" || ct === "application/x-ramulus-pet") {
        const bytes = Buffer.from(await c.req.arrayBuffer());
        const imported = petService.avatars.ingestZip(bytes);
        c.header("cache-control", "no-store");
        return c.json(imported, 201);
      }

      if (ct === "multipart/form-data") {
        const form = await c.req.formData().catch(() => null);
        if (!form) return fail(c, 400, "bad_request", "Unable to parse avatar upload form");
        const packField = form.get("pack");
        if (packField instanceof Blob) {
          const bytes = Buffer.from(await packField.arrayBuffer());
          const imported = petService.avatars.ingestZip(bytes);
          c.header("cache-control", "no-store");
          return c.json(imported, 201);
        }

        const metaRaw = form.get("meta");
        let metaParsed: z.infer<typeof AvatarUploadMetaSchema> = { kind: "still" };
        if (typeof metaRaw === "string" && metaRaw.trim()) {
          let metaJson: unknown;
          try {
            metaJson = JSON.parse(metaRaw);
          } catch {
            return fail(c, 400, "bad_request", "Invalid avatar metadata JSON");
          }
          const res = AvatarUploadMetaSchema.safeParse(metaJson);
          if (!res.success) {
            return fail(c, 400, "bad_request", "Invalid avatar metadata fields");
          }
          metaParsed = res.data;
        }

        const files: Record<string, { bytes: Buffer; mime?: string; name?: string }> = {};
        for (const [key, value] of form.entries()) {
          if (!(value instanceof Blob)) continue;
          const slot = key.startsWith("slot:") ? key.slice(5) : key === "file" ? "idle" : key;
          const bytes = Buffer.from(await value.arrayBuffer());
          const name = "name" in value && typeof value.name === "string" ? value.name : undefined;
          files[slot] = {
            bytes,
            ...(value.type ? { mime: value.type } : {}),
            ...(name ? { name } : {}),
          };
        }
        const { customAvatar } = petService.avatars.ingestUpload({
          kind: metaParsed.kind,
          label: metaParsed.label,
          frameMode: metaParsed.frameMode,
          crop: metaParsed.crop,
          motionStyle: metaParsed.motionStyle,
          dominantGlow: metaParsed.dominantGlow,
          showEffects: metaParsed.showEffects,
          allowAccessories: metaParsed.allowAccessories,
          spriteSheet: metaParsed.spriteSheet,
          pivots: metaParsed.pivots,
          patLines: metaParsed.patLines,
          files,
        });
        c.header("cache-control", "no-store");
        return c.json({ kind: "custom", customAvatar }, 201);
      }

      const parsed = AvatarJsonUploadSchema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) {
        return fail(c, 400, "bad_request", "Invalid avatar upload payload");
      }
      const data = parsed.data;
      if (data.packBase64) {
        const imported = petService.avatars.ingestZip(Buffer.from(data.packBase64, "base64"));
        c.header("cache-control", "no-store");
        return c.json(imported, 201);
      }
      if (!data.files || Object.keys(data.files).length === 0) {
        return fail(c, 400, "bad_request", "Missing avatar files or packBase64");
      }
      const files: Record<string, { bytes: Buffer; mime?: string; name?: string }> = {};
      for (const [slot, f] of Object.entries(data.files)) {
        files[slot] = {
          bytes: Buffer.from(f.dataBase64, "base64"),
          ...(f.mime ? { mime: f.mime } : {}),
          ...(f.name ? { name: f.name } : {}),
        };
      }
      const { customAvatar } = petService.avatars.ingestUpload({
        kind: data.kind,
        label: data.label,
        frameMode: data.frameMode,
        crop: data.crop,
        motionStyle: data.motionStyle,
        dominantGlow: data.dominantGlow,
        showEffects: data.showEffects,
        allowAccessories: data.allowAccessories,
        spriteSheet: data.spriteSheet,
        pivots: data.pivots,
        patLines: data.patLines,
        files,
      });
      c.header("cache-control", "no-store");
      return c.json({ kind: "custom", customAvatar }, 201);
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get("/api/pets/:petId/avatars/:assetId/:slot", async (c) => {
    const petId = c.req.param("petId");
    const assetId = c.req.param("assetId");
    const slot = c.req.param("slot");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      petService.registry.requirePet(petId);
      const { filePath, mime, etag, sha256 } = petService.avatars.readSlot(assetId, slot);
      if (etagMatches(c.req.header("if-none-match"), etag)) {
        return c.body(null, 304, {
          etag,
          "cache-control": "private, max-age=31536000, immutable",
        });
      }
      const bytes = await readFile(filePath);
      const headers: Record<string, string> = {
        "content-type": mime,
        "content-length": String(bytes.byteLength),
        etag,
        "x-ramulus-sha256": sha256,
        "x-content-type-options": "nosniff",
        "cache-control": "private, max-age=31536000, immutable",
      };
      if (mime === "image/svg+xml") {
        headers["content-security-policy"] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
      }
      return new Response(new Uint8Array(bytes), { status: 200, headers });
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get("/api/pets/:petId/avatar/export", (c) => {
    const petId = c.req.param("petId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      const pet = petService.registry.requirePet(petId);
      const { bytes, filename } = petService.avatars.exportPack(pet);
      return new Response(new Uint8Array(bytes), {
        status: 200,
        headers: {
          "content-type": "application/zip",
          "content-length": String(bytes.byteLength),
          "content-disposition": `attachment; filename="${filename.replace(/[^a-zA-Z0-9._-]/g, "_")}"`,
          "x-content-type-options": "nosniff",
          "cache-control": "private, no-store",
        },
      });
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get("/api/pets/:petId/artifacts", (c) => {
    const petId = c.req.param("petId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      petService.registry.requirePet(petId);
      const turnId = c.req.query("turnId") || undefined;
      const messageId = c.req.query("messageId") || undefined;
      return jsonWithEtag(
        c,
        petService.repo.petArtifacts(petId, {
          ...(turnId ? { turnId } : {}),
          ...(messageId ? { messageId } : {}),
        }),
      );
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get("/api/pets/:petId/permissions", (c) => {
    const petId = c.req.param("petId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      petService.registry.requirePet(petId);
      c.header("cache-control", "no-store");
      return c.json(petService.dispatcher.listPendingPermissions(petId));
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.on(["GET", "HEAD"], "/api/pets/:petId/artifacts/:artifactId", async (c) => {
    const petId = c.req.param("petId");
    const artifactId = c.req.param("artifactId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      const variant = c.req.query("variant") === "thumb" ? "thumb" : "full";
      const { artifact, filePath, etag } = petService.publication.readArtifact(petId, artifactId, variant);
      if (etagMatches(c.req.header("if-none-match"), etag)) {
        return c.body(null, 304, {
          etag,
          "accept-ranges": "bytes",
          "cache-control": "private, max-age=31536000, immutable",
        });
      }
      const normalizedMime = artifact.mime.split(";", 1)[0]?.trim().toLowerCase() ?? "application/octet-stream";
      const safeInlineImage = SAFE_INLINE_IMAGE_MIMES.has(normalizedMime);
      const isStreamableMedia =
        normalizedMime.startsWith("video/") ||
        normalizedMime.startsWith("audio/") ||
        normalizedMime === "application/pdf";
      const contentType =
        safeInlineImage || normalizedMime === "image/svg+xml" || isStreamableMedia
          ? normalizedMime
          : "application/octet-stream";

      const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
      const fh = await open(filePath, flags).catch(() => null);
      if (!fh) {
        return fail(c, 404, "not_found", "Pet artifact content unavailable");
      }
      let handoff = false;
      try {
        c.req.raw.signal.throwIfAborted();
        const info = await fh.stat();
        if (!info.isFile()) {
          return fail(c, 404, "not_found", "Pet artifact content unavailable");
        }
        const totalSize = info.size;
        const headers: Record<string, string> = {
          "content-type": contentType,
          "accept-ranges": "bytes",
          etag,
          "cache-control": "private, max-age=31536000, immutable",
          "x-content-type-options": "nosniff",
        };
        const wantsDownload = c.req.query("download") === "1";
        if (!safeInlineImage) {
          headers["content-security-policy"] = "sandbox; default-src 'none'";
        }
        if (wantsDownload || (!safeInlineImage && !isStreamableMedia)) {
          const cleanName = artifact.name
            .replace(/[\r\n\0]+/g, "")
            .split(/[\\/]/)
            .pop()
            ?.trim();
          if (cleanName) {
            const ascii =
              cleanName
                .replace(/[^\x20-\x7e]/g, "_")
                .replace(/["\\]/g, "_")
                .slice(0, 180) || "artifact";
            headers["content-disposition"] =
              `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(cleanName.slice(0, 180))}`;
          } else {
            headers["content-disposition"] = "attachment";
          }
        }

        const rangeHeader = c.req.header("range") ?? null;
        if (rangeHeader) {
          const parsed = parseByteRange(rangeHeader, totalSize);
          if (!parsed.ok) {
            headers["content-range"] = `bytes */${totalSize}`;
            return c.body(null, 416, headers);
          }
          const chunkLen = parsed.end - parsed.start + 1;
          headers["content-length"] = String(chunkLen);
          headers["content-range"] = `bytes ${parsed.start}-${parsed.end}/${totalSize}`;
          if (c.req.method === "HEAD") {
            return c.body(null, 206, headers);
          }
          c.req.raw.signal.throwIfAborted();
          const stream = fh.createReadStream({
            start: parsed.start,
            end: parsed.end,
            signal: c.req.raw.signal,
            autoClose: true,
          });
          const body = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
          handoff = true;
          return c.body(body, 206, headers);
        }

        headers["content-length"] = String(totalSize);
        if (c.req.method === "HEAD" || totalSize === 0) {
          return c.body(null, 200, headers);
        }
        c.req.raw.signal.throwIfAborted();
        const stream = fh.createReadStream({
          start: 0,
          end: totalSize - 1,
          signal: c.req.raw.signal,
          autoClose: true,
        });
        const body = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
        handoff = true;
        return c.body(body, 200, headers);
      } finally {
        if (!handoff) await fh.close().catch(() => {});
      }
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get("/api/pets/:petId/turns", (c) => {
    const petId = c.req.param("petId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      petService.registry.requirePet(petId);
      const limitRaw = c.req.query("limit");
      const limit = limitRaw ? Number.parseInt(limitRaw, 10) : 100;
      return jsonWithEtag(c, petService.repo.petTurns(petId, Number.isFinite(limit) ? limit : 100));
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get("/api/pets/:petId/turns/:turnId/trace", (c) => {
    const petId = c.req.param("petId");
    const turnId = c.req.param("turnId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      const offsetRaw = c.req.query("offset");
      const limitRaw = c.req.query("limit");
      const filter = c.req.query("filter") || undefined;
      const offset = offsetRaw !== undefined ? Number.parseInt(offsetRaw, 10) : undefined;
      const limit = limitRaw !== undefined ? Number.parseInt(limitRaw, 10) : undefined;
      c.header("cache-control", "no-store");
      return c.json(
        petService.dispatcher.readTurnTrace(petId, turnId, {
          ...(offset !== undefined && Number.isFinite(offset) ? { offset } : {}),
          ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
          ...(filter ? { filter } : {}),
        }),
      );
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get("/api/pets/:petId/turn/context", (c) => {
    const petId = c.req.param("petId");
    const petPrincipal = helpers.petPrincipalOf(c);
    if (!petPrincipal) {
      return fail(c, 403, "forbidden", "Turn context endpoint requires an authenticated Pet turn token");
    }
    try {
      c.header("cache-control", "no-store");
      return c.json(petService.dispatcher.getTurnContext(petId, petPrincipal));
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get("/api/pets/:petId/publish-receipt/:opId", (c) => {
    const petId = c.req.param("petId");
    const opId = c.req.param("opId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      const record = petService.publication.getPublishReceipt(petId, opId);
      if (!record) return fail(c, 404, "not_found", `Publish receipt not found: ${opId}`);
      c.header("cache-control", "no-store");
      return c.json(record);
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get("/api/pets/:petId/workers", (c) => {
    const petId = c.req.param("petId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      petService.registry.requirePet(petId);
      const matterId = c.req.query("matterId") || undefined;
      return jsonWithEtag(c, petService.repo.petWorkers(petId, matterId ? { matterId } : undefined));
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get("/api/pets/:petId/matters", (c) => {
    const petId = c.req.param("petId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      return jsonWithEtag(c, petService.publication.listMatters(petId));
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get("/api/pets/:petId/files", (c) => {
    const petId = c.req.param("petId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      const pet = petService.registry.checkAvailability(petId, { throwIfUnavailable: true });
      const relPath = c.req.query("path") ?? "";
      return c.json(petService.sync.inspectFiles(pet.workspacePath, relPath));
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get("/api/pets/:petId/capabilities", (c) => {
    const petId = c.req.param("petId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      const pet = petService.registry.checkAvailability(petId, { throwIfUnavailable: false });
      const defaults = petService.getDefaults();
      return c.json(petService.sync.getCapabilityStatus(pet, defaults));
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get("/api/pets/:petId/notification-rules", (c) => {
    const petId = c.req.param("petId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      return jsonWithEtag(c, petService.registry.listNotificationRules(petId));
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  // ── Stage 2-3 :petId routes ──

  app.get("/api/pets/:petId/memory", (c) => {
    const petId = c.req.param("petId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      if (petService.stage23?.listMemory) {
        const q = c.req.query("q");
        const tier = c.req.query("tier");
        return jsonWithEtag(
          c,
          petService.stage23.listMemory(petId, {
            ...(q !== undefined ? { q } : {}),
            ...(tier !== undefined ? { tier } : {}),
          }),
        );
      }
      return fail(c, 501, "not_implemented", "Three-tier Pet memory API is enabled in Stage 2 (M2A)");
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get("/api/pets/:petId/compactions", (c) => {
    const petId = c.req.param("petId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      if (petService.stage23?.listCompactions) {
        return c.json(petService.stage23.listCompactions(petId));
      }
      return fail(c, 501, "not_implemented", "Pet memory compaction is enabled in Stage 2 (M2A)");
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get("/api/pets/:petId/delegations", (c) => {
    const petId = c.req.param("petId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      if (petService.stage23?.listDelegations) {
        return jsonWithEtag(c, petService.stage23.listDelegations(petId));
      }
      return fail(c, 501, "not_implemented", "Inter-Pet delegation API is enabled in Stage 3 (M2A)");
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get("/api/pets/:petId/delegations/:delegationId/attachments/:name", (c) => {
    const petId = c.req.param("petId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      if (petService.stage23?.getDelegationAttachment) {
        const att = petService.stage23.getDelegationAttachment(petId, c.req.param("delegationId"), c.req.param("name"));
        return new Response(new Uint8Array(att.bytes), {
          status: 200,
          headers: {
            "content-type": att.mime,
            "content-length": String(att.bytes.byteLength),
            "x-ramulus-sha256": att.sha256,
            "x-content-type-options": "nosniff",
            "cache-control": "private, no-store",
          },
        });
      }
      return fail(c, 501, "not_implemented", "Pet delegation attachments are enabled in Stage 3 (M2A)");
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get("/api/pets/:petId/triggers", (c) => {
    const petId = c.req.param("petId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      if (petService.stage23?.listTriggers) {
        return jsonWithEtag(c, petService.stage23.listTriggers(petId));
      }
      return fail(c, 501, "not_implemented", "Pet triggers are enabled in Stage 3 (M2A)");
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get("/api/pets/:petId/trigger-runs", (c) => {
    const petId = c.req.param("petId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      if (petService.stage23?.listTriggerRuns) {
        const triggerId = c.req.query("triggerId");
        const limitRaw = c.req.query("limit");
        const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
        return jsonWithEtag(
          c,
          petService.stage23.listTriggerRuns(petId, {
            ...(triggerId ? { triggerId } : {}),
            ...(limit !== undefined && Number.isFinite(limit) && limit > 0 ? { limit } : {}),
          }),
        );
      }
      return fail(c, 501, "not_implemented", "Pet trigger runs are enabled in Stage 3 (M2A)");
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.post("/api/pets/:petId/triggers/:triggerId/preview", async (c) => {
    const petId = c.req.param("petId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      if (petService.stage23?.previewTrigger) {
        const body = await c.req.json().catch(() => ({}));
        return c.json(petService.stage23.previewTrigger(petId, c.req.param("triggerId"), body));
      }
      return fail(c, 501, "not_implemented", "Pet trigger preview is enabled in Stage 3 (M2A)");
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });

  app.get("/api/pets/:petId/notification-deliveries", (c) => {
    const petId = c.req.param("petId");
    const denied = requirePetReadAccess(c, helpers, petId);
    if (denied) return denied;
    try {
      if (petService.stage23?.listNotificationDeliveries) {
        const limitRaw = c.req.query("limit");
        const limit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined;
        return c.json(
          petService.stage23.listNotificationDeliveries(petId, {
            ...(limit !== undefined && Number.isFinite(limit) && limit > 0 ? { limit } : {}),
          }),
        );
      }
      return fail(c, 501, "not_implemented", "Pet notification delivery receipts are enabled in Stage 3 (M2A)");
    } catch (err) {
      return handlePetError(c, err, fail);
    }
  });
}
