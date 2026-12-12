// Multi-device connectivity, visual remote routing, redacted push gateway,
// Web/H5 step-up elevation, and cross-device continuity contracts.
import { z } from "zod";
import { AttachmentRef } from "./agent-protocol.ts";
import { Id } from "./model.ts";
import { NotificationKind, NotificationLocale, QuietHoursSchedule } from "./notifications.ts";

export const RelayMode = z.enum(["off", "official", "self_hosted"]);
export type RelayMode = z.infer<typeof RelayMode>;

export const RemoteAccessConfig = z.object({
  lanEnabled: z.boolean(),
  lanOrigin: z.string().nullable(),
  tailscaleOrigin: z.string().nullable(),
  relayMode: RelayMode,
  relayUrl: z.string().nullable(),
  relayConfigured: z.boolean(),
  pushGatewayUrl: z.string().nullable(),
  pushEnabled: z.boolean(),
});
export type RemoteAccessConfig = z.infer<typeof RemoteAccessConfig>;

export const RemoteAccessConfigUpdate = z.object({
  lanEnabled: z.boolean().optional(),
  lanOrigin: z.string().trim().max(512).nullable().optional(),
  tailscaleOrigin: z.string().trim().max(512).nullable().optional(),
  relayMode: RelayMode.optional(),
  relayUrl: z.string().trim().max(512).nullable().optional(),
  relayRegistrationToken: z.string().trim().max(256).nullable().optional(),
  relayAccessToken: z.string().trim().max(256).nullable().optional(),
  pushGatewayUrl: z.string().trim().max(512).nullable().optional(),
  pushEnabled: z.boolean().optional(),
});
export type RemoteAccessConfigUpdate = z.infer<typeof RemoteAccessConfigUpdate>;

export const RelayProvisionInput = z.object({
  relayMode: z.enum(["official", "self_hosted"]),
  relayUrl: z.string().trim().max(512).nullable().optional(),
  enrollmentKey: z.string().trim().max(256).nullable().optional(),
});
export type RelayProvisionInput = z.infer<typeof RelayProvisionInput>;

export const TailscaleServeEnableInput = z.object({
  port: z.number().int().min(1).max(65535).optional(),
});
export type TailscaleServeEnableInput = z.infer<typeof TailscaleServeEnableInput>;

export const TailscaleDiscovery = z.object({
  installed: z.boolean(),
  running: z.boolean(),
  dnsName: z.string().nullable(),
  suggestedOrigin: z.string().nullable(),
  httpsServeActive: z.boolean(),
  /** Unused Tailscale Serve HTTPS port candidate when Tailscale is running without an active Serve route for this Host. */
  recommendedServePort: z.number().int().min(1).max(65535).nullable().optional(),
  /** Ready-to-run `tailscale serve` command when Tailscale is running without an active Serve route for this Host. */
  recommendedServeCommand: z.string().max(256).nullable().optional(),
});
export type TailscaleDiscovery = z.infer<typeof TailscaleDiscovery>;

export const LanHostInfo = z.object({
  listenHost: z.string(),
  port: z.number().int().nonnegative(),
  lanIps: z.array(z.string()),
  suggestedHttpUrls: z.array(z.string()),
  /** True when the Host is actively accepting TCP connections on non-loopback LAN interfaces. */
  lanActive: z.boolean().optional(),
});
export type LanHostInfo = z.infer<typeof LanHostInfo>;

export const RelayRuntimeState = z.enum(["off", "unconfigured", "connecting", "connected", "error"]);
export type RelayRuntimeState = z.infer<typeof RelayRuntimeState>;

export const RelayQuotaState = z.enum(["ok", "near_limit", "limited"]);
export type RelayQuotaState = z.infer<typeof RelayQuotaState>;

export const RelayRuntimeStatus = z.object({
  state: RelayRuntimeState,
  connected: z.boolean(),
  error: z.string().nullable(),
  hostId: z.string(),
  hostPublicKey: z.string().nullable(),
  /** Optional HTTPS URL serving the zero-install Web/H5 Relay client (e.g. `https://ramulus.app/invite`). */
  webAppUrl: z.string().nullable().optional(),
  /** Connected edge PoP / region advertised by the Relay (e.g. `HKG`, `SJC`, `self-hosted`). */
  edgeRegion: z.string().max(32).nullable().optional(),
  /** Edge round-trip latency observed from zero-wake ping/pong keepalives (ms). */
  edgeRttMs: z.number().int().nonnegative().nullable().optional(),
  /** Service tier advertised by the Relay (e.g. `free`, `pro`, `self_hosted`). */
  tier: z.string().max(32).nullable().optional(),
  /** Fair-use quota health advertised by the Relay. */
  quotaState: RelayQuotaState.nullable().optional(),
  /** Optional UTC epoch ms when a daily fair-use quota window resets. */
  quotaResetAt: z.number().int().nullable().optional(),
});
export type RelayRuntimeStatus = z.infer<typeof RelayRuntimeStatus>;

