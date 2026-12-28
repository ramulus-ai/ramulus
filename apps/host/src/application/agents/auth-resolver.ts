// Effective auth binding resolution (Agent > Workspace > Project > Executor default > Native / Host env)
// and Vault MCP secret env injection.
import { createHash } from "node:crypto";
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
} from "@ramulus/core";
import { type AccountPoolService, accountPoolMemberTargetKey } from "../../agents/account-pools.ts";
import { profileLaunchConfig } from "../../agents/profiles.ts";
import type { SecretVault } from "../../security/vault.ts";
import type { Repo } from "../../storage/repo.ts";
import { accountReadback, probesNativeAccount } from "./account-change.ts";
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
    if (!info?.auth || info.readiness.catalogFallback || !probesNativeAccount(this.#repo, executor)) return false;
    const binding = findEffectiveBinding(this.#repo, workspaceId, executor);
    if (
      binding &&
      binding.scope.kind !== "executor_default" &&
      (binding.customBinary || Object.keys(binding.envOverrides).length)
    )
      return false;
    const account = info.auth.accounts.find((item) => item.id === target.accountId);
    return account?.source === "native_store" && accountReadback("switch", target, info.auth) === "observed";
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
    purpose: "launch" | "list_native_sessions" = "launch",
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
    const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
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
        if (
          purpose === "launch" &&
          (profile.loginUnconfirmed ||
            account?.status === "invalid" ||
            account?.status === "expired" ||
            (account?.expiresAt != null && account.expiresAt <= Date.now()))
        ) {
          throw new AgentError("auth_required", "Sign in to the selected isolated account again.");
        }
        resolvedProfileId = profile.id;
        reference = profile.id;
        revision = profile.configRevision ?? null;
        if (account?.organizationId && account.stableIdentity)
          organization = hash([account.provider, account.organizationId]);
        if (profile.lastAccountSummary?.authKind === "subscription_oauth") billing = "subscription";
        const cfg = profileLaunchConfig(profile, this.#vault);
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
        if (isVerifiedMeteredCredential(cred)) billing = "metered";
        if (cred.organizationId && route !== "gateway") organization = hash([cred.provider, cred.organizationId]);
        const secretRec = this.#vault.readSecrets(concrete.credentialId);
        if (!secretRec) {
          throw new AgentError("auth_required", "The selected credential cannot be read. Check your credentials.");
        }
        const customKeyVar = this.#resolveCustomApiKeyEnvVar?.(target.executor);
        if (
          customKeyVar === undefined &&
          !isExecutorCompatibleWithProvider(target.executor, cred.provider, cred.kind) &&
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
          const gatewayKey = secretRec.secrets.apiKey ?? secretRec.secrets.token ?? secretRec.secrets.bearerToken;
          if (gatewayKey) credentialEnv[MAGPIE_ACP_KEY_ENV] = gatewayKey;
          if (target.executor === "factory-droid" && secretRec.secrets.factoryApiKey) {
            credentialEnv.FACTORY_API_KEY = secretRec.secrets.factoryApiKey;
          }
        } else {
          // Legacy custom definitions retain their original provider mapping, even after promotion.
          injectCredentialEnv(
            customKeyVar === undefined ? target.executor : "custom",
            cred.provider,
            cred.kind,
            cred.baseUrl,
            secretRec.secrets,
            credentialEnv,
          );
        }
        const rawKey = secretRec.secrets.apiKey ?? secretRec.secrets.token ?? secretRec.secrets.bearerToken ?? "";
        if (customKeyVar && rawKey) {
          credentialEnv[customKeyVar] = rawKey;
        }
        if (!Object.keys(credentialEnv).length || (cred.kind === "api_key" && !rawKey.trim())) {
          throw new AgentError("auth_required", "No usable login for the selected credential.");
        }
        Object.assign(env, credentialEnv);
      } else if (concrete.kind === "native_account") {
        route = concrete.kind;
        const launch = this.#nativePin?.(target.executor)?.(concrete);
        if (launch && (Object.keys(launch.env).length || launch.extraArgs.length)) {
          Object.assign(env, launch.env);
          extraArgs.push(...launch.extraArgs);
          resolvedTargetKey = `native:${JSON.stringify([concrete.provider, concrete.accountId, concrete.workspaceAccountId, concrete.organizationId])}`;
        } else if (
          !concrete.provider &&
          !concrete.workspaceAccountId &&
          !concrete.organizationId &&
          this.nativeAccountMatches(target.executor, target.workspaceId, concrete)
        ) {
          resolvedTargetKey = `native:${concrete.accountId}`;
        } else {
          throw new AgentError(
            "auth_required",
            "Cannot pin this native account. Use an isolated login or follow the shared login.",
          );
        }
      } else {
        resolvedTargetKey = "native_default";
        const active = this.#sharedLogin?.(target.executor);
        if (active?.id && active.stableIdentity !== false) {
          nativeIdentity = hash([active.provider, active.id, active.workspaceAccountId, active.organizationId]);
          if (active.organizationId) organization = hash([active.provider, active.organizationId]);
        }
      }
    };

    const effectiveTarget = target.authBindingOverride ?? binding?.target ?? { kind: "native_default" as const };
    if (effectiveTarget.kind === "account_pool") {
      resolvedPoolId = effectiveTarget.poolId;
      const selection = this.#accountPools?.selectMember(effectiveTarget.poolId, {
        workspaceId: target.workspaceId,
        model: target.model,
        currentLease: target.poolLease,
        excludeMemberIds: target.excludePoolMemberIds,
        activeLeaseCounts: target.activePoolLeaseCounts,
      });
      if (!selection || selection.pool.executor !== target.executor) {
        throw new AgentError("auth_required", "The selected account pool is unavailable for this executor.");
      }
      checkRevision(selection.pool);
      if (selection.kind === "exhausted")
        throw new AgentError(
          selection.earliestRecoveryAt === null ? "auth_required" : "rate_limited",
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

    // Inject Vault-backed Library MCP secrets directly into child env (never written to disk files).
    if (adoption) {
      for (const { server } of selectLibraryAccount(adoption, resolvedProfileId).servers) {
        if (server.transport === "stdio") {
          const effectiveEnv = server.localOverride?.env ?? server.env;
          for (const entry of effectiveEnv) {
            if (!entry.credentialId) continue;
            const rec = this.#vault.readSecrets(entry.credentialId);
            const field = entry.credentialField ?? "apiKey";
            const val = rec?.secrets[field] ?? Object.values(rec?.secrets ?? {})[0];
            if (val) env[entry.variable] = val;
          }
        } else {
          const activeAcct = server.activeHeaderAccountId
            ? server.headerAccounts?.find((a) => a.id === server.activeHeaderAccountId)
            : undefined;
          const effectiveBearerCredId =
            activeAcct && activeAcct.bearerCredentialId !== undefined
              ? activeAcct.bearerCredentialId
              : server.bearerCredentialId;
          const effectiveBearerEnv =
            activeAcct && activeAcct.bearerTokenEnv !== undefined ? activeAcct.bearerTokenEnv : server.bearerTokenEnv;
          const effectiveHeaders =
            activeAcct && activeAcct.headers.length > 0 ? activeAcct.headers : (server.headers ?? []);

          if (effectiveBearerCredId) {
            const rec = this.#vault.readSecrets(effectiveBearerCredId);
            const val = rec?.secrets.bearerToken ?? rec?.secrets.apiKey ?? Object.values(rec?.secrets ?? {})[0];
            if (val) {
              const varName = effectiveBearerEnv ?? vaultEnvVarName(effectiveBearerCredId, "bearerToken");
              env[varName] = val;
            }
          }
          for (const header of effectiveHeaders) {
            if (!header.credentialId) continue;
            const rec = this.#vault.readSecrets(header.credentialId);
            const field = header.credentialField ?? "apiKey";
            const val = rec?.secrets[field] ?? Object.values(rec?.secrets ?? {})[0];
            if (val) {
              env[vaultEnvVarName(header.credentialId, field)] = val;
            }
          }
        }
      }
    }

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
        source: target.authBindingOverride ? "conversation" : (binding?.scope.kind ?? "native"),
        route,
        reference,
        revision,
        billing,
        poolId: resolvedPoolId,
        memberId: resolvedPoolMemberId,
        subject: hash([target.executor, resolvedTargetKey, revision, nativeIdentity]),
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
    return this.resolveForTarget(
      {
        workspaceId: agent.workspaceId,
        model: agent.model,
        executor: agent.executor,
        authBindingOverride: agent.authBindingOverride,
        poolLease: agent.poolLease,
      },
      adoption,
    );
  }
}
