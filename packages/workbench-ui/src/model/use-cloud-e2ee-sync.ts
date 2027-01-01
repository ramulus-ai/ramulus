// Live Layer 2 Zero-Knowledge E2EE Cloud Sync hook & orchestrator for the Workbench.
// Syncs Preferences & Themes, Host Aliases, Portable Library assets, and Companion Personas
// through PBKDF2-SHA256 + AES-256-GCM when signed in and unlocked; zero traffic otherwise.
import {
  CloudApiError,
  type CloudClient,
  cloudLoginKey,
  cloudSyncStorageKey,
  createCloudClient,
  extractPortableCompanionPersona,
  extractPortableLibraryRecord,
  extractPortableWorkspaceBlueprint,
  HostRequestError,
  type HostStore,
  importCachedSyncKey,
  type LocalSyncRecordInput,
  type LocalSyncState,
  loadLocalSyncState,
  loadStoredCloudSession,
  loadStoredSyncKey,
  normalizeCloudSyncId,
  observeAssetCreation,
  parseCloudSyncEntityId,
  type RunE2eeSyncResult,
  runE2eeSyncCycle,
  saveLocalSyncState,
} from "@ramulus/client";
import { CLOUD_SYNC_ID_RE, type CloudSyncNamespace, type CloudSyncVaultMeta } from "@ramulus/core";
import { useLayoutEffect, useRef } from "react";
import {
  defaultBrowserSettings,
  defaultPrefs,
  exportPreferencesBundle,
  parsePreferencesBundle,
  type UiStore,
} from "../state/ui-store.ts";
import { isSaveDataEnabled } from "../workbench/rich/image-policy.ts";
import { captureCloudSyncStorage, cloudDistribution, cloudSyncScope, isCurrentCloudLogin } from "./cloud-scope.ts";
import { ensureFreshCloudSession, getRecentCloudDirectoryHosts, setCloudSyncSnapshot } from "./use-cloud-account.ts";

/** Namespaces backed by real producers and restore/apply flows in the Workbench UI (omits unimplemented dead toggles). */
export const VISIBLE_CLOUD_SYNC_NAMESPACES: readonly CloudSyncNamespace[] = [
  "preferences",
  "host_aliases",
  "library",
  "companion_personas",
  "workspace_blueprints",
];

const PREFS_PUSH_DEBOUNCE_MS = 3_500;
const PERIODIC_SYNC_MS = 15 * 60_000;
const VISIBILITY_SYNC_MIN_GAP_MS = 60_000;

export function isNightlyDistribution(platform: unknown): boolean {
  return cloudDistribution(platform) === "nightly";
}

export interface PortableSyncSnapshot {
  library: Record<string, Record<string, unknown>>;
  companion_personas: Record<string, Record<string, unknown>>;
  prompt_templates: Record<string, Record<string, unknown>>;
  workspace_blueprints: Record<string, Record<string, unknown>>;
  host_aliases?: Record<string, string>;
  libraryHostId?: string | null;
  libraryHostIds?: string[];
}

function emptyPortableSnapshot(): PortableSyncSnapshot {
  return {
    library: {},
    companion_personas: {},
    prompt_templates: {},
    workspace_blueprints: {},
    host_aliases: {},
    libraryHostId: null,
    libraryHostIds: [],
  };
}

function normalizePortableRecordMap(raw: unknown): Record<string, Record<string, unknown>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, Record<string, unknown>> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const normKey = CLOUD_SYNC_ID_RE.test(k) ? k : normalizeCloudSyncId(k);
    if (!normKey) continue;
    out[normKey] = v as Record<string, unknown>;
  }
  return out;
}

function portableKey(platform: unknown): string | null {
  const session = loadStoredCloudSession();
  if (!session || session.expiresAt <= Date.now()) return null;
  const scope = cloudSyncScope(platform, session);
  return loadStoredSyncKey(session.user.id, scope) ? cloudSyncStorageKey("portable", session.user.id, scope) : null;
}

export function readPortableSyncSnapshot(platform?: unknown): PortableSyncSnapshot {
  const session = loadStoredCloudSession();
  if (!session || session.expiresAt <= Date.now()) return emptyPortableSnapshot();
  const scope = cloudSyncScope(platform, session);
  const key = loadStoredSyncKey(session.user.id, scope);
  const state = loadLocalSyncState(session.user.id, scope);
  if (!key || !state.syncEnabled) return emptyPortableSnapshot();
  const cache = loadPortableCache(cloudSyncStorageKey("portable", session.user.id, scope), key);
  const allowed = state.enabledNamespaces;
  if (!allowed.library) {
    cache.library = {};
    cache.libraryHostIds = [];
    cache.libraryHostId = null;
  }
  if (!allowed.host_aliases) cache.host_aliases = {};
  if (!allowed.workspace_blueprints) cache.workspace_blueprints = {};
  if (!allowed.prompt_templates) cache.prompt_templates = {};
  if (!allowed.companion_personas) cache.companion_personas = {};
  return isCurrentCloudLogin(session) ? cache : emptyPortableSnapshot();
}

