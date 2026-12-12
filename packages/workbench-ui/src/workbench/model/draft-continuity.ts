// Unified cross-device draft continuity engine for Agent conversations, New Agent composers, and Pet talk stages.
// Uses Host-assigned monotonic revisions (immune to client/Host clock skew), SSE live updates, persisted dismissal/dirty
// ledgers, multi-pane deduplication, flush-on-hide/unmount, reconnect retry, 409 conflict surfacing, and attachment round-trip.
import { DraftConflictError, type HostStore } from "@ramulus/client";
import {
  type AttachmentRef,
  hasSyncedDraftContent,
  type SyncedDraft,
  type SyncedDraftCapture,
  type SyncedDraftPlatform,
  type SyncedDraftScope,
  type SyncedDraftSnippet,
  type SyncedDraftUpdate,
  syncedDraftKey,
} from "@ramulus/core";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useHostStore, useSyncedDraft } from "../../host.tsx";
import type { IconName } from "../../icon-paths.ts";
import { useTabHidden } from "../../shell/context.ts";
import type { DeviceEnvironment } from "../../shell/environment.ts";
import { useDeviceEnvironment } from "../../shell/environment.ts";
import type { DraftMaterial } from "../../state/draft-store.ts";
import { newId, useUi } from "../../state/ui-store.ts";

const CONTINUITY_DEVICE_ID_KEY = "ramulus.continuity.deviceId.v1";
const CONTINUITY_TAB_ID_KEY = "ramulus.continuity.tabId.v1";
const CONTINUITY_LEDGER_KEY = "ramulus.continuity.ledger.v1";

const DRAFT_SYNC_DEBOUNCE_MS = 1200;
const FOCUS_REFRESH_THROTTLE_MS = 15_000;
const MAX_LEDGER_ENTRIES = 200;
const MAX_SNIPPET_COUNT = 8;
const MAX_SNIPPET_CHARS = 24_000;
const MAX_CAPTURE_COUNT = 8;
const MAX_ATTACHMENT_COUNT = 16;

interface DraftLedgerEntry {
  ackRevision: number;
  lastPushedFingerprint: string | null;
  localDirty: boolean;
  updatedAt: number;
}

interface PendingPush {
  timer: ReturnType<typeof setTimeout> | null;
  flush: () => void;
}

const memoryLedger = new Map<string, DraftLedgerEntry>();
const ledgerListeners = new Map<string, Set<() => void>>();
const pendingPushes = new Map<string, PendingPush>();
const inflightPushes = new Map<string, Promise<void>>();
const registeredHosts = new Map<HostStore, number>();

let memoryDeviceId: string | null = null;
let memoryTabId: string | null = null;
let ledgerEpoch = 0;
let globalListenersAttached = false;
let lastFocusRefreshAt = 0;

function safeStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function resetMemoryLedger(): void {
  ledgerEpoch += 1;
  if (ledgerPersistTimer !== null) {
    clearTimeout(ledgerPersistTimer);
    ledgerPersistTimer = null;
  }
  for (const [, pending] of pendingPushes) {
    if (pending.timer !== null) clearTimeout(pending.timer);
  }
  pendingPushes.clear();
  memoryLedger.clear();
  ledgerHydrated = false;
  try {
    safeStorage()?.removeItem(CONTINUITY_LEDGER_KEY);
  } catch {
    // Ignore storage restrictions.
  }
}

function safeSessionStorage(): Storage | null {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    return null;
  }
}

function getContinuityTabId(): string {
  const session = safeSessionStorage();
  if (session) {
    try {
      const existing = session.getItem(CONTINUITY_TAB_ID_KEY)?.trim();
      if (existing) {
        memoryTabId = existing;
        return existing;
      }
      const created = newId("tab");
      session.setItem(CONTINUITY_TAB_ID_KEY, created);
      memoryTabId = created;
      return created;
    } catch {
      // Fall back to process-local tab ID when sessionStorage is restricted.
    }
  }
  if (memoryTabId) return memoryTabId;
  const fallback = newId("tab");
  memoryTabId = fallback;
  return fallback;
}

export function getContinuityDeviceId(): string {
  const tabId = getContinuityTabId();
  const storage = safeStorage();
  if (storage) {
    try {
      const existing = storage.getItem(CONTINUITY_DEVICE_ID_KEY)?.trim();
      if (existing) {
        const composed = `${existing}:${tabId}`;
        memoryDeviceId = composed;
        return composed;
      }
      // Storage was cleared externally since our last read — drop stale in-memory continuity ledger too.
      if (memoryDeviceId !== null) resetMemoryLedger();
      const created = newId("dev");
      storage.setItem(CONTINUITY_DEVICE_ID_KEY, created);
      const composed = `${created}:${tabId}`;
      memoryDeviceId = composed;
      return composed;
    } catch {
      // Fall back to process-local ID when storage is restricted.
    }
  }
  if (memoryDeviceId) return memoryDeviceId;
  const fallback = `${newId("dev")}:${tabId}`;
  memoryDeviceId = fallback;
  return fallback;
}

