// Shared multi-Host STT status cache and smart transcription target router.
// Keeps voice status pre-warmed so tapping the Mic button never blocks Safari/iOS/mobile user gestures
// behind a remote HTTP round-trip, and automatically routes dictation to the best available Host
// (Local Host -> Owning Workspace/Companion Host -> Any connected live Host with an installed STT engine).
import type { HostClient, HostSourceSummary, HostStore } from "@ramulus/client";
import type { CloudSttPresetId, LocalSttModelStatus, LocalVoiceStatus, VoiceSttProvider } from "@ramulus/core";

import { peekVoiceStatus, readVoiceStatus } from "./voice-status.ts";

export { invalidateCachedVoiceStatus, notifyVoiceStatusUpdated } from "./voice-status.ts";

const VOICE_STATUS_TTL_MS = 20_000;
// An expired local preference is only a hint to buffer microphone input on
// an explicit tap. Never use it to choose a transcription destination.
const LOCAL_CAPTURE_HINT_MS = 5 * 60_000;

export function peekCachedVoiceStatus(client: HostClient | null | undefined): LocalVoiceStatus | null {
  return client ? (peekVoiceStatus(client, VOICE_STATUS_TTL_MS)?.status ?? null) : null;
}

export async function primeHostVoiceStatus(
  client: HostClient | null | undefined,
  options?: { force?: boolean; timeoutMs?: number },
): Promise<LocalVoiceStatus | null> {
  if (!client) return null;
  const entry = await readVoiceStatus(client, options?.force ? 0 : VOICE_STATUS_TTL_MS, options?.timeoutMs);
  return entry?.status ?? null;
}

export interface HostSttReadiness {
  ready: boolean;
  hasInstalledModel: boolean;
  engineReady: boolean;
  engineInstalling: boolean;
  activeModel: LocalSttModelStatus | null;
  cloudReady: boolean;
  cloudPreset: CloudSttPresetId | null;
  cloudModel: string | null;
  usesCloud: boolean;
  provider: VoiceSttProvider;
  language: string;
}

export function inspectHostSttReadiness(status: LocalVoiceStatus | null | undefined): HostSttReadiness {
  if (!status) {
    return {
      ready: false,
      hasInstalledModel: false,
      engineReady: false,
      engineInstalling: false,
      activeModel: null,
      cloudReady: false,
      cloudPreset: null,
      cloudModel: null,
      usesCloud: false,
      provider: "auto",
      language: "auto",
    };
  }
  const installed = status.models.filter((m) => m.installed);
  const activeModel = installed.find((m) => m.id === status.config.activeModelId) ?? installed[0] ?? null;
  const engineReady = Boolean(
    activeModel &&
      (activeModel.engine === "sherpa_onnx"
        ? status.sherpaAvailable || status.sherpaRuntime.installed
        : status.whisperCliAvailable),
  );
  const localReady = Boolean(activeModel && engineReady);
  const cloudReady = Boolean(status.cloudStt?.ready);
  const provider = status.config.sttProvider;
  const canFallbackLocal = status.config.cloudStt?.fallbackToLocal !== false;
  const usesCloud = (provider === "cloud_api" && cloudReady) || (provider === "auto" && !activeModel && cloudReady);
  const ready =
    provider === "os_dictation"
      ? false
      : provider === "cloud_api"
        ? cloudReady || (canFallbackLocal && localReady)
        : provider === "local_model"
          ? localReady
          : localReady || usesCloud;
  return {
    ready,
    hasInstalledModel: Boolean(activeModel),
    engineReady,
    engineInstalling: Boolean(status.sherpaRuntime.installing),
    activeModel,
    cloudReady,
    cloudPreset: status.cloudStt?.effectivePreset ?? null,
    cloudModel: status.cloudStt?.effectiveModel ?? null,
    usesCloud,
    provider,
    language: status.config.language,
  };
}

export interface VoiceHostCandidate {
  key: string;
  label: string;
  local: boolean;
  online: boolean;
  client: HostClient;
}

