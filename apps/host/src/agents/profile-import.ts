// Safe multi-account credential parser, previewer, anti-rollback guard, and importer
// for Codex (auth.json / RT), Claude Code (OAuth JSON / cswap / Vault-backed sk-ant-oat… setup-token),
// and Antigravity (agy Google OAuth JSON / local token / explicit macOS Keychain consent).
import { createHash, createHmac, randomBytes } from "node:crypto";
import {
  closeSync,
  fchmodSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { runCommand } from "@ramulus/agents";
import type {
  AccountImportWarning,
  ImportSupportedExecutor,
  ProfileImportFormat,
  ProfileImportPreviewRequest,
  ProfileImportPreviewResponse,
  ProfileImportRequest,
  ProfileImportResult,
  ProfileProbeResult,
} from "@ramulus/core";
import { AgentProfile, automaticProfileImport, canAutoAddAccount } from "@ramulus/core";
import { hostText } from "../i18n.ts";
import type { SecretVault } from "../security/vault.ts";
import type { Repo } from "../storage/repo.ts";
import { newId } from "../util/ids.ts";
import type { InternalDiscoveredCandidate, ProfileDiscoveryService } from "./profile-discovery.ts";
import { PROFILE_OAUTH_VAULT_NAMESPACE, ProfileError, type ProfileService } from "./profiles.ts";

const CLAUDE_SETUP_TOKEN_RE = /^sk-ant-oat[0-9A-Za-z_-]{16,}$/;
const CODEX_BARE_RT_RE = /^rt_[0-9A-Za-z._-]{16,}$/;
const MAX_LOCAL_CRED_BYTES = 1024 * 1024;

export interface ParsedCredentialPayload {
  ok: boolean;
  executor: ImportSupportedExecutor;
  detectedFormat: ProfileImportFormat;
  suggestedName: string;
  email: string | null;
  displayName: string | null;
  orgOrWorkspace: string | null;
  plan: string | null;
  expiresAt: number | null;
  credentialTimestamp: number | null;
  hasRefreshToken: boolean;
  isSetupToken: boolean;
  credentialHint: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  expectedAccountId?: string | null;
  expectedOrganizationId?: string | null;
  /** Host-private normalized artifacts to write inside managed profile dir (never serialized over HTTP). */
  filesToWrite?: Array<{ relPath: string; content: string }>;
  /** Host-private setup-token secret to store encrypted inside Host SecretVault (never in envOverrides). */
  vaultSecret?: string;
}

export interface ProfileImportDeps {
  repo: Repo;
  profiles: ProfileService;
  vault: SecretVault;
  discovery: ProfileDiscoveryService;
  baseEnv?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
  /** Optional test seam for explicit user-consented macOS Keychain read for `agy`. */
  readAgyKeychainSecret?: (env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<string | null>;
}

function asObj(v: unknown): Record<string, unknown> | null {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asStr(v: unknown): string | null {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
}

function normalizeEpochMs(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v) && v > 0) {
    return v < 1e12 ? Math.trunc(v * 1000) : Math.trunc(v);
  }
  if (typeof v === "string" && v.trim()) {
    const asNum = Number(v.trim());
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum < 1e12 ? Math.trunc(asNum * 1000) : Math.trunc(asNum);
    }
    const parsed = Date.parse(v.trim());
    if (Number.isFinite(parsed) && parsed > 0) return Math.trunc(parsed);
  }
  return null;
}

function maskHint(token: string): string {
  const trimmed = token.trim();
  if (trimmed.length >= 16) {
    const prefix = trimmed.slice(0, Math.min(10, trimmed.length - 4));
    return `${prefix}…${trimmed.slice(-4)}`;
  }
  if (trimmed.length >= 6) return `••••${trimmed.slice(-4)}`;
  return "••••";
}

function decodeJwtClaims(token: string | null): Record<string, unknown> | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length < 2 || !parts[1]) return null;
  try {
    const normalized = parts[1].replaceAll("-", "+").replaceAll("_", "/");
    const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
    const json = Buffer.from(normalized + pad, "base64").toString("utf8");
    return asObj(JSON.parse(json));
  } catch {
    return null;
  }
}

function normalizePlanLabel(raw: string | null): string | null {
  if (!raw) return null;
  const lower = raw.toLowerCase();
  if (lower === "claude_pro" || lower === "pro") return "Pro";
  if (lower === "claude_max" || lower === "max") return "Max";
  if (lower === "claude_team" || lower === "team") return "Team";
  if (lower === "claude_enterprise" || lower === "enterprise") return "Enterprise";
  if (lower === "plus" || lower === "chatgpt_plus") return "Plus";
  if (lower === "free" || lower === "claude_free") return "Free";
  return raw;
}

function failParse(
  executor: ImportSupportedExecutor,
  detectedFormat: ProfileImportFormat,
  errorCode: string,
  errorMessage: string,
  extra: Partial<ParsedCredentialPayload> = {},
): ParsedCredentialPayload {
  return {
    ok: false,
    executor,
    detectedFormat,
    suggestedName: executor === "codex" ? "Codex" : executor === "claude" ? "Claude" : "Antigravity",
    email: null,
    displayName: null,
    orgOrWorkspace: null,
    plan: null,
    expiresAt: null,
    credentialTimestamp: null,
    hasRefreshToken: false,
    isSetupToken: false,
    credentialHint: null,
    errorCode,
    errorMessage,
    ...extra,
  };
}

export function extractCodexAuthMetadata(rawJson: string): {
  email: string | null;
  displayName: string | null;
  orgOrWorkspace: string | null;
  plan: string | null;
  expiresAt: number | null;
  credentialTimestamp: number | null;
  hasRefreshToken: boolean;
} | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson.trimStart());
  } catch {
    return null;
  }
  const root = asObj(parsed);
  if (!root) return null;
  const tokens = asObj(root.tokens) ?? root;
  const refreshToken = asStr(tokens.refresh_token) ?? asStr(tokens.refreshToken);
  const accessToken = asStr(tokens.access_token) ?? asStr(tokens.accessToken);
  const idToken = asStr(tokens.id_token) ?? asStr(tokens.idToken);
  const apiKey = asStr(root.OPENAI_API_KEY);
  if (!refreshToken && !accessToken && !idToken && !apiKey) return null;

  const idClaims = decodeJwtClaims(idToken);
  const accessClaims = decodeJwtClaims(accessToken);
  const authClaims =
    asObj(idClaims?.["https://api.openai.com/auth"]) ?? asObj(accessClaims?.["https://api.openai.com/auth"]);

  const email = asStr(root.email) ?? asStr(idClaims?.email) ?? asStr(accessClaims?.email);
  const displayName = asStr(root.name) ?? asStr(idClaims?.name) ?? email;
  const orgOrWorkspace =
    asStr(tokens.account_id) ?? asStr(authClaims?.chatgpt_account_id) ?? asStr(authClaims?.organization_id) ?? null;
  const plan = normalizePlanLabel(
    asStr(root.plan) ?? asStr(authClaims?.chatgpt_plan_type) ?? asStr(authClaims?.plan_type),
  );
  const jwtExp = normalizeEpochMs(accessClaims?.exp ?? idClaims?.exp);
  const explicitExp = normalizeEpochMs(root.expires_at ?? root.expiresAt ?? tokens.expires_at ?? tokens.expiresAt);
  const lastRefresh = normalizeEpochMs(root.last_refresh ?? root.lastRefresh);
  const expiresAt = explicitExp ?? jwtExp;
  const timestamps = [expiresAt, lastRefresh].filter((x): x is number => x !== null);
  const credentialTimestamp = timestamps.length > 0 ? Math.max(...timestamps) : null;

  return {
    email,
    displayName,
    orgOrWorkspace,
    plan,
    expiresAt,
    credentialTimestamp,
    hasRefreshToken: Boolean(refreshToken),
  };
}