export function clearPortableSyncSnapshot(platform?: unknown): void {
  try {
    const session = loadStoredCloudSession();
    if (session)
      globalThis.localStorage?.removeItem(
        cloudSyncStorageKey("portable", session.user.id, cloudSyncScope(platform, session)),
      );
  } catch {
    // Ignore storage limits
  }
}

type PortableVault = Pick<CloudSyncVaultMeta, "vaultVersion" | "keyCheck">;

type HostAsset = "library" | "workspace_blueprints" | "companion_personas";

// Keep provenance separate from the decrypted cache. Signing out or rotating the
// sync vault cannot make an existing Host record available to a different login.
async function assetOwner(scope: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(scope));
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

function assetKey(namespace: HostAsset, id: string) {
  return `ramulus.cloud.asset.v1:${namespace}:${id}`;
}

export function observeHostAssets(hostStore: HostStore, platform?: unknown) {
  return observeAssetCreation(hostStore.client, (source) => {
    const session = loadStoredCloudSession();
    const hostId = source ?? hostStore.getState().host?.id;
    if (!session || session.expiresAt <= Date.now() || !hostId) return null;
    const scope = cloudSyncStorageKey("portable", session.user.id, cloudSyncScope(platform, session));
    return async (type, id, previousRevision) => {
      const namespace =
        type === "library.add"
          ? "library"
          : type === "workspace.create"
            ? "workspace_blueprints"
            : "companion_personas";
      const syncId = normalizeCloudSyncId(id, { hostId });
      if (!syncId) return;
      const key = assetKey(namespace, syncId);
      const owner = await assetOwner(scope);
      if (
        session.expiresAt <= Date.now() ||
        !isCurrentCloudLogin(session) ||
        (!source && hostStore.getState().host?.id !== hostId)
      )
        return;
      // An accepted receipt can be replayed. It must never reassign an existing asset.
      const current = localStorage.getItem(key);
      if (previousRevision !== undefined) {
        if (current === `${owner}:${previousRevision}`) localStorage.setItem(key, `${owner}:${previousRevision + 1}`);
      } else if (current === null) {
        localStorage.setItem(key, namespace === "library" ? `${owner}:1` : owner);
      }
    };
  });
}

function loadPortableCache(storageKey: string, key: PortableVault): PortableSyncSnapshot {
  try {
    const raw = globalThis.localStorage?.getItem(storageKey);
    if (!raw) return emptyPortableSnapshot();
    const parsed = JSON.parse(raw) as Partial<PortableSyncSnapshot & PortableVault>;
    if (
      (parsed.vaultVersion !== undefined && parsed.vaultVersion !== key.vaultVersion) ||
      (parsed.keyCheck !== undefined && parsed.keyCheck !== key.keyCheck)
    )
      return emptyPortableSnapshot();
    const legacyHostId =
      typeof parsed.libraryHostId === "string" && parsed.libraryHostId.trim() ? parsed.libraryHostId.trim() : null;
    const hostIds = new Set<string>();
    if (legacyHostId) hostIds.add(legacyHostId);
    if (Array.isArray(parsed.libraryHostIds)) {
      for (const h of parsed.libraryHostIds) {
        if (typeof h === "string" && h.trim()) hostIds.add(h.trim());
      }
    }
    return {
      library: normalizePortableRecordMap(parsed.library),
      companion_personas: normalizePortableRecordMap(parsed.companion_personas),
      prompt_templates: normalizePortableRecordMap(parsed.prompt_templates),
      workspace_blueprints: normalizePortableRecordMap(parsed.workspace_blueprints),
      host_aliases: parsed.host_aliases && typeof parsed.host_aliases === "object" ? { ...parsed.host_aliases } : {},
      libraryHostId: legacyHostId,
      libraryHostIds: [...hostIds],
    };
  } catch {
    return emptyPortableSnapshot();
  }
}

function savePortableCache(cache: PortableSyncSnapshot, storageKey: string, key: PortableVault): boolean {
  try {
    const raw = JSON.stringify({ ...cache, vaultVersion: key.vaultVersion, keyCheck: key.keyCheck });
    globalThis.localStorage.setItem(storageKey, raw);
    return true;
  } catch {
    return false;
  }
}

// Device bindings can contain aliases written by an earlier Cloud client. They
// have no owner. Only explicit edits in this partition can change its aliases.
type AliasEdits = Record<string, string | null>;

function readAliasEdits(raw: string | null): AliasEdits {
  if (!raw) return {};
  const edits: unknown = JSON.parse(raw);
  if (!edits || typeof edits !== "object" || Array.isArray(edits)) return {};
  return Object.fromEntries(Object.entries(edits).filter(([, v]) => v === null || typeof v === "string"));
}

