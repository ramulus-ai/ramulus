// Opt-in isolated multi-account Agent profiles:
// - Managed mode: <dataDir>/agent-profiles/<executor>/<profileId>/ (0o700), with optional non-secret base config clone.
// - External mode: mounts an existing user directory (deletion NEVER touches files on disk).
import { createHash } from "node:crypto";
import { realpathSync, statSync } from "node:fs";
import { cp, mkdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  agyHome,
  binaryOverrideVar,
  getAgentManifest,
  parseAgyDirArgs,
  stripJsonProviderSecrets,
  stripYamlInlineApiKeys,
} from "@ramulus/agents";
import {
  type AccountSummary,
  type AgentProfile,
  type AgentProfileCreateInput,
  type AgentProfileReferences,
  type AgentProfileUpdateInput,
  type ExecutorBindingScope,
  isActiveAgentState,
  type ProfileProbeResult,
  quotaSubjectMatches,
  type RateLimitSummary,
  sameLoginIdentity,
  selectExecutorBinding,
} from "@ramulus/core";
import type { Executors } from "../application/agents/executors.ts";
import type { SecretVault } from "../security/vault.ts";
import type { Repo } from "../storage/repo.ts";
import { CachedFetcher } from "../util/cached-fetcher.ts";
import { newId } from "../util/ids.ts";

export const PROFILE_OAUTH_VAULT_NAMESPACE = "profile_oauth";

/** A percentage alone cannot reverse a provider's explicit account-wide refusal. */
export function unconfirmedQuotaRecovery(account: AccountSummary, limits: RateLimitSummary) {
  if (limits.ordinaryUsageAllowed === false || limits.spendControlReached === true) return false;
  return (
    ((account.status === "rate_limited" || account.rateLimits?.ordinaryUsageAllowed === false) &&
      limits.ordinaryUsageAllowed == null) ||
    (account.rateLimits?.spendControlReached === true && limits.spendControlReached == null)
  );
}

/** Apply the same time and recovery guards before saving a profile and changing pool health. */
export function currentProbeQuota(
  limits: RateLimitSummary,
  previous: AccountSummary | null | undefined,
  startedAt: number,
  now: number,
) {
  if (limits.stale || limits.updatedAt < startedAt || limits.updatedAt > now) return false;
  if (!previous) return true;
  const prior = previous.rateLimits;
  if (prior && quotaSubjectMatches(prior, previous) && limits.updatedAt < prior.updatedAt) return false;
  return !unconfirmedQuotaRecovery(previous, limits);
}

// Remember a removed source without retaining its path, email or credential.
export function removedProfileSourceKey(executor: string, source: string) {
  return `profile.removed:${createHash("sha256").update(executor).update("\0").update(source).digest("hex")}`;
}

