import {
  BindingReviewConflict,
  type CredentialUsageRef,
  formatZodErrorConcise,
  type ProtocolDecodeIssue,
  type ProtocolDecodeScope,
} from "@ramulus/core";
import { ZodError } from "zod";

export interface HostErrorNextAction {
  command?: string | undefined;
  summary?: string | undefined;
  retryable?: boolean | undefined;
  [key: string]: unknown;
}

/** The Host accepted a video read and closed it without sending any bytes. */
export class DeviceVideoEmptyStream extends Error {
  constructor() {
    super("Missing device keyframe");
    this.name = "DeviceVideoEmptyStream";
  }
}

/** A connected device video stream missed its first complete keyframe deadline. */
export class DeviceVideoKeyframeTimeout extends Error {
  constructor() {
    super("Device video keyframe timed out");
    this.name = "DeviceVideoKeyframeTimeout";
  }
}

export class HostRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly usedBy: CredentialUsageRef[] | undefined;
  readonly detail: Record<string, unknown> | undefined;
  readonly nextAction: HostErrorNextAction | string | undefined;
  constructor(
    status: number,
    code: string,
    message: string,
    usedBy?: CredentialUsageRef[],
    detail?: Record<string, unknown>,
    nextAction?: HostErrorNextAction | string,
  ) {
    super(message);
    this.name = "HostRequestError";
    this.status = status;
    this.code = code;
    this.usedBy = usedBy;
    this.detail = detail;
    this.nextAction = nextAction;
  }
}

export function readBindingConflict(error: unknown) {
  if (!(error instanceof HostRequestError) || error.status !== 409 || error.code !== "command_conflict") return;
  const parsed = BindingReviewConflict.safeParse(error.detail);
  return parsed.success ? parsed.data : undefined;
}

/** No matching receipt was obtained. The Host may already have applied the command. */
export class CommandOutcomeUnknownError extends Error {
  readonly commandId: string;
  constructor(commandId: string, cause: unknown) {
    super(`Unable to confirm outcome for command ${commandId}`, { cause });
    this.name = "CommandOutcomeUnknownError";
    this.commandId = commandId;
  }
}

export function summarizeDecodeIssues(scope: ProtocolDecodeScope, issues: readonly ProtocolDecodeIssue[]): string {
  const first = issues[0];
  if (!first) return `Host protocol decode failed (${scope})`;
  const where = first.path && first.path !== "(root)" ? `${first.slice}.${first.path}` : first.slice;
  const suffix = issues.length > 1 ? ` (+${issues.length - 1} more)` : "";
  return `Host protocol decode failed (${scope} · ${where}): ${first.message}${suffix}`;
}

/**
 * Raised when a Host response or core protocol envelope cannot be decoded into the expected contract.
 * Distinct from transport/network errors and user input validation errors.
 */
export class HostProtocolDecodeError extends Error {
  readonly scope: ProtocolDecodeScope;
  readonly issues: readonly ProtocolDecodeIssue[];
  constructor(scope: ProtocolDecodeScope, issues: readonly ProtocolDecodeIssue[], cause?: unknown) {
    super(summarizeDecodeIssues(scope, issues), cause !== undefined ? { cause } : undefined);
    this.name = "HostProtocolDecodeError";
    this.scope = scope;
    this.issues = issues;
  }
}

/** A durable SSE event could not be decoded safely (e.g. corrupt JSON or missing seq). Reading a fresh snapshot can move past it. */
export class HostEventDecodeError extends Error {
  readonly issues: readonly ProtocolDecodeIssue[];
  constructor(cause: unknown, issues: readonly ProtocolDecodeIssue[] = []) {
    const detail =
      issues.length > 0
        ? summarizeDecodeIssues("event", issues)
        : cause instanceof HostProtocolDecodeError
          ? cause.message
          : cause instanceof ZodError
            ? `Host protocol decode failed (event): ${formatZodErrorConcise(cause)}`
            : "Unable to decode Host event";
    super(detail, { cause });
    this.name = "HostEventDecodeError";
    this.issues = issues.length > 0 ? issues : cause instanceof HostProtocolDecodeError ? cause.issues : [];
  }
}

/** Formats protocol/schema decode errors cleanly without leaking raw multiline Zod JSON. */
export function formatClientErrorMessage(err: unknown): string {
  if (err instanceof HostProtocolDecodeError || err instanceof HostEventDecodeError) {
    return err.message;
  }
  if (err instanceof ZodError) {
    return `Host protocol decode failed (response): ${formatZodErrorConcise(err)}`;
  }
  return err instanceof Error ? err.message : String(err);
}