function sourceDisplayLabel(source: HostSourceSummary | undefined, fallback = ""): string {
  return source?.alias || source?.name || fallback;
}

/**
 * Returns candidate Hosts in priority order for STT transcription:
 * 1. Explicit `hostKey` (when pinned, e.g. Settings › Voice live test)
 * 2. Local live Host (zero WAN upload latency)
 * 3. Owning Workspace/Companion live Host
 * 4. Any other enabled live Host
 */
export function resolveVoiceHostCandidates(input: {
  hostStore: HostStore;
  workspaceId?: string | undefined;
  hostId?: string | undefined;
  hostKey?: string | undefined;
}): { candidates: VoiceHostCandidate[]; primary: VoiceHostCandidate | null } {
  const { hostStore, workspaceId, hostId, hostKey } = input;
  const state = hostStore.getState();
  const sources = state.hostSources ?? [];
  const dir = hostStore.directory;

  const toCandidate = (source: HostSourceSummary): VoiceHostCandidate | null => {
    const client = dir?.clientForHost?.(source.key) ?? (source.local ? hostStore.client : undefined);
    if (!client) return null;
    return {
      key: source.key,
      label: sourceDisplayLabel(source, source.local ? "Local" : "Host"),
      local: Boolean(source.local),
      online: Boolean(source.enabled && source.connection === "live"),
      client,
    };
  };

  if (hostKey && dir) {
    const src = sources.find((s) => s.key === hostKey);
    const client = dir.clientForHost?.(hostKey) ?? (src?.local ? hostStore.client : undefined);
    if (!client) return { candidates: [], primary: null };
    const pinned: VoiceHostCandidate = {
      key: hostKey,
      label: sourceDisplayLabel(src, src?.local ? "Local" : "Host"),
      local: Boolean(src?.local),
      online: src ? Boolean(src.enabled && src.connection === "live") : state.connection === "live",
      client,
    };
    return { candidates: [pinned], primary: pinned };
  }

  if (dir && sources.length > 0) {
    const ordered: VoiceHostCandidate[] = [];
    const seen = new Set<string>();
    const pushSource = (src: HostSourceSummary | undefined) => {
      if (!src || seen.has(src.key)) return;
      const cand = toCandidate(src);
      if (!cand) return;
      seen.add(src.key);
      ordered.push(cand);
    };

    const owningSource = workspaceId
      ? dir.sourceForWorkspace(workspaceId)
      : hostId
        ? sources.find((s) => s.host?.id === hostId)
        : undefined;
    const localSource = sources.find((s) => s.local);

    // Prefer live local Host first (instant zero-upload loopback), then live owning Host, then any other live Host.
    if (localSource?.enabled && localSource.connection === "live") pushSource(localSource);
    if (owningSource?.enabled && owningSource.connection === "live") pushSource(owningSource);
    for (const src of sources) {
      if (src.enabled && src.connection === "live") pushSource(src);
    }
    // Keep owning/local/first source for honest diagnostics even when offline.
    const primarySource = owningSource ?? localSource ?? sources[0];
    const primary = (primarySource ? toCandidate(primarySource) : null) ?? ordered[0] ?? null;
    return { candidates: ordered, primary };
  }

  // Single-Host store (same-origin Web/H5 or unit test store without HostDirectory).
  const isLoopback =
    typeof window === "undefined" ||
    window.location.hostname === "localhost" ||
    window.location.hostname === "127.0.0.1" ||
    window.location.hostname === "[::1]";
  const single: VoiceHostCandidate = {
    key: "local",
    label: state.host?.name ?? "",
    local: isLoopback,
    online: state.connection === "live" || typeof hostStore.client.transcribeVoiceAudio === "function",
    client: hostStore.client,
  };
  return { candidates: [single], primary: single };
}