export class ProfileError extends Error {
  readonly status: 400 | 404 | 409 | 422;
  readonly code: string;
  constructor(status: 400 | 404 | 409 | 422, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const agentProfilesRoot = (dataDir: string) => join(dataDir, "agent-profiles");

function isWithin(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return Boolean(rel && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Account operations use the same executable as readiness, without importing another account's credentials. */
export function accountCommandEnv(
  repo: Repo,
  executor: AgentProfile["executor"],
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const override = repo.executorBindings(executor).find((b) => b.scope.kind === "executor_default")?.customBinary;
  return override ? { ...env, [binaryOverrideVar(executor)]: override } : env;
}

export interface ProfileLaunchConfig {
  env: Record<string, string>;
  extraArgs: string[];
}

export function profileLaunchConfig(profile: AgentProfile, vault?: SecretVault | null): ProfileLaunchConfig {
  if (profile.importRecovery && profile.importRecovery.phase !== "published") {
    throw new ProfileError(409, "import_recovery", "Recover the interrupted account import first");
  }
  const manifest = getAgentManifest(profile.executor);
  const env: Record<string, string> = { ...profile.envOverrides };
  const extraArgs: string[] = [];
  // The same overlay is used for sign-in, probes, quota reads and turns. A
  // shared shell key must not win over a selected profile's native store.
  for (const key of manifest?.nativeEnv.apiKeyEnvVars ?? []) env[key] ??= "";
  if (profile.isolatedHome) {
    env.HOME = profile.directory;
    env.USERPROFILE = profile.directory;
    if (process.platform === "win32") {
      env.APPDATA = join(profile.directory, "AppData", "Roaming");
      env.LOCALAPPDATA = join(profile.directory, "AppData", "Local");
    }
    env.XDG_CONFIG_HOME = join(profile.directory, "config");
    env.XDG_DATA_HOME = join(profile.directory, "data");
    env.XDG_STATE_HOME = join(profile.directory, "state");
    env.XDG_CACHE_HOME = join(profile.directory, "cache");
  } else if (manifest?.profile.supported) {
    if (manifest.profile.envVar && !(manifest.profile.usesXdg && manifest.profile.envVar === "XDG_CONFIG_HOME")) {
      env[manifest.profile.envVar] = profile.directory;
    }
    if (profile.executor === "agy") {
      // A different Gemini directory alone still allows silent sign-in via the OS-wide account.
      // Use the CLI's per-directory store consistently for login, probes, quotas and turns.
      env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "true";
      env.ANTIGRAVITY_APP_DATA_DIR = join(profile.directory, "antigravity-cli");
      env.AGY_ADC_AUTH ??= "false";
    }
    if (profile.executor === "factory-droid") {
      env.USERPROFILE = profile.directory;
    }
    if (profile.executor === "kilo") {
      // Explicit environment paths take precedence over XDG. Do not carry the native account into a profile.
      env.KILO_CONFIG_DIR = join(profile.directory, "config", "kilo");
      env.KILO_DB ??= join(profile.directory, "data", "kilo", "kilo.db");
      for (const key of ["KILO_CONFIG", "KILO_CONFIG_CONTENT", "KILO_AUTH_CONTENT", "DEEPSEEK_API_KEY"])
        env[key] ??= "";
    }
    if (profile.executor === "minimax-code") {
      env.MCODE_PROVIDER_API_KEY ??= "";
      env.MINIMAX_API_KEY ??= "";
    }
    if (profile.executor === "copilot") {
      env.COPILOT_HOME = join(profile.directory, "config", "copilot");
    }
    if (profile.executor === "kiro") {
      env.KIRO_DATA_DIR = join(profile.directory, "data");
    }
    if (profile.executor === "omp") {
      env.PI_CODING_AGENT_DIR = profile.directory;
    }
    if (manifest.profile.usesXdg) {
      env.XDG_CONFIG_HOME = join(profile.directory, "config");
      env.XDG_DATA_HOME = join(profile.directory, "data");
      env.XDG_STATE_HOME = join(profile.directory, "state");
      env.XDG_CACHE_HOME = join(profile.directory, "cache");
    }
    if (manifest.profile.cliArgs) {
      extraArgs.push(...manifest.profile.cliArgs(profile.directory));
    }
  }
  // The caller merges this map over the Host environment. Never inherit the
  // shared CLI's token or an explicit path that bypasses the selected store.
  if (profile.executor === "codex") {
    env.CODEX_API_KEY ??= "";
  }
  if (profile.executor === "claude") {
    env.CLAUDE_CODE_OAUTH_TOKEN ??= "";
    env.ANTHROPIC_CUSTOM_HEADERS ??= "";
    for (const flag of manifest?.nativeEnv.cloudAuthEnvVars ?? []) env[flag.envVar] ??= "";
  }
  if (profile.executor === "gemini") {
    env.GOOGLE_GENAI_USE_VERTEXAI ??= "";
    env.GOOGLE_APPLICATION_CREDENTIALS ??= "";
  }
  if (profile.executor === "opencode") {
    env.OPENCODE_CONFIG_DIR = join(profile.directory, "config", "opencode");
    for (const key of [
      "OPENCODE_CONFIG",
      "OPENCODE_CONFIG_CONTENT",
      "OPENCODE_AUTH_CONTENT",
      "GOOGLE_API_KEY",
      "GEMINI_API_KEY",
      "GOOGLE_GENERATIVE_AI_API_KEY",
      "XAI_API_KEY",
      "GROQ_API_KEY",
      "MISTRAL_API_KEY",
      "AZURE_OPENAI_API_KEY",
      "AWS_PROFILE",
      "AWS_ACCESS_KEY_ID",
    ]) {
      env[key] ??= "";
    }
  }
  if (profile.vaultSecretBacked) {
    const setupToken = vault?.readInternalSecret(PROFILE_OAUTH_VAULT_NAMESPACE, profile.id);
    if (profile.executor !== "claude" || !setupToken?.trim()) {
      throw new ProfileError(409, "credential_unavailable", "The profile's saved credential is unavailable");
    }
    env.CLAUDE_CODE_OAUTH_TOKEN = setupToken;
  }
  return { env, extraArgs };
}

/** A lease survives asynchronous approval and is released only by its owner. */
export interface LoginLease {
  check(): void;
  release(): void;
}

interface ImportRecovery {
  check(profile: AgentProfile): void;
  matches(profile: AgentProfile, account: AccountSummary): boolean;
  confirm(profile: AgentProfile): void;
  discard(profile: AgentProfile): void;
}

function directoryIdentity(directory: string): string {
  try {
    const item = statSync(directory, { bigint: true });
    if (item.ino) return `${item.dev}:${item.ino}`;
    return realpathSync(directory);
  } catch {
    return resolve(directory);
  }
}

// Native login may create its store. Resolve existing ancestors first so a
// new directory and its previously missing path have the same lease key.
function storagePath(path: string): string {
  let parent = resolve(path);
  while (!statSync(parent, { throwIfNoEntry: false })) {
    if (parent === dirname(parent)) throw new ProfileError(409, "account_changed", "Login location unavailable");
    parent = dirname(parent);
  }
  return resolve(realpathSync(parent), relative(parent, resolve(path)));
}

export class ProfileService {
  readonly #root: string;
  readonly #repo: Repo;
  readonly #executors: Executors;
  readonly #vault: SecretVault | null;
  readonly #getBaseEnv: () => NodeJS.ProcessEnv;
  readonly #writers = new Map<string, LoginLease>();
  readonly #reads = new Map<string, symbol>();
  readonly #beginQuotaProbe?: (id: string) => (() => boolean) | undefined;
  #imports?: ImportRecovery;
  readonly #probes = new CachedFetcher<string, ProfileProbeResult>({ ttlMs: 0 });

  constructor(
    dataDir: string,
    repo: Repo,
    executors: Executors,
    baseEnv: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv) = process.env,
    vault?: SecretVault | null,
    beginQuotaProbe?: (id: string) => (() => boolean) | undefined,
  ) {
    this.#root = agentProfilesRoot(dataDir);
    this.#repo = repo;
    this.#executors = executors;
    this.#vault = vault ?? null;
    if (beginQuotaProbe) this.#beginQuotaProbe = beginQuotaProbe;
    this.#getBaseEnv = typeof baseEnv === "function" ? baseEnv : () => baseEnv;
  }

  setImportRecovery(recovery: ImportRecovery) {
    this.#imports = recovery;
  }

  #location(executor: string, profile: AgentProfile | null) {
    const env = this.#getBaseEnv();
    if (executor === "agy" && !profile) return storagePath(parseAgyDirArgs(env).appDataPath);
    const manifest = getAgentManifest(executor)?.profile;
    const home = env.HOME || env.USERPROFILE || homedir();
    const shared = manifest?.usesXdg
      ? env.XDG_DATA_HOME || join(home, ".local", "share")
      : (manifest?.envVar && env[manifest.envVar]) || join(home, manifest?.defaultHomeRelPaths[0] ?? "");
    const directory = profile ? (manifest?.usesXdg ? join(profile.directory, "data") : profile.directory) : shared;
    return storagePath(directory);
  }

  #sharesNativeLogin(executor: string, directory: string) {
    const identity = directoryIdentity(directory);
    if (executor !== "agy") return identity === directoryIdentity(this.#location(executor, null));
    // agy reads legacy tokens in the Gemini root and newer ones in the app directory.
    const { geminiHome, appDataPath } = parseAgyDirArgs(this.#getBaseEnv());
    const shared = directoryIdentity(storagePath(appDataPath));
    return (
      identity === shared ||
      identity === directoryIdentity(geminiHome) ||
      directoryIdentity(storagePath(join(directory, "antigravity-cli"))) === shared
    );
  }

  #checkAccess(profile: AgentProfile, lease?: LoginLease) {
    const owner = this.#writers.get(this.#location(profile.executor, profile));
    if (owner !== lease) throw new ProfileError(409, "account_changed", "This login is being changed");
    lease?.check();
  }

  acquireLogin(executor: string, profile: AgentProfile | null): LoginLease {
    const key = this.#location(executor, profile);
    const identity = statSync(key, { throwIfNoEntry: false }) ? directoryIdentity(key) : null;
    if (this.#writers.has(key)) throw new ProfileError(409, "account_changed", "This login is being changed");
    if (profile && (profile.executor !== executor || this.#sharesNativeLogin(executor, key))) {
      throw new ProfileError(409, "account_changed", "This profile is not an independent login location");
    }
    const lease: LoginLease = {
      check: () => {
        if (
          this.#writers.get(key) !== lease ||
          key !== this.#location(executor, profile) ||
          (identity !== null && identity !== directoryIdentity(key))
        ) {
          throw new ProfileError(409, "account_changed", "Login location changed");
        }
      },
      release: () => {
        if (this.#writers.get(key) === lease) this.#writers.delete(key);
      },
    };
    this.#writers.set(key, lease);
    if (profile) this.invalidateProbe(profile.id);
    return lease;
  }

  invalidateProbe(id: string) {
    this.#reads.delete(id);
    this.#probes.invalidate(id);
  }

  /** Fence launches and stale probes before giving any mutable login to the CLI. */
  beginSignIn(profile: AgentProfile, lease: LoginLease): AgentProfile {
    this.#checkAccess(profile, lease);
    const current = this.get(profile.id);
    if (
      !current ||
      current.configRevision !== profile.configRevision ||
      current.importRecovery ||
      current.vaultSecretBacked
    ) {
      throw new ProfileError(409, "profile_changed", "Review the profile or recover its pending import first");
    }
    const pending: AgentProfile = {
      ...current,
      configRevision: newId("cfg"),
      loginUnconfirmed: true,
      lastAccountSummary: null,
      updatedAt: Math.max(Date.now(), current.updatedAt + 1),
    };
    this.#repo.write(() => this.#repo.saveAgentProfile(pending));
    return pending;
  }

  rootDir(): string {
    return this.#root;
  }

  list(executor?: string): AgentProfile[] {
    return this.#repo.agentProfiles(executor);
  }

  get(id: string): AgentProfile | null {
    return this.#repo.agentProfile(id);
  }

  async create(
    input: AgentProfileCreateInput,
    opts: { emit?: boolean; stage?: boolean; pending?: boolean } = {},
  ): Promise<AgentProfile> {
    const active = this.#executors.info(input.executor)?.manifest;
    const custom = active?.tier === "custom";
    const manifest = custom ? undefined : getAgentManifest(input.executor);
    if (!(custom ? active.supportsIsolatedProfiles : manifest?.profile.supported)) {
      throw new ProfileError(
        400,
        "profiles_unsupported",
        `${manifest?.name ?? input.executor} does not support isolated profile directories yet`,
      );
    }

    const id = newId("prof");
    const now = Date.now();
    let directory: string;
    let clonedFromDefault = false;

    if (input.mode === "external") {
      if (!isAbsolute(input.directory)) {
        throw new ProfileError(400, "invalid_path", "External profile directory must be an absolute path on the Host");
      }
      let canonical: string;
      try {
        canonical = await realpath(input.directory);
        if (!(await stat(canonical)).isDirectory()) {
          throw new Error("not a directory");
        }
      } catch {
        throw new ProfileError(
          400,
          "invalid_path",
          "Specified external profile directory does not exist or is not a folder",
        );
      }
      const root = await realpath(this.#root).catch(() => resolve(this.#root));
      if (
        canonical === root ||
        isWithin(root, canonical) ||
        this.list(input.executor).some((p) => directoryIdentity(p.directory) === directoryIdentity(canonical)) ||
        this.#sharesNativeLogin(input.executor, manifest?.profile.usesXdg ? join(canonical, "data") : canonical)
      ) {
        throw new ProfileError(409, "profile_exists", "This directory already belongs to a profile");
      }
      directory = canonical;
    } else {
      directory = join(this.#root, input.executor, id);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (custom || manifest?.profile.usesXdg) {
        await Promise.all([
          mkdir(join(directory, "config"), { recursive: true, mode: 0o700 }),
          mkdir(join(directory, "data"), { recursive: true, mode: 0o700 }),
          mkdir(join(directory, "state"), { recursive: true, mode: 0o700 }),
          mkdir(join(directory, "cache"), { recursive: true, mode: 0o700 }),
        ]);
      }
      if (manifest && input.cloneBaseConfig !== false) {
        clonedFromDefault = await this.#cloneBaseConfig(manifest.id, directory);
      }
    }

    const profile: AgentProfile = {
      id,
      ...(opts.pending ? { loginUnconfirmed: true } : {}),
      configRevision: newId("cfg"),
      executor: input.executor,
      name: input.name,
      mode: input.mode,
      directory,
      clonedFromDefault,
      ...(custom ? { isolatedHome: true } : {}),
      envOverrides: input.envOverrides ?? {},
      lastAccountSummary: null,
      createdAt: now,
      updatedAt: now,
    };
    if (!opts.stage) this.#repo.write(() => this.#repo.saveAgentProfile(profile, opts));
    return profile;
  }

  async #cloneBaseConfig(executor: AgentProfile["executor"], targetRoot: string): Promise<boolean> {
    const manifest = getAgentManifest(executor);
    if (!manifest) return false;
    const baseEnv = this.#getBaseEnv();
    const home = executor === "agy" ? agyHome(baseEnv) : baseEnv.HOME || baseEnv.USERPROFILE || homedir();
    const excludeSet = new Set(manifest.profile.cloneExclude.map((x) => x.replaceAll("\\", "/").toLowerCase()));

    let sourceDir: string | null = null;
    for (const rel of manifest.profile.defaultHomeRelPaths) {
      const candidate = join(home, ...rel.split("/"));
      try {
        if ((await stat(candidate)).isDirectory()) {
          sourceDir = candidate;
          break;
        }
      } catch {
        // try next
      }
    }
    if (!sourceDir) return false;

    const destBase = manifest.profile.configSubpath
      ? join(targetRoot, ...manifest.profile.configSubpath.split("/"))
      : targetRoot;
    await mkdir(destBase, { recursive: true, mode: 0o700 });

    let copiedAny = false;
    for (const item of manifest.profile.cloneInclude) {
      const normalized = item.replaceAll("\\", "/").toLowerCase();
      if (excludeSet.has(normalized)) continue;
      const itemParts = item.split("/");
      const src = join(sourceDir, ...itemParts);
      const dst = join(destBase, ...itemParts);
      try {
        if (executor === "claude" && normalized === "settings.json") {
          // Claude also loads environment overrides and API key helpers from disk.
          // Never copy a shared sign-in or gateway into a newly created login.
          const settings = JSON.parse((await readFile(src, "utf8")).trimStart());
          if (!settings || typeof settings !== "object" || Array.isArray(settings)) continue;
          delete settings.env;
          delete settings.apiKeyHelper;
          await writeFile(dst, JSON.stringify(settings, null, 2), { mode: 0o600 });
          copiedAny = true;
          continue;
        }
        if (executor === "agy" && normalized === "settings.json") {
          // A cloned Gemini API key mode prevents a new Google account from signing in.
          const settings = JSON.parse(stripJsonProviderSecrets(await readFile(src, "utf8")));
          if (!settings || typeof settings !== "object" || Array.isArray(settings)) continue;
          delete settings.modelProvider;
          delete settings.apiKey;
          delete settings.token;
          await writeFile(dst, JSON.stringify(settings, null, 2), { mode: 0o600 });
          copiedAny = true;
          continue;
        }
        await stat(src);
        await cp(src, dst, {
          recursive: true,
          force: true,
          filter: (p) => {
            const rel = relative(sourceDir, p).replaceAll("\\", "/").toLowerCase();
            if (!rel) return true;
            const segments = rel.split("/");
            let prefix = "";
            for (const seg of segments) {
              if (excludeSet.has(seg)) return false;
              prefix = prefix ? `${prefix}/${seg}` : seg;
              if (excludeSet.has(prefix)) return false;
            }
            return true;
          },
        });
        if (normalized === "models.yml" || normalized === "models.yaml") {
          const raw = await readFile(dst, "utf8").catch(() => null);
          if (raw) await writeFile(dst, stripYamlInlineApiKeys(raw), "utf8");
        } else if (normalized === "models.json") {
          const raw = await readFile(dst, "utf8").catch(() => null);
          if (raw) await writeFile(dst, stripJsonProviderSecrets(raw), "utf8");
        }
        copiedAny = true;
      } catch {
        // optional config item absent — skip silently
      }
    }
    return copiedAny;
  }

  update(id: string, patch: AgentProfileUpdateInput): AgentProfile {
    const existing = this.#repo.agentProfile(id);
    if (!existing) throw new ProfileError(404, "not_found", "Isolated account profile not found");
    this.#checkAccess(existing);
    if (existing.importRecovery || patch.rollbackImport) {
      throw new ProfileError(409, "import_recovery", "Verify or undo this import before editing");
    }
    const next: AgentProfile = {
      ...existing,
      ...(patch.envOverrides && !isDeepStrictEqual(existing.envOverrides, patch.envOverrides)
        ? { configRevision: newId("cfg"), lastAccountSummary: null, loginUnconfirmed: true }
        : {}),
      name: patch.name ?? existing.name,
      envOverrides: patch.envOverrides ?? existing.envOverrides,
      updatedAt: Math.max(Date.now(), existing.updatedAt + 1),
    };
    this.#repo.write(() => this.#repo.saveAgentProfile(next));
    this.invalidateProbe(id);
    return next;
  }

  canVerifyImport(executor: AgentProfile["executor"]): boolean {
    if (executor !== "agy") return true;
    const auth = this.#executors.adapter(executor)?.auth;
    return auth?.canVerifyProfileIdentity === true && !!auth.probeProfile;
  }

  /** Use the same reference set for preview, publication, rollback and removal. */
  references(profile: AgentProfile) {
    const { executor, id } = profile;
    const key = `profile:${id}`;
    const all = this.#repo.executorBindings(executor);
    const pools = this.#repo
      .accountPools(executor)
      .filter((pool) =>
        pool.members.some(({ target }) => target.kind === "isolated_profile" && target.profileId === id),
      );
    const poolIds = new Set(pools.map((pool) => pool.id));
    const references = (target: { kind: string; profileId?: string; poolId?: string } | undefined) =>
      (target?.kind === "isolated_profile" && target.profileId === id) ||
      (target?.kind === "account_pool" && poolIds.has(target.poolId ?? ""));
    const bindings = all.filter((binding) => references(binding.target));

    // Changing a default does not change the account used by an admitted turn.
    // Unresolved attempts and resumable native sessions still own their store.
    const retained = new Set<string>();
    for (const status of ["running", "unknown"] as const) {
      for (const turn of this.#repo.turnsWithStatus(status)) {
        if (turn.accountAttempts?.some((attempt) => attempt.route === "isolated_profile" && attempt.reference === id)) {
          retained.add(turn.agentId);
        }
      }
    }
    const sources = new Map<string, AgentProfileReferences["visibleSessions"][number]["source"]>();
    const conversations = this.#repo.agents().filter((agent) => {
      const history = agent.accountHistory;
      const usedProfile = history?.reference === id || history?.lease?.targetKey === key;
      const resumable = agent.nativeSessions?.some(
        (session) =>
          session.resumable !== false &&
          (session.authTargetKey === key ||
            (!session.authTargetKey && usedProfile && session.executor === history?.executor)),
      );
      const inUse = isActiveAgentState(agent.state) || agent.state === "unknown";
      if (resumable || (usedProfile && (inUse || agent.nativeRef?.executor === executor))) retained.add(agent.id);
      const selected =
        agent.executor === executor && !agent.authBindingOverride && bindings.length
          ? selectExecutorBinding(all, executor, agent.workspaceId, this.#repo.workspace(agent.workspaceId)?.projectId)
          : undefined;
      if (references(agent.authBindingOverride ?? undefined)) sources.set(agent.id, "session");
      else if (selected && references(selected.target)) sources.set(agent.id, selected.scope.kind);
      else if (agent.poolLease?.targetKey === key) sources.set(agent.id, "lease");
      else if (retained.has(agent.id)) sources.set(agent.id, "retained");
      return sources.has(agent.id);
    });
    const active =
      retained.size > 0 || conversations.some((agent) => isActiveAgentState(agent.state) || agent.state === "unknown");
    return { bindings, pools, conversations, active, sources };
  }

  referenceView(
    profile: AgentProfile,
    visibility: {
      scope(scope: ExecutorBindingScope): boolean;
      agent(id: string): boolean;
    },
  ): AgentProfileReferences {
    const { bindings, pools, conversations, active, sources } = this.references(profile);
    return {
      id: profile.id,
      kind: "profile",
      blocked: active || Boolean(bindings.length || pools.length || conversations.length),
      bindings: bindings
        .filter((b) => visibility.scope(b.scope))
        .map((b) => ({ bindingId: b.id, executor: b.executor, scope: b.scope })),
      memberships: pools
        .filter((p) => visibility.scope(p.policy?.scope ?? { kind: "executor_default" }))
        .flatMap((pool) =>
          pool.members.flatMap((member) =>
            member.target.kind === "isolated_profile" && member.target.profileId === profile.id
              ? [{ poolId: pool.id, memberId: member.id, enabled: member.enabled, executor: pool.executor }]
              : [],
          ),
        ),
      visibleSessions: conversations
        .filter((agent) => visibility.agent(agent.id))
        .map((agent) => ({
          agentId: agent.id,
          leased: agent.poolLease?.targetKey === `profile:${profile.id}`,
          archived: agent.archived,
          source: sources.get(agent.id) ?? "retained",
        })),
    };
  }

  async remove(id: string, opts: { emit?: boolean; rollback?: boolean } = {}): Promise<boolean> {
    const existing = this.#repo.agentProfile(id);
    if (!existing) return false;
    this.#checkAccess(existing);
    if (
      existing.importRecovery?.canRollback ||
      (existing.importRecovery && existing.importRecovery.phase !== "published")
    ) {
      throw new ProfileError(409, "import_recovery", "Verify or undo this import before removing the profile");
    }

    const { bindings, pools, conversations, active } = this.references(existing);
    if (active || bindings.length || pools.length || conversations.length) {
      throw new ProfileError(
        409,
        "account_referenced",
        "Review conversations, defaults and pools before removing this login.",
      );
    }
    const remove = () => {
      if (!opts.rollback) {
        const source =
          existing.mode === "external"
            ? existing.directory
            : existing.origin === "discovered"
              ? existing.sourceHint
              : null;
        if (source) this.#repo.setKv(removedProfileSourceKey(existing.executor, source), true);
      }
      this.#repo.deleteAgentProfile(id, opts);
    };
    if (existing.vaultSecretBacked) {
      const vault = this.#vault;
      if (!vault) throw new ProfileError(409, "credential_unavailable", "Credential store unavailable");
      vault.publishWithSecrets(() => {
        vault.setInternalSecret(PROFILE_OAUTH_VAULT_NAMESPACE, id, null);
        remove();
      });
    } else this.#repo.write(remove);
    this.invalidateProbe(id);
    if (existing.importRecovery) this.#imports?.discard(existing);

    // Security & safety invariant: ONLY delete disk directory for `mode === "managed"` strictly inside #root.
    // External mounted directories are NEVER deleted or modified on disk!
    if (existing.mode === "managed") {
      try {
        const canonicalRoot = await realpath(this.#root);
        const canonicalTarget = await realpath(existing.directory);
        if (
          canonicalTarget === join(canonicalRoot, existing.executor, id) &&
          isWithin(canonicalRoot, canonicalTarget)
        ) {
          await rm(canonicalTarget, { recursive: true, force: true });
        }
      } catch {
        // best-effort cleanup
      }
    }
    return true;
  }

  async probeAfterSignIn(
    id: string,
    lease: LoginLease,
    signal: AbortSignal,
    stillCurrent: () => boolean,
  ): Promise<ProfileProbeResult> {
    this.invalidateProbe(id);
    return this.probe(id, signal, { lease, stillCurrent });
  }

  async probe(
    id: string,
    signal?: AbortSignal,
    opts: {
      emit?: boolean | "login_changes";
      lease?: LoginLease;
      force?: boolean;
      stillCurrent?: () => boolean;
      quotaStartedAt?: number;
    } = {},
  ): Promise<ProfileProbeResult> {
    const profile = this.get(id);
    if (!profile) throw new ProfileError(404, "not_found", "Isolated account profile not found");
    this.#checkAccess(profile, opts.lease);
    if (profile.importRecovery) {
      if (!this.#imports) throw new ProfileError(409, "import_recovery", "This import needs recovery");
      this.#imports.check(profile);
    }
    const auth = this.#executors.adapter(profile.executor)?.auth;
    const probeProfile = auth?.probeProfile;
    if (!probeProfile) return { state: "unknown", account: null };
    if (opts.force) this.invalidateProbe(id);
    return this.#probes.get(
      id,
      async (probeSignal) => {
        const read = Symbol();
        this.#reads.set(id, read);
        const location = this.#location(profile.executor, profile);
        const launch = profileLaunchConfig(profile, this.#vault);
        const env = accountCommandEnv(this.#repo, profile.executor, { ...this.#getBaseEnv(), ...launch.env });
        const quotaCurrent =
          !opts.lease && !profile.loginUnconfirmed && profile.lastAccountSummary?.authKind === "subscription_oauth"
            ? this.#beginQuotaProbe?.(id)
            : undefined;
        const superseded = () => new ProfileError(409, "quota_changed", "A newer quota check superseded this probe");
        let result: ProfileProbeResult;
        try {
          result = await probeProfile.call(auth, env, launch.extraArgs, probeSignal);
        } catch (error) {
          if (opts.quotaStartedAt !== undefined && quotaCurrent?.() === false) throw superseded();
          // A user rechecking an auto-discovered folder can race an unavailable CLI.
          // Leave it unverified and run the usual revision and access checks below.
          if (
            !opts.force ||
            opts.lease ||
            profile.origin !== "discovered" ||
            !profile.loginUnconfirmed ||
            profile.lastAccountSummary ||
            profile.importRecovery ||
            error instanceof ProfileError
          )
            throw error;
          result = { state: "unknown", account: null };
        }
        probeSignal.throwIfAborted();
        const current = this.get(id);
        if (!current) throw new ProfileError(404, "not_found", "Isolated account profile not found");
        if (
          opts.stillCurrent?.() === false ||
          this.#reads.get(id) !== read ||
          current.configRevision !== profile.configRevision ||
          current.updatedAt !== profile.updatedAt ||
          location !== this.#location(current.executor, current) ||
          !isDeepStrictEqual(current.envOverrides, profile.envOverrides)
        ) {
          throw new ProfileError(409, "profile_changed", "Isolated account profile changed during the probe");
        }
        this.#checkAccess(current, opts.lease);
        if (current.importRecovery) this.#imports?.check(current);
        if (opts.quotaStartedAt !== undefined && result.state === "unknown" && quotaCurrent?.() === false)
          throw superseded();
        const candidate = result.account;
        const account =
          result.state === "authenticated" &&
          candidate?.isActive &&
          candidate.id &&
          (current.executor !== "agy" || (candidate.id !== "agy-account" && candidate.authKind !== "api_key")) &&
          candidate.provider &&
          candidate.stableIdentity === true &&
          (candidate.source === "native_store" || candidate.source === "isolated_profile")
            ? { ...candidate, source: "isolated_profile" as const }
            : null;
        const confirmed =
          account?.stableIdentity === true &&
          account.status !== "invalid" &&
          account.status !== "expired" &&
          (account.expiresAt == null || account.expiresAt > Date.now()) &&
          (!current.importRecovery || this.#imports?.matches(current, account) === true);
        if (result.state !== "unknown") {
          const changed = !sameLoginIdentity(current.lastAccountSummary, account);
          const previous = current.lastAccountSummary;
          let storedAccount = account;
          if (
            confirmed &&
            account &&
            !changed &&
            previous?.authKind === "subscription_oauth" &&
            !current.loginUnconfirmed &&
            !opts.lease
          ) {
            // Usage publishes without changing the profile revision or updatedAt. A
            // superseded probe must not rewrite the quota, its status or its generation.
            if (
              quotaCurrent?.() === false ||
              !isDeepStrictEqual(previous.rateLimits, profile.lastAccountSummary?.rateLimits) ||
              previous.status !== profile.lastAccountSummary?.status
            ) {
              if (opts.quotaStartedAt !== undefined) throw superseded();
              return { state: result.state, account: previous };
            }
            const limits = account.rateLimits;
            if (!limits && previous.rateLimits) {
              // A member review needs the unchanged snapshot and the separate login result.
              if (opts.quotaStartedAt !== undefined) return { state: result.state, account };
              // Claude login checks do not measure usage. Keep the original windows
              // and timestamps for member review while refreshing login metadata.
              if (current.executor === "claude" && quotaSubjectMatches(previous.rateLimits, account)) {
                storedAccount = {
                  ...account,
                  status: previous.status === "rate_limited" ? previous.status : account.status,
                  rateLimits: previous.rateLimits,
                };
              }
            } else if (
              limits &&
              (!quotaSubjectMatches(limits, account) ||
                !currentProbeQuota(limits, previous, opts.quotaStartedAt ?? 0, Date.now()))
            )
              return { state: result.state, account: opts.quotaStartedAt === undefined ? previous : account };
          }
          // Every new identity needs its own confirmation, even during a pending check.
          const drifted = changed && !!previous;
          const next: AgentProfile = {
            ...current,
            ...(changed && !current.importRecovery ? { configRevision: newId("cfg") } : {}),
            loginUnconfirmed: drifted || !confirmed,
            lastAccountSummary: confirmed ? storedAccount : null,
            updatedAt: Math.max(Date.now(), current.updatedAt + 1),
          };
          if (current.importRecovery && confirmed) this.#imports?.confirm(next);
          else this.#repo.write(() => this.#repo.saveAgentProfile(next, opts));
        }
        if (!confirmed && result.state !== "unauthenticated") {
          return { state: "unknown", account: null };
        }
        return { state: result.state, account };
      },
      signal,
    );
  }
}
