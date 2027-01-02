import {
  type PluginCatalog,
  type PluginChangeSlot,
  type PluginInstallation,
  remotePluginCommand,
  remotePluginInstallation,
  storeRanking,
} from "@ramulus/core";
import { useCallback, useEffect, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { type Overlays, useOverlays } from "../ui/overlays.tsx";
import { BunRepair, localBunRepair } from "./BunRepair.tsx";
import {
  type ChangeRoute,
  type ChangeScope,
  changeRoutes,
  changeScope,
  pluginSourceLabel,
  samePluginInstallation,
} from "./change-routes.ts";
import { remotePluginBuild, storeBuild } from "./channel.ts";
import {
  type PluginTarget,
  samePluginEditor,
  sendPlugin,
  usePluginMutation,
  usePluginProjection,
  usePluginTarget,
} from "./connection.ts";
import { ModelOutcome } from "./ModelReview.tsx";
import { PinChangeView, PinnedChangeView } from "./PinnedChangeView.tsx";
import { type OpenPanelAction, PluginProblem, PluginRunView, PreviousPluginFrame, pluginTitle } from "./PluginView.tsx";
import { ScriptActions, TextToolAccess } from "./ScriptActions.tsx";
import { TextTrial } from "./TextTrial.tsx";
import { rememberTextAction } from "./text-actions.ts";
import { type OpenedView, openedView, useViewOwner } from "./view-owner.ts";

const empty: PluginCatalog = { canManage: false, items: [], seq: 0, cursor: null };

export function UnavailablePlugin({
  item,
  target,
  offline,
}: {
  item: PluginInstallation;
  target: PluginTarget;
  offline: boolean;
}) {
  const t = useT();
  if (!storeBuild) {
    const hint = localBunRepair(item, target, offline);
    if (hint) return <BunRepair hint={hint} showActions={hint.actions.length < item.actions.length} />;
  }
  return (
    <span className="plugin-warning" role="status">
      {t(
        item.dataLocked
          ? "plugins.dataLocked"
          : item.unavailable === "isolation_unavailable"
            ? "plugins.isolationMissing"
            : "plugins.viewUnsupported",
      )}
    </span>
  );
}

// Load another batch only on request, even when a Host keeps returning cursors.
const catalogBatch = 16;

export function usePluginList(workspaceId: string | null, selectionTool?: string, retirePanel?: () => void) {
  const target = usePluginTarget(workspaceId);
  const [extension, setExtension] = useState<{ target: PluginTarget; pages: number; previous: PluginCatalog }>();
  const more = extension?.target === target ? extension : undefined;
  if (extension && !more) setExtension(undefined);
  const load = useCallback(
    async (signal: AbortSignal): Promise<PluginCatalog> => {
      if (!target) return empty;
      const { api, workspaceId } = target;
      const page = await api.list(workspaceId, undefined, signal);
      if ((storeBuild && !remotePluginBuild) || !page.cursor) return page;
      // Revalidate the event sequence before continuing a previous batch.
      const prefix = more?.previous.seq === page.seq ? more.previous : undefined;
      const items = [...(prefix ?? page).items];
      const retained = [...((prefix ?? page).retained ?? [])];
      let cursor = (prefix ?? page).cursor;
      const limit = (more?.pages ?? 0) + catalogBatch;
      for (let pages = prefix && more ? more.pages : 1; cursor && pages < limit; pages++) {
        signal.throwIfAborted();
        const next = await api.list(workspaceId, cursor, signal);
        if (next.cursor && (next.cursor <= cursor || (!next.items.length && !next.retained?.length)))
          throw new Error("stale_frame");
        items.push(...next.items);
        retained.push(...(next.retained ?? []));
        cursor = next.cursor;
      }
      return { ...page, items, cursor, retained };
    },
    [target, more],
  );
  const projection = usePluginProjection(target, "list", load, ({ events, reset }, current) => {
    if (retirePanel && (reset || events.some((e) => e.type === "plugin.access.changed"))) {
      // A later grant may include the same version. Never reuse a previously shared frame.
      retirePanel();
      return "retire";
    }
    const changes = events.filter((e) => e.type === "plugin.installation.changed" && e.seq > current.seq);
    // Replacing a selection is a local edit. Suspend the open result even
    // when a new generation is active, before the catalog request returns.
    if (selectionTool && changes.length) {
      const item = current.items.find((item) => item.installationId === selectionTool);
      if (
        item &&
        changes.some(
          (e) =>
            e.resourceId === selectionTool &&
            (e.revision > item.generation || (e.revision === item.generation && e.status !== "active")),
        )
      )
        return "suspend";
    }
    const withdrawn = changes.filter((e) => e.status !== "active");
    if (withdrawn.length) {
      const items = current.items.filter(
        (item) => !withdrawn.some((e) => e.resourceId === item.installationId && e.revision >= item.generation),
      );
      if (items.length !== current.items.length) return { interim: { ...current, items } };
    }
    return events.some(
      (e) =>
        e.type === "plugin.installation.changed" ||
        e.type === "plugin.access.changed" ||
        (e.type === "plugin.draft.changed" &&
          current.retained?.some(
            (row) =>
              row.installationId === e.resourceId && row.reinstall && row.reinstall.latestRevision !== e.revision,
          )),
    );
  });
  const loadMore = () => {
    const previous = projection.data;
    if (target && previous?.cursor && !projection.offline)
      setExtension({ target, previous, pages: (more?.pages ?? 0) + catalogBatch });
  };
  return {
    target,
    ...projection,
    ...(projection.data?.cursor ? { loadMore, loadingMore: more?.previous === projection.data } : {}),
  };
}

export async function invoke(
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
  const request = { ...scope, input, resourceRefs: refs };
  if (storeBuild) {
    const allowed =
      plugin.origin === "builtin"
        ? storeRanking(plugin, target.workspaceId) && actionId === "open"
        : remotePluginBuild &&
          paths === undefined &&
          selection === undefined &&
          remotePluginInstallation(plugin, target.workspaceId) &&
          remotePluginCommand("plugin.invoke", request);
    if (!allowed) throw new Error("unsupported_channel");
  }
  if (!selection && paths) {
    if (!paths.length || paths.length > 1000) throw new Error("quota_exceeded");
    const { handle } = await sendPlugin(target, "plugin.selection", { ...scope, paths });
    if (!handle) throw new Error("scope_changed");
    refs.push(handle);
  }
  return openedView(target, await sendPlugin(target, "plugin.invoke", request));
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
      // A selected text tool must never implicitly run the plugin's panel.
      if (!text && opensScriptPanel(plugin, route)) initial = await invoke(target, plugin, paths);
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
      const model = matches ? previous.model : undefined;
      return {
        seq: previous.seq ?? 0,
        outcome:
          model?.status === "completed"
            ? model
            : model?.status === "unknown" || model?.status === "declined"
              ? { status: model.status }
              : undefined,
      };
    },
    [target, item.installationId, item.generation, runId],
  );
  const { data, offline } = usePluginProjection(target, `prior/${runId}`, load, () => false, false);
  if (offline) return <ModelOutcome status="unknown" />;
  return data?.outcome ? <ModelOutcome {...data.outcome} /> : null;
}