function resolveClientDeviceInfo(env?: Pick<DeviceEnvironment, "runtime" | "formFactor" | "os">): {
  deviceId: string;
  deviceName: string;
  devicePlatform: SyncedDraftPlatform;
} {
  const deviceId = getContinuityDeviceId();
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const isElectron = env?.runtime === "electron" || /Electron\//i.test(ua);
  const isCapacitor = env?.runtime === "capacitor-ios" || env?.runtime === "capacitor-android";
  const isMobileForm = env?.formFactor === "phone" || env?.formFactor === "tablet";

  let devicePlatform: SyncedDraftPlatform = "web";
  if (isElectron) devicePlatform = "desktop";
  else if (isCapacitor || isMobileForm || /iPhone|iPad|Android/i.test(ua)) devicePlatform = "mobile";

  let deviceName = "Web";
  if (isElectron) {
    if (env?.os === "macos" || /Macintosh|Mac OS/i.test(ua)) deviceName = "Mac Desktop";
    else if (env?.os === "windows" || /Windows/i.test(ua)) deviceName = "Windows Desktop";
    else if (env?.os === "linux" || /Linux/i.test(ua)) deviceName = "Linux Desktop";
    else deviceName = "Desktop";
  } else if (devicePlatform === "mobile") {
    if (env?.os === "ios" || /iPhone/i.test(ua)) deviceName = "iPhone";
    else if (env?.os === "ipados" || /iPad/i.test(ua)) deviceName = "iPad";
    else if (env?.os === "android" || /Android/i.test(ua)) deviceName = "Android";
    else deviceName = env?.formFactor === "tablet" ? "Tablet" : "Mobile";
  } else {
    if (/Edg\//i.test(ua)) deviceName = "Edge";
    else if (/Chrome\//i.test(ua) && !/Chromium/i.test(ua)) deviceName = "Chrome";
    else if (/Firefox\//i.test(ua)) deviceName = "Firefox";
    else if (/Safari\//i.test(ua)) deviceName = "Safari";
    else deviceName = "Web";
  }

  return { deviceId, deviceName, devicePlatform };
}

let ledgerHydrated = false;
let ledgerPersistTimer: ReturnType<typeof setTimeout> | null = null;
let storageSyncAttached = false;

function hydrateLedgerFromStorage(preReadRaw?: string | null): void {
  ledgerHydrated = true;
  const storage = safeStorage();
  if (!storage) return;
  try {
    const raw = preReadRaw !== undefined ? preReadRaw : storage.getItem(CONTINUITY_LEDGER_KEY);
    if (!raw) {
      memoryLedger.clear();
      return;
    }
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      memoryLedger.clear();
      return;
    }
    memoryLedger.clear();
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!v || typeof v !== "object") continue;
      const rec = v as Partial<DraftLedgerEntry>;
      memoryLedger.set(k, {
        ackRevision: typeof rec.ackRevision === "number" && Number.isFinite(rec.ackRevision) ? rec.ackRevision : 0,
        lastPushedFingerprint: typeof rec.lastPushedFingerprint === "string" ? rec.lastPushedFingerprint : null,
        localDirty: Boolean(rec.localDirty),
        updatedAt: typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) ? rec.updatedAt : 0,
      });
    }
  } catch {
    // Keep existing in-memory ledger on corrupt JSON or restricted storage.
  }
}

function ensureStorageSync(): void {
  if (storageSyncAttached || typeof window === "undefined") return;
  storageSyncAttached = true;
  window.addEventListener("storage", (e) => {
    if (e.key !== null && e.key !== CONTINUITY_LEDGER_KEY) return;
    hydrateLedgerFromStorage(e.newValue);
    for (const subs of ledgerListeners.values()) {
      for (const cb of subs) cb();
    }
  });
}

function flushPersistedLedger(): void {
  if (ledgerPersistTimer !== null) {
    clearTimeout(ledgerPersistTimer);
    ledgerPersistTimer = null;
  }
  if (memoryLedger.size > MAX_LEDGER_ENTRIES) {
    const entries = [...memoryLedger.entries()].sort((a, b) => b[1].updatedAt - a[1].updatedAt);
    entries.length = MAX_LEDGER_ENTRIES;
    memoryLedger.clear();
    for (const [k, v] of entries) memoryLedger.set(k, v);
  }
  const storage = safeStorage();
  if (!storage) return;
  try {
    // Never write a stale in-memory ledger back into a storage that was externally cleared.
    if (memoryDeviceId !== null && storage.getItem(CONTINUITY_DEVICE_ID_KEY) === null) {
      resetMemoryLedger();
      return;
    }
    if (memoryLedger.size === 0) {
      storage.removeItem(CONTINUITY_LEDGER_KEY);
    } else {
      storage.setItem(CONTINUITY_LEDGER_KEY, JSON.stringify(Object.fromEntries(memoryLedger.entries())));
    }
  } catch {
    // Ignore storage quota / private-mode restrictions.
  }
}

function schedulePersistedLedger(): void {
  if (ledgerPersistTimer !== null) return;
  ledgerPersistTimer = setTimeout(flushPersistedLedger, 300);
}

const EMPTY_LEDGER_ENTRY: DraftLedgerEntry = {
  ackRevision: 0,
  lastPushedFingerprint: null,
  localDirty: false,
  updatedAt: 0,
};

function getLedgerEntry(key: string): DraftLedgerEntry {
  const storage = safeStorage();
  // Detect `localStorage.clear()` in O(1) via `storage.length === 0` instead of calling
  // `storage.getItem(CONTINUITY_LEDGER_KEY)` (which copies the entire JSON ledger across IPC on every keypress).
  if (storage && ledgerHydrated && ledgerPersistTimer === null && storage.length === 0) {
    if (memoryLedger.size > 0) memoryLedger.clear();
    return EMPTY_LEDGER_ENTRY;
  }
  if (!ledgerHydrated) {
    hydrateLedgerFromStorage();
    ensureStorageSync();
  }
  return memoryLedger.get(key) ?? EMPTY_LEDGER_ENTRY;
}

