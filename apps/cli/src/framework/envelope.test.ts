import { HostProtocolDecodeError } from "@ramulus/client/errors";
import { describe, expect, it } from "vitest";
import { EXIT_CONFLICT, EXIT_ERROR, formatErrorEnvelope } from "./envelope.ts";

describe("CLI error envelope protocol decode classification", () => {
  it("classifies HostProtocolDecodeError with structured code and actionable hint", () => {
    const err = new HostProtocolDecodeError("snapshot", [
      {
        scope: "snapshot",
        slice: "host",
        recordId: null,
        path: "id",
        code: "invalid_type",
        message: "id: expected string",
        action: "fatal_core",
        observedAt: 1000,
      },
    ]);
    const formatted = formatErrorEnvelope("status", err);
    expect(formatted.exitCode).toBe(EXIT_ERROR);
    expect(formatted.envelope.ok).toBe(false);
    expect(formatted.envelope.error.code).toBe("protocol_decode_error");
    expect(formatted.envelope.error.message).toContain("Host protocol decode failed");
    expect(formatted.envelope.error.hint).toContain("ramulus host doctor");
  });

  it("classifies TimeoutError as retryable timeout (exit code 5) instead of opaque internal_error", () => {
    const err = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    const formatted = formatErrorEnvelope("browser open", err);
    expect(formatted.exitCode).toBe(EXIT_CONFLICT);
    expect(formatted.envelope.ok).toBe(false);
    expect(formatted.envelope.error.code).toBe("timeout");
    expect(formatted.envelope.error.retryable).toBe(true);
    expect(formatted.envelope.error.hint).toContain("ramulus host doctor");
  });
});
