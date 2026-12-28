// Zero-install Remote Relay / Multi-Host browser shell for @ramulus/web.
// Boots when served from a Relay server (`<meta name="ramulus-web-mode" content="remote">`),
// built with `VITE_RAMULUS_WEB_MODE=remote`, or opened with an invitation URL (`https://<relay>/invite#<payload>`).
// Keeps invitation payloads strictly in `#fragment` (stripped immediately from browser history)
// and talks to paired Hosts end-to-end encrypted over LAN, Tailscale, or `@ramulus/relay-transport`.
import {
  claimCloudHost,
  createHostClient,
  createHostDirectoryStore,
  createHostStore,
  defaultRouteFetch,
  type HostDirectory,
  HostRequestError,
  inspectHostByShortCode,
  inspectHostInvitation,
  prepareDeviceRedemption,
  prepareHostTokenRotation,
  type RouteFetch,
  redeemHostInvitation,
  rotateHostToken,
  scheduleBackgroundSuspend,
} from "@ramulus/client";
import {
  CachedHostTree,
  HostBindingsDocument,
  Id,
  isLoopbackHostname,
  normalizePersistedDeviceCapabilities,
  normalizePersistedHostBindingsDocument,
  type RemoteHostBinding,
} from "@ramulus/core";
import {
  mountWorkbench,
  preloadSavedConversation,
  readSavedPriorityHostKey,
  type WebAppInstallState,
  type WorkbenchPlatform,
  webPlatform,
} from "@ramulus/workbench-ui";

import { extractInviteFromLocation } from "./web-launch.ts";

const DEFAULT_WEB_REMOTE_BINDINGS_KEY = "ramulus.web.remoteBindings.v1";
const MAX_BINDINGS_UNITS = 384 * 1024;

export function detectBrowserNetworkType(): "wifi" | "cellular" | "none" | "unknown" {
  if (typeof navigator !== "undefined" && navigator.onLine === false) return "none";
  // effectiveType estimates throughput. A slow Wi-Fi link can report "3g".
  const conn = (navigator as { connection?: { type?: string } } | undefined)?.connection;
  const rawType = conn?.type?.toLowerCase();
  if (rawType === "cellular") return "cellular";
  if (rawType === "wifi" || rawType === "ethernet") return "wifi";
  if (rawType === "none") return "none";
  return "unknown";
}

// Web-only, optional fields on the existing row. Legacy clients strip them.
// The generation changes on loss/replacement of authority, never on startup.
const WebBindings = HostBindingsDocument.extend({
  hosts: HostBindingsDocument.shape.hosts.element
    .extend({
      offlineGeneration: Id.optional(),
      clearedThrough: CachedHostTree.shape.observedAt.optional(),
    })
    .array()
    .max(32),
});
type WebRow = HostBindingsDocument["hosts"][number] & {
  offlineGeneration?: string | undefined;
  clearedThrough?: number | undefined;
};
type WebDocument = Omit<HostBindingsDocument, "hosts"> & { hosts: WebRow[] };

export interface WebBindingsStorage {
  load(): WebDocument;
  save(document: WebDocument): void;
  clear(): void;
  exclusive?(work: () => void): Promise<void>;
}

function emptyBindingsDocument(): HostBindingsDocument {
  return { hosts: [], pending: null };
}

// Opening an already paired app should land in the workspace. Leave the
// walkthrough available on demand without changing the saved tour preference.
export function resumePairedApp(
  { hosts, pending, pendingRotation }: HostBindingsDocument,
  installation: WebAppInstallState | undefined,
): boolean {
  if (installation !== "installed" || pending || pendingRotation) return false;
  return hosts.some(({ enabled, binding: { grant } }) => enabled && !grant.revokedAt && grant.expiresAt > Date.now());
}

