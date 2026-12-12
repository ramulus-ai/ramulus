// Accounts, auth descriptors, rate limits, Host SecretVault metadata, isolated profiles, and bindings.
// Secrets never cross the Host boundary in any schema below.
import { z } from "zod";
import { DiscoveredLocalService } from "./agent-manifest.ts";
import { ExecutorId, Id } from "./model.ts";

export const AuthSource = z.enum(["native_store", "host_vault", "host_env", "isolated_profile"]);
export type AuthSource = z.infer<typeof AuthSource>;

export const AuthKind = z.enum([
  "subscription_oauth",
  "api_key",
  "cloud_iam",
  "custom_gateway",
  "local_model",
  "unknown",
]);
export type AuthKind = z.infer<typeof AuthKind>;

export const RateLimitWindowView = z.object({
  id: z.string(),
  label: z.string(),
  /** Optional model-group or lane heading (e.g. "Gemini Models", "Claude and GPT models"). */
  group: z.string().nullable().optional(),
  usedPercent: z.number().min(0).max(100),
  resetsAt: z.number().int().nullable(),
  /** Optional formatted display value for non-percentage or supplemental metrics (e.g. "$0.00"). */
  displayValue: z.string().nullable().optional(),
  /** True when the window represents an informational/text metric rather than a 0-100% bar. */
  textOnly: z.boolean().optional(),
});
export type RateLimitWindowView = z.infer<typeof RateLimitWindowView>;

export const RateLimitSummary = z.object({
  /** Backend authority flag; null means unavailable (never infer recovery from percent/reset time). */
  ordinaryUsageAllowed: z.boolean().nullable(),
  windows: z.array(RateLimitWindowView),
  spendControlReached: z.boolean().nullable(),
  /** Available one-time rate-limit reset credits, when reported by the provider (e.g. Codex). */
  resetCreditsAvailable: z.number().int().nonnegative().nullable().optional(),
  /** Optional human-readable credit or API balance (e.g. "$12.40" or "Unlimited"). */
  balanceDisplay: z.string().nullable().optional(),
  updatedAt: z.number().int(),
});
export type RateLimitSummary = z.infer<typeof RateLimitSummary>;

export const AccountSummary = z.object({
  id: z.string(),
  provider: z.string(),
  source: AuthSource,
  authKind: AuthKind,
  status: z.enum(["active", "available", "expired", "rate_limited", "invalid"]),
  email: z.string().nullable(),
  displayName: z.string().nullable(),
  orgOrWorkspace: z.string().nullable(),
  plan: z.string().nullable(),
  /** Safe domain or gateway base URL (no embedded credentials). */
  endpoint: z.string().nullable(),
  expiresAt: z.number().int().nullable(),
  rateLimits: RateLimitSummary.nullable(),
  isActive: z.boolean(),
});
export type AccountSummary = z.infer<typeof AccountSummary>;

export const AuthInputField = z.object({
  key: z.string().min(1).max(64),
  label: z.string(),
  kind: z.enum(["secret", "text", "url", "select"]),
  required: z.boolean(),
  placeholder: z.string().optional(),
  defaultValue: z.string().optional(),
  options: z.array(z.object({ value: z.string(), label: z.string() })).optional(),
});
export type AuthInputField = z.infer<typeof AuthInputField>;

export const AuthMethodChannel = z.enum([
  "protocol_oauth",
  "protocol_device_code",
  "acp_authenticate",
  "cli_device_code",
  "api_key",
  "auth_pty",
]);
export type AuthMethodChannel = z.infer<typeof AuthMethodChannel>;

export const AuthMethodDescriptor = z.object({
  id: z.string().min(1),
  channel: AuthMethodChannel,
  label: z.string(),
  description: z.string().nullable(),
  provider: z.string().nullable(),
  remoteCompatible: z.boolean(),
  recommendedForLocal: z.boolean().default(false),
  recommendedForRemote: z.boolean().default(false),
  fields: z.array(AuthInputField).default([]),
  /** Optional CLI arguments advertised by ACP `AuthMethodTerminal` for managed terminal sign-in. */
  terminalArgs: z.array(z.string()).optional(),
});
export type AuthMethodDescriptor = z.infer<typeof AuthMethodDescriptor>;

