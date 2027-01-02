// Companion v2.0 state projections, multi-Host switcher, virtualized stream/outbox/draft hooks,
// Inspector data hooks (Run, Radar, Files, Capabilities), Memory/Compaction, Triggers, Market, Media & Voice.
import {
  type CompanionConversationState,
  type CompanionDelegationTarget,
  type CompanionFilesResult,
  type CompanionLocalDraft,
  type CompanionOutboxItem,
  type CompanionTriggerPreviewResult,
  type CompanionTurnTracePage,
  type CompanionUpload,
  type ConnectionStatus,
  cacheScopeKey,
  HostRequestError,
  type HostSourceSummary,
  type HostStore,
  type MediaPriority,
} from "@ramulus/client";
import {
  type CompanionLocale,
  extractMemorySummary,
  getCompanionColorway,
  getCompanionSpecies,
  memoryPreferenceSection,
  pickPatLine,
} from "@ramulus/companion";
import {
  type CommandInput,
  type CommandType,
  type CompanionAppearance,
  type CompanionArtifact,
  type CompanionConfigurePatch,
  type CompanionDelegation,
  type CompanionInstanceConfig,
  type CompanionMatter,
  type CompanionMemoryFileContent,
  type CompanionMemoryOverview,
  type CompanionMemoryRun,
  type CompanionNotificationDelivery,
  type CompanionNotificationRule,
  type CompanionPendingPermission,
  type CompanionPublicMessage,
  type CompanionRef,
  type CompanionStreamPhase,
  type CompanionSummary,
  type CompanionTraceEntry,
  type CompanionTriggerRule,
  type CompanionTriggerRuleInput,
  type CompanionTriggerRun,
  type CompanionTurn,
  type CompanionWorkerSession,
  companionFsWorkspaceId,
  DEFAULT_COMPANION_APPEARANCE,
  type ExecutorInfo,
  type HostCapacitySnapshot,
  type HostCompanionDefaults,
  type HostCompanionDefaultsPatch,
  type RouteKind,
  type VoiceTranscribeResult,
} from "@ramulus/core";
import { type MessageKey, resolveLocalePreference, translateLoaded } from "@ramulus/i18n/runtime";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { classifyUserError, formatUserError } from "../errors.ts";
import { type HostDotState, sourceDotState } from "../host/use-connection-state.ts";
import { type CommandOutcome, runCommand, useHostStore, useHostTree } from "../host.tsx";
import { type T, useLocale, useT } from "../i18n.tsx";
import { useHostResource } from "../model/use-host-resource.ts";
import { isWorkbenchPerformanceFlagEnabled } from "../perf-instrumentation.ts";

function companionLocalMsg(key: MessageKey): string {
  const loc = resolveLocalePreference(typeof document !== "undefined" ? document.documentElement.lang : undefined);
  return translateLoaded(loc, key);
}

import type { OpenBesideOption } from "../shell/api.ts";
import { useFormTier, useShell, useTabHidden } from "../shell/context.ts";
import { paneOfKey } from "../state/layout.ts";
import { type CompanionViewId, useUi } from "../state/ui-store.ts";
import { openWorkspaceFile } from "../workbench/model/file-navigation.ts";
import { mediaUrlPool } from "../workbench/rich/media-pool.ts";
import {
  primeVoiceConfig,
  speakEntryMarkdown,
  stopSpeechIfActive,
  useActiveSpeechState,
} from "../workbench/voice-player.ts";
import type { CompanionPoseState } from "./CompanionAvatar.tsx";
import { confirmCompanionChange, rememberInterruptedRequest, showCompanionResumed } from "./companion-lifecycle.tsx";
import {
  COMPANION_MESSAGES_TTL_MS,
  hasFreshCompanionMessagePrefetch,
  prefetchCompanionTalk,
} from "./companion-message-prefetch.ts";
import { companionTurnKey, openCompanionViewTab } from "./keys.ts";

/** Tabs of the Companion right sidebar (stored in the shell's `rtab.companion`). */
export type CompanionPanelTab = "overview" | "workspaces" | "work" | "capabilities" | "memory" | "files";

const EMPTY_COMPANIONS: readonly CompanionSummary[] = [];
const EMPTY_MESSAGES: readonly CompanionPublicMessage[] = [];
const EMPTY_OUTBOX: readonly CompanionOutboxItem[] = [];
const EMPTY_MATTERS: readonly CompanionMatter[] = [];
const EMPTY_WORKERS: readonly CompanionWorkerSession[] = [];
const EMPTY_DELEGATIONS: readonly CompanionDelegation[] = [];
const EMPTY_TURNS: readonly CompanionTurn[] = [];
const EMPTY_PERMISSIONS: readonly CompanionPendingPermission[] = [];
const EMPTY_ARTIFACTS: readonly CompanionArtifact[] = [];
const EMPTY_LIVE_TRACE: readonly CompanionTraceEntry[] = [];
const EMPTY_TRIGGERS: readonly CompanionTriggerRule[] = [];
const EMPTY_TRIGGER_RUNS: readonly CompanionTriggerRun[] = [];
const EMPTY_MEMORY_RUNS: readonly CompanionMemoryRun[] = [];
const EMPTY_DELIVERIES: readonly CompanionNotificationDelivery[] = [];
const EMPTY_HOSTS: readonly HostSourceSummary[] = [];

const COMPANION_CONFIG_TTL_MS = 15_000;
const COMPANION_MATTERS_TTL_MS = 15_000;
const COMPANION_WORKERS_TTL_MS = 15_000;
const COMPANION_DELEGATIONS_TTL_MS = 5_000;

const dedupCache = new WeakMap<HostStore, { pending: Map<string, Promise<unknown>>; fetchedAt: Map<string, number> }>();
const MAX_COMPANION_READ_TIMESTAMPS = 256;

function runDedupedLoad<T>(
  hostStore: HostStore,
  key: string,
  ttlMs: number,
  fn: () => Promise<T>,
  force = false,
): Promise<T | undefined> {
  let cache = dedupCache.get(hostStore);
  if (!cache) {
    cache = { pending: new Map(), fetchedAt: new Map() };
    dedupCache.set(hostStore, cache);
  }
  const { pending, fetchedAt } = cache;
  if (!force) {
    const running = pending.get(key);
    if (running) return running as Promise<T>;
    const lastRead = fetchedAt.get(key);
    if (lastRead !== undefined && Date.now() - lastRead < ttlMs) return Promise.resolve(undefined);
  }
  const p = Promise.resolve()
    .then(fn)
    .then((res) => {
      if (pending.get(key) === p) {
        fetchedAt.delete(key);
        fetchedAt.set(key, Date.now());
        if (fetchedAt.size > MAX_COMPANION_READ_TIMESTAMPS) {
          const oldest = fetchedAt.keys().next();
          if (!oldest.done) fetchedAt.delete(oldest.value);
        }
      }
      return res;
    })
    .finally(() => {
      if (pending.get(key) === p) pending.delete(key);
    });
  pending.set(key, p);
  return p;
}

function isUsableExecutor(info: ExecutorInfo): boolean {
  return info.readiness.status === "ready" || info.readiness.status === "partial";
}

import { loadCompanionSavedScrollAnchor } from "./companion-backdrop.ts";
import { companionActionError } from "./companion-failure.ts";
import {
  computeCompanionPose,
  rawCompanionId,
  resolveCompanionFromList,
  sameCompanionRef,
  toCompanionRef,
  useCompanionPhase,
  useCompanionSlice,
} from "./companion-ref.ts";
import { foregroundCompanionTurn, turnStatusKey } from "./display-status.ts";

export {
  computeCompanionPose,
  rawCompanionId,
  resolveCompanionFromList,
  sameCompanionRef,
  toCompanionRef,
  useCompanionSlice,
};

function isHostWithinQuietHours(defaults: HostCompanionDefaults | null, now = new Date()): boolean {
  if (!defaults?.quietHours?.enabled) return false;
  const { start, end, timeZone } = defaults.quietHours;
  try {
    const fmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: timeZone || "UTC",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    const parts = fmt.format(now).split(":");
    const hh = Number.parseInt(parts[0] ?? "0", 10);
    const mm = Number.parseInt(parts[1] ?? "0", 10);
    const curMin = hh * 60 + mm;
    const [sh, sm] = start.split(":").map((n) => Number.parseInt(n, 10));
    const [eh, em] = end.split(":").map((n) => Number.parseInt(n, 10));
    const startMin = (sh ?? 0) * 60 + (sm ?? 0);
    const endMin = (eh ?? 0) * 60 + (em ?? 0);
    if (startMin === endMin) return false;
    return startMin < endMin ? curMin >= startMin && curMin < endMin : curMin >= startMin || curMin < endMin;
  } catch {
    return false;
  }
}

async function runCompanionCommand<T extends CommandType>(
  hostStore: HostStore,
  type: T,
  input: CommandInput<T>,
  targetHostId?: string | null,
): Promise<CommandOutcome> {
  if (targetHostId && hostStore.directory?.commandOn) {
    const sources = hostStore.getState().hostSources ?? [];
    const matched = sources.find((s) => s.host?.id === targetHostId || s.key === targetHostId);
    if (matched) {
      try {
        const receipt = await hostStore.directory.commandOn(matched.key, type, input);
        return {
          receipt,
          error: receipt.status === "rejected" ? formatUserError(receipt.error ?? receipt.status) : null,
          transportUnknown: false,
        };
      } catch (err) {
        return {
          receipt: null,
          error: formatUserError(err),
          transportUnknown: err instanceof Error && err.name === "CommandOutcomeUnknownError",
        };
      }
    }
  }
  return runCommand(hostStore, type, input);
}

/** Light summary hook used by MobileShell, EmptyArt, NewAgent, and Onboarding. */
export interface CompanionSummaryView {
  companion: CompanionSummary | null;
  primaryCompanion: CompanionSummary | null;
  allCompanions: readonly CompanionSummary[];
  config: CompanionInstanceConfig | null;
  defaults: HostCompanionDefaults | null;
  configured: boolean;
  enabled: boolean;
  quiet: boolean;
  name: string;
  appearance: CompanionAppearance;
  hostName: string;
  localConnection: ConnectionStatus;
  localLive: boolean;
  locale: CompanionLocale;
  species: ReturnType<typeof getCompanionSpecies>;
  colorway: ReturnType<typeof getCompanionColorway>;
  pose: CompanionPoseState;
  phase: CompanionStreamPhase | null;
  activeWorkerCount: number;
  activeDelegationCount: number;
  unreadCount: number;
  blockingCount: number;
  executors: ExecutorInfo[];
  readyExecutors: ExecutorInfo[];
  defaultExecutor: ExecutorInfo | null;
}

export function useCompanionSummary(targetRef?: CompanionRef | null): CompanionSummaryView {
  const hostStore = useHostStore();
  const host = useHostTree((s) => s.host);
  const allCompanions = useHostTree((s) => s.allCompanions ?? s.companions ?? EMPTY_COMPANIONS);
  const primaryCompanionId = useHostTree((s) => s.primaryCompanionId);
  const defaults = useHostTree((s) => s.companionDefaults);
  const hostSources = useHostTree((s) => s.hostSources);
  const localConnection = useHostTree((s) => s.hostSources?.find((source) => source.local)?.connection ?? s.connection);
  const rawExecutors = useHostTree((s) => s.executors);
  const directoryExecutorsTick = useHostTree((s) => s.hostSources?.length ?? 0);
  const executors = useMemo(() => {
    void directoryExecutorsTick;
    return hostStore.directory ? hostStore.directory.executors("local") : rawExecutors;
  }, [hostStore, rawExecutors, directoryExecutorsTick]);
  const locale: CompanionLocale = useLocale();

  const primaryCompanion = useMemo(
    () => resolveCompanionFromList(allCompanions, null, primaryCompanionId),
    [allCompanions, primaryCompanionId],
  );
  const effectiveCompanion = useMemo(
    () => (targetRef ? resolveCompanionFromList(allCompanions, targetRef, primaryCompanionId) : primaryCompanion),
    [allCompanions, primaryCompanion, primaryCompanionId, targetRef],
  );

  const effectiveCompanionId = effectiveCompanion?.companionId ?? null;
  const config = useCompanionSlice(effectiveCompanionId, (s) =>
    effectiveCompanionId ? (s.companionConfigs?.[effectiveCompanionId] ?? null) : null,
  );
  const livePhase = useCompanionPhase(effectiveCompanionId);

  return useMemo(() => {
    const appearance = effectiveCompanion?.appearance ?? DEFAULT_COMPANION_APPEARANCE;
    const enabled = effectiveCompanion
      ? effectiveCompanion.status !== "paused" && effectiveCompanion.status !== "archived"
      : false;
    const quiet = Boolean(config?.quiet);
    const configured = Boolean(
      effectiveCompanion &&
        (effectiveCompanion.configured !== false || effectiveCompanion.name !== "Ramulus" || config?.configured),
    );
    const species = getCompanionSpecies(appearance.speciesId);
    const colorway = getCompanionColorway(appearance.speciesId, appearance.colorwayId);
    const pose = computeCompanionPose(effectiveCompanion, livePhase, quiet);

    const owningSource = effectiveCompanion
      ? hostSources?.find((s) => s.host?.id === effectiveCompanion.hostId)
      : hostSources?.find((s) => s.local);
    const hostName = owningSource?.alias ?? owningSource?.name ?? host?.name ?? "";

    const readyExecutors = executors.filter(isUsableExecutor);
    const preferredExecId =
      config?.mainExec.mode === "override" ? config.mainExec.executor : (defaults?.mainExecutor ?? null);
    const preferredExec = preferredExecId
      ? executors.find(
          (e) => (e.id === preferredExecId || rawCompanionId(e.id) === preferredExecId) && isUsableExecutor(e),
        )
      : null;
    const defaultExecutor = preferredExec ?? readyExecutors[0] ?? executors[0] ?? null;

    return {
      companion: effectiveCompanion,
      primaryCompanion,
      allCompanions,
      config,
      defaults,
      configured,
      enabled,
      quiet,
      name: effectiveCompanion?.name || "Ramulus",
      appearance,
      hostName,
      localConnection,
      localLive: localConnection === "live",
      locale,
      species,
      colorway,
      pose,
      phase: livePhase,
      activeWorkerCount: effectiveCompanion?.activeWorkerCount ?? 0,
      activeDelegationCount: effectiveCompanion?.activeDelegationCount ?? 0,
      unreadCount: effectiveCompanion?.unreadCount ?? 0,
      blockingCount: effectiveCompanion?.blockingCount ?? 0,
      executors,
      readyExecutors,
      defaultExecutor,
    };
  }, [
    allCompanions,
    config,
    defaults,
    effectiveCompanion,
    executors,
    host?.name,
    hostSources,
    livePhase,
    localConnection,
    locale,
    primaryCompanion,
  ]);
}

