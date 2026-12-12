import { describe, expect, it } from "vitest";
import { classifyPetFailure } from "./failure.ts";

describe("classifyPetFailure", () => {
  it("classifies provider quota / billing errors", () => {
    expect(classifyPetFailure("402 insufficient_quota: billing balance exhausted").code).toBe("provider_quota");
    expect(classifyPetFailure("You exceeded your current quota").code).toBe("provider_quota");
  });

  it("classifies authentication errors", () => {
    expect(classifyPetFailure("401 Unauthorized: invalid_api_key").code).toBe("provider_auth");
    expect(classifyPetFailure("OAuth token expired — please re-login").code).toBe("provider_auth");
  });

  it("classifies rate limit errors and extracts retry-after delay", () => {
    const res = classifyPetFailure("429 Too Many Requests: rate_limit exceeded. Retry-After: 12");
    expect(res.code).toBe("provider_rate_limit");
    expect(res.retryAfterMs).toBe(12_000);
  });

  it("classifies network, executor, workspace, permission, cancelled, and silent failures", () => {
    expect(classifyPetFailure("fetch failed: ECONNRESET").code).toBe("provider_network");
    expect(classifyPetFailure("503 service unavailable").code).toBe("provider_unavailable");
    expect(classifyPetFailure("ENOENT: claude binary not found").code).toBe("executor_not_ready");
    expect(classifyPetFailure("workspace_unavailable: directory missing").code).toBe("workspace_unavailable");
    expect(classifyPetFailure("permission denied by policy").code).toBe("permission_denied");
    expect(classifyPetFailure("aborted by user", { status: "cancelled" }).code).toBe("cancelled");
    expect(classifyPetFailure("", { status: "completed", publicDelivery: "missing" }).code).toBe("silent_no_reply");
    expect(classifyPetFailure("something unexpected happened").code).toBe("unknown");
    expect(
      classifyPetFailure("Cannot read properties of undefined (reading 'executor')", {
        status: "failed",
        publicDelivery: "missing",
      }).code,
    ).toBe("unknown");
  });
});