export type ResolvedVoicePlan =
  | {
      kind: "host_model";
      candidate: VoiceHostCandidate;
      status: LocalVoiceStatus;
      readiness: HostSttReadiness;
      borrowed?: boolean;
    }
  | {
      kind: "os_dictation";
      language: string;
      primary: VoiceHostCandidate | null;
      status: LocalVoiceStatus | null;
    }
  | {
      kind: "unavailable";
      reason: "no_model" | "no_engine" | "host_offline" | "cloud_not_configured" | "browser_unavailable";
      primary: VoiceHostCandidate | null;
      status: LocalVoiceStatus | null;
      readiness: HostSttReadiness;
    };

// A missing key means the probe is pending. A null value is a completed, unsuccessful probe.
function selectVoicePlanFromStatuses(input: {
  candidates: readonly VoiceHostCandidate[];
  primary: VoiceHostCandidate | null;
  statuses: ReadonlyMap<string, LocalVoiceStatus | null>;
  hasBrowserSpeech: boolean;
}): ResolvedVoicePlan | { kind: "pending"; key: string } {
  const { candidates, primary, statuses, hasBrowserSpeech } = input;
  // The owning Host controls the provider even when another Host ranks higher for transcription.
  if (primary && !statuses.has(primary.key) && candidates.some((c) => c.key === primary.key)) {
    return { kind: "pending", key: primary.key };
  }
  const primaryStatus = primary ? (statuses.get(primary.key) ?? null) : null;
  const primaryReadiness = inspectHostSttReadiness(primaryStatus);

  // Do not infer permission to use a different service from a failed
  // preference lookup (the owner may have opted into offline-only).
  if (primary && !primaryStatus)
    return { kind: "unavailable", reason: "host_offline", primary, status: null, readiness: primaryReadiness };

  // Honor explicit "os_dictation" preference when browser dictation is available on this platform.
  if (primaryReadiness.provider === "os_dictation" && !hasBrowserSpeech) {
    return {
      kind: "unavailable",
      reason: "browser_unavailable",
      primary,
      status: primaryStatus,
      readiness: primaryReadiness,
    };
  }
  if (primaryReadiness.provider === "os_dictation") {
    return {
      kind: "os_dictation",
      language: primaryReadiness.language,
      primary,
      status: primaryStatus,
    };
  }

  // Explicit choices belong to the configured Host. A different Host can
  // have different credentials, provider preferences and privacy settings.
  const eligible =
    primaryReadiness.provider === "auto"
      ? candidates
      : candidates.filter((candidate) => candidate.key === primary?.key);

  // 1. Only automatic routing may borrow an offline recognizer.
  for (const candidate of eligible) {
    if (typeof candidate.client.transcribeVoiceAudio !== "function") continue;
    if (!statuses.has(candidate.key)) return { kind: "pending", key: candidate.key };
    const st = statuses.get(candidate.key) ?? null;
    if (!st) continue;
    const readiness = inspectHostSttReadiness(st);
    if (candidate.key !== primary?.key && (readiness.usesCloud || readiness.provider === "cloud_api")) continue;
    if (readiness.ready) {
      return { kind: "host_model", candidate, status: st, readiness, borrowed: candidate.key !== primary?.key };
    }
  }

  // 2. If `auto` mode and browser dictation exists on this platform, allow browser dictation fallback.
  if (primaryStatus && primaryReadiness.provider === "auto" && hasBrowserSpeech) {
    return {
      kind: "os_dictation",
      language: primaryReadiness.language,
      primary,
      status: primaryStatus,
    };
  }

  // 3. Otherwise diagnose the exact blocker so the user gets a truthful, actionable recovery step.
  if (primaryReadiness.provider === "cloud_api" && primaryStatus) {
    return {
      kind: "unavailable",
      reason: "cloud_not_configured",
      primary,
      status: primaryStatus,
      readiness: primaryReadiness,
    };
  }
  let modelMissingEngine: {
    candidate: VoiceHostCandidate;
    status: LocalVoiceStatus;
    readiness: HostSttReadiness;
  } | null = null;
  let anyStatus = false;
  for (const candidate of eligible) {
    if (!statuses.has(candidate.key)) return { kind: "pending", key: candidate.key };
    const st = statuses.get(candidate.key) ?? null;
    if (!st) continue;
    anyStatus = true;
    const readiness = inspectHostSttReadiness(st);
    if (!readiness.usesCloud && readiness.hasInstalledModel && !readiness.engineReady) {
      modelMissingEngine ??= { candidate, status: st, readiness };
    }
  }

  if (modelMissingEngine) {
    return {
      kind: "unavailable",
      reason: "no_engine",
      primary: modelMissingEngine.candidate,
      status: modelMissingEngine.status,
      readiness: modelMissingEngine.readiness,
    };
  }

  if (!anyStatus && candidates.length === 0) {
    return {
      kind: "unavailable",
      reason: "host_offline",
      primary,
      status: primaryStatus,
      readiness: primaryReadiness,
    };
  }

  return {
    kind: "unavailable",
    reason: anyStatus ? "no_model" : "host_offline",
    primary,
    status: primaryStatus,
    readiness: primaryReadiness,
  };
}