export interface CompanionHostConnection {
  connection: HostDotState;
  silentReconnectGrace?: boolean;
}

export interface HostCompanionGroup extends CompanionHostConnection {
  hostId: string;
  hostKey: string;
  hostName: string;
  local: boolean;
  route: RouteKind | null;
  rttMs: number | null;
  capacity: HostCapacitySnapshot | null;
  companions: readonly CompanionSummary[];
}

export interface CompanionsDirectoryView {
  allCompanions: readonly CompanionSummary[];
  companionsByHost: Readonly<Record<string, readonly CompanionSummary[]>>;
  hostGroups: readonly HostCompanionGroup[];
  primaryCompanion: CompanionSummary | null;
  selectedCompanion: CompanionSummary | null;
  selectedCompanionRef: CompanionRef | null;
  selectCompanion: (ref: CompanionRef | null) => void;
  hostSources: readonly HostSourceSummary[];
  capacityByHost: Readonly<Record<string, HostCapacitySnapshot | null>>;
  hostDefaults: HostCompanionDefaults | null;
  routeForHost: (hostId: string) => RouteKind | null;
  connectionForHost: (hostId: string) => CompanionHostConnection;
  refreshCapacity: () => Promise<void>;
}

/** Multi-Host Companion directory, switcher state, Host capacity & transport routes (`LAN / Tailscale / Relay`). */
export function useCompanionsDirectory(): CompanionsDirectoryView {
  const api = useShell();
  const hostStore = useHostStore();
  const allCompanions = useHostTree((s) => s.allCompanions ?? s.companions ?? EMPTY_COMPANIONS);
  const companionsByHostState = useHostTree((s) => s.companionsByHost);
  const primaryCompanionId = useHostTree((s) => s.primaryCompanionId);
  const hostSources = useHostTree((s) => s.hostSources ?? EMPTY_HOSTS);
  const capacity = useHostTree((s) => s.capacity ?? null);
  const capacityByHostState = useHostTree((s) => s.capacityByHost);
  const host = useHostTree((s) => s.host);
  const connection = useHostTree((s) => s.connection);
  const silentReconnectGrace = useHostTree((s) => Boolean(s.silentReconnectGrace));
  const hostDefaults = useHostTree((s) => s.companionDefaults);
  const selectedCompanionRef = useUi((s) => s.selectedCompanionRef);

  const selectCompanion = useCallback(
    (ref: CompanionRef | null) => {
      api.ui.getState().set((s) => ({
        selectedCompanionRef: ref,
        companionPeekRunId: sameCompanionRef(s.selectedCompanionRef, ref) ? s.companionPeekRunId : null,
      }));
    },
    [api.ui],
  );

  const refreshCapacity = useCallback(async () => {
    await hostStore.directory?.refreshCapacity?.();
  }, [hostStore.directory]);

  return useMemo(() => {
    const companionsByHost: Record<string, readonly CompanionSummary[]> = companionsByHostState
      ? { ...companionsByHostState }
      : host?.id
        ? { [host.id]: allCompanions }
        : {};

    const capacityByHost: Record<string, HostCapacitySnapshot | null> = capacityByHostState
      ? { ...capacityByHostState }
      : host?.id
        ? { [host.id]: capacity }
        : {};

    const hostGroups: HostCompanionGroup[] = [];
    const seenHosts = new Set<string>();
    for (const src of hostSources) {
      const hid = src.host?.id ?? src.key;
      seenHosts.add(hid);
      hostGroups.push({
        hostId: hid,
        hostKey: src.key,
        hostName: src.alias ?? src.name ?? src.host?.name ?? src.key,
        local: src.local,
        connection: sourceDotState(src, connection),
        silentReconnectGrace: Boolean(src.silentReconnectGrace),
        route: src.path,
        rttMs: src.rttMs ?? null,
        capacity: capacityByHost[hid] ?? null,
        companions: companionsByHost[hid] ?? EMPTY_COMPANIONS,
      });
    }
    if (host?.id && !seenHosts.has(host.id)) {
      hostGroups.push({
        hostId: host.id,
        hostKey: "local",
        hostName: host.name,
        local: host.kind === "local",
        connection,
        silentReconnectGrace,
        route: null,
        rttMs: null,
        capacity: capacityByHost[host.id] ?? capacity,
        companions: companionsByHost[host.id] ?? allCompanions,
      });
    }

    const primaryCompanion = resolveCompanionFromList(allCompanions, null, primaryCompanionId);
    const selectedCompanion = resolveCompanionFromList(allCompanions, selectedCompanionRef, primaryCompanionId);

    const routeForHost = (hostId: string): RouteKind | null =>
      hostSources.find((s) => s.host?.id === hostId || s.key === hostId)?.path ?? null;

    const connectionForHost = (hostId: string): CompanionHostConnection =>
      hostGroups.find((group) => group.hostId === hostId || group.hostKey === hostId) ?? { connection: "reconnecting" };

    return {
      allCompanions,
      companionsByHost,
      hostGroups,
      primaryCompanion,
      selectedCompanion,
      selectedCompanionRef,
      selectCompanion,
      hostSources,
      capacityByHost,
      hostDefaults,
      routeForHost,
      connectionForHost,
      refreshCapacity,
    };
  }, [
    allCompanions,
    capacity,
    capacityByHostState,
    connection,
    silentReconnectGrace,
    host?.id,
    host?.kind,
    host?.name,
    hostDefaults,
    hostSources,
    companionsByHostState,
    primaryCompanionId,
    refreshCapacity,
    selectCompanion,
    selectedCompanionRef,
  ]);
}

/** Loads and returns the full `CompanionInstanceConfig` and `HostCompanionDefaults` for the given Companion. */
export function useSelectedCompanionConfig(companionId: string | null | undefined) {
  const hostStore = useHostStore();
  const t = useT();
  const hostDefaults = useHostTree((s) => {
    const directory = hostStore.directory;
    if (!companionId || !directory?.hostState || !companionId.includes("~")) return s.companionDefaults;
    const source = s.hostSources?.find((item) => companionId.startsWith(`${item.reference}~`));
    return source ? (directory.hostState(source.key)?.companionDefaults ?? null) : null;
  });
  const config = useSyncExternalStore(
    useCallback(
      (l) => {
        if (!companionId) return () => {};
        return hostStore.subscribeCompanion
          ? hostStore.subscribeCompanion(companionId, l, false)
          : hostStore.subscribe(l);
      },
      [hostStore, companionId],
    ),
    useCallback(
      () => (companionId ? (hostStore.getState().companionConfigs?.[companionId] ?? null) : null),
      [hostStore, companionId],
    ),
    useCallback(
      () => (companionId ? (hostStore.getState().companionConfigs?.[companionId] ?? null) : null),
      [hostStore, companionId],
    ),
  );

  const request = useRef(0);
  const [pendingRequest, setPendingRequest] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(
    async (force = false) => {
      if (!companionId) return null;
      const seq = ++request.current;
      const hasCached = Boolean(hostStore.getState().companionConfigs?.[companionId]);
      setPendingRequest(hasCached ? null : seq);
      setError(null);
      try {
        const res = await runDedupedLoad(
          hostStore,
          `config:${companionId}`,
          hasCached ? COMPANION_CONFIG_TTL_MS : 0,
          async () => (await hostStore.loadCompanionConfig?.(companionId)) ?? null,
          force,
        );
        const loaded = res ?? hostStore.getState().companionConfigs?.[companionId] ?? null;
        if (seq === request.current && !loaded) setError(t("err.hostResourceMissing"));
        return loaded;
      } catch (err) {
        if (seq === request.current) setError(formatUserError(err, t));
        return null;
      } finally {
        if (seq === request.current) setPendingRequest(null);
      }
    },
    [hostStore, companionId, t],
  );

  useEffect(() => {
    if (!companionId) return;
    void refresh(false);
    return () => {
      request.current++;
    };
  }, [companionId, refresh]);

  return {
    config,
    hostDefaults,
    loading: pendingRequest !== null,
    pendingRequest,
    error,
    refresh: () => refresh(true),
  };
}

/** Prepare one likely phone conversation without mounting a reader or changing the selection. */
export async function prepareCompanionInbox(
  host: HostStore,
  selected: CompanionRef | null,
  shouldFetch?: () => boolean,
) {
  const state = host.getState();
  const list = state.allCompanions ?? state.companions ?? EMPTY_COMPANIONS;
  const candidate =
    (selected && list.find((item) => sameCompanionRef(item, selected))) ??
    (list.length === 1 ? list[0] : list.find((item) => item.isPrimary && item.pinned));
  if (!candidate || candidate.status === "archived") return;
  const { companionId, hostId } = candidate;
  // Never replace a live, filtered, paged or recovering window on speculation.
  const hasWindow = () =>
    host.getCompanionConversation?.(companionId) ?? host.getState().companionConversations?.[companionId];
  if (hasWindow()) return;
  const scope = host.scopeForResource?.(companionId);
  // Speculation can wait for IndexedDB even on a busy phone. An actual tap
  // can still join this read with the SDK's shorter foreground deadline.
  await host.loadCompanionMessages?.(companionId, { cacheOnly: true });
  if (!shouldFetch?.() || hasWindow() || globalThis.navigator?.onLine === false) return;
  const current = host.getState();
  const active = host.scopeForResource?.(companionId);
  if ((scope && cacheScopeKey(scope)) !== (active && cacheScopeKey(active))) return;
  const source = current.hostSources?.find((s) => (s.host?.id ?? s.key) === hostId);
  if (
    (current.hostSources?.length && !source?.enabled) ||
    (source?.connection ?? current.connection) !== "live" ||
    !(current.allCompanions ?? current.companions)?.some(
      (item) => item.status !== "archived" && sameCompanionRef(item, candidate),
    ) ||
    loadCompanionSavedScrollAnchor(companionId)?.atBottom === false
  )
    return;
  await prefetchCompanionTalk(host, companionId, "hover");
}

/** Navigation and the mounted reader share the same freshness check and SDK read. */
export function openCompanionMessages(host: HostStore, companionId: string, matterId?: string | null) {
  const current = host.getCompanionConversation?.(companionId) ?? host.getState().companionConversations?.[companionId];
  const fresh =
    current?.status === "ready" &&
    !current.cached &&
    !current.error &&
    (current.matterId ?? null) === (matterId ?? null);
  if (fresh && hasFreshCompanionMessagePrefetch(current)) {
    return Promise.resolve();
  }
  return runDedupedLoad(
    host,
    `messages:${companionId}:${matterId ?? ""}`,
    COMPANION_MESSAGES_TTL_MS,
    async () => {
      const saved = loadCompanionSavedScrollAnchor(companionId);
      await host.loadCompanionMessages?.(companionId, {
        ...(matterId !== undefined ? { matterId } : {}),
        ...(saved && !saved.atBottom && saved.seq !== null ? { limit: 50 } : {}),
      });
    },
    // A → B → A may still have a cancelled A promise. Only the store can
    // determine whether an in-flight read still owns this window.
    !fresh,
  );
}