export const ExecutorAuthInfo = z.object({
  topology: z.enum(["single-account", "multi-provider"]),
  state: z.enum(["authenticated", "partial", "unauthenticated", "unknown"]),
  accounts: z.array(AccountSummary),
  activeAccountId: z.string().nullable(),
  canSwitchAccount: z.boolean(),
  canLogout: z.boolean(),
  supportsIsolatedProfiles: z.boolean(),
  methods: z.array(AuthMethodDescriptor),
  manualCommand: z.string().nullable(),
  lastCheckedAt: z.number().int(),
});
export type ExecutorAuthInfo = z.infer<typeof ExecutorAuthInfo>;

export const ProfileProbeResult = z.object({
  state: ExecutorAuthInfo.shape.state,
  account: AccountSummary.nullable(),
});
export type ProfileProbeResult = z.infer<typeof ProfileProbeResult>;

// ── Host SecretVault ──

export const VaultSecurityLevel = z.enum([
  "os_keychain",
  "os_keyring",
  "os_dpapi",
  "external_env_key",
  "file_protected",
]);
export type VaultSecurityLevel = z.infer<typeof VaultSecurityLevel>;

export const HostCredentialKind = z.enum(["api_key", "custom_gateway", "cloud_iam", "mcp_secret"]);
export type HostCredentialKind = z.infer<typeof HostCredentialKind>;

export const CredentialUsageRef = z.object({
  kind: z.enum(["executor", "project", "workspace", "mcp", "builtin_engine"]),
  id: z.string(),
  label: z.string(),
});
export type CredentialUsageRef = z.infer<typeof CredentialUsageRef>;

const safeBaseUrl = z
  .string()
  .trim()
  .max(2048)
  .pipe(z.url({ protocol: /^https?$/ }))
  .pipe(
    z.string().refine((value) => {
      const url = new URL(value);
      return !url.username && !url.password && !url.hash;
    }, "URL 不能内嵌用户名、密码或锚点"),
  );

export const HostCredential = z.object({
  /** Opaque identity of the launch configuration. Verification and label changes preserve it. */
  configRevision: z.string().optional(),
  id: Id,
  label: z.string().trim().min(1).max(120),
  kind: HostCredentialKind,
  provider: z.string().trim().min(1).max(64),
  /** Redacted tail hint such as "sk-ant-...9a3f" or "profile:prod". */
  hint: z.string().max(64),
  baseUrl: z.string().nullable(),
  region: z.string().nullable(),
  headerNames: z.array(z.string()).default([]),
  verifyStatus: z.enum(["ok", "invalid", "unverified"]),
  lastVerifiedAt: z.number().int().nullable(),
  lastVerifyError: z.string().nullable().optional(),
  usedBy: z.array(CredentialUsageRef).default([]),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type HostCredential = z.infer<typeof HostCredential>;

export const HostCredentialInput = z.object({
  label: z.string().trim().min(1).max(120),
  kind: HostCredentialKind,
  provider: z.string().trim().min(1).max(64),
  /** Secret payload keyed by field name (e.g. apiKey, bearerToken, secretAccessKey). Never echoed back. */
  secrets: z.record(z.string().min(1).max(64), z.string().min(1).max(8192)),
  baseUrl: safeBaseUrl.nullable().optional(),
  region: z.string().trim().max(64).nullable().optional(),
  headers: z.record(z.string().min(1).max(128), z.string().max(4096)).optional(),
  /** Optional non-secret metadata such as AWS profile name or GCP project ID. */
  metadata: z.record(z.string().min(1).max(64), z.string().max(512)).optional(),
});
export type HostCredentialInput = z.infer<typeof HostCredentialInput>;

export const HostCredentialUpdate = z.object({
  label: z.string().trim().min(1).max(120).optional(),
  provider: z.string().trim().min(1).max(64).optional(),
  secrets: z.record(z.string().min(1).max(64), z.string().min(1).max(8192)).optional(),
  baseUrl: safeBaseUrl.nullable().optional(),
  region: z.string().trim().max(64).nullable().optional(),
  headers: z.record(z.string().min(1).max(128), z.string().max(4096)).optional(),
});
export type HostCredentialUpdate = z.infer<typeof HostCredentialUpdate>;

export const VaultStatus = z.object({
  securityLevel: VaultSecurityLevel,
  credentialCount: z.number().int().nonnegative(),
  localServices: z.array(DiscoveredLocalService),
});
export type VaultStatus = z.infer<typeof VaultStatus>;

export const CredentialVerifyResult = z.object({
  ok: z.boolean(),
  status: z.enum(["ok", "invalid", "unverified"]),
  message: z.string(),
  models: z.array(z.string()).default([]),
  checkedAt: z.number().int(),
});
export type CredentialVerifyResult = z.infer<typeof CredentialVerifyResult>;

// ── Isolated Multi-Account Profiles & Effective Bindings ──

export const AgentProfile = z.object({
  /** Opaque identity of the launch configuration. Verification and label changes preserve it. */
  configRevision: z.string().optional(),
  id: Id,
  executor: ExecutorId,
  name: z.string().trim().min(1).max(80),
  mode: z.enum(["managed", "external"]),
  directory: z.string().min(1),
  clonedFromDefault: z.boolean(),
  envOverrides: z.record(z.string(), z.string()).default({}),
  lastAccountSummary: AccountSummary.nullable().default(null),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type AgentProfile = z.infer<typeof AgentProfile>;

export const AgentProfileCreateInput = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("managed"),
    executor: ExecutorId,
    name: z.string().trim().min(1).max(80),
    /** Default true: copy non-secret base settings & MCP so the isolated identity starts warm. */
    cloneBaseConfig: z.boolean().default(true),
    envOverrides: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(4096)).optional(),
  }),
  z.object({
    mode: z.literal("external"),
    executor: ExecutorId,
    name: z.string().trim().min(1).max(80),
    directory: z.string().trim().min(1).max(4096),
    envOverrides: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(4096)).optional(),
  }),
]);
export type AgentProfileCreateInput = z.infer<typeof AgentProfileCreateInput>;