/** Stay inside the mic gesture when no missing status could change the selected plan. */
export function peekVoiceDictationPlan(input: {
  hostStore: HostStore;
  workspaceId?: string | undefined;
  hostId?: string | undefined;
  hostKey?: string | undefined;
  hasBrowserSpeech: boolean;
}): ResolvedVoicePlan | null {
  const { candidates, primary } = resolveVoiceHostCandidates(input);
  const statuses = new Map<string, LocalVoiceStatus | null>();
  for (const cand of candidates) {
    const cached = peekCachedVoiceStatus(cand.client);
    if (cached) statuses.set(cand.key, cached);
  }
  const plan = selectVoicePlanFromStatuses({ candidates, primary, statuses, hasBrowserSpeech: input.hasBrowserSpeech });
  return plan.kind === "pending" ? null : plan;
}

export function peekLocalCaptureHint(input: Parameters<typeof peekVoiceDictationPlan>[0]) {
  const { primary } = resolveVoiceHostCandidates(input);
  if (!primary?.local || !primary.online || !primary.client.transcribeVoiceAudio) return null;
  const status = peekVoiceStatus(primary.client, LOCAL_CAPTURE_HINT_MS)?.status;
  if (!status || (status.config.sttProvider !== "local_model" && status.config.sttProvider !== "auto")) return null;
  const readiness = inspectHostSttReadiness(status);
  if (!readiness.ready || readiness.usesCloud) return null;
  return { kind: "host_model" as const, candidate: primary, status, readiness };
}

/** Probe in parallel, awaiting only the preferences and higher-priority candidates needed for selection. */
export async function resolveVoiceDictationPlan(input: {
  hostStore: HostStore;
  workspaceId?: string | undefined;
  hostId?: string | undefined;
  hostKey?: string | undefined;
  hasBrowserSpeech: boolean;
  force?: boolean;
  background?: boolean;
}): Promise<ResolvedVoicePlan> {
  const { candidates, primary } = resolveVoiceHostCandidates(input);
  const options = input.force !== undefined ? { force: input.force } : undefined;
  const probes = new Map<string, Promise<LocalVoiceStatus | null>>();
  const probe = (candidate: VoiceHostCandidate) => {
    if (probes.has(candidate.key)) return;
    // A backup may still be running after we return, including when a client throws synchronously.
    probes.set(
      candidate.key,
      primeHostVoiceStatus(candidate.client, options).catch(() => null),
    );
  };
  for (const candidate of candidates) {
    // Opening an editor should not wake every connected Host. On an actual
    // click keep parallel probes so a cold fallback never waits in series.
    if (!input.background || candidate.local || candidate.key === primary?.key) probe(candidate);
  }
  const statuses = new Map<string, LocalVoiceStatus | null>();
  for (;;) {
    const plan = selectVoicePlanFromStatuses({
      candidates,
      primary,
      statuses,
      hasBrowserSpeech: input.hasBrowserSpeech,
    });
    if (plan.kind !== "pending") return plan;
    if (!probes.has(plan.key)) candidates.forEach(probe);
    statuses.set(plan.key, (await probes.get(plan.key)) ?? null);
  }
}