/** Granular Companion stream hook: virtualized public messages, phase bar, Outbox, local draft, and silent reconnect state. */
export function useCompanionStream(
  companionId: string | null | undefined,
  matterId?: string | null,
  options?: { includeDraft?: boolean },
) {
  const includeDraft = options?.includeDraft ?? true;
  const hostStore = useHostStore();
  const hidden = useTabHidden();
  const disconnectNoticeVisible = useHostTree((s) => Boolean(s.disconnectNoticeVisible));
  const silentReconnectGrace = useHostTree((s) => Boolean(s.silentReconnectGrace));

  const subscribe = useCallback(
    (l: () => void) => {
      if (!companionId || hidden) return () => {};
      if (hostStore.subscribeCompanion) return hostStore.subscribeCompanion(companionId, l);
      return hostStore.subscribe(l);
    },
    [hidden, hostStore, companionId],
  );

  const snapshot: CompanionConversationState | undefined = useSyncExternalStore(
    subscribe,
    useCallback(
      () =>
        companionId
          ? (hostStore.getCompanionConversation?.(companionId) ??
            hostStore.getState().companionConversations?.[companionId])
          : undefined,
      [hostStore, companionId],
    ),
    useCallback(
      () =>
        companionId
          ? (hostStore.getCompanionConversation?.(companionId) ??
            hostStore.getState().companionConversations?.[companionId])
          : undefined,
      [hostStore, companionId],
    ),
  );

  // The selection can change one render before the store starts the next read.
  const conv = (snapshot?.matterId ?? null) === (matterId ?? null) ? snapshot : undefined;
  const outbox: readonly CompanionOutboxItem[] = useSyncExternalStore(
    subscribe,
    useCallback(
      () => (companionId ? (hostStore.getState().companionOutbox?.[companionId] ?? EMPTY_OUTBOX) : EMPTY_OUTBOX),
      [hostStore, companionId],
    ),
    useCallback(
      () => (companionId ? (hostStore.getState().companionOutbox?.[companionId] ?? EMPTY_OUTBOX) : EMPTY_OUTBOX),
      [hostStore, companionId],
    ),
  );

  const draft: CompanionLocalDraft | null = useSyncExternalStore(
    subscribe,
    useCallback(
      () => (includeDraft && companionId ? (hostStore.getState().companionDrafts?.[companionId] ?? null) : null),
      [hostStore, includeDraft, companionId],
    ),
    useCallback(
      () => (includeDraft && companionId ? (hostStore.getState().companionDrafts?.[companionId] ?? null) : null),
      [hostStore, includeDraft, companionId],
    ),
  );

  useEffect(() => {
    if (!companionId || hidden) return;
    void openCompanionMessages(hostStore, companionId, matterId);
  }, [hidden, hostStore, matterId, companionId]);

  const pendingDraft = useRef<{ timer: ReturnType<typeof setTimeout>; save: () => void } | null>(null);
  const flushDraft = useCallback(() => {
    const pending = pendingDraft.current;
    if (!pending) return;
    pendingDraft.current = null;
    clearTimeout(pending.timer);
    pending.save();
  }, []);
  useEffect(() => {
    if (!companionId || hidden) return;
    // A page can be frozen without React unmounting the conversation.
    const onVisibilityChange = () => {
      if (document.hidden) flushDraft();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", flushDraft);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", flushDraft);
      flushDraft();
    };
  }, [companionId, hidden, flushDraft]);

  const loadOlder = useCallback(
    async (limit?: number) => {
      if (!companionId) return;
      await hostStore.loadOlderCompanionMessages?.(companionId, limit);
    },
    [hostStore, companionId],
  );

  const loadNewer = useCallback(
    async (limit?: number) => {
      if (!companionId) return;
      await hostStore.loadNewerCompanionMessages?.(companionId, limit);
    },
    [hostStore, companionId],
  );

  const reload = useCallback(
    async (forceTail = true) => {
      if (!companionId) return;
      await runDedupedLoad(
        hostStore,
        `messages:${companionId}:${matterId ?? ""}`,
        0,
        async () =>
          hostStore.loadCompanionMessages?.(companionId, {
            forceTail,
            ...(matterId !== undefined ? { matterId } : {}),
          }),
        true,
      );
    },
    [hostStore, matterId, companionId],
  );

  const setScrollAnchorSeq = useCallback(
    (seq: number | null) => {
      if (!companionId) return;
      hostStore.setCompanionScrollAnchor?.(companionId, seq);
    },
    [hostStore, companionId],
  );

  const scrollAnchorSeq = companionId && conv ? (hostStore.getCompanionScrollAnchor?.(companionId) ?? null) : null;

  const setDraft = useCallback(
    (text: string, opts?: { matterId?: string | null; mode?: "queue" | "steer"; immediate?: boolean }) => {
      if (!companionId) return;
      if (pendingDraft.current) clearTimeout(pendingDraft.current.timer);
      pendingDraft.current = null;
      const save = () => {
        void hostStore.saveCompanionDraft?.(companionId, {
          text,
          matterId: opts?.matterId !== undefined ? opts.matterId : (matterId ?? null),
          mode: opts?.mode ?? "queue",
        });
      };
      if (opts?.immediate) save();
      else pendingDraft.current = { save, timer: setTimeout(flushDraft, 250) };
    },
    [hostStore, matterId, companionId, flushDraft],
  );

  const clearDraft = useCallback(async () => {
    if (!companionId) return;
    if (pendingDraft.current) clearTimeout(pendingDraft.current.timer);
    pendingDraft.current = null;
    await hostStore.clearCompanionDraft?.(companionId);
  }, [hostStore, companionId]);

  const sendMessage = useCallback(
    async (
      input: Omit<CommandInput<"companion.send">, "companionId">,
      commandId?: string,
      upload?: CompanionUpload,
    ): Promise<CompanionOutboxItem | null> => {
      if (!companionId) return null;
      return hostStore.sendCompanionOutbox
        ? hostStore.sendCompanionOutbox(companionId, input, commandId, upload)
        : runCommand(
            hostStore,
            "companion.send",
            { companionId, ...input, ...(upload ? { attachments: await upload.prepare() } : {}) },
            commandId,
          ).then(() => null);
    },
    [hostStore, companionId],
  );

  const answerChoice = useCallback(
    async (messageId: string, choiceId: string, note?: string): Promise<CommandOutcome> => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.choice.answer", {
        companionId,
        messageId,
        choiceId,
        ...(note ? { note } : {}),
      });
    },
    [hostStore, companionId],
  );

  const cancelTurn = useCallback(
    async (turnId?: string, opts?: { withdrawMessage?: boolean }): Promise<CommandOutcome> => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      const resolvedTurnId =
        turnId ?? foregroundCompanionTurn(hostStore.getState().companionTurns?.[companionId] ?? EMPTY_TURNS)?.turnId;
      if (!resolvedTurnId)
        return { receipt: null, error: companionLocalMsg("companion.err.noActiveTurn"), transportUnknown: false };
      return runCommand(hostStore, "companion.turn.cancel", {
        companionId,
        turnId: resolvedTurnId,
        ...(opts?.withdrawMessage ? { withdrawMessage: true } : {}),
      });
    },
    [hostStore, companionId],
  );

  const retryTurn = useCallback(
    async (turnId: string): Promise<CommandOutcome> => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.turn.retry", { companionId, turnId });
    },
    [hostStore, companionId],
  );

  const checkTurn = useCallback(
    async (turnId: string): Promise<CommandOutcome> => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.turn.check", { companionId, turnId });
    },
    [hostStore, companionId],
  );

  const answerPermission = useCallback(
    async (turnId: string, requestId: string, decision: "allow" | "allow_always" | "deny"): Promise<CommandOutcome> => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.permission.answer", { companionId, turnId, requestId, decision });
    },
    [hostStore, companionId],
  );

  const markRead = useCallback(
    async (lastReadSeq: number): Promise<CommandOutcome> => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.markRead", { companionId, lastReadSeq });
    },
    [hostStore, companionId],
  );

  const reconcileOutbox = useCallback(
    async (commandId?: string) => {
      if (!companionId) return [];
      return (await hostStore.reconcileCompanionOutbox?.(companionId, commandId)) ?? [];
    },
    [hostStore, companionId],
  );

  const retryOutbox = useCallback(
    async (commandId: string) => {
      if (!companionId) return null;
      return (await hostStore.retryCompanionOutboxItem?.(companionId, commandId, { resubmitRejected: true })) ?? null;
    },
    [hostStore, companionId],
  );

  const dismissOutbox = useCallback(
    async (commandId: string) => {
      if (!companionId) return;
      await hostStore.dismissCompanionOutboxItem?.(companionId, commandId);
    },
    [hostStore, companionId],
  );

  const messages = useMemo(() => {
    const raw = conv?.messages ?? EMPTY_MESSAGES;
    if (!matterId) return raw;
    return raw.filter((m) => m.matterId === matterId);
  }, [conv?.messages, matterId]);

  const visibleOutbox = useMemo(
    () => (matterId ? outbox.filter((item) => item.payload.matterId === matterId) : outbox),
    [matterId, outbox],
  );

  return {
    messages,
    status: conv?.status ?? "loading",
    error: conv?.error ?? null,
    cached: conv?.cached ?? false,
    hasOlder: conv?.hasMore ?? false,
    hasMore: conv?.hasMore ?? false,
    hasNewer: conv?.hasNewer ?? false,
    loadingOlder: conv?.loadingOlder ?? false,
    loadingNewer: conv?.loadingNewer ?? false,
    loadOlder,
    loadNewer,
    reload,
    scrollAnchorSeq,
    setScrollAnchorSeq,
    outbox: visibleOutbox,
    draft,
    setDraft,
    flushDraft,
    clearDraft,
    sendMessage,
    answerChoice,
    cancelTurn,
    retryTurn,
    checkTurn,
    answerPermission,
    markRead,
    reconcileOutbox,
    retryOutbox,
    dismissOutbox,
    disconnectNoticeVisible,
    silentReconnectGrace,
  };
}

const NOOP_COMPANION_UNSUB = () => {};

function subscribeCompanionOrNoop(
  hostStore: ReturnType<typeof useHostStore>,
  companionId: string | null | undefined,
  l: () => void,
  enabled = true,
) {
  if (!enabled || !companionId) return NOOP_COMPANION_UNSUB;
  return hostStore.subscribeCompanion ? hostStore.subscribeCompanion(companionId, l, false) : hostStore.subscribe(l);
}

/** Narrow local draft subscription for CompanionComposer so typing never re-renders CompanionTalkView or CompanionStream. */
export function useCompanionDraft(companionId: string | null | undefined, enabled = true): CompanionLocalDraft | null {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const subscribe = useCallback(
    (l: () => void) =>
      subscribeCompanionOrNoop(
        hostStore,
        companionId,
        l,
        enabled && (!tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork")),
      ),
    [enabled, hostStore, companionId, tabHidden],
  );
  const read = useCallback(
    () => (enabled && companionId ? (hostStore.getState().companionDrafts?.[companionId] ?? null) : null),
    [enabled, hostStore, companionId],
  );
  return useSyncExternalStore(subscribe, read, read);
}

const EMPTY_PENDING_QUESTIONS: readonly CompanionPublicMessage[] = [];

function isUnansweredQuestion(m: CompanionPublicMessage): boolean {
  return m.role === "companion" && m.intent === "question" && m.choices.length > 0 && !m.choices.some((c) => c.chosen);
}

/**
 * Lightweight selector for unanswered Companion questions (used by CompanionPanel without subscribing to
 * streaming message deltas, phase ticks, outbox, or draft edits).
 */
export function useCompanionPendingQuestions(companionId: string | null | undefined) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const prevRef = useRef<readonly CompanionPublicMessage[]>(EMPTY_PENDING_QUESTIONS);

  const subscribe = useCallback(
    (l: () => void) =>
      subscribeCompanionOrNoop(
        hostStore,
        companionId,
        l,
        !tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork"),
      ),
    [hostStore, companionId, tabHidden],
  );
  const read = useCallback((): readonly CompanionPublicMessage[] => {
    if (!companionId) return EMPTY_PENDING_QUESTIONS;
    const conv =
      hostStore.getCompanionConversation?.(companionId) ?? hostStore.getState().companionConversations?.[companionId];
    const msgs = conv?.messages;
    if (!msgs || msgs.length === 0) {
      prevRef.current = EMPTY_PENDING_QUESTIONS;
      return EMPTY_PENDING_QUESTIONS;
    }
    const next = msgs.filter(isUnansweredQuestion);
    const prev = prevRef.current;
    if (next.length === 0) {
      prevRef.current = EMPTY_PENDING_QUESTIONS;
      return EMPTY_PENDING_QUESTIONS;
    }
    if (next.length === prev.length && next.every((m, idx) => m === prev[idx])) {
      return prev;
    }
    prevRef.current = next;
    return next;
  }, [hostStore, companionId]);

  const questions = useSyncExternalStore(subscribe, read, read);

  const answerChoice = useCallback(
    async (messageId: string, choiceId: string, note?: string): Promise<CommandOutcome> => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.choice.answer", {
        companionId,
        messageId,
        choiceId,
        ...(note ? { note } : {}),
      });
    },
    [hostStore, companionId],
  );

  return { questions, answerChoice };
}