function editedAliases(aliases: Record<string, string> | undefined, edits: AliasEdits) {
  const merged = new Map(Object.entries(aliases ?? {}));
  for (const [id, value] of Object.entries(edits)) {
    if (value) merged.set(id, value);
    else merged.delete(id);
  }
  return Object.fromEntries(merged);
}

export function restoreCloudAliases(hostStore: HostStore, platform: unknown) {
  const directory = hostStore.directory;
  if (!directory?.setCloudAliases) return;
  const login = loadStoredCloudSession();
  if (!login) {
    try {
      // An unreadable or unrecognized login is not evidence of sign-out.
      return directory.setCloudAliases(localStorage.getItem("ramulus.cloud.session.v1") === null ? null : {});
    } catch {
      return directory.setCloudAliases({});
    }
  }
  const key = cloudSyncStorageKey("aliases", login.user.id, cloudSyncScope(platform, login));
  if (login.expiresAt <= Date.now()) return directory.setCloudAliases({});
  try {
    const aliases = editedAliases(
      readPortableSyncSnapshot(platform).host_aliases,
      readAliasEdits(localStorage.getItem(key)),
    );
    if (!isCurrentCloudLogin(login)) return directory.setCloudAliases({});
    directory.setCloudAliases(aliases, (id, value) => {
      if (!isCurrentCloudLogin(login) || (loadStoredCloudSession()?.expiresAt ?? 0) <= Date.now())
        throw new HostRequestError(409, "cloud_session_changed", "Check the current Cloud login");
      const edits = readAliasEdits(localStorage.getItem(key));
      localStorage.setItem(key, JSON.stringify({ ...edits, [id]: value }));
      restoreCloudAliases(hostStore, platform);
    });
  } catch {
    // Unreadable ownership data must never expose the shared device value.
    directory.setCloudAliases({});
  }
}

export interface RunWorkbenchCloudSyncOptions {
  cloudClient?: CloudClient | undefined;
  vaultMetaOverride?: CloudSyncVaultMeta | undefined;
  /** All entry points must pass their platform so Nightly cannot inherit official consent. */
  platform: unknown;
  /** Exact conflicts shown to and approved by the user before making a local/remote choice. */
  conflictResolutions?:
    | readonly {
        namespace: CloudSyncNamespace;
        syncId: string;
        remoteVersion: number;
        localDigest: string;
        resolution: "local" | "remote" | "defer";
      }[]
    | undefined;
  /** Exact conflicts shown to and approved by the user before retrying the legacy merge. */
  confirmedConflicts?: readonly { namespace: CloudSyncNamespace; syncId: string; remoteVersion: number }[] | undefined;
  /** Force a preflight `GET /v1/sync/vault` call; omitted on periodic ticks since `GET /v1/sync/pull` carries vault metadata. */
  verifyVault?: boolean;
  reconcileRoutes?: boolean;
  signal?: AbortSignal;
}

/**
 * Runs a single end-to-end encrypted bidirectional sync cycle for the currently signed-in & unlocked Ramulus Account.
 * Returns `null` cleanly if signed out or locked on this device.
 */
export async function runWorkbenchCloudE2eeSync(
  hostStore: HostStore,
  uiStore: UiStore,
  options: RunWorkbenchCloudSyncOptions,
): Promise<RunE2eeSyncResult | null> {
  const login = loadStoredCloudSession();
  if (!login) return null;
  const account = login.user.id;
  const scope = cloudSyncScope(options.platform, login);
  const storageCurrent = captureCloudSyncStorage(account, scope);
  try {
    return await runCloudCycle(hostStore, uiStore, options, storageCurrent);
  } catch (error) {
    // A pre-Nightly API has no isolated vault. Stop the background loop, keeping local edits and keys.
    if (
      isNightlyDistribution(options.platform) &&
      error instanceof CloudApiError &&
      [404, 405, 501].includes(error.status) &&
      storageCurrent() &&
      !options.signal?.aborted &&
      isCurrentCloudLogin(login, options.cloudClient?.controlPlaneUrl)
    ) {
      const state = loadLocalSyncState(account, scope);
      saveLocalSyncState(account, { ...state, syncEnabled: false, pushEnabled: false, lastError: error.code }, scope);
      setCloudSyncSnapshot({ syncError: error.message });
      if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent("ramulus:cloud-sync-updated"));
    }
    throw error;
  }
}

// A shared Workbench can outlive the login whose settings it displays.
const preferenceOwners = new WeakMap<UiStore, string>();

