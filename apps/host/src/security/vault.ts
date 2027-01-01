// Cross-platform Host SecretVault: AES-256-GCM encrypted secret blobs in <dataDir>/vault.enc (0o600),
// master key backed by macOS Keychain / Linux Secret Service / Windows DPAPI / explicit key file / 0o600 keyfile fallback.
// Plaintext secrets NEVER leave the Host process or appear in logs/events/snapshots.
import { execFileSync } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  AgentError,
  fetchMagpieCatalog,
  isAnonymousMagpieKey,
  isLocalMagpieEndpoint,
  readMagpieModelIds,
  registerSecretRedactor,
  verifyLocalMagpieModels,
} from "@ramulus/agents";
import {
  type CredentialUsageRef,
  type CredentialVerifyResult,
  type ExecutorBinding,
  type HostCredential,
  type HostCredentialInput,
  type HostCredentialUpdate,
  type LibraryEntry,
  type MagpieCatalog,
  type MagpieCatalogRequest,
  type Project,
  remoteMagpieBaseUrl,
  resolveProviderBaseUrl,
  resolveProviderProtocol,
  type VaultSecurityLevel,
  type Workspace,
} from "@ramulus/core";
import { PROFILE_OAUTH_VAULT_NAMESPACE } from "../agents/profiles.ts";
import { restoreBindingInheritance } from "../application/agents/account-change.ts";
import type { Repo } from "../storage/repo.ts";
import { newId } from "../util/ids.ts";
import { generation, VaultJournal } from "./vault-journal.ts";

interface EncryptedVaultFile {
  v: 1;
  iv: string;
  tag: string;
  ciphertext: string;
}

interface StoredSecretRecord {
  secrets: Record<string, string>;
  headers?: Record<string, string> | undefined;
  metadata?: Record<string, string> | undefined;
}

type VaultPayload = Record<string, StoredSecretRecord>;

const KEYCHAIN_SERVICE = "dev.ramulus.host.vault";
const LEGACY_KEYCHAIN_SERVICE = "ai.ramulus.host.vault";

const WIN_DPAPI_PROTECT_PS = [
  "Add-Type -AssemblyName System.Security",
  "$in = [Console]::In.ReadToEnd().Trim()",
  "$bytes = [Text.Encoding]::UTF8.GetBytes($in)",
  "$enc = [Security.Cryptography.ProtectedData]::Protect($bytes, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Console]::Out.Write([Convert]::ToBase64String($enc))",
].join("; ");

const WIN_DPAPI_UNPROTECT_PS = [
  "Add-Type -AssemblyName System.Security",
  "$in = [Console]::In.ReadToEnd().Trim()",
  "$enc = [Convert]::FromBase64String($in)",
  "$dec = [Security.Cryptography.ProtectedData]::Unprotect($enc, $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Console]::Out.Write([Text.Encoding]::UTF8.GetString($dec))",
].join("; ");

export type DpapiExecSync = (
  file: string,
  args: readonly string[],
  options: {
    input: string;
    encoding: "utf8";
    stdio: ["pipe", "pipe", "ignore"];
    timeout: number;
    windowsHide: boolean;
  },
) => string;

/**
 * Loads or creates a 32-byte master key protected by Windows DPAPI (`CurrentUser` scope) in `<dataDir>/vault.dpapi`.
 * Plaintext/ciphertext are passed strictly via stdin/stdout and NEVER appear in command-line arguments.
 * Returns `null` if PowerShell / DPAPI is unavailable so callers can fall back cleanly to `file_protected`.
 */
