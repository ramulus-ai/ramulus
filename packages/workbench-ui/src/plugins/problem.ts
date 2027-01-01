import type { PluginDraft } from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n/runtime";

/** Draft problems describe the author's next step without echoing untrusted compiler output. */
export function previewProblemMessage(diagnostic: PluginDraft["diagnostic"]): MessageKey | null {
  switch (diagnostic?.code) {
    case "incompatible_contract":
      return diagnostic.hint === "split_host" ? "plugins.splitHost" : null;
    case "type_error":
      return "plugins.checkTypes";
    case "dependency_unsupported":
      return "plugins.checkImports";
    case "permission_denied":
      return "plugins.checkGrants";
    case "quota_exceeded":
      return "plugins.previewLimit";
    case "isolation_unavailable":
      return diagnostic.retry === "none" ? "plugins.unsupportedScript" : "plugins.previewUnavailable";
    case "digest_mismatch":
      return diagnostic.retry === "refresh" ? "plugins.rebuildSample" : "plugins.restoredConflict";
    case "runner_timeout":
      return "plugins.previewTimeout";
    default:
      return null;
  }
}

export function pluginProblemMessage(reason: string): MessageKey {
  switch (reason) {
    case "endpoint_unavailable":
      return "plugins.publicUnavailable";
    case "not_found":
      return "plugins.notAvailableHere";
    case "permission_denied":
    case "forbidden":
    case "human_only":
      return "plugins.accessDenied";
    case "scope_changed":
    case "generation_conflict":
    case "stale_frame":
    case "digest_mismatch":
      return "plugins.scopeChanged";
    case "disabled":
      return "plugins.inactive";
    case "safe_mode":
      return "plugins.paused";
    case "revoked":
    case "quarantined":
      return "plugins.blocked";
    case "incompatible_contract":
      return "plugins.viewUnsupported";
    case "isolation_unavailable":
      return "plugins.isolationMissing";
    case "restart":
      return "plugins.reconnected";
    case "state_conflict":
      return "plugins.stateChanged";
    case "consent_expired":
      return "plugins.reviewExpired";
    case "runner_timeout":
      return "plugins.runTimeout";
    case "retained_data_exists":
      return "plugins.retainedDataExists";
    case "retained_draft_required":
      return "plugins.retainedDraftRequired";
    case "quota_exceeded":
      return "plugins.scope";
    case "service_unknown":
      return "plugins.serviceUnknown";
    case "service_interrupted":
      return "plugins.serviceInterrupted";
    case "host_cooldown":
      return "plugins.hostCooldown";
    case "outcome_unknown":
      return "plugins.unknown";
    case "offline":
      return "term.offline";
    default:
      return "plugins.unavailable";
  }
}