/** Keep Host diagnostic text out of common matter and assignment failures. */
export function companionWorkError(t: T, result: CommandOutcome) {
  if (result.transportUnknown || result.receipt?.error?.code === "outcome_unknown") return t("err.outcomeUnknown");
  switch (result.receipt?.error?.code) {
    case "slot_limit":
      return t("companion.worker.full");
    case "invalid_state":
      return t("companion.worker.unavailable");
    case "workspace_unavailable":
      return t("companion.dir.unavailableTitle");
    case "archived":
    case "not_found":
      return t("err.notFound");
    case "forbidden":
      return t("err.forbidden");
    default:
      return result.error;
  }
}

/** Quick actions have no dialog to keep open when a command is rejected. */
export function useCompanionWorkFeedback() {
  const api = useShell();
  const t = useT();
  return (result: CommandOutcome) => {
    const message = companionWorkError(t, result);
    if (message) api.overlays.toast(message, { kind: "err" });
  };
}

/** Companion Matters hook (`active`, `blocked`, `resolved`, `archived`) + CRUD commands. */
export function useCompanionMatters(companionId: string | null | undefined, { visible = false } = {}) {
  const hostStore = useHostStore();
  const t = useT();
  const tier = useFormTier();
  const tabHidden = useTabHidden();
  const dest = useUi((s) => s.dest);
  const companionView = useUi((s) => s.companionView);
  const primary = useHostTree((s) => s.primaryCompanionId);
  const companionActiveMatterSlug = useUi((s) => {
    if (!companionId) return null;
    const targets = s.companionTalkTargets;
    return targets[companionId] !== undefined
      ? targets[companionId]
      : companionId === primary
        ? (targets["-"] ?? null)
        : null;
  });
  const inspectorVisible = useUi((s) => {
    const open = tier === "mobile" || tier === "medium-sheet" ? s.rightSheet : s.right;
    const tab = s.rtab.companion ?? "overview";
    return open && (tab === "work" || tab === "overview" || tab === "activity");
  });
  const connection = useHostTree((s) => {
    if (!companionId || !s.hostSources?.length) return s.connection;
    const owner = (s.allCompanions ?? s.companions).find((c) => c.companionId === companionId);
    return (
      s.hostSources.find((source) => (source.host?.id ?? source.key) === owner?.hostId)?.connection ?? s.connection
    );
  });
  const cached = useSyncExternalStore(
    useCallback(
      (l) =>
        subscribeCompanionOrNoop(
          hostStore,
          companionId,
          l,
          !tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork"),
        ),
      [hostStore, companionId, tabHidden],
    ),
    useCallback(
      () => (companionId ? hostStore.getState().companionMatters?.[companionId] : undefined),
      [hostStore, companionId],
    ),
    useCallback(
      () => (companionId ? hostStore.getState().companionMatters?.[companionId] : undefined),
      [hostStore, companionId],
    ),
  );

  // An empty snapshot is a successful read. A missing snapshot is still unknown.
  const matters = cached ?? EMPTY_MATTERS;
  const [failure, setFailure] = useState<{ id: string; message: string } | null>(null);
  const request = useRef(0);
  const loadMatters = useCallback(
    async (mode: "auto" | "reconnect" | "refresh") => {
      if (!companionId) return [];
      const seq = ++request.current;
      setFailure(null);
      try {
        const hasCached = hostStore.getState().companionMatters?.[companionId] !== undefined;
        const result = await runDedupedLoad(
          hostStore,
          `matters:${companionId}`,
          hasCached && mode === "auto" ? COMPANION_MATTERS_TTL_MS : 0,
          async () => {
            if (!hostStore.loadCompanionMatters || !hostStore.client.companion)
              throw new Error(t("err.hostDisconnected"));
            return hostStore.loadCompanionMatters(companionId);
          },
          // An explicit refresh may follow a mutation. Reconnects still share a single read.
          mode === "refresh",
        );
        if (result) return result;
      } catch (err) {
        if (seq === request.current) setFailure({ id: companionId, message: formatUserError(err, t) });
      }
      return hostStore.getState().companionMatters?.[companionId] ?? [];
    },
    [hostStore, companionId, t],
  );
  const refresh = useCallback(() => loadMatters("refresh"), [loadMatters]);
  const shouldAutoFetch =
    !!companionId &&
    !tabHidden &&
    (visible ||
      (dest === "companion" && (companionView !== "talk" || companionActiveMatterSlug !== null || inspectorVisible)));

  const reconnect = useRef(false);
  useEffect(() => {
    if (connection !== "live") {
      reconnect.current = true;
      return;
    }
    if (!shouldAutoFetch) return;
    void loadMatters(reconnect.current ? "reconnect" : "auto");
    reconnect.current = false;
    return () => {
      request.current++;
    };
  }, [loadMatters, connection, shouldAutoFetch]);

  const error =
    connection === "unauthorized"
      ? t("err.unauthorized")
      : connection === "reconnecting"
        ? t("err.hostDisconnected")
        : failure?.id === companionId
          ? (failure?.message ?? null)
          : null;

  const activeMatters = useMemo(() => matters.filter((m) => m.status !== "archived"), [matters]);
  const archivedMatters = useMemo(() => matters.filter((m) => m.status === "archived"), [matters]);

  const createMatter = useCallback(
    async (input: Omit<CommandInput<"companion.matter.create">, "companionId">, commandId?: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.matter.create", { companionId, ...input }, commandId);
    },
    [hostStore, companionId],
  );

  const updateMatter = useCallback(
    async (matterId: string, patch: Omit<CommandInput<"companion.matter.update">, "companionId" | "matterId">) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.matter.update", { companionId, matterId, ...patch });
    },
    [hostStore, companionId],
  );

  const resolveMatter = useCallback(
    async (matterId: string, summary?: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.matter.resolve", {
        companionId,
        matterId,
        ...(summary ? { summary } : {}),
      });
    },
    [hostStore, companionId],
  );

  const archiveMatter = useCallback(
    async (matterId: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.matter.archive", { companionId, matterId });
    },
    [hostStore, companionId],
  );

  return {
    matters,
    hasData: cached !== undefined,
    loading: shouldAutoFetch && cached === undefined && !error,
    error,
    activeMatters,
    companionActiveMatterSlug,
    archivedMatters,
    refresh,
    createMatter,
    updateMatter,
    resolveMatter,
    archiveMatter,
  };
}

/** Companion Workers hook + start/send/stop/archive commands. */
export function useCompanionWorkers(companionId: string | null | undefined) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const workers = useSyncExternalStore(
    useCallback(
      (l) =>
        subscribeCompanionOrNoop(
          hostStore,
          companionId,
          l,
          !tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork"),
        ),
      [hostStore, companionId, tabHidden],
    ),
    useCallback(
      () => (companionId ? (hostStore.getState().companionWorkers?.[companionId] ?? EMPTY_WORKERS) : EMPTY_WORKERS),
      [hostStore, companionId],
    ),
    useCallback(
      () => (companionId ? (hostStore.getState().companionWorkers?.[companionId] ?? EMPTY_WORKERS) : EMPTY_WORKERS),
      [hostStore, companionId],
    ),
  );

  const t = useT();
  const [readError, setReadError] = useState<{ id: string; message: string } | null>(null);
  const readRequest = useRef(0);
  const loadWorkers = useCallback(
    async (force = false) => {
      if (!companionId) return [];
      const request = ++readRequest.current;
      setReadError(null);
      const cached = hostStore.getState().companionWorkers?.[companionId];
      try {
        return (
          (await runDedupedLoad(
            hostStore,
            `workers:${companionId}`,
            cached ? COMPANION_WORKERS_TTL_MS : 0,
            async () => hostStore.loadCompanionWorkers?.(companionId),
            force,
          )) ??
          cached ??
          []
        );
      } catch (err) {
        if (request === readRequest.current) setReadError({ id: companionId, message: formatUserError(err, t) });
        return cached ?? [];
      }
    },
    [hostStore, companionId, t],
  );
  const refresh = useCallback(() => loadWorkers(true), [loadWorkers]);

  useEffect(() => {
    if (!companionId || tabHidden) return;
    // Keep the last projection usable while the Host is unreachable.
    void loadWorkers();
  }, [companionId, loadWorkers, tabHidden]);

  const activeWorkers = useMemo(
    () => workers.filter((w) => w.status === "queued" || w.status === "running"),
    [workers],
  );

  const startWorker = useCallback(
    async (input: Omit<CommandInput<"companion.worker.start">, "companionId">, commandId?: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      const result = await runCommand(hostStore, "companion.worker.start", { companionId, ...input }, commandId);
      const workerId = result.receipt?.result?.workerId;
      if (workerId && !hostStore.getState().companionWorkers?.[companionId]?.some((w) => w.workerId === workerId)) {
        // The command receipt can arrive ahead of the event stream.
        void refresh().catch(() => {});
      }
      return result;
    },
    [hostStore, companionId, refresh],
  );

  const sendWorker = useCallback(
    async (workerId: string, text: string, commandId?: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.worker.send", { companionId, workerId, text }, commandId);
    },
    [hostStore, companionId],
  );

  const stopWorker = useCallback(
    async (workerId: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.worker.stop", { companionId, workerId });
    },
    [hostStore, companionId],
  );

  const archiveWorker = useCallback(
    async (workerId: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.worker.archive", { companionId, workerId });
    },
    [hostStore, companionId],
  );

  return {
    workers,
    hasData: workers !== EMPTY_WORKERS,
    error: readError && readError.id === companionId ? readError.message : null,
    activeWorkers,
    refresh,
    startWorker,
    sendWorker,
    stopWorker,
    archiveWorker,
  };
}

/** Companion Delegations hook (`local`, `peer_direct`, `client_relay`, `reply`, `cancel`, `targets`). */
export function useCompanionDelegations(companionId: string | null | undefined, { chooseTarget = false } = {}) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const delegations = useSyncExternalStore(
    useCallback(
      (l) =>
        subscribeCompanionOrNoop(
          hostStore,
          companionId,
          l,
          !tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork"),
        ),
      [hostStore, companionId, tabHidden],
    ),
    useCallback(
      () =>
        companionId
          ? (hostStore.getState().companionDelegations?.[companionId] ?? EMPTY_DELEGATIONS)
          : EMPTY_DELEGATIONS,
      [hostStore, companionId],
    ),
    useCallback(
      () =>
        companionId
          ? (hostStore.getState().companionDelegations?.[companionId] ?? EMPTY_DELEGATIONS)
          : EMPTY_DELEGATIONS,
      [hostStore, companionId],
    ),
  );

  const [targets, setTargets] = useState<CompanionDelegationTarget[]>([]);
  const [targetState, setTargetState] = useState<"loading" | "ready" | "error">("loading");
  const targetRequest = useRef(0);

  const [readError, setReadError] = useState<{ id: string; message: string } | null>(null);
  const readRequest = useRef(0);
  const t = useT();
  const loadDelegations = useCallback(
    async (manual: boolean) => {
      if (!companionId) return [];
      const request = ++readRequest.current;
      setReadError(null);
      try {
        const cached = hostStore.getState().companionDelegations?.[companionId];
        const result = await runDedupedLoad(
          hostStore,
          `delegations:${companionId}`,
          !manual && cached ? COMPANION_DELEGATIONS_TTL_MS : 0,
          async () => {
            if (!hostStore.loadCompanionDelegations || !hostStore.client.companion)
              throw new Error(t("err.hostDisconnected"));
            return hostStore.loadCompanionDelegations(companionId);
          },
        );
        if (result) return result;
      } catch (err) {
        if (request === readRequest.current) setReadError({ id: companionId, message: formatUserError(err, t) });
      }
      return hostStore.getState().companionDelegations?.[companionId] ?? [];
    },
    [hostStore, companionId, t],
  );
  const refresh = useCallback(() => loadDelegations(true), [loadDelegations]);

  const refreshTargets = useCallback(async () => {
    const ticket = ++targetRequest.current;
    setTargetState("loading");
    const state = hostStore.getState();
    const origin = (state.allCompanions ?? state.companions).find((c) => c.companionId === companionId);
    try {
      if (!hostStore.client.companion || !origin) {
        setTargetState("error");
        return;
      }
      const list = await hostStore.client.companion.delegationTargets(origin.hostId);
      if (targetRequest.current !== ticket) return;
      setTargets(list);
      setTargetState("ready");
    } catch {
      if (targetRequest.current === ticket) setTargetState("error");
    }
  }, [companionId, hostStore]);

  useEffect(() => {
    if (!companionId || tabHidden || chooseTarget) return;
    void loadDelegations(false);
  }, [chooseTarget, companionId, loadDelegations, tabHidden]);

  const hasRemoteDelegation = delegations.some((d) => d.transportMode !== "local");
  const fetchedTargetsForRef = useRef<string | null>(null);
  useEffect(() => {
    if (
      !companionId ||
      tabHidden ||
      (!chooseTarget && !hasRemoteDelegation) ||
      fetchedTargetsForRef.current === companionId
    )
      return;
    fetchedTargetsForRef.current = companionId;
    void refreshTargets();
  }, [chooseTarget, companionId, hasRemoteDelegation, refreshTargets, tabHidden]);

  const startDelegation = useCallback(
    async (input: Omit<CommandInput<"companion.delegate.start">, "fromCompanionId">, commandId?: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.delegate.start", { fromCompanionId: companionId, ...input }, commandId);
    },
    [hostStore, companionId],
  );

  const replyDelegation = useCallback(
    async (delegationId: string, text: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.delegate.reply", { companionId, delegationId, text });
    },
    [hostStore, companionId],
  );

  const cancelDelegation = useCallback(
    async (delegationId: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.delegate.cancel", { companionId, delegationId });
    },
    [hostStore, companionId],
  );

  return {
    delegations,
    hasData: delegations !== EMPTY_DELEGATIONS,
    error: readError?.id === companionId ? readError?.message : null,
    targets,
    targetState,
    refresh,
    refreshTargets,
    startDelegation,
    replyDelegation,
    cancelDelegation,
  };
}