function updateLedgerEntry(key: string, patch: Partial<DraftLedgerEntry>): DraftLedgerEntry {
  const prev = getLedgerEntry(key);
  const nextAck = patch.ackRevision !== undefined ? patch.ackRevision : prev.ackRevision;
  const nextFp = patch.lastPushedFingerprint !== undefined ? patch.lastPushedFingerprint : prev.lastPushedFingerprint;
  const nextDirty = patch.localDirty !== undefined ? patch.localDirty : prev.localDirty;
  if (
    prev !== EMPTY_LEDGER_ENTRY &&
    nextAck === prev.ackRevision &&
    nextFp === prev.lastPushedFingerprint &&
    nextDirty === prev.localDirty
  ) {
    return prev;
  }
  const next: DraftLedgerEntry = {
    ackRevision: nextAck,
    lastPushedFingerprint: nextFp,
    localDirty: nextDirty,
    updatedAt: Date.now(),
  };
  memoryLedger.set(key, next);
  schedulePersistedLedger();
  const subs = ledgerListeners.get(key);
  if (subs) {
    for (const cb of subs) cb();
  }
  return next;
}

function subscribeLedgerKey(key: string, listener: () => void): () => void {
  let set = ledgerListeners.get(key);
  if (!set) {
    set = new Set();
    ledgerListeners.set(key, set);
  }
  set.add(listener);
  return () => {
    set?.delete(listener);
    if (set?.size === 0) ledgerListeners.delete(key);
  };
}

function flushAllPendingPushes(): void {
  for (const [, pending] of [...pendingPushes.entries()]) {
    if (pending.timer !== null) {
      clearTimeout(pending.timer);
      pending.timer = null;
    }
    pending.flush();
  }
  flushPersistedLedger();
}

function handleGlobalVisibilityOrFocus(): void {
  if (typeof document !== "undefined" && document.visibilityState === "hidden") {
    flushAllPendingPushes();
    return;
  }
  const now = Date.now();
  if (now - lastFocusRefreshAt < FOCUS_REFRESH_THROTTLE_MS) return;
  lastFocusRefreshAt = now;
  for (const host of registeredHosts.keys()) {
    if (host.getState().connection === "live") {
      void host.refreshSyncedDrafts?.();
    }
  }
}

function handlePageHide(): void {
  flushAllPendingPushes();
}

function attachHostLifecycle(host: HostStore): () => void {
  registeredHosts.set(host, (registeredHosts.get(host) ?? 0) + 1);
  if (!globalListenersAttached && typeof window !== "undefined") {
    globalListenersAttached = true;
    window.addEventListener("pagehide", handlePageHide);
    window.addEventListener("focus", handleGlobalVisibilityOrFocus);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", handleGlobalVisibilityOrFocus);
    }
  }
  return () => {
    const count = (registeredHosts.get(host) ?? 1) - 1;
    if (count <= 0) registeredHosts.delete(host);
    else registeredHosts.set(host, count);
    if (registeredHosts.size === 0 && globalListenersAttached && typeof window !== "undefined") {
      globalListenersAttached = false;
      window.removeEventListener("pagehide", handlePageHide);
      window.removeEventListener("focus", handleGlobalVisibilityOrFocus);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleGlobalVisibilityOrFocus);
      }
    }
  };
}

interface SyncableDraftPayload {
  text: string;
  attachments: AttachmentRef[];
  snippets: SyncedDraftSnippet[];
  captures: SyncedDraftCapture[];
  matterId: string | null;
  fingerprint: string;
  hasContent: boolean;
}

function extractSyncableDraftPayload(input: {
  text: string;
  materials?: readonly DraftMaterial[];
  attachments?: readonly AttachmentRef[];
  matterId?: string | null;
}): SyncableDraftPayload {
  const attachments: AttachmentRef[] = [];
  const seenAtt = new Set<string>();
  const addAtt = (ref: AttachmentRef) => {
    if (attachments.length >= MAX_ATTACHMENT_COUNT || seenAtt.has(ref.id)) return;
    seenAtt.add(ref.id);
    attachments.push(ref);
  };
  for (const ref of input.attachments ?? []) addAtt(ref);

  const snippets: SyncedDraftSnippet[] = [];
  const captures: SyncedDraftCapture[] = [];
  for (const mat of input.materials ?? []) {
    if ((mat.kind === "image" || mat.kind === "file") && mat.status === "ready" && mat.ref) {
      addAtt(mat.ref);
    } else if (mat.kind === "snippet" && snippets.length < MAX_SNIPPET_COUNT) {
      snippets.push({
        id: mat.id.slice(0, 128),
        name: mat.name.slice(0, 200),
        content: mat.content.slice(0, MAX_SNIPPET_CHARS),
        ...(mat.sourcePath ? { sourcePath: mat.sourcePath.slice(0, 512) } : {}),
        ...(mat.lineStart != null && mat.lineStart > 0 ? { lineStart: Math.trunc(mat.lineStart) } : {}),
        ...(mat.lineEnd != null && mat.lineEnd > 0 ? { lineEnd: Math.trunc(mat.lineEnd) } : {}),
        lineCount: Math.max(0, Math.trunc(mat.lineCount)),
        ...(mat.collapsiblePaste !== undefined ? { collapsiblePaste: mat.collapsiblePaste } : {}),
      });
    } else if (mat.kind === "capture" && captures.length < MAX_CAPTURE_COUNT) {
      captures.push({
        id: mat.id.slice(0, 128),
        name: mat.name.slice(0, 200),
        ...(mat.url ? { url: mat.url.slice(0, 2048) } : {}),
        ...(mat.selector ? { selector: mat.selector.slice(0, 512) } : {}),
        ...(mat.note ? { note: mat.note.slice(0, 4096) } : {}),
        ...(mat.ref ? { ref: mat.ref } : {}),
      });
    }
  }

  const text = input.text.slice(0, 64_000);
  const matterId = input.matterId ?? null;
  const fingerprint = computeDraftFingerprint({ text, attachments, snippets, captures, matterId });
  const hasContent = hasSyncedDraftContent({ text, attachments, snippets, captures });
  return { text, attachments, snippets, captures, matterId, fingerprint, hasContent };
}

