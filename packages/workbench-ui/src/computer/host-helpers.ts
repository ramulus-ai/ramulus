// Shared multi-Host resolution, capability checks, and virtual-display sizing helpers
// for both the dedicated Computer destination and Workbench split-pane Computer tabs.
import type { ComputerClient, HostSourceSummary, HostStore } from "@ramulus/client";
import type { ComputerSession } from "@ramulus/core";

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

/** Whether the paired DeviceGrant (or local operator) allows viewing active Computer streams on this Host. */
export function hostCanViewComputer(source: HostSourceSummary | null | undefined): boolean {
  if (!source || source.local || !source.capabilities) return true;
  return source.capabilities.includes("computer");
}

/** Whether the paired DeviceGrant (or local operator) allows opening sessions, creating displays, and sending input. */
export function hostCanControlComputer(source: HostSourceSummary | null | undefined): boolean {
  if (!source || source.local || !source.capabilities) return true;
  return source.capabilities.includes("computer");
}

/** Preserves the viewport aspect ratio within the virtual display's supported size range. */
export function clampVirtualDisplaySize(width: number, height: number): { width: number; height: number } {
  const w = width > 0 && Number.isFinite(width) ? width : 1440;
  const h = height > 0 && Number.isFinite(height) ? height : 900;
  const scale = Math.min(Math.max(1, 640 / w, 480 / h), 3840 / w, 2160 / h);
  const even = (n: number, min: number, max: number) => {
    const clamped = Math.max(min, Math.min(max, Math.round(n)));
    return clamped - (clamped % 2);
  };
  return {
    width: even(w * scale, 640, 3840),
    height: even(h * scale, 480, 2160),
  };
}

export type RemoteOsKind = "macos" | "windows" | "linux";

/**
 * Classifies a Host platform/OS string (e.g. "darwin", "win32", "linux", "macOS") accurately.
 * Checks macOS/Darwin FIRST so "darwin" never false-matches a substring "win" check.
 */
export function resolveRemoteOsKind(remoteOs?: string | null): RemoteOsKind {
  if (!remoteOs) return "macos";
  if (/darwin|mac/i.test(remoteOs)) return "macos";
  if (/^win|win32|win64|windows/i.test(remoteOs)) return "windows";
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
