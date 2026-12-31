// Shared multi-Host resolution and capability checks
// for both the dedicated Computer destination and Workbench split-pane Computer tabs.
import {
  type ComputerClient,
  type ComputerStatus,
  HostRequestError,
  type HostSourceSummary,
  type HostStore,
} from "@ramulus/client";
import { type ComputerSession, splitHostScope } from "@ramulus/core";
import { formatUserError } from "../errors.ts";
import type { T } from "../i18n.tsx";

/** A failed gateway check can contain proxy diagnostics instead of a user-facing message. */
export function computerReadError(err: unknown, t: T) {
  if (err instanceof HostRequestError && [502, 503, 504].includes(err.status)) return t("err.serviceUnavailable");
  return formatUserError(err, t);
}

/** Recheck these states without trying to start another driver. */
export function computerStartupHint(status: ComputerStatus | null | undefined) {
  if (status?.status !== "unavailable") return null;
  if (status.startupBlocker === "no-display") return "computer.dest.noDisplay";
  if (status.startupBlocker === "disabled") return "computer.dest.autostartDisabled";
  if (status.starting) return "computer.dest.serviceStartingBody";
  return null;
}

/** Returns a Host-scoped ComputerClient (preserving scoped session IDs in multi-Host directories). */
export function getComputerClientForHost(host: HostStore, hostKey?: string | null): ComputerClient {
  if (hostKey && host.directory?.computerForHost) {
    const scoped = host.directory.computerForHost(hostKey);
    if (scoped) return scoped;
  }
  return host.client.computer;
}

/** Resolves the owning HostSourceSummary for a ComputerSession (works even when workspaceId is null). */
export function getHostSourceForSession(
  host: HostStore,
  session: ComputerSession | null | undefined,
  sessionId?: string | null,
): HostSourceSummary | undefined {
  const sid = session?.id ?? sessionId ?? null;
  if (sid && host.directory?.sourceForComputerSession) {
    const bySession = host.directory.sourceForComputerSession(sid);
    if (bySession) return bySession;
  }
  if (session?.workspaceId && host.directory?.sourceForWorkspace) {
    const byWs = host.directory.sourceForWorkspace(session.workspaceId);
    if (byWs) return byWs;
  }
  const sources = host.getState().hostSources ?? [];
  return sources.find((s) => s.local) ?? sources[0];
}

/** An expired paired-session identifier must never fall back to a local card. */
export function computerSessionOwnerKey(host: HostStore, session: ComputerSession) {
  const { sourceKey } = splitHostScope(session.id);
  if (sourceKey) return host.getState().hostSources?.find((s) => s.reference === sourceKey)?.key ?? null;
  return getHostSourceForSession(host, session)?.key ?? (host.directory ? null : "local");
}

/** Only the live, authorized owner may service commands for this session. */
export function computerControlOwnerKey(host: HostStore, session: ComputerSession) {
  if (session.state === "closed") return null;
  const key = computerSessionOwnerKey(host, session);
  if (!key) return null;
  const state = host.getState();
  const owner = state.hostSources?.find((source) => source.key === key);
  if (!owner) return key === "local" && !host.directory && state.connection === "live" ? key : null;
  return owner.enabled && owner.connection === "live" && hostCanControlComputer(owner) ? key : null;
}

/** Whether the paired DeviceGrant (or local operator) allows viewing active Computer streams on this Host. */
export function hostCanViewComputer(source: HostSourceSummary | null | undefined): boolean {
  if (!source || source.local || !source.capabilities) return true;
  return source.capabilities.includes("computer");
}

/** Whether the paired DeviceGrant (or local operator) allows opening sessions and sending input. */
export function hostCanControlComputer(source: HostSourceSummary | null | undefined): boolean {
  if (!source || source.local || !source.capabilities) return true;
  return source.capabilities.includes("computer");
}

export type RemoteOsKind = "macos" | "windows" | "linux";

/**
 * Classifies a Host platform/OS string (e.g. "darwin", "win32", "linux", "macOS") accurately.
 * Checks macOS/Darwin FIRST so "darwin" never false-matches a substring "win" check.
 */
export function resolveRemoteOsKind(remoteOs?: string | null): RemoteOsKind {
  if (!remoteOs) return "macos";
  if (/darwin|mac/i.test(remoteOs)) return "macos";
  if (/^(?:win|windows)/i.test(remoteOs) || /\b(?:win32|win64|windows)\b/i.test(remoteOs)) return "windows";
  if (/linux|unix|freebsd|x11|wayland/i.test(remoteOs)) return "linux";
  return "macos";
}

// Lightweight bounded in-memory live thumbnail registry shared between ComputerStageView & ComputerDeviceDeck.
const sessionThumbnails = new Map<string, string>();
const thumbListeners = new Set<() => void>();
const MAX_SESSION_THUMBNAILS = 24;

export function recordSessionThumbnail(sessionId: string, dataUrl: string): void {
  if (!sessionId || !dataUrl) return;
  if (sessionThumbnails.get(sessionId) === dataUrl) return;
  sessionThumbnails.set(sessionId, dataUrl);
  if (sessionThumbnails.size > MAX_SESSION_THUMBNAILS) {
    const oldest = sessionThumbnails.keys().next().value;
    if (oldest) sessionThumbnails.delete(oldest);
  }
  for (const fn of thumbListeners) fn();
}

export function clearSessionThumbnail(sessionId: string): void {
  if (!sessionId || !sessionThumbnails.delete(sessionId)) return;
  for (const fn of thumbListeners) fn();
}

export function getSessionThumbnail(sessionId: string): string | null {
  return sessionThumbnails.get(sessionId) ?? null;
}

export function subscribeSessionThumbnails(listener: () => void): () => void {
  thumbListeners.add(listener);
  return () => {
    thumbListeners.delete(listener);
  };
}