// The local page navigates to an ordinary /invite#… review in a second tab.
// Only an explicitly waiting, empty start screen follows the completed grant.
// Read the latest durable document rather than copying a token from a message
// or saving the first tab's stale directory over a pending redemption.
export function watchLocalPairing(
  storage: WebBindingsStorage,
  resume: (document: HostBindingsDocument) => void,
): () => void {
  const stop = () => {
    window.removeEventListener("storage", check);
    window.removeEventListener("pageshow", check);
    window.clearTimeout(timer);
  };
  const check = (event: Event) => {
    if (event.type === "storage" && (event as StorageEvent).key !== DEFAULT_WEB_REMOTE_BINDINGS_KEY) return;
    try {
      const document = storage.load();
      const { hosts, pending, pendingRotation } = document;
      const first = hosts[0];
      if (pending || pendingRotation || hosts.length !== 1 || !first?.enabled) return;
      const { routes, grant } = first.binding;
      const route = routes[0];
      if (grant.revokedAt || grant.expiresAt <= Date.now() || routes.length !== 1 || route?.kind !== "lan") return;
      if (!isLoopbackHostname(new URL(route.origin).hostname)) return;
      stop();
      resume(document);
    } catch {
      // Keep the normal storage recovery flow available.
    }
  };
  const timer = window.setTimeout(stop, 10 * 60_000);
  window.addEventListener("storage", check);
  window.addEventListener("pageshow", check);
  return stop;
}

export function createWebBindingsStorage(storageKey = DEFAULT_WEB_REMOTE_BINDINGS_KEY): WebBindingsStorage {
  return {
    async exclusive(work) {
      // Serialize the entire read/modify/write across windows. Keep synchronous
      // localStorage recovery available on insecure origins and restricted profiles.
      let entered = false;
      try {
        const locks = globalThis.navigator?.locks;
        if (locks?.request) {
          await locks.request(storageKey, async () => {
            entered = true;
            work();
          });
          return;
        }
      } catch (error) {
        if (entered) throw error;
      }
      work();
    },
    load(): WebDocument {
      let raw: string | null = null;
      try {
        raw = globalThis.localStorage?.getItem(storageKey) ?? null;
      } catch {
        return emptyBindingsDocument();
      }
      if (!raw || !raw.trim()) return emptyBindingsDocument();
      const parsedJson: unknown = JSON.parse(raw);
      return WebBindings.parse(normalizePersistedHostBindingsDocument(parsedJson).value);
    },
    save(document: WebDocument): void {
      const validated = WebBindings.parse(document);
      const serialized = JSON.stringify(validated);
      if (!validated.hosts.some((row) => row.cached)) {
        globalThis.localStorage?.setItem(storageKey, serialized);
        return;
      }
      if (serialized.length <= MAX_BINDINGS_UNITS) {
        try {
          globalThis.localStorage?.setItem(storageKey, serialized);
          return;
        } catch {
          // Retry without the optional offline fallback, preserving pairing and rotation.
        }
      }
      globalThis.localStorage?.setItem(
        storageKey,
        JSON.stringify({
          ...validated,
          hosts: validated.hosts.map(({ cached: _cached, ...row }) => row),
        }),
      );
    },
    clear(): void {
      try {
        globalThis.localStorage?.removeItem(storageKey);
      } catch {
        // Ignore restricted storage environments.
      }
    },
  };
}

interface WebRemoteHostsController {
  treeGeneration(binding: RemoteHostBinding): string | undefined;
  remoteHosts: NonNullable<WorkbenchPlatform["remoteHosts"]>;
  saveBindings(hosts: { binding: RemoteHostBinding; enabled: boolean }[]): Promise<void>;
  saveTree(binding: RemoteHostBinding, cached: CachedHostTree | undefined, committedThrough?: number): void;
  flushTrees(): void;
  adoptFirstPairing(document: HostBindingsDocument): void;
}

function capabilities({ grant }: RemoteHostBinding) {
  return JSON.stringify(
    normalizePersistedDeviceCapabilities(grant.capabilities, grant.agentDispatchWorkspaceIds).capabilities,
  );
}

