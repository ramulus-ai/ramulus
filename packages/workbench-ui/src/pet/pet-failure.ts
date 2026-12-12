// Calm, localized failure presentation and recovery routing for Pet turns & system alerts.
import type { PetFailureCode, PetPublicDelivery, PetTurn } from "@ramulus/core";
import { classifyPetFailure } from "@ramulus/pet";

export interface PetFailureView {
  code: PetFailureCode;
  tone: "error" | "attention" | "muted";
  titleKey: string;
  bodyKey: string;
  canRetry: boolean;
  canCheck: boolean;
  canOpenProviders: boolean;
  canOpenSettings: boolean;
  retryAt: number | null;
  rawDetail: string | null;
}

const MISSING_REPLY_PREFIX_RE = /^Turn ended without a public reply(?:\s*\(([\s\S]*)\))?\.?$/i;

export function extractRawErrorFromNotice(text: string): { isMissingReply: boolean; rawError: string | null } {
  const trimmed = text.trim();
  const match = MISSING_REPLY_PREFIX_RE.exec(trimmed);
  if (!match) return { isMissingReply: false, rawError: trimmed || null };
  return { isMissingReply: true, rawError: match[1]?.trim() || null };
}

export function buildPetFailureView(input: {
  turn?: PetTurn | null;
  errorText?: string | null;
  status?: PetTurn["status"] | null;
  publicDelivery?: PetPublicDelivery | null;
}): PetFailureView {
  const status = input.turn?.status ?? input.status ?? "failed";
  const publicDelivery = input.turn?.publicDelivery ?? input.publicDelivery ?? null;
  const rawError = (input.turn?.error ?? input.errorText ?? "").trim() || null;

  if (status === "unknown") {
    return {
      code: input.turn?.failureCode ?? "provider_network",
      tone: "attention",
      titleKey: "pet.failure.unknownTitle",
      bodyKey: "pet.failure.unknownBody",
      canRetry: true,
      canCheck: true,
      canOpenProviders: false,
      canOpenSettings: false,
      retryAt: input.turn?.retryAt ?? null,
      rawDetail: rawError,
    };
  }

  const classified = input.turn?.failureCode
    ? { code: input.turn.failureCode, retryAfterMs: null }
    : classifyPetFailure(rawError, { status, publicDelivery });

  const code = classified.code;
  const retryAt = input.turn?.retryAt ?? null;

  switch (code) {
    case "provider_quota":
      return {
        code,
        tone: "attention",
        titleKey: "pet.failure.quotaTitle",
        bodyKey: "pet.failure.quotaBody",
        canRetry: true,
        canCheck: false,
        canOpenProviders: true,
        canOpenSettings: true,
        retryAt,
        rawDetail: rawError,
      };
    case "provider_auth":
      return {
        code,
        tone: "attention",
        titleKey: "pet.failure.authTitle",
        bodyKey: "pet.failure.authBody",
        canRetry: true,
        canCheck: false,
        canOpenProviders: true,
        canOpenSettings: true,
        retryAt,
        rawDetail: rawError,
      };
    case "provider_rate_limit":
      return {
        code,
        tone: "attention",
        titleKey: "pet.failure.rateLimitTitle",
        bodyKey: "pet.failure.rateLimitBody",
        canRetry: true,
        canCheck: false,
        canOpenProviders: false,
        canOpenSettings: false,
        retryAt,
        rawDetail: rawError,
      };
    case "provider_network":
    case "provider_unavailable":
      return {
        code,
        tone: "attention",
        titleKey: "pet.failure.networkTitle",
        bodyKey: "pet.failure.networkBody",
        canRetry: true,
        canCheck: false,
        canOpenProviders: false,
        canOpenSettings: false,
        retryAt,
        rawDetail: rawError,
      };
    case "executor_not_ready":
      return {
        code,
        tone: "error",
        titleKey: "pet.failure.executorTitle",
        bodyKey: "pet.failure.executorBody",
        canRetry: true,
        canCheck: false,
        canOpenProviders: true,
        canOpenSettings: true,
        retryAt,
        rawDetail: rawError,
      };
    case "workspace_unavailable":
      return {
        code,
        tone: "error",
        titleKey: "pet.failure.workspaceTitle",
        bodyKey: "pet.failure.workspaceBody",
        canRetry: false,
        canCheck: false,
        canOpenProviders: false,
        canOpenSettings: true,
        retryAt,
        rawDetail: rawError,
      };
    case "permission_denied":
      return {
        code,
        tone: "muted",
        titleKey: "pet.failure.permissionTitle",
        bodyKey: "pet.failure.permissionBody",
        canRetry: true,
        canCheck: false,
        canOpenProviders: false,
        canOpenSettings: false,
        retryAt,
        rawDetail: rawError,
      };
    case "cancelled":
      return {
        code,
        tone: "muted",
        titleKey: "pet.failure.cancelledTitle",
        bodyKey: "pet.failure.cancelledBody",
        canRetry: true,
        canCheck: false,
        canOpenProviders: false,
        canOpenSettings: false,
        retryAt,
        rawDetail: rawError,
      };
    case "silent_no_reply":
      return {
        code,
        tone: "muted",
        titleKey: "pet.failure.silentTitle",
        bodyKey: "pet.failure.silentBody",
        canRetry: true,
        canCheck: false,
        canOpenProviders: false,
        canOpenSettings: false,
        retryAt,
        rawDetail: rawError,
      };
    default:
      return {
        code: "unknown",
        tone: "error",
        titleKey: "pet.failure.genericTitle",
        bodyKey: "pet.failure.genericBody",
        canRetry: true,
        canCheck: false,
        canOpenProviders: false,
        canOpenSettings: false,
        retryAt,
        rawDetail: rawError,
      };
  }
}