/** Companion Turns hook for L2 Run Inspector & cancellation. */
export function useCompanionTurns(companionId: string | null | undefined, limit = 40) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const turns = useSyncExternalStore(
    useCallback(
      (l) =>
        subscribeCompanionOrNoop(
          hostStore,
          companionId,
          l,
          !tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork"),
        ),
      [hostStore, companionId, tabHidden],
    ),
    useCallback(
      () => (companionId ? (hostStore.getState().companionTurns?.[companionId] ?? EMPTY_TURNS) : EMPTY_TURNS),
      [hostStore, companionId],
    ),
    useCallback(
      () => (companionId ? (hostStore.getState().companionTurns?.[companionId] ?? EMPTY_TURNS) : EMPTY_TURNS),
      [hostStore, companionId],
    ),
  );

  const refresh = useCallback(async () => {
    if (!companionId) return [];
    return (await hostStore.loadCompanionTurns?.(companionId, limit)) ?? [];
  }, [hostStore, limit, companionId]);

  useEffect(() => {
    if (!companionId || tabHidden) return;
    // Talk and Overview consume the same live projection. Match the short
    // message freshness window on warm reveals. Manual refresh always reads.
    const cached = hostStore.getState().companionTurns?.[companionId];
    void runDedupedLoad(
      hostStore,
      `turns:${companionId}:${limit}`,
      cached ? COMPANION_MESSAGES_TTL_MS : 0,
      refresh,
    ).catch(() => {
      // Keep the projection usable offline. A failed read never stamps freshness.
    });
  }, [companionId, hostStore, limit, refresh, tabHidden]);

  const activeTurn = useMemo(() => foregroundCompanionTurn(turns), [turns]);

  const cancelTurn = useCallback(
    async (turnId?: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      const resolvedTurnId = turnId ?? activeTurn?.turnId;
      if (!resolvedTurnId)
        return { receipt: null, error: companionLocalMsg("companion.err.noActiveTurn"), transportUnknown: false };
      return runCommand(hostStore, "companion.turn.cancel", { companionId, turnId: resolvedTurnId });
    },
    [hostStore, companionId, activeTurn],
  );

  return { turns, activeTurn, refresh, cancelTurn };
}

/** Pending native permission requests for a Companion (live SSE + initial snapshot/read). */
export function useCompanionPermissions(companionId: string | null | undefined) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const permissions = useSyncExternalStore(
    useCallback(
      (l) =>
        subscribeCompanionOrNoop(
          hostStore,
          companionId,
          l,
          !tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork"),
        ),
      [hostStore, companionId, tabHidden],
    ),
    useCallback(
      () =>
        companionId
          ? (hostStore.getState().companionPermissions?.[companionId] ?? EMPTY_PERMISSIONS)
          : EMPTY_PERMISSIONS,
      [hostStore, companionId],
    ),
    useCallback(
      () =>
        companionId
          ? (hostStore.getState().companionPermissions?.[companionId] ?? EMPTY_PERMISSIONS)
          : EMPTY_PERMISSIONS,
      [hostStore, companionId],
    ),
  );

  const refresh = useCallback(async () => {
    if (!companionId) return EMPTY_PERMISSIONS;
    return (await hostStore.loadCompanionPermissions?.(companionId)) ?? EMPTY_PERMISSIONS;
  }, [hostStore, companionId]);

  useEffect(() => {
    if (!companionId || tabHidden) return;
    // The reconnect snapshot also supplies pending permissions. Keep the
    // current projection when opening a cached conversation offline.
    void refresh().catch(() => {});
  }, [companionId, refresh, tabHidden]);

  const answerPermission = useCallback(
    async (turnId: string, requestId: string, decision: "allow" | "allow_always" | "deny") => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      const outcome = await runCommand(hostStore, "companion.permission.answer", {
        companionId,
        turnId,
        requestId,
        decision,
      });
      if (outcome.transportUnknown || outcome.receipt?.status !== "accepted") {
        // A competing answer or a lost acknowledgement must not replay a decision.
        void refresh().catch(() => {});
      }
      return outcome;
    },
    [hostStore, companionId, refresh],
  );

  return { permissions, refresh, answerPermission };
}

/** Published & shared Companion artifacts index (powers the Files -> Published Artifacts sub-tab). */
export function useCompanionArtifacts(companionId: string | null | undefined) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const [loading, setLoading] = useState(false);

  const artifacts = useSyncExternalStore(
    useCallback(
      (l) =>
        subscribeCompanionOrNoop(
          hostStore,
          companionId,
          l,
          !tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork"),
        ),
      [hostStore, companionId, tabHidden],
    ),
    useCallback(
      () =>
        companionId ? (hostStore.getState().companionArtifacts?.[companionId] ?? EMPTY_ARTIFACTS) : EMPTY_ARTIFACTS,
      [hostStore, companionId],
    ),
    useCallback(
      () =>
        companionId ? (hostStore.getState().companionArtifacts?.[companionId] ?? EMPTY_ARTIFACTS) : EMPTY_ARTIFACTS,
      [hostStore, companionId],
    ),
  );

  const refresh = useCallback(async () => {
    if (!companionId) return EMPTY_ARTIFACTS;
    setLoading(true);
    try {
      return (await hostStore.loadCompanionArtifacts?.(companionId)) ?? EMPTY_ARTIFACTS;
    } finally {
      setLoading(false);
    }
  }, [hostStore, companionId]);

  useEffect(() => {
    if (!companionId || tabHidden) return;
    void refresh();
  }, [companionId, refresh, tabHidden]);

  return { artifacts, loading, refresh };
}

/** Live SSE trace entries streamed for a running Companion turn. */
export function useCompanionLiveTrace(companionId: string | null | undefined, turnId: string | null | undefined) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  return useSyncExternalStore(
    useCallback(
      (l) =>
        subscribeCompanionOrNoop(
          hostStore,
          companionId,
          l,
          !tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork"),
        ),
      [hostStore, companionId, tabHidden],
    ),
    useCallback(
      () => (turnId ? (hostStore.getState().companionLiveTraces?.[turnId] ?? EMPTY_LIVE_TRACE) : EMPTY_LIVE_TRACE),
      [hostStore, turnId],
    ),
    useCallback(
      () => (turnId ? (hostStore.getState().companionLiveTraces?.[turnId] ?? EMPTY_LIVE_TRACE) : EMPTY_LIVE_TRACE),
      [hostStore, turnId],
    ),
  );
}

// A detail pane can sit beside a filtered Talk. Observe its published messages
// without replacing the active matter, pagination cursors or scroll anchor.
export function useCompanionTurnMessages(companionId: string, turnId: string, turn: CompanionTurn | undefined) {
  const host = useHostStore();
  const hidden = useTabHidden();
  const subscribe = useCallback(
    (notify: () => void) => subscribeCompanionOrNoop(host, companionId, notify, !hidden),
    [host, companionId, hidden],
  );
  const read = useCallback(
    () => host.getCompanionConversation?.(companionId) ?? host.getState().companionConversations?.[companionId],
    [host, companionId],
  );
  const conversation = useSyncExternalStore(subscribe, read, read);
  const messages = conversation?.messages ?? EMPTY_MESSAGES;
  const selectReplies = useCallback(
    (items: readonly CompanionPublicMessage[]) =>
      items.filter(
        (message) =>
          message.companionId === companionId &&
          message.turnId === turnId &&
          message.role === "companion" &&
          message.text.trim(),
      ),
    [companionId, turnId],
  );
  const replies = useMemo(() => selectReplies(messages), [messages, selectReplies]);
  const hasTail =
    conversation?.status === "ready" &&
    !conversation.cached &&
    !conversation.hasNewer &&
    !conversation.matterId &&
    (!conversation.hasMore || messages.length >= 50);
  const needsPage =
    !hidden && !hasTail && !replies.length && turn?.publicDelivery !== "silenced" && turn?.publicDelivery !== "missing";
  const client = host.client.companion;
  const fallback = useHostResource(
    host,
    client && needsPage
      ? JSON.stringify(["companion-trace-replies", companionId, turnId, turn?.status, turn?.publicDelivery])
      : null,
    async (signal) => {
      const page = await client?.messages(companionId, { limit: 50, signal });
      return page ? selectReplies(page.messages) : EMPTY_MESSAGES;
    },
    { staleTimeMs: COMPANION_MESSAGES_TTL_MS },
  );
  return replies.length ? replies : (fallback.data ?? EMPTY_MESSAGES);
}