export function computeDraftFingerprint(draft: {
  text: string;
  attachments: readonly AttachmentRef[];
  snippets: readonly SyncedDraftSnippet[];
  captures: readonly SyncedDraftCapture[];
  matterId?: string | null;
}): string {
  // Fast zero-allocation dual-32-bit FNV-1a digest instead of stringifying up to 256 KB per keystroke.
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let totalChars = 0;
  const feedStr = (s: string) => {
    totalChars += s.length;
    h1 = Math.imul(h1 ^ s.length, 0x01000193);
    h2 = Math.imul(h2 ^ (s.length + 0x27d4eb2d), 0x85ebca6b);
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    }
    h1 = Math.imul(h1 ^ 0x1f, 0x01000193);
    h2 = Math.imul(h2 ^ 0x1f, 0x85ebca6b);
  };
  const feedNum = (n: number) => {
    h1 = Math.imul(h1 ^ n, 0x01000193);
    h2 = Math.imul(h2 ^ (n ^ 0x5bd1e995), 0x85ebca6b);
  };
  feedStr(draft.text);
  feedNum(draft.attachments.length);
  for (const a of draft.attachments) feedStr(a.id);
  feedNum(draft.snippets.length);
  for (const s of draft.snippets) {
    feedStr(s.name);
    feedStr(s.sourcePath ?? "");
    feedNum(s.lineStart ?? 0);
    feedNum(s.lineEnd ?? 0);
    feedStr(s.content);
  }
  feedNum(draft.captures.length);
  for (const c of draft.captures) {
    feedStr(c.name);
    feedStr(c.url ?? "");
    feedStr(c.selector ?? "");
    feedStr(c.note ?? "");
    feedStr(c.ref?.id ?? "");
  }
  feedStr(draft.matterId ?? "");
  return `v1:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}:${totalChars}`;
}

export function buildMaterialsFromSyncedDraft(draft: SyncedDraft): DraftMaterial[] {
  const out: DraftMaterial[] = [];
  for (const ref of draft.attachments) {
    if (ref.kind === "image" || ref.kind === "browser_capture") {
      out.push({
        id: `synced-att-${ref.id}`,
        kind: "image",
        name: ref.name,
        mime: ref.mime,
        size: ref.size,
        width: ref.width ?? null,
        height: ref.height ?? null,
        sha256: ref.sha256,
        lqip: ref.lqip ?? null,
        localUrl: ref.lqip ?? "",
        status: "ready",
        ref,
      });
    } else {
      out.push({
        id: `synced-att-${ref.id}`,
        kind: "file",
        name: ref.name,
        mime: ref.mime,
        size: ref.size,
        status: "ready",
        ref,
      });
    }
  }
  for (const snip of draft.snippets) {
    out.push({
      id: `synced-snip-${snip.id}`,
      kind: "snippet",
      name: snip.name,
      content: snip.content,
      ...(snip.sourcePath ? { sourcePath: snip.sourcePath } : {}),
      ...(snip.lineStart != null ? { lineStart: snip.lineStart } : {}),
      ...(snip.lineEnd != null ? { lineEnd: snip.lineEnd } : {}),
      lineCount: snip.lineCount,
      ...(snip.collapsiblePaste !== undefined ? { collapsiblePaste: snip.collapsiblePaste } : {}),
    });
  }
  for (const cap of draft.captures) {
    out.push({
      id: `synced-cap-${cap.id}`,
      kind: "capture",
      name: cap.name,
      ...(cap.url ? { url: cap.url } : {}),
      ...(cap.selector ? { selector: cap.selector } : {}),
      ...(cap.note ? { note: cap.note } : {}),
      ...(cap.ref?.lqip ? { localUrl: cap.ref.lqip } : {}),
      ...(cap.ref ? { ref: cap.ref } : {}),
    });
  }
  return out;
}