async function runCloudCycle(
  hostStore: HostStore,
  uiStore: UiStore,
  options: RunWorkbenchCloudSyncOptions,
  storageCurrent: () => boolean,
): Promise<RunE2eeSyncResult | null> {
  let session = loadStoredCloudSession();
  if (!session) return null;
  const accountId = session.user.id;
  const nightly = isNightlyDistribution(options.platform);
  const syncStateOptions = cloudSyncScope(options.platform, session);
  const keyRec = loadStoredSyncKey(accountId, syncStateOptions);
  if (!keyRec) return null;
  const localState: LocalSyncState = loadLocalSyncState(accountId, syncStateOptions);
  if (!localState.syncEnabled || !Object.values(localState.enabledNamespaces).some(Boolean)) {
    return null;
  }

  const login = session;
  const aliasKey = cloudSyncStorageKey("aliases", accountId, syncStateOptions);
  const preferenceScope = cloudSyncStorageKey("state", accountId, syncStateOptions);
  if (!preferenceOwners.has(uiStore)) preferenceOwners.set(uiStore, preferenceScope);
  const ownsPreferences = () => preferenceOwners.get(uiStore) === preferenceScope;
  const initialEdits = localState.enabledNamespaces.host_aliases ? localStorage.getItem(aliasKey) : null;
  let edits = readAliasEdits(initialEdits);
  const cloud =
    options.cloudClient ??
    createCloudClient({
      ...(session.controlPlaneUrl && { controlPlaneUrl: session.controlPlaneUrl }),
      ...(nightly && { distribution: "nightly" as const }),
    });
  const currentLogin = () => isCurrentCloudLogin(login, cloud.controlPlaneUrl);
  const assertActive = () => {
    options.signal?.throwIfAborted();
    if (
      !currentLogin() ||
      !session ||
      session.expiresAt <= Date.now() ||
      !storageCurrent() ||
      (localState.enabledNamespaces.host_aliases && localStorage.getItem(aliasKey) !== initialEdits)
    )
      throw new DOMException("Sync preferences changed", "AbortError");
  };
  if (session.expiresAt <= Date.now() + 60_000) {
    session = await ensureFreshCloudSession(cloud, options.signal);
    if (!session) return null;
  }
  assertActive();

  let vaultMeta = options.vaultMetaOverride;
  if (!vaultMeta) {
    if (options.verifyVault) {
      const status = await cloud.getSyncVault(session.accessToken, options.signal);
      assertActive();
      if (!status.configured || !status.vault) return null;
      if (status.vault.keyCheck !== keyRec.keyCheck || status.vault.vaultVersion !== keyRec.vaultVersion) {
        throw new Error("Cloud E2EE sync key was rotated on another device; please unlock again");
      }
      vaultMeta = status.vault;
    } else {
      // Single-request periodic sync: rely on locally cached vault metadata; `GET /v1/sync/pull`
      // returns authoritative `vault` metadata and aborts cleanly if rotated or cleared remotely.
      vaultMeta = {
        kdfSalt: keyRec.kdfSalt,
        kdfIterations: keyRec.kdfIterations,
        keyCheck: keyRec.keyCheck,
        vaultVersion: keyRec.vaultVersion,
        createdAt: keyRec.unlockedAt,
        updatedAt: keyRec.unlockedAt,
      };
    }
  }

  if (vaultMeta.keyCheck !== keyRec.keyCheck || vaultMeta.vaultVersion !== keyRec.vaultVersion) return null;

  // Opportunistically auto-heal stale Host routes from Layer 1 Account Host Directory,
  // reusing a freshly fetched directory snapshot (< 30s) when available to avoid duplicate RTTs.
  if (options.reconcileRoutes !== false && hostStore.directory?.reconcileCloudHostRoutes) {
    const recentHosts = getRecentCloudDirectoryHosts(30_000);
    if (recentHosts) {
      void Promise.resolve(hostStore.directory.reconcileCloudHostRoutes(recentHosts, currentLogin)).catch(() => {});
    } else {
      void cloud
        .listHosts(session.accessToken, options.signal)
        .then((hosts) => {
          assertActive();
          return hostStore.directory?.reconcileCloudHostRoutes?.(hosts, currentLogin);
        })
        .catch(() => {});
    }
  }

  const key = await importCachedSyncKey(keyRec.rawKeyB64);
  assertActive();
  const storageKey = cloudSyncStorageKey("portable", accountId, syncStateOptions);
  const owner = await assetOwner(storageKey);
  assertActive();
  const owns = (namespace: HostAsset, id: string) => {
    const stored = localStorage.getItem(assetKey(namespace, id));
    return namespace === "library" ? stored?.startsWith(`${owner}:`) : stored === owner;
  };
  const portable = loadPortableCache(storageKey, keyRec);
  let portableDirty = false;
  let aliasesWritten = false;

  const result = await runE2eeSyncCycle({
    cloud,
    accessToken: session.accessToken,
    accountId,
    key,
    vaultMeta,
    state: localState,
    assertActive,
    push: localState.pushEnabled,
    ...(nightly ? { namespaceScopedPull: true, requireConflictConfirmation: true } : {}),
    ...(options.conflictResolutions ? { conflictResolutions: options.conflictResolutions } : {}),
    ...(options.confirmedConflicts ? { confirmedConflicts: options.confirmedConflicts } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    collectLocalRecords: async (enabled: readonly CloudSyncNamespace[]) => {
      assertActive();
      const out: LocalSyncRecordInput[] = [];
      const enabledSet = new Set(enabled);

      if (enabledSet.has("preferences") && ownsPreferences()) {
        const uiState = uiStore.getState();
        const bundle = exportPreferencesBundle(uiState.prefs, uiState.browserData.settings);
        const prefsTs = uiState.prefs.prefsUpdatedAt || 0;
        out.push({
          namespace: "preferences",
          syncId: "global",
          payload: { ...bundle, updatedAt: prefsTs } as unknown as Record<string, unknown>,
          deletedAt: null,
          updatedAt: prefsTs,
        });
      }

      if (enabledSet.has("host_aliases")) {
        const aliases = editedAliases(portable.host_aliases, edits);
        if (Object.keys(aliases).length > 0 || Object.keys(edits).length > 0) {
          const now = Date.now();
          portable.host_aliases = aliases;
          aliasesWritten = true;
          portableDirty = true;
          out.push({
            namespace: "host_aliases",
            syncId: "aliases",
            payload: { aliases, updatedAt: now },
            deletedAt: null,
            updatedAt: now,
          });
        }
      }

      if (enabledSet.has("library")) {
        const before = hostStore.getState();
        if (before.connection === "live" && before.deferredSlicesHydrated === false && !isSaveDataEnabled())
          await hostStore.ensureDeferredSnapshot?.(options.signal).catch(() => {});
        assertActive();
        const hostState = hostStore.getState();
        if (hostState.connection === "live" && hostState.deferredSlicesHydrated === true) {
          const currentHostId = hostState.host?.id ?? null;
          const liveHostIds = new Set<string>();
          if (Array.isArray(hostState.hostSources) && hostState.hostSources.length > 0) {
            for (const src of hostState.hostSources) {
              if (src.enabled && src.connection === "live" && src.host?.id) {
                liveHostIds.add(src.host.id);
              }
            }
          } else if (currentHostId) {
            liveHostIds.add(currentHostId);
          }

          const previouslySyncedHosts = new Set<string>(portable.libraryHostIds ?? []);
          if (portable.libraryHostId) previouslySyncedHosts.add(portable.libraryHostId);
          const nextSyncedHosts = new Set<string>(previouslySyncedHosts);

          const list = Array.isArray(hostState.library) ? hostState.library : [];
          const activeIds = new Set<string>();
          const ids = hostState.libraryIndex ?? list.map(({ id, revision }) => ({ id, revision }));
          for (const [index, { id, revision }] of ids.entries()) {
            const { hostId, rawId } = parseCloudSyncEntityId(id, currentHostId);
            const syncId = normalizeCloudSyncId(rawId, { hostId });
            if (!syncId || !hostId || !liveHostIds.has(hostId)) continue;
            // An edit with no matching local receipt is neither ours to upload nor a deletion.
            if (localStorage.getItem(assetKey("library", syncId)) !== `${owner}:${revision}`) {
              activeIds.add(syncId);
              continue;
            }
            const raw = list[index];
            if (!raw || raw.id !== id || raw.revision !== revision) {
              activeIds.add(syncId);
              continue;
            }
            const sanitized = extractPortableLibraryRecord(raw as unknown as Record<string, unknown>);
            if (!sanitized || typeof sanitized.id !== "string") continue;
            activeIds.add(syncId);
            if (hostId) nextSyncedHosts.add(hostId);
            portable.library[syncId] = sanitized;
            portableDirty = true;
            out.push({
              namespace: "library",
              syncId,
              payload: sanitized,
              deletedAt: null,
              updatedAt: typeof sanitized.updatedAt === "number" ? sanitized.updatedAt : Date.now(),
            });
          }

          // Only emit tombstones for library items owned by a live Host we have previously synced from;
          // never delete records belonging to an offline peer Host or when connecting to a brand-new empty Host.
          for (const keyName of Object.keys(localState.versions)) {
            if (!keyName.startsWith("library:")) continue;
            const syncId = keyName.slice("library:".length);
            if (!CLOUD_SYNC_ID_RE.test(syncId) || activeIds.has(syncId) || localState.tombstones[keyName]) {
              continue;
            }
            let ownerHostId: string | null = null;
            for (const knownHost of previouslySyncedHosts) {
              if (syncId.startsWith(`${knownHost}:`)) {
                ownerHostId = knownHost;
                break;
              }
            }
            if (!ownerHostId && !syncId.includes(":") && currentHostId && previouslySyncedHosts.has(currentHostId)) {
              ownerHostId = currentHostId;
            }
            if (ownerHostId && liveHostIds.has(ownerHostId) && owns("library", syncId)) {
              const now = Date.now();
              delete portable.library[syncId];
              portableDirty = true;
              out.push({
                namespace: "library",
                syncId,
                payload: null,
                deletedAt: now,
                updatedAt: now,
              });
            }
          }

          if (nextSyncedHosts.size !== previouslySyncedHosts.size) {
            portable.libraryHostIds = [...nextSyncedHosts];
            if (currentHostId && nextSyncedHosts.has(currentHostId)) {
              portable.libraryHostId = currentHostId;
            }
            portableDirty = true;
          }
        }
      }

      if (enabledSet.has("companion_personas")) {
        const hostState = hostStore.getState();
        const currentHostId = hostState.host?.id ?? null;
        const companions = hostState.allCompanions ?? hostState.companions ?? [];
        for (const companion of companions) {
          const { hostId, rawId } = parseCloudSyncEntityId(companion.companionId, currentHostId);
          const syncId = normalizeCloudSyncId(rawId, { hostId });
          if (!syncId || !hostId || !owns("companion_personas", syncId)) continue;
          const sanitized = extractPortableCompanionPersona({
            id: rawId,
            name: companion.name,
            look: companion.appearance,
            persona: { slug: companion.slug, isPrimary: companion.isPrimary },
            updatedAt: companion.updatedAt,
          });
          if (!sanitized) continue;
          portable.companion_personas[syncId] = sanitized;
          portableDirty = true;
          out.push({
            namespace: "companion_personas",
            syncId,
            payload: sanitized,
            deletedAt: null,
            updatedAt: companion.updatedAt || Date.now(),
          });
        }
      }

      if (enabledSet.has("prompt_templates")) {
        for (const [tplId, tpl] of Object.entries(portable.prompt_templates)) {
          const syncId = normalizeCloudSyncId(tplId);
          if (!syncId) continue;
          out.push({
            namespace: "prompt_templates",
            syncId,
            payload: tpl,
            deletedAt: null,
            updatedAt: typeof tpl.updatedAt === "number" ? tpl.updatedAt : Date.now(),
          });
        }
      }

      if (enabledSet.has("workspace_blueprints")) {
        const hostState = hostStore.getState();
        const currentHostId = hostState.host?.id ?? null;
        if (hostState.connection === "live" && hostState.workspaces.length > 0) {
          const prioritizedWorkspaces = hostState.workspaces
            .flatMap((ws) => {
              const { hostId, rawId } = parseCloudSyncEntityId(ws.id, currentHostId);
              const syncId = normalizeCloudSyncId(rawId, { hostId });
              return syncId && hostId && owns("workspace_blueprints", syncId) ? [{ ws, rawId, syncId }] : [];
            })
            .sort((a, b) => Number(Boolean(a.ws.archived)) - Number(Boolean(b.ws.archived)))
            .slice(0, 25);
          for (const { ws, rawId, syncId } of prioritizedWorkspaces) {
            // A workspace receipt does not establish ownership of schedules
            // added later by other users of this Host. Retain only templates
            // from the current partition's previously synced blueprint.
            const templates = portable.workspace_blueprints[syncId]?.schedules;
            if (Array.isArray(templates) && templates.length > 0) continue;
            const gh = ws.git?.github;
            const bp = extractPortableWorkspaceBlueprint({
              id: rawId,
              name: ws.name,
              remoteUrl: gh ? `https://${gh.host}/${gh.owner}/${gh.repo}.git` : null,
              defaultBranch: ws.branch ?? null,
              updatedAt: 0,
            });
            if (!bp) continue;
            portable.workspace_blueprints[syncId] = bp;
            portableDirty = true;
            out.push({
              namespace: "workspace_blueprints",
              syncId,
              payload: bp,
              deletedAt: null,
              updatedAt: typeof bp.updatedAt === "number" ? bp.updatedAt : 0,
            });
          }
        }
      }

      return out;
    },
    applyRemoteRecord: async (namespace, syncId, payload, meta) => {
      assertActive();
      if (namespace === "preferences" && syncId === "global") {
        const current = uiStore.getState();
        const switching = !ownsPreferences();
        const parsed = parsePreferencesBundle(JSON.stringify(payload), switching ? defaultPrefs() : current.prefs);
        if (parsed) {
          const remoteTs = typeof payload.updatedAt === "number" ? payload.updatedAt : meta.updatedAt;
          // The SDK has already checked the observed local digest and the latest cloud version.
          const explicitlyAccepted = options.conflictResolutions?.some(
            (choice) =>
              choice.resolution === "remote" &&
              choice.namespace === namespace &&
              choice.syncId === syncId &&
              choice.remoteVersion === meta.version,
          );
          if (switching || explicitlyAccepted || remoteTs >= (current.prefs.prefsUpdatedAt ?? 0)) {
            uiStore.getState().set((s) => ({
              prefs: { ...parsed.prefs, prefsUpdatedAt: remoteTs },
              browserData: {
                ...s.browserData,
                settings: parsed.browserSettings ?? (switching ? defaultBrowserSettings() : s.browserData.settings),
              },
            }));
            preferenceOwners.set(uiStore, preferenceScope);
          }
        }
        return;
      }

      if (namespace === "host_aliases" && syncId === "aliases") {
        const aliases = payload.aliases;
        if (aliases && typeof aliases === "object" && !Array.isArray(aliases)) {
          const cleanMap: Record<string, string> = {};
          for (const [k, v] of Object.entries(aliases as Record<string, unknown>)) {
            if (typeof v === "string" && v.trim()) cleanMap[k] = v.trim();
          }
          if (
            options.conflictResolutions?.some(
              (choice) =>
                choice.namespace === namespace &&
                choice.syncId === syncId &&
                choice.resolution === "remote" &&
                choice.remoteVersion === meta.version,
            )
          )
            edits = {};
          portable.host_aliases = editedAliases(cleanMap, edits);
          aliasesWritten = true;
          portableDirty = true;
        }
        return;
      }

      if (namespace === "library") {
        portable.library[syncId] = payload;
        portableDirty = true;
        return;
      }

      if (namespace === "companion_personas") {
        portable.companion_personas[syncId] = payload;
        portableDirty = true;
        return;
      }

      if (namespace === "prompt_templates") {
        portable.prompt_templates[syncId] = payload;
        portableDirty = true;
        return;
      }

      if (namespace === "workspace_blueprints") {
        portable.workspace_blueprints[syncId] = payload;
        portableDirty = true;
      }
    },
    applyRemoteTombstone: (namespace, syncId) => {
      assertActive();
      if (namespace === "host_aliases" && syncId === "aliases") {
        if (
          options.conflictResolutions?.some(
            (choice) => choice.namespace === namespace && choice.syncId === syncId && choice.resolution === "remote",
          )
        )
          edits = {};
        portable.host_aliases = editedAliases({}, edits);
        aliasesWritten = true;
        portableDirty = true;
      } else if (namespace === "library") {
        delete portable.library[syncId];
        portableDirty = true;
      } else if (namespace === "companion_personas") {
        delete portable.companion_personas[syncId];
        portableDirty = true;
      } else if (namespace === "prompt_templates") {
        delete portable.prompt_templates[syncId];
        portableDirty = true;
      } else if (namespace === "workspace_blueprints") {
        delete portable.workspace_blueprints[syncId];
        portableDirty = true;
      }
    },
  });

  assertActive();
  if (result.vaultConfigured === false) {
    setCloudSyncSnapshot({ vaultConfigured: false, syncError: null });
    return null;
  }
  if (result.state.vaultVersion !== keyRec.vaultVersion) return null;
  if (portableDirty && !savePortableCache(portable, storageKey, keyRec)) {
    // Keep the previous cursor and edits for recovery if persistence failed.
    throw new HostRequestError(409, "cloud_storage_unavailable", "Could not save this Cloud partition");
  }
  assertActive();
  // Transfer drafts only after the scoped projection is durable. A locked or
  // paused partition must retain edits that have yet to enter a sync cycle.
  if (
    initialEdits &&
    aliasesWritten &&
    (localState.pushEnabled || !Object.keys(edits).length) &&
    !result.state.pendingConflicts?.some((item) => item.namespace === "host_aliases")
  ) {
    localStorage.removeItem(aliasKey);
  }
  saveLocalSyncState(accountId, result.state, syncStateOptions);
  restoreCloudAliases(hostStore, options.platform);
  setCloudSyncSnapshot({
    vaultConfigured: true,
    syncError: result.decryptFailures ? "Cloud sync could not decrypt a record. Please unlock again." : null,
  });
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("ramulus:cloud-sync-updated", { detail: result }));
  }
  return result;
}