function sameTreeOwner(a: RemoteHostBinding, b: RemoteHostBinding): boolean {
  return (
    a.hostId === b.hostId &&
    a.dataEpoch === b.dataEpoch &&
    a.publicKey === b.publicKey &&
    a.grant.id === b.grant.id &&
    a.token === b.token &&
    a.grant.revokedAt === b.grant.revokedAt &&
    a.grant.hostMaintenance === b.grant.hostMaintenance &&
    JSON.stringify(a.grant.management) === JSON.stringify(b.grant.management) &&
    a.grant.scope === b.grant.scope &&
    a.grant.devicePublicKey === b.grant.devicePublicKey &&
    JSON.stringify(a.grant.paths) === JSON.stringify(b.grant.paths) &&
    JSON.stringify(a.grant.agentDispatchWorkspaceIds) === JSON.stringify(b.grant.agentDispatchWorkspaceIds) &&
    JSON.stringify(a.grant.workspaceIds) === JSON.stringify(b.grant.workspaceIds) &&
    capabilities(a) === capabilities(b)
  );
}

function sameAuthorization(a: RemoteHostBinding, b: RemoteHostBinding) {
  return a === b || (a.grant.expiresAt === b.grant.expiresAt && sameTreeOwner(a, b));
}

function sameGeneration(a: WebRow, b: WebRow) {
  return a.offlineGeneration === b.offlineGeneration && sameAuthorization(a.binding, b.binding);
}

function newGeneration() {
  // getRandomValues also works on non-secure LAN origins.
  return crypto.getRandomValues(new Uint32Array(4)).join("-");
}

function acceptsTree(binding: RemoteHostBinding, cached: CachedHostTree) {
  return (
    binding.grant.revokedAt === null &&
    binding.grant.expiresAt > Date.now() &&
    cached.grantId === binding.grant.id &&
    cached.tree.host.id === binding.hostId &&
    cached.tree.host.dataEpoch === binding.dataEpoch
  );
}

