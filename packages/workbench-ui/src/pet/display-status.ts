// One Pet status resolver for every surface (Ramulbot `botStatus` model):
// a single tone drives the avatar expression, the sidebar row's dot + word, the header capsule badge
// and the right sidebar header, so they never disagree. Status always pairs a word with a glyph.
import type { PetStreamPhase, PetSummary, PetTurn } from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";
import type { PetPoseState } from "./species.tsx";

/** `ready` is the calm state and stays quiet; every other tone is announced with a dot and a word. */
type PetStatusTone = "ready" | "working" | "attention" | "error" | "muted" | "offline";

export interface PetDisplayStatus {
  tone: PetStatusTone;
  labelKey: MessageKey;
  labelValues?: Record<string, string | number>;
  /** Whether rows and the header announce the status (quiet when calm and ready). */
  announce: boolean;
  /** Live states animate their dot (ripple) and header label (shimmer). */
  live: boolean;
  /** Avatar expression for this tone. */
  pose: PetPoseState;
}

export interface PetStatusInput {
  /** Whether the Host that owns this Pet is reachable. */
  online?: boolean;
  /** An active stream phase (thinking, tool call, replying…) for this Pet. */
  phase?: PetStreamPhase | null;
  /** Pending native permission approvals for this Pet. */
  pendingPermissions?: number;
  /** Quiet mode: a ready Pet dozes instead of idling. */
  quiet?: boolean;
  /** User is actively composing a message to this Pet (attentive listening lean). */
  listening?: boolean;
  /** Brief poised celebratory settle right after a turn finishes cleanly. */
  celebrating?: boolean;
}

function status(
  tone: PetStatusTone,
  labelKey: MessageKey,
  pose: PetPoseState,
  extra: Partial<Pick<PetDisplayStatus, "labelValues" | "live">> = {},
): PetDisplayStatus {
  return { tone, labelKey, pose, announce: tone !== "ready", live: extra.live ?? false, ...extra };
}

export function resolvePetDisplayStatus(
  pet: PetSummary | null | undefined,
  input: PetStatusInput = {},
): PetDisplayStatus {
  const {
    online = true,
    phase = null,
    pendingPermissions = 0,
    quiet = false,
    listening = false,
    celebrating = false,
  } = input;
  if (!online) return status("offline", "pet.displayStatus.offline", "sleeping");
  if (!pet) return status("ready", "pet.displayStatus.ready", "idle");
  switch (pet.status) {
    case "workspace_unavailable":
      return status("error", "pet.status.workspace_unavailable", "failed");
    case "paused":
      return status("attention", "pet.status.paused", "sleeping");
    case "archived":
      return status("muted", "pet.status.archived", "sleeping");
    case "creating":
      return status("muted", "pet.status.creating", "idle", { live: true });
    default:
      break;
  }
  if (pet.blockingCount > 0 || pendingPermissions > 0 || phase?.phase === "waiting") {
    return status("attention", "pet.displayStatus.needsYou", "waiting", { live: true });
  }
  const activeWork = pet.activeWorkerCount + pet.activeDelegationCount + (phase ? 1 : 0);
  const workingPose: PetPoseState =
    phase?.phase === "thinking" || phase?.phase === "reading_memory" ? "thinking" : "running";
  if (activeWork > 1) {
    return status("working", "pet.displayStatus.workingCount", workingPose, {
      labelValues: { n: activeWork },
      live: true,
    });
  }
  if (activeWork === 1 || pet.nativeSessionState === "starting") {
    return status("working", "pet.displayStatus.working", workingPose, { live: true });
  }
  if (celebrating && !quiet) {
    return status("ready", "pet.displayStatus.ready", "celebrate");
  }
  if (listening && !quiet) {
    return status("ready", "pet.displayStatus.ready", "listening");
  }
  return status("ready", "pet.displayStatus.ready", quiet ? "sleeping" : "idle");
}

export function turnStatusKey(status: PetTurn["status"]): MessageKey {
  switch (status) {
    case "queued":
      return "pet.turn.status.queued";
    case "running":
      return "pet.turn.status.running";
    case "completed":
      return "pet.turn.status.completed";
    case "failed":
      return "pet.turn.status.failed";
    case "cancelled":
      return "pet.turn.status.cancelled";
    case "unknown":
      return "pet.nativeState.unknown";
  }
}

export function formatShortDuration(durationMs: number | null | undefined): string | null {
  if (durationMs === null || durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return null;
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  if (durationMs < 10_000) return `${(durationMs / 1000).toFixed(1)}s`;
  const roundedSeconds = Math.round(durationMs / 1000);
  if (roundedSeconds < 60) return `${roundedSeconds}s`;
  const mins = Math.floor(roundedSeconds / 60);
  const secs = roundedSeconds % 60;
  return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
}
