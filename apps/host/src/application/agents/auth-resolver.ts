// Effective auth binding resolution (Agent > Workspace > Project > Executor default > Native / Host env)
// and Vault MCP secret env injection.
import {
  AGY_API_KEY_MODE_ENV,
  AgentError,
  MAGPIE_ACP_BINDING_ENV,
  MAGPIE_ACP_KEY_ENV,
  MAGPIE_ACP_URL_ENV,
  vaultEnvVarName,
} from "@ramulus/agents";
import {
  type AccountSummary,
  type Agent,
  type AgentAuthHooks,
  accountQuotaDenied,
  type ExecutorBindingTarget,
  type ExecutorId,
  type ExecutorInfo,
  type HostCredentialKind,
  isExecutorCompatibleWithProvider,
  isVerifiedMeteredCredential,
  type LibraryAdoption,
  resolveProviderBaseUrl,
  resolveProviderProtocol,
  selectLibraryAccount,
  type TurnAccountAttempt,
  verifiedNativePin,
} from "@ramulus/core";
import { type AccountPoolService, accountPoolMemberTargetKey } from "../../agents/account-pools.ts";
import { profileLaunchConfig } from "../../agents/profiles.ts";
import type { SecretVault } from "../../security/vault.ts";
import type { Repo } from "../../storage/repo.ts";
import {
  accountHash,
  accountSource,
  hasSharedLoginProbe,
  matchesSharedReference,
  nativePinKey,
  profileReady,
  sharedLoginConflict,
  sharedSubjectIdentity,
} from "./account-target.ts";
import { findEffectiveBinding } from "./library-account.ts";

export interface ResolvedAgentLaunchAuth {
  organization?: string | null;
  accountRoute?: Omit<TurnAccountAttempt, "at" | "outcome" | "reason">;
  env: Record<string, string>;
  extraArgs: string[];
  binaryOverride: string | null;
  scopedBinding?: boolean;
  /** Resolved pool ID when the effective binding target is an `account_pool`. */
  resolvedPoolId?: string | null;
  /** Resolved pool member ID when an `account_pool` selected a healthy member. */
  resolvedPoolMemberId?: string | null;
  /** Human-readable label of the selected pool member. */
  resolvedPoolLabel?: string | null;
  /** Canonical target identity (e.g. `profile:<id>`, `cred:<id>`, `native_default`) for per-account native sessions. */
  resolvedTargetKey?: string | null;
  resolvedProfileId?: string;
}

function normalizeAnthropicBaseUrl(url: string): string {
  return url.replace(/\/+$/, "").replace(/\/v1$/i, "");
}

function resolveGooseProvider(pLower: string, proto: ReturnType<typeof resolveProviderProtocol>): string | null {
  if (proto === "anthropic") return "anthropic";
  if (proto === "gemini") return "google";
  if (pLower === "openrouter") return "openrouter";
  if (pLower === "xai" || pLower === "grok" || pLower === "grok-build") return "xai";
  if (proto === "openai") return "openai";
  return null;
}