export function createWebRemoteHosts(
  directory: HostDirectory,
  storage: WebBindingsStorage,
  options: {
    initialBindings?: HostBindingsDocument;
    initialStorageError?: unknown;
    fetchRoute?: RouteFetch;
  } = {},
): WebRemoteHostsController {
  const fetchRoute = options.fetchRoute ?? defaultRouteFetch;
  let bindings: WebDocument = options.initialBindings ?? emptyBindingsDocument();
  let saveQueue: Promise<void> = Promise.resolve();
  let storageError: unknown = options.initialStorageError;

  // The SDK may finish work with an earlier binding object after a remove/add
  // cycle. Remember its issuance even when all credential fields happen to match.
  const issued = new WeakMap<RemoteHostBinding, string | undefined>();
  const committed = new Map<string, number>();
  const byHost = new Map<string, WebRow>();
  // A metadata save may adopt another tab's fallback without the SDK
  // observing it. A late callback for the old tree can carry the very same
  // timestamp. Keep that ambiguity across re-reads without retaining trees.
  const ambiguous = new WeakSet<CachedHostTree>();
  function noteMerge(previous: WebRow, next: WebRow) {
    const before = previous.cached;
    const after = next.cached;
    if (!before || !after || before === after || before.observedAt !== after.observedAt) return;
    if (ambiguous.has(before) || JSON.stringify(before) !== JSON.stringify(after)) ambiguous.add(after);
  }

  function remember(document: WebDocument) {
    byHost.clear();
    for (const row of document.hosts) {
      byHost.set(row.binding.hostId, row);
      issued.set(row.binding, row.offlineGeneration);
    }
  }
  remember(bindings);

  function enqueue(work: () => void): Promise<void> {
    const result = saveQueue.then(() => (storage.exclusive ? storage.exclusive(work) : work()));
    saveQueue = result.catch(() => {});
    return result;
  }

  function save(update: (current: WebDocument) => WebDocument): Promise<void> {
    return enqueue(() => {
      if (storageError) throw storageError;
      // Alias, route and pending-exchange edits must not bring back an old
      // in-memory fallback, or silently replace a different tab's sign-in.
      const current = storage.load();
      // The SDK constructs redemption input in a different field order from the persisted schema.
      const pending = HostBindingsDocument.shape.pending.parse(bindings.pending);
      const rotation = HostBindingsDocument.shape.pendingRotation.parse(bindings.pendingRotation);
      const prior = byHost;
      if (
        current.hosts.length !== prior.size ||
        current.hosts.some((row) => {
          const old = prior.get(row.binding.hostId);
          return !old || !sameGeneration(old, row);
        }) ||
        JSON.stringify(current.pending) !== JSON.stringify(pending) ||
        JSON.stringify(current.pendingRotation) !== JSON.stringify(rotation)
      ) {
        throw new HostRequestError(409, "host_connections_changed", "Host connection changed during review");
      }
      const next = update(current);
      storage.save(next);
      for (const [key, old] of prior) {
        const retained = next.hosts.find((row) => row.binding.hostId === key);
        if (retained && sameGeneration(retained, old)) {
          noteMerge(old, retained);
          continue;
        }
        queuedTrees.delete(key);
        committed.delete(key);
      }
      bindings = next;
      remember(next);
    });
  }

  type Update = { base: WebRow; cached: CachedHostTree | undefined; observedAt: number | undefined };
  const queuedTrees = new Map<string, Update>();
  const savingFallback = new Map<string, Update>();
  let treeTimer: ReturnType<typeof setTimeout> | undefined;

  function applyTree(row: WebRow, update: Update): WebRow {
    const { base, cached, observedAt } = update;
    const { cached: previous, ...rest } = row;
    if (observedAt === undefined) {
      // An expired grant cannot accept any writes. Avoid re-marking it on each boot.
      if (!previous && (row.binding.grant.revokedAt !== null || row.binding.grant.expiresAt <= Date.now())) return row;
      return { binding: row.binding, enabled: row.enabled, offlineGeneration: newGeneration() };
    }
    if (cached && !acceptsTree(row.binding, cached)) return row;
    if (previous) {
      if (previous.observedAt > observedAt) return row;
      // An equal wall-clock timestamp proves no ordering. Only replace or
      // retire the exact fallback known when this callback was queued.
      if (
        previous.observedAt === observedAt &&
        (base.cached?.observedAt !== observedAt ||
          ambiguous.has(base.cached) ||
          JSON.stringify(previous) !== JSON.stringify(base.cached))
      )
        return row;
    } else {
      if (!cached) return row;
      if (
        row.clearedThrough !== undefined &&
        (observedAt < row.clearedThrough ||
          (observedAt === row.clearedThrough && row.clearedThrough !== base.clearedThrough))
      )
        return row;
    }
    return cached ? { ...rest, cached } : { ...rest, clearedThrough: observedAt };
  }

  function flushTrees(): void {
    if (treeTimer !== undefined) {
      clearTimeout(treeTimer);
      treeTimer = undefined;
    }
    const updates = new Map(queuedTrees);
    queuedTrees.clear();
    if (!updates.size) return;
    for (const [key, update] of updates) if (update.cached) savingFallback.set(key, update);
    void enqueue(() => {
      if (storageError) return;
      const durable = storage.load();
      const retained = new Map<string, WebRow>();
      const hosts = durable.hosts.map((row) => {
        const key = row.binding.hostId;
        const update = updates.get(key);
        if (!update || !sameGeneration(row, update.base)) return row;
        const next = applyTree(row, update);
        if (next === row) noteMerge(update.base, row);
        retained.set(key, next);
        return next;
      });
      if (hosts.some((row, index) => row !== durable.hosts[index])) storage.save({ ...durable, hosts });
      bindings = {
        ...bindings,
        hosts: bindings.hosts.map((row) => {
          const saved = retained.get(row.binding.hostId);
          if (!saved) return row;
          const next = { ...saved, binding: row.binding, enabled: row.enabled };
          byHost.set(row.binding.hostId, next);
          return next;
        }),
      };
    })
      .finally(() => {
        for (const [key, update] of updates) if (savingFallback.get(key) === update) savingFallback.delete(key);
      })
      .catch(() => {
        // A denied/quota-limited storage backend must not block later binding changes.
      });
  }

  let pairing = false;
  async function pairOnce<T>(work: () => Promise<T>): Promise<T> {
    if (pairing) throw new Error("Host pairing is already in progress");
    pairing = true;
    try {
      return await work();
    } finally {
      pairing = false;
    }
  }

  async function resumePending(): Promise<string> {
    if (storageError) throw storageError;
    const pending = bindings.pending;
    if (!pending) throw new Error("No pending Host registration to resume");
    const binding = await redeemHostInvitation(pending.invitation, pending.input, fetchRoute, undefined, pending.name);
    await directory.add(binding, true);
    await save((current) => ({ ...current, pending: null }));
    return binding.hostId;
  }

  const remoteHosts: NonNullable<WorkbenchPlatform["remoteHosts"]> = {
    inspect: (invitation, signal) => inspectHostInvitation(invitation, fetchRoute, signal),
    claimByShortCode: (address, shortCode, signal) => inspectHostByShortCode(address, shortCode, fetchRoute, signal),
    pending: () => bindings.pending,
    pendingRotation: () => bindings.pendingRotation?.hostId ?? null,
    resume: () => pairOnce(resumePending),
    discardPending: () => pairOnce(() => save((current) => ({ ...current, pending: null }))),
    pair: (inspected, name) =>
      pairOnce(async () => {
        if (storageError) throw storageError;
        if (bindings.pending) throw new Error("Resolve the previous Host registration first");
        const input = await prepareDeviceRedemption(inspected, name);
        const pending = { invitation: inspected.invitation, input, name: inspected.preview.name };
        await save((current) => ({ ...current, pending }));
        return resumePending();
      }),
    pairCloudHost: (entry, accessToken, deviceName) =>
      pairOnce(async () => {
        if (storageError) throw storageError;
        const binding = await claimCloudHost(entry, accessToken, deviceName, fetchRoute);
        await directory.add(binding, true);
        return binding.hostId;
      }),
    async rotate(key) {
      await pairOnce(async () => {
        const entry = bindings.hosts.find((row) => row.binding.hostId === key);
        if (!entry) throw new Error("Host not found");
        const previous = bindings.pendingRotation;
        if (previous && previous.hostId !== key) {
          throw new Error("Resume the pending credential rotation for the previous Host first");
        }
        const pendingRotation = previous ?? prepareHostTokenRotation(entry.binding);
        if (!previous) await save((current) => ({ ...current, pendingRotation }));
        const updated = await rotateHostToken(entry.binding, pendingRotation.token, fetchRoute);
        await directory.add(updated, entry.enabled);
        await save(({ pendingRotation: _finished, ...current }) => current);
      });
    },
    storageStatus: () => ({
      backend: "localStorage",
      error: storageError ? (storageError instanceof Error ? storageError.message : String(storageError)) : null,
    }),
    resetCorruptedStorage: () =>
      pairOnce(async () => {
        const work = enqueue(() => {
          if (treeTimer !== undefined) {
            clearTimeout(treeTimer);
            treeTimer = undefined;
          }
          queuedTrees.clear();
          committed.clear();
          byHost.clear();
          storage.clear();
          storageError = undefined;
          bindings = emptyBindingsDocument();
        });
        await work;
      }),
    setAlias: (key, alias) => directory.setAlias(key, alias),
  };

  return {
    remoteHosts,
    treeGeneration(binding) {
      const row = byHost.get(binding.hostId);
      return row && sameTreeOwner(row.binding, binding) ? row.offlineGeneration : undefined;
    },
    adoptFirstPairing(document) {
      if (pairing || storageError || bindings.hosts.length || bindings.pending || bindings.pendingRotation) return;
      if (!directory.replaceBindings) return;
      // The other tab has already committed the device. Hydrate this empty
      // directory in place without another redemption, write or page reload.
      bindings = document;
      remember(document);
      void directory.replaceBindings(document.hosts).catch(() => {
        // The grant is durable. Reloading the app can restore it normally.
      });
    },
    saveBindings: (hosts) =>
      save((current) => {
        const prior = new Map(current.hosts.map((row) => [row.binding.hostId, row]));
        const { pendingRotation, ...rest } = current;
        const preserve =
          pendingRotation &&
          hosts.some(
            (row) => row.binding.hostId === pendingRotation.hostId && row.binding.grant.id === pendingRotation.grantId,
          );
        return {
          ...rest,
          ...(preserve ? { pendingRotation } : {}),
          hosts: hosts.map(({ binding, enabled }) => {
            const old = prior.get(binding.hostId);
            if (
              !old ||
              !sameTreeOwner(old.binding, binding) ||
              (old.binding.grant.expiresAt !== binding.grant.expiresAt &&
                Math.min(old.binding.grant.expiresAt, binding.grant.expiresAt) <= Date.now())
            ) {
              return { binding, enabled, offlineGeneration: newGeneration() };
            }
            const { cached, ...rest } = old;
            return { ...rest, binding, enabled, ...(cached && acceptsTree(binding, cached) ? { cached } : {}) };
          }),
        };
      }),
    saveTree(binding, cached, committedThrough) {
      const key = binding.hostId;
      const base = byHost.get(key);
      if (!base) return;
      const known = issued.has(binding);
      const changed = issued.get(binding) !== base.offlineGeneration;
      if (known && changed) {
        // A successful fresh snapshot can re-authorize the same SDK entry.
        if (
          binding !== base.binding ||
          (!cached && committedThrough === undefined) ||
          directory.hostState?.(key)?.connection !== "live"
        )
          return;
      }
      if (cached && cached.observedAt < (committed.get(key) ?? -Infinity)) return;
      const pending = queuedTrees.get(key);
      const saving = savingFallback.get(key);
      // Normal IndexedDB commits require no synchronous storage or tree validation.
      if (!sameAuthorization(base.binding, binding) || (cached && !acceptsTree(binding, cached))) return;
      if (!known || changed) issued.set(binding, base.offlineGeneration);
      if (committedThrough !== undefined) {
        committed.set(key, Math.max(committedThrough, committed.get(key) ?? -Infinity));
        if (!pending && !saving && !base.cached) return;
      } else if (!cached) {
        committed.delete(key);
      }
      const observedAt = cached?.observedAt ?? committedThrough;
      const latest = pending ?? saving;
      if (
        latest?.cached &&
        sameGeneration(base, latest.base) &&
        observedAt !== undefined &&
        (latest.cached.observedAt > observedAt || (!cached && latest.cached.observedAt === observedAt))
      )
        return;
      queuedTrees.set(key, { base, cached, observedAt });
      if (!cached) flushTrees();
      else treeTimer ??= setTimeout(flushTrees, 1000);
    },
    flushTrees,
  };
}