/**
 * Background E2EE Cloud Sync hook mounted once in `<Workbench>`.
 * Strictly silent & zero-traffic when signed out or when E2EE Sync has not been unlocked on this device.
 */
export function useCloudE2eeSync(hostStore: HostStore, uiStore: UiStore, platform?: unknown): void {
  const runningRef = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    // Retire device metadata and decrypted copies even for signed-out clients.
    try {
      globalThis.sessionStorage?.removeItem("ramulus.continuity.tabId.v1");
    } catch {
      // Storage may be restricted.
    }
    try {
      const storage = globalThis.localStorage;
      storage?.removeItem("ramulus.continuity.deviceId.v1");
      storage?.removeItem("ramulus.continuity.ledger.v1");
      const storageKey = portableKey(platform);
      const raw = storageKey && storage?.getItem(storageKey);
      if (storageKey && raw?.includes('"drafts"')) {
        const cache = JSON.parse(raw);
        if (Object.hasOwn(cache, "drafts")) {
          delete cache.drafts;
          storage.setItem(storageKey, JSON.stringify(cache));
        }
      }
    } catch {
      // Reads and exports also whitelist active namespaces.
    }
    let disposed = false;
    const stopObserving = hostStore.client && observeHostAssets(hostStore, platform);
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let lastPrefsTs = uiStore.getState().prefs.prefsUpdatedAt ?? 0;
    let lastSyncTriggerAt = 0;

    const triggerSync = (reconcileRoutes = false) => {
      if (disposed || runningRef.current) return;
      if (typeof navigator !== "undefined" && navigator.onLine === false) return;
      const session = loadStoredCloudSession();
      const scope = cloudSyncScope(platform, session);
      if (!session || !loadStoredSyncKey(session.user.id, scope)) return;
      const state = loadLocalSyncState(session.user.id, scope);
      if (!state.syncEnabled || !Object.values(state.enabledNamespaces).some(Boolean)) return;
      const controller = new AbortController();
      runningRef.current = controller;
      lastSyncTriggerAt = Date.now();
      void runWorkbenchCloudE2eeSync(hostStore, uiStore, {
        reconcileRoutes,
        signal: controller.signal,
        platform,
      })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          if (isCurrentCloudLogin(session) && /rotated|unlock|401|expired/i.test(msg)) {
            setCloudSyncSnapshot({ syncError: msg });
          }
        })
        .finally(() => {
          if (runningRef.current === controller) runningRef.current = null;
        });
    };

    // Initial startup sync (deferred slightly past first paint) + route self-heal.
    const bootTimer = setTimeout(() => triggerSync(true), 2_500);
    const periodicTimer = setInterval(() => {
      // Pause periodic background polling while tab/window is hidden to conserve Cloudflare Free Tier quota.
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      triggerSync(false);
    }, PERIODIC_SYNC_MS);

    const unsubUi = uiStore.subscribe((state) => {
      const nextTs = state.prefs.prefsUpdatedAt ?? 0;
      if (nextTs === lastPrefsTs) return;
      lastPrefsTs = nextTs;
      if (debounceTimer) clearTimeout(debounceTimer);
      const owner = cloudLoginKey(loadStoredCloudSession());
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        if (owner === cloudLoginKey(loadStoredCloudSession())) triggerSync(false);
      }, PREFS_PUSH_DEBOUNCE_MS);
    });

    const onVisibilityChange = () => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") {
        restoreAliases();
        if (Date.now() - lastSyncTriggerAt >= VISIBILITY_SYNC_MIN_GAP_MS) {
          triggerSync(false);
        }
      }
    };
    const onOnline = () => triggerSync(true);
    const restoreAliases = () => restoreCloudAliases(hostStore, platform);
    restoreAliases();
    const rememberOwner = () => {
      const current = loadStoredCloudSession();
      if (current && !preferenceOwners.has(uiStore)) {
        preferenceOwners.set(uiStore, cloudSyncStorageKey("state", current.user.id, cloudSyncScope(platform, current)));
      }
      return cloudLoginKey(current);
    };
    let lastLogin = rememberOwner();
    const onAuthUpdated = () => {
      const login = rememberOwner();
      if (login !== lastLogin) {
        runningRef.current?.abort();
        runningRef.current = null;
        lastLogin = login;
      }
      restoreAliases();
      triggerSync(true);
    };
    const onStorage = (event: StorageEvent) => {
      if (!event.key || event.key.startsWith("ramulus.cloud.session.v1")) {
        if (cloudLoginKey(loadStoredCloudSession()) !== lastLogin) onAuthUpdated();
        else restoreAliases();
      } else if (event.key.startsWith("ramulus.cloud.")) restoreAliases();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener("ramulus:cloud-settings", restoreAliases);
    window.addEventListener("ramulus:cloud-sync-updated", restoreAliases);
    window.addEventListener("online", onOnline);
    window.addEventListener("ramulus:cloud-auth-updated", onAuthUpdated);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibilityChange);
    }

    return () => {
      disposed = true;
      stopObserving?.();
      runningRef.current?.abort();
      runningRef.current = null;
      clearTimeout(bootTimer);
      clearInterval(periodicTimer);
      if (debounceTimer) clearTimeout(debounceTimer);
      unsubUi();
      window.removeEventListener("storage", onStorage);
      window.removeEventListener("ramulus:cloud-settings", restoreAliases);
      window.removeEventListener("ramulus:cloud-sync-updated", restoreAliases);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("ramulus:cloud-auth-updated", onAuthUpdated);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibilityChange);
      }
    };
  }, [hostStore, platform, uiStore]);
}