function injectCredentialEnv(
  executor: ExecutorId,
  provider: string,
  kind: HostCredentialKind,
  baseUrl: string | null,
  secrets: Record<string, string>,
  target: Record<string, string>,
) {
  const apiKey = secrets.apiKey ?? secrets.token ?? secrets.bearerToken ?? "";
  const pLower = provider.toLowerCase();
  const proto = resolveProviderProtocol(provider, kind);
  const trimmedBaseUrl = baseUrl?.trim() || null;
  const effectiveBaseUrl =
    trimmedBaseUrl ||
    (pLower !== "openai" && pLower !== "anthropic" && pLower !== "google" && pLower !== "gemini"
      ? resolveProviderBaseUrl(provider, null)
      : null);

  // Explicit single-protocol executors take precedence so gateways (e.g. Magpie / custom gateways)
  // inject the exact environment variables expected by that executor.
  if (executor === "claude") {
    if (apiKey) target.ANTHROPIC_API_KEY = apiKey;
    if (effectiveBaseUrl) target.ANTHROPIC_BASE_URL = normalizeAnthropicBaseUrl(effectiveBaseUrl);
    return;
  }
  if (executor === "codex") {
    if (apiKey) target.OPENAI_API_KEY = apiKey;
    if (effectiveBaseUrl) target.OPENAI_BASE_URL = effectiveBaseUrl;
    return;
  }
  if (executor === "gemini" || executor === "agy") {
    if (apiKey) {
      target.GEMINI_API_KEY = apiKey;
      if (executor === "agy") target[AGY_API_KEY_MODE_ENV] = "1";
    }
    if (effectiveBaseUrl) target.GOOGLE_GEMINI_BASE_URL = effectiveBaseUrl;
    return;
  }
  if (executor === "factory-droid") {
    if (pLower === "factory" && kind === "api_key" && apiKey) target.FACTORY_API_KEY = apiKey;
    return;
  }
  if (executor === "deepseek-harness") {
    if (apiKey) target.DEEPSEEK_API_KEY = apiKey;
    if (effectiveBaseUrl) target.DEEPSEEK_BASE_URL = effectiveBaseUrl;
    return;
  }
  if (executor === "copilot") {
    if (apiKey) target.COPILOT_GITHUB_TOKEN = apiKey;
    return;
  }
  if (executor === "grok" && (pLower === "xai" || pLower === "grok" || pLower === "grok-build")) {
    if (apiKey) target.XAI_API_KEY = apiKey;
    const grokBaseUrl = trimmedBaseUrl || (kind === "custom_gateway" ? effectiveBaseUrl : null);
    if (grokBaseUrl) target.GROK_MODELS_BASE_URL = grokBaseUrl;
    return;
  }
  if (executor === "qoder") {
    if (apiKey) target.QODER_API_KEY = apiKey;
    return;
  }
  if (executor === "devin") {
    if (apiKey) target.DEVIN_API_KEY = apiKey;
    return;
  }
  if (executor === "kiro") {
    if (apiKey) target.KIRO_API_KEY = apiKey;
    return;
  }
  if (executor === "codebuddy") {
    if (apiKey) target.CODEBUDDY_API_KEY = apiKey;
    if (effectiveBaseUrl) target.CODEBUDDY_INTERNET_ENVIRONMENT = effectiveBaseUrl;
    return;
  }
  if (executor === "kimi" && (pLower === "kimi" || pLower === "moonshot" || pLower === "moonshotai")) {
    if (apiKey) {
      target.KIMI_API_KEY = apiKey;
      target.MOONSHOT_API_KEY = apiKey;
    }
    if (effectiveBaseUrl) {
      target.KIMI_BASE_URL = effectiveBaseUrl;
      target.OPENAI_BASE_URL = effectiveBaseUrl;
    }
    return;
  }

  // Multi-provider executors (opencode, pi, cline, goose, omp, grok, kimi, hermes, etc.) route by protocol + provider.
  if (executor === "goose" && !target.GOOSE_PROVIDER?.trim()) {
    const gooseProvider = resolveGooseProvider(pLower, proto);
    if (gooseProvider) target.GOOSE_PROVIDER = gooseProvider;
  }

  if (proto === "anthropic") {
    if (apiKey) target.ANTHROPIC_API_KEY = apiKey;
    if (effectiveBaseUrl) target.ANTHROPIC_BASE_URL = effectiveBaseUrl;
    return;
  }
  if (proto === "gemini") {
    if (apiKey) {
      target.GEMINI_API_KEY = apiKey;
      if (executor === "goose") target.GOOGLE_API_KEY = apiKey;
    }
    if (effectiveBaseUrl) target.GOOGLE_GEMINI_BASE_URL = effectiveBaseUrl;
    return;
  }
  if (pLower === "deepseek") {
    if (apiKey) target.DEEPSEEK_API_KEY = apiKey;
    if (effectiveBaseUrl) target.DEEPSEEK_BASE_URL = effectiveBaseUrl;
    if (apiKey) target.OPENAI_API_KEY = apiKey;
    if (effectiveBaseUrl) {
      target.OPENAI_BASE_URL = effectiveBaseUrl;
      if (executor === "goose") target.OPENAI_HOST = effectiveBaseUrl;
    }
    return;
  }
  if (pLower === "openrouter") {
    if (apiKey) target.OPENROUTER_API_KEY = apiKey;
    if (apiKey) target.OPENAI_API_KEY = apiKey;
    if (effectiveBaseUrl) target.OPENAI_BASE_URL = effectiveBaseUrl;
    return;
  }
  if (pLower === "github") {
    if (apiKey) target.COPILOT_GITHUB_TOKEN = apiKey;
    return;
  }
  if (pLower === "xai" || pLower === "grok" || pLower === "grok-build") {
    if (apiKey) target.XAI_API_KEY = apiKey;
    const grokBaseUrl = trimmedBaseUrl || (kind === "custom_gateway" ? effectiveBaseUrl : null);
    if (grokBaseUrl) target.GROK_MODELS_BASE_URL = grokBaseUrl;
    return;
  }
  if (pLower === "qoder") {
    if (apiKey) target.QODER_API_KEY = apiKey;
    return;
  }
  if (pLower === "devin") {
    if (apiKey) target.DEVIN_API_KEY = apiKey;
    return;
  }
  if (pLower === "kiro") {
    if (apiKey) target.KIRO_API_KEY = apiKey;
    return;
  }
  if (pLower === "codebuddy") {
    if (apiKey) target.CODEBUDDY_API_KEY = apiKey;
    if (effectiveBaseUrl) target.CODEBUDDY_INTERNET_ENVIRONMENT = effectiveBaseUrl;
    return;
  }
  if (pLower === "kimi" || pLower === "moonshot" || pLower === "moonshotai") {
    if (apiKey) {
      target.KIMI_API_KEY = apiKey;
      target.MOONSHOT_API_KEY = apiKey;
      target.OPENAI_API_KEY = apiKey;
    }
    if (effectiveBaseUrl) {
      target.KIMI_BASE_URL = effectiveBaseUrl;
      target.OPENAI_BASE_URL = effectiveBaseUrl;
      if (executor === "goose") target.OPENAI_HOST = effectiveBaseUrl;
    }
    return;
  }
  if (pLower === "nous" || pLower === "hermes") {
    if (apiKey) {
      target.NOUS_API_KEY = apiKey;
      target.OPENAI_API_KEY = apiKey;
    }
    if (effectiveBaseUrl) {
      target.OPENAI_BASE_URL = effectiveBaseUrl;
      if (executor === "goose") target.OPENAI_HOST = effectiveBaseUrl;
    }
    return;
  }
  if (proto === "openai") {
    if (apiKey) target.OPENAI_API_KEY = apiKey;
    if (effectiveBaseUrl) {
      target.OPENAI_BASE_URL = effectiveBaseUrl;
      if (executor === "goose") target.OPENAI_HOST = effectiveBaseUrl;
    }
  }
}