export const RemoteAccessStatus = z.object({
  config: RemoteAccessConfig,
  envLocked: z.object({
    lanOrigin: z.boolean(),
    tailscaleOrigin: z.boolean(),
    relay: z.boolean(),
  }),
  tailscale: TailscaleDiscovery,
  lan: LanHostInfo,
  relay: RelayRuntimeStatus.optional(),
  /** Whether the official managed Relay service is enabled/live on this Host. */
  officialRelayAvailable: z.boolean().optional(),
});
export type RemoteAccessStatus = z.infer<typeof RemoteAccessStatus>;

// ── Redacted Push Notifications (APNs / FCM via stateless Push Gateway) ──

export const PushPlatform = z.enum(["ios", "android"]);
export type PushPlatform = z.infer<typeof PushPlatform>;

export const PushEventKind = z.enum(["needs_approval", "needs_answer", "completed", "failed"]);
export type PushEventKind = z.infer<typeof PushEventKind>;

export const PushCategory = z.enum(["approval", "question", "task", "pet", "plan"]);
export type PushCategory = z.infer<typeof PushCategory>;

export const PushTokenRegistration = z.object({
  platform: PushPlatform,
  token: z.string().trim().min(8).max(512),
  deviceLabel: z.string().trim().max(120).optional(),
  mutedEvents: z.array(PushEventKind).max(4).optional(),
  mutedKinds: z.array(NotificationKind).max(16).optional(),
  locale: NotificationLocale.optional(),
  dndUntil: z.number().int().nullable().optional(),
  quietHours: QuietHoursSchedule.optional(),
});
export type PushTokenRegistration = z.infer<typeof PushTokenRegistration>;

/** Strict zero-content-leakage payload forwarded through the stateless Push Gateway. */
export const RedactedPushPayload = z.object({
  hostId: z.string().min(1).max(128),
  agentId: z.string().min(1).max(128),
  event: PushEventKind,
  title: z.string().min(1).max(80),
  body: z.string().min(1).max(140),
  deepLink: z.string().min(1).max(256),
  timestamp: z.number().int(),
  badge: z.number().int().nonnegative().max(9999).optional(),
  category: PushCategory.optional(),
});
export type RedactedPushPayload = z.infer<typeof RedactedPushPayload>;

// ── Cross-Device Continuity ──

export const SyncedDraftScope = z.enum(["agent", "new_agent", "pet"]);
export type SyncedDraftScope = z.infer<typeof SyncedDraftScope>;

export const SyncedDraftPlatform = z.enum(["desktop", "mobile", "web"]);
export type SyncedDraftPlatform = z.infer<typeof SyncedDraftPlatform>;

export const SyncedDraftDeleteReason = z.enum(["cleared", "discarded", "sent", "archived"]);
export type SyncedDraftDeleteReason = z.infer<typeof SyncedDraftDeleteReason>;

export const SyncedDraftSnippet = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(200),
  content: z.string().max(24_000),
  sourcePath: z.string().max(512).optional(),
  lineStart: z.number().int().positive().optional(),
  lineEnd: z.number().int().positive().optional(),
  lineCount: z.number().int().nonnegative(),
  collapsiblePaste: z.boolean().optional(),
});
export type SyncedDraftSnippet = z.infer<typeof SyncedDraftSnippet>;

export const SyncedDraftCapture = z.object({
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(200),
  url: z.string().max(2048).optional(),
  selector: z.string().max(512).optional(),
  note: z.string().max(4096).optional(),
  ref: AttachmentRef.optional(),
});
export type SyncedDraftCapture = z.infer<typeof SyncedDraftCapture>;

export const SyncedDraft = z.object({
  scope: SyncedDraftScope,
  targetId: Id,
  workspaceId: Id.nullable(),
  text: z.string().max(64_000),
  attachments: z.array(AttachmentRef).max(16).default([]),
  snippets: z.array(SyncedDraftSnippet).max(8).default([]),
  captures: z.array(SyncedDraftCapture).max(8).default([]),
  matterId: Id.nullable().default(null),
  revision: z.number().int().positive(),
  updatedAt: z.number().int(),
  deviceId: z.string().max(128).nullable(),
  deviceName: z.string().max(120).nullable(),
  devicePlatform: SyncedDraftPlatform.nullable(),
});
export type SyncedDraft = z.infer<typeof SyncedDraft>;