// A panel may open the standard form, never supply a resource handle or
// invoke a tool. Keep the panel mounted so a cancelled decision loses no text.
export function panelAction(overlays: Overlays, safetyRevision: number | undefined): OpenPanelAction {
  return (target, plugin, actionId, note) => {
    if (
      storeBuild ||
      !target.operator ||
      !target.online ||
      target.session.aborted ||
      plugin.origin !== "private" ||
      plugin.entry !== "script" ||
      plugin.view !== "open" ||
      actionId === "open" ||
      !plugin.actions.includes(actionId) ||
      plugin.unavailableActions?.includes(actionId)
    )
      return;
    overlays.dialog(
      (close) => (
        <PluginDialog
          close={close}
          workspaceId={target.address}
          origin={target}
          plugin={plugin}
          initial={null}
          route={undefined}
          text={undefined}
          proposal={{ actionId, note }}
          safetyRevision={safetyRevision}
        />
      ),
      { title: `${plugin.title} · ${actionId}` },
    );
  };
}

function PluginDialog({
  close,
  proposal,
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
  proposal?: { actionId: string; note: string | undefined };
  route: ChangeRoute | undefined;
  safetyRevision: number | undefined;
}) {
  const paths = route && route.scope.slot !== "workspace.panel" ? route.scope.paths : undefined;
  const t = useT();
  const overlays = useOverlays();
  const shared = remotePluginBuild && plugin.origin === "private";
  const [retired, setRetired] = useState(false);
  const { target, data, offline, readFailure, refresh, loadMore, loadingMore } = usePluginList(
    workspaceId,
    text?.replace ? plugin.installationId : undefined,
    shared ? () => setRetired(true) : undefined,
  );
  const locale = useLocale();
  const owner = useViewOwner(initial);
  const [view, setView] = useState({
    runId: initial?.runId ?? null,
    generation: plugin.generation,
    safetyRevision,
    session: origin.session,
  });
  const [lastModel, setLastModel] = useState<string | null>(null);
  const { perform, busy, failure } = usePluginMutation();
  // An interrupted stream can remount the trial in the same session. Keep
  // edits only in this dialog and require a click before sending them again.
  const trialInput = useState<string>();
  const [resumedDigest, setResumedDigest] = useState<string>();
  const [trial, setTrial] = useState<"opening" | "shown" | "paused">("opening");
  const openedText =
    !storeBuild &&
    !!(
      text ||
      (!proposal && !route && plugin.entry === "script" && plugin.actions.length === 1 && plugin.textActions?.length)
    );
  if (openedText) {
    if (trial === "opening" && data && !offline) setTrial("shown");
    else if (trial !== "paused" && (offline || (trial === "shown" && !data))) setTrial("paused");
  }
  const current = data?.items.find(
    (p) =>
      p.workspaceId === plugin.workspaceId && p.installationId === plugin.installationId && p.origin === plugin.origin,
  );
  const changedScope = !target || !samePluginEditor(target, origin);
  // The dialog independently revalidates a selection from the hub. A later
  // batch can still contain it, so don't treat an incomplete list as withdrawal.
  const laterPage = shared && !current && data?.cursor && plugin.installationId > data.cursor;
  const expired =
    shared &&
    (retired ||
      changedScope ||
      offline ||
      target.session !== origin.session ||
      (data &&
        !laterPage &&
        (!current ||
          !remotePluginInstallation(current, target.workspaceId) ||
          current.generation !== plugin.generation ||
          current.digest !== plugin.digest)));
  useEffect(() => {
    if (expired) {
      owner.clear();
      setRetired(true);
    }
  }, [expired, owner]);
  if (expired && !offline)
    return (
      <div className="plugin-stack plugin-dialog">
        <div className="plugin-line" role="status">
          <span className="plugin-grow">{t("plugins.sharedPanelExpired")}</span>
          <button type="button" className="btn sm" onClick={close}>
            {t("plugins.backToList")}
          </button>
        </div>
      </div>
    );
  if (changedScope || expired) return <PluginProblem reason={offline ? (readFailure ?? "offline") : "scope_changed"} />;
  if (laterPage && loadMore)
    return (
      <div className="plugin-stack plugin-dialog">
        <button type="button" className="btn sm" disabled={loadingMore} onClick={loadMore}>
          {t(loadingMore ? "common.loading" : "library.market.loadMore")}
        </button>
      </div>
    );
  // Keep the open ranking mounted only for a transient disconnect. A denied
  // read, a different session or a new installation cannot inherit its rows.
  if (offline && (readFailure || !data || view.session !== target.session || !storeRanking(plugin, target.workspaceId)))
    return <PluginProblem reason={readFailure ?? "offline"} refresh={target.online ? refresh : undefined} />;
  if (!data) return <span role="status">{t("common.loading")}</span>;
  if (!current || current.status === "removed") return <PluginProblem reason="not_found" />;
  if (current.status !== "active") return <PluginProblem reason={current.status} refresh={refresh} />;
  if (current.origin !== "builtin" && data.safeMode?.enabled)
    return <PluginProblem reason="safe_mode" refresh={refresh} />;
  if (current.unavailable) return <UnavailablePlugin item={current} target={target} offline={offline} />;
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
  if (
    proposal &&
    (!currentView ||
      view.session !== target.session ||
      !target.operator ||
      !data.canManage ||
      current.digest !== plugin.digest ||
      current.entry !== "script" ||
      !current.actions.includes(proposal.actionId) ||
      current.unavailableActions?.includes(proposal.actionId) ||
      (proposal.note !== undefined &&
        !current.textActions?.some(
          (a) => a.actionId === proposal.actionId && new TextEncoder().encode(proposal.note).length <= a.maxBytes,
        )))
  )
    return <PluginProblem reason="scope_changed" />;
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
  const refreshView = () =>
    void perform(async () => {
      setLastModel(null);
      setView({
        runId: await owner.show(invoke(target, current, paths)),
        generation: current.generation,
        safetyRevision: data.safeMode?.revision,
        session: target.session,
      });
    });
  if (openedText && (origin.session !== target.session || origin.session.aborted))
    return <PluginProblem reason="scope_changed" />;
  if (view.session !== target.session) {
    // An explicit refresh can reopen the same read-only ranking. Other
    // actions still require a fresh selection or review after a restart.
    const resume =
      currentView && !paths && !proposal && storeRanking(current, target.workspaceId) ? refreshView : resetView;
    return (
      <div className="plugin-stack plugin-dialog">
        {!storeBuild && target.operator && lastModel && currentView ? (
          <PreviousModelOutcome target={target} item={current} runId={lastModel} />
        ) : null}
        <PluginProblem reason={failure ?? "restart"} refresh={busy ? undefined : resume} />
      </div>
    );
  }
  const script = !storeBuild && current.entry === "script";
  const textTool = script && openedText;
  const source = shared ? (
    <span className="plugin-caption">
      {t("plugins.sharedPanel", { workspace: target.workspaceName ?? target.workspaceId })}
    </span>
  ) : storeBuild ? null : (
    <div className="plugin-line">
      <bdi className="plugin-grow plugin-caption">{pluginSourceLabel(t, current)}</bdi>
      {current.origin === "private" && !textTool && target.workspaceName ? (
        <bdi className="plugin-caption">{[target.remoteName, target.workspaceName].filter(Boolean).join(" · ")}</bdi>
      ) : null}
      {route?.scope.slot === "workspace.panel" ? <PinChangeView target={target} item={current} /> : null}
    </div>
  );
  if (textTool) {
    const hint = current.textActions?.find((a) => a.actionId === (text?.actionId ?? current.actions[0]));
    // Only a direct automatic restoration in this same session may offer a
    // new preview. Ordinary updates and changes of authority retire the input.
    const restored = current.restoredGeneration;
    const recovered =
      restored !== undefined &&
      restored < plugin.generation &&
      current.generation === plugin.generation + 1 &&
      view.safetyRevision === data.safeMode?.revision &&
      !route &&
      !proposal &&
      current.origin === "private";
    if (
      !hint ||
      !current.actions.includes(hint.actionId) ||
      current.unavailableActions?.includes(hint.actionId) ||
      (!recovered && (!currentView || current.digest !== plugin.digest)) ||
      !target.operator ||
      !data.canManage ||
      !data.safeMode
    )
      return <PluginProblem reason="scope_changed" />;
    const apply = text?.replace;
    return (
      <div className="plugin-stack plugin-dialog">
        {source}
        {recovered ? (
          <span className="plugin-caption" role="status">
            {t("plugins.recoveredVersion", { n: restored.toLocaleString(locale) })}
          </span>
        ) : null}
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
            input: trialInput,
            resume:
              trial === "paused" || (recovered && resumedDigest !== current.digest)
                ? () => {
                    setTrial("shown");
                    setResumedDigest(current.digest);
                  }
                : undefined,
            onSuccess: () => rememberTextAction(target, current, hint.actionId),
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
          item={
            proposal
              ? { ...current, actions: [proposal.actionId] }
              : paths && route
                ? { ...current, actions: [route.action] }
                : current
          }
          note={proposal?.note}
          openPanelAction={
            !proposal && !paths && data.canManage ? panelAction(overlays, data.safeMode?.revision) : undefined
          }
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
        <PluginRunView
          key={view.runId}
          target={target}
          runId={view.runId}
          installed={current}
          catalogOffline={offline}
        />
      ) : (
        <span role="status">{t("plugins.changedVersion")}</span>
      )}
      {failure && !offline ? <PluginProblem reason={failure} /> : null}
      {!offline && !shared ? (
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
              refreshView();
            }}
          >
            <Icon name="reload" cls="xs" />
            {t("right.refresh")}
          </button>
        </div>
      ) : null}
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
  return usePluginLaunchers(workspaceId).openChangePlugins;
}

export function usePluginLaunchers(workspaceId: string | null) {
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
  return {
    replyTarget: target?.online && target.operator && target.scriptLoader ? target : null,
    openChangePlugins: target?.online ? launch : undefined,
  };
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
  const { target, data, offline, readFailure, refresh, loadMore, loadingMore } = usePluginList(workspaceId);
  const t = useT();
  const overlays = useOverlays();
  if (!target || origin.session !== target.session || !samePluginEditor(target, origin) || offline)
    return <PluginProblem reason={readFailure ?? "offline"} refresh={refresh} />;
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
              aria-label={[t(route.review ? "genui.kit.details" : "shell.enterDest"), label, source, route.action].join(
                " · ",
              )}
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
      {data.cursor ? (
        <button type="button" className="btn sm" disabled={loadingMore} onClick={loadMore}>
          {t(loadingMore ? "common.loading" : "library.market.loadMore")}
        </button>
      ) : null}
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
      openPanelAction={catalog.data?.canManage ? panelAction(overlays, catalog.data.safeMode?.revision) : undefined}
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
