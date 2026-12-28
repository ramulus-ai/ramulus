// Native Push Notifications bridge for @ramulus/mobile (APNs / FCM via @capacitor/push-notifications).
// Requests permission, registers device tokens with every connected remote Host, and routes notification taps
// directly into Ramulus's mobile deep-link router.

import { HostRequestError, type HostSourceSummary } from "@ramulus/client";
import {
  NotificationPushTarget,
  type NotificationPushTarget as NotificationPushTargetValue,
  type PushPlatform,
  PushTokenRegistration,
  parseRamulusUri,
} from "@ramulus/core";
import { createMobileDeepLink, isMobileDeepLinkForDistribution } from "./build-metadata.ts";

interface PushPluginListenerHandle {
  remove(): Promise<void> | void;
}

type PushListenerResult = PushPluginListenerHandle | Promise<PushPluginListenerHandle>;

export interface PushNotificationSchema {
  id?: string;
  title?: string;
  body?: string;
  data?: Record<string, unknown>;
}

export interface PushNotificationActionPerformed {
  actionId?: string;
  inputValue?: string;
  notification?: PushNotificationSchema;
}

export interface CapacitorPushNotificationsPlugin {
  checkPermissions?(): Promise<{ receive?: string } | null | undefined>;
  requestPermissions?(): Promise<{ receive?: string } | null | undefined>;
  register?(): Promise<void>;
  addListener?(eventName: "registration", listenerFunc: (token: { value: string }) => void): PushListenerResult;
  addListener?(eventName: "registrationError", listenerFunc: (error: unknown) => void): PushListenerResult;
  addListener?(
    eventName: "pushNotificationReceived",
    listenerFunc: (notification: PushNotificationSchema) => void,
  ): PushListenerResult;
  addListener?(
    eventName: "pushNotificationActionPerformed",
    listenerFunc: (action: PushNotificationActionPerformed) => void,
  ): PushListenerResult;
}

export interface PushRegistrableHostClient {
  registerPushToken?: (input: PushTokenRegistration, signal?: AbortSignal) => Promise<unknown>;
  unregisterPushToken?: (token: string, signal?: AbortSignal) => Promise<unknown>;
}

type PushTarget = { hostKey: string; client: PushRegistrableHostClient | undefined };

interface ConnectedPushHosts {
  (onReconnecting?: (hostKey: string, client: PushRegistrableHostClient) => void): PushTarget[];
  /** Defer the first Host registration until syncPreferences supplies the device settings. */
  waitForPreferences?: boolean;
  /** All paired authorities in the latest directory snapshot, including offline and disabled Hosts. */
  authorities?: ReadonlyMap<string, string>;
}

export interface MobilePushBridgeOptions {
  /** Returns live targets. A temporarily disconnected client can retain its registration and retry deadline. */
  getConnectedHosts?: ConnectedPushHosts;
  /** Invoked when tapping a push notification yields a Ramulus deep link URL. */
  onDeepLink?: (url: string) => void;
  /** Invoked when a push notification arrives while the app is in the foreground. */
  onForegroundNotification?: (notification: PushNotificationSchema) => void;
  /** Invoked whenever APNs/FCM returns or refreshes the native push token. */
  onToken?: (token: string, platform: PushPlatform) => void;
  /** Invoked if native registration fails. */
  onRegistrationError?: (error: unknown) => void;
  /** Override detected platform (`ios` | `android`); defaults to Capacitor platform / UA detection. */
  platform?: PushPlatform;
  /** Override device label sent with push token registration. */
  deviceLabel?: string;
  /** Whether to request permission when the first push-capable Host connects (default: `true`). */
  requestPermission?: boolean;
}

export interface MobilePushBridge {
  /** Registers the captured push token (if any) with every connected remote Host not yet synced. */
  syncHosts(): Promise<void>;
  /** Updates device push routing preferences (locale, muted events/kinds, DND, quiet hours) and syncs to connected Hosts. */
  syncPreferences(
    prefs: Pick<PushTokenRegistration, "locale" | "mutedEvents" | "mutedKinds" | "dndUntil" | "quietHours">,
  ): Promise<void>;
  /** Returns the currently captured APNs/FCM token, or `null` if unavailable/unregistered. */
  getToken(): string | null;
  /** Returns the resolved native push platform (`ios` | `android`). */
  getPlatform(): PushPlatform;
  /** Returns `true` when `@capacitor/push-notifications` is available on the bridge. */
  isSupported(): boolean;
  /** Removes all native listeners and stops syncing. */
  dispose(): void;
}