export const SyncedDraftUpdate = z.object({
  text: z.string().max(64_000),
  attachments: z.array(AttachmentRef).max(16).optional(),
  snippets: z.array(SyncedDraftSnippet).max(8).optional(),
  captures: z.array(SyncedDraftCapture).max(8).optional(),
  matterId: Id.nullable().optional(),
  deviceId: z.string().max(128).nullable().optional(),
  deviceName: z.string().trim().max(120).nullable().optional(),
  devicePlatform: SyncedDraftPlatform.nullable().optional(),
  baseRevision: z.number().int().nonnegative().optional(),
});
export type SyncedDraftUpdate = z.infer<typeof SyncedDraftUpdate>;

/** Ephemeral SSE event pushed when a cross-device synced draft is saved, cleared, discarded, sent, or archived. */
export const ContinuityDraftStreamEvent = z.object({
  type: z.literal("continuity.draft.updated"),
  scope: SyncedDraftScope,
  targetId: Id,
  workspaceId: Id.nullable(),
  draft: SyncedDraft.nullable(),
  /** The saved revision, or the exact revision removed by this event. */
  revision: z.number().int().positive(),
  reason: z.enum(["saved", "cleared", "discarded", "sent", "archived"]),
  at: z.number().int(),
});
export type ContinuityDraftStreamEvent = z.infer<typeof ContinuityDraftStreamEvent>;

export function syncedDraftKey(scope: SyncedDraftScope, targetId: string): string {
  return `${scope}:${targetId}`;
}

export function hasSyncedDraftContent(draft: {
  text: string;
  attachments?: readonly unknown[] | undefined;
  snippets?: readonly unknown[] | undefined;
  captures?: readonly unknown[] | undefined;
}): boolean {
  return (
    draft.text.trim().length > 0 ||
    (draft.attachments?.length ?? 0) > 0 ||
    (draft.snippets?.length ?? 0) > 0 ||
    (draft.captures?.length ?? 0) > 0
  );
}

export const ReadAnchor = z.object({
  agentId: Id,
  lastReadTurnId: Id.nullable(),
  updatedAt: z.number().int(),
});
export type ReadAnchor = z.infer<typeof ReadAnchor>;

export const RecentTabEntry = z.object({
  key: z.string().min(1).max(256),
  kind: z.enum(["agent", "file", "terminal", "spec"]),
  title: z.string().min(1).max(160),
  workspaceId: Id.nullable(),
  updatedAt: z.number().int(),
  deviceName: z.string().max(120).nullable(),
});
export type RecentTabEntry = z.infer<typeof RecentTabEntry>;

// ── Web/H5 Step-Up Administration ──

export const StepUpStatus = z.object({
  elevated: z.boolean(),
  expiresAt: z.number().int().nullable(),
  loopback: z.boolean(),
});
export type StepUpStatus = z.infer<typeof StepUpStatus>;

export const StepUpStartResult = z.object({
  challengeId: Id,
  expiresAt: z.number().int(),
  /** Only populated for local-operator inspection or localhost convenience. */
  code: z.string().optional(),
});
export type StepUpStartResult = z.infer<typeof StepUpStartResult>;

export const StepUpVerifyInput = z.object({
  code: z.string().trim().min(6).max(64),
});
export type StepUpVerifyInput = z.infer<typeof StepUpVerifyInput>;

export const StepUpPendingChallenge = z.object({
  challengeId: Id,
  code: z.string().min(6).max(64),
  expiresAt: z.number().int(),
  createdAt: z.number().int(),
});
export type StepUpPendingChallenge = z.infer<typeof StepUpPendingChallenge>;

export const BrowserSessionSummary = z.object({
  id: z.string().min(1),
  label: z.string(),
  createdAt: z.number().int(),
  lastSeenAt: z.number().int(),
  expiresAt: z.number().int(),
  elevatedUntil: z.number().int().nullable(),
  current: z.boolean().optional(),
});
export type BrowserSessionSummary = z.infer<typeof BrowserSessionSummary>;

export const ConnectivityRoutes = {
  remoteAccess: "/api/host/remote-access",
  relayProvision: "/api/host/remote-access/relay/provision",
  tailscaleServe: "/api/host/remote-access/tailscale/serve",
  pushToken: "/api/devices/push-token",
  drafts: "/api/continuity/drafts",
  draft: (scope: SyncedDraftScope, targetId: string) =>
    `/api/continuity/drafts/${encodeURIComponent(scope)}/${encodeURIComponent(targetId)}`,
  readAnchor: (agentId: string) => `/api/continuity/read-anchor/${encodeURIComponent(agentId)}`,
  recentTabs: "/api/continuity/recent-tabs",
  stepUpStatus: "/api/auth/step-up/status",
  stepUpStart: "/api/auth/step-up/start",
  stepUpVerify: "/api/auth/step-up/verify",
  stepUpPending: "/api/auth/step-up/pending",
  browserLogout: "/api/auth/logout",
  browserSessions: "/api/auth/browser-sessions",
  browserSession: (id: string) => `/api/auth/browser-sessions/${encodeURIComponent(id)}`,
} as const;