/** L3 `TurnDetailView` paginated private trace reader with server-side `filter`. */
export function useCompanionTurnTrace(
  companionId: string | null | undefined,
  turnId: string | null | undefined,
  options?: { filter?: string; pageSize?: number },
) {
  const hostStore = useHostStore();
  const t = useT();
  const pageSize = options?.pageSize ?? 50;
  const filter = options?.filter ?? "";
  const [entries, setEntries] = useState<Record<string, unknown>[]>([]);
  const [total, setTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [pending, setPending] = useState<"refresh" | "more" | null>(companionId && turnId ? "refresh" : null);
  const request = useRef<AbortController | null>(null);
  const [error, setError] = useState<string | null>(null);
  const offsetRef = useRef(0);

  const fetchPage = useCallback(
    async (reset: boolean) => {
      if (!companionId || !turnId || !hostStore.client.companion) {
        setError(t(!hostStore.client.companion ? "err.hostDisconnected" : "companion.turn.unavailable"));
        setPending(null);
        return null;
      }
      const offset = reset ? 0 : offsetRef.current;
      request.current?.abort();
      const controller = new AbortController();
      request.current = controller;
      const { signal } = controller;
      setPending(reset ? "refresh" : "more");
      setError(null);
      try {
        // Skip a first read superseded during the same commit, including Strict Mode remounts.
        if (reset) {
          await Promise.resolve();
          if (signal.aborted) return null;
        }
        const page: CompanionTurnTracePage = await hostStore.client.companion.turnTrace(companionId, turnId, {
          signal,
          offset,
          limit: pageSize,
          ...(filter.trim() ? { filter: filter.trim() } : {}),
        });
        if (signal.aborted) return null;
        if (page.turnId !== turnId) {
          setError(t("companion.turn.unavailable"));
          return null;
        }
        setEntries((prev) => (reset ? page.entries : [...prev, ...page.entries]));
        offsetRef.current = offset + page.entries.length;
        setTotal(page.total);
        setHasMore(page.hasMore);
        return page;
      } catch (err) {
        if (!signal.aborted) {
          setError(
            err instanceof HostRequestError && (err.status === 404 || err.code === "not_found")
              ? t("companion.turn.unavailable")
              : formatUserError(err, t),
          );
        }
        return null;
      } finally {
        if (!signal.aborted) {
          request.current = null;
          setPending(null);
        }
      }
    },
    [filter, hostStore, pageSize, companionId, turnId, t],
  );

  useEffect(() => {
    offsetRef.current = 0;
    setEntries([]);
    setTotal(0);
    setHasMore(false);
    if (companionId && turnId) {
      void fetchPage(true);
    } else {
      setPending(null);
    }
    return () => request.current?.abort();
  }, [fetchPage, companionId, turnId]);

  const loadMore = useCallback(() => fetchPage(false), [fetchPage]);
  const refresh = useCallback(() => fetchPage(true), [fetchPage]);

  return {
    entries,
    total,
    hasMore,
    loading: pending !== null,
    loadingMore: pending === "more",
    error,
    loadMore,
    refresh,
  };
}

/** Both Memory surfaces share a single SDK read, scoped to the current Companion. */
export function useCompanionMemory({ companionId, hostId, dataEpoch, memoryRevision }: CompanionSummary) {
  const hostStore = useHostStore();
  const t = useT();
  const tabHidden = useTabHidden();
  const cached = useCompanionSlice(companionId, (s) => s.companionHotMemory?.[companionId]?.overview);
  const change = useCompanionSlice(companionId, (s) => s.companionMemoryUpdates?.[companionId]);
  const runs = useCompanionSlice(companionId, (s) => s.companionMemoryRuns?.[companionId]);
  const source = JSON.stringify([hostId, dataEpoch, companionId]);
  const [uncached, setUncached] = useState<{ source: string; data: CompanionMemoryOverview } | null>(null);
  const overview = cached ?? (uncached?.source === source ? uncached.data : null);
  const request = useRef(0);
  const [loading, setLoading] = useState(!overview);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const client = hostStore.client.companion;
    if (!client) {
      setError(t("companion.actionRequiresHost"));
      setLoading(false);
      return;
    }
    const id = ++request.current;
    setLoading(true);
    setError(null);
    try {
      if (hostStore.loadCompanionHotMemory) {
        await hostStore.loadCompanionHotMemory(companionId);
      } else {
        const data = await client.memory(companionId);
        if (id === request.current && data.companionId === companionId) setUncached({ source, data });
      }
    } catch (err) {
      if (id === request.current) setError(formatUserError(err, t));
    } finally {
      if (id === request.current) setLoading(false);
    }
  }, [hostStore, companionId, source, t]);

  const visibleSource = useRef<string | null>(null);
  useEffect(() => {
    const wasVisible = visibleSource.current === source;
    visibleSource.current = tabHidden ? null : source;
    if (tabHidden) return;
    const current = hostStore.getState().companionHotMemory?.[companionId]?.overview;
    // A command refresh can finish before its SSE arrives. Archives are outside the revision.
    if (wasVisible && current?.memoryRevision === memoryRevision && !change?.archiveChanged) return;
    void refresh();
  }, [refresh, tabHidden, source, hostStore, companionId, change, memoryRevision]);

  const files = useMemo(() => {
    if (!overview) return [];
    // The empty core template and its generated links are not memories of their own.
    const core = memoryPreferenceSection(overview.hotContent);
    const coreSummary = core
      ? core.content
          .split("\n")
          .map((line) => extractMemorySummary(line))
          .filter(Boolean)
          .join("\n")
      : extractMemorySummary(overview.hotContent.replace(/^[-*]\s+\[[^\]]+\]\(memory\/[^)]+\).*$/gm, ""));
    return overview.files
      .map((file) => {
        if (file.secretWarning || (file.tier === "hot" && overview.hotSecretWarning)) {
          return {
            ...file,
            title: t("companion.memory.secretWarning"),
            summary: "",
            secretWarning: file.secretWarning || overview.hotSecretWarning,
          };
        }
        if (file.tier === "hot") return { ...file, title: t("companion.memory.tier.hot"), summary: coreSummary };
        return file;
      })
      .filter((file) => file.tier !== "hot" || file.summary || file.secretWarning);
  }, [overview, t]);

  const readMemoryFile = async (relPath: string, signal?: AbortSignal): Promise<CompanionMemoryFileContent | null> =>
    hostStore.client.companion?.memoryFile(companionId, relPath, signal) ?? null;

  async function update<T extends Extract<CommandType, `companion.memory.${string}`>>(
    type: T,
    input: CommandInput<T>,
    onApplied?: (runId: string) => void,
  ): Promise<string | null> {
    const { receipt, error, transportUnknown } = await runCommand(hostStore, type, input);
    if (transportUnknown) return t("err.outcomeUnknown");
    // Older Hosts accepted the command envelope even when they only stored a proposal.
    const status = receipt?.error?.code ?? receipt?.result?.status;
    switch (status) {
      case "needs_confirmation":
        return t("companion.memory.notSaved");
      case "secret_rejected":
      case "blocked_secret":
        return t("companion.memory.secretBlocked");
      case "hot_budget_exceeded":
      case "warm_budget_exceeded":
        return t("companion.memory.tooLong");
      case "invalid_path":
        return t("err.invalidInput");
    }
    if (error) {
      const detail = classifyUserError(receipt?.error ?? error, t);
      return detail.kind === "domain" ? t("companion.memory.updateFailed") : detail.message;
    }
    if (type === "companion.memory.write") {
      if (status === "noop") return null;
      if (status !== "applied") return t("companion.memory.notSaved");
    }
    const runId = type === "companion.memory.rollback" ? receipt?.result?.rollbackRunId : receipt?.result?.runId;
    if (runId) onApplied?.(runId);
    const current = hostStore.getState().companionHotMemory?.[companionId]?.overview;
    if (!runId || !current?.recentRuns.some((run) => run.runId === runId)) await refresh();
    return null;
  }

  return {
    overview,
    files,
    snapshots: (runs ?? overview?.recentRuns ?? EMPTY_MEMORY_RUNS).filter(
      (run) => run.status === "applied" && run.snapshotId,
    ),
    loading,
    error,
    refresh,
    readMemoryFile,
    writeMemory: (input: Omit<CommandInput<"companion.memory.write">, "companionId">) =>
      update("companion.memory.write", { ...input, companionId }),
    pinMemory: (relPath: string, pinned: boolean) => update("companion.memory.pin", { companionId, relPath, pinned }),
    archiveMemory: (relPath: string) => update("companion.memory.archive", { companionId, relPath }),
    deleteMemory: (relPath: string, onApplied?: (runId: string) => void) =>
      update("companion.memory.delete", { companionId, relPath }, onApplied),
    organizeMemory: (mode: "sweep" | "extract") =>
      update("companion.memory.organize", { companionId, mode, force: mode === "extract" }),
    rollbackMemoryRun: (runId: string) => update("companion.memory.rollback", { companionId, runId }),
  };
}

/** Triggers, TriggerRun anti-storm audit log, dry-run preview, test & public hook rotation. */
export function useCompanionTriggers(companionId: string | null | undefined, load = true) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const subscribe = useCallback(
    (l: () => void) =>
      subscribeCompanionOrNoop(
        hostStore,
        companionId,
        l,
        !tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork"),
      ),
    [hostStore, companionId, tabHidden],
  );

  const triggers = useSyncExternalStore(
    subscribe,
    useCallback(
      () => (companionId ? (hostStore.getState().companionTriggers?.[companionId] ?? EMPTY_TRIGGERS) : EMPTY_TRIGGERS),
      [hostStore, companionId],
    ),
    useCallback(
      () => (companionId ? (hostStore.getState().companionTriggers?.[companionId] ?? EMPTY_TRIGGERS) : EMPTY_TRIGGERS),
      [hostStore, companionId],
    ),
  );

  const runs = useSyncExternalStore(
    subscribe,
    useCallback(
      () =>
        companionId
          ? (hostStore.getState().companionTriggerRuns?.[companionId] ?? EMPTY_TRIGGER_RUNS)
          : EMPTY_TRIGGER_RUNS,
      [hostStore, companionId],
    ),
    useCallback(
      () =>
        companionId
          ? (hostStore.getState().companionTriggerRuns?.[companionId] ?? EMPTY_TRIGGER_RUNS)
          : EMPTY_TRIGGER_RUNS,
      [hostStore, companionId],
    ),
  );

  const [readError, setReadError] = useState<string | null>(null);
  const refresh = useCallback(async () => {
    if (!companionId) return;
    setReadError(null);
    try {
      await Promise.all([
        hostStore.loadCompanionTriggers?.(companionId),
        hostStore.loadCompanionTriggerRuns?.(companionId, { limit: 100 }),
      ]);
    } catch (err) {
      setReadError(formatUserError(err));
    }
  }, [hostStore, companionId]);

  const refreshRuns = useCallback(async () => {
    if (!companionId) return;
    try {
      // The projection is keyed by Companion, never replace it with just one rule's history.
      await hostStore.loadCompanionTriggerRuns?.(companionId, { limit: 100 });
    } catch (err) {
      setReadError(formatUserError(err));
    }
  }, [hostStore, companionId]);

  useEffect(() => {
    if (!load || !companionId || tabHidden) return;
    void refresh();
  }, [companionId, refresh, tabHidden, load]);

  const upsertTrigger = useCallback(
    async (trigger: CompanionTriggerRuleInput) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.trigger.upsert", { companionId, trigger });
    },
    [hostStore, companionId],
  );

  const enableTrigger = useCallback(
    async (triggerId: string, enabled: boolean) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      return runCommand(hostStore, "companion.trigger.enable", { companionId, triggerId, enabled });
    },
    [hostStore, companionId],
  );

  const removeTrigger = useCallback(
    async (triggerId: string) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      const res = await runCommand(hostStore, "companion.trigger.remove", { companionId, triggerId });
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, companionId, refresh],
  );

  const testTrigger = useCallback(
    async (triggerId: string, payload?: Record<string, unknown>) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      const res = await runCommand(hostStore, "companion.trigger.test", {
        companionId,
        triggerId,
        ...(payload ? { payload } : {}),
      });
      if (!res.error) void refreshRuns();
      return res;
    },
    [hostStore, companionId, refreshRuns],
  );

  const previewTrigger = useCallback(
    async (
      triggerId: string,
      payload?: Record<string, unknown>,
      eventId?: string,
    ): Promise<CompanionTriggerPreviewResult | null> => {
      if (!companionId || !hostStore.client.companion) return null;
      return hostStore.client.companion.triggerPreview(
        companionId,
        triggerId,
        payload,
        eventId ? { eventId } : undefined,
      );
    },
    [hostStore, companionId],
  );

  const rotatePublicHook = useCallback(
    async (triggerId: string, enable?: boolean) => {
      if (!companionId)
        return {
          receipt: null,
          error: companionLocalMsg("companion.err.noCompanionSelected"),
          transportUnknown: false,
        };
      const res = await runCommand(hostStore, "companion.webhook.rotatePublicHook", {
        companionId,
        triggerId,
        ...(enable !== undefined ? { enable } : {}),
      });
      if (!res.error) void refresh();
      return res;
    },
    [hostStore, companionId, refresh],
  );

  return {
    triggers,
    runs,
    readError,
    refresh,
    refreshRuns,
    upsertTrigger,
    enableTrigger,
    removeTrigger,
    testTrigger,
    previewTrigger,
    rotatePublicHook,
  };
}

/** Notification rules (`CompanionNotificationRule`) and delivery receipts (`CompanionNotificationDelivery`). */
export function useCompanionNotifications(companionId: string | null | undefined, includeDeliveries = true) {
  const hostStore = useHostStore();
  const tabHidden = useTabHidden();
  const deliveries = useSyncExternalStore(
    useCallback(
      (l) =>
        subscribeCompanionOrNoop(
          hostStore,
          companionId,
          l,
          !tabHidden || !isWorkbenchPerformanceFlagEnabled("inactivePaneDerivedWork"),
        ),
      [hostStore, companionId, tabHidden],
    ),
    useCallback(
      () =>
        companionId
          ? (hostStore.getState().companionNotifications?.[companionId] ?? EMPTY_DELIVERIES)
          : EMPTY_DELIVERIES,
      [hostStore, companionId],
    ),
    useCallback(
      () =>
        companionId
          ? (hostStore.getState().companionNotifications?.[companionId] ?? EMPTY_DELIVERIES)
          : EMPTY_DELIVERIES,
      [hostStore, companionId],
    ),
  );

  const [read, setRead] = useState<{ owner: string; rules?: CompanionNotificationRule[]; error?: string }>({
    owner: "",
  });
  const seq = useRef(0);
  const owner = useRef(companionId);
  owner.current = companionId;
  const refresh = useCallback(async () => {
    if (!companionId || owner.current !== companionId) return;
    const ticket = ++seq.current;
    setRead({ owner: companionId });
    try {
      if (!hostStore.client.companion) throw new Error(companionLocalMsg("err.hostResourceMissing"));
      const [rules] = await Promise.all([
        hostStore.client.companion.notificationRules(companionId),
        includeDeliveries ? hostStore.loadCompanionNotificationDeliveries?.(companionId, 100) : null,
      ]);
      if (ticket === seq.current) setRead({ owner: companionId, rules });
    } catch (err) {
      if (ticket === seq.current) setRead({ owner: companionId, error: formatUserError(err) });
    }
  }, [hostStore, companionId, includeDeliveries]);

  useEffect(() => {
    if (tabHidden) return;
    void refresh();
    return () => {
      seq.current++;
    };
  }, [refresh, tabHidden]);

  const updateRule = useCallback(
    async (mode: "inherit" | "silent_inbox") => {
      if (!companionId || owner.current !== companionId) return;
      const res = await runCommand(hostStore, "companion.notify.rule.update", { companionId, mode });
      if (!res.error || res.transportUnknown) await refresh();
      return res;
    },
    [hostStore, companionId, refresh],
  );

  const testWebhook = useCallback(
    async (ruleId: string) => {
      if (!companionId || owner.current !== companionId) return;
      const res = await runCommand(hostStore, "companion.notify.webhook.test", { companionId, ruleId });
      if (!res.error) await refresh();
      return res;
    },
    [hostStore, companionId, refresh],
  );

  const current = read.owner === companionId ? read : null;
  const loading = !!companionId && !current?.rules && !current?.error;
  return { rules: current?.rules ?? [], deliveries, loading, error: current?.error, refresh, updateRule, testWebhook };
}