export function mergeDraftMaterials(
  existing: readonly DraftMaterial[],
  incoming: readonly DraftMaterial[],
): DraftMaterial[] {
  if (incoming.length === 0) return [...existing];
  if (existing.length === 0) return [...incoming];
  const refIds = new Set<string>();
  const snipKeys = new Set<string>();
  const capKeys = new Set<string>();
  for (const m of existing) {
    if ((m.kind === "image" || m.kind === "file") && m.ref) refIds.add(m.ref.id);
    else if (m.kind === "snippet") snipKeys.add(`${m.name}|${m.sourcePath ?? ""}|${m.content}`);
    else if (m.kind === "capture") capKeys.add(`${m.url ?? ""}|${m.selector ?? ""}|${m.ref?.id ?? ""}|${m.note ?? ""}`);
  }
  const merged = [...existing];
  for (const m of incoming) {
    if ((m.kind === "image" || m.kind === "file") && m.ref) {
      if (refIds.has(m.ref.id)) continue;
      refIds.add(m.ref.id);
    } else if (m.kind === "snippet") {
      const k = `${m.name}|${m.sourcePath ?? ""}|${m.content}`;
      if (snipKeys.has(k)) continue;
      snipKeys.add(k);
    } else if (m.kind === "capture") {
      const k = `${m.url ?? ""}|${m.selector ?? ""}|${m.ref?.id ?? ""}|${m.note ?? ""}`;
      if (capKeys.has(k)) continue;
      capKeys.add(k);
    }
    merged.push(m);
  }
  return merged;
}

export function joinDraftTexts(existing: string, incoming: string): string {
  const a = existing.trimEnd();
  const b = incoming.trimStart();
  if (!a) return incoming;
  if (!b) return existing;
  return `${a}\n\n${b}`;
}

export function resolveDraftPlatformIcon(
  platform: SyncedDraft["devicePlatform"],
  deviceName?: string | null,
): IconName {
  if (deviceName && /\b(ipad|tablet)\b/i.test(deviceName)) return "tablet";
  if (platform === "mobile") return "phone";
  if (platform === "desktop") return "monitor";
  return "globe";
}

const noopLedgerUnsub = () => {};

/**
 * Per-target remote draft presence hook for Sidebar, Mobile Hub, and Pet List rows.
 * Subscribes only to this exact target's synced draft (zero cross-row re-renders) and
 * returns the remote draft only when it came from another device and hasn't been acknowledged locally.
 */
export function useRemoteSyncedDraft(scope: SyncedDraftScope, targetId: string | null | undefined): SyncedDraft | null {
  const host = useHostStore();
  const draftSyncEnabled = useUi((s) => s.prefs.draftSyncEnabled);
  const remoteDraft = useSyncedDraft(scope, draftSyncEnabled ? targetId : null);
  const myDeviceId = draftSyncEnabled && targetId && remoteDraft ? getContinuityDeviceId() : null;
  const candidate =
    draftSyncEnabled &&
    targetId &&
    remoteDraft &&
    hasSyncedDraftContent(remoteDraft) &&
    (!remoteDraft.deviceId || remoteDraft.deviceId !== myDeviceId)
      ? remoteDraft
      : null;
  const lKey = candidate && targetId ? draftLedgerKey(host, scope, targetId) : null;
  const ledger = useSyncExternalStore(
    useCallback((cb) => (lKey ? subscribeLedgerKey(lKey, cb) : noopLedgerUnsub), [lKey]),
    useCallback(() => (lKey ? getLedgerEntry(lKey) : EMPTY_LEDGER_ENTRY), [lKey]),
    useCallback(() => EMPTY_LEDGER_ENTRY, []),
  );
  if (!candidate) return null;
  if (candidate.revision <= ledger.ackRevision) return null;
  return candidate;
}

export function countSyncedDraftExtras(draft: SyncedDraft): number {
  return draft.attachments.length + draft.snippets.length + draft.captures.length;
}

function cancelPendingPush(key: string): void {
  const existing = pendingPushes.get(key);
  if (!existing) return;
  if (existing.timer !== null) clearTimeout(existing.timer);
  pendingPushes.delete(key);
}

function draftLedgerKey(host: HostStore, scope: SyncedDraftScope, targetId: string): string {
  const base = syncedDraftKey(scope, targetId);
  const scopeInfo = host.scopeForResource?.(targetId);
  if (!scopeInfo?.hostId) return base;
  return `${scopeInfo.hostId}:${scopeInfo.dataEpoch}:${base}`;
}

/** Bind only a version that this composer has seen. The Host consumes it with
 * the first accepted command. A delayed receipt must never look up a newer draft. */
export function prepareSyncedDraftSend(
  host: HostStore,
  scope: SyncedDraftScope,
  targetId: string,
  local: Parameters<typeof extractSyncableDraftPayload>[0],
  enabled: boolean,
): { syncedDraftRevision?: number } {
  if (!enabled) return {};
  const key = syncedDraftKey(scope, targetId);
  const lKey = draftLedgerKey(host, scope, targetId);
  cancelPendingPush(key);
  const current = host.getState().syncedDrafts?.[key];
  const ledger = getLedgerEntry(lKey);
  // The optimistic clear is not an independent user request to delete the draft.
  updateLedgerEntry(lKey, { lastPushedFingerprint: null, localDirty: false });
  if (!current || current.revision !== ledger.ackRevision) return {};
  if (computeDraftFingerprint(current) !== extractSyncableDraftPayload(local).fingerprint) return {};
  return { syncedDraftRevision: current.revision };
}

