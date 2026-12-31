import { useLayoutEffect, useState } from "react";
import { useT } from "../i18n.tsx";
import { useShell, useTabHidden } from "../shell/context.ts";
import { useUi } from "../state/ui-store.ts";
import { useOverlays } from "../ui/overlays.tsx";
import { wsAndRest } from "../workbench/keys.ts";
import { openHostPluginCatalog } from "../workbench/model/plugin-workspace.ts";
import { pluginSourceLabel } from "./change-routes.ts";
import { pluginPreview, storeBuild } from "./channel.ts";
import { usePluginMutation } from "./connection.ts";
import { PluginProblem, PreviousPluginFrame } from "./PluginView.tsx";
import { ScriptActions } from "./ScriptActions.tsx";
import { pluginTabKey } from "./tab.ts";
import { useViewOwner } from "./view-owner.ts";
import { invoke, panelAction, UnavailablePlugin, usePluginList } from "./WorkspacePlugins.tsx";

interface PanelRun {
  id: string;
  generation: number;
  session: AbortSignal;
  safetyRevision: number | undefined;
}

// Parking a tab suspends its projections. Keep the Host lease in this mounted
// instance so returning to it can read the same view without running it again.
export function PluginTab({ tabKey }: { tabKey: string }) {
  const api = useShell();
  const t = useT();
  const overlays = useOverlays();
  const hidden = useTabHidden();
  const { ws, rest } = wsAndRest(tabKey);
  const id = rest.split(":")[0];
  const { target, data, offline, readFailure, refresh, loadMore, loadingMore } = usePluginList(
    pluginPreview && !storeBuild && id ? ws : null,
    id,
  );
  const item = data?.items.find((row) => row.installationId === id);
  const safetyRevision = data?.safeMode?.revision;
  const ready = !!(target && item && !offline && !data?.safeMode?.enabled && pluginTabKey(target, item) === tabKey);
  const owner = useViewOwner();
  const [run, setRun] = useState<PanelRun | null>(null);
  const { perform, busy, failure } = usePluginMutation();
  const entry = useUi((s) => s.pluginTabs[tabKey]);
  const current = run && run.session === target?.session && run.safetyRevision === safetyRevision ? run : null;
  const changed = current && current.generation !== item?.generation;

  useLayoutEffect(() => {
    if (hidden || !target || !data || offline) return;
    const state = api.ui.getState();
    if (entry !== state.pluginTabs[tabKey]) return;
    if (!ready || !item) {
      owner.clear();
      setRun(null);
      if (state.pluginTabs[tabKey]) {
        const pluginTabs = { ...state.pluginTabs };
        delete pluginTabs[tabKey];
        state.set(() => ({ pluginTabs }));
      }
      return;
    }
    const request = entry?.request;
    if (request || entry?.title !== item.title)
      state.set((s) => ({ pluginTabs: { ...s.pluginTabs, [tabKey]: { title: item.title } } }));
    if (
      !request ||
      (current && !changed) ||
      request.session !== target.session ||
      request.session.aborted ||
      request.safetyRevision !== safetyRevision ||
      request.generation !== item.generation ||
      request.digest !== item.digest ||
      item.selectionActions?.includes("open")
    )
      return;
    void perform(async () => {
      const id = await owner.show(invoke(target, item));
      if (!target.session.aborted) setRun({ id, session: target.session, generation: item.generation, safetyRevision });
    });
  }, [
    api.ui,
    tabKey,
    entry,
    hidden,
    target,
    data,
    offline,
    ready,
    item,
    current,
    changed,
    safetyRevision,
    owner,
    perform,
  ]);

  if (hidden) return null;
  function content() {
    if (!target) return <PluginProblem reason="unavailable" />;
    if (offline)
      return <PluginProblem reason={readFailure ?? "offline"} refresh={target.online ? refresh : undefined} />;
    if (!data) return <span role="status">{t("common.loading")}</span>;
    if (data.safeMode?.enabled) return <PluginProblem reason="safe_mode" refresh={refresh} />;
    if (!item && loadMore)
      return (
        <button type="button" className="btn sm" disabled={loadingMore} onClick={loadMore}>
          {t(loadingMore ? "common.loading" : "library.market.loadMore")}
        </button>
      );
    if (!item || item.status === "removed") return <PluginProblem reason="not_found" refresh={refresh} />;
    if (item.status !== "active") return <PluginProblem reason={item.status} refresh={refresh} />;
    if (item.unavailable) return <UnavailablePlugin target={target} item={item} offline={offline} />;
    if (!ready) return <PluginProblem reason="scope_changed" refresh={refresh} />;
    return (
      <>
        <div className="plugin-line plugin-caption">
          <bdi className="plugin-grow">{pluginSourceLabel(t, item)}</bdi>
          <bdi>{[target.remoteName, target.workspaceName].filter(Boolean).join(" · ")}</bdi>
        </div>
        {failure ? <PluginProblem reason={failure} /> : null}
        {busy || (!current && entry?.request) ? (
          <span role="status">{t("common.loading")}</span>
        ) : changed && current ? (
          <>
            <div className="plugin-line">
              <span className="plugin-grow" role="status">
                {t("plugins.changedVersion")}
              </span>
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  owner.clear();
                  setRun(null);
                }}
              >
                {t("right.refresh")}
              </button>
            </div>
            <PreviousPluginFrame
              target={target}
              runId={current.id}
              item={item}
              generation={current.generation}
              catalogSeq={data.seq}
            />
          </>
        ) : (
          <ScriptActions
            key={item.generation}
            target={target}
            item={item}
            initial={current?.id ?? null}
            openPanelAction={data.canManage ? panelAction(overlays, safetyRevision) : undefined}
            rememberModel={() => {}}
            clear={() => {
              owner.clear();
              setRun(null);
            }}
            invoke={async (action, input, handle) => {
              const id = await owner.show(invoke(target, item, undefined, action, input, handle));
              if (!target.session.aborted)
                setRun(
                  action === "open"
                    ? { id, session: target.session, generation: item.generation, safetyRevision }
                    : null,
                );
              return id;
            }}
          />
        )}
      </>
    );
  }

  return (
    <div className="plugin-tab">
      <section className="plugin-stack plugin-script">
        {content()}
        {!ready && target && !offline && data ? (
          <div className="plugin-line">
            <button
              type="button"
              className="btn sm"
              onClick={() => openHostPluginCatalog(api, api.host.directory?.sourceForWorkspace(ws)?.key)}
            >
              {t("plugins.openPlugins")}
            </button>
          </div>
        ) : null}
      </section>
    </div>
  );
}