/** Companion directory file & content inspection hook (`GET /api/companions/:companionId/files`). */
export function useCompanionFiles(companionId: string | null | undefined, path = "") {
  const hostStore = useHostStore();
  const [read, setRead] = useState<{ owner: string; result?: CompanionFilesResult; error?: string }>({ owner: "" });
  const seq = useRef(0);
  const owner = JSON.stringify([companionId, path]);
  const currentOwner = useRef(owner);
  currentOwner.current = owner;
  const refresh = useCallback(async () => {
    if (currentOwner.current !== owner || !companionId || !path || !hostStore.client.companion) return;
    const ticket = ++seq.current;
    setRead({ owner });
    try {
      const result = await hostStore.client.companion.files(companionId, path);
      if (seq.current === ticket && result.path === path) setRead({ owner, result });
    } catch (err) {
      if (seq.current === ticket) setRead({ owner, error: formatUserError(err) });
    }
  }, [hostStore, path, companionId, owner]);
  useEffect(() => {
    void refresh();
    return () => {
      seq.current++;
    };
  }, [refresh]);
  return {
    result: read.owner === owner ? read.result : null,
    error: read.owner === owner ? read.error : null,
    refresh,
  };
}

// Reuse the dimensions decoded by the draft thumbnail before upload finishes.
export const draftImageRatios = new WeakMap<File, number>();

function artifactCacheKeys(host: HostStore, companionId: string, artifactId: string, variant: "thumb" | "full") {
  const scope = host.scopeForResource?.(companionId) ?? null;
  const scopeKey = scope ? cacheScopeKey(scope) : "anon";
  return { scope, scopeKey, poolKey: `companion-art:${companionId}:${artifactId}:${variant}` };
}

/** The modal owns its own URL, but can reuse the immutable bytes held by the message. */
export function visibleArtifactBlob(host: HostStore, companionId: string, artifactId: string) {
  const { scopeKey, poolKey } = artifactCacheKeys(host, companionId, artifactId, "full");
  const url = mediaUrlPool.peek(scopeKey, poolKey);
  return url ? mediaUrlPool.leasedBlob(url) : undefined;
}