export class AuthResolver {
  #sharedLogin: ((executor: ExecutorId) => AccountSummary | undefined) | null = null;
  readonly #repo: Repo;
  readonly #vault: SecretVault;
  #accountPools: AccountPoolService | null = null;
  #executorInfo?: (executor: ExecutorId) => ExecutorInfo | null;
  #nativePin: ((executor: ExecutorId) => AgentAuthHooks["pinAccount"]) | null = null;
  #resolveCustomApiKeyEnvVar: ((executor: ExecutorId) => string | null | undefined) | null = null;

  constructor(repo: Repo, vault: SecretVault, accountPools?: AccountPoolService | null) {
    this.#repo = repo;
    this.#vault = vault;
    this.#accountPools = accountPools ?? null;
  }

  #requireVault(): void {
    if (!this.#vault.available) {
      throw new AgentError("auth_required", "The credential vault is unavailable. Restore it before launching.");
    }
  }

  #secrets(id: string) {
    this.#requireVault();
    const record = this.#vault.readSecrets(id);
    if (!record) {
      throw new AgentError("auth_required", "The selected credential cannot be read. Check your credentials.");
    }
    return record.secrets;
  }

  #mcpSecret(id: string, field?: string | null, bearer = false): string {
    const secrets = this.#secrets(id);
    const value = field
      ? secrets[field]
      : ((bearer ? secrets.bearerToken : undefined) ?? secrets.apiKey ?? Object.values(secrets)[0]);
    if (typeof value !== "string" || !value.trim()) {
      throw new AgentError("auth_required", "A required MCP credential is missing. Check the server configuration.");
    }
    return value;
  }

  #resolveMcpSecrets(adoption: LibraryAdoption, profileId: string | undefined, env: Record<string, string>) {
    for (const { server } of selectLibraryAccount(adoption, profileId).servers) {
      if (server.transport === "stdio") {
        // Argument references are resolved by the MCP transport. Check them
        // without ever copying the secret into command-line arguments.
        for (const arg of server.localOverride?.args ?? server.args ?? []) {
          for (const [, id, field] of arg.matchAll(/vault:([A-Za-z0-9_-]+):([A-Za-z0-9_.-]+)/g)) {
            if (id && field) this.#mcpSecret(id, field);
          }
        }
        const effectiveEnv = server.localOverride?.env ?? server.env;
        for (const entry of effectiveEnv) {
          if (!entry.credentialId) continue;
          env[entry.variable] = this.#mcpSecret(entry.credentialId, entry.credentialField);
        }
      } else {
        if (server.oauth) this.#requireVault();
        if (server.oauth?.clientSecretCredentialId) {
          const secrets = this.#secrets(server.oauth.clientSecretCredentialId);
          if (!(secrets.clientSecret ?? secrets.apiKey ?? Object.values(secrets)[0])?.trim()) {
            throw new AgentError("auth_required", "The configured MCP OAuth credential is unavailable.");
          }
        }
        const activeAcct = server.activeHeaderAccountId
          ? server.headerAccounts?.find((a) => a.id === server.activeHeaderAccountId)
          : undefined;
        if (server.activeHeaderAccountId && !activeAcct) {
          throw new AgentError("auth_required", "The selected MCP account is unavailable.");
        }
        const effectiveBearerCredId =
          activeAcct && activeAcct.bearerCredentialId !== undefined
            ? activeAcct.bearerCredentialId
            : server.bearerCredentialId;
        const effectiveBearerEnv =
          activeAcct && activeAcct.bearerTokenEnv !== undefined ? activeAcct.bearerTokenEnv : server.bearerTokenEnv;
        const effectiveHeaders =
          activeAcct && activeAcct.headers.length > 0 ? activeAcct.headers : (server.headers ?? []);

        if (effectiveBearerCredId) {
          const varName = effectiveBearerEnv ?? vaultEnvVarName(effectiveBearerCredId, "bearerToken");
          env[varName] = this.#mcpSecret(effectiveBearerCredId, null, true);
        }
        for (const header of effectiveHeaders) {
          if (!header.credentialId) continue;
          const field = header.credentialField ?? "apiKey";
          env[vaultEnvVarName(header.credentialId, field)] = this.#mcpSecret(
            header.credentialId,
            header.credentialField,
          );
        }
      }
    }
  }

  setAccountPoolService(pools: AccountPoolService | null): void {
    this.#accountPools = pools;
  }

  setExecutorInfo(read: (executor: ExecutorId) => ExecutorInfo | null) {
    this.#executorInfo = read;
  }

  /** A native account reference is a constraint, never an implicit switch of the shared native store. */
  nativeAccountMatches(
    executor: ExecutorId,
    workspaceId: string,
    target: Extract<ExecutorBindingTarget, { kind: "native_account" }>,
  ) {
    const info = this.#executorInfo?.(executor);
    if (!hasSharedLoginProbe(this.#repo, executor, info)) return false;
    return (
      Boolean(verifiedNativePin(info, target, Date.now())) ||
      matchesSharedReference(this.#repo, info, executor, workspaceId, target)
    );
  }

  /** Discovery has to read the native account before a pin can be checked. */
  resolveForProbe(executor: ExecutorId) {
    const binding = findEffectiveBinding(this.#repo, "", executor);
    return this.resolveForTarget(
      {
        workspaceId: "",
        executor,
        ...(binding?.target.kind === "native_account"
          ? { authBindingOverride: { kind: "native_default" as const } }
          : {}),
      },
      null,
      "probe",
    );
  }

  setNativePinResolver(resolve: (executor: ExecutorId) => AgentAuthHooks["pinAccount"]): void {
    this.#nativePin = resolve;
  }

  setSharedLoginResolver(resolve: (executor: ExecutorId) => AccountSummary | undefined): void {
    this.#sharedLogin = resolve;
  }

  setCustomApiKeyEnvVarResolver(resolver: ((executor: ExecutorId) => string | null | undefined) | null): void {
    this.#resolveCustomApiKeyEnvVar = resolver;
  }

  /** Returns the effective account pool ID bound to an Agent / Workspace+Executor target, or null if not pool-backed. */
  effectivePoolIdForTarget(target: {
    workspaceId: string;
    executor: ExecutorId;
    authBindingOverride?: Agent["authBindingOverride"];
  }): string | null {
    const binding = findEffectiveBinding(this.#repo, target.workspaceId, target.executor);
    const effective = target.authBindingOverride ?? binding?.target ?? { kind: "native_default" as const };
    return effective.kind === "account_pool" ? effective.poolId : null;
  }

  /**
   * Resolve child-process env, extraArgs, and binaryOverride for an Agent or Workspace+Executor target.
   * Priority: authBindingOverride > Workspace binding > Project binding > Executor default > Native default.
   */
  resolveForTarget(
    target: {
      workspaceId: string;
      executor: ExecutorId;
      authBindingOverride?: Agent["authBindingOverride"] | ExecutorBindingTarget | null | undefined;
      poolLease?: Agent["poolLease"];
      excludePoolMemberIds?: readonly string[];
      activePoolLeaseCounts?: ReadonlyMap<string, number>;
      model?: string | null | undefined;
    },
    adoption: LibraryAdoption | null,
    purpose: "launch" | "list_native_sessions" | "probe" = "launch",
  ): ResolvedAgentLaunchAuth {
    const env: Record<string, string> = {};
    const extraArgs: string[] = [];
    let binaryOverride: string | null = null;
    let resolvedProfileId: string | undefined;
    let resolvedPoolId: string | null = null;
    let resolvedPoolMemberId: string | null = null;
    let resolvedPoolLabel: string | null = null;
    let resolvedTargetKey: string | null = "native_default";
    let route: TurnAccountAttempt["route"] = "native_default";
    let reference: string | null = null;
    let organization: string | null = null;
    let nativeIdentity: string | null = null;
    let independentLogin = false;
    let revision: string | null = null;
    let billing: TurnAccountAttempt["billing"] = "unknown";

    const binding = findEffectiveBinding(this.#repo, target.workspaceId, target.executor);
    if (binding) {
      Object.assign(env, binding.envOverrides);
      if (binding.customBinary) binaryOverride = binding.customBinary;
    }

    const checkRevision = (record: { configRevision?: string | undefined }) => {
      const override = target.authBindingOverride;
      if (
        override &&
        "expectedRevision" in override &&
        override.expectedRevision !== undefined &&
        override.expectedRevision !== (record.configRevision ?? null)
      ) {
        throw new AgentError(
          "auth_required",
          "The selected account configuration changed. Select it again before sending.",
        );
      }
    };
    const checkQuota = (account: AccountSummary | null | undefined) => {
      if (purpose === "launch" && !resolvedPoolId && accountQuotaDenied(account, target.model, Date.now()))
        throw new AgentError("rate_limited", "Check the selected account's usage limits.");
    };
    const applyConcreteTarget = (
      concrete:
        | { kind: "native_default" }
        | {
            kind: "native_account";
            accountId: string;
            provider?: string | undefined;
            organizationId?: string | null | undefined;
            workspaceAccountId?: string | null | undefined;
          }
        | { kind: "host_credential"; credentialId: string }
        | { kind: "isolated_profile"; profileId: string },
    ) => {
      if (
        purpose !== "probe" &&
        (concrete.kind === "native_default" || concrete.kind === "native_account") &&
        !hasSharedLoginProbe(this.#repo, target.executor, this.#executorInfo?.(target.executor))
      )
        throw new AgentError(
          "auth_required",
          "The executor checked a different login. Check the shared login before sending.",
        );
      if (concrete.kind === "isolated_profile") {
        route = concrete.kind;
        resolvedTargetKey = `profile:${concrete.profileId}`;
        const profile = this.#repo.agentProfile(concrete.profileId);
        if (!profile || profile.executor !== target.executor) {
          throw new AgentError(
            "auth_required",
            "This isolated account is no longer available. Choose another account.",
          );
        }
        if (target.authBindingOverride?.kind === "isolated_profile") checkRevision(profile);
        const account = profile.lastAccountSummary;
        independentLogin = profileReady(profile, target.executor, Date.now());
        if (purpose === "launch" && !independentLogin) {
          throw new AgentError("auth_required", "Sign in to the selected isolated account again.");
        }
        checkQuota(account);
        resolvedProfileId = profile.id;
        reference = profile.id;
        revision = profile.configRevision ?? null;
        if (account?.organizationId && account.stableIdentity)
          organization = accountHash([account.provider, account.organizationId]);
        if (profile.lastAccountSummary?.authKind === "subscription_oauth") billing = "subscription";
        if (profile.vaultSecretBacked) this.#requireVault();
        const cfg = profileLaunchConfig(profile, this.#vault);
        if (profile.vaultSecretBacked && (profile.executor !== "claude" || !cfg.env.CLAUDE_CODE_OAUTH_TOKEN?.trim())) {
          throw new AgentError("auth_required", "The isolated account credential is unavailable.");
        }
        Object.assign(env, cfg.env);
        extraArgs.push(...cfg.extraArgs);
      } else if (concrete.kind === "host_credential") {
        resolvedTargetKey = `cred:${concrete.credentialId}`;
        const cred = this.#repo.vaultCredential(concrete.credentialId);
        if (!cred || cred.kind === "mcp_secret" || cred.verifyStatus === "invalid") {
          throw new AgentError("auth_required", "The selected credential is unavailable. Check your credentials.");
        }
        if (target.authBindingOverride?.kind === "host_credential") checkRevision(cred);
        route = cred.kind === "custom_gateway" || cred.provider === "magpie" ? "gateway" : concrete.kind;
        reference = cred.id;
        revision = cred.configRevision ?? null;
        if (isVerifiedMeteredCredential(cred)) {
          billing = "metered";
          independentLogin = true;
        }
        if (cred.organizationId && route !== "gateway")
          organization = accountHash([cred.provider, cred.organizationId]);
        const secrets = this.#secrets(concrete.credentialId);
        const customKeyVar = this.#resolveCustomApiKeyEnvVar?.(target.executor);
        if (
          customKeyVar === undefined &&
          !isExecutorCompatibleWithProvider(target.executor, cred.provider, cred.kind, cred.baseUrl) &&
          !(cred.provider === "magpie" && cred.kind === "custom_gateway" && ["gemini", "agy"].includes(target.executor))
        ) {
          throw new AgentError("auth_required", "The selected credential does not support this executor.");
        }
        const credentialEnv: Record<string, string> = {};
        if (target.executor === "goose" && env.GOOSE_PROVIDER?.trim())
          credentialEnv.GOOSE_PROVIDER = env.GOOSE_PROVIDER;
        if (
          cred.provider === "magpie" &&
          cred.kind === "custom_gateway" &&
          ["kilo", "factory-droid", "minimax-code"].includes(target.executor) &&
          customKeyVar === undefined
        ) {
          credentialEnv[MAGPIE_ACP_URL_ENV] = resolveProviderBaseUrl("magpie", cred.baseUrl) ?? "";
          credentialEnv[MAGPIE_ACP_BINDING_ENV] = concrete.credentialId;
          const gatewayKey = secrets.apiKey ?? secrets.token ?? secrets.bearerToken;
          if (gatewayKey) credentialEnv[MAGPIE_ACP_KEY_ENV] = gatewayKey;
          if (target.executor === "factory-droid" && secrets.factoryApiKey) {
            credentialEnv.FACTORY_API_KEY = secrets.factoryApiKey;
          }
        } else {
          // Legacy custom definitions retain their original provider mapping, even after promotion.
          injectCredentialEnv(
            customKeyVar === undefined ? target.executor : "custom",
            cred.provider,
            cred.kind,
            cred.baseUrl,
            secrets,
            credentialEnv,
          );
        }
        const rawKey = secrets.apiKey ?? secrets.token ?? secrets.bearerToken ?? "";
        if (customKeyVar && rawKey) {
          credentialEnv[customKeyVar] = rawKey;
        }
        if (!Object.keys(credentialEnv).length || (cred.kind === "api_key" && !rawKey.trim())) {
          throw new AgentError("auth_required", "No usable login for the selected credential.");
        }
        Object.assign(env, credentialEnv);
      } else if (concrete.kind === "native_account") {
        route = concrete.kind;
        const pinned = verifiedNativePin(this.#executorInfo?.(target.executor), concrete, Date.now());
        checkQuota(pinned);
        const launch = pinned || !this.#executorInfo ? this.#nativePin?.(target.executor)?.(concrete) : null;
        if (launch && (Object.keys(launch.env).length || launch.extraArgs.length)) {
          independentLogin = Boolean(pinned);
          Object.assign(env, launch.env);
          extraArgs.push(...launch.extraArgs);
          resolvedTargetKey = nativePinKey(concrete);
          if (concrete.provider && concrete.organizationId)
            organization = accountHash([concrete.provider, concrete.organizationId]);
        } else if (
          !concrete.provider &&
          !concrete.workspaceAccountId &&
          !concrete.organizationId &&
          this.nativeAccountMatches(target.executor, target.workspaceId, concrete)
        ) {
          checkQuota(this.#sharedLogin?.(target.executor));
          resolvedTargetKey = `native:${concrete.accountId}`;
        } else {
          throw new AgentError(
            "auth_required",
            "Cannot pin this native account. Use an isolated login or follow the shared login.",
          );
        }
      } else {
        resolvedTargetKey = "native_default";
        if (
          purpose === "launch" &&
          target.workspaceId &&
          sharedLoginConflict(this.#executorInfo?.(target.executor), Date.now())
        )
          throw new AgentError("auth_required", "Check the shared login before sending.");
        const active = this.#sharedLogin?.(target.executor);
        checkQuota(active);
        nativeIdentity = sharedSubjectIdentity(active);
        if (nativeIdentity && active) {
          if (active.organizationId) organization = accountHash([active.provider, active.organizationId]);
        }
      }
    };

    const effectiveTarget = target.authBindingOverride ?? binding?.target ?? { kind: "native_default" as const };
    if (effectiveTarget.kind === "account_pool") {
      resolvedPoolId = effectiveTarget.poolId;
      const selection = this.#accountPools?.selectMember(
        effectiveTarget.poolId,
        {
          workspaceId: target.workspaceId,
          model: target.model,
          currentLease: target.poolLease,
          excludeMemberIds: target.excludePoolMemberIds,
          activeLeaseCounts: target.activePoolLeaseCounts,
        },
        purpose === "probe" && target.model == null && !target.poolLease ? "discovery" : "dispatch",
      );
      if (!selection || selection.pool.executor !== target.executor) {
        throw new AgentError("auth_required", "The selected account pool is unavailable for this executor.");
      }
      checkRevision(selection.pool);
      if (selection.kind === "exhausted")
        throw new AgentError(
          // A missing reset time can also mean a quota check is still pending.
          selection.earliestRecoveryAt !== null ||
            selection.reasons.includes("cooling_down") ||
            selection.reasons.includes("exhausted")
            ? "rate_limited"
            : "auth_required",
          "No account in the selected pool is available. Check account health or choose another account.",
        );
      if (target.poolLease?.poolId === selection.pool.id && target.poolLease.targetKey !== selection.targetKey) {
        throw new AgentError("auth_required", "The account pool assignment changed. Review it before sending.");
      }
      resolvedPoolMemberId = selection.member.id;
      resolvedPoolLabel = selection.label;
      resolvedTargetKey = accountPoolMemberTargetKey(selection.member.target);
      applyConcreteTarget(selection.member.target);
    } else {
      applyConcreteTarget(effectiveTarget);
    }

    if (
      purpose === "launch" &&
      target.workspaceId &&
      !independentLogin &&
      this.#executorInfo?.(target.executor)?.readiness.status === "needs-login"
    ) {
      throw new AgentError("auth_required", "Check the selected account before sending.");
    }

    if (adoption) this.#resolveMcpSecrets(adoption, resolvedProfileId, env);

    const scopedBinding = Boolean(
      target.authBindingOverride ||
        (binding && binding.scope.kind !== "executor_default" && binding.target.kind !== "native_default"),
    );

    return {
      env,
      extraArgs,
      binaryOverride,
      organization,
      accountRoute: {
        source: accountSource(target.authBindingOverride, binding),
        route,
        reference,
        revision,
        billing,
        poolId: resolvedPoolId,
        memberId: resolvedPoolMemberId,
        subject: accountHash([target.executor, resolvedTargetKey, revision, nativeIdentity]),
      },
      ...(scopedBinding ? { scopedBinding: true } : {}),
      resolvedPoolId,
      resolvedPoolMemberId,
      resolvedPoolLabel,
      resolvedTargetKey,
      ...(resolvedProfileId ? { resolvedProfileId } : {}),
    };
  }

  resolveForAgent(agent: Agent, adoption: LibraryAdoption | null): ResolvedAgentLaunchAuth {
    const launch = this.resolveForTarget(
      {
        workspaceId: agent.workspaceId,
        model: agent.model,
        executor: agent.executor,
        authBindingOverride: agent.authBindingOverride,
        poolLease: agent.poolLease,
      },
      adoption,
    );
    // Before launch and send, the runtime requests account-only auth. The
    // router or OAuth proxy may hide the server's original dependencies from
    // the prepared launch adoption. Check them without exporting secrets.
    if (!adoption) {
      const saved = this.#repo.libraryAdoption?.(agent.id);
      if (saved?.servers.length || saved?.accountAdditions)
        this.#resolveMcpSecrets(saved, launch.resolvedProfileId, {});
    }
    return launch;
  }
}
