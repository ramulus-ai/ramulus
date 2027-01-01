import { expect, it } from "vitest";
import { pluginProblemMessage, previewProblemMessage } from "./problem.ts";

it.each([
  ["type_error", "checkTypes"],
  ["dependency_unsupported", "checkImports"],
  ["permission_denied", "checkGrants"],
  ["quota_exceeded", "previewLimit"],
  ["runner_timeout", "previewTimeout"],
  ["digest_mismatch", "restoredConflict"],
  ["isolation_unavailable", "previewUnavailable"],
] as const)("gives authors a recovery step for %s", (code, key) => {
  expect(previewProblemMessage({ code, retry: "edit" })).toBe(`plugins.${key}`);
});

it("preserves stage text when no specific guidance applies and distinguishes rechecking from repairing", () => {
  expect(previewProblemMessage(undefined)).toBeNull();
  expect(previewProblemMessage({ code: "incompatible_contract", retry: "edit" })).toBeNull();
  expect(previewProblemMessage({ code: "incompatible_contract", retry: "edit", hint: "split_host" })).toBe(
    "plugins.splitHost",
  );
  expect(previewProblemMessage({ code: "interrupted", retry: "refresh" })).toBeNull();
  expect(previewProblemMessage({ code: "digest_mismatch", retry: "refresh" })).toBe("plugins.rebuildSample");
  expect(previewProblemMessage({ code: "isolation_unavailable", retry: "none" })).toBe("plugins.unsupportedScript");
});

it.each([
  ["endpoint_unavailable", "publicUnavailable"],
  ["not_found", "notAvailableHere"],
  ["permission_denied", "accessDenied"],
  ["generation_conflict", "scopeChanged"],
  ["consent_expired", "reviewExpired"],
  ["runner_timeout", "runTimeout"],
  ["retained_data_exists", "retainedDataExists"],
  ["retained_draft_required", "retainedDraftRequired"],
  ["disabled", "inactive"],
  ["safe_mode", "paused"],
  ["revoked", "blocked"],
  ["quarantined", "blocked"],
  ["service_unknown", "serviceUnknown"],
  ["service_interrupted", "serviceInterrupted"],
  ["host_cooldown", "hostCooldown"],
  ["outcome_unknown", "unknown"],
  ["isolation_unavailable", "isolationMissing"],
  ["constructor", "unavailable"],
  ["unexpected private text", "unavailable"],
])("maps %s to a safe message without inferring a security withdrawal", (reason, message) => {
  expect(pluginProblemMessage(reason)).toBe(`plugins.${message}`);
});
