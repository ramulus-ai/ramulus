import {
  type ExecutorId,
  type LibraryEntry,
  type LibraryKind,
  type LibraryPluginEntry,
  type LibrarySyncKind,
  type NativeInventorySnapshot,
  type NativePluginInventoryItem,
  resolveLibraryTarget,
} from "@ramulus/core";
import type { MessageKey } from "@ramulus/i18n";
import { type KeyboardEvent, useCallback, useEffect, useMemo, useState } from "react";
import { useHostStore, useHostTree } from "../../host.tsx";
import { useT } from "../../i18n.tsx";
import { ExecLogo, Icon } from "../../icons.tsx";
import { useHostResource } from "../../model/use-host-resource.ts";
import { useShell } from "../../shell/context.ts";
import { EmptyState } from "../../ui/EmptyState.tsx";
import { hookEventLabel } from "../library-hooks.tsx";
import type { AggregatedNativeItem } from "./aggregate.ts";
import {
  describeBringInOutcome,
  executeNativeBringIn,
  filterUnmanagedNativeItems,
  isNativePluginManaged,
  partitionBringInGroups,
} from "./bring-in.ts";
import { LibraryItemIcon, libraryEntryIconProps } from "./LibraryItemIcon.tsx";
import {
  buildToggleTargetCommand,
  EXECUTOR_NAMES,
  type NativeStatusSummary,
  nativeItemIconProps,
  useLibraryMutation,
  useLibraryScope,
  useLibrarySettings,
  useTargetExecutors,
} from "./shared.tsx";

const KIND_ORDER: readonly { kind: LibrarySyncKind; labelKey: MessageKey }[] = [
  { kind: "skill", labelKey: "library.section.skills" },
  { kind: "mcp", labelKey: "library.section.short.mcp" },
  { kind: "instruction", labelKey: "library.section.instructions" },
  { kind: "hook", labelKey: "library.section.hooks" },
  { kind: "profile", labelKey: "library.section.profiles" },
];

function entrySummary(resource: LibraryEntry["resource"], t: ReturnType<typeof useT>): string {
  switch (resource.kind) {
    case "instruction":
      return resource.linkedFile
        ? `${resource.linkedFile} · ${resource.text.split("\n").find((l) => l.trim()) ?? ""}`
        : (resource.text.split("\n").find((line) => line.trim()) ?? "");
    case "skill":
      return resource.description;
    case "hook":
      return [
        hookEventLabel(t, resource.event),
        resource.matcher,
        t("library.hook.seconds", { seconds: resource.timeout }),
      ]
        .filter(Boolean)
        .join(" · ");
    case "mcp":
      return resource.server.transport === "stdio"
        ? `${resource.server.command} ${resource.server.args.join(" ")}`.trim()
        : resource.server.url;
    case "profile":
      return [
        resource.access === "read-only" ? t("library.profile.readOnlyTag") : null,
        resource.model ?? null,
        resource.description,
      ]
        .filter(Boolean)
        .join(" · ");
    case "suite":
      return [
        t(`library.suite.mode.${resource.orchestration.mode}` as "library.suite.mode.worktree-fanout"),
        t("library.suite.rolesCount", { count: resource.profiles.length }),
        resource.description,
      ]
        .filter(Boolean)
        .join(" · ");
  }
}

