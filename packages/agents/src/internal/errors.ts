import {
  type AgentErrorCode,
  AgentFailure,
  type AgentFailureOptions,
  classifyAgentFailure,
  extractRetryAfterSec,
  isRetryableAgentErrorCode,
  stripAnsiEscapes,
  unwrapErrorPayload,
} from "@ramulus/core";
import { redact } from "./json.ts";

/** Typed adapter failure. Thrown from start/resume/send/answer and mapped to `error` events. */
export class AgentError extends AgentFailure {
  constructor(code: AgentErrorCode, message: string, retryable = false, options?: AgentFailureOptions) {
    const cleanMessage = redact(stripAnsiEscapes(message)).trim() || "Agent error";
    const cleanDetail = options?.detail ? redact(stripAnsiEscapes(options.detail)).trim() || null : null;
    super(code, cleanMessage, retryable, {
      ...(cleanDetail ? { detail: cleanDetail } : {}),
      ...(options?.nativeCode ? { nativeCode: options.nativeCode } : {}),
      ...(options?.retryAfterSec !== undefined ? { retryAfterSec: options.retryAfterSec } : {}),
    });
    this.name = "AgentError";
  }
}

export function transportLost(name: string, detail?: string): AgentError {
  const cleaned = detail ? redact(stripAnsiEscapes(detail)).trim() : "";
  const suffix = cleaned ? `: ${cleaned}` : "";
  return new AgentError("transport_lost", `${name} process exited${suffix}`, true);
}

/** Classify a native failure message with optional structured hints. */
export function classifyFailure(
  message: string,
  fallback: AgentErrorCode = "internal",
  hints?: { statusCode?: number | null | undefined; nativeCode?: string | null | undefined },
): AgentErrorCode {
  return classifyAgentFailure(message, fallback, hints);
}

export interface BuildAgentErrorOptions {
  fallback?: AgentErrorCode | undefined;
  /** Optional explicit code override (skips heuristic classification when set). */
  code?: AgentErrorCode | null | undefined;
  /** Optional prefix prepended to the clean message (e.g. `"Codex failed to start thread"`). */
  prefix?: string | undefined;
  /** Structured HTTP status code if known. */
  statusCode?: number | null | undefined;
  /** Structured runtime/provider error code or subtype if known. */
  nativeCode?: string | null | undefined;
  /** Optional supplementary technical detail appended/preserved alongside extracted detail. */
  detail?: string | null | undefined;
  /** Optional structured retry-after hint in seconds. */
  retryAfterSec?: number | null | undefined;
  /** Optional explicit retryable override. */
  retryable?: boolean | undefined;
  /** Fallback message if payload yields an empty string. */
  defaultMessage?: string | undefined;
}

/**
 * Builds a clean, redacted, structured `AgentError` from any native error string, Error, or JSON payload.
 */
export function buildAgentError(raw: unknown, opts: BuildAgentErrorOptions = {}): AgentError {
  const unwrapped = unwrapErrorPayload(raw);
  const baseMessage = unwrapped.message || opts.defaultMessage || "Agent turn failed";
  const statusCode = opts.statusCode ?? unwrapped.statusCode;
  const nativeCode = opts.nativeCode ?? unwrapped.nativeCode;
  const retryAfterSec =
    opts.retryAfterSec ??
    unwrapped.retryAfterSec ??
    extractRetryAfterSec(opts.detail ? `${baseMessage}\n${opts.detail}` : baseMessage, raw);

  const code =
    opts.code ??
    classifyAgentFailure(opts.detail ? `${baseMessage}\n${opts.detail}` : baseMessage, opts.fallback ?? "internal", {
      statusCode,
      nativeCode,
    });

  const retryable = opts.retryable ?? isRetryableAgentErrorCode(code);
  const finalMessage = opts.prefix ? `${opts.prefix}: ${baseMessage}` : baseMessage;

  const detailParts: string[] = [];
  if (opts.detail?.trim() && opts.detail.trim() !== baseMessage && !baseMessage.includes(opts.detail.trim())) {
    detailParts.push(opts.detail.trim());
  }
  if (
    unwrapped.detail &&
    unwrapped.detail !== baseMessage &&
    !detailParts.includes(unwrapped.detail) &&
    !finalMessage.includes(unwrapped.detail)
  ) {
    detailParts.push(unwrapped.detail);
  }
  const combinedDetail = detailParts.length > 0 ? detailParts.join("\n") : null;
  const effectiveNativeCode = nativeCode ?? (statusCode ? `HTTP ${statusCode}` : null);

  return new AgentError(code, finalMessage, retryable, {
    ...(combinedDetail ? { detail: combinedDetail } : {}),
    ...(effectiveNativeCode ? { nativeCode: effectiveNativeCode } : {}),
    ...(retryAfterSec !== null ? { retryAfterSec } : {}),
  });
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