interface PushCapacitorBridgeGlobal {
  Capacitor?: {
    getPlatform?: () => string;
    Plugins?: {
      PushNotifications?: CapacitorPushNotificationsPlugin;
    };
  };
}

export const MOBILE_PUSH_RECEIVED_EVENT = "ramulus:push-received";

function getBridgedPushPlugin(): CapacitorPushNotificationsPlugin | null {
  const plugin = (globalThis as PushCapacitorBridgeGlobal).Capacitor?.Plugins?.PushNotifications;
  return plugin && typeof plugin === "object" ? plugin : null;
}

async function resolvePushPlugin(): Promise<CapacitorPushNotificationsPlugin | null> {
  // Only activate when native APNs/FCM plugin is actually registered on Capacitor.Plugins
  // (e.g. skipped cleanly on web and on Android builds without Firebase google-services.json).
  return getBridgedPushPlugin();
}

/** Resolves the push platform (`ios` | `android`) from Capacitor runtime metadata or user agent. */
export function detectPushPlatform(): PushPlatform {
  const capPlatform = (globalThis as PushCapacitorBridgeGlobal).Capacitor?.getPlatform?.()?.toLowerCase();
  if (capPlatform === "ios") return "ios";
  if (capPlatform === "android") return "android";
  const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
  if (/android/i.test(ua)) return "android";
  return "ios";
}

/** Derives a concise human-readable device label (capped at 120 chars) for remote Host push registration. */
export function resolveMobileDeviceLabel(platform: PushPlatform = detectPushPlatform()): string {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
  let label: string;
  if (platform === "ios") {
    if (/ipad/i.test(ua)) label = "Ramulus iPad";
    else if (/iphone/i.test(ua)) label = "Ramulus iPhone";
    else label = "Ramulus iOS";
  } else {
    label = "Ramulus Android";
  }
  return label.slice(0, 120);
}

function readStringField(data: Record<string, unknown>, keys: readonly string[]): string {
  for (const key of keys) {
    const raw = data[key];
    if (typeof raw === "string" && raw.trim()) {
      return raw.trim();
    }
  }
  return "";
}