export interface StartWebRemoteWorkbenchOptions {
  initialInvite?: string | null;
  storage?: WebBindingsStorage;
  fetchRoute?: RouteFetch;
  storageKey?: string | null;
  autoOnboard?: boolean;
  platform?: WorkbenchPlatform;
  /** Optional catalog load promise; when supplied, store boot starts immediately while mount waits for i18n. */
  catalogReady?: Promise<unknown>;
}

export function startWebRemoteWorkbench(root: HTMLElement, options: StartWebRemoteWorkbenchOptions = {}): () => void {
  const storage = options.storage ?? createWebBindingsStorage();
  const fetchRoute = options.fetchRoute ?? defaultRouteFetch;

  let initialBindings: WebDocument = emptyBindingsDocument();
  let initialStorageError: unknown;
  try {
    initialBindings = storage.load();
  } catch (error) {
    initialStorageError = error;
  }

  const initialInvite = options.initialInvite ?? null;

  const noLocalClient = createHostClient({
    baseUrl: "https://web-remote-no-local.invalid",
    fetch: async () => {
      throw new HostRequestError(401, "web_remote_no_local_host", "This browser connects through paired remote Hosts");
    },
  });

  let manager: WebRemoteHostsController | null = null;
  const store = createHostDirectoryStore(noLocalClient, fetchRoute, {
    initialHosts: initialBindings.hosts,
    treeGeneration: (binding) =>
      manager
        ? manager.treeGeneration(binding)
        : initialBindings.hosts.find((row) => row.binding === binding)?.offlineGeneration,
    remoteOnly: true,
    sharedSse: true,
    saveBindings: (rows) => manager?.saveBindings(rows) ?? Promise.resolve(),
    saveTreeFallback: (binding, cached, committedThrough) => manager?.saveTree(binding, cached, committedThrough),
  });
  manager = createWebRemoteHosts(store.directory, storage, {
    initialBindings,
    initialStorageError,
    fetchRoute,
  });

  const pendingDeepLinks: Array<{ url: string; invite?: string }> = [];
  if (initialInvite) {
    pendingDeepLinks.push({ url: initialInvite, invite: initialInvite });
  }
  const consumePendingDeepLinks = () => pendingDeepLinks.splice(0);

  let unmount: (() => void) | null = null;
  let disposed = false;
  let demoActive = false;
  let demoLoading = false;
  let demoCleanup: (() => void) | null = null;

  const basePlatform: WorkbenchPlatform = {
    ...(options.platform ?? webPlatform()),
    remoteHosts: manager.remoteHosts,
    consumePendingDeepLinks,
  };
  const firstConnection = !initialBindings.hosts.length && !initialBindings.pending && !initialStorageError;
  if (basePlatform.webApp && firstConnection && !initialInvite && !options.storage) {
    basePlatform.webApp = {
      ...basePlatform.webApp,
      watchLocalPairing: () =>
        watchLocalPairing(storage, (document) => {
          if (disposed || demoActive || demoLoading || store.getState().hostSources?.length) return;
          manager?.adoptFirstPairing(document);
        }),
    };
  }

  const resolvedStorageKey = options.storageKey === undefined ? "ramulus.workbench.remote.v1" : options.storageKey;
  let networkType = detectBrowserNetworkType();
  store.directory.setNetworkType?.(networkType);
  if (!initialInvite) {
    const priorityHost = readSavedPriorityHostKey(resolvedStorageKey);
    if (priorityHost) store.directory.setPriorityHostKey?.(priorityHost);
  }
  store.start();
  if (!initialInvite) preloadSavedConversation(store, resolvedStorageKey);

  const mountReal = (allowAutoOnboard: boolean) => {
    if (disposed) return;
    const realPlatform: WorkbenchPlatform = {
      ...basePlatform,
      demoMode: {
        active: false,
        enter: () => void enterDemo(),
        exit: () => exitDemo(),
      },
    };
    unmount = mountWorkbench(root, {
      store,
      platform: realPlatform,
      storageKey: resolvedStorageKey,
      autoOnboard: allowAutoOnboard,
      manageStore: false,
    });
  };

  const exitDemo = () => {
    if (!demoActive || disposed) return;
    demoActive = false;
    const cleanup = demoCleanup;
    demoCleanup = null;
    cleanup?.();
    mountReal(false);
  };

  const enterDemo = async () => {
    if (disposed || demoActive || demoLoading) return;
    demoLoading = true;
    try {
      const { createFixtureClient } = await import("@ramulus/workbench-ui/fixtures");
      if (disposed) return;
      unmount?.();
      unmount = null;
      const demoClient = createFixtureClient({ script: false });
      const demoStore = createHostStore(demoClient, { reconnectDelayMs: 500 });
      const demoPlatform: WorkbenchPlatform = {
        ...basePlatform,
        demoMode: {
          active: true,
          enter: () => {},
          exit: () => exitDemo(),
        },
      };
      const demoUnmount = mountWorkbench(root, {
        store: demoStore,
        platform: demoPlatform,
        storageKey: null,
        seedPrefsFromKey: resolvedStorageKey,
        synthetic: true,
        autoOnboard: false,
        manageStore: true,
      });
      demoActive = true;
      demoCleanup = () => {
        demoUnmount();
        demoStore.stop();
        demoClient.dispose();
      };
    } catch (err) {
      console.error("[web:remote-shell] Could not launch interactive demo:", err);
      if (!disposed && !unmount && !demoActive) mountReal(false);
    } finally {
      demoLoading = false;
    }
  };

  const wantsInitialDemo =
    !initialInvite &&
    initialBindings.hosts.length === 0 &&
    typeof location !== "undefined" &&
    new URLSearchParams(location.search).get("demo") === "1";

  const doMount = () => {
    if (disposed) return;
    if (wantsInitialDemo) {
      void enterDemo();
    } else {
      // Unpaired visitors can start locally, try the demo or pair immediately.
      const resume = resumePairedApp(initialBindings, basePlatform.webApp?.getState());
      mountReal(!firstConnection && !resume && (options.autoOnboard ?? true));
    }
  };
  if (options.catalogReady) {
    void options.catalogReady.finally(doMount);
  } else {
    doMount();
  }

  const onHashChange = () => {
    const invite = extractInviteFromLocation(window.location);
    if (!invite) return;
    try {
      const cleanPath = /^\/invite\/?$/i.test(window.location.pathname) ? "/" : window.location.pathname;
      history.replaceState(null, "", cleanPath);
    } catch {
      // Ignore history restrictions
    }
    if (demoActive) exitDemo();
    window.dispatchEvent(new CustomEvent("ramulus:deep-link", { detail: { url: invite, invite } }));
  };
  let onlineCoalesceTimer: ReturnType<typeof setTimeout> | null = null;
  let cancelSuspend: (() => void) | undefined;
  let lastRecheckAt = Date.now();
  const triggerNetworkRecheck = () => {
    const sources = store.getState().hostSources ?? [];
    if (!sources.some((source) => source.enabled && source.connection !== "unauthorized")) return;
    lastRecheckAt = Date.now();
    void store.directory.recheck(undefined, { reason: "network" }).catch(() => {});
  };
  const onOnline = () => {
    networkType = detectBrowserNetworkType();
    store.directory.setNetworkType?.(networkType);
    if (onlineCoalesceTimer !== null) return;
    onlineCoalesceTimer = setTimeout(() => {
      onlineCoalesceTimer = null;
      triggerNetworkRecheck();
    }, 250);
  };
  const onConnectionChange = () => {
    const nextType = detectBrowserNetworkType();
    // The SDK rate-limits quality hints. Do not reset its candidate proof
    // and route cooldowns when only the estimated RTT/downlink moved.
    if (nextType === networkType) return;
    if (nextType !== "none") return onOnline();
    networkType = nextType;
    store.directory.setNetworkType?.(nextType);
  };
  const onVisibilityChange = () => {
    if (document.visibilityState === "hidden") {
      manager?.flushTrees();
      cancelSuspend?.();
      cancelSuspend = scheduleBackgroundSuspend(store, () => {
        cancelSuspend = undefined;
        if (!disposed && document.visibilityState === "hidden") {
          store.directory.suspend?.();
        }
      });
      return;
    }
    if (document.visibilityState !== "visible") return;
    cancelSuspend?.();
    cancelSuspend = undefined;
    const resumed = store.directory.resume?.() === true;
    if (resumed) {
      lastRecheckAt = Date.now();
      return;
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    if (Date.now() - lastRecheckAt < 15_000) return;
    triggerNetworkRecheck();
  };
  const onSwMessage = (event: MessageEvent) => {
    const data = event.data;
    if (data && typeof data === "object" && (data as { type?: unknown }).type === "ramulus:notification-click") {
      window.dispatchEvent(new CustomEvent("ramulus:notification-click", { detail: data }));
    }
  };
  const onPageHide = (event: PageTransitionEvent) => {
    manager?.flushTrees();
    if (event.persisted) {
      // Release Web Lock / SSE cleanly so the browser can preserve this page in bfcache.
      store.directory.suspend?.();
    }
  };
  const onPageShow = (event: PageTransitionEvent) => {
    if (event.persisted) {
      cancelSuspend?.();
      cancelSuspend = undefined;
      store.directory.resume?.();
      lastRecheckAt = Date.now();
    }
  };

  window.addEventListener("hashchange", onHashChange);
  window.addEventListener("online", onOnline);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("pageshow", onPageShow);
  document.addEventListener("visibilitychange", onVisibilityChange);
  const netConn = (navigator as { connection?: EventTarget } | undefined)?.connection;
  netConn?.addEventListener?.("change", onConnectionChange);
  navigator.serviceWorker?.addEventListener?.("message", onSwMessage);

  return () => {
    if (disposed) return;
    disposed = true;
    if (onlineCoalesceTimer !== null) {
      clearTimeout(onlineCoalesceTimer);
      onlineCoalesceTimer = null;
    }
    cancelSuspend?.();
    cancelSuspend = undefined;
    window.removeEventListener("hashchange", onHashChange);
    window.removeEventListener("online", onOnline);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("pageshow", onPageShow);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    netConn?.removeEventListener?.("change", onConnectionChange);
    navigator.serviceWorker?.removeEventListener?.("message", onSwMessage);
    manager?.flushTrees();
    demoCleanup?.();
    demoCleanup = null;
    demoActive = false;
    unmount?.();
    store.dispose?.();
  };
}