/** Fetches and pools a Companion artifact via the owning Host's media scheduler. */
export function useCompanionArtifactUrl(
  companionId: string | null | undefined,
  artifactId: string | null | undefined,
  options?: { variant?: "thumb" | "full"; expectedSize?: number; priority?: MediaPriority; enabled?: boolean },
) {
  const hostStore = useHostStore();
  const variant = options?.variant ?? "thumb";
  const expectedSize = variant === "full" ? options?.expectedSize : undefined;
  const priority: MediaPriority = options?.priority ?? (variant === "thumb" ? 2 : 0);
  const enabled = options?.enabled ?? true;
  const [url, setUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [retrySeq, setRetrySeq] = useState(0);
  const retry = useCallback(() => setRetrySeq((n) => n + 1), []);

  useLayoutEffect(() => {
    if (!enabled || !companionId || !artifactId || !hostStore.client.companion) {
      setUrl(null);
      setLoading(false);
      setError(null);
      return;
    }
    const { scope, scopeKey, poolKey } = artifactCacheKeys(hostStore, companionId, artifactId, variant);
    if (retrySeq === 0) {
      const retained = mediaUrlPool.retain(scopeKey, poolKey);
      if (retained && (expectedSize === undefined || mediaUrlPool.leasedBlob(retained)?.size === expectedSize)) {
        setUrl(retained);
        setLoading(false);
        setError(null);
        return () => {
          mediaUrlPool.release(retained);
        };
      }
      if (retained) mediaUrlPool.release(retained);
    }

    setUrl(null);
    const controller = new AbortController();
    let acquired: string | null = null;
    setLoading(true);
    setError(null);
    const scheduler = hostStore.mediaSchedulerForResource?.(companionId) ?? hostStore.mediaScheduler;
    const client = hostStore.client.companion;
    queueMicrotask(() => {
      if (controller.signal.aborted) return;
      void client
        .artifact(companionId, artifactId, {
          variant,
          ...(expectedSize !== undefined ? { expectedSize } : {}),
          signal: controller.signal,
          ...(scheduler ? { scheduler } : {}),
          scope,
          priority,
        })
        .then((blob) => {
          if (controller.signal.aborted) return;
          const nextUrl = mediaUrlPool.acquire(scopeKey, poolKey, blob);
          acquired = nextUrl;
          setUrl(nextUrl);
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          setError(formatUserError(err));
        })
        .finally(() => {
          if (!controller.signal.aborted) setLoading(false);
        });
    });

    return () => {
      controller.abort();
      if (acquired) mediaUrlPool.release(acquired);
    };
  }, [artifactId, enabled, hostStore, companionId, priority, retrySeq, variant, expectedSize]);

  return { url, blob: url ? mediaUrlPool.leasedBlob(url) : undefined, loading, error, retry };
}

/** Voice STT/TTS helpers honoring `HostCompanionDefaults.voice`, `CompanionInstanceConfig.voiceOverride`, and quiet hours. */
export function useCompanionVoice(
  config?: CompanionInstanceConfig | null,
  defaults?: HostCompanionDefaults | null,
  prewarm = true,
) {
  const hostStore = useHostStore();
  const api = useShell();
  const t = useT();
  const [transcribing, setTranscribing] = useState(false);
  const activeSpeech = useActiveSpeechState();
  const entry = useRef<string | null>(null);
  const speakingMessageId =
    activeSpeech.id === entry.current && entry.current?.startsWith("companion:")
      ? entry.current.slice("companion:".length)
      : null;
  const stopSpeaking = useCallback(() => {
    if (entry.current) stopSpeechIfActive(entry.current);
  }, []);
  useEffect(() => {
    if (prewarm) void primeVoiceConfig(hostStore.client);
  }, [hostStore, prewarm]);
  useEffect(() => stopSpeaking, [stopSpeaking]);

  const inQuietHours = useMemo(() => {
    if (config?.quietHoursOverride === "off") return false;
    if (config?.quietHoursOverride === "on") return true;
    return isHostWithinQuietHours(defaults ?? null);
  }, [config?.quietHoursOverride, defaults]);

  const sttEnabled = defaults?.voice?.sttEnabled ?? true;
  const ttsEnabled = defaults?.voice?.ttsEnabled ?? false;
  const voiceId = config?.voiceOverride?.voiceId ?? defaults?.voice?.defaultVoiceId ?? null;
  const autoReadSetting =
    config?.voiceOverride?.autoRead === "on"
      ? true
      : config?.voiceOverride?.autoRead === "off"
        ? false
        : (defaults?.voice?.autoReadReplies ?? false);
  const autoReadReplies = autoReadSetting && ttsEnabled && !inQuietHours;

  const transcribe = useCallback(
    async (input: {
      audioBase64: string;
      mime: string;
      fileName?: string;
      language?: string;
    }): Promise<VoiceTranscribeResult | null> => {
      if (!hostStore.client.transcribeVoiceAudio) return null;
      setTranscribing(true);
      try {
        return await hostStore.client.transcribeVoiceAudio(input);
      } finally {
        setTranscribing(false);
      }
    },
    [hostStore],
  );

  const speak = useCallback(
    (messageId: string, text: string) => {
      entry.current = `companion:${messageId}`;
      void speakEntryMarkdown({
        entryId: entry.current,
        markdown: text,
        client: hostStore.client,
        voiceOverride: voiceId,
        onUnsupported: () => api.overlays.toast(t("chat.ttsUnsupported"), { kind: "info" }),
        onError: (error) => api.overlays.toast(formatUserError(error, t), { kind: "err" }),
      });
    },
    [api.overlays, hostStore, t, voiceId],
  );

  return useMemo(
    () => ({
      prewarm,
      sttEnabled,
      ttsEnabled,
      autoReadReplies,
      voiceId,
      inQuietHours,
      transcribing,
      speakingMessageId,
      transcribe,
      speak,
      stopSpeaking,
    }),
    [
      prewarm,
      sttEnabled,
      ttsEnabled,
      autoReadReplies,
      voiceId,
      inQuietHours,
      transcribing,
      speakingMessageId,
      transcribe,
      speak,
      stopSpeaking,
    ],
  );
}

/** Comprehensive v2.0 Companion command actions for Views, Onboarding, Switcher, Settings & Wizards. */
export function useCompanionActions() {
  const api = useShell();
  const t = useT();

  const isAnyHostLive = useCallback(() => {
    const s = api.host.getState();
    return s.connection === "live" || Boolean(s.hostSources?.some((src) => src.connection === "live"));
  }, [api.host]);

  const toastOffline = useCallback(() => {
    api.overlays.toast(t("companion.actionRequiresHost"), {
      kind: "err",
      action: { label: t("host.openSettings"), run: () => api.openSettings("host") },
    });
  }, [api, t]);

  const exec = useCallback(
    async <T extends CommandType>(
      type: T,
      input: CommandInput<T>,
      options?: { silent?: boolean; hostId?: string | null; successToast?: string },
    ): Promise<CommandOutcome> => {
      if (!isAnyHostLive()) {
        const message = t("companion.actionRequiresHost");
        if (!options?.silent) toastOffline();
        return { receipt: null, error: message, transportUnknown: false };
      }
      const outcome = await runCompanionCommand(api.host, type, input, options?.hostId);
      if (outcome.error && !options?.silent) {
        const message =
          type === "companion.turn.retry" || type === "companion.turn.check"
            ? companionActionError(outcome, t)
            : formatUserError(outcome.error, t);
        api.overlays.toast(message, { kind: "err" });
      } else if (!outcome.error && options?.successToast) {
        api.overlays.toast(options.successToast, { kind: "ok" });
      }
      return outcome;
    },
    [api.host, api.overlays, isAnyHostLive, t, toastOffline],
  );

  const resolveActiveCompanionId = useCallback(
    (explicitCompanionId?: string | null): string | null => {
      if (explicitCompanionId) return explicitCompanionId;
      const uiCompanionId = api.ui.getState().selectedCompanionRef?.companionId;
      if (uiCompanionId) return uiCompanionId;
      const hs = api.host.getState();
      const list = hs.allCompanions ?? hs.companions ?? [];
      return list.find((p) => p.companionId === hs.primaryCompanionId)?.companionId ?? list[0]?.companionId ?? null;
    },
    [api.host, api.ui],
  );

  const setView = useCallback(
    (
      companionView: CompanionViewId,
      opts?: { companionId?: string | null; beside?: OpenBesideOption; matterSlug?: string | null },
    ) => {
      openCompanionViewTab(api, companionView, opts);
    },
    [api],
  );

  const openStudio = useCallback(
    (companionId?: string | null, opts?: { beside?: OpenBesideOption }) => {
      openCompanionViewTab(api, "studio", {
        ...(companionId !== undefined ? { companionId } : {}),
        ...(opts?.beside !== undefined ? { beside: opts.beside } : {}),
      });
    },
    [api],
  );

  const openFile = useCallback(
    (
      path: string,
      opts?: {
        companionId?: string | null;
        workspaceId?: string;
        line?: number;
        endLine?: number;
        beside?: OpenBesideOption;
      },
    ) => {
      const targetWs =
        opts?.workspaceId ??
        (() => {
          const targetCompanionId = resolveActiveCompanionId(opts?.companionId);
          return targetCompanionId ? companionFsWorkspaceId(targetCompanionId) : null;
        })();
      if (!targetWs) return;
      openWorkspaceFile(api, {
        workspaceId: targetWs,
        path,
        ...(opts?.line !== undefined ? { line: opts.line } : {}),
        ...(opts?.endLine !== undefined ? { endLine: opts.endLine } : {}),
        beside: opts?.beside ?? true,
      });
    },
    [api, resolveActiveCompanionId],
  );

  const selectCompanion = useCallback(
    (ref: CompanionRef | null) => {
      api.ui.getState().set((s) => ({
        selectedCompanionRef: ref,
        companionPeekRunId: sameCompanionRef(s.selectedCompanionRef, ref) ? s.companionPeekRunId : null,
        ...(ref && s.sheet ? { sheet: false, browsing: null } : {}),
      }));
    },
    [api.ui],
  );

  /** Opens the Companion right sidebar on a tab (docked or as a sheet, per layout tier). */
  const openPanel = useCallback((tab: CompanionPanelTab) => api.setRtab(tab), [api]);

  /** Trace views follow the same opening preference as other Companion links. */
  const peekRun = useCallback(
    (companionPeekRunId: string | null, companionId?: string | null) => {
      api.ui.getState().set(() => ({ companionPeekRunId }));
      if (companionPeekRunId) {
        const targetCompanionId = resolveActiveCompanionId(companionId);
        if (targetCompanionId) {
          const key = companionTurnKey(targetCompanionId, companionPeekRunId);
          // A progress tab may already be behind the chat in this pane.
          const existing = paneOfKey(api.group(api.ui.getState(), "companion"), key);
          api.openTab(key, { dest: "companion", beside: !existing });
        }
      }
    },
    [api, resolveActiveCompanionId],
  );

  const openMatter = useCallback(
    (slug: string | null, owner?: string | null) => {
      const id = resolveActiveCompanionId(owner);
      if (!id) return;
      api.ui.getState().set((s) => ({ companionTalkTargets: { ...s.companionTalkTargets, [id]: slug } }));
    },
    [api.ui, resolveActiveCompanionId],
  );

  const configure = useCallback(
    async (
      companionIdOrPatch: string | CompanionConfigurePatch,
      patchOrOpts?: CompanionConfigurePatch | { silent?: boolean; hostId?: string | null },
      maybeOpts?: { silent?: boolean; hostId?: string | null },
    ): Promise<CommandOutcome> => {
      const s = api.host.getState();
      const targetCompanionId =
        typeof companionIdOrPatch === "string"
          ? companionIdOrPatch
          : (api.ui.getState().selectedCompanionRef?.companionId ??
            s.primaryCompanionId ??
            s.companions[0]?.companionId ??
            "");
      const patch =
        typeof companionIdOrPatch === "string" ? (patchOrOpts as CompanionConfigurePatch) : companionIdOrPatch;
      const options =
        typeof companionIdOrPatch === "string"
          ? maybeOpts
          : (patchOrOpts as { silent?: boolean; hostId?: string | null } | undefined);
      if (!targetCompanionId) {
        return { receipt: null, error: t("companion.switcher.empty"), transportUnknown: false };
      }
      return exec("companion.configure", { companionId: targetCompanionId, patch }, options);
    },
    [api.host, api.ui, exec, t],
  );

  const createCompanion = useCallback(
    (input: CommandInput<"companion.create">, options?: { hostId?: string | null; silent?: boolean }) =>
      exec("companion.create", input, options),
    [exec],
  );

  const setPrimary = useCallback(
    (companionId: string, options?: { silent?: boolean; successToast?: string }) =>
      exec("companion.setPrimary", { companionId }, options),
    [exec],
  );

  const togglePin = useCallback(
    (companionId: string, pinned: boolean) =>
      exec("companion.configure", { companionId, patch: { pinned } }, { silent: true }),
    [exec],
  );

  const resetSession = useCallback(
    (companionId: string, reason?: string) =>
      exec(
        "companion.session.reset",
        { companionId, ...(reason ? { reason } : {}) },
        { successToast: t("companion.session.resetDone") },
      ),
    [exec, t],
  );

  const markRead = useCallback(
    (companionId: string, lastReadSeq: number) =>
      exec("companion.markRead", { companionId, lastReadSeq }, { silent: true }),
    [exec],
  );

  const retryTurn = useCallback(
    (companionId: string, turnId: string) => exec("companion.turn.retry", { companionId, turnId }),
    [exec],
  );
  const confirmUnknownRetry = useCallback(
    (ok: string) =>
      api.overlays.confirm({
        title: t("companion.failure.retryUnknownTitle"),
        body: t("companion.failure.unknownBody"),
        ok,
        danger: true,
        focusCancel: true,
      }),
    [api.overlays, t],
  );
  const checkTurn = useCallback(
    async (companionId: string, turnId: string) => {
      const checked = await exec("companion.turn.check", { companionId, turnId });
      const { receipt } = checked;
      if (checked.transportUnknown || receipt?.status !== "accepted" || receipt.result?.turnId !== turnId) {
        if (!checked.error) api.overlays.toast(t("err.outcomeUnknown"), { kind: "err" });
        return checked;
      }
      if (receipt.result.retryTurnId) {
        api.overlays.toast(t("companion.failure.retryExists"), { kind: "info" });
        return checked;
      }
      if (receipt.result.status !== "unknown") {
        const status = receipt.result.status;
        if (
          status === "completed" ||
          status === "running" ||
          status === "queued" ||
          status === "failed" ||
          status === "cancelled"
        ) {
          api.overlays.toast(t(turnStatusKey(status)), { kind: "info" });
        } else api.overlays.toast(t("err.outcomeUnknown"), { kind: "err" });
        return checked;
      }
      if (receipt.result.checkedCompanionId !== rawCompanionId(companionId)) {
        api.overlays.toast(t("recovery.stillUnknown"), { kind: "info" });
        return checked;
      }
      if (!(await confirmUnknownRetry(t("companion.failure.action.retry")))) return checked;
      return exec("companion.turn.retry", { companionId, turnId, confirmedCheckId: receipt.commandId });
    },
    [api.overlays, confirmUnknownRetry, exec, t],
  );
  const answerPermission = useCallback(
    (companionId: string, turnId: string, requestId: string, decision: "allow" | "allow_always" | "deny") =>
      exec("companion.permission.answer", { companionId, turnId, requestId, decision }),
    [exec],
  );

  const pauseCompanion = useCallback(
    async (companionId: string) => {
      const confirmed = await confirmCompanionChange(api, companionId, "pause");
      if (!confirmed) return null;
      const outcome = await exec(
        "companion.pause",
        { companionId },
        { successToast: t(confirmed.interrupted ? "companion.cfg.pausedInterrupted" : "companion.status.paused") },
      );
      if (!outcome.error) rememberInterruptedRequest(api, confirmed.target, confirmed.interrupted);
      return outcome;
    },
    [api, exec, t],
  );
  const resumeCompanion = useCallback(
    async (companionId: string) => {
      const outcome = await exec("companion.resume", { companionId });
      if (!outcome.error) await showCompanionResumed(api, companionId, retryTurn);
      return outcome;
    },
    [api, exec, retryTurn],
  );
  const archiveCompanion = useCallback(
    async (companionId: string, archived = true) => {
      if (archived && !(await confirmCompanionChange(api, companionId, "archive"))) return null;
      return exec(
        "companion.archive",
        { companionId, archived },
        {
          successToast: t(archived ? "companion.cfg.archived" : "companion.cfg.unarchived"),
        },
      );
    },
    [api, exec, t],
  );
  const deleteCompanion = useCallback(
    async (companionId: string) => {
      const confirmed = await confirmCompanionChange(api, companionId, "delete");
      if (!confirmed) return null;
      const outcome = await exec(
        "companion.delete",
        { companionId, deleteFiles: false },
        { successToast: t("companion.dir.deleted", { name: confirmed.target.name }) },
      );
      if (!outcome.error) {
        rememberInterruptedRequest(api, confirmed.target, null);
        const hs = api.host.getState();
        const remaining = (hs.allCompanions ?? hs.companions ?? []).filter((p) => p.companionId !== companionId);
        const nextPrimaryId =
          (outcome.receipt?.result as { nextPrimaryCompanionId?: string } | undefined)?.nextPrimaryCompanionId ?? null;
        const fallback =
          (nextPrimaryId
            ? remaining.find(
                (p) =>
                  p.companionId === nextPrimaryId || rawCompanionId(p.companionId) === rawCompanionId(nextPrimaryId),
              )
            : null) ??
          remaining.find((p) => p.companionId === hs.primaryCompanionId && p.status !== "archived") ??
          remaining.find((p) => p.isPrimary && p.status !== "archived") ??
          remaining.find((p) => p.status !== "archived") ??
          remaining[0] ??
          null;
        api.ui.getState().set((s) => {
          const scopeKey = `companion@${companionId}`;
          const hasGroup = scopeKey in s.groups;
          const isSelected =
            s.selectedCompanionRef?.companionId === companionId ||
            (fallback === null && s.selectedCompanionRef !== null);
          if (!hasGroup && !isSelected) return {};
          const nextGroups = hasGroup
            ? Object.fromEntries(Object.entries(s.groups).filter(([k]) => k !== scopeKey))
            : s.groups;
          return {
            ...(hasGroup ? { groups: nextGroups } : {}),
            ...(isSelected
              ? { selectedCompanionRef: fallback ? toCompanionRef(fallback) : null, companionPeekRunId: null }
              : {}),
          };
        });
      }
      return outcome;
    },
    [api, exec, t],
  );

  const bindDirectory = useCallback(
    (companionId: string, path: string, initializeIfMissing = true) =>
      exec(
        "companion.bindDirectory",
        { companionId, path, initializeIfMissing },
        { successToast: t("companion.dir.bound") },
      ),
    [exec, t],
  );

  const unbindDirectory = useCallback(
    (companionId: string) =>
      exec("companion.unbindDirectory", { companionId }, { successToast: t("companion.dir.unbound") }),
    [exec, t],
  );

  const grantWorkspace = useCallback(
    (
      companionId: string,
      input: Omit<CommandInput<"companion.grant.workspace">, "companionId">,
      opts?: { hostId?: string | null },
    ) => exec("companion.grant.workspace", { companionId, ...input }, opts),
    [exec],
  );

  const updateHostDefaults = useCallback(
    (patch: HostCompanionDefaultsPatch, hostId?: string | null) =>
      exec("companion.defaults.update", { patch }, hostId !== undefined ? { hostId } : undefined),
    [exec],
  );

  return {
    setView,
    openStudio,
    openFile,
    selectCompanion,
    openPanel,
    peekRun,
    openMatter,
    configure,
    createCompanion,
    setPrimary,
    togglePin,
    resetSession,
    markRead,
    retryTurn,
    checkTurn,
    confirmUnknownRetry,
    answerPermission,
    pauseCompanion,
    resumeCompanion,
    archiveCompanion,
    deleteCompanion,
    bindDirectory,
    unbindDirectory,
    grantWorkspace,
    updateHostDefaults,
    exec,
  };
}

export function usePatReaction(
  speciesId: string,
  locale: CompanionLocale,
  customLines?: readonly string[] | undefined,
) {
  const [patted, setPatted] = useState(false);
  const [patTier, setPatTier] = useState<"gentle" | "delighted" | "cozy">("gentle");
  const [squished, setSquished] = useState(false);
  const [bubble, setBubble] = useState<string | null>(null);
  const countRef = useRef(0);
  const comboRef = useRef(0);
  const lastPatAtRef = useRef(0);
  const holdTriggeredRef = useRef(false);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const patFrame = useRef<number | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const bubbleRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (patFrame.current !== null) cancelAnimationFrame(patFrame.current);
      if (timerRef.current) clearTimeout(timerRef.current);
      if (bubbleRef.current) clearTimeout(bubbleRef.current);
      if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
    },
    [],
  );

  const triggerReaction = useCallback(
    (kind: "tap" | "hold") => {
      const now = Date.now();
      countRef.current += 1;
      if (kind === "tap") {
        comboRef.current = now - lastPatAtRef.current < 2400 ? comboRef.current + 1 : 1;
        lastPatAtRef.current = now;
      } else {
        comboRef.current = 1;
        lastPatAtRef.current = now;
      }
      const nextTier: "gentle" | "delighted" | "cozy" =
        kind === "hold" ? "cozy" : comboRef.current >= 3 ? "delighted" : "gentle";
      setPatTier(nextTier);
      setPatted(false);
      // Only the latest tap may restart the pose. A hidden tab can suspend
      // the frame until after the reaction has already expired.
      if (patFrame.current !== null) cancelAnimationFrame(patFrame.current);
      patFrame.current = requestAnimationFrame(() => {
        patFrame.current = null;
        setPatted(true);
      });
      setBubble(
        pickPatLine(speciesId, locale, countRef.current, {
          combo: comboRef.current,
          kind,
          customLines,
        }),
      );
      if (timerRef.current) clearTimeout(timerRef.current);
      if (bubbleRef.current) clearTimeout(bubbleRef.current);
      timerRef.current = setTimeout(
        () => {
          if (patFrame.current !== null) cancelAnimationFrame(patFrame.current);
          patFrame.current = null;
          setPatted(false);
        },
        nextTier === "delighted" ? 900 : 760,
      );
      bubbleRef.current = setTimeout(() => setBubble(null), 2600);
    },
    [customLines, locale, speciesId],
  );

  const pat = useCallback(() => {
    if (holdTriggeredRef.current) {
      holdTriggeredRef.current = false;
      return;
    }
    triggerReaction("tap");
  }, [triggerReaction]);

  const onPointerDown = useCallback(() => {
    holdTriggeredRef.current = false;
    if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
    holdTimerRef.current = setTimeout(() => {
      holdTimerRef.current = null;
      holdTriggeredRef.current = true;
      setSquished(true);
    }, 240);
  }, []);

  const releaseHold = useCallback(
    (triggerCozy: boolean) => {
      if (holdTimerRef.current) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
      if (holdTriggeredRef.current) {
        setSquished(false);
        if (triggerCozy) triggerReaction("hold");
        else holdTriggeredRef.current = false;
      }
    },
    [triggerReaction],
  );

  const pressHandlers = useMemo(
    () => ({
      onPointerDown,
      onPointerUp: () => releaseHold(true),
      onPointerLeave: () => releaseHold(false),
      onPointerCancel: () => releaseHold(false),
    }),
    [onPointerDown, releaseHold],
  );

  return { patted, patTier, squished, bubble, pat, pressHandlers };
}

export type { CompanionDelegationTarget, CompanionOutboxItem };