export const AgentProfileUpdateInput = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  envOverrides: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(4096)).optional(),
});
export type AgentProfileUpdateInput = z.infer<typeof AgentProfileUpdateInput>;

export const ExecutorBindingTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("native_default") }),
  z.object({
    kind: z.literal("native_account"),
    accountId: z.string().min(1),
    workspaceAccountId: z.string().nullable().optional(),
  }),
  z.object({ kind: z.literal("host_credential"), credentialId: Id }),
  z.object({ kind: z.literal("isolated_profile"), profileId: Id }),
]);
export type ExecutorBindingTarget = z.infer<typeof ExecutorBindingTarget>;

export const ExecutorBindingScope = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("executor_default") }),
  z.object({ kind: z.literal("project"), projectId: Id }),
  z.object({ kind: z.literal("workspace"), workspaceId: Id }),
]);
export type ExecutorBindingScope = z.infer<typeof ExecutorBindingScope>;

export const ExecutorBinding = z.object({
  id: Id,
  executor: ExecutorId,
  scope: ExecutorBindingScope,
  target: ExecutorBindingTarget,
  /** Non-secret runtime overrides (e.g. HTTP_PROXY, HTTPS_PROXY, custom endpoints). */
  envOverrides: z.record(z.string(), z.string()).default({}),
  /** Optional explicit binary path override for this executor. */
  customBinary: z.string().nullable().default(null),
  updatedAt: z.number().int(),
});
export type ExecutorBinding = z.infer<typeof ExecutorBinding>;

export const ExecutorBindingUpsertInput = z.object({
  executor: ExecutorId,
  scope: ExecutorBindingScope,
  target: ExecutorBindingTarget,
  envOverrides: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(4096)).optional(),
  customBinary: z.string().trim().max(4096).nullable().optional(),
});
export type ExecutorBindingUpsertInput = z.infer<typeof ExecutorBindingUpsertInput>;

export const AccountVaultRoutes = {
  vaultStatus: "/api/vault/status",
  vaultCredentials: "/api/vault/credentials",
  vaultCredential: (id: string) => `/api/vault/credentials/${encodeURIComponent(id)}`,
  vaultVerify: (id: string) => `/api/vault/credentials/${encodeURIComponent(id)}/verify`,
  profiles: "/api/agent-profiles",
  profile: (id: string) => `/api/agent-profiles/${encodeURIComponent(id)}`,
  profileProbe: (id: string) => `/api/agent-profiles/${encodeURIComponent(id)}/probe`,
  bindings: "/api/executor-bindings",
  binding: (id: string) => `/api/executor-bindings/${encodeURIComponent(id)}`,
  executorAccountSwitch: (executor: string) => `/api/executors/${encodeURIComponent(executor)}/account/switch`,
  executorAccountLogout: (executor: string) => `/api/executors/${encodeURIComponent(executor)}/account/logout`,
} as const;