export function parseCodexImportPayload(rawInput: string): ParsedCredentialPayload {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return failParse("codex", "codex_auth_json", "empty_payload", "Provide Codex auth.json or a Refresh Token");
  }

  // Bare OpenAI refresh token (`rt_...` or `refresh_token=...`)
  const kvMatch = trimmed.match(/^(?:refresh_token\s*=\s*)?([^\s]+)$/i);
  const bareCandidate = kvMatch?.[1]?.trim() ?? "";
  if (!trimmed.startsWith("{") && CODEX_BARE_RT_RE.test(bareCandidate)) {
    const authDoc = {
      auth_mode: "chatgpt",
      OPENAI_API_KEY: null,
      tokens: {
        refresh_token: bareCandidate,
      },
      last_refresh: new Date().toISOString(),
    };
    return {
      ok: true,
      executor: "codex",
      detectedFormat: "codex_auth_json",
      suggestedName: "Codex (Imported RT)",
      email: null,
      displayName: null,
      orgOrWorkspace: null,
      plan: null,
      expiresAt: null,
      credentialTimestamp: null,
      hasRefreshToken: true,
      isSetupToken: false,
      credentialHint: maskHint(bareCandidate),
      errorCode: null,
      errorMessage: null,
      filesToWrite: [{ relPath: "auth.json", content: `${JSON.stringify(authDoc, null, 2)}\n` }],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return failParse(
      "codex",
      "codex_auth_json",
      "invalid_format",
      "Expected valid Codex auth.json JSON or a Refresh Token (rt_...)",
    );
  }
  const root = asObj(parsed);
  if (!root) {
    return failParse("codex", "codex_auth_json", "invalid_format", "Codex credential payload must be a JSON object");
  }
  const tokens = asObj(root.tokens) ?? root;
  const refreshToken = asStr(tokens.refresh_token) ?? asStr(tokens.refreshToken);
  const accessToken = asStr(tokens.access_token) ?? asStr(tokens.accessToken);
  const idToken = asStr(tokens.id_token) ?? asStr(tokens.idToken);
  const accountId = asStr(tokens.account_id) ?? asStr(tokens.accountId);

  if (!refreshToken) {
    return failParse(
      "codex",
      "codex_auth_json",
      "missing_refresh_token",
      "Codex credential must include refresh_token; short-lived access-token-only payloads are rejected",
      { hasRefreshToken: false },
    );
  }

  const normalizedDoc = {
    ...(typeof root.auth_mode === "string" ? { auth_mode: root.auth_mode } : { auth_mode: "chatgpt" }),
    OPENAI_API_KEY: null,
    tokens: {
      ...(idToken ? { id_token: idToken } : {}),
      ...(accessToken ? { access_token: accessToken } : {}),
      refresh_token: refreshToken,
      ...(accountId ? { account_id: accountId } : {}),
    },
    last_refresh: asStr(root.last_refresh) ?? asStr(root.lastRefresh) ?? new Date().toISOString(),
  };

  const meta = extractCodexAuthMetadata(JSON.stringify(normalizedDoc));
  const suggestedName = meta?.email
    ? `Codex (${meta.email.split("@")[0]})`.slice(0, 80)
    : accountId
      ? `Codex (${accountId.slice(0, 8)})`
      : "Codex (Imported)";

  return {
    ok: true,
    executor: "codex",
    detectedFormat: "codex_auth_json",
    suggestedName,
    email: meta?.email ?? null,
    displayName: meta?.displayName ?? meta?.email ?? null,
    expectedAccountId: accountId,
    orgOrWorkspace: meta?.orgOrWorkspace ?? accountId,
    plan: meta?.plan ?? null,
    expiresAt: meta?.expiresAt ?? null,
    credentialTimestamp: meta?.credentialTimestamp ?? null,
    hasRefreshToken: true,
    isSetupToken: false,
    credentialHint: maskHint(refreshToken),
    errorCode: null,
    errorMessage: null,
    filesToWrite: [{ relPath: "auth.json", content: `${JSON.stringify(normalizedDoc, null, 2)}\n` }],
  };
}