export interface UseSyncedDraftContinuityOptions {
  host: HostStore;
  scope: SyncedDraftScope;
  targetId: string | null | undefined;
  /** True when the owning Host connection is live. */
  live: boolean;
  /** True when this surface is interactive/editable (not archived, unavailable, subagent, or read-only). */
  canWrite: boolean;
  /** Current local draft text. */
  localText: string;
  /** Optional local draft materials (Conversation / NewAgent). */
  localMaterials?: readonly DraftMaterial[];
  /** Optional local attachment refs (Pet). */
  localAttachments?: readonly AttachmentRef[];
  /** Optional Pet active matterId. */
  matterId?: string | null;
  /** Called when user clicks Apply (empty local composer) or Replace (overwriting existing local content). */
  onApply: (draft: SyncedDraft, mode: "apply" | "replace") => void;
  /** Called when user clicks Append while local composer already has content. */
  onAppend: (draft: SyncedDraft) => void;
  /** Optional callback invoked after Discard succeeds, supplying a safe Undo function that restores the draft to Host. */
  onDiscarded?: (draft: SyncedDraft, undo: () => Promise<void>) => void;
  /** Optional error callback when Discard fails on network. */
  onDiscardError?: (err: unknown) => void;
}

export interface SyncedDraftContinuityState {
  /** Remote draft ready to show in `<SyncedDraftBanner>`, or null when suppressed/absent. */
  promptDraft: SyncedDraft | null;
  /** True when local composer already has text or materials alongside `promptDraft`. */
  hasLocalContent: boolean;
  /** True while a discard DELETE request is in flight. */
  discarding: boolean;
  apply: () => void;
  append: () => void;
  replace: () => void;
  discard: () => Promise<void>;
}

