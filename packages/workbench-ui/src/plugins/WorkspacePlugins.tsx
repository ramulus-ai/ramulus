import type { PluginCatalog, PluginChangeSlot, PluginInstallation } from "@ramulus/core";
import { useCallback, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { type Overlays, useOverlays } from "../ui/overlays.tsx";
import {
  type ChangeRoute,
  type ChangeScope,
  changeRoutes,
  changeScope,
  pluginSourceLabel,
  samePluginInstallation,
} from "./change-routes.ts";
import { storeBuild } from "./channel.ts";
import {
  type PluginTarget,
  samePluginEditor,
  sendPlugin,
  usePluginMutation,
  usePluginProjection,
  usePluginTarget,
} from "./connection.ts";
import { InstallationDetails } from "./InstallationDetails.tsx";
import { ModelOutcome } from "./ModelReview.tsx";
import { PinChangeView, PinnedChangeView } from "./PinnedChangeView.tsx";
import { PluginDrafts } from "./PluginDrafts.tsx";
import { PluginProblem, PluginRunView, PreviousPluginFrame, pluginTitle } from "./PluginView.tsx";
import { StoredBytes } from "./RetainedData.tsx";
import { ScriptActions, TextToolAccess } from "./ScriptActions.tsx";
import { TextTrial } from "./TextTrial.tsx";
import { type OpenedView, openedView, useViewOwner } from "./view-owner.ts";

const empty: PluginCatalog = { canManage: false, items: [], seq: 0, cursor: null };

export function usePluginList(workspaceId: string | null) {
  const target = usePluginTarget(workspaceId);
  const load = useCallback(
    async (signal: AbortSignal) => {
      if (!target) return empty;
      const { api, workspaceId } = target;
      const page = await api.list(workspaceId, undefined, signal);
      if (storeBuild) return page;
      const items = [...page.items];
      const retained = [...(page.retained ?? [])];
      let cursor = page.cursor;
      let pages = 1;
      while (cursor && pages++ < 10) {
        signal.throwIfAborted();
        const next = await api.list(workspaceId, cursor, signal);
        if (next.cursor && next.cursor <= cursor) throw new Error("stale_frame");
        items.push(...next.items);
        retained.push(...(next.retained ?? []));
        cursor = next.cursor;
      }
      return { ...page, items, cursor, retained };
    },
    [target],
  );
  const projection = usePluginProjection(target, "list", load, ({ events }) =>
    events.some((e) => e.type === "plugin.installation.changed" || e.type === "plugin.access.changed"),
  );
  return { target, ...projection };
}

async function invoke(
  target: PluginTarget,
  plugin: PluginInstallation,
  paths?: string[],
  actionId = plugin.actions[0],
  input: unknown = {},
  selection?: string,
) {
  if (!actionId) throw new Error("incompatible_contract");
  const scope = {
    workspaceId: target.workspaceId,
    installationId: plugin.installationId,
    generation: plugin.generation,
    actionId,
  };
  const refs: string[] = selection ? [selection] : [];
  if (!selection && paths) {
    if (!paths.length || paths.length > 1000) throw new Error("quota_exceeded");
    const { handle } = await sendPlugin(target, "plugin.selection", { ...scope, paths });
    if (!handle) throw new Error("scope_changed");
    refs.push(handle);
  }
  if (
    storeBuild &&
    (plugin.origin !== "builtin" || plugin.installationId !== "builtin-changes-ranking" || actionId !== "open")
  )
    throw new Error("unsupported_channel");
  return openedView(target, await sendPlugin(target, "plugin.invoke", { ...scope, input, resourceRefs: refs }));
}

function opensScriptPanel(plugin: PluginInstallation, route?: ChangeRoute) {
  return (
    !route?.review &&
    plugin.actions[0] === "open" &&
    !plugin.unavailableActions?.includes("open") &&
    plugin.view === "open" &&
    !plugin.selectionActions?.includes("open")
  );
}

export interface TextLaunch {
  actionId: string;
  input?: string;
  replace?: (result: string) => boolean;
}

export async function openPlugin(
  overlays: Overlays,
  workspaceId: string,
  target: PluginTarget,
  plugin: PluginInstallation,
  title: string,
  safetyRevision: number | undefined,
  route?: ChangeRoute,
  text?: TextLaunch,
) {
  const paths = route && route.scope.slot !== "workspace.panel" ? route.scope.paths : undefined;
  let initial: OpenedView | null = null;
  try {
    if (!storeBuild && plugin.entry === "script") {
      if (opensScriptPanel(plugin, route)) initial = await invoke(target, plugin, paths);
    } else initial = await invoke(target, plugin, paths);
    overlays.dialog(
      (close) => (
        <PluginDialog
          close={close}
          text={text}
          workspaceId={workspaceId}
          origin={target}
          plugin={plugin}
          initial={initial}
          route={route}
          safetyRevision={safetyRevision}
        />
      ),
      { title },
    );
  } catch (error) {
    initial?.release();
    overlays.dialog(() => <PluginProblem reason={error instanceof Error ? error.message : "unavailable"} />, { title });
  }
}

/** Read only the outcome after a process change. The old session's handles,
 * file selection and prompt must never return to an interactive view. */
function PreviousModelOutcome({
  target,
  item,
  runId,
}: {
  target: PluginTarget;
  item: PluginInstallation;
  runId: string;
}) {
  const load = useCallback(
    async (signal: AbortSignal) => {
      const previous = await target.api.run(target.workspaceId, runId, signal);
      const matches =
        previous.workspaceId === target.workspaceId &&
        previous.installationId === item.installationId &&
        previous.generation === item.generation &&
        previous.runId === runId;
      const status = matches ? previous.model?.status : undefined;
      return { seq: previous.seq ?? 0, status };
    },
    [target, item.installationId, item.generation, runId],
  );
  const { data, offline } = usePluginProjection(target, `prior/${runId}`, load, () => false, false);
  if (offline) return <ModelOutcome status="unknown" />;
  const status = data?.status;
  if (status === "unknown" || status === "completed" || status === "declined") return <ModelOutcome status={status} />;
  return null;
}

function PluginDialog({
  close,
  text,
  workspaceId,
  origin,
  plugin,
  initial,
  route,
  safetyRevision,
}: {
  workspaceId: string;
  origin: PluginTarget;
  close: () => void;
  text: TextLaunch | undefined;
  plugin: PluginInstallation;
  initial: OpenedView | null;
  route: ChangeRoute | undefined;
  safetyRevision: number | undefined;
}) {
  const paths = route && route.scope.slot !== "workspace.panel" ? route.scope.paths : undefined;
  const t = useT();
  const { target, data, offline, refresh } = usePluginList(workspaceId);
  const owner = useViewOwner(initial);
  const [view, setView] = useState({
    runId: initial?.runId ?? null,
    generation: plugin.generation,
    safetyRevision,
    session: origin.session,
  });
  const [lastModel, setLastModel] = useState<string | null>(null);
  const { perform, busy, failure } = usePluginMutation();
  if (!target || !samePluginEditor(target, origin) || offline)
    return <PluginProblem reason="offline" refresh={refresh} />;
  if (!data) return <span role="status">{t("common.loading")}</span>;
  const current = data.items.find(
    (p) =>
      p.workspaceId === plugin.workspaceId && p.installationId === plugin.installationId && p.origin === plugin.origin,
  );
  if (!current || current.status === "removed") return <PluginProblem reason="not_found" />;
  if (current.status !== "active") return <PluginProblem reason={current.status} refresh={refresh} />;
  if (current.origin !== "builtin" && data.safeMode?.enabled)
    return <PluginProblem reason="safe_mode" refresh={refresh} />;
  if (current.unavailable)
    return (
      <span role="status">
        {t(
          current.dataLocked
            ? "plugins.dataLocked"
            : current.unavailable === "isolation_unavailable"
              ? "plugins.isolationMissing"
              : "plugins.viewUnsupported",
        )}
      </span>
    );
  if (!samePluginInstallation(plugin, current)) return <PluginProblem reason="scope_changed" />;
  // The user chose an action. Never reinterpret it as a different action or
  // automatically replay it in a newly installed generation.
  if (current.entry !== plugin.entry || current.actions[0] !== plugin.actions[0])
    return <PluginProblem reason="incompatible_contract" />;
  if (
    route &&
    !changeRoutes(current, target.workspaceId, route.scope, {
      operator: target.operator && data.canManage,
      paused: !!data.safeMode?.enabled,
      store: storeBuild,
    }).some((candidate) => candidate.action === route.action && candidate.review === route.review)
  )
    return <PluginProblem reason="scope_changed" />;
  // A safe-mode cycle invalidates private views even if the installation did not change.
  const currentView =
    current.generation === view.generation &&
    (current.origin === "builtin" || view.safetyRevision === data.safeMode?.revision);
  const resetView = () => {
    owner.clear();
    setLastModel(null);
    setView({
      runId: null,
      generation: current.generation,
      session: target.session,
      safetyRevision: data.safeMode?.revision,
    });
  };
  if (view.session !== target.session)
    return (
      <div className="plugin-stack plugin-dialog">
        {!storeBuild && target.operator && lastModel && currentView ? (
          <PreviousModelOutcome target={target} item={current} runId={lastModel} />
        ) : null}
        <PluginProblem reason="restart" refresh={resetView} />
      </div>
    );
  const source = storeBuild ? null : (
    <div className="plugin-line">
      <bdi className="plugin-grow plugin-caption">{pluginSourceLabel(t, current)}</bdi>
      {route?.scope.slot === "workspace.panel" ? <PinChangeView target={target} item={current} /> : null}
    </div>
  );
  const script = !storeBuild && current.entry === "script";
  if (script && (text || (!route && current.actions.length === 1 && current.textActions?.length))) {
    const hint = current.textActions?.find((a) => a.actionId === (text?.actionId ?? current.actions[0]));
    if (
      !hint ||
      !currentView ||
      current.digest !== plugin.digest ||
      !target.operator ||
      !data.canManage ||
      !data.safeMode
    )
      return <PluginProblem reason="scope_changed" />;
    const apply = text?.replace;
    return (
      <div className="plugin-stack plugin-dialog">
        {source}
        <TextTrial
          target={target}
          draftId={current.installationId}
          revision={current.generation}
          digest={current.digest}
          actionId={hint.actionId}
          maxBytes={hint.maxBytes}
          offline={offline}
          sample={text?.input ?? ""}
          installed={{
            safetyRevision: data.safeMode.revision,
            replace: apply
              ? (result) => {
                  if (target.session.aborted || !apply(result)) return false;
                  close();
                  return true;
                }
              : undefined,
          }}
        />
        {!text && !offline ? <TextToolAccess target={target} item={current} actionId={hint.actionId} /> : null}
      </div>
    );
  }
  if (script && currentView) {
    return (
      <div className="plugin-stack plugin-dialog plugin-script">
        {source}
        <ScriptActions
          key={current.generation}
          target={target}
          item={route ? { ...current, actions: [route.action] } : current}
          allowedPaths={route?.review ? paths : undefined}
          initial={view.runId}
          rememberModel={setLastModel}
          clear={() => {
            owner.clear();
            setView((previous) => ({ ...previous, runId: null }));
          }}
          invoke={async (id, input, handle) => {
            const runId = await owner.show(invoke(target, current, paths, id, input, handle));
            const panel = id === "open" && opensScriptPanel(current, route);
            setView((previous) => ({ ...previous, runId: panel ? runId : null }));
            return runId;
          }}
        />
      </div>
    );
  }
  return (
    <div className="plugin-stack plugin-dialog">
      {source}
      {currentView && view.runId ? (
        <PluginRunView key={view.runId} target={target} runId={view.runId} installed={current} />
      ) : (
        <span role="status">{t("plugins.changedVersion")}</span>
      )}
      {failure ? <PluginProblem reason={failure} /> : null}
      <div className="plugin-line">
        <button
          type="button"
          className="btn sm"
          disabled={!target.online || busy}
          onClick={() => {
            if (script && (!view.runId || !opensScriptPanel(current, route))) {
              resetView();
              return;
            }
            void perform(async () => {
              setLastModel(null);
              setView({
                runId: await owner.show(invoke(target, current, paths)),
                generation: current.generation,
                safetyRevision: data.safeMode?.revision,
                session: target.session,
              });
            });
          }}
        >
          <Icon name="reload" cls="xs" />
          {t("right.refresh")}
        </button>
      </div>
      {!storeBuild && !currentView && view.runId && view.safetyRevision === data.safeMode?.revision ? (
        <PreviousPluginFrame
          key={view.runId}
          target={target}
          runId={view.runId}
          generation={view.generation}
          item={current}
          catalogSeq={data.seq}
        />
      ) : null}
    </div>
  );
}

/** Opening a file or a conversation must not subscribe each row to the catalog.
 * Resolve the authorized list once the operator asks for the picker. */
export function useChangePlugins(workspaceId: string | null) {
  const target = usePluginTarget(storeBuild ? null : workspaceId);
  const t = useT();
  const overlays = useOverlays();
  const launch = useCallback(
    (slot: PluginChangeSlot, paths?: readonly string[]) => {
      if (!target || !workspaceId || target.session.aborted) return;
      const scope = changeScope(slot, paths);
      overlays.dialog(
        (close) =>
          scope ? (
            <ChangePicker origin={target} workspaceId={workspaceId} scope={scope} close={close} />
          ) : (
            <PluginProblem reason="quota_exceeded" />
          ),
        { title: t("plugins.forChanges") },
      );
    },
    [overlays, t, target, workspaceId],
  );
  return target?.online ? launch : undefined;
}

function ChangePicker({
  workspaceId,
  origin,
  scope,
  close,
}: {
  workspaceId: string;
  origin: PluginTarget;
  scope: ChangeScope;
  close: () => void;
}) {
  const { target, data, offline, refresh } = usePluginList(workspaceId);
  const t = useT();
  const overlays = useOverlays();
  if (!target || origin.session !== target.session || !samePluginEditor(target, origin) || offline)
    return <PluginProblem reason="offline" refresh={refresh} />;
  if (!data) return <span role="status">{t("common.loading")}</span>;
  const choices = data.items.flatMap((item) =>
    changeRoutes(item, target.workspaceId, scope, {
      operator: target.operator && data.canManage,
      paused: !!data.safeMode?.enabled,
      store: storeBuild,
    }).map((route) => ({ item, route })),
  );
  const paths = scope.slot === "workspace.panel" ? undefined : scope.paths;
  return (
    <div className="plugin-stack plugin-dialog">
      <div className="plugin-stack plugin-preview">
        <span>{t(paths ? "plugins.currentPaths" : "plugins.read")}</span>
        {paths ? (
          <div className="plugin-staged">
            {paths.map((path) => (
              <div key={path}>
                <bdi>{path}</bdi>
              </div>
            ))}
          </div>
        ) : null}
      </div>
      {choices.length === 0 ? <span role="status">{t("plugins.empty")}</span> : null}
      {choices.map(({ item, route }) => {
        const label = pluginTitle(t, item.origin, item.title);
        const source = pluginSourceLabel(t, item);
        return (
          <div className="plugin-line plugin-entry" key={`${item.installationId}/${route.action}`}>
            <div className="plugin-grow">
              <strong>
                <bdi>{label}</bdi>
              </strong>
              <div className="plugin-caption">
                <bdi>{source}</bdi>
                {route.action !== "open" ? (
                  <>
                    {" "}
                    · <code>{route.action}</code>
                  </>
                ) : null}
              </div>
              {route.review ? <div className="plugin-caption">{t("plugins.selectedRead")}</div> : null}
            </div>
            {!storeBuild && !route.review && scope.slot === "workspace.panel" ? (
              <PinChangeView target={target} item={item} />
            ) : null}
            <button
              type="button"
              className="btn sm"
              onClick={() => {
                close();
                void openPlugin(overlays, workspaceId, target, item, label, data.safeMode?.revision, route);
              }}
            >
              {t(route.review ? "genui.kit.details" : "shell.enterDest")}
            </button>
          </div>
        );
      })}
      {data.cursor ? <span role="status">{t("plugins.scope")}</span> : null}
    </div>
  );
}

type ChangeList = ReturnType<typeof usePluginList>;
export function PinnedChanges({ catalog, compact = false }: { catalog: ChangeList; compact?: boolean }) {
  const t = useT();
  const overlays = useOverlays();
  if (storeBuild) return null;
  return (
    <PinnedChangeView
      {...catalog}
      start={invoke}
      compact={
        compact
          ? (target, item) => {
              const action = item.actions[0];
              if (action)
                void openPlugin(
                  overlays,
                  target.address,
                  target,
                  item,
                  pluginTitle(t, item.origin, item.title),
                  catalog.data?.safeMode?.revision,
                  {
                    scope: { slot: "workspace.panel" },
                    action,
                    review: false,
                  },
                );
            }
          : undefined
      }
    />
  );
}

export function ChangesPlugin({
  workspaceId,
  paths,
  catalog,
}: {
  workspaceId: string;
  paths?: string[] | undefined;
  catalog: ChangeList;
}) {
  const { target, data, offline } = catalog;
  const t = useT();
  const overlays = useOverlays();
  const launch = useChangePlugins(workspaceId);
  const scope = changeScope(paths ? "selection" : "workspace.panel", paths);
  const choices =
    target && scope
      ? data?.items.flatMap((item) =>
          changeRoutes(item, target.workspaceId, scope, {
            operator: target.operator && !!data.canManage,
            paused: !!data.safeMode?.enabled,
            store: storeBuild,
          }).map((route) => ({ item, route })),
        )
      : undefined;
  if (!target || !data || choices?.length === 0) return null;
  const only = choices?.length === 1 && choices[0]?.item.origin === "builtin" ? choices[0] : null;
  const label = t(only ? "plugins.ranking" : "plugins.forChanges");
  return (
    <button
      type="button"
      className="ibtn sm"
      aria-label={label}
      title={label}
      disabled={offline || (!only && !launch)}
      onClick={() =>
        only
          ? void openPlugin(overlays, workspaceId, target, only.item, label, data.safeMode?.revision, only.route)
          : launch?.(paths ? "selection" : "workspace.panel", paths)
      }
    >
      <Icon name="sliders" cls="sm" />
    </button>
  );
}

export function WorkspacePlugins({ workspace, query }: { workspace: { id: string; name: string }; query: string }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const { target, data, offline, refresh } = usePluginList(workspace.id);
  const locale = useLocale();
  const t = useT();
  const { perform, busy, failure } = usePluginMutation();
  const overlays = useOverlays();
  if (!target) return null;
  const items = data?.items.filter((item) =>
    pluginTitle(t, item.origin, item.title).toLowerCase().includes(query.trim().toLowerCase()),
  );
  const safety = data?.safeMode;
  const retained =
    storeBuild || !data?.canManage
      ? undefined
      : data.retained?.filter((item) => item.title.toLowerCase().includes(query.trim().toLowerCase()));
  const canBrowse = !storeBuild && !safety?.enabled && data?.canManage && target.operator;
  if (items && !items.length && !retained?.length && !offline && !safety?.enabled && (!canBrowse || query.trim()))
    return null;
  return (
    <section className="plugin-card" aria-label={t("library.workspace")}>
      <div className="plugin-line">
        <strong className="plugin-grow">
          {t("library.workspace")} · {workspace.name}
        </strong>
        {!storeBuild && safety && data?.canManage ? (
          <button
            type="button"
            disabled={busy || offline}
            className="btn sm"
            aria-pressed={safety.enabled}
            onClick={() =>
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
                refresh();
              })
            }
          >
            {t(safety.enabled ? "plugins.resumeAll" : "plugins.safeMode")}
          </button>
        ) : null}
        {!storeBuild && !safety?.enabled && data?.canManage ? (
          <button
            type="button"
            className="btn sm"
            disabled={offline}
            onClick={() => overlays.dialog(() => <PluginDrafts target={target} />, { title: t("plugins.drafts") })}
          >
            {t("plugins.drafts")}
          </button>
        ) : null}
        {canBrowse ? (
          <button
            type="button"
            className="btn sm"
            disabled={offline}
            onClick={() =>
              overlays.dialog(() => <PluginDrafts target={target} gallery />, { title: t("plugins.openPlugins") })
            }
          >
            {t("plugins.openPlugins")}
          </button>
        ) : null}

        <button type="button" className="ibtn sm" aria-label={t("right.refresh")} onClick={refresh}>
          <Icon name="reload" cls="sm" />
        </button>
      </div>
      {safety?.enabled ? (
        <div role="status" className="plugin-warning">
          {t("plugins.paused")}
        </div>
      ) : null}
      {!data && !offline ? <span role="status">{t("common.loading")}</span> : null}
      {offline || failure ? <PluginProblem reason={offline ? "offline" : (failure ?? "")} refresh={refresh} /> : null}
      {!storeBuild &&
        retained?.map(({ installationId, generation, title, storedBytes }) => (
          <div className="plugin-line plugin-entry" key={installationId}>
            <bdi className="plugin-grow">{title}</bdi>
            <StoredBytes bytes={storedBytes} />
            <button
              type="button"
              className="btn xs ghost"
              disabled={busy || offline}
              onClick={() =>
                void perform(async () => {
                  if (
                    !(await overlays.confirm({
                      title: t("plugins.deleteData"),
                      body: [title, t("plugins.irreversible")].join(" · "),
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
              {t("plugins.deleteData")}
            </button>
          </div>
        ))}
      {items?.map((item) => {
        const { installationId, generation, origin, status } = item;
        const title = pluginTitle(t, origin, item.title);
        const active = status === "active";
        const paused = origin !== "builtin" && safety?.enabled;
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
          <div className="plugin-line plugin-entry" key={installationId}>
            {!storeBuild && data?.canManage ? (
              <button
                type="button"
                className={`switch${active ? " on" : ""}`}
                role="switch"
                aria-checked={active}
                aria-label={title}
                disabled={busy || offline || (!active && (paused || status !== "disabled"))}
                onClick={change}
              />
            ) : null}
            <span className="plugin-grow">
              <strong dir="auto">{title}</strong>{" "}
              <span className="plugin-caption">
                {!storeBuild ? (
                  <>
                    <bdi>{pluginSourceLabel(t, item)}</bdi> ·{" "}
                  </>
                ) : null}
                <code>{item.digest.slice(0, 8)}</code>
              </span>
              {item.restoredGeneration ? (
                <span className="plugin-caption plugin-state-changes" role="status">
                  {t("plugins.recoveredVersion", { n: item.restoredGeneration.toLocaleString(locale) })}
                </span>
              ) : null}
            </span>
            {item.unavailable ? (
              <span className="plugin-warning" role="status">
                {t(
                  item.dataLocked
                    ? "plugins.dataLocked"
                    : item.unavailable === "isolation_unavailable"
                      ? "plugins.isolationMissing"
                      : "plugins.viewUnsupported",
                )}
              </span>
            ) : null}
            {status === "quarantined" ? <span className="plugin-warning">{t("plugins.blocked")}</span> : null}
            <div className="plugin-line plugin-entry-actions">
              {!storeBuild && !paused && !offline ? <PinChangeView target={target} item={item} /> : null}
              {!storeBuild && data?.canManage ? (
                <button
                  className="btn xs ghost"
                  type="button"
                  aria-expanded={expanded === installationId}
                  onClick={() => setExpanded(expanded === installationId ? null : installationId)}
                >
                  {t(expanded === installationId ? "graph.inspector.close" : "genui.kit.details")}
                  <Icon name="chev" cls="xs" />
                </button>
              ) : null}
              <button
                type="button"
                className="btn sm"
                disabled={busy || offline || !active || paused || !!item.unavailable}
                onClick={() =>
                  void perform(() => openPlugin(overlays, workspace.id, target, item, title, data?.safeMode?.revision))
                }
              >
                {t("shell.enterDest")}
              </button>
            </div>
            {!storeBuild && data?.canManage && expanded === installationId ? (
              <InstallationDetails key={generation} target={target} item={item} refresh={refresh} />
            ) : null}
          </div>
        );
      })}
    </section>
  );
}