export function loadOrCreateWindowsDpapiMasterKey(
  dataDir: string,
  options: { exec?: DpapiExecSync } = {},
): { key: Buffer; securityLevel: "os_dpapi" } | null {
  const exec: DpapiExecSync = options.exec ?? ((file, args, opts) => execFileSync(file, args, opts));
  const dpapiPath = join(dataDir, "vault.dpapi");
  const psArgs = (script: string) => ["-NoProfile", "-NonInteractive", "-Command", script];

  if (existsSync(dpapiPath)) {
    try {
      const blob = readFileSync(dpapiPath, "utf8").trim();
      if (!blob) return null;
      const plainHex = exec("powershell.exe", psArgs(WIN_DPAPI_UNPROTECT_PS), {
        input: blob,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "ignore"],
        timeout: 5_000,
        windowsHide: true,
      }).trim();
      const buf = Buffer.from(plainHex, "hex");
      if (buf.length === 32) return { key: buf, securityLevel: "os_dpapi" };
    } catch {
      // Do not overwrite an existing vault.dpapi on transient DPAPI failures; fall back cleanly.
      return null;
    }
    return null;
  }

  try {
    const created = randomBytes(32);
    const protectedBase64 = exec("powershell.exe", psArgs(WIN_DPAPI_PROTECT_PS), {
      input: created.toString("hex"),
      encoding: "utf8",
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 5_000,
      windowsHide: true,
    }).trim();
    if (!protectedBase64 || Buffer.from(protectedBase64, "base64").length === 0) {
      return null;
    }
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const tmp = `${dpapiPath}.${randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, `${protectedBase64}\n`, { mode: 0o600 });
      renameSync(tmp, dpapiPath);
    } catch (err) {
      try {
        unlinkSync(tmp);
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
    return { key: created, securityLevel: "os_dpapi" };
  } catch {
    return null;
  }
}

function maskSecretHint(
  kind: HostCredential["kind"],
  secrets: Record<string, string>,
  metadata?: Record<string, string>,
): string {
  const firstVal = Object.values(secrets)[0]?.trim() ?? "";
  if (firstVal.length >= 10) {
    const prefix = firstVal.slice(0, Math.min(7, Math.max(3, firstVal.indexOf("-") + 4 || 4)));
    const suffix = firstVal.slice(-4);
    return `${prefix}…${suffix}`;
  }
  if (firstVal.length > 0) return `••••${firstVal.slice(-2)}`;
  if (metadata?.profile) return `profile:${metadata.profile}`;
  return kind;
}

export type MacosSecurityExecSync = (
  file: string,
  args: readonly string[],
  options: {
    encoding: "utf8";
    stdio: ["ignore", "pipe", "ignore"];
    timeout: number;
    env?: NodeJS.ProcessEnv;
  },
) => string;

function execExitStatus(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : null;
}

function parseDefaultKeychainPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const unquoted = trimmed.replace(/^"(.*)"$/, "$1").trim();
  return unquoted.length > 0 ? unquoted : null;
}

export function shouldSkipOsKeyring(env: NodeJS.ProcessEnv, ambientEnv: NodeJS.ProcessEnv = process.env): boolean {
  return (
    env.RAMULUS_VAULT_FILE_ONLY === "1" ||
    ambientEnv.RAMULUS_VAULT_FILE_ONLY === "1" ||
    env.VITEST === "true" ||
    ambientEnv.VITEST === "true" ||
    env.NODE_ENV === "test" ||
    ambientEnv.NODE_ENV === "test"
  );
}

/**
 * Loads or creates a 32-byte master key in the user's default macOS Keychain.
 *
 * Resolves an existing default keychain path via read-only `default-keychain` first and passes it
 * explicitly to `find-generic-password` / `add-generic-password` so macOS never shows a
 * "Keychain Not Found" modal when `HOME` is isolated or no default keychain exists. Only creates
 * a new entry when lookup definitively returns exit status `44` (`errSecItemNotFound`) and
 * `allowCreate` is not disabled — never on locked keychains, timeouts, or transient errors.
 */
export function loadOrCreateMacosKeychainMasterKey(
  accountName: string,
  options: {
    exec?: MacosSecurityExecSync;
    env?: NodeJS.ProcessEnv;
    keychainExists?: (path: string) => boolean;
    allowCreate?: boolean;
  } = {},
): { key: Buffer; securityLevel: "os_keychain" } | null {
  const exec: MacosSecurityExecSync = options.exec ?? ((file, args, opts) => execFileSync(file, args, opts));
  const keychainExists = options.keychainExists ?? existsSync;
  const execOpts = {
    encoding: "utf8" as const,
    stdio: ["ignore", "pipe", "ignore"] as ["ignore", "pipe", "ignore"],
    timeout: 5_000,
    ...(options.env ? { env: options.env } : {}),
  };

  let keychainPath: string | null = null;
  try {
    keychainPath = parseDefaultKeychainPath(exec("/usr/bin/security", ["default-keychain"], execOpts));
  } catch {
    return null;
  }
  if (!keychainPath || !keychainExists(keychainPath)) {
    return null;
  }

  try {
    const found = exec(
      "/usr/bin/security",
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", accountName, "-w", keychainPath],
      execOpts,
    ).trim();
    if (/^[0-9a-f]{64}$/i.test(found)) {
      const buf = Buffer.from(found, "hex");
      if (buf.length === 32) return { key: buf, securityLevel: "os_keychain" };
    }
    return null;
  } catch (error) {
    if (execExitStatus(error) !== 44) {
      return null;
    }
  }

  // Seamless one-way read migration for Hosts initialized under the pre-public Keychain service name.
  try {
    const legacyFound = exec(
      "/usr/bin/security",
      ["find-generic-password", "-s", LEGACY_KEYCHAIN_SERVICE, "-a", accountName, "-w", keychainPath],
      execOpts,
    ).trim();
    if (/^[0-9a-f]{64}$/i.test(legacyFound)) {
      const buf = Buffer.from(legacyFound, "hex");
      if (buf.length === 32) {
        try {
          exec(
            "/usr/bin/security",
            ["add-generic-password", "-s", KEYCHAIN_SERVICE, "-a", accountName, "-w", legacyFound, keychainPath],
            execOpts,
          );
        } catch {
          // Best-effort copy into the current service; returning the verified legacy key still succeeds.
        }
        return { key: buf, securityLevel: "os_keychain" };
      }
    }
  } catch (error) {
    if (execExitStatus(error) !== 44) {
      return null;
    }
  }

  if (options.allowCreate === false) {
    return null;
  }

  const created = randomBytes(32);
  try {
    exec(
      "/usr/bin/security",
      ["add-generic-password", "-s", KEYCHAIN_SERVICE, "-a", accountName, "-w", created.toString("hex"), keychainPath],
      execOpts,
    );
    return { key: created, securityLevel: "os_keychain" };
  } catch (error) {
    // If another process created the same account concurrently (exit 45 = errSecDuplicateItem), read it back.
    if (execExitStatus(error) === 45) {
      try {
        const found = exec(
          "/usr/bin/security",
          ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", accountName, "-w", keychainPath],
          execOpts,
        ).trim();
        if (/^[0-9a-f]{64}$/i.test(found)) {
          const buf = Buffer.from(found, "hex");
          if (buf.length === 32) return { key: buf, securityLevel: "os_keychain" };
        }
      } catch {
        return null;
      }
    }
    return null;
  }
}

function loadOrCreateMasterKey(
  dataDir: string,
  hostId: string,
  env: NodeJS.ProcessEnv,
  allowCreate: boolean,
): { key: Buffer; securityLevel: VaultSecurityLevel } {
  // 1. Explicit external key file (headless servers / Docker secrets / tests)
  const keyFileEnv = env.RAMULUS_VAULT_KEY_FILE?.trim();
  if (keyFileEnv) {
    if (existsSync(keyFileEnv)) {
      const hex = readFileSync(keyFileEnv, "utf8").trim();
      const buf = Buffer.from(hex, "hex");
      if (/^[0-9a-f]{64}$/i.test(hex)) return { key: buf, securityLevel: "external_env_key" };
      throw new Error(
        `RAMULUS_VAULT_KEY_FILE (${keyFileEnv}) does not contain a valid 32-byte hex key; refusing to overwrite`,
      );
    }
    if (!allowCreate) throw new Error("Missing external vault key");
    mkdirSync(dirname(keyFileEnv), { recursive: true, mode: 0o700 });
    const created = randomBytes(32);
    writeFileSync(keyFileEnv, `${created.toString("hex")}\n`, { mode: 0o600, flag: "wx", flush: true });
    return { key: created, securityLevel: "external_env_key" };
  }

  const keyFilePath = join(dataDir, "vault.key");
  const hasLocalKeyFile = existsSync(keyFilePath);
  const accountName = `vault-${hostId}`;

  // Allow deterministic file-protected mode in automated tests / CI to avoid polluting host Keychain,
  // including tests that pass a minimal custom `env` omitting `VITEST` / `NODE_ENV`.
  const skipOsKeyring = shouldSkipOsKeyring(env);

  // 2. macOS Keychain
  if (!skipOsKeyring && process.platform === "darwin") {
    const keychain = loadOrCreateMacosKeychainMasterKey(accountName, {
      env,
      allowCreate: allowCreate && !hasLocalKeyFile,
    });
    if (keychain) return keychain;
  }

  // 3. Linux Secret Service (secret-tool)
  if (!skipOsKeyring && process.platform === "linux") {
    for (const service of [KEYCHAIN_SERVICE, LEGACY_KEYCHAIN_SERVICE]) {
      try {
        const found = execFileSync("secret-tool", ["lookup", "service", service, "account", accountName], {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          timeout: 2_500,
          env,
        }).trim();
        const buf = Buffer.from(found, "hex");
        if (buf.length === 32) {
          if (service === LEGACY_KEYCHAIN_SERVICE) {
            try {
              execFileSync(
                "secret-tool",
                ["store", "--label", "Ramulus Host Vault Key", "service", KEYCHAIN_SERVICE, "account", accountName],
                { input: found, stdio: ["pipe", "ignore", "ignore"], timeout: 2_500, env },
              );
            } catch {
              // Best-effort migration copy
            }
          }
          return { key: buf, securityLevel: "os_keyring" };
        }
      } catch {
        // Try next service or create below
      }
    }
    if (allowCreate && !hasLocalKeyFile) {
      try {
        const created = randomBytes(32);
        execFileSync(
          "secret-tool",
          ["store", "--label", "Ramulus Host Vault Key", "service", KEYCHAIN_SERVICE, "account", accountName],
          { input: created.toString("hex"), stdio: ["pipe", "ignore", "ignore"], timeout: 2_500, env },
        );
        return { key: created, securityLevel: "os_keyring" };
      } catch {
        // Fall back to 0o600 key file
      }
    }
  }

  // 4. Windows DPAPI (ProtectedData CurrentUser via PowerShell stdin/stdout)
  if (!skipOsKeyring && process.platform === "win32" && (allowCreate || existsSync(join(dataDir, "vault.dpapi")))) {
    const dpapi = loadOrCreateWindowsDpapiMasterKey(dataDir);
    if (dpapi) return dpapi;
  }

  // 5. Explicit file-protected 0o600 master key in dataDir
  if (existsSync(keyFilePath)) {
    const hex = readFileSync(keyFilePath, "utf8").trim();
    const buf = Buffer.from(hex, "hex");
    if (/^[0-9a-f]{64}$/i.test(hex)) return { key: buf, securityLevel: "file_protected" };
    throw new Error("Invalid vault key");
  }
  if (!allowCreate) throw new Error("Missing vault key");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const created = randomBytes(32);
  const tmp = `${keyFilePath}.${randomUUID()}.tmp`;
  writeFileSync(tmp, `${created.toString("hex")}\n`, { mode: 0o600, flag: "wx", flush: true });
  renameSync(tmp, keyFilePath);
  try {
    chmodSync(keyFilePath, 0o600);
  } catch {
    // ignore on platforms without POSIX chmod
  }
  return { key: created, securityLevel: "file_protected" };
}

export class SecretVaultError extends Error {
  readonly status: 400 | 404 | 409;
  readonly code: string;
  readonly usedBy: CredentialUsageRef[] | undefined;
  constructor(status: 400 | 404 | 409, code: string, message: string, usedBy?: CredentialUsageRef[]) {
    super(message);
    this.status = status;
    this.code = code;
    this.usedBy = usedBy;
  }
}

// A pasted Claude token or credentials export is not an inference API key.
// Check incoming writes only, including custom providers and authorization headers.
function rejectClaudeOAuthAsApiKey(
  kind: HostCredential["kind"],
  input: Pick<HostCredentialUpdate, "secrets" | "headers">,
): void {
  if (kind !== "api_key" && kind !== "custom_gateway") return;
  const values = [...Object.values(input.secrets ?? {}), ...Object.values(input.headers ?? {})];
  if (values.some((value) => /\bsk-ant-(?:oat|ort)01-|"claudeAiOauth"\s*:/i.test(value))) {
    throw new SecretVaultError(
      400,
      "invalid_credentials",
      "Use an API key or gateway key here. Complete Claude account sign-in in Claude Code.",
    );
  }
}

export class SecretVault {
  #securityLevel: VaultSecurityLevel = "file_protected";
  readonly #repo: Repo;
  readonly #journal: VaultJournal;
  readonly #hostId: string;
  readonly #loadKey: (allowCreate: boolean) => { key: Buffer; securityLevel: VaultSecurityLevel };
  #masterKey: Buffer | null = null;
  #secrets: VaultPayload = {};
  #cachedSecretValues: string[] | null = null;
  #unregisterRedactor: (() => void) | null = null;
  #state: "empty" | "ready" | "recovery" | "fault" = "fault";
  #generation: string | null = null;
  #restore: { generation: string; damaged: string | null } | null = null;
  #working = false;
  #closed = false;
  readonly #catalogReads = new Map<string, Promise<MagpieCatalog>>();
  readonly #probes = new Map<string, symbol>();

  constructor(dataDir: string, hostId: string, repo: Repo, env: NodeJS.ProcessEnv = process.env) {
    this.#repo = repo;
    this.#hostId = hostId;
    this.#journal = new VaultJournal(join(dataDir, "vault.enc"));
    this.#loadKey = (allowCreate) => loadOrCreateMasterKey(dataDir, hostId, env, allowCreate);
    this.recover("recheck");
    this.#unregisterRedactor = registerSecretRedactor(() => this.#allSecretValues());
    this.#repo.setVaultCredentialsEnricher((credentials) => this.enrich(credentials));
  }

  get securityLevel() {
    return this.#securityLevel;
  }

  get available() {
    return !this.#closed && (this.#state === "empty" || this.#state === "ready");
  }

  get health() {
    return { state: this.#state, canRestore: this.#restore !== null };
  }

  #assertAvailable(): void {
    if (!this.available)
      throw new SecretVaultError(409, "vault_unavailable", "Recheck the protected vault before continuing.");
  }

  #lock(state: "fault" | "recovery"): void {
    this.#state = state;
    this.#catalogReads.clear();
    this.#probes.clear();
    this.#secrets = {};
    this.#cachedSecretValues = null;
    this.#masterKey?.fill(0);
    this.#masterKey = null;
    this.#restore = null;
  }

  /** Never authorize a restore from a client path or from another SQLite generation. */
  recover(action: "recheck" | "restore"): void {
    if (this.#closed || this.#working || (action === "restore" && !this.#restore))
      throw new SecretVaultError(409, "vault_conflict", "Recheck the vault before retrying.");
    const consent = this.#restore;
    this.#lock("recovery");
    try {
      const committed = this.#repo.vaultGeneration();
      this.#journal.reconcile(committed);
      let data = this.#journal.current();
      const empty =
        data === null && committed === null && this.#journal.backup() === null && !this.#repo.hasVaultDependencies();
      if (data === null && !empty && !committed) return;
      const loaded = this.#loadKey(empty);
      this.#masterKey = loaded.key;
      this.#securityLevel = loaded.securityLevel;
      if (empty) {
        this.#generation = null;
        this.#state = "empty";
        return;
      }
      if (committed && generation(data) !== committed) {
        const backup = this.#journal.backup();
        if (!backup || generation(backup) !== committed) return;
        this.#decrypt(backup);
        if (action !== "restore" || consent?.generation !== committed || consent.damaged !== data) {
          this.#restore = { generation: committed, damaged: data };
          return;
        }
        this.#journal.restore(backup, data);
        data = this.#journal.current();
        if (data !== backup) return;
      }
      if (data === null) return;
      const records = this.#decrypt(data);
      if (!committed && !this.#hasLegacySecrets(records)) return;
      this.#journal.ensureBackup(data);
      const id = generation(data);
      if (!committed) this.#repo.write(() => this.#repo.setKv("vault.generation", id));
      this.#generation = id;
      this.#secrets = records;
      this.#state = "ready";
    } catch {
      // Do not emit filesystem paths, provider errors or key material into Host diagnostics.
      this.#lock("fault");
    }
  }

  close(): void {
    this.#closed = true;
    this.#repo.setVaultCredentialsEnricher(null);
    this.#unregisterRedactor?.();
    this.#unregisterRedactor = null;
    this.#lock("fault");
  }

  #allSecretValues(): string[] {
    if (this.#cachedSecretValues) return this.#cachedSecretValues;
    const out: string[] = [];
    for (const record of Object.values(this.#secrets)) {
      for (const v of Object.values(record.secrets)) {
        if (v && v.length >= 8) out.push(v);
      }
      for (const v of Object.values(record.headers ?? {})) {
        if (v && v.length >= 8) out.push(v);
      }
    }
    this.#cachedSecretValues = out;
    return out;
  }

  // Before adopting an unversioned file, check only dependencies proved by SQLite.
  // Matching IDs cannot distinguish two versions of the same secret.
  #hasLegacySecrets(records: VaultPayload): boolean {
    const has = (namespace: string, key: string) => {
      const values = records[`__internal__:${namespace}`]?.secrets;
      return !!values && Object.hasOwn(values, key) && !!values[key]?.trim();
    };
    for (const profile of this.#repo.agentProfiles()) {
      if (profile.vaultSecretBacked && !has(PROFILE_OAUTH_VAULT_NAMESPACE, profile.id)) return false;
    }
    if (this.#repo.peerHosts().some((peer) => peer.paired) && !has("host-connections", "state")) return false;
    // Older user sessions can have an access token alone. Managed Hosts use a Host token.
    return (
      has("cloud-account", "hostToken") ||
      has("cloud-account", "refreshToken") ||
      has("cloud-account", "accessToken") ||
      !this.#repo.db.stmt<[], { slot: number }>("SELECT slot FROM cloud_binding WHERE slot = 1").get()
    );
  }

  #decrypt(data: string): VaultPayload {
    const parsed = JSON.parse(data) as EncryptedVaultFile;
    if (parsed.v !== 1 || !parsed.iv || !parsed.tag || !parsed.ciphertext || !this.#masterKey) {
      throw new Error("Unsupported vault file format");
    }
    const decipher = createDecipheriv("aes-256-gcm", this.#masterKey, Buffer.from(parsed.iv, "base64"), {
      authTagLength: 16,
    });
    decipher.setAuthTag(Buffer.from(parsed.tag, "base64"));
    const plain = Buffer.concat([decipher.update(Buffer.from(parsed.ciphertext, "base64")), decipher.final()]);
    const records = JSON.parse(plain.toString("utf8")) as VaultPayload;
    const dictionary = (value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value);
    const strings = (value: object) => dictionary(value) && Object.values(value).every((v) => typeof v === "string");
    if (!dictionary(records)) throw new Error("Invalid vault payload");
    const ids = new Set(this.#repo.vaultCredentials().map((cred) => cred.id));
    for (const [id, record] of Object.entries(records)) {
      if (
        (!id.startsWith("__internal__:") && !ids.delete(id)) ||
        !strings(record.secrets) ||
        (record.headers !== undefined && !strings(record.headers)) ||
        (record.metadata !== undefined && !strings(record.metadata))
      )
        throw new Error("Inconsistent vault payload");
    }
    if (ids.size) throw new Error("Missing vault payload");
    return records;
  }

  #encrypt(): string {
    if (!this.#masterKey) throw new Error("Missing vault key");
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.#masterKey, iv);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(this.#secrets), "utf8"), cipher.final()]);
    const file: EncryptedVaultFile = {
      v: 1,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };
    return JSON.stringify(file);
  }

  /** Copy on first write. Nested changes prepare one envelope after all metadata and references have been written. */
  #edit(fn: () => void): void {
    this.#assertAvailable();
    this.#repo.write(() => {
      if (!this.#working) {
        const before = this.#secrets;
        const previous = this.#generation;
        let next: string | null = null;
        this.#working = true;
        this.#secrets = { ...before };
        this.#repo.afterRollback(() => {
          this.#working = false;
          this.#secrets = before;
          this.#cachedSecretValues = null;
          try {
            this.#journal.reconcile(this.#repo.vaultGeneration());
            if (this.#repo.vaultGeneration() !== previous || generation(this.#journal.current()) !== previous)
              this.#lock("recovery");
          } catch {
            this.#lock("recovery");
          }
        });
        this.#repo.beforeCommit(() => {
          if (this.#repo.vaultGeneration() !== previous)
            throw new SecretVaultError(409, "vault_conflict", "Vault changed. Recheck before saving.");
          const data = this.#encrypt();
          this.#decrypt(data);
          next = generation(data);
          this.#journal.prepare(previous, data);
          this.#repo.setKv("vault.generation", next);
        });
        this.#repo.afterCommit(() => {
          this.#working = false;
          this.#generation = next;
          this.#state = "ready";
          try {
            this.#journal.reconcile(next);
          } catch {
            this.#lock("recovery");
          }
        });
      }
      this.#cachedSecretValues = null;
      fn();
    });
  }

  private buildUsageIndex(preloaded?: {
    executorBindings?: readonly ExecutorBinding[];
    library?: readonly LibraryEntry[];
    projects?: readonly Project[];
    workspaces?: readonly Workspace[];
  }): {
    bindingsByCred: Map<string, ExecutorBinding[]>;
    dependencies: Map<string, CredentialUsageRef[]>;
    projectsById: Map<string, Project>;
    workspacesById: Map<string, Workspace>;
  } {
    const bindingsByCred = new Map<string, ExecutorBinding[]>();
    let needsProjects = false;
    let needsWorkspaces = false;
    for (const binding of preloaded?.executorBindings ?? this.#repo.executorBindings()) {
      if (binding.target.kind !== "host_credential") continue;
      const list = bindingsByCred.get(binding.target.credentialId);
      if (list) list.push(binding);
      else bindingsByCred.set(binding.target.credentialId, [binding]);
      if (binding.scope.kind === "project") needsProjects = true;
      else if (binding.scope.kind === "workspace") needsWorkspaces = true;
    }

    const dependencies = new Map<string, CredentialUsageRef[]>();
    const add = (id: string, ref: CredentialUsageRef) => {
      const list = dependencies.get(id) ?? [];
      if (!list.some((item) => item.kind === ref.kind && item.dependency === ref.dependency && item.id === ref.id))
        list.push(ref);
      dependencies.set(id, list);
    };
    for (const entry of preloaded?.library ?? this.#repo.library()) {
      if (entry.resource.kind !== "mcp") continue;
      const srv = entry.resource.server;
      const ids = new Set<string>();
      if (srv.transport === "stdio") {
        for (const config of [srv, srv.localOverride]) {
          for (const item of config?.env ?? []) if (item.credentialId) ids.add(item.credentialId);
          for (const arg of config?.args ?? []) {
            for (const match of arg.matchAll(/vault:([A-Za-z0-9_-]+):[A-Za-z0-9_.-]+/g))
              if (match[1]) ids.add(match[1]);
          }
        }
      } else {
        if (srv.oauth?.clientSecretCredentialId) ids.add(srv.oauth.clientSecretCredentialId);
        for (const account of [srv, ...(srv.headerAccounts ?? [])]) {
          if (account.bearerCredentialId) ids.add(account.bearerCredentialId);
          for (const h of account.headers ?? []) if (h.credentialId) ids.add(h.credentialId);
        }
      }
      for (const id of ids) add(id, { kind: "mcp", id: entry.id, label: `MCP: ${entry.resource.name}` });
    }
    for (const pool of this.#repo.accountPools()) {
      const ref: CredentialUsageRef = { kind: "builtin_engine", dependency: "pool", id: pool.id, label: pool.name };
      for (const { target } of pool.members) if (target.kind === "host_credential") add(target.credentialId, ref);
      for (const target of pool.policy?.paidFallbacks ?? []) add(target.credentialId, ref);
      for (const target of pool.policy?.contextTransfer ?? [])
        if (target.targetKey.startsWith("cred:")) add(target.targetKey.slice(5), ref);
    }
    // Session names and private Companion configuration must never appear in a vault event.
    for (const { credential, running } of this.#repo.vaultSessionReferences()) {
      const dependency = running ? "running" : "session";
      add(credential, { kind: "builtin_engine", dependency, id: dependency, label: dependency });
    }
    for (const rule of this.#repo.companionTriggers()) {
      if (rule.source.type === "webhook")
        add(rule.source.secretCredentialId, {
          kind: "builtin_engine",
          dependency: "webhook",
          id: "webhook",
          label: "Webhook",
        });
    }
    for (const rule of this.#repo.companionNotificationRules()) {
      if (rule.outboundWebhookCredentialId)
        add(rule.outboundWebhookCredentialId, {
          kind: "builtin_engine",
          dependency: "notification",
          id: "notification",
          label: "Notification",
        });
    }

    const projectsById = needsProjects
      ? new Map((preloaded?.projects ?? this.#repo.projects()).map((p) => [p.id, p]))
      : new Map<string, Project>();
    const workspacesById = needsWorkspaces
      ? new Map((preloaded?.workspaces ?? this.#repo.workspaces()).map((w) => [w.id, w]))
      : new Map<string, Workspace>();

    return { bindingsByCred, dependencies, projectsById, workspacesById };
  }

  private references(cred: HostCredential, index = this.buildUsageIndex()) {
    const credentialId = cred.id;
    const refs: CredentialUsageRef[] = [];
    for (const binding of index.bindingsByCred.get(credentialId) ?? []) {
      if (binding.scope.kind === "executor_default") {
        refs.push({ kind: "executor", id: binding.executor, label: `${binding.executor} default` });
      } else if (binding.scope.kind === "project") {
        const proj = index.projectsById.get(binding.scope.projectId);
        refs.push({
          kind: "project",
          id: binding.scope.projectId,
          label: `${binding.executor} · ${proj?.name ?? "Project"}`,
        });
      } else {
        const ws = index.workspacesById.get(binding.scope.workspaceId);
        refs.push({
          kind: "workspace",
          id: binding.scope.workspaceId,
          label: `${binding.executor} · ${ws?.name ?? "Workspace"}`,
        });
      }
    }

    refs.push(...(index.dependencies.get(credentialId) ?? []));
    const bindings = (index.bindingsByCred.get(credentialId) ?? []).map(({ id, updatedAt, scope, executor }) => [
      id,
      updatedAt,
      scope,
      executor,
    ]);
    const referenceVersion = createHash("sha256")
      .update(JSON.stringify([this.#hostId, credentialId, cred.configRevision, cred.label, bindings, refs]))
      .digest("hex");
    return { usedBy: refs, referenceVersion };
  }

  private gatewayHint(cred: HostCredential): Pick<HostCredential, "gatewayAuth"> {
    if (cred.kind !== "custom_gateway" || cred.provider !== "magpie" || cred.headerNames.length) return {};
    const secrets = this.#secrets[cred.id]?.secrets;
    if (!secrets) return {};
    const key = secrets.apiKey ?? secrets.token ?? secrets.bearerToken;
    return {
      gatewayAuth: !isAnonymousMagpieKey(key) ? "api_key" : secrets.factoryApiKey ? "agent_key" : "anonymous",
    };
  }

  enrich(
    credentials: HostCredential[],
    preloaded?: {
      executorBindings?: readonly ExecutorBinding[];
      library?: readonly LibraryEntry[];
      projects?: readonly Project[];
      workspaces?: readonly Workspace[];
    },
  ): HostCredential[] {
    if (credentials.length === 0) return [];
    const index = this.buildUsageIndex(preloaded);
    return credentials.map((cred) => ({
      ...cred,
      ...this.gatewayHint(cred),
      ...this.references(cred, index),
    }));
  }

  list(preloaded?: {
    executorBindings?: readonly ExecutorBinding[];
    library?: readonly LibraryEntry[];
    projects?: readonly Project[];
    workspaces?: readonly Workspace[];
  }): HostCredential[] {
    return this.enrich(this.#repo.vaultCredentials(), preloaded);
  }

  get(id: string): HostCredential | null {
    const cred = this.#repo.vaultCredential(id);
    return cred ? { ...cred, ...this.gatewayHint(cred), ...this.references(cred) } : null;
  }

  /** Lookup for the direct Provider connector. Never open API keys while listing model accounts. */
  pluginProviderBinding(id: string) {
    const metadata = this.#secrets[id]?.metadata;
    if (!metadata || !Object.hasOwn(metadata, "pluginProviderId")) return;
    return {
      installationId: metadata.pluginProviderId,
      installedGeneration: metadata.pluginProviderGeneration,
      baseUrl: metadata.pluginProviderUrl,
      protocol: metadata.pluginProviderProtocol,
    };
  }

  /** Host-internal secret reader. Never serialize its return value to HTTP/SSE/SQLite. */
  readSecrets(id: string): StoredSecretRecord | null {
    const rec = this.#secrets[id];
    if (!rec) return null;
    return {
      secrets: { ...rec.secrets },
      ...(rec.headers ? { headers: { ...rec.headers } } : {}),
      ...(rec.metadata ? { metadata: { ...rec.metadata } } : {}),
    };
  }

  /** Host-internal encrypted secret reader stored only in vault.enc (never written to SQLite). */
  readInternalSecret(namespace: string, key: string): string | null {
    const rec = this.#secrets[`__internal__:${namespace}`];
    return rec?.secrets[key] ?? null;
  }

  /** Host-internal encrypted secret writer stored only in vault.enc; null or empty string clears the key. */
  setInternalSecret(namespace: string, key: string, value: string | null): void {
    const bucketKey = `__internal__:${namespace}`;
    const current = this.#secrets[bucketKey];
    const nextSecrets = { ...(current?.secrets ?? {}) };
    if (value === null || value === "") {
      delete nextSecrets[key];
    } else {
      nextSecrets[key] = value;
    }
    this.#edit(() => {
      if (Object.keys(nextSecrets).length === 0) delete this.#secrets[bucketKey];
      else this.#secrets[bucketKey] = { secrets: nextSecrets };
    });
  }

  publishWithSecrets<T>(publish: () => T extends PromiseLike<unknown> ? never : T): T {
    this.#assertAvailable();
    return this.#repo.write(publish);
  }

  create(input: HostCredentialInput): HostCredential {
    rejectClaudeOAuthAsApiKey(input.kind, input);
    const id = newId("cred");
    const now = Date.now();
    const record: StoredSecretRecord = {
      secrets: { ...input.secrets },
      ...(input.headers ? { headers: { ...input.headers } } : {}),
      ...(input.metadata ? { metadata: { ...input.metadata } } : {}),
    };
    const cred: HostCredential = {
      configRevision: randomUUID(),
      id,
      label: input.label,
      kind: input.kind,
      provider: input.provider,
      hint: maskSecretHint(input.kind, input.secrets, input.metadata),
      baseUrl: input.baseUrl ?? null,
      region: input.region ?? null,
      headerNames: Object.keys(input.headers ?? {}),
      verifyStatus: "unverified",
      lastVerifiedAt: null,
      lastVerifyError: null,
      usedBy: [],
      createdAt: now,
      updatedAt: now,
    };
    this.#edit(() => {
      this.#secrets[id] = record;
      this.#repo.saveVaultCredential(cred);
    });
    return this.get(id) ?? cred;
  }

  update(id: string, patch: HostCredentialUpdate): HostCredential {
    const existing = this.#repo.vaultCredential(id);
    if (!existing) throw new SecretVaultError(404, "not_found", "Credential not found");
    this.#assertAvailable();
    if (patch.expectedRevision !== undefined && (existing.configRevision ?? null) !== patch.expectedRevision)
      throw new SecretVaultError(409, "credential_changed", "Review the current credential before saving.");
    rejectClaudeOAuthAsApiKey(existing.kind, patch);
    const currentSecrets = this.#secrets[id] ?? { secrets: {} };
    const nextSecrets: StoredSecretRecord = {
      secrets: patch.secrets ? { ...currentSecrets.secrets, ...patch.secrets } : currentSecrets.secrets,
      headers: patch.headers !== undefined ? { ...patch.headers } : currentSecrets.headers,
      metadata: currentSecrets.metadata,
    };
    const configChanged =
      !isDeepStrictEqual(nextSecrets.secrets, currentSecrets.secrets) ||
      !isDeepStrictEqual(nextSecrets.headers ?? {}, currentSecrets.headers ?? {}) ||
      (patch.provider !== undefined && patch.provider !== existing.provider) ||
      (patch.baseUrl !== undefined && patch.baseUrl !== existing.baseUrl) ||
      (patch.region !== undefined && patch.region !== existing.region);
    const next: HostCredential = {
      ...existing,
      ...(configChanged
        ? {
            configRevision: randomUUID(),
            organizationId: undefined,
            billingEvidence: undefined,
            lastVerifiedAt: null,
            lastVerifyError: null,
            verifyStatus: "unverified" as const,
          }
        : {}),
      label: patch.label ?? existing.label,
      provider: patch.provider ?? existing.provider,
      baseUrl: patch.baseUrl !== undefined ? patch.baseUrl : existing.baseUrl,
      region: patch.region !== undefined ? patch.region : existing.region,
      headerNames: Object.keys(nextSecrets.headers ?? {}),
      hint: patch.secrets ? maskSecretHint(existing.kind, nextSecrets.secrets, nextSecrets.metadata) : existing.hint,
      updatedAt: Date.now(),
    };
    this.#edit(() => {
      this.#secrets[id] = nextSecrets;
      this.#repo.saveVaultCredential(next);
    });
    return this.get(id) ?? next;
  }

  remove(id: string, options?: { force?: boolean; referenceVersion?: string | undefined }): boolean {
    this.#assertAvailable();
    return this.#repo.write(() => {
      const existing = this.#repo.vaultCredential(id);
      if (!existing) return false;
      const index = this.buildUsageIndex();
      const { usedBy, referenceVersion } = this.references(existing, index);
      if (usedBy.some((ref) => ref.kind === "mcp" || ref.dependency))
        throw new SecretVaultError(
          409,
          "account_referenced",
          "Release the protected dependencies before deleting this credential.",
          usedBy,
        );
      if (
        (options?.referenceVersion !== undefined || (options?.force && usedBy.length)) &&
        options?.referenceVersion !== referenceVersion
      )
        throw new SecretVaultError(
          409,
          "credential_changed",
          "Review the current credential and bindings before deleting.",
          usedBy,
        );
      if (usedBy.length && !options?.force)
        throw new SecretVaultError(
          409,
          "credential_in_use",
          "Review the current bindings before deleting this credential.",
          usedBy,
        );
      this.#edit(() => {
        delete this.#secrets[id];
        this.#probes.delete(id);
        for (const binding of index.bindingsByCred.get(id) ?? []) restoreBindingInheritance(this.#repo, binding);
        this.#repo.deleteVaultCredential(id);
      });
      return true;
    });
  }

  /** Keep the last owner until replacement so a late sign-in cannot clean up a separately verified record. */
  ownsVerification(id: string, probe: symbol): boolean {
    return this.available && this.#probes.get(id) === probe;
  }

  /** Share overlapping requests without changing credential verification, bindings or account revisions. */
  async magpieModels({ credentialId: id, revision }: MagpieCatalogRequest): Promise<MagpieCatalog> {
    this.#assertAvailable();
    const cred = this.#repo.vaultCredential(id);
    const stored = this.#secrets[id];
    if (
      !cred ||
      !stored ||
      cred.provider !== "magpie" ||
      cred.kind !== "custom_gateway" ||
      cred.verifyStatus === "invalid" ||
      (cred.configRevision ?? null) !== revision ||
      Object.keys(stored.headers ?? {}).length
    )
      throw new SecretVaultError(409, "vault_unavailable", "Magpie binding is unavailable");
    const raw = resolveProviderBaseUrl("magpie", cred.baseUrl) ?? "";
    const local = isLocalMagpieEndpoint(raw);
    const base = local ? raw.replace(/\/+$/, "") : remoteMagpieBaseUrl(raw);
    const secret = stored.secrets.apiKey ?? stored.secrets.token ?? stored.secrets.bearerToken;
    const key = isAnonymousMagpieKey(secret) ? "" : (secret ?? "");
    if (!base || (!local && !key))
      throw new SecretVaultError(409, "vault_unavailable", "Magpie binding is unavailable");
    const scope = JSON.stringify([id, revision]);
    const pending = this.#catalogReads.get(scope);
    if (pending) return pending;
    const read = fetchMagpieCatalog(/\/v\d+$/i.test(base) ? base : `${base}/v1`, key).then((models) => {
      const current = this.#repo.vaultCredential(id);
      if (
        !this.available ||
        this.#catalogReads.get(scope) !== read ||
        !current ||
        current.verifyStatus === "invalid" ||
        (current.configRevision ?? null) !== revision
      )
        throw new SecretVaultError(409, "vault_unavailable", "Magpie binding changed");
      return models;
    });
    this.#catalogReads.set(scope, read);
    try {
      return await read;
    } finally {
      if (this.#catalogReads.get(scope) === read) this.#catalogReads.delete(scope);
    }
  }

  async verify(id: string, signal?: AbortSignal, probe = Symbol()): Promise<CredentialVerifyResult> {
    const cred = this.#repo.vaultCredential(id);
    if (!cred) throw new SecretVaultError(404, "not_found", "Credential not found");
    this.#assertAvailable();
    const stored = this.#secrets[id];
    if (!stored) throw new SecretVaultError(409, "vault_unavailable", "Credential data is unavailable");
    this.#probes.set(id, probe);
    const checkedAt = Math.max(Date.now(), cred.lastVerifiedAt ?? 0);
    const apiKey = stored?.secrets.apiKey ?? stored?.secrets.token ?? stored?.secrets.bearerToken ?? "";
    const headers = stored?.headers ?? {};

    let result: CredentialVerifyResult;
    try {
      const timeout = AbortSignal.timeout(10_000);
      const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
      const proto = resolveProviderProtocol(cred.provider, cred.kind);
      if (cred.kind === "mcp_secret" || cred.kind === "cloud_iam") {
        result = {
          ok: Boolean(Object.keys(stored?.secrets ?? {}).length),
          status: Object.keys(stored?.secrets ?? {}).length ? "ok" : "invalid",
          message: Object.keys(stored?.secrets ?? {}).length
            ? "Credential is securely stored and ready for runtime injection"
            : "Missing secret payload",
          models: [],
          checkedAt,
        };
      } else if (
        cred.provider === "magpie" &&
        cred.baseUrl &&
        isLocalMagpieEndpoint(cred.baseUrl) &&
        !Object.keys(headers).length
      ) {
        try {
          const models = await verifyLocalMagpieModels(cred.baseUrl, apiKey, sig);
          result = {
            ok: models.length > 0,
            status: models.length ? "ok" : "invalid",
            message: models.length
              ? `Connected to Magpie (${models.length} models)`
              : "Magpie did not return any chat models",
            models,
            checkedAt,
          };
        } catch (error) {
          result = {
            ok: false,
            status: error instanceof AgentError && error.code === "auth_required" ? "invalid" : "unverified",
            message: "Unable to load the local Magpie catalog",
            models: [],
            checkedAt,
          };
        }
      } else if (proto === "anthropic") {
        const base = (resolveProviderBaseUrl(cred.provider, cred.baseUrl) || "https://api.anthropic.com").replace(
          /\/+$/,
          "",
        );
        const url = /\/v\d+$/i.test(base) ? `${base}/models` : `${base}/v1/models`;
        const res = await fetch(url, {
          headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", ...headers },
          signal: sig,
        });
        if (res.ok) {
          const data = (await res.json()) as { data?: Array<{ id?: string }> };
          const models = (data.data ?? [])
            .map((m) => m.id ?? "")
            .filter(Boolean)
            .slice(0, 30);
          result = {
            ok: true,
            status: "ok",
            message: `Connected; discovered ${models.length} models`,
            models,
            checkedAt,
          };
        } else {
          await res.body?.cancel().catch(() => {});
          result = {
            ok: false,
            status: res.status === 401 || res.status === 403 ? "invalid" : "unverified",
            message: `HTTP ${res.status}`,
            models: [],
            checkedAt,
          };
        }
      } else if (proto === "gemini") {
        const base = (
          resolveProviderBaseUrl(cred.provider, cred.baseUrl) || "https://generativelanguage.googleapis.com"
        ).replace(/\/+$/, "");
        const url = /\/v1(?:beta)?$/i.test(base)
          ? `${base}/models?key=${encodeURIComponent(apiKey)}`
          : `${base}/v1beta/models?key=${encodeURIComponent(apiKey)}`;
        const res = await fetch(url, { headers, signal: sig });
        if (res.ok) {
          const data = (await res.json()) as { models?: Array<{ name?: string }> };
          const models = (data.models ?? [])
            .map((m) => (m.name ?? "").replace(/^models\//, ""))
            .filter(Boolean)
            .slice(0, 30);
          result = {
            ok: true,
            status: "ok",
            message: `Connected; discovered ${models.length} models`,
            models,
            checkedAt,
          };
        } else {
          await res.body?.cancel().catch(() => {});
          result = {
            ok: false,
            status: res.status === 400 || res.status === 401 || res.status === 403 ? "invalid" : "unverified",
            message: `HTTP ${res.status}`,
            models: [],
            checkedAt,
          };
        }
      } else if (cred.provider === "github") {
        let base = (cred.baseUrl || "https://api.github.com").trim();
        while (base.endsWith("/")) base = base.slice(0, -1);
        let isPublicGitHubApi = false;
        try {
          isPublicGitHubApi = new URL(base).hostname.toLowerCase() === "api.github.com";
        } catch {
          isPublicGitHubApi = false;
        }
        const url = isPublicGitHubApi || base.endsWith("/api/v3") ? `${base}/user` : `${base}/api/v3/user`;
        const res = await fetch(url, {
          headers: {
            Authorization: `Bearer ${apiKey}`,
            Accept: "application/vnd.github+json",
            "User-Agent": "ramulus-host",
            ...headers,
          },
          signal: sig,
        });
        if (res.ok) {
          const data = (await res.json().catch(() => ({}))) as { login?: string };
          result = {
            ok: true,
            status: "ok",
            message: data.login ? `Connected as GitHub user ${data.login}` : "Connected to GitHub API",
            models: [],
            checkedAt,
          };
        } else {
          await res.body?.cancel().catch(() => {});
          result = {
            ok: false,
            status: res.status === 401 || res.status === 403 ? "invalid" : "unverified",
            message: `HTTP ${res.status}`,
            models: [],
            checkedAt,
          };
        }
      } else if (!cred.baseUrl && proto === "native") {
        // Never send third-party CLI tokens (Qoder / Devin) to OpenAI's endpoint.
        result = {
          ok: Boolean(apiKey),
          status: apiKey ? "unverified" : "invalid",
          message: apiKey
            ? "Stored encrypted in Host Vault (provider has no public /models probe endpoint)"
            : "Missing API key",
          models: [],
          checkedAt,
        };
      } else {
        // OpenAI & all OpenAI-compatible providers (DeepSeek / OpenRouter / Kimi / Zhipu / Qwen / MiniMax / SiliconFlow / Volcengine / xAI / Mistral / Groq / Together / Fireworks / Magpie / Ollama / LM Studio / custom gateway)
        const base = (resolveProviderBaseUrl(cred.provider, cred.baseUrl) || "https://api.openai.com/v1").replace(
          /\/+$/,
          "",
        );
        const url = /\/v\d+(?:alpha|beta)?$/i.test(base) ? `${base}/models` : `${base}/v1/models`;
        const magpie = cred.provider === "magpie";
        const res = await fetch(url, {
          ...(magpie ? { redirect: "error" } : {}),
          headers: { ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}), ...headers },
          signal: sig,
        });
        if (res.ok) {
          const models = magpie
            ? (await readMagpieModelIds(res, apiKey)).slice(0, 40)
            : (((await res.json()) as { data?: Array<{ id?: string }> }).data
                ?.map((m) => m.id ?? "")
                .filter(Boolean)
                .slice(0, 40) ?? []);
          if (magpie && !models.length) throw new Error("No usable Magpie models");
          result = {
            ok: true,
            status: "ok",
            message: `Connected; discovered ${models.length} models`,
            models,
            checkedAt,
          };
        } else {
          await res.body?.cancel().catch(() => {});
          result = {
            ok: false,
            status: res.status === 401 || res.status === 403 ? "invalid" : "unverified",
            message: `HTTP ${res.status}`,
            models: [],
            checkedAt,
          };
        }
      }
    } catch {
      result = {
        ok: false,
        status: "unverified",
        message:
          cred.provider === "magpie"
            ? "Unable to verify the Magpie gateway"
            : "Credential verification could not reach the provider",
        models: [],
        checkedAt,
      };
    }

    this.#repo.write(() => {
      const current = this.#repo.vaultCredential(id);
      const owned = this.#probes.get(id) === probe;
      if (!owned || signal?.aborted || !this.available || !current || current.configRevision !== cred.configRevision)
        throw new SecretVaultError(409, "verification_stale", "Credential verification has been superseded.");
      this.#repo.saveVaultCredential({
        ...current,
        verifyStatus: result.status,
        lastVerifiedAt: checkedAt,
        lastVerifyError: result.ok ? null : result.message,
        updatedAt: Math.max(current.updatedAt, checkedAt),
      });
    });
    return result;
  }
}