function isExternalPushLink(candidate: string): boolean {
  if (/^ramulus-invite:[A-Za-z0-9_-]{1,12000}$/.test(candidate)) return true;
  try {
    const parsed = new URL(candidate);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

function pushTargetCategoryMatches(target: NotificationPushTargetValue, category: unknown): boolean {
  if (category === undefined) return true;
  switch (target.kind) {
    case "agent":
      return category === "approval" || category === "question" || category === "task";
    case "companion":
      return category === "companion";
    case "plan":
      return category === "plan";
  }
}

function targetDeepLink(target: NotificationPushTargetValue, distribution: string | undefined): string {
  switch (target.kind) {
    case "agent":
      return createMobileDeepLink(
        `agent/${encodeURIComponent(target.hostId)}/${encodeURIComponent(target.agentId)}`,
        distribution,
      );
    case "companion":
      return createMobileDeepLink(
        `companion/${encodeURIComponent(target.hostId)}/${encodeURIComponent(target.companionId)}`,
        distribution,
      );
    case "plan":
      return target.agentId
        ? createMobileDeepLink(
            `agent/${encodeURIComponent(target.hostId)}/${encodeURIComponent(target.agentId)}`,
            distribution,
          )
        : createMobileDeepLink(`plans/${encodeURIComponent(target.scheduleId)}`, distribution);
  }
}

function payloadMatchesTarget(data: Record<string, unknown>, target: NotificationPushTargetValue): boolean {
  const hostId = readStringField(data, ["hostId", "host_id"]);
  const legacyId = readStringField(data, ["agentId", "agent_id"]);
  if (hostId !== target.hostId) return false;
  switch (target.kind) {
    case "agent":
      return legacyId === target.agentId && pushTargetCategoryMatches(target, data.category);
    case "companion":
      return legacyId === target.companionId && pushTargetCategoryMatches(target, data.category);
    case "plan":
      return legacyId === target.scheduleId && pushTargetCategoryMatches(target, data.category);
  }
}

function deepLinkMatchesTarget(candidate: string, target: NotificationPushTargetValue): boolean {
  if (!/^ramulus(?:-nightly)?:\/\//i.test(candidate)) return false;
  const canonical = candidate.replace(/^[^:]+:/i, "ramulus:");
  const parsed = parseRamulusUri(canonical);
  if (!parsed) return false;
  switch (target.kind) {
    case "agent":
      return parsed.kind === "agent" && parsed.hostId === target.hostId && parsed.agentId === target.agentId;
    case "companion":
      return (
        parsed.kind === "companion" && parsed.hostId === target.hostId && parsed.companionId === target.companionId
      );
    case "plan":
      return target.agentId
        ? parsed.kind === "agent" && parsed.hostId === target.hostId && parsed.agentId === target.agentId
        : parsed.kind === "plan" && parsed.scheduleId === target.scheduleId;
  }
}

function readLegacyPushTarget(data: Record<string, unknown>, direct: string): NotificationPushTargetValue | null {
  if (!/^ramulus(?:-nightly)?:\/\//i.test(direct)) return null;
  const hostId = readStringField(data, ["hostId", "host_id"]);
  const legacyId = readStringField(data, ["agentId", "agent_id"]);
  if (!hostId || !legacyId) return null;
  const parsed = parseRamulusUri(direct.replace(/^[^:]+:/i, "ramulus:"));
  const parsedHostId = parsed && "hostId" in parsed ? parsed.hostId : undefined;
  if (!parsed || (parsedHostId !== undefined && parsedHostId !== hostId)) return null;

  let candidate: unknown;
  switch (parsed.kind) {
    case "agent":
      if (parsed.agentId !== legacyId && data.category !== "plan") return null;
      candidate =
        data.category === "plan"
          ? { kind: "plan", hostId, scheduleId: legacyId, agentId: parsed.agentId }
          : { kind: "agent", hostId, agentId: parsed.agentId };
      break;
    case "companion":
      if (parsed.companionId !== legacyId) return null;
      candidate = { kind: "companion", hostId, companionId: parsed.companionId };
      break;
    case "plan":
      if (parsed.scheduleId !== legacyId) return null;
      candidate = { kind: "plan", hostId, scheduleId: parsed.scheduleId };
      break;
    default:
      return null;
  }
  const target = NotificationPushTarget.safeParse(candidate);
  return target.success && pushTargetCategoryMatches(target.data, data.category) ? target.data : null;
}

function legacyPayloadConflictsWithDeepLink(data: Record<string, unknown>, direct: string): boolean {
  if (data.category === undefined) return false;
  const parsed = parseRamulusUri(direct.replace(/^[^:]+:/i, "ramulus:"));
  if (!parsed || (parsed.kind !== "agent" && parsed.kind !== "companion" && parsed.kind !== "plan")) return false;

  const hostId = readStringField(data, ["hostId", "host_id"]);
  const parsedHostId = "hostId" in parsed ? parsed.hostId : undefined;
  if (hostId && parsedHostId && hostId !== parsedHostId) return true;

  const fieldMatches = (keys: readonly string[], expected: string): boolean =>
    keys.every((key) => !Object.hasOwn(data, key) || (typeof data[key] === "string" && data[key] === expected));

  switch (parsed.kind) {
    case "agent":
      if (data.category !== undefined && !["approval", "question", "task", "plan"].includes(data.category as string)) {
        return true;
      }
      return data.category === "plan" ? false : !fieldMatches(["agentId", "agent_id"], parsed.agentId);
    case "companion":
      if (data.category !== undefined && data.category !== "companion") return true;
      return (
        !fieldMatches(["agentId", "agent_id"], parsed.companionId) ||
        !fieldMatches(["companionId", "companion_id"], parsed.companionId)
      );
    case "plan":
      if (data.category !== "plan" || !parsed.scheduleId) return true;
      return (
        !fieldMatches(["agentId", "agent_id"], parsed.scheduleId) ||
        !fieldMatches(["scheduleId", "schedule_id"], parsed.scheduleId)
      );
    default:
      return false;
  }
}

function readLegacyPushTargetFromFields(data: Record<string, unknown>): NotificationPushTargetValue | null {
  const hostId = readStringField(data, ["hostId", "host_id"]);
  const agentId = readStringField(data, ["agentId", "agent_id"]);
  const companionId = readStringField(data, ["companionId", "companion_id"]);
  const scheduleId = readStringField(data, ["scheduleId", "schedule_id"]);
  let candidate: unknown;

  switch (data.category) {
    case "companion":
      candidate =
        hostId && (companionId || agentId) ? { kind: "companion", hostId, companionId: companionId || agentId } : null;
      break;
    case "plan":
      candidate =
        hostId && (scheduleId || agentId) ? { kind: "plan", hostId, scheduleId: scheduleId || agentId } : null;
      break;
    case "approval":
    case "question":
    case "task":
      candidate = hostId && agentId ? { kind: "agent", hostId, agentId } : null;
      break;
    default:
      candidate =
        hostId && agentId
          ? { kind: "agent", hostId, agentId }
          : companionId && hostId
            ? { kind: "companion", hostId, companionId }
            : scheduleId && hostId
              ? { kind: "plan", hostId, scheduleId }
              : null;
  }

  const target = NotificationPushTarget.safeParse(candidate);
  return target.success && pushTargetCategoryMatches(target.data, data.category) ? target.data : null;
}

const SAFE_LEGACY_PUSH_ID = /^[A-Za-z0-9_][A-Za-z0-9._~-]{0,127}$/;

function legacyLinkWithoutHost(
  data: Record<string, unknown>,
  direct: string,
  distribution: string | undefined,
): string | null {
  if (readStringField(data, ["hostId", "host_id"])) return null;
  const legacyId = readStringField(data, ["agentId", "agent_id"]);
  if (!SAFE_LEGACY_PUSH_ID.test(legacyId)) return null;
  const parsed = parseRamulusUri(direct.replace(/^[^:]+:/i, "ramulus:"));
  if (!parsed) return null;

  let path: string | null = null;
  switch (parsed.kind) {
    case "agent": {
      const hostId = parsed.hostId;
      const routeId = parsed.agentId;
      if (!SAFE_LEGACY_PUSH_ID.test(routeId) || (hostId && !SAFE_LEGACY_PUSH_ID.test(hostId))) return null;
      if (data.category === "plan") {
        path = `agent/${hostId ? `${encodeURIComponent(hostId)}/` : ""}${encodeURIComponent(routeId)}`;
      } else if (
        legacyId === routeId &&
        (data.category === undefined ||
          data.category === "approval" ||
          data.category === "question" ||
          data.category === "task")
      ) {
        path = `agent/${hostId ? `${encodeURIComponent(hostId)}/` : ""}${encodeURIComponent(routeId)}`;
      }
      break;
    }
    case "companion":
      if (
        legacyId === parsed.companionId &&
        SAFE_LEGACY_PUSH_ID.test(parsed.companionId) &&
        (data.category === undefined || data.category === "companion")
      ) {
        path = `companion/${parsed.hostId ? `${encodeURIComponent(parsed.hostId)}/` : ""}${encodeURIComponent(parsed.companionId)}`;
      }
      break;
    case "plan":
      if (
        legacyId === parsed.scheduleId &&
        SAFE_LEGACY_PUSH_ID.test(parsed.scheduleId) &&
        (data.category === undefined || data.category === "plan")
      ) {
        path = `plans/${encodeURIComponent(parsed.scheduleId)}`;
      }
      break;
    default:
      path = null;
  }
  return path ? createMobileDeepLink(path, distribution) : null;
}

function legacyFieldsDeepLink(data: Record<string, unknown>, distribution: string | undefined): string | null {
  const hostId = readStringField(data, ["hostId", "host_id"]);
  const agentId = readStringField(data, ["agentId", "agent_id"]);
  const companionId = readStringField(data, ["companionId", "companion_id"]);
  const scheduleId = readStringField(data, ["scheduleId", "schedule_id"]);
  const validId = (id: string) => SAFE_LEGACY_PUSH_ID.test(id);
  if (hostId && !validId(hostId)) return null;
  const hostSegment = hostId ? `${encodeURIComponent(hostId)}/` : "";
  let path: string | null = null;

  switch (data.category) {
    case "companion": {
      const id = companionId || agentId;
      if (id && validId(id)) path = `companion/${hostSegment}${encodeURIComponent(id)}`;
      break;
    }
    case "plan": {
      const id = scheduleId || agentId;
      if (id && validId(id)) path = `plans/${encodeURIComponent(id)}`;
      break;
    }
    case "approval":
    case "question":
    case "task":
      if (agentId && validId(agentId)) path = `agent/${hostSegment}${encodeURIComponent(agentId)}`;
      break;
    default:
      if (hostId && agentId && validId(hostId) && validId(agentId)) {
        path = `agent/${encodeURIComponent(hostId)}/${encodeURIComponent(agentId)}`;
      } else if (agentId && validId(agentId)) {
        path = `agent/${encodeURIComponent(agentId)}`;
      } else if (hostId && companionId && validId(hostId) && validId(companionId)) {
        path = `companion/${encodeURIComponent(hostId)}/${encodeURIComponent(companionId)}`;
      } else if (companionId && validId(companionId)) {
        path = `companion/${encodeURIComponent(companionId)}`;
      } else if (scheduleId && validId(scheduleId)) {
        path = `plans/${encodeURIComponent(scheduleId)}`;
      } else if (hostId && validId(hostId)) {
        path = `host/${encodeURIComponent(hostId)}`;
      }
  }

  return path ? createMobileDeepLink(path, distribution) : null;
}

/**
 * Resolves Host-generated Agent, Companion, and Plan targets into this installation's URL scheme.
 * Accepts channel-neutral targets and legacy Host payloads, while preserving external URLs and
 * refusing to translate OAuth or unsupported system links across app schemes.
 */
export function extractPushNotificationDeepLink(
  action: PushNotificationActionPerformed | null | undefined,
  distribution: string | undefined = import.meta.env.VITE_RAMULUS_DISTRIBUTION,
): string | null {
  const data = action?.notification?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;

  const direct = readStringField(data, ["deepLink", "deep_link", "url"]);
  if (Object.hasOwn(data, "target")) {
    const parsedTarget = NotificationPushTarget.safeParse(data.target);
    if (!parsedTarget.success || !payloadMatchesTarget(data, parsedTarget.data)) return null;
    if (direct && !deepLinkMatchesTarget(direct, parsedTarget.data)) return null;
    return targetDeepLink(parsedTarget.data, distribution);
  }

  if (direct && isExternalPushLink(direct)) return direct;
  if (direct && /^ramulus(?:-nightly)?:\/\//i.test(direct)) {
    const target = readLegacyPushTarget(data, direct);
    if (target) return targetDeepLink(target, distribution);
    const unscopedTargetLink = legacyLinkWithoutHost(data, direct, distribution);
    if (unscopedTargetLink) return unscopedTargetLink;
    if (legacyPayloadConflictsWithDeepLink(data, direct)) return null;

    return isMobileDeepLinkForDistribution(direct, distribution) ? direct : null;
  }
  if (direct) return null;

  const target = readLegacyPushTargetFromFields(data);
  return target ? targetDeepLink(target, distribution) : legacyFieldsDeepLink(data, distribution);
}

/** Creates a connected-Host selector backed by a mobile `HostDirectory` store. */
export function createHostDirectoryPushTargets(store: {
  getState(): {
    hostSources?: (Pick<HostSourceSummary, "key" | "connection" | "local" | "enabled"> &
      Partial<Pick<HostSourceSummary, "reference" | "publicKey">>)[];
  };
  directory: { clientForHost?(key: string): PushRegistrableHostClient | undefined };
}): ConnectedPushHosts {
  const authorities = new Map<string, string>();
  const select: ConnectedPushHosts = (onReconnecting) => {
    const sources = store.getState().hostSources ?? [];
    const targets: PushTarget[] = [];
    authorities.clear();
    for (const source of sources) {
      if (source.local || source.connection === "unauthorized") continue;
      // The SDK reference binds Host ID, data epoch and device grant. A Host key alone can be re-paired.
      if (source.reference) authorities.set(source.key, JSON.stringify([source.publicKey, source.reference]));
      if (!source.enabled) continue;
      const client = store.directory.clientForHost?.(source.key);
      if (source.connection === "live") targets.push({ hostKey: source.key, client });
      else if (client && (source.connection === "connecting" || source.connection === "reconnecting")) {
        onReconnecting?.(source.key, client);
      }
    }
    return targets;
  };
  // The Workbench supplies saved preferences after the first live connection.
  // An earlier POST would clear existing mutes and DND on the Host.
  select.waitForPreferences = true;
  select.authorities = authorities;
  return select;
}

// Capacitor isolates WebView storage per installation. Keep only confirmed rows,
// including the previous token until its DELETE succeeds, across cold starts.
function createPushReceipts(platform: PushPlatform) {
  const storageKey = `ramulus.mobile.push.v1.${platform}`;
  const rows = new Map<string, { authority: string; tokens: Set<string> }>();
  let loaded = false;

  function load() {
    loaded = true;
    try {
      const saved: unknown = JSON.parse(globalThis.localStorage.getItem(storageKey) ?? "[]");
      if (!Array.isArray(saved)) return;
      for (const record of saved) {
        if (!Array.isArray(record)) continue;
        const [key, authority, ...values] = record;
        if (typeof key !== "string" || typeof authority !== "string") continue;
        const tokens = new Set<string>();
        for (const value of values) {
          const token = PushTokenRegistration.shape.token.safeParse(value);
          if (token.success) tokens.add(token.data);
        }
        rows.set(key, { authority, tokens });
      }
    } catch {
      // An unavailable or malformed cache cannot establish ownership.
    }
  }

  function save() {
    try {
      const records: string[][] = [];
      for (const [key, row] of rows) {
        if (row.tokens.size) records.push([key, row.authority, ...row.tokens]);
      }
      if (records.length) globalThis.localStorage.setItem(storageKey, JSON.stringify(records));
      else globalThis.localStorage.removeItem(storageKey);
    } catch {
      // Storage restrictions must not block registration or in-memory cleanup.
    }
  }

  function reconcile(authorities: ReadonlyMap<string, string>) {
    if (!loaded) load();
    // Replacing the set also invalidates pending work, even if the same key
    // and client are presented again after revocation.
    let changed = false;
    for (const [key, row] of rows) {
      if (row.authority === authorities.get(key)) continue;
      rows.delete(key);
      if (row.tokens.size) changed = true;
    }
    if (changed) save();
    for (const [key, authority] of authorities) {
      if (!rows.has(key)) rows.set(key, { authority, tokens: new Set() });
    }
  }

  return { reconcile, save, confirmed: (key: string) => rows.get(key)?.tokens };
}

/**
 * Installs the native Capacitor Push Notifications bridge.
 * Probes `Capacitor.Plugins.PushNotifications` gracefully, requests permission, registers with APNs/FCM,
 * syncs the device token to every connected remote Host via optional `client.registerPushToken?.(...)`,
 * and routes notification taps straight into the deep-link router.
 */
export function installMobilePushBridge(options: MobilePushBridgeOptions = {}): MobilePushBridge {
  const platform = options.platform ?? detectPushPlatform();
  const deviceLabel = (options.deviceLabel ?? resolveMobileDeviceLabel(platform)).trim().slice(0, 120);
  const requestPermission = options.requestPermission ?? true;

  let disposed = false;
  let requestRegistration: (() => Promise<void>) | undefined;
  let currentToken: string | null = null;
  let preferencesReady = !options.getConnectedHosts?.waitForPreferences;
  let currentPrefs: Pick<PushTokenRegistration, "locale" | "mutedEvents" | "mutedKinds" | "dndUntil" | "quietHours"> =
    {};
  let supported = Boolean(getBridgedPushPlugin());
  const handles: PushPluginListenerHandle[] = [];
  const receipts = createPushReceipts(platform);
  type TokenHistory = { tokens: Set<string>; confirmed: Set<string> | undefined };
  // A new client always starts unsynced. Confirmed rows establish cleanup
  // ownership only, never permission to skip a fresh POST or reuse a retry.
  type Registration = TokenHistory & {
    client: PushRegistrableHostClient;
    desired: string;
    synced: boolean;
    failures: number;
    retry?: ReturnType<typeof setTimeout>;
    request?: {
      controller: AbortController;
      fingerprint: string;
      removing: string | undefined;
      invalidated: boolean;
    };
  };
  const registrations = new Map<string, Registration>();
  // Uncertain POSTs stay with the client that made them, even while disabled.
  let tokensByClient = new WeakMap<PushRegistrableHostClient, Map<string, TokenHistory>>();

  function possibleTokens(key: string, client: PushRegistrableHostClient) {
    let hosts = tokensByClient.get(client);
    if (!hosts) {
      hosts = new Map();
      tokensByClient.set(client, hosts);
    }
    const confirmed = receipts.confirmed(key);
    let history = hosts.get(key);
    if (!history || history.confirmed !== confirmed) {
      // Older builds kept no durable receipts. A native callback cannot tie a
      // superseded token to this grant, and both Host push endpoints mutate rows.
      history = { tokens: new Set(confirmed), confirmed };
      hosts.set(key, history);
    }
    return history;
  }

  function staleToken(state: Registration) {
    if (!state.client.unregisterPushToken) return;
    for (const token of state.tokens) {
      if (token !== currentToken) return token;
    }
  }

  function cancelRetry(state: Registration) {
    if (state.retry !== undefined) clearTimeout(state.retry);
    delete state.retry;
  }

  function interrupt(state: Registration) {
    const request = state.request;
    if (!request) return;
    delete state.request;
    if (request.removing) state.tokens.add(request.removing);
    request.controller.abort();
  }

  function forget(key: string, state: Registration) {
    registrations.delete(key);
    cancelRetry(state);
    interrupt(state);
  }

  function scheduleRetry(key: string, state: Registration) {
    const delay = Math.min(60_000, 1000 * 2 ** Math.min(state.failures++, 6));
    state.retry = setTimeout(() => {
      delete state.retry;
      if (!disposed && registrations.get(key) === state) void syncHosts();
    }, delay);
  }

  async function send(key: string, state: Registration, input: PushTokenRegistration | string) {
    const removing = typeof input === "string";
    const token = removing ? input : input.token;
    const request = {
      controller: new AbortController(),
      fingerprint: state.desired,
      removing: removing ? token : undefined,
      invalidated: false,
    };
    state.request = request;
    // Take the token out before DELETE. A late POST can add it again while
    // DELETE is in flight, in which case its row needs another reconciliation.
    if (removing) state.tokens.delete(token);
    let outcome: "confirmed" | "rejected" | "unknown" = "unknown";
    try {
      const receipt = removing
        ? await state.client.unregisterPushToken?.(token, request.controller.signal)
        : await state.client.registerPushToken?.(input, request.controller.signal);
      outcome =
        receipt && typeof receipt === "object" && "ok" in receipt && receipt.ok === false ? "rejected" : "confirmed";
    } catch (error) {
      // Only the SDK's pre-execution rejections rule out a committed POST.
      if (
        error instanceof HostRequestError &&
        error.code !== "outcome_unknown" &&
        [400, 401, 403, 404, 409, 413, 422, 429].includes(error.status)
      ) {
        outcome = "rejected";
      }
    }
    if (disposed || state.confirmed !== receipts.confirmed(key)) return;
    // Remember an uncertain POST for cleanup, but only a confirmed replacement
    // can mark the current registration synced and allow stale token removal.
    if (outcome !== "rejected" && !removing && state.client.unregisterPushToken) {
      state.tokens.add(token);
      if (outcome === "confirmed" && state.confirmed && !state.confirmed.has(token)) {
        state.confirmed.add(token);
        receipts.save();
      }
    }
    const active = registrations.get(key);
    if (active !== state || state.request !== request) {
      // An interrupted request may still have committed. Never acknowledge the
      // new attempt with its receipt or replay it against a different grant.
      if (outcome === "rejected" || active?.client !== state.client || active.confirmed !== state.confirmed) return;
      if (token === currentToken) {
        if (!removing && request.fingerprint === buildFingerprint(token)) return;
        // A late DELETE or preference update can land after the current POST
        // committed but before its receipt arrives. Reassert the latest intent.
        if (active.synced) cancelRetry(active);
        active.synced = false;
        if (active.request) active.request.invalidated = true;
      }
      await syncHosts();
      return;
    }
    delete state.request;
    if (removing && outcome !== "confirmed") state.tokens.add(token);
    if (removing && outcome === "confirmed" && !state.tokens.has(token) && state.confirmed?.delete(token)) {
      receipts.save();
    }
    if (request.invalidated || state.desired !== request.fingerprint) {
      // Re-read live targets before draining the latest token and preferences.
      await syncHosts();
    } else if (outcome === "confirmed") {
      if (!removing) state.synced = true;
      state.failures = 0;
      if (!state.synced || staleToken(state)) await syncHosts();
    } else {
      scheduleRetry(key, state);
    }
  }

  const buildFingerprint = (token: string): string =>
    JSON.stringify([
      token,
      currentPrefs.locale ?? null,
      currentPrefs.mutedEvents ?? null,
      currentPrefs.mutedKinds ?? null,
      currentPrefs.dndUntil ?? null,
      currentPrefs.quietHours ?? null,
    ]);

  const track = (result: PushListenerResult | undefined) => {
    if (!result) return;
    void Promise.resolve(result)
      .then((handle) => {
        if (disposed) {
          void Promise.resolve(handle.remove()).catch(() => {});
        } else {
          handles.push(handle);
        }
      })
      .catch(() => {});
  };

  async function syncHosts(): Promise<void> {
    if (disposed || !options.getConnectedHosts) return;
    // Keep the original timer running through a connection flap. If it expires
    // offline, only the next live sync can send, using the latest fingerprint.
    const reconnecting = new Map<string, PushRegistrableHostClient>();
    const targets = options.getConnectedHosts((key, client) => reconnecting.set(key, client));
    if (supported && options.getConnectedHosts.authorities) receipts.reconcile(options.getConnectedHosts.authorities);
    if (requestRegistration && targets.some(({ client }) => typeof client?.registerPushToken === "function")) {
      const register = requestRegistration;
      requestRegistration = undefined;
      try {
        await register();
      } catch (error) {
        if (!disposed) options.onRegistrationError?.(error);
      }
      return;
    }
    if (!currentToken || !preferencesReady) return;
    const token = currentToken;
    const fingerprint = buildFingerprint(token);
    const active = new Map(targets.map(({ hostKey, client }) => [hostKey, client]));
    for (const [key, state] of registrations) {
      const client = active.get(key) ?? reconnecting.get(key);
      if (!client?.registerPushToken || state.client !== client || state.confirmed !== receipts.confirmed(key)) {
        forget(key, state);
      } else if (!active.has(key) && state.request) {
        // Retire the attempt before aborting. A transport can settle late or
        // ignore cancellation, and must never overwrite the next attempt.
        if (state.request.fingerprint === fingerprint) scheduleRetry(key, state);
        interrupt(state);
      }
    }

    const work: Promise<void>[] = [];
    for (const [key, client] of active) {
      if (typeof client?.registerPushToken !== "function") continue;
      let state = registrations.get(key);
      if (!state) {
        state = { client, ...possibleTokens(key, client), desired: fingerprint, synced: false, failures: 0 };
        registrations.set(key, state);
      } else if (state.desired !== fingerprint) {
        cancelRetry(state);
        state.desired = fingerprint;
        state.synced = false;
        state.failures = 0;
      }
      if (state.request || state.retry !== undefined) continue;
      if (state.synced) {
        const stale = staleToken(state);
        if (stale) work.push(send(key, state, stale));
      } else {
        work.push(send(key, state, { platform, token, ...(deviceLabel ? { deviceLabel } : {}), ...currentPrefs }));
      }
    }

    if (work.length > 0) {
      await Promise.all(work);
    }
  }

  async function syncPreferences(
    prefs: Pick<PushTokenRegistration, "locale" | "mutedEvents" | "mutedKinds" | "dndUntil" | "quietHours">,
  ): Promise<void> {
    if (disposed) return;
    currentPrefs = {
      ...(prefs.locale ? { locale: prefs.locale } : {}),
      ...(prefs.mutedEvents ? { mutedEvents: [...prefs.mutedEvents] } : {}),
      ...(prefs.mutedKinds ? { mutedKinds: [...prefs.mutedKinds] } : {}),
      ...(prefs.dndUntil !== undefined ? { dndUntil: prefs.dndUntil } : {}),
      ...(prefs.quietHours !== undefined
        ? { quietHours: prefs.quietHours ? { ...prefs.quietHours } : prefs.quietHours }
        : {}),
    };
    preferencesReady = true;
    await syncHosts();
  }

  void resolvePushPlugin().then(async (plugin) => {
    if (disposed || !plugin) return;
    supported = true;

    try {
      // Register listeners before `register()` so immediate APNs/FCM callbacks are never missed.
      if (plugin.addListener) {
        track(
          plugin.addListener("registration", (event) => {
            if (disposed) return;
            const token = typeof event?.value === "string" ? event.value.trim() : "";
            if (token.length < 8) return;
            const changed = token !== currentToken;
            currentToken = token;
            if (changed) {
              options.onToken?.(token, platform);
            }
            void syncHosts();
          }),
        );
        track(
          plugin.addListener("registrationError", (error) => {
            if (disposed) return;
            options.onRegistrationError?.(error);
          }),
        );
        track(
          plugin.addListener("pushNotificationReceived", (notification) => {
            if (disposed) return;
            options.onForegroundNotification?.(notification);
            if (typeof window !== "undefined") {
              window.dispatchEvent(
                new CustomEvent<PushNotificationSchema>(MOBILE_PUSH_RECEIVED_EVENT, { detail: notification }),
              );
            }
          }),
        );
        track(
          plugin.addListener("pushNotificationActionPerformed", (action) => {
            if (disposed) return;
            const deepLink = extractPushNotificationDeepLink(action);
            if (deepLink) {
              options.onDeepLink?.(deepLink);
            }
          }),
        );
      }

      const permissionState = (await plugin.checkPermissions?.())?.receive;
      if (disposed) return;
      if (permissionState === "granted") {
        await plugin.register?.();
      } else if (requestPermission && permissionState !== "denied" && plugin.requestPermissions) {
        requestRegistration = async () => {
          const result = await plugin.requestPermissions?.();
          if (!disposed && result?.receive === "granted") await plugin.register?.();
        };
        await syncHosts();
      }
    } catch (error) {
      if (!disposed) {
        options.onRegistrationError?.(error);
      }
    }
  });

  return {
    syncHosts,
    syncPreferences,
    getToken: () => currentToken,
    getPlatform: () => platform,
    isSupported: () => supported,
    dispose() {
      if (disposed) return;
      disposed = true;
      requestRegistration = undefined;
      currentToken = null;
      for (const [key, state] of registrations) forget(key, state);
      tokensByClient = new WeakMap();
      for (const handle of handles.splice(0)) {
        void Promise.resolve(handle.remove()).catch(() => {});
      }
    },
  };
}
