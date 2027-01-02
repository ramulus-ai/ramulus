import { PLUGIN_HOME, type PluginDraft, remotePluginInstallation, type Workspace } from "@ramulus/core";
import { type ReactNode, useCallback, useLayoutEffect, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { pluginCopyId, pluginSourceLabel } from "../plugins/change-routes.ts";
import { remotePluginBuild, storeBuild } from "../plugins/channel.ts";
import { sendPlugin, useDraftSupport, usePluginMutation } from "../plugins/connection.ts";
import { InstallationDetails } from "../plugins/InstallationDetails.tsx";
import { PinChangeView } from "../plugins/PinnedChangeView.tsx";
import { DraftIndex, PluginDrafts, StartDraft } from "../plugins/PluginDrafts.tsx";
import { PluginThemeButton } from "../plugins/PluginThemes.tsx";
import { PluginProblem, pluginTitle } from "../plugins/PluginView.tsx";
import { ConnectProvider } from "../plugins/ProviderSetup.tsx";
import { StoredBytes } from "../plugins/RetainedData.tsx";
import { OpenPlugins } from "../plugins/SourceTransfer.tsx";
import { openPluginTab, pluginTabKey } from "../plugins/tab.ts";
import { openPlugin, UnavailablePlugin, usePluginList } from "../plugins/WorkspacePlugins.tsx";
import { useFormTier, useShell } from "../shell/context.ts";
import { composerOf } from "../state/ui-store.ts";
import { useOverlays } from "../ui/overlays.tsx";
import { useSlidingThumb } from "../ui/use-sliding-thumb.ts";
import { focusComposerForTarget, openAgentDraftWithContext } from "./actions.tsx";
import "./plugin-hub.css";

type Section = "installed" | "discover" | "drafts" | "create";

function PluginSections({
  active,
  browse,
  select,
}: {
  active: Section;
  browse: boolean;
  select: (section: Section) => void;
}) {
  const t = useT();
  const selected = active === "create" ? "drafts" : active;
  const thumb = useSlidingThumb<HTMLElement>(selected, { measureDeps: Number(browse) });
  return (
    <nav ref={thumb.trackRef} className="seg plugin-hub-nav" aria-label={t("library.section.plugins")}>
      <span ref={thumb.thumbRef} className="rm-seg-thumb" aria-hidden="true" />
      {(["installed", "discover", "drafts"] as const).map((section) =>
        section === "discover" && !browse ? null : (
          <button
            key={section}
            type="button"
            ref={thumb.setItemRef(section)}
            aria-pressed={selected === section}
            onClick={() => select(section)}
          >
            {t(
              section === "installed"
                ? "library.installedTag"
                : section === "discover"
                  ? "library.market.discover"
                  : "plugins.drafts",
            )}
          </button>
        ),
      )}
    </nav>
  );
}

function AgentCreation({
  sourceHost,
  workspaceId,
  disabled,
  idea,
  onChange,
}: {
  sourceHost: { hostId: string; dataEpoch: string } | undefined;
  workspaceId: string;
  disabled: boolean;
  idea: string;
  onChange: (idea: string) => void;
}) {
  const t = useT();
  const api = useShell();
  return (
    <form
      className="plugin-hub-idea"
      onSubmit={(event) => {
        event.preventDefault();
        if (disabled) return;
        const key = openAgentDraftWithContext(
          api,
          workspaceId,
          [t("plugins.agentPrompt"), idea.trim()].filter(Boolean).join("\n"),
          undefined,
          { stayInPlace: true, forceNew: true, pluginCreation: sourceHost },
        );
        api.openTab(key, { dest: "workbench", forceWorkspace: true });
        onChange("");
        focusComposerForTarget(api, key);
      }}
    >
      <label>
        <span className="plugin-hub-idea-label">
          <Icon name="sparkles" />
          {t("plugins.withAgent")}
        </span>
        <input
          className="plugin-hub-prompt"
          value={idea}
          placeholder={t("plugins.idea")}
          maxLength={2000}
          onChange={(e) => onChange(e.currentTarget.value)}
        />
      </label>
      <button
        className="ibtn plugin-hub-submit"
        type="submit"
        title={t("plugins.toAgent")}
        aria-label={t("plugins.toAgent")}
        disabled={disabled}
      >
        <Icon name="arrowR" />
      </button>
    </form>
  );
}

export function PluginHub({
  workspaceId,
  diagnosticWorkspaces,
  hostPicker,
  blocked,
}: {
  workspaceId: string;
  diagnosticWorkspaces?: readonly Workspace[];
  hostPicker?: ReactNode;
  blocked?: "plugins.accessDenied" | "draft.target.noWorkspaces" | undefined;
}) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const [section, setSection] = useState<Section>("installed");
  const [draft, setDraft] = useState<string | null>(null);
  const [returnToList, setReturnToList] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [idea, setIdea] = useState("");
  const { target, data, offline, readFailure, refresh, loadMore, loadingMore } = usePluginList(
    blocked ? null : workspaceId,
  );
  const [editor, setEditor] = useState(target?.editingSession);
  if (target && target.editingSession !== editor) {
    setEditor(target.editingSession);
    setSection("installed");
    setDraft(null);
    setReturnToList(null);
    setExpanded(null);
    setIdea("");
    setQuery("");
  }
  const locale = useLocale();
  const t = useT();
  const { perform, busy, failure, clearFailure } = usePluginMutation();
  const overlays = useOverlays();
  const api = useShell();
  const scroll = useRef<HTMLDivElement>(null);
  const details = useRef<HTMLDivElement>(null);
  const focusInstallation = useRef<string | null>(null);
  // The list is shorter until the expanded row has received its details.
  const restorePosition = useCallback(() => {
    if (returnToList === null || !scroll.current) return;
    scroll.current.scrollTop = returnToList;
    setReturnToList(null);
  }, [returnToList]);
  // Retained data has no expanded details to signal when the list is ready.
  useLayoutEffect(() => {
    if (section === "installed" && data && !details.current) restorePosition();
  }, [section, data, restorePosition]);
  const safety = data?.safeMode;
  const manage = !storeBuild && data?.canManage;
  const probe = manage && !safety?.enabled && !blocked;
  const { support, loading, failed, retry } = useDraftSupport(probe ? target : null);
  const title =
    useFormTier() === "mobile" ? (
      hostPicker
    ) : (
      <div className="plugin-hub-title">
        <div className="plugin-line">
          <h1>{t("library.section.plugins")}</h1>
          <span className="pill">{t("plugins.experimental")}</span>
        </div>
        {hostPicker}
      </div>
    );
  if (!target || blocked)
    return (
      <div className="plugin-hub">
        <section className="doc plugin-hub-body plugin-stack">
          {title}
          <div className="notice" role="status">
            {t(blocked ?? "plugins.unavailable")}
          </div>
        </section>
      </div>
    );
  const hasExecutionTarget = target.workspaceId !== PLUGIN_HOME;
  const author = probe && support?.entries.includes("script");
  const browse = author && target.operator;
  // During the Host cooldown a successful read can still describe only built-ins.
  const retryScripts = probe && target.operator && target.scriptLoader && !loading && !author;
  const recheck = () => {
    retry();
    if (data?.items.some((item) => item.unavailable === "isolation_unavailable")) refresh();
  };
  const catalog = data?.items.filter(
    (item) =>
      !storeBuild ||
      item.origin === "builtin" ||
      (remotePluginBuild && remotePluginInstallation(item, target.workspaceId)),
  );
  const builtinsOnly = catalog?.every((item) => item.origin === "builtin") && !data?.retained?.length;
  const workspace = target.workspaceName ?? target.workspaceId;
  const sharedEmpty =
    remotePluginBuild && hasExecutionTarget && builtinsOnly ? t("plugins.noSharedPanels", { workspace }) : "";
  const activeSection = author && (section !== "discover" || browse) ? section : "installed";
  const select = (next: Section, id: string | null = null, returnPosition: number | null = null) => {
    focusInstallation.current = null;
    setReturnToList(returnPosition);
    setSection(next);
    setDraft(id);
    clearFailure();
    if (scroll.current) scroll.current.scrollTop = 0;
  };
  const openDraft = (id: string) => select("drafts", id);
  const reviewOriginal = (id: string) => select("drafts", id, scroll.current?.scrollTop ?? 0);
  const originalLabel = (revision: number) =>
    [t("plugins.openSourceDraft"), t("plugins.revision", { n: revision.toLocaleString(locale) })].join(" · ");
  const askAgent = (item: PluginDraft) => {
    if (!target.sourceHost || offline || target.session.aborted || !item.sourceDigest || !hasExecutionTarget) return;
    const tab = openAgentDraftWithContext(api, workspaceId, t("plugins.copyPrompt"), undefined, {
      stayInPlace: true,
      forceNew: true,
    });
    const reference = {
      ...target.sourceHost,
      workspaceId: target.workspaceId,
      draftId: item.draftId,
      revision: item.revision,
      sourceDigest: item.sourceDigest,
    };
    api.ui.getState().set((s) => ({
      comp: {
        ...s.comp,
        [tab]: {
          ...composerOf(s, tab),
          workspaceId,
          pluginEdit: { tab, address: workspaceId, title: item.title, reference },
        },
      },
    }));
    api.openTab(tab, { dest: "workbench", forceWorkspace: true });
    focusComposerForTarget(api, tab);
  };
  const toggleSafety = () => {
    if (storeBuild || !safety || !manage || busy || offline) return;
    void perform(async () => {
      const title = t(safety.enabled ? "plugins.resumeAll" : "plugins.safeMode");
      if (
        !(await overlays.confirm({
          title,
          body: t(safety.enabled ? "plugins.resumeExplanation" : "plugins.safetyExplanation"),
        }))
      )
        return;
      await sendPlugin(target, "plugin.safeMode", {
        workspaceId: target.workspaceId,
        enabled: !safety.enabled,
        expectedRevision: safety.revision,
      });
      setExpanded(null);
      select("installed");
      refresh();
    });
  };
  const needle = query.trim().normalize("NFKC").toLowerCase();
  const matches = (...fields: string[]) =>
    !needle || fields.some((field) => field.normalize("NFKC").toLowerCase().includes(needle));
  // Disambiguate against the full catalog before filtering so a search cannot
  // make two copies look like one, or change the identity of a selected row.
  const titles = new Set<string>();
  const seen = new Set<string>();
  const repeats = new Set<string>();
  const rows = catalog?.map((item) => {
    const title = pluginTitle(t, item.origin, item.title);
    const source = !storeBuild
      ? pluginSourceLabel(t, item, false)
      : item.origin === "private"
        ? t("plugins.sharedPanel", { workspace })
        : "";
    titles.add(title.normalize("NFKC").toLowerCase());
    const key = JSON.stringify([title, source]).normalize("NFKC").toLowerCase();
    if (seen.has(key)) repeats.add(key);
    seen.add(key);
    return { item, title, source, key };
  });
  const items = rows?.filter(({ item, title, source }) => matches(title, source, item.installationId, ...item.actions));
  const retained =
    !storeBuild && manage ? data?.retained?.filter((item) => matches(item.title, item.installationId)) : undefined;
  return (
    <div className="plugin-hub" ref={scroll}>
      <section className="doc plugin-hub-body plugin-stack" aria-label={t("plugins.workspace")}>
        <header className="head-row plugin-hub-top">
          {title}
          {!storeBuild && author ? <PluginSections active={activeSection} browse={!!browse} select={select} /> : null}
          <div className="acts">
            {!storeBuild && author && activeSection !== "create" ? (
              <button type="button" className="btn sm" disabled={offline || busy} onClick={() => select("create")}>
                <Icon name="plus" cls="sm" />
                {t("plugins.fromTemplate")}
              </button>
            ) : null}
            {!storeBuild && safety && !safety.enabled && manage && (author || !builtinsOnly) ? (
              <button
                type="button"
                disabled={busy || offline}
                className="ibtn"
                aria-label={t("plugins.safeMode")}
                title={t("plugins.safeMode")}
                onClick={toggleSafety}
              >
                <Icon name="shield" />
              </button>
            ) : null}
          </div>
        </header>
        {safety?.enabled ? (
          <div role="status" className="plugin-warning plugin-line">
            <span className="plugin-grow">{t("plugins.paused")}</span>
            {!storeBuild && manage ? (
              <button type="button" className="btn sm" disabled={busy || offline} onClick={toggleSafety}>
                {t("plugins.resumeAll")}
              </button>
            ) : null}
          </div>
        ) : null}
        {(!data || (probe && loading)) && !offline ? <span role="status">{t("common.loading")}</span> : null}
        {retryScripts && !offline ? (
          <div className="plugin-line plugin-caption" role="status">
            <span className="plugin-grow">{t("plugins.scriptsPaused")}</span>
            <button type="button" className="btn xs" onClick={recheck}>
              {t("right.refresh")}
            </button>
          </div>
        ) : probe && failed && !offline ? (
          <PluginProblem reason="unavailable" refresh={retry} />
        ) : null}
        {builtinsOnly &&
        (!sharedEmpty || !!catalog?.length) &&
        !offline &&
        !safety?.enabled &&
        !retryScripts &&
        (storeBuild || !manage || (support && !author)) ? (
          <span className="plugin-caption">{sharedEmpty || t("plugins.builtinOnly")}</span>
        ) : null}
        {offline || failure ? (
          <PluginProblem
            reason={readFailure ?? (offline ? "offline" : (failure ?? ""))}
            refresh={
              target.online
                ? () => {
                    clearFailure();
                    refresh();
                  }
                : undefined
            }
          />
        ) : null}
        {!storeBuild && activeSection === "discover" && support ? (
          <OpenPlugins
            target={target}
            features={support.features}
            select={openDraft}
            installed={data?.items}
            manage={(id) => {
              select("installed");
              setQuery("");
              setExpanded(id);
              focusInstallation.current = id;
            }}
          />
        ) : !storeBuild && activeSection === "create" && support ? (
          <div className="plugin-hub-new plugin-stack">
            <h2>{t("plugins.template")}</h2>
            <StartDraft
              target={target}
              hub
              hubSupport={support}
              select={openDraft}
              offline={offline}
              refresh={refresh}
            />
          </div>
        ) : !storeBuild && activeSection === "drafts" ? (
          <DraftIndex
            target={target}
            hub
            sync={support?.features.includes("personal-github") === true}
            askAgent={hasExecutionTarget && target.operator && target.sourceHost ? askAgent : undefined}
            selected={draft}
            setSelected={(id) =>
              id === null && returnToList !== null ? select("installed", null, returnToList) : select("drafts", id)
            }
          />
        ) : data ? (
          <>
            {!storeBuild && author && target.operator && hasExecutionTarget ? (
              <AgentCreation
                sourceHost={target.sourceHost}
                workspaceId={workspaceId}
                disabled={offline}
                idea={idea}
                onChange={setIdea}
              />
            ) : null}
            {rows && (rows.length + (data.retained?.length ?? 0) > 4 || titles.size < rows.length || query) ? (
              <input
                className="input"
                type="search"
                placeholder={t("shell.search")}
                aria-label={t("shell.search")}
                value={query}
                onChange={(e) => setQuery(e.currentTarget.value)}
              />
            ) : null}
            {!items?.length && !retained?.length && !data.cursor && !offline ? (
              <div className="plugin-hub-empty" role="status">
                <Icon name="puzzle" />
                {needle ? t("library.noMatches") : sharedEmpty || t("plugins.empty")}
              </div>
            ) : null}
            <div className="plugin-hub-list">
              {!storeBuild &&
                retained?.map(({ installationId, generation, title, storedBytes, reinstall }) => (
                  <div className="plugin-line plugin-entry plugin-hub-item" key={installationId}>
                    <span className="plugin-hub-emblem" aria-hidden="true">
                      <Icon name="history" />
                    </span>
                    <span className="plugin-grow">
                      <strong dir="auto">{title}</strong> · <code>{pluginCopyId(installationId)}</code>
                      <StoredBytes bytes={storedBytes} />
                    </span>
                    <div className="plugin-line plugin-entry-actions">
                      {reinstall && browse && !offline && target.online && !target.session.aborted ? (
                        <button
                          type="button"
                          className="btn xs"
                          aria-label={[
                            originalLabel(reinstall.latestRevision),
                            title,
                            pluginCopyId(installationId),
                          ].join(" · ")}
                          disabled={busy}
                          onClick={() =>
                            reinstall.agentId
                              ? overlays.dialog(
                                  () => (
                                    <PluginDrafts
                                      target={target}
                                      initial={installationId}
                                      agentId={reinstall.agentId}
                                    />
                                  ),
                                  { title: t("plugins.openSourceDraft") },
                                )
                              : reviewOriginal(installationId)
                          }
                        >
                          {originalLabel(reinstall.latestRevision)}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="btn xs ghost"
                        title={t("plugins.deleteData")}
                        aria-label={[t("plugins.deleteData"), title, pluginCopyId(installationId)].join(" · ")}
                        disabled={busy || offline}
                        onClick={() =>
                          void perform(async () => {
                            if (
                              !(await overlays.confirm({
                                title: t("plugins.deleteData"),
                                signal: target.editingSession,
                                body: [title, pluginCopyId(installationId), t("plugins.irreversible")].join(" · "),
                                danger: true,
                              }))
                            )
                              return;
                            await sendPlugin(target, "plugin.data.delete", {
                              workspaceId: target.workspaceId,
                              installationId,
                              expectedGeneration: generation,
                            });
                            refresh();
                          })
                        }
                      >
                        {t("common.delete")}
                      </button>
                    </div>
                  </div>
                ))}
              {items?.map(({ item, title, source, key }) => {
                const { installationId, generation, origin, status } = item;
                const byline = repeats.has(key) ? [source, pluginCopyId(installationId)].join(" · ") : source;
                const label = item.sourceCredit || repeats.has(key) ? [title, byline].join(" · ") : title;
                const active = status === "active";
                const isExpanded = expanded === installationId;
                const detailsLabel = t(isExpanded ? "graph.inspector.close" : "genui.kit.details");
                const identity = (
                  <>
                    <span className="plugin-hub-emblem" aria-hidden="true">
                      <Icon
                        name={
                          origin === "builtin"
                            ? "sliders"
                            : item.tab
                              ? "panelL"
                              : item.theme
                                ? "palette"
                                : item.provider
                                  ? "server"
                                  : "puzzle"
                        }
                      />
                    </span>
                    <span className="plugin-grow">
                      <span className="plugin-hub-name">
                        <strong dir="auto">{title}</strong>
                        {manage ? <Icon name="chev" cls="sm" /> : null}
                      </span>
                      <span className="plugin-caption">
                        {byline && <bdi>{byline}</bdi>}
                        {origin === "builtin" && !manage ? <span>{t("plugins.read")}</span> : null}
                        {status === "disabled" ? <span>{t("plugins.inactive")}</span> : null}
                      </span>
                      {item.restoredGeneration ? (
                        <span className="plugin-caption plugin-state-changes" role="status">
                          {t("plugins.recoveredVersion", { n: item.restoredGeneration.toLocaleString(locale) })}
                        </span>
                      ) : null}
                    </span>
                  </>
                );
                const paused = origin !== "builtin" && safety?.enabled;
                const tab = storeBuild ? null : pluginTabKey(target, item);
                const openLabel = t(tab ? "plugins.openTab" : "shell.enterDest");
                const change = () =>
                  void perform(async () => {
                    await sendPlugin(target, active ? "plugin.disable" : "plugin.enable", {
                      workspaceId: target.workspaceId,
                      installationId,
                      expectedGeneration: generation,
                    });
                    refresh();
                  });
                return (
                  <div
                    className="plugin-line plugin-entry plugin-hub-item"
                    key={installationId}
                    ref={(row) => {
                      if (row && focusInstallation.current === installationId) {
                        focusInstallation.current = null;
                        row
                          .querySelector<HTMLButtonElement>("button[aria-expanded=true]")
                          ?.focus({ preventScroll: true });
                        row.scrollIntoView?.({ block: "start" });
                      }
                    }}
                  >
                    {manage ? (
                      <button
                        type="button"
                        className="plugin-hub-summary"
                        aria-expanded={isExpanded}
                        aria-label={`${detailsLabel} · ${label}`}
                        title={detailsLabel}
                        onClick={() => setExpanded(isExpanded ? null : installationId)}
                      >
                        {identity}
                      </button>
                    ) : (
                      <div className="plugin-hub-summary">{identity}</div>
                    )}
                    {item.unavailable ? <UnavailablePlugin item={item} target={target} offline={offline} /> : null}
                    {status === "quarantined" ? <span className="plugin-warning">{t("plugins.blocked")}</span> : null}
                    <div className="plugin-line plugin-entry-actions">
                      {!storeBuild && !paused && item.theme && (
                        <PluginThemeButton item={item} target={target} disabled={busy || offline} />
                      )}
                      {!storeBuild && !paused && !offline && hasExecutionTarget ? (
                        <PinChangeView target={target} item={item} />
                      ) : null}
                      {!storeBuild && data?.canManage && item.provider ? (
                        <ConnectProvider item={item} target={target} disabled={busy || offline || !!paused} />
                      ) : null}
                      {!item.summaryOnly && (
                        <button
                          type="button"
                          className="btn sm"
                          disabled={busy || offline || !active || paused || !!item.unavailable || !hasExecutionTarget}
                          aria-label={`${openLabel} · ${label}`}
                          title={hasExecutionTarget ? target.workspaceName : t("studio.noWorkspace")}
                          onClick={() => {
                            if (!storeBuild && tab) return openPluginTab(api, target, item, data?.safeMode?.revision);
                            void perform(() =>
                              openPlugin(
                                overlays,
                                workspaceId,
                                target,
                                item,
                                origin === "builtin" && target.workspaceName
                                  ? `${title} · ${target.workspaceName}`
                                  : title,
                                data?.safeMode?.revision,
                              ),
                            );
                          }}
                        >
                          {openLabel}
                        </button>
                      )}
                      {!storeBuild && data?.canManage ? (
                        <button
                          type="button"
                          className={`switch${active ? " on" : ""}`}
                          role="switch"
                          aria-checked={active}
                          aria-label={label}
                          disabled={busy || offline || (!active && (paused || status !== "disabled"))}
                          onClick={change}
                        />
                      ) : null}
                    </div>
                    {manage && isExpanded ? (
                      <div className="plugin-hub-details plugin-stack" ref={details}>
                        <InstallationDetails
                          key={generation}
                          target={target}
                          diagnosticWorkspaces={diagnosticWorkspaces}
                          item={item}
                          refresh={refresh}
                          onReady={returnToList === null ? undefined : restorePosition}
                          openDraft={browse ? reviewOriginal : undefined}
                        />
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
            {(!storeBuild || remotePluginBuild) && data.cursor ? (
              <button type="button" className="btn sm" disabled={loadingMore || offline || busy} onClick={loadMore}>
                {t(loadingMore ? "common.loading" : "library.market.loadMore")}
              </button>
            ) : null}
          </>
        ) : null}
      </section>
    </div>
  );
}