export function useSyncedDraftContinuity(opts: UseSyncedDraftContinuityOptions): SyncedDraftContinuityState {
  const {
    host,
    scope,
    targetId,
    live,
    canWrite,
    localText,
    localMaterials,
    localAttachments,
    matterId = null,
    onApply,
    onAppend,
    onDiscarded,
    onDiscardError,
  } = opts;
  const tabHidden = useTabHidden();
  const draftSyncEnabled = useUi((s) => s.prefs.draftSyncEnabled);
  const env = useDeviceEnvironment();
  const enabled = Boolean(draftSyncEnabled && targetId && canWrite);
  const active = enabled && !tabHidden;
  const key = targetId ? syncedDraftKey(scope, targetId) : null;
  const lKey = targetId ? draftLedgerKey(host, scope, targetId) : null;

  // Resolve device ID once on mount BEFORE reading `memoryLedger` so external `localStorage.clear()`
  // resets stale in-memory ledger entries without paying sync Web Storage IPC reads on every keystroke.
  const myDeviceId = useMemo(() => getContinuityDeviceId(), []);
  const remoteDraft = useSyncedDraft(scope, tabHidden ? null : targetId);
  const ledger = useSyncExternalStore(
    useCallback((cb) => (lKey && !tabHidden ? subscribeLedgerKey(lKey, cb) : () => {}), [lKey, tabHidden]),
    useCallback(() => (lKey && !tabHidden ? getLedgerEntry(lKey) : EMPTY_LEDGER_ENTRY), [lKey, tabHidden]),
    useCallback(() => EMPTY_LEDGER_ENTRY, []),
  );

  const [discarding, setDiscarding] = useState(false);

  const localPayload = useMemo(
    () =>
      tabHidden
        ? {
            text: "",
            attachments: [],
            snippets: [],
            captures: [],
            matterId: null,
            fingerprint: "",
            hasContent: Boolean(localText.trim() || localMaterials?.length || localAttachments?.length),
          }
        : extractSyncableDraftPayload({
            text: localText,
            ...(localMaterials ? { materials: localMaterials } : {}),
            ...(localAttachments ? { attachments: localAttachments } : {}),
            matterId,
          }),
    [localAttachments, localMaterials, localText, matterId, tabHidden],
  );

  const remoteFingerprint = useMemo(
    () => (!tabHidden && remoteDraft ? computeDraftFingerprint(remoteDraft) : null),
    [remoteDraft, tabHidden],
  );

  const promptDraft = useMemo<SyncedDraft | null>(() => {
    if (!active || !remoteDraft || !hasSyncedDraftContent(remoteDraft)) return null;
    if (remoteDraft.deviceId && remoteDraft.deviceId === myDeviceId) return null;
    if (remoteDraft.revision <= ledger.ackRevision) return null;
    if (remoteFingerprint === localPayload.fingerprint) return null;
    return remoteDraft;
  }, [active, ledger.ackRevision, localPayload.fingerprint, myDeviceId, remoteDraft, remoteFingerprint]);

  // Register global pagehide / visibilitychange / focus hooks while mounted.
  useEffect(() => attachHostLifecycle(host), [host]);

  // Fallback one-shot lookup only when the store has NOT yet received an authoritative snapshot
  // (snapshots already carry all visible `syncedDrafts`, and SSE pushes live updates thereafter).
  const fetchedTargetsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!active || !live || !targetId || !key) return;
    const st = host.getState();
    if (st.syncedDrafts?.[key] || st.syncedDraftsHydrated) return;
    if (fetchedTargetsRef.current.has(key)) return;
    const getDraft = host.client.getSyncedDraft;
    if (!getDraft) return;
    fetchedTargetsRef.current.add(key);
    const ac = new AbortController();
    let settled = false;
    void getDraft(scope, targetId, ac.signal)
      .then((found) => {
        if (ac.signal.aborted) return;
        settled = true;
        if (!found) return;
        host.setSyncedDraftState?.(scope, targetId, found);
      })
      .catch(() => {
        fetchedTargetsRef.current.delete(key);
      });
    return () => {
      ac.abort();
      if (!settled) fetchedTargetsRef.current.delete(key);
    };
  }, [active, host, key, live, scope, targetId]);

  // Keep latest values in refs for debounce flush and unmount cleanup.
  const latestRef = useRef({
    host,
    scope,
    targetId,
    key,
    lKey,
    enabled,
    live,
    payload: localPayload,
    env,
    promptDraft,
    remoteDraft,
  });
  latestRef.current = {
    host,
    scope,
    targetId,
    key,
    lKey,
    enabled,
    live,
    payload: localPayload,
    env,
    promptDraft,
    remoteDraft,
  };

  const executePush = useCallback((pushKey: string, snap: typeof latestRef.current) => {
    const pushTargetId = snap.targetId;
    if (!snap.enabled || !snap.live || !pushTargetId || !snap.lKey || snap.promptDraft) return;
    const saveDraft = snap.host.client.saveSyncedDraft;
    if (!saveDraft) return;
    if (!snap.payload.hasContent) return;
    const pushLedgerKey = snap.lKey;
    const curLedger = getLedgerEntry(pushLedgerKey);
    if (curLedger.lastPushedFingerprint === snap.payload.fingerprint && !curLedger.localDirty) return;
    if (inflightPushes.has(pushKey)) return;

    const info = resolveClientDeviceInfo(snap.env);
    const baseRevision = Math.max(curLedger.ackRevision, snap.remoteDraft?.revision ?? 0);
    const update: SyncedDraftUpdate = {
      text: snap.payload.text,
      attachments: snap.payload.attachments,
      snippets: snap.payload.snippets,
      captures: snap.payload.captures,
      matterId: snap.payload.matterId,
      deviceId: info.deviceId,
      deviceName: info.deviceName,
      devicePlatform: info.devicePlatform,
      baseRevision,
    };

    const pushEpoch = ledgerEpoch;
    const req = saveDraft(snap.scope, pushTargetId, update)
      .then((saved) => {
        if (pushEpoch !== ledgerEpoch) return;
        const currentLedger = getLedgerEntry(pushLedgerKey);
        if (!currentLedger.localDirty && !currentLedger.lastPushedFingerprint) return;
        if (saved.revision < currentLedger.ackRevision) return;
        const currentFp = latestRef.current.key === pushKey ? latestRef.current.payload.fingerprint : null;
        const stillSame = currentFp === snap.payload.fingerprint;
        updateLedgerEntry(pushLedgerKey, {
          ackRevision: Math.max(getLedgerEntry(pushLedgerKey).ackRevision, saved.revision),
          lastPushedFingerprint: snap.payload.fingerprint,
          localDirty: !stillSame && currentFp !== null,
        });
        snap.host.setSyncedDraftState?.(snap.scope, pushTargetId, saved);
      })
      .catch((err: unknown) => {
        if (pushEpoch !== ledgerEpoch) return;
        if (err instanceof DraftConflictError && err.current) {
          snap.host.setSyncedDraftState?.(snap.scope, pushTargetId, err.current);
        }
        // Leave localDirty intact on transient failure so reconnect/next edit retries cleanly.
      })
      .finally(() => {
        if (inflightPushes.get(pushKey) === req) inflightPushes.delete(pushKey);
      });
    inflightPushes.set(pushKey, req);
  }, []);

  // Track user edits cleanly across target changes, offline periods, reconnects, and clear-to-empty.
  const prevFingerprintRef = useRef<{ key: string | null; fp: string }>({
    key,
    fp: localPayload.fingerprint,
  });

  useEffect(() => {
    if (tabHidden) return;
    if (!key || !lKey || !targetId) {
      prevFingerprintRef.current = { key: null, fp: localPayload.fingerprint };
      return;
    }

    const prev = prevFingerprintRef.current;
    const isTargetSwitch = prev.key !== key;
    const contentChanged = !isTargetSwitch && prev.fp !== localPayload.fingerprint;
    prevFingerprintRef.current = { key, fp: localPayload.fingerprint };

    if (!enabled) {
      cancelPendingPush(key);
      return;
    }

    const curLedger = getLedgerEntry(lKey);

    // Retyping the same message after submission creates a fresh draft. Its old
    // revision may still be visible until the command completes.
    const isNewInput =
      curLedger.lastPushedFingerprint === null &&
      curLedger.ackRevision === remoteDraft?.revision &&
      (contentChanged || curLedger.localDirty);
    if (remoteDraft && remoteFingerprint === localPayload.fingerprint && !isNewInput) {
      if (curLedger.ackRevision < remoteDraft.revision || curLedger.localDirty) {
        updateLedgerEntry(lKey, {
          ackRevision: Math.max(curLedger.ackRevision, remoteDraft.revision),
          lastPushedFingerprint: localPayload.fingerprint,
          localDirty: false,
        });
      }
      cancelPendingPush(key);
      return;
    }

    // Never stomp an unresolved remote draft from another device while the banner is still open.
    if (promptDraft) {
      cancelPendingPush(key);
      if (contentChanged && localPayload.hasContent) {
        updateLedgerEntry(lKey, { localDirty: true });
      }
      return;
    }

    // Empty local draft: only delete the Host synced draft when the user actually cleared non-empty content
    // in this composer (or flushes a previously recorded offline clear on reconnect).
    // Never delete a Host synced draft merely because a fresh blank New Agent tab mounted on the same device.
    if (!localPayload.hasContent) {
      cancelPendingPush(key);
      const revision = curLedger.ackRevision;
      const shouldDelete = curLedger.lastPushedFingerprint !== null && revision > 0;
      if ((contentChanged || curLedger.localDirty) && shouldDelete && live && host.client.deleteSyncedDraft) {
        updateLedgerEntry(lKey, { lastPushedFingerprint: null, localDirty: false });
        void host.client
          .deleteSyncedDraft(scope, targetId, "cleared", revision)
          .then(({ removed }) => {
            if (removed) host.setSyncedDraftState?.(scope, targetId, null, revision);
            else void host.refreshSyncedDrafts?.();
          })
          .catch(() => {});
      } else if (contentChanged && curLedger.localDirty !== shouldDelete) {
        updateLedgerEntry(lKey, { localDirty: shouldDelete });
      }
      return;
    }

    // Non-empty local draft: mark dirty on real edit; push if dirty (including offline->online reconnect).
    let needsPush = false;
    if (contentChanged) {
      if (!curLedger.localDirty) updateLedgerEntry(lKey, { localDirty: true });
      needsPush = true;
    } else if (curLedger.localDirty && curLedger.lastPushedFingerprint !== localPayload.fingerprint) {
      needsPush = true;
    }

    if (!needsPush || !live || !host.client.saveSyncedDraft) return;

    cancelPendingPush(key);
    const snapForTimer = latestRef.current;
    const flush = () => {
      pendingPushes.delete(key);
      const cur = latestRef.current;
      executePush(key, cur.key === key ? cur : snapForTimer);
    };
    const timer = setTimeout(flush, DRAFT_SYNC_DEBOUNCE_MS);
    pendingPushes.set(key, { timer, flush });
  }, [
    enabled,
    executePush,
    host,
    key,
    lKey,
    live,
    localPayload,
    promptDraft,
    remoteDraft,
    remoteFingerprint,
    scope,
    tabHidden,
    targetId,
  ]);

  // Flush pending debounced sync when switching targets or unmounting so drafts typed < 1.2s ago are never dropped.
  useEffect(() => {
    const activeKey = key;
    return () => {
      if (!activeKey) return;
      const pending = pendingPushes.get(activeKey);
      if (pending) {
        if (pending.timer !== null) clearTimeout(pending.timer);
        pending.flush();
      }
    };
  }, [key]);

  const apply = useCallback(() => {
    if (!promptDraft || !key || !lKey) return;
    cancelPendingPush(key);
    const fp = computeDraftFingerprint(promptDraft);
    updateLedgerEntry(lKey, {
      ackRevision: Math.max(getLedgerEntry(lKey).ackRevision, promptDraft.revision),
      lastPushedFingerprint: fp,
      localDirty: false,
    });
    onApply(promptDraft, "apply");
  }, [key, lKey, onApply, promptDraft]);

  const replace = useCallback(() => {
    if (!promptDraft || !key || !lKey) return;
    cancelPendingPush(key);
    const fp = computeDraftFingerprint(promptDraft);
    updateLedgerEntry(lKey, {
      ackRevision: Math.max(getLedgerEntry(lKey).ackRevision, promptDraft.revision),
      lastPushedFingerprint: fp,
      localDirty: false,
    });
    onApply(promptDraft, "replace");
  }, [key, lKey, onApply, promptDraft]);

  const append = useCallback(() => {
    if (!promptDraft || !key || !lKey) return;
    cancelPendingPush(key);
    updateLedgerEntry(lKey, {
      ackRevision: Math.max(getLedgerEntry(lKey).ackRevision, promptDraft.revision),
      localDirty: true,
    });
    onAppend(promptDraft);
  }, [key, lKey, onAppend, promptDraft]);

  const discard = useCallback(async () => {
    if (!promptDraft || !key || !lKey || !targetId || discarding) return;
    cancelPendingPush(key);
    setDiscarding(true);
    const snapshot = promptDraft;
    const rev = snapshot.revision;
    try {
      if (!host.client.deleteSyncedDraft) return;
      const { removed } = await host.client.deleteSyncedDraft(scope, targetId, "discarded", rev);
      if (!removed) {
        void host.refreshSyncedDrafts?.();
        return;
      }
      host.setSyncedDraftState?.(scope, targetId, null, rev);
      if (getLedgerEntry(lKey).ackRevision <= rev) {
        updateLedgerEntry(lKey, { ackRevision: rev, lastPushedFingerprint: null });
      }
      onDiscarded?.(snapshot, async () => {
        if (!host.client.saveSyncedDraft) return;
        try {
          const restored = await host.client.saveSyncedDraft(scope, targetId, {
            text: snapshot.text,
            attachments: snapshot.attachments,
            snippets: snapshot.snippets,
            captures: snapshot.captures,
            matterId: snapshot.matterId,
            deviceId: snapshot.deviceId,
            deviceName: snapshot.deviceName,
            devicePlatform: snapshot.devicePlatform,
            baseRevision: rev,
          });
          if (getLedgerEntry(lKey).ackRevision >= restored.revision) {
            updateLedgerEntry(lKey, { ackRevision: Math.max(0, restored.revision - 1) });
          }
          host.setSyncedDraftState?.(scope, targetId, restored);
        } catch (err) {
          if (err instanceof DraftConflictError && err.current) {
            host.setSyncedDraftState?.(scope, targetId, err.current);
          }
        }
      });
    } catch (err) {
      onDiscardError?.(err);
    } finally {
      setDiscarding(false);
    }
  }, [discarding, host, key, lKey, onDiscardError, onDiscarded, promptDraft, scope, targetId]);

  return {
    promptDraft,
    hasLocalContent: localPayload.hasContent,
    discarding,
    apply,
    append,
    replace,
    discard,
  };
}