function handleTablistArrows(event: KeyboardEvent<HTMLDivElement>) {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") return;
  const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)')];
  if (tabs.length < 2) return;
  const idx = tabs.indexOf(document.activeElement as HTMLButtonElement);
  if (idx < 0) return;
  event.preventDefault();
  let nextIdx = idx;
  if (event.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
  else if (event.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
  else if (event.key === "Home") nextIdx = 0;
  else if (event.key === "End") nextIdx = tabs.length - 1;
  const next = tabs[nextIdx];
  next?.focus();
  next?.click();
}

export function ByAgentView({
  nativeStatus,
  query,
  showAllAgents,
  activeKind: _activeKind,
  onEditEntry,
  onSwitchToItems,
  onPreviewEffective,
  onChanged,
}: {
  nativeStatus?: NativeStatusSummary | null | undefined;
  query?: string | undefined;
  showAllAgents?: boolean | undefined;
  activeKind?: LibraryKind | undefined;
  onEditEntry?: ((entry: LibraryEntry) => void) | undefined;
  onSwitchToItems?: (() => void) | undefined;
  onPreviewEffective: (executor: ExecutorId) => void;
  onChanged?: (() => void) | undefined;
}) {
  const t = useT();
  const api = useShell();
  const host = useHostStore();
  const entries = useHostTree((state) => state.library);
  const executors = useHostTree((state) => state.executors);
  const settings = useLibrarySettings();
  const [showAll, setShowAll] = useState(Boolean(showAllAgents));
  const [kindFilter, setKindFilter] = useState<"all" | LibrarySyncKind>("all");
  const allExecutors = useTargetExecutors(true, nativeStatus?.full);
  const visibleExecutors = useTargetExecutors(showAll, nativeStatus?.full);
  const hiddenAgentsCount = Math.max(0, allExecutors.length - visibleExecutors.length);
  const scope = useLibraryScope();
  const mutation = useLibraryMutation(scope.scopeWorkspaceId);
  const [selectedAgent, setSelectedAgent] = useState<ExecutorId>("claude");
  const [busyKey, setBusyKey] = useState<string | null>(null);

  useEffect(() => {
    if (showAllAgents !== undefined) setShowAll(showAllAgents);
  }, [showAllAgents]);

  const invFn = host.client.libraryNativeInventory;
  const invRes = useHostResource<NativeInventorySnapshot>(
    host,
    invFn ? "library:nativeInventory" : null,
    (signal) => (invFn ? invFn(signal) : Promise.reject(new Error("libraryNativeInventory unavailable"))),
    { staleTimeMs: 15_000, tags: ["library:native"], enabled: Boolean(invFn) },
  );
  const pluginsFn = host.client.libraryPlugins;
  const pluginsRes = useHostResource<LibraryPluginEntry[]>(
    host,
    pluginsFn ? "library:plugins" : null,
    (signal) => (pluginsFn ? pluginsFn(signal) : Promise.resolve([])),
    { staleTimeMs: 15_000, tags: ["library:plugins"], enabled: Boolean(pluginsFn) },
  );

  useEffect(() => {
    if (visibleExecutors.length > 0 && !visibleExecutors.includes(selectedAgent)) {
      const preferred = visibleExecutors.find((e) => e !== "ramulus") ?? visibleExecutors[0];
      if (preferred) setSelectedAgent(preferred);
    }
  }, [selectedAgent, visibleExecutors]);

  const displayNames = useMemo(() => {
    const names = new Map<ExecutorId, string>(Object.entries(EXECUTOR_NAMES) as Array<[ExecutorId, string]>);
    for (const ex of executors) {
      const sep = ex.id.indexOf("~");
      let rawId = ex.id as ExecutorId;
      if (sep >= 0) {
        try {
          rawId = decodeURIComponent(ex.id.slice(sep + 1)) as ExecutorId;
        } catch {
          rawId = ex.id.slice(sep + 1) as ExecutorId;
        }
      }
      if (!names.has(rawId) && ex.name) names.set(rawId, ex.name);
    }
    return names;
  }, [executors]);

  const needle = (query ?? "").trim().toLowerCase();

  const matchesEntry = useCallback(
    (entry: LibraryEntry) => {
      if (!needle) return true;
      return `${entry.resource.name} ${entry.resource.kind} ${entry.note ?? ""} ${entry.group ?? ""} ${entrySummary(entry.resource, t)}`
        .toLowerCase()
        .includes(needle);
    },
    [needle, t],
  );

  const visibleEntries = useMemo(
    () =>
      entries.filter((e) => {
        if (e.resource.kind === "suite") return false;
        if (e.disabled || e.offHere) return false;
        if (e.resource.kind === "instruction") {
          return (e.resource.setId ?? "default") === settings.activeInstructionSetId;
        }
        return true;
      }),
    [entries, settings.activeInstructionSetId],
  );

  const countsByAgent = useMemo(() => {
    const map = new Map<ExecutorId, number>();
    for (const ex of visibleExecutors) {
      let n = 0;
      for (const e of visibleEntries) {
        if (resolveLibraryTarget(e, scope.scopeWorkspaceId, ex).enabled) n++;
      }
      map.set(ex, n);
    }
    return map;
  }, [scope.scopeWorkspaceId, visibleEntries, visibleExecutors]);

  const activeForAgentAllKinds = useMemo(() => {
    const grouped = new Map<
      LibrarySyncKind,
      Array<{ entry: LibraryEntry; source: "global" | "workspace" | "workspace-disabled" | "none" }>
    >();
    for (const e of visibleEntries) {
      if (e.resource.kind === "suite") continue;
      if (!matchesEntry(e)) continue;
      const res = resolveLibraryTarget(e, scope.scopeWorkspaceId, selectedAgent);
      if (!res.enabled) continue;
      const k = e.resource.kind as LibrarySyncKind;
      const list = grouped.get(k) ?? [];
      list.push({ entry: e, source: res.source });
      grouped.set(k, list);
    }
    return grouped;
  }, [matchesEntry, scope.scopeWorkspaceId, selectedAgent, visibleEntries]);

  const agentUnmanagedAllKinds = useMemo(() => {
    if (selectedAgent === "ramulus") return [];
    const list = filterUnmanagedNativeItems(invRes.data?.items ?? [], entries, { executor: selectedAgent });
    if (!needle) return list;
    return list.filter((g) => `${g.name} ${g.kind} ${g.summary} ${g.aliases.join(" ")}`.toLowerCase().includes(needle));
  }, [entries, invRes.data?.items, needle, selectedAgent]);

  const agentUnmanagedPluginsAll = useMemo(() => {
    if (selectedAgent !== "claude" && selectedAgent !== "codex" && selectedAgent !== "pi") return [];
    const installed = pluginsRes.data ?? [];
    const list = (invRes.data?.plugins ?? []).filter(
      (np) => np.format === selectedAgent && !isNativePluginManaged(np, installed),
    );
    if (!needle) return list;
    return list.filter((np) => `${np.name} ${np.description ?? ""} ${np.path}`.toLowerCase().includes(needle));
  }, [invRes.data?.plugins, needle, pluginsRes.data, selectedAgent]);

  const kindCounts = useMemo(() => {
    const map: Record<"all" | LibrarySyncKind, number> = {
      all: agentUnmanagedPluginsAll.length,
      skill: 0,
      mcp: 0,
      instruction: 0,
      hook: 0,
      profile: 0,
    };
    for (const { kind } of KIND_ORDER) {
      const m = activeForAgentAllKinds.get(kind)?.length ?? 0;
      const u = agentUnmanagedAllKinds.filter((g) => g.kind === kind).length;
      map[kind] = m + u;
      map.all += m + u;
    }
    return map;
  }, [activeForAgentAllKinds, agentUnmanagedAllKinds, agentUnmanagedPluginsAll.length]);

  const visibleKinds = useMemo(
    () => (kindFilter === "all" ? KIND_ORDER : KIND_ORDER.filter((k) => k.kind === kindFilter)),
    [kindFilter],
  );

  const totalEnabled = useMemo(
    () => visibleKinds.reduce((acc, { kind }) => acc + (activeForAgentAllKinds.get(kind)?.length ?? 0), 0),
    [activeForAgentAllKinds, visibleKinds],
  );

  const agentUnmanaged = useMemo(
    () => (kindFilter === "all" ? agentUnmanagedAllKinds : agentUnmanagedAllKinds.filter((g) => g.kind === kindFilter)),
    [agentUnmanagedAllKinds, kindFilter],
  );

  const agentUnmanagedPlugins = useMemo(
    () => (kindFilter === "all" ? agentUnmanagedPluginsAll : []),
    [agentUnmanagedPluginsAll, kindFilter],
  );

  const agentImportablePlugins = useMemo(
    () => (host.client.libraryPluginsInstall ? agentUnmanagedPlugins.filter((np) => Boolean(np.importSource)) : []),
    [agentUnmanagedPlugins, host.client.libraryPluginsInstall],
  );

  const agentUnmanagedPartition = useMemo(
    () => partitionBringInGroups(agentUnmanaged, host.client),
    [agentUnmanaged, host.client],
  );

  const agentUnmanagedTotal = agentUnmanaged.length + agentUnmanagedPlugins.length;
  const agentActionableTotal = agentUnmanagedPartition.actionableCount + agentImportablePlugins.length;

  const selectedName = displayNames.get(selectedAgent) ?? selectedAgent;

  const bringInAssets = async (groups: AggregatedNativeItem[], plugins: NativePluginInventoryItem[], key: string) => {
    if (groups.length === 0 && plugins.length === 0) return;
    setBusyKey(key);
    try {
      const res = await executeNativeBringIn({ client: host.client, groups, plugins });
      const { okMessage, errMessage } = describeBringInOutcome(res, t);
      if (okMessage) api.overlays.toast(okMessage, { kind: "ok" });
      if (errMessage) api.overlays.toast(errMessage, { kind: "err" });
      await invRes.refresh(true);
      if (plugins.length > 0) await pluginsRes.refresh(true);
      onChanged?.();
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="lib-by-agent">
      <div className="lib-agent-strip-row">
        <div
          className="lib-agent-strip"
          role="tablist"
          aria-label={t("library.byAgent.agentsAria")}
          onKeyDown={handleTablistArrows}
        >
          {visibleExecutors.map((ex) => {
            const count = countsByAgent.get(ex) ?? 0;
            const active = ex === selectedAgent;
            return (
              <button
                key={ex}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                className={`lib-agent-pill${active ? " is-active" : ""}`}
                onClick={() => setSelectedAgent(ex)}
              >
                <ExecLogo executor={ex} />
                <span>{displayNames.get(ex) ?? ex}</span>
                {count > 0 ? <span className="lib-count-badge num">{count}</span> : null}
              </button>
            );
          })}
        </div>
        {showAll || hiddenAgentsCount > 0 ? (
          <button
            type="button"
            className="lib-mini-pill lib-agent-more-pill"
            aria-pressed={showAll}
            onClick={() => setShowAll((v) => !v)}
          >
            {showAll ? t("library.byAgent.fewerAgents") : t("library.byAgent.moreAgents", { count: hiddenAgentsCount })}
          </button>
        ) : null}
      </div>

      <div className="lib-by-agent-head">
        <div className="lib-sync-agent-id">
          <ExecLogo executor={selectedAgent} />
          <h2>{selectedName}</h2>
          <span className="orch-pill is-muted num">{totalEnabled}</span>
        </div>
        {scope.workspace ? (
          <button type="button" className="btn xs" onClick={() => onPreviewEffective(selectedAgent)}>
            <Icon name="read" cls="xs" />
            <span>{t("library.instr.previewEffective")}</span>
          </button>
        ) : null}
      </div>

      <div
        className="lib-by-agent-kinds"
        role="tablist"
        aria-label={t("library.group.capabilities")}
        onKeyDown={handleTablistArrows}
      >
        <button
          type="button"
          role="tab"
          aria-selected={kindFilter === "all"}
          tabIndex={kindFilter === "all" ? 0 : -1}
          className={`lib-mini-pill${kindFilter === "all" ? " is-on" : ""}`}
          onClick={() => setKindFilter("all")}
        >
          <span>{t("library.byAgent.allKinds")}</span>
          {kindCounts.all > 0 ? <span className="num">({kindCounts.all})</span> : null}
        </button>
        {KIND_ORDER.map(({ kind, labelKey }) => {
          const active = kindFilter === kind;
          const count = kindCounts[kind];
          return (
            <button
              key={kind}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              className={`lib-mini-pill${active ? " is-on" : ""}`}
              onClick={() => setKindFilter(kind)}
            >
              <span>{t(labelKey)}</span>
              {count > 0 ? <span className="num">({count})</span> : null}
            </button>
          );
        })}
      </div>

      {totalEnabled === 0 && agentUnmanagedTotal === 0 ? (
        <EmptyState
          surface="doc"
          scene={needle ? "search" : "library"}
          title={needle ? t("library.noMatches") : t("library.byAgent.empty", { agent: selectedName })}
          actions={
            <div className="acts">
              {kindFilter !== "all" ? (
                <button type="button" className="btn sm" onClick={() => setKindFilter("all")}>
                  {t("library.byAgent.allKinds")}
                </button>
              ) : null}
              {onSwitchToItems ? (
                <button
                  type="button"
                  className={kindFilter !== "all" ? "btn sm ghost" : "btn sm"}
                  onClick={onSwitchToItems}
                >
                  {t("library.byAgent.switchToItems")}
                </button>
              ) : null}
            </div>
          }
        />
      ) : (
        <div className="lib-sync-stack">
          {totalEnabled === 0 && agentUnmanagedTotal > 0 ? (
            <p className="dim lib-by-agent-note">{t("library.byAgent.noActiveNote", { agent: selectedName })}</p>
          ) : null}

          {visibleKinds.map(({ kind, labelKey }) => {
            const list = activeForAgentAllKinds.get(kind);
            if (!list?.length) return null;
            return (
              <div key={kind}>
                <div className="lib-subhead">
                  <h3>{t(labelKey)}</h3>
                  <span className="orch-pill is-muted num">{list.length}</span>
                </div>
                <ul className="library-rows">
                  {list.map(({ entry, source }) => {
                    const summaryText = entrySummary(entry.resource, t);
                    const subtitle = entry.note
                      ? summaryText
                        ? `${entry.note} · ${summaryText}`
                        : entry.note
                      : summaryText;
                    const disableLabel = t("library.byAgent.disableForAgent", { agent: selectedName });
                    return (
                      <li key={entry.id} className="lib-flat-row">
                        <div className="lib-row-lead">
                          <button
                            type="button"
                            className="library-entry"
                            disabled={!onEditEntry || !!mutation.problem?.unresolved}
                            onClick={() => onEditEntry?.(entry)}
                          >
                            <LibraryItemIcon {...libraryEntryIconProps(entry)} size={34} />
                            <span className="library-entry-copy lib-entry-grow">
                              <strong>
                                <span className="ell">{entry.resource.name}</span>
                                {source !== "global" ? (
                                  <span className="orch-pill lib-inline-pill is-run">
                                    {scope.workspace?.name ?? t("library.byAgent.workspaceFallback")}
                                  </span>
                                ) : null}
                              </strong>
                              {subtitle ? <small>{subtitle}</small> : null}
                            </span>
                          </button>
                        </div>
                        <div className="acts lib-row-actions">
                          <button
                            type="button"
                            className="ibtn sm"
                            aria-label={disableLabel}
                            title={disableLabel}
                            disabled={mutation.locked}
                            onClick={() =>
                              void mutation.performItem(
                                `${entry.id}:${selectedAgent}`,
                                buildToggleTargetCommand(entry, scope.scopeWorkspaceId, selectedAgent, false),
                              )
                            }
                          >
                            <Icon name="x" cls="xs" />
                          </button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}

          {agentUnmanagedTotal > 0 ? (
            <section className="lib-found-section">
              <div className="lib-subhead">
                <div className="lib-inline-title">
                  <h3>{t("library.found.byAgentTitle", { agent: selectedName })}</h3>
                  <span className="orch-pill is-muted num">{agentUnmanagedTotal}</span>
                </div>
                {agentActionableTotal > 1 ? (
                  <button
                    type="button"
                    className="btn xs lib-soft-btn"
                    disabled={busyKey !== null}
                    onClick={() =>
                      void bringInAssets(agentUnmanaged, agentImportablePlugins, `agent:${selectedAgent}:all`)
                    }
                  >
                    {busyKey === `agent:${selectedAgent}:all` ? (
                      <span className="spin" />
                    ) : (
                      <Icon name="importData" cls="xs" />
                    )}
                    <span>{t("library.found.bringInAll", { count: agentActionableTotal })}</span>
                  </button>
                ) : null}
              </div>
              <ul className="library-rows lib-found-rows">
                {agentUnmanaged.map((group) => {
                  const meta = KIND_ORDER.find((k) => k.kind === group.kind);
                  const canHandOver = group.canHandOver && Boolean(host.client.libraryNativeHandOver);
                  return (
                    <li key={group.key} className="lib-flat-row">
                      <div className="lib-row-lead">
                        <LibraryItemIcon {...nativeItemIconProps(group)} size={34} />
                        <div className="library-entry-copy lib-entry-grow">
                          <strong>
                            <span className="mono">{group.name}</span>
                            <span className="orch-pill is-muted lib-inline-pill">
                              {meta ? t(meta.labelKey) : group.kind}
                            </span>
                          </strong>
                          <small>{group.summary}</small>
                        </div>
                      </div>
                      <div className="acts lib-row-actions">
                        {canHandOver ? (
                          <button
                            type="button"
                            className="btn xs lib-soft-btn"
                            title={t("library.found.handOverHint")}
                            disabled={busyKey !== null}
                            onClick={() => void bringInAssets([group], [], group.key)}
                          >
                            {busyKey === group.key ? <span className="spin" /> : <Icon name="importData" cls="xs" />}
                            <span>{t("library.found.handOver")}</span>
                          </button>
                        ) : !group.isLegacy && !group.hookUnmapped && host.client.libraryNativeImport ? (
                          <button
                            type="button"
                            className="btn xs lib-soft-btn"
                            title={t("library.found.importHint")}
                            disabled={busyKey !== null}
                            onClick={() => void bringInAssets([group], [], group.key)}
                          >
                            {busyKey === group.key ? <span className="spin" /> : <Icon name="importData" cls="xs" />}
                            <span>{t("library.found.bringIn")}</span>
                          </button>
                        ) : group.hookUnmapped ? (
                          <span className="orch-pill is-muted">{t("library.nativeSync.hookUnmapped")}</span>
                        ) : null}
                      </div>
                    </li>
                  );
                })}
                {agentUnmanagedPlugins.map((np) => {
                  const plugKey = `plug:${np.format}:${np.name}`;
                  return (
                    <li key={`${np.format}:${np.name}:${np.path}`} className="lib-flat-row">
                      <div className="lib-row-lead">
                        <LibraryItemIcon
                          kind="plugin"
                          name={np.name}
                          description={np.description}
                          repo={np.importSource}
                          size={34}
                        />
                        <div className="library-entry-copy lib-entry-grow">
                          <strong>
                            <span className="mono">{np.name}</span>
                            <span className="orch-pill is-muted lib-inline-pill">
                              {t("library.nativeSync.filterPlugins")}
                            </span>
                            {np.version ? (
                              <span className="orch-pill is-muted lib-inline-pill mono">v{np.version}</span>
                            ) : null}
                          </strong>
                          <small>{np.description || np.path}</small>
                        </div>
                      </div>
                      <div className="acts lib-row-actions">
                        {np.importSource && host.client.libraryPluginsInstall ? (
                          <button
                            type="button"
                            className="btn xs lib-soft-btn"
                            disabled={busyKey !== null}
                            onClick={() => void bringInAssets([], [np], plugKey)}
                          >
                            {busyKey === plugKey ? <span className="spin" /> : <Icon name="importData" cls="xs" />}
                            <span>{t("library.found.bringIn")}</span>
                          </button>
                        ) : (
                          <span className="orch-pill is-muted" title={t("library.plugins.nativeReadOnlyHint")}>
                            {t("library.plugins.nativeReadOnlyTag")}
                          </span>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          ) : null}
        </div>
      )}
    </div>
  );
}