export function parseClaudeImportPayload(
  rawInput: string,
  formatHint: ProfileImportFormat = "auto",
): ParsedCredentialPayload {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return failParse(
      "claude",
      "claude_oauth_json",
      "empty_payload",
      "Provide Claude OAuth JSON or sk-ant-oat… setup-token",
    );
  }

  // Bare `sk-ant-oat...` setup-token (1-year long-lived OAuth setup token, stored encrypted in Host SecretVault)
  const bareToken = trimmed
    .replace(/^CLAUDE_CODE_OAUTH_TOKEN\s*=\s*/i, "")
    .replace(/^["']|["']$/g, "")
    .trim();
  if ((formatHint === "auto" || formatHint === "claude_setup_token") && CLAUDE_SETUP_TOKEN_RE.test(bareToken)) {
    return {
      ok: true,
      executor: "claude",
      detectedFormat: "claude_setup_token",
      suggestedName: "Claude (Setup Token)",
      email: null,
      displayName: "Claude Setup Token",
      orgOrWorkspace: null,
      plan: null,
      expiresAt: null,
      credentialTimestamp: null,
      hasRefreshToken: false,
      isSetupToken: true,
      credentialHint: maskHint(bareToken),
      errorCode: null,
      errorMessage: null,
      vaultSecret: bareToken,
    };
  }

  if (formatHint === "claude_setup_token") {
    return failParse(
      "claude",
      "claude_setup_token",
      "invalid_format",
      "Expected a Claude setup-token starting with sk-ant-oat",
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return failParse(
      "claude",
      "claude_oauth_json",
      "invalid_format",
      "Expected valid Claude OAuth JSON (.credentials.json / cswap) or a sk-ant-oat… setup-token",
    );
  }
  const root = asObj(parsed);
  if (!root) {
    return failParse(
      "claude",
      "claude_oauth_json",
      "invalid_format",
      "Claude credential payload must be a JSON object",
    );
  }

  const oauth = asObj(root.claudeAiOauth) ?? asObj(root.oauth) ?? asObj(root.credentials) ?? root;
  const account = asObj(root.oauthAccount) ?? asObj(root.account);

  const setupTokenInJson = asStr(oauth.setupToken) ?? asStr(root.setupToken) ?? asStr(root.oauthToken);
  if (
    setupTokenInJson &&
    CLAUDE_SETUP_TOKEN_RE.test(setupTokenInJson) &&
    !asStr(oauth.refreshToken) &&
    !asStr(oauth.refresh_token)
  ) {
    const email = asStr(account?.emailAddress) ?? asStr(account?.email) ?? asStr(root.email);
    return {
      ok: true,
      executor: "claude",
      detectedFormat: "claude_setup_token",
      suggestedName: email ? `Claude (${email.split("@")[0]})`.slice(0, 80) : "Claude (Setup Token)",
      email,
      displayName: asStr(account?.displayName) ?? email ?? "Claude Setup Token",
      orgOrWorkspace: asStr(account?.organizationName) ?? asStr(root.orgName),
      plan: normalizePlanLabel(asStr(oauth.subscriptionType) ?? asStr(account?.subscriptionType) ?? asStr(root.plan)),
      expiresAt: normalizeEpochMs(oauth.expiresAt ?? root.expiresAt),
      credentialTimestamp: normalizeEpochMs(oauth.expiresAt ?? root.expiresAt),
      hasRefreshToken: false,
      isSetupToken: true,
      credentialHint: maskHint(setupTokenInJson),
      errorCode: null,
      errorMessage: null,
      vaultSecret: setupTokenInJson,
    };
  }

  const refreshToken = asStr(oauth.refreshToken) ?? asStr(oauth.refresh_token);
  const accessToken = asStr(oauth.accessToken) ?? asStr(oauth.access_token);
  if (!refreshToken) {
    return failParse(
      "claude",
      "claude_oauth_json",
      "missing_refresh_token",
      "Claude OAuth JSON must include refreshToken; short-lived access tokens without refreshToken are rejected (use sk-ant-oat… setup-token for long-lived tokens)",
      { hasRefreshToken: false },
    );
  }

  const expiresAt = normalizeEpochMs(oauth.expiresAt ?? oauth.expires_at ?? root.expiresAt ?? root.expires_at);
  const scopes = Array.isArray(oauth.scopes)
    ? oauth.scopes.filter((s): s is string => typeof s === "string")
    : ["user:inference", "user:profile"];
  const subscriptionType =
    asStr(oauth.subscriptionType) ?? asStr(account?.subscriptionType) ?? asStr(root.subscriptionType);
  const rateLimitTier = asStr(oauth.rateLimitTier) ?? asStr(root.rateLimitTier);

  const email = asStr(account?.emailAddress) ?? asStr(account?.email) ?? asStr(root.email);
  const displayName = asStr(account?.displayName) ?? asStr(account?.fullName) ?? email;
  const orgOrWorkspace = asStr(account?.organizationName) ?? asStr(root.orgName);
  const plan = normalizePlanLabel(subscriptionType ?? asStr(account?.organizationType) ?? asStr(root.plan));

  const credentialsFile = {
    claudeAiOauth: {
      ...(accessToken ? { accessToken } : {}),
      refreshToken,
      ...(expiresAt !== null ? { expiresAt } : {}),
      scopes,
      ...(subscriptionType ? { subscriptionType } : {}),
      ...(rateLimitTier ? { rateLimitTier } : {}),
    },
  };

  const filesToWrite: Array<{ relPath: string; content: string }> = [
    { relPath: ".credentials.json", content: `${JSON.stringify(credentialsFile, null, 2)}\n` },
  ];

  // Store non-secret account display metadata in `<CLAUDE_CONFIG_DIR>/.claude.json` so probe reads email/plan cleanly.
  if (account || email || displayName || orgOrWorkspace || subscriptionType) {
    filesToWrite.push({
      relPath: ".claude.json",
      content: `${JSON.stringify(
        {
          oauthAccount: {
            ...(asStr(account?.accountUuid) ? { accountUuid: asStr(account?.accountUuid) } : {}),
            ...(asStr(account?.organizationUuid) ? { organizationUuid: asStr(account?.organizationUuid) } : {}),
            ...(email ? { emailAddress: email } : {}),
            ...(displayName ? { displayName } : {}),
            ...(orgOrWorkspace ? { organizationName: orgOrWorkspace } : {}),
            ...(subscriptionType ? { subscriptionType } : {}),
          },
        },
        null,
        2,
      )}\n`,
    });
  }

  return {
    ok: true,
    executor: "claude",
    detectedFormat: "claude_oauth_json",
    expectedAccountId: asStr(account?.accountUuid),
    expectedOrganizationId: asStr(account?.organizationUuid),
    suggestedName: email ? `Claude (${email.split("@")[0]})`.slice(0, 80) : "Claude (Imported)",
    email,
    displayName,
    orgOrWorkspace,
    plan,
    expiresAt,
    credentialTimestamp: expiresAt,
    hasRefreshToken: true,
    isSetupToken: false,
    credentialHint: maskHint(refreshToken),
    errorCode: null,
    errorMessage: null,
    filesToWrite,
  };
}

export function parseAgyImportPayload(
  rawInput: string,
  options: { allowOpaqueTokenBlob?: boolean } = {},
): ParsedCredentialPayload {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return failParse("agy", "agy_oauth_json", "empty_payload", "Provide Antigravity Google OAuth JSON");
  }

  let parsed: unknown = null;
  let isJson = false;
  if (trimmed.startsWith("{")) {
    try {
      parsed = JSON.parse(trimmed);
      isJson = true;
    } catch {
      isJson = false;
    }
  }

  if (isJson) {
    const root = asObj(parsed);
    if (!root) {
      return failParse("agy", "agy_oauth_json", "invalid_format", "Antigravity OAuth payload must be a JSON object");
    }
    const tokenObj = asObj(root.token) ?? asObj(root.credentials) ?? root;
    const refreshToken = asStr(tokenObj.refresh_token) ?? asStr(tokenObj.refreshToken);
    if (!refreshToken) {
      return failParse(
        "agy",
        "agy_oauth_json",
        "missing_refresh_token",
        "Antigravity OAuth JSON must include refresh_token; access-token-only payloads are rejected",
        { hasRefreshToken: false },
      );
    }
    const idToken = asStr(tokenObj.id_token) ?? asStr(tokenObj.idToken);
    const idClaims = decodeJwtClaims(idToken);
    const email = asStr(root.email) ?? asStr(tokenObj.email) ?? asStr(idClaims?.email);
    const displayName = asStr(root.name) ?? asStr(idClaims?.name) ?? email;
    const expiresAt = normalizeEpochMs(
      tokenObj.expiry_date ?? tokenObj.expiry ?? tokenObj.expires_at ?? tokenObj.expiresAt,
    );
    const normalized = Object.fromEntries(Object.entries(tokenObj).filter(([key]) => AGY_FIELDS.includes(key)));
    const normalizedJson = `${JSON.stringify(normalized, null, 2)}\n`;
    const filesToWrite: Array<{ relPath: string; content: string }> = [
      { relPath: "antigravity-cli/antigravity-oauth-token", content: normalizedJson },
      { relPath: "oauth_creds.json", content: normalizedJson },
    ];
    return {
      ok: true,
      executor: "agy",
      detectedFormat: "agy_oauth_json",
      suggestedName: email ? `Antigravity (${email.split("@")[0]})`.slice(0, 80) : "Antigravity (Imported)",
      email,
      displayName,
      orgOrWorkspace: null,
      plan: null,
      expiresAt,
      credentialTimestamp: expiresAt,
      hasRefreshToken: true,
      isSetupToken: false,
      credentialHint: maskHint(refreshToken),
      errorCode: null,
      errorMessage: null,
      filesToWrite,
    };
  }

  if (options.allowOpaqueTokenBlob && !trimmed.startsWith("{") && trimmed.length >= 16) {
    return {
      ok: true,
      executor: "agy",
      detectedFormat: "agy_oauth_json",
      suggestedName: "Antigravity (Current)",
      email: null,
      displayName: "Antigravity Account",
      orgOrWorkspace: null,
      plan: null,
      expiresAt: null,
      credentialTimestamp: null,
      hasRefreshToken: true,
      isSetupToken: false,
      credentialHint: maskHint(trimmed),
      errorCode: null,
      errorMessage: null,
      filesToWrite: [{ relPath: "antigravity-cli/antigravity-oauth-token", content: trimmed }],
    };
  }

  return failParse(
    "agy",
    "agy_oauth_json",
    "invalid_format",
    "Expected valid Antigravity Google OAuth JSON containing refresh_token",
  );
}

export async function extractClaudeDirMetadata(dirReal: string): Promise<{
  email: string | null;
  displayName: string | null;
  orgOrWorkspace: string | null;
  plan: string | null;
  expiresAt: number | null;
  credentialTimestamp: number | null;
  hasRefreshToken: boolean;
} | null> {
  const safeRead = async (name: string): Promise<string | null> => {
    try {
      const target = join(dirReal, name);
      const real = await realpath(target);
      const rel = relative(dirReal, real);
      if (rel.startsWith("..") || isAbsolute(rel)) return null;
      const st = await stat(real);
      if (!st.isFile() || st.nlink > 1 || st.size === 0 || st.size > MAX_LOCAL_CRED_BYTES) return null;
      return await readFile(real, "utf8");
    } catch {
      return null;
    }
  };

  const credRaw = (await safeRead(".credentials.json")) ?? (await safeRead("credentials.json"));
  const metaRaw = (await safeRead(".claude.json")) ?? (await safeRead("claude.json"));
  if (!credRaw && !metaRaw) return null;

  let email: string | null = null;
  let displayName: string | null = null;
  let orgOrWorkspace: string | null = null;
  let plan: string | null = null;
  let expiresAt: number | null = null;
  let hasRefreshToken = false;

  if (credRaw) {
    const parsed = parseClaudeImportPayload(credRaw, "claude_oauth_json");
    if (parsed.ok) {
      email = parsed.email;
      displayName = parsed.displayName;
      orgOrWorkspace = parsed.orgOrWorkspace;
      plan = parsed.plan;
      expiresAt = parsed.expiresAt;
      hasRefreshToken = parsed.hasRefreshToken;
    } else {
      // Directory might hold an expired or access-only credentials file; still inspect metadata.
      try {
        const obj = asObj(JSON.parse(credRaw.trimStart()));
        const oauth = asObj(obj?.claudeAiOauth) ?? obj;
        expiresAt = normalizeEpochMs(oauth?.expiresAt ?? oauth?.expires_at);
        hasRefreshToken = Boolean(asStr(oauth?.refreshToken) ?? asStr(oauth?.refresh_token));
        plan = normalizePlanLabel(asStr(oauth?.subscriptionType));
      } catch {
        // ignore
      }
    }
  }

  if (metaRaw) {
    try {
      const parsed = asObj(JSON.parse(metaRaw.trimStart()));
      const acct = asObj(parsed?.oauthAccount);
      if (acct) {
        email = email ?? asStr(acct.emailAddress) ?? asStr(acct.email);
        displayName = displayName ?? asStr(acct.displayName) ?? asStr(acct.fullName) ?? email;
        orgOrWorkspace = orgOrWorkspace ?? asStr(acct.organizationName);
        plan =
          plan ??
          normalizePlanLabel(asStr(acct.organizationType) ?? asStr(acct.seatTier) ?? asStr(acct.subscriptionType));
      }
    } catch {
      // ignore
    }
  }

  if (!credRaw && !email) return null;
  return {
    email,
    displayName: displayName ?? email,
    orgOrWorkspace,
    plan,
    expiresAt,
    credentialTimestamp: expiresAt,
    hasRefreshToken,
  };
}

async function readExistingProfileTimestamp(profile: AgentProfile): Promise<number | null> {
  const candidates: string[] = [];
  if (profile.executor === "codex") {
    candidates.push(join(profile.directory, "auth.json"));
  } else if (profile.executor === "claude") {
    candidates.push(join(profile.directory, ".credentials.json"), join(profile.directory, "credentials.json"));
  } else if (profile.executor === "agy") {
    candidates.push(
      join(profile.directory, "antigravity-cli", "antigravity-oauth-token"),
      join(profile.directory, "oauth_creds.json"),
    );
  }
  for (const file of candidates) {
    try {
      const raw = await readFile(file, "utf8");
      if (profile.executor === "codex") {
        const meta = extractCodexAuthMetadata(raw);
        if (meta?.credentialTimestamp !== null && meta?.credentialTimestamp !== undefined) {
          return meta.credentialTimestamp;
        }
      } else if (profile.executor === "claude") {
        const parsed = parseClaudeImportPayload(raw, "claude_oauth_json");
        if (parsed.credentialTimestamp !== null) return parsed.credentialTimestamp;
      } else if (profile.executor === "agy") {
        const parsed = parseAgyImportPayload(raw, { allowOpaqueTokenBlob: true });
        if (parsed.credentialTimestamp !== null) return parsed.credentialTimestamp;
      }
    } catch {
      // try next
    }
  }
  return profile.lastAccountSummary?.expiresAt ?? null;
}

async function defaultReadAgyKeychainSecret(env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<string | null> {
  if (process.platform !== "darwin") return null;
  try {
    const res = await runCommand(
      "/usr/bin/security",
      ["find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"],
      { env, timeoutMs: 15_000, ...(signal ? { signal } : {}) },
    );
    if (!res.ok) return null;
    const secret = res.stdout.trim();
    return secret.length > 0 ? secret : null;
  } catch {
    return null;
  }
}

const AGY_FIELDS = [
  "refresh_token",
  "refreshToken",
  "access_token",
  "accessToken",
  "id_token",
  "idToken",
  "expiry_date",
  "expiry",
  "expires_at",
  "expiresAt",
  "scope",
  "scopes",
  "token_type",
  "email",
  "name",
  "client_id",
  "client_secret",
  "type",
];
const PROFILE_FILES: Record<ImportSupportedExecutor, string[]> = {
  codex: ["auth.json"],
  claude: [".credentials.json", ".claude.json"],
  agy: ["antigravity-cli/antigravity-oauth-token", "oauth_creds.json"],
};
const BACKUP_NAMESPACE = "profile_import_previous";
const conflict = () =>
  new ProfileError(409, "import_recovery", "The account files changed. Review them before recovering the import.");
const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

interface ImportFile {
  name: string;
  before: string | null;
  after: string;
  mode: number;
}

interface ImportJournal {
  id: string;
  profileId: string;
  previous: AgentProfile | null;
  expectedAccountId?: string | null;
  expectedOrganizationId?: string | null;
  files: ImportFile[];
}

function syncDir(path: string) {
  if (process.platform === "win32") return;
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function readPrivateFile(path: string) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return null;
  if (!info.isFile() || info.nlink !== 1 || info.size > MAX_LOCAL_CRED_BYTES) throw conflict();
  const bytes = readFileSync(path);
  return { bytes, hash: digest(bytes), mode: info.mode & 0o777 };
}

function privateDirectory(path: string) {
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    mkdirSync(path, { mode: 0o700 });
    syncDir(dirname(path));
  }
  if (!lstatSync(path).isDirectory()) throw conflict();
}

function profileFile(profile: AgentProfile, name: string) {
  if (
    profile.mode !== "managed" ||
    !PROFILE_FILES[profile.executor as ImportSupportedExecutor]?.includes(name) ||
    !lstatSync(profile.directory).isDirectory()
  )
    throw conflict();
  const path = join(profile.directory, name);
  if (dirname(path) !== profile.directory) privateDirectory(dirname(path));
  return path;
}

function parseObject(raw: string) {
  try {
    const value = asObj(JSON.parse(raw.trimStart()));
    if (value) return value;
  } catch {
    /* Do not relay credential contents in parse errors. */
  }
  throw new ProfileError(422, "invalid_configuration", "The existing account configuration cannot be merged safely");
}

function mergedCredential(name: string, old: Buffer | undefined, incoming: string) {
  const raw = old?.toString("utf8") ?? "{}";
  const opaque = name === "antigravity-cli/antigravity-oauth-token";
  if (opaque && !incoming.trimStart().startsWith("{")) return incoming;
  const existing = opaque && !raw.trimStart().startsWith("{") ? {} : parseObject(raw);
  const next = parseObject(incoming);
  const section =
    name === ".claude.json"
      ? "oauthAccount"
      : name === ".credentials.json"
        ? "claudeAiOauth"
        : name === "auth.json"
          ? "tokens"
          : null;
  const keys =
    section === "oauthAccount"
      ? [
          "email",
          "emailAddress",
          "displayName",
          "fullName",
          "accountUuid",
          "organizationUuid",
          "organizationName",
          "organizationRole",
          "organizationType",
          "subscriptionType",
          "hasExtraUsageEnabled",
          "billingType",
        ]
      : section === "claudeAiOauth"
        ? [
            "accessToken",
            "refreshToken",
            "expiresAt",
            "scopes",
            "subscriptionType",
            "rateLimitTier",
            "access_token",
            "refresh_token",
            "expires_at",
          ]
        : section === "tokens"
          ? [
              "account_id",
              "id_token",
              "access_token",
              "refresh_token",
              "accountId",
              "idToken",
              "accessToken",
              "refreshToken",
            ]
          : AGY_FIELDS;
  const target = section ? (existing[section] == null ? {} : asObj(existing[section])) : existing;
  if (!target) throw conflict();
  for (const key of keys) delete target[key];
  if (section) {
    next[section] = { ...target, ...asObj(next[section]) };
    if (section === "tokens") {
      for (const key of keys) delete existing[key];
      delete existing.lastRefresh;
    }
  }
  return `${JSON.stringify({ ...existing, ...next }, null, 2)}\n`;
}

function storePrivate(path: string, data: string | Buffer, mode = 0o600) {
  const fd = openSync(path, "wx", 0o600);
  let complete = false;
  try {
    writeFileSync(fd, data);
    if (process.platform !== "win32") fchmodSync(fd, mode);
    fsyncSync(fd);
    complete = true;
  } finally {
    closeSync(fd);
    if (!complete) unlinkSync(path);
  }
}

function stageIdentity(dir: string) {
  const stat = lstatSync(dir, { bigint: true });
  if (!stat.isDirectory()) throw conflict();
  return digest(`${stat.dev}:${stat.ino}:${stat.birthtimeNs}`);
}

// Only retire private copies whose directory and contents still belong to the
// recorded operation. Keep the manifest until last so another restart can finish.
function retireStage(root: string, stage: { id: string; directory: string; manifest: string }) {
  if (!/^import-[a-z0-9]{12}$/.test(stage.id)) throw conflict();
  const dir = join(root, `.${stage.id}`);
  if (!lstatSync(dir, { throwIfNoEntry: false })) return;
  if (stageIdentity(dir) !== stage.directory) throw conflict();
  const entries = readdirSync(dir);
  if (entries.length) {
    const manifest = join(dir, "manifest.json");
    const raw = readPrivateFile(manifest);
    if (!raw || raw.hash !== stage.manifest) throw conflict();
    const journal = JSON.parse(raw.bytes.toString("utf8")) as ImportJournal;
    if (journal.id !== stage.id || !Array.isArray(journal.files)) throw conflict();
    const copies = entries.filter((name) => name !== "manifest.json");
    for (const name of copies) {
      const part = /^(old|new)-([01])$/.exec(name);
      const file = part && journal.files[Number(part[2])];
      const copy = readPrivateFile(join(dir, name));
      if (!copy) throw conflict();
      if (part && file) {
        if (copy.hash !== (part[1] === "old" ? file.before : file.after)) throw conflict();
      } else if (!/^undo-[a-z0-9]{12}$/.test(name) || !journal.files.some((f) => f.before === copy.hash)) {
        throw conflict();
      }
    }
    for (const name of copies) unlinkSync(join(dir, name));
    unlinkSync(manifest);
  }
  rmdirSync(dir);
  syncDir(root);
}

// The private directory is a sibling of the CLI homes. Register the operation
// before writing copies, including the interval before the profile is prepared.
function stageImport(
  repo: Repo,
  dir: string,
  profile: AgentProfile,
  parsed: ParsedCredentialPayload,
  journal: ImportJournal,
) {
  const changes = [...(parsed.filesToWrite ?? [])];
  if (
    profile.executor === "claude" &&
    !changes.some((entry) => entry.relPath === ".claude.json") &&
    readPrivateFile(profileFile(profile, ".claude.json"))
  ) {
    changes.push({ relPath: ".claude.json", content: '{"oauthAccount":{}}' });
  }
  if (parsed.isSetupToken && readPrivateFile(profileFile(profile, ".credentials.json"))) {
    changes.push({ relPath: ".credentials.json", content: '{"claudeAiOauth":{}}' });
  }
  if (
    profile.executor === "agy" &&
    !changes.some((entry) => entry.relPath === "oauth_creds.json") &&
    readPrivateFile(profileFile(profile, "oauth_creds.json"))
  ) {
    changes.push({ relPath: "oauth_creds.json", content: "{}" });
  }
  const copies = changes.map((file) => {
    const path = profileFile(profile, file.relPath);
    const original = readPrivateFile(path);
    const merged = mergedCredential(file.relPath, original?.bytes, file.content);
    if (Buffer.byteLength(merged) > MAX_LOCAL_CRED_BYTES) throw conflict();
    const mode = original?.mode ?? 0o600;
    journal.files.push({ name: file.relPath, mode, before: original?.hash ?? null, after: digest(merged) });
    return { original, merged, mode };
  });
  const manifest = JSON.stringify(journal);
  const directory = stageIdentity(dir);
  repo.write(() => repo.trackProfileImportStage(journal.id, directory, digest(manifest)));
  storePrivate(join(dir, "manifest.json"), manifest);
  syncDir(dir);
  for (const [index, { original, merged, mode }] of copies.entries()) {
    if (original) storePrivate(join(dir, `old-${index}`), original.bytes);
    storePrivate(join(dir, `new-${index}`), merged, mode);
  }
  syncDir(dir);
  syncDir(dirname(dir));
}

// Keep the first unrecognized version for review even if the editor saves again.
// Publish only a complete private copy. Never link the live file or replace an earlier copy.
function preserveConflict(dir: string, index: number, bytes: Buffer, mode: number) {
  const copy = join(dir, `conflict-${index}`);
  if (lstatSync(copy, { throwIfNoEntry: false })) return;
  const temporary = join(dir, newId("saving"));
  storePrivate(temporary, bytes, mode & 0o600);
  try {
    linkSync(temporary, copy);
  } finally {
    unlinkSync(temporary);
  }
  syncDir(dir);
}

function checkFile(dir: string, profile: AgentProfile, index: number, file: ImportFile, expected: "before" | "after") {
  const current = readPrivateFile(profileFile(profile, file.name));
  if (current && current.hash !== file.before && current.hash !== file.after) {
    preserveConflict(dir, index, current.bytes, current.mode);
    throw conflict();
  }
  if (
    (current?.hash ?? null) !== file[expected] ||
    (process.platform !== "win32" && current && current.mode !== file.mode)
  )
    throw conflict();
}

function publishFiles(dir: string, profile: AgentProfile, files: ImportFile[]) {
  for (const [index, file] of files.entries()) {
    const path = profileFile(profile, file.name);
    checkFile(dir, profile, index, file, "before");
    renameSync(join(dir, `new-${index}`), path);
    syncDir(dirname(path));
  }
  for (const [index, file] of files.entries()) checkFile(dir, profile, index, file, "after");
}

function restoreFiles(dir: string, profile: AgentProfile, files: ImportFile[]) {
  let failed = false;
  for (const [index, file] of [...files.entries()].reverse()) {
    try {
      const path = profileFile(profile, file.name);
      if ((readPrivateFile(path)?.hash ?? null) === file.before) {
        checkFile(dir, profile, index, file, "before");
        continue;
      }
      checkFile(dir, profile, index, file, "after");
      if (file.before === null) {
        unlinkSync(path);
      } else {
        const backup = readPrivateFile(join(dir, `old-${index}`));
        if (backup?.hash !== file.before) throw conflict();
        const temporary = join(dir, newId("undo"));
        storePrivate(temporary, backup.bytes, file.mode);
        checkFile(dir, profile, index, file, "after");
        renameSync(temporary, path);
      }
      syncDir(dirname(path));
    } catch {
      // Leave an external edit untouched, but still undo the other owned renames.
      failed = true;
    }
  }
  if (failed) throw conflict();
  for (const [index, file] of files.entries()) checkFile(dir, profile, index, file, "before");
}

export class ProfileImportService {
  readonly #reviewKey = randomBytes(32);
  readonly #repo: Repo;
  readonly #profiles: ProfileService;
  readonly #vault: SecretVault;
  readonly #discovery: ProfileDiscoveryService;
  #resumeAtSource: string | undefined;
  readonly #getBaseEnv: () => NodeJS.ProcessEnv;
  readonly #readAgyKeychainSecret: (env: NodeJS.ProcessEnv, signal?: AbortSignal) => Promise<string | null>;

  constructor(deps: ProfileImportDeps) {
    this.#repo = deps.repo;
    this.#profiles = deps.profiles;
    this.#vault = deps.vault;
    this.#discovery = deps.discovery;
    const envOpt = deps.baseEnv;
    this.#getBaseEnv = typeof envOpt === "function" ? envOpt : () => envOpt ?? process.env;
    this.#readAgyKeychainSecret = deps.readAgyKeychainSecret ?? defaultReadAgyKeychainSecret;
    this.#profiles.setImportRecovery({
      check: (profile) => this.#checkPublished(profile),
      matches: (profile, account) => {
        const journal = this.#journal(profile);
        return (
          (!journal.expectedAccountId || account.id === journal.expectedAccountId) &&
          (!journal.expectedOrganizationId || account.organizationId === journal.expectedOrganizationId)
        );
      },
      confirm: (profile) => this.#confirm(profile),
      discard: (profile) => this.#discard(profile),
    });
    // Never infer ownership from a directory name. Pending recovery and
    // legacy backups without a durable staging record must remain available.
    for (const stage of this.#repo.unusedProfileImportStages()) {
      try {
        retireStage(this.#profiles.rootDir(), stage);
        this.#repo.write(() => this.#repo.forgetProfileImportStage(stage.id));
      } catch {
        // A later startup can retry. Do not disturb an unrecognized version.
      }
    }
    // Finish interrupted filesystem work before the Host can resume any turns.
    // A conflict leaves only this profile fenced. Never guess which bytes to keep.
    for (const profile of this.#profiles.list()) {
      const recovery = profile.importRecovery;
      if (!recovery) continue;
      try {
        if (recovery.phase === "published") this.#checkPublished(profile);
        else this.#restore(profile);
      } catch {
        // The durable marker keeps the profile unavailable for recovery.
      }
    }
  }

  #directory(profile: AgentProfile) {
    const id = profile.importRecovery?.id;
    const root = this.#profiles.rootDir();
    if (
      !id ||
      !/^import-[a-z0-9]{12}$/.test(id) ||
      resolve(profile.directory) !== resolve(root, profile.executor, profile.id) ||
      realpathSync(profile.directory) !== join(realpathSync(root), profile.executor, profile.id)
    )
      throw conflict();
    return join(root, `.${id}`);
  }

  #journal(profile: AgentProfile): ImportJournal {
    const dir = this.#directory(profile);
    if (!lstatSync(dir).isDirectory()) throw conflict();
    const raw = readPrivateFile(join(dir, "manifest.json"));
    if (!raw) throw conflict();
    const journal = parseObject(raw.bytes.toString("utf8"));
    if (
      journal.id !== profile.importRecovery?.id ||
      journal.profileId !== profile.id ||
      !Array.isArray(journal.files) ||
      journal.files.length > 2
    )
      throw conflict();
    const previous = journal.previous === null ? null : AgentProfile.parse(journal.previous);
    if (
      Boolean(previous) !== profile.importRecovery?.canRollback ||
      (previous &&
        (previous.id !== profile.id ||
          previous.executor !== profile.executor ||
          previous.directory !== profile.directory ||
          previous.mode !== "managed" ||
          previous.importRecovery))
    )
      throw conflict();
    for (const file of journal.files) {
      if (
        typeof file?.name !== "string" ||
        typeof file.after !== "string" ||
        (file.before !== null && typeof file.before !== "string") ||
        !Number.isInteger(file.mode) ||
        file.mode < 0 ||
        file.mode > 0o777
      )
        throw conflict();
    }
    return {
      id: profile.importRecovery.id,
      profileId: profile.id,
      previous,
      files: journal.files,
      expectedAccountId: asStr(journal.expectedAccountId),
      expectedOrganizationId: asStr(journal.expectedOrganizationId),
    };
  }

  #checkPublished(profile: AgentProfile) {
    if (profile.importRecovery?.phase !== "published") throw conflict();
    try {
      const { files } = this.#journal(profile);
      const dir = this.#directory(profile);
      for (const [index, file] of files.entries()) checkFile(dir, profile, index, file, "after");
    } catch {
      throw conflict();
    }
  }

  #discard(profile: AgentProfile) {
    const id = profile.importRecovery?.id;
    if (!id) return;
    try {
      rmSync(this.#directory(profile), { recursive: true, force: true });
      syncDir(this.#profiles.rootDir());
      this.#repo.write(() => this.#repo.forgetProfileImportStage(id));
    } catch {
      // A retired private backup cannot change a committed profile.
    }
  }

  #confirm(profile: AgentProfile) {
    const journal = this.#journal(profile);
    const confirmed = { ...profile };
    delete confirmed.importRecovery;
    if (journal.previous?.vaultSecretBacked) {
      this.#vault.publishWithSecrets(() => {
        this.#vault.setInternalSecret(BACKUP_NAMESPACE, journal.id, null);
        this.#repo.saveAgentProfile(confirmed);
      });
    } else this.#repo.write(() => this.#repo.saveAgentProfile(confirmed));
    this.#discard(profile);
  }

  rollback(profileId: string, operation: string): AgentProfile {
    const profile = this.#profiles.get(profileId);
    if (!profile?.importRecovery?.canRollback || profile.importRecovery.id !== operation) throw conflict();
    const lease = this.#profiles.acquireLogin(profile.executor, profile);
    try {
      const restored = this.#restore(profile);
      if (!restored) throw conflict();
      return restored;
    } catch {
      throw conflict();
    } finally {
      lease.release();
    }
  }

  #restore(profile: AgentProfile) {
    const recovery = profile.importRecovery;
    if (!recovery || this.#profiles.get(profile.id)?.importRecovery?.id !== recovery.id) throw conflict();
    const journal = this.#journal(profile);
    const dir = this.#directory(profile);
    const prior = journal.previous;
    if (recovery.phase === "published") {
      const { bindings, pools, conversations, active } = this.#profiles.references(profile);
      if (active || (!prior && (bindings.length || pools.length || conversations.length))) throw conflict();
      this.#repo.write(() =>
        this.#repo.saveAgentProfile({
          ...profile,
          importRecovery: { ...recovery, phase: "restoring" },
        }),
      );
    }
    restoreFiles(dir, profile, journal.files);
    const restored = prior && {
      ...prior,
      configRevision: newId("cfg"),
      updatedAt: Math.max(Date.now(), profile.updatedAt + 1),
    };
    const commit = () => {
      if (restored) this.#repo.saveAgentProfile(restored);
      else this.#repo.deleteAgentProfile(profile.id);
    };
    if (recovery.phase !== "prepared" && (prior?.vaultSecretBacked || profile.vaultSecretBacked)) {
      this.#vault.publishWithSecrets(() => {
        const original = prior?.vaultSecretBacked ? this.#vault.readInternalSecret(BACKUP_NAMESPACE, journal.id) : null;
        if (prior?.vaultSecretBacked && !original) throw conflict();
        this.#vault.setInternalSecret(PROFILE_OAUTH_VAULT_NAMESPACE, profile.id, original);
        this.#vault.setInternalSecret(BACKUP_NAMESPACE, journal.id, null);
        commit();
      });
    } else this.#repo.write(commit);
    this.#discard(profile);
    return restored;
  }

  #review(profile: AgentProfile, source: string) {
    const { bindings, pools, conversations, active } = this.#profiles.references(profile);
    const files = PROFILE_FILES[profile.executor as ImportSupportedExecutor].map((name) => {
      const path = join(profile.directory, name);
      if (!lstatSync(profile.directory).isDirectory()) throw conflict();
      const parent = lstatSync(dirname(path), { throwIfNoEntry: false });
      if (!parent) return null;
      if (!parent.isDirectory()) throw conflict();
      const current = readPrivateFile(path);
      return current && [current.hash, current.mode];
    });
    // Bind the exact reviewed input and existing bytes without exposing a reusable credential fingerprint.
    const version = createHmac("sha256", this.#reviewKey)
      .update(
        JSON.stringify([
          profile.id,
          profile.configRevision,
          profile.updatedAt,
          source,
          files,
          bindings.map((b) => [b.id, b.updatedAt]),
          pools.map((p) => [p.id, p.configRevision]),
          active,
          conversations.map((a) => [a.id, a.state]),
        ]),
      )
      .digest("hex");
    return {
      active,
      review: { version, bindings: bindings.length, pools: pools.length, conversations: conversations.length },
    };
  }

  private findMatchedProfile(
    executor: ImportSupportedExecutor,
    opts: {
      targetProfileId?: string | null | undefined;
      email?: string | null | undefined;
      canonicalDir?: string | null | undefined;
    },
  ): AgentProfile | null {
    if (opts.targetProfileId) {
      const explicit = this.#repo.agentProfile(opts.targetProfileId);
      if (explicit && explicit.executor === executor) return explicit;
      return null;
    }
    const profiles = this.#repo.agentProfiles(executor);
    if (opts.canonicalDir) {
      const target = resolve(opts.canonicalDir);
      return profiles.find((p) => resolve(p.directory) === target) ?? null;
    }
    const emailLower = opts.email?.trim().toLowerCase();
    if (emailLower) {
      return profiles.find((p) => p.lastAccountSummary?.email?.trim().toLowerCase() === emailLower) ?? null;
    }
    return null;
  }

  #importRestriction(executor: ImportSupportedExecutor) {
    if (this.#profiles.canVerifyImport(executor)) return null;
    return new ProfileError(
      422,
      "profile_identity_unsupported",
      hostText(
        "This Antigravity adapter cannot verify an isolated account. Use the shared native login or undo an earlier pending import.",
        "当前 Antigravity 适配器无法核实隔离账号。请使用共享原生登录，或撤销之前待核实的导入。",
      ),
    );
  }

  async preview(input: ProfileImportPreviewRequest, signal?: AbortSignal): Promise<ProfileImportPreviewResponse> {
    const now = Date.now();
    if (input.kind === "discovered") {
      const resolved = await this.#discovery.resolveCandidate(input.candidateId, signal);
      if (!resolved) {
        return {
          ok: false,
          executor: "codex",
          detectedFormat: "auto",
          suggestedName: "Imported Account",
          email: null,
          displayName: null,
          orgOrWorkspace: null,
          plan: null,
          expiresAt: null,
          hasRefreshToken: false,
          isSetupToken: false,
          credentialHint: null,
          matchedProfileId: null,
          matchedProfileName: null,
          isOlderThanExisting: false,
          warnings: [],
          errorCode: "candidate_not_found",
          errorMessage: "Discovered account candidate is no longer available; run discovery again",
        };
      }
      const { candidate } = resolved;
      const mode = input.mode ?? candidate.recommendedMode;
      const warnings = new Set<AccountImportWarning>(candidate.warnings);
      if (mode === "managed" && candidate.sourceKind === "external_dir") {
        warnings.add("single_use_rt_shared");
      }
      const matched = this.findMatchedProfile(candidate.executor, {
        targetProfileId: input.targetProfileId ?? candidate.alreadyManagedProfileId,
        email: candidate.email,
        canonicalDir: candidate.sourceKind === "external_dir" ? resolved.absPath : null,
      });
      let isOlderThanExisting = false;
      if (matched && candidate.expiresAt !== null) {
        const existingTs = await readExistingProfileTimestamp(matched);
        if (existingTs !== null && candidate.expiresAt < existingTs) {
          isOlderThanExisting = true;
          warnings.add("older_than_existing");
        }
      }
      const restriction = this.#importRestriction(candidate.executor);
      const blockedByMissingRt = !candidate.hasRefreshToken && candidate.sourceKind !== "agy_current_keychain";
      return {
        ok: !restriction && !blockedByMissingRt,
        executor: candidate.executor,
        detectedFormat:
          candidate.executor === "codex"
            ? "codex_auth_json"
            : candidate.executor === "claude"
              ? "claude_oauth_json"
              : "agy_oauth_json",
        suggestedName: candidate.suggestedName,
        email: candidate.email,
        displayName: candidate.displayName,
        orgOrWorkspace: candidate.orgOrWorkspace,
        plan: candidate.plan,
        expiresAt: candidate.expiresAt,
        hasRefreshToken: candidate.hasRefreshToken,
        isSetupToken: false,
        credentialHint: candidate.pathHint.slice(0, 64),
        matchedProfileId: matched?.id ?? null,
        matchedProfileName: matched?.name ?? null,
        ...(!restriction && matched?.mode === "managed" && input.targetProfileId
          ? { overwriteReview: this.#review(matched, input.candidateId).review }
          : {}),
        isOlderThanExisting,
        warnings: [...warnings],
        errorCode: restriction?.code ?? (blockedByMissingRt ? "missing_refresh_token" : null),
        errorMessage:
          restriction?.message ??
          (blockedByMissingRt ? "Discovered credential does not contain a refresh token" : null),
      };
    }

    const parsed = this.parsePayload(input.executor, input.rawPayload, input.format);
    const warnings = new Set<AccountImportWarning>();
    if (parsed.ok && !parsed.isSetupToken) {
      warnings.add("single_use_rt_shared");
    }
    if (!parsed.hasRefreshToken && !parsed.isSetupToken) {
      warnings.add("missing_refresh_token");
    }
    if (parsed.expiresAt !== null && parsed.expiresAt < now && !parsed.hasRefreshToken && !parsed.isSetupToken) {
      warnings.add("expired");
    }
    const matched = parsed.ok
      ? this.findMatchedProfile(input.executor, {
          targetProfileId: input.targetProfileId,
          email: parsed.email,
        })
      : null;

    let isOlderThanExisting = false;
    if (matched && parsed.credentialTimestamp !== null) {
      const existingTs = await readExistingProfileTimestamp(matched);
      if (existingTs !== null && parsed.credentialTimestamp < existingTs) {
        isOlderThanExisting = true;
        warnings.add("older_than_existing");
      }
    }

    const restriction = this.#importRestriction(parsed.executor);
    return {
      ok: !restriction && parsed.ok,
      executor: parsed.executor,
      detectedFormat: parsed.detectedFormat,
      suggestedName: parsed.suggestedName,
      email: parsed.email,
      displayName: parsed.displayName,
      orgOrWorkspace: parsed.orgOrWorkspace,
      plan: parsed.plan,
      expiresAt: parsed.expiresAt,
      hasRefreshToken: parsed.hasRefreshToken,
      isSetupToken: parsed.isSetupToken,
      credentialHint: parsed.credentialHint,
      matchedProfileId: matched?.id ?? null,
      matchedProfileName: matched?.name ?? null,
      ...(!restriction && matched?.mode === "managed" && input.targetProfileId
        ? { overwriteReview: this.#review(matched, input.rawPayload).review }
        : {}),
      isOlderThanExisting,
      warnings: [...warnings],
      errorCode: restriction?.code ?? parsed.errorCode,
      errorMessage: restriction?.message ?? parsed.errorMessage,
    };
  }

  private parsePayload(
    executor: ImportSupportedExecutor,
    rawPayload: string,
    format: ProfileImportFormat,
    opts: { allowOpaqueAgyBlob?: boolean | undefined } = {},
  ): ParsedCredentialPayload {
    if (executor === "codex") return parseCodexImportPayload(rawPayload);
    if (executor === "claude") return parseClaudeImportPayload(rawPayload, format);
    return parseAgyImportPayload(rawPayload, {
      ...(opts.allowOpaqueAgyBlob !== undefined ? { allowOpaqueTokenBlob: opts.allowOpaqueAgyBlob } : {}),
    });
  }

  /** Serial, bounded admission keeps native probes out of the interactive startup path. */
  async addLocalAccounts(signal: AbortSignal, timeoutMs = 8_000): Promise<number> {
    const { found } = await this.#discovery.scan(signal);
    // Prefer new sign-ins, but resume a time-limited pass at the first unchecked
    // source. Otherwise the same slow probes can consume every maintenance window.
    const queue = found.filter(({ candidate }) => !candidate.alreadyManagedProfileId);
    const pending = new Set<string>();
    for (const entry of found) {
      const { alreadyManagedProfileId: id, executor, hasRefreshToken } = entry.candidate;
      if (!id || !hasRefreshToken || pending.has(id) || !this.#profiles.canVerifyImport(executor)) continue;
      if (this.#repo.needsInitialProfileCheck(id, entry.candidate.id)) {
        pending.add(id);
        queue.push(entry);
      }
    }
    const resume = queue.findIndex(({ candidate }) => candidate.id === this.#resumeAtSource);
    if (resume > 0) queue.push(...queue.splice(0, resume));
    this.#resumeAtSource = undefined;
    let added = 0;
    for (const entry of queue) {
      if (signal.aborted) {
        this.#resumeAtSource = entry.candidate.id;
        break;
      }
      const { alreadyManagedProfileId: id, executor } = entry.candidate;
      try {
        if (id) {
          if (this.#repo.needsInitialProfileCheck(id, entry.candidate.id))
            await this.#profiles.probe(id, AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]));
          continue;
        }
        const input = automaticProfileImport(entry.candidate);
        if (!input || !this.#profiles.canVerifyImport(executor)) continue;
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
        await this.#importDiscovered(input, deadline, entry);
        added++;
      } catch {
        // A missing file, duplicate, revoked login or unavailable CLI is local to this source.
      }
    }
    return added;
  }

  async import(input: ProfileImportRequest, signal?: AbortSignal): Promise<ProfileImportResult> {
    if (input.kind === "discovered") {
      return this.#importDiscovered(input, signal);
    }
    return this.#importPayload(input, signal);
  }

  async #importDiscovered(
    input: Extract<ProfileImportRequest, { kind: "discovered" }>,
    signal?: AbortSignal,
    scanned?: InternalDiscoveredCandidate,
  ): Promise<ProfileImportResult> {
    const resolved = scanned ?? (await this.#discovery.resolveCandidate(input.candidateId, signal));
    if (!resolved) {
      throw new ProfileError(404, "candidate_not_found", "Discovered account candidate not found; scan again");
    }
    const { candidate, absPath, rawEntryJson } = resolved;
    const restriction = this.#importRestriction(candidate.executor);
    if (restriction) throw restriction;
    const mode = input.mode ?? candidate.recommendedMode;
    const warnings = new Set<AccountImportWarning>(candidate.warnings);
    if (input.automatic) {
      if (
        !canAutoAddAccount(candidate) ||
        input.targetProfileId ||
        input.forceOverwrite ||
        input.allowKeychainRead ||
        input.skipProbe ||
        mode !== candidate.recommendedMode
      ) {
        throw new ProfileError(409, "profile_changed", "This login cannot be added automatically");
      }
      signal?.throwIfAborted();
      this.#discovery.assertNewSource(resolved);
    }

    // Case 1: Mount standalone local directory as external (zero-copy, shares RT rotation, delete never touches disk).
    if (candidate.sourceKind === "external_dir" && mode === "external") {
      if (!absPath) {
        throw new ProfileError(400, "invalid_path", "External profile path is unavailable");
      }
      if (!candidate.hasRefreshToken) {
        throw new ProfileError(
          422,
          "missing_refresh_token",
          "Discovered directory has no refresh token; sign in again before mounting",
        );
      }
      const existing = this.findMatchedProfile(candidate.executor, {
        targetProfileId: input.targetProfileId,
        canonicalDir: absPath,
      });
      if (
        input.targetProfileId &&
        (!existing || existing.mode !== "external" || resolve(existing.directory) !== resolve(absPath))
      ) {
        throw new ProfileError(409, "profile_changed", "Select the mounted profile for this directory");
      }
      if (existing) {
        const probe = input.skipProbe
          ? { state: "unknown" as const, account: existing.lastAccountSummary }
          : await this.#probeSafely(existing.id, warnings, signal);
        return {
          profile: this.#repo.agentProfile(existing.id) ?? existing,
          probe,
          warnings: [...warnings],
          updatedExisting: true,
        };
      }

      const created = await this.#profiles.create(
        {
          mode: "external",
          executor: candidate.executor,
          name: (input.name ?? candidate.suggestedName).slice(0, 80),
          directory: absPath,
        },
        { stage: true, pending: true },
      );
      if (input.automatic) {
        signal?.throwIfAborted();
        if (created.directory !== absPath) throw conflict();
        this.#discovery.assertNewSource(resolved);
      }
      const enriched: AgentProfile = {
        ...created,
        origin: "discovered",
        sourceHint: candidate.pathHint,
        updatedAt: Date.now(),
      };
      this.#repo.write(() =>
        this.#repo.saveAgentProfile(enriched, {
          emit: false,
          initialCheckSource: input.automatic ? candidate.id : undefined,
        }),
      );

      if (input.skipProbe) {
        warnings.add("verify_deferred");
        this.#repo.emitProfilesUpdated();
        return {
          profile: enriched,
          probe: { state: "unknown", account: enriched.lastAccountSummary },
          warnings: [...warnings],
          updatedExisting: false,
        };
      }

      const probe = await this.#probeOrRollbackNew(enriched.id, warnings, signal);
      this.#repo.emitProfilesUpdated();
      return {
        profile: this.#repo.agentProfile(enriched.id) ?? enriched,
        probe,
        warnings: [...warnings],
        updatedExisting: false,
      };
    }

    // Case 2: Clone discovered directory / export / agy file / explicit agy Keychain into a Managed profile.
    let rawPayload: string | null = rawEntryJson ?? null;
    let allowOpaqueAgyBlob = false;

    if (candidate.sourceKind === "agy_current_keychain") {
      if (!input.allowKeychainRead) {
        throw new ProfileError(
          400,
          "keychain_consent_required",
          "Explicit user consent (allowKeychainRead: true) is required to import Antigravity login from macOS Keychain",
        );
      }
      rawPayload = await this.#readAgyKeychainSecret(this.#getBaseEnv(), signal);
      if (!rawPayload) {
        throw new ProfileError(
          404,
          "keychain_read_failed",
          "Could not read Antigravity credential from macOS Keychain (denied or missing)",
        );
      }
      allowOpaqueAgyBlob = true;
      warnings.delete("keychain_requires_consent");
      warnings.add("single_use_rt_shared");
    } else if (candidate.sourceKind === "agy_current_file") {
      allowOpaqueAgyBlob = true;
      warnings.add("single_use_rt_shared");
    } else if (candidate.sourceKind === "external_dir" && absPath) {
      warnings.add("single_use_rt_shared");
      if (candidate.executor === "codex") {
        rawPayload = await readFile(join(absPath, "auth.json"), "utf8").catch(() => null);
      } else if (candidate.executor === "claude") {
        rawPayload =
          (await readFile(join(absPath, ".credentials.json"), "utf8").catch(() => null)) ??
          (await readFile(join(absPath, "credentials.json"), "utf8").catch(() => null));
      }
    }

    if (!rawPayload) {
      throw new ProfileError(404, "credential_unreadable", "Could not read credential file for discovered candidate");
    }

    const parsed = this.parsePayload(candidate.executor, rawPayload, "auto", { allowOpaqueAgyBlob });
    if (!parsed.ok) {
      throw new ProfileError(
        422,
        parsed.errorCode ?? "invalid_credential",
        parsed.errorMessage ?? "Invalid credential",
      );
    }

    return this.#commitParsedIntoManagedProfile(parsed, {
      name:
        input.name ??
        (input.targetProfileId && this.#profiles.get(input.targetProfileId)?.name) ??
        candidate.suggestedName,
      origin: "discovered",
      sourceHint: candidate.pathHint,
      targetProfileId: input.targetProfileId ?? null,
      source: input.candidateId,
      automaticSource: input.automatic ? resolved : undefined,
      overwriteVersion: input.overwriteVersion,
      forceOverwrite: input.forceOverwrite,
      cloneBaseConfig: input.cloneBaseConfig,
      skipProbe: input.skipProbe,
      warnings,
      signal,
    });
  }

  async #importPayload(
    input: Extract<ProfileImportRequest, { kind: "payload" }>,
    signal?: AbortSignal,
  ): Promise<ProfileImportResult> {
    const parsed = this.parsePayload(input.executor, input.rawPayload, input.format);
    if (!parsed.ok) {
      throw new ProfileError(
        422,
        parsed.errorCode ?? "invalid_credential",
        parsed.errorMessage ?? "Invalid credential",
      );
    }
    const warnings = new Set<AccountImportWarning>();
    if (!parsed.isSetupToken) warnings.add("single_use_rt_shared");
    const sourceHint = parsed.isSetupToken
      ? "setup-token"
      : parsed.detectedFormat === "codex_auth_json"
        ? "auth.json"
        : parsed.detectedFormat === "claude_oauth_json"
          ? "claude-oauth"
          : "google-oauth";

    return this.#commitParsedIntoManagedProfile(parsed, {
      name:
        input.name ??
        (input.targetProfileId && this.#profiles.get(input.targetProfileId)?.name) ??
        parsed.suggestedName,
      origin: "imported",
      sourceHint,
      targetProfileId: input.targetProfileId ?? null,
      source: input.rawPayload,
      overwriteVersion: input.overwriteVersion,
      forceOverwrite: input.forceOverwrite,
      cloneBaseConfig: input.cloneBaseConfig,
      skipProbe: input.skipProbe,
      warnings,
      signal,
    });
  }

  async #commitParsedIntoManagedProfile(
    parsed: ParsedCredentialPayload,
    opts: {
      name: string;
      origin: "discovered" | "imported";
      sourceHint: string;
      targetProfileId: string | null;
      source: string;
      automaticSource?: InternalDiscoveredCandidate | undefined;
      overwriteVersion?: string | undefined;
      forceOverwrite: boolean;
      cloneBaseConfig: boolean;
      skipProbe: boolean;
      warnings: Set<AccountImportWarning>;
      signal?: AbortSignal | undefined;
    },
  ): Promise<ProfileImportResult> {
    const restriction = this.#importRestriction(parsed.executor);
    if (restriction) throw restriction;
    let targetExisting: AgentProfile | null = null;
    if (opts.targetProfileId) {
      targetExisting = this.#repo.agentProfile(opts.targetProfileId);
      if (!targetExisting) {
        throw new ProfileError(404, "not_found", "Target isolated profile not found");
      }
      if (targetExisting.executor !== parsed.executor) {
        throw new ProfileError(400, "executor_mismatch", "Target profile belongs to a different executor");
      }
      if (targetExisting.mode !== "managed") {
        throw new ProfileError(
          400,
          "external_profile_readonly",
          "Cannot overwrite credentials inside an external mounted profile; import as a new managed profile instead",
        );
      }
      if (!opts.forceOverwrite && parsed.credentialTimestamp !== null) {
        const existingTs = await readExistingProfileTimestamp(targetExisting);
        if (existingTs !== null && parsed.credentialTimestamp < existingTs) {
          throw new ProfileError(
            409,
            "older_credential",
            "Incoming credential appears older than the profile's existing credential; pass forceOverwrite to override",
          );
        }
      }
    }

    const profile =
      targetExisting ??
      (await this.#profiles.create(
        {
          mode: "managed",
          executor: parsed.executor,
          name: opts.name.slice(0, 80),
          cloneBaseConfig: opts.cloneBaseConfig,
        },
        { stage: true, signal: opts.signal },
      ));
    const lease = this.#profiles.acquireLogin(profile.executor, profile);
    const id = newId("import");
    const prepared: AgentProfile = {
      ...profile,
      configRevision: newId("cfg"),
      loginUnconfirmed: true,
      lastAccountSummary: null,
      importRecovery: { id, phase: "prepared", canRollback: Boolean(targetExisting) },
      updatedAt: Math.max(Date.now(), profile.updatedAt + 1),
    };
    const published: AgentProfile = {
      ...prepared,
      name: opts.name.slice(0, 80) || profile.name,
      origin: opts.origin,
      sourceHint: opts.sourceHint.slice(0, 256),
      vaultSecretBacked: Boolean(parsed.vaultSecret),
      authCredentialHint: parsed.credentialHint,
      importRecovery: { id, phase: "published", canRollback: Boolean(targetExisting) },
    };
    const journal: ImportJournal = {
      id,
      profileId: profile.id,
      previous: targetExisting,
      files: [],
      expectedAccountId: parsed.expectedAccountId ?? null,
      expectedOrganizationId: parsed.expectedOrganizationId ?? null,
    };
    let staged = false;
    try {
      opts.signal?.throwIfAborted();
      const verifyTarget = () => {
        lease.check();
        if (opts.automaticSource) {
          opts.signal?.throwIfAborted();
          this.#discovery.assertNewSource(opts.automaticSource);
        }
        if (!targetExisting) return;
        const current = this.#profiles.get(profile.id);
        if (
          !current ||
          current.importRecovery ||
          current.configRevision !== profile.configRevision ||
          current.updatedAt !== profile.updatedAt
        )
          throw conflict();
        const { active, review } = this.#review(current, opts.source);
        if (active || review.version !== opts.overwriteVersion) {
          throw new ProfileError(
            409,
            "profile_changed",
            "Review the current profile and its references before overwriting",
          );
        }
      };
      verifyTarget();
      const dir = this.#directory(prepared);
      mkdirSync(dir, { mode: 0o700 });
      staged = true;
      stageImport(this.#repo, dir, profile, parsed, journal);
      verifyTarget();
      this.#repo.write(() => this.#repo.saveAgentProfile(prepared));
      publishFiles(dir, prepared, journal.files);
      const publish = () =>
        this.#repo.saveAgentProfile(published, { initialCheckSource: opts.automaticSource?.candidate.id });
      if (profile.vaultSecretBacked || parsed.vaultSecret) {
        this.#vault.publishWithSecrets(() => {
          if (profile.vaultSecretBacked) {
            const old = this.#vault.readInternalSecret(PROFILE_OAUTH_VAULT_NAMESPACE, profile.id);
            if (!old) throw conflict();
            this.#vault.setInternalSecret(BACKUP_NAMESPACE, id, old);
          }
          this.#vault.setInternalSecret(PROFILE_OAUTH_VAULT_NAMESPACE, profile.id, parsed.vaultSecret ?? null);
          publish();
        });
      } else this.#repo.write(publish);
      let probe: ProfileProbeResult = { state: "unknown", account: null };
      if (!opts.skipProbe) {
        try {
          const deadline = AbortSignal.timeout(20_000);
          probe = await this.#profiles.probe(
            profile.id,
            opts.signal ? AbortSignal.any([deadline, opts.signal]) : deadline,
            { lease },
          );
        } catch (error) {
          if (error instanceof ProfileError) throw error;
          // A transport failure leaves the published operation available for review.
        }
      }
      lease.check();
      const current = this.#profiles.get(profile.id);
      if (!current || current.configRevision !== published.configRevision) throw conflict();
      if (probe.state === "unauthenticated") {
        this.#restore(current);
        throw new ProfileError(
          422,
          "credential_invalid",
          "Credential verification failed. The import was rolled back.",
        );
      }
      if (current.loginUnconfirmed) opts.warnings.add("verify_deferred");
      return { profile: current, probe, warnings: [...opts.warnings], updatedExisting: Boolean(targetExisting) };
    } catch (err) {
      const current = this.#profiles.get(profile.id);
      if (current?.importRecovery?.id === id && current.importRecovery.phase === "prepared") {
        try {
          this.#restore(current);
        } catch {
          throw conflict();
        }
      } else if (staged && current?.importRecovery?.id !== id) this.#discard(prepared);
      if (!targetExisting && !this.#profiles.get(profile.id)) {
        // Do not recursively erase files a CLI or external editor added.
        try {
          rmdirSync(profile.directory);
        } catch {
          /* Retain any unexpected contents. */
        }
      }
      if (err instanceof ProfileError) throw err;
      throw new ProfileError(409, "import_failed", "Could not safely publish the account import");
    } finally {
      lease.release();
    }
  }

  async #probeSafely(
    profileId: string,
    warnings: Set<AccountImportWarning>,
    signal?: AbortSignal,
  ): Promise<ProfileProbeResult> {
    try {
      const res = await this.#profiles.probe(profileId, signal);
      if (res.state === "unknown") warnings.add("verify_deferred");
      return res;
    } catch {
      warnings.add("verify_deferred");
      return { state: "unknown", account: this.#repo.agentProfile(profileId)?.lastAccountSummary ?? null };
    }
  }

  async #probeOrRollbackNew(
    profileId: string,
    warnings: Set<AccountImportWarning>,
    signal?: AbortSignal,
  ): Promise<ProfileProbeResult> {
    try {
      const res = await this.#profiles.probe(profileId, signal, { emit: false });
      if (res.state === "unauthenticated") {
        await this.#profiles.remove(profileId, { emit: false, rollback: true }).catch(() => {});
        throw new ProfileError(
          422,
          "credential_invalid",
          "Discovered account failed live verification (unauthenticated or revoked)",
        );
      }
      if (res.state === "unknown") warnings.add("verify_deferred");
      return res;
    } catch (err) {
      if (err instanceof ProfileError) throw err;
      warnings.add("verify_deferred");
      return { state: "unknown", account: this.#repo.agentProfile(profileId)?.lastAccountSummary ?? null };
    }
  }
}
