import type { PluginCatalog, PluginInstallation } from "@ramulus/core";
import { type RefObject, useLayoutEffect, useState } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useUi, useUiStore } from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { changeRoutes, panelIdentity, pluginSourceLabel } from "./change-routes.ts";
import { storeBuild } from "./channel.ts";
import { type PluginTarget, usePluginMutation } from "./connection.ts";
import { type OpenPanelAction, PluginProblem, PluginRunView, PreviousPluginFrame, pluginTitle } from "./PluginView.tsx";
import { type OpenedView, useViewOwner } from "./view-owner.ts";

const panel = { slot: "workspace.panel" } as const;
function key(target: PluginTarget) {
  return `plugin-panel/${target.operator ? "operator" : "device"}/${target.id}`;
}

export function usePanelPreference(target: PluginTarget | null) {
  return useUi((s) => (target && !storeBuild ? s.changePlugin[key(target)] : undefined));
}

/** A half-height Inspector needs room for the file filter, one row and commit controls.
 * Use the actual panel height, since the sheet, keyboard and zoom can change it. */
export function useInlineChangeView(target: PluginTarget | null, ref: RefObject<HTMLElement | null>) {
  const preference = usePanelPreference(target);
  const [inline, setInline] = useState(false);
  useLayoutEffect(() => {
    const node = ref.current;
    if (!preference || !node || typeof ResizeObserver === "undefined") return;
    const update = (height: number) => setInline(height >= 490);
    update(node.clientHeight);
    const observer = new ResizeObserver(([entry]) => {
      if (entry) update(entry.contentRect.height);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [preference, ref]);
  return !!preference && inline;
}

export function PinChangeView({ target, item }: { target: PluginTarget; item: PluginInstallation }) {
  const ui = useUiStore();
  const t = useT();
  const preference = usePanelPreference(target);
  const id = panelIdentity(item);
  if (
    !id ||
    !changeRoutes(item, target.workspaceId, panel, {
      operator: target.operator,
      paused: false,
      store: storeBuild,
    }).length ||
    storeBuild
  )
    return null;
  const pinned = preference === id;
  const label = t(pinned ? "plugins.unpinPanel" : "plugins.pinPanel");
  return (
    <button
      type="button"
      className="ibtn sm"
      aria-label={item.origin === "private" ? `${label} · ${item.title} · ${pluginSourceLabel(t, item)}` : label}
      title={label}
      aria-pressed={pinned}
      onClick={() => {
        if (target.session.aborted) return;
        ui.getState().set((s) => {
          const name = key(target);
          const next = { ...s.changePlugin };
          const clear = next[name] === id;
          delete next[name];
          if (!clear) next[name] = id;
          return { changePlugin: Object.fromEntries(Object.entries(next).slice(-64)) };
        });
      }}
    >
      <Icon name="pin" cls="xs" />
    </button>
  );
}

interface PanelProps {
  openPanelAction?: OpenPanelAction | undefined;
  target: PluginTarget;
  item: PluginInstallation;
  start: (target: PluginTarget, item: PluginInstallation) => Promise<OpenedView>;
}

export function PinnedChangeView({
  openPanelAction,
  target,
  data,
  offline,
  start,
  compact,
}: {
  target: PluginTarget | null;
  data: PluginCatalog | null;
  offline: boolean;
  start: PanelProps["start"];
  openPanelAction?: OpenPanelAction | undefined;
  compact?: ((target: PluginTarget, item: PluginInstallation) => void) | undefined;
}) {
  const t = useT();
  const preference = usePanelPreference(target);
  if (!preference || !target || !data || offline || storeBuild) return null;
  const item = data.items.find((candidate) => panelIdentity(candidate) === preference);
  if (
    !item ||
    !changeRoutes(item, target.workspaceId, panel, {
      operator: target.operator,
      paused: !!data.safeMode?.enabled,
      store: storeBuild,
    }).length
  )
    return null;
  if (compact) {
    const name = `${pluginTitle(t, item.origin, item.title)} · ${pluginSourceLabel(t, item)}`;
    return (
      <button
        type="button"
        className="ibtn sm plugin-pin-launch"
        title={name}
        aria-label={name}
        onClick={() => compact(target, item)}
      >
        <Icon name="pin" cls="sm" />
      </button>
    );
  }
  return (
    <Panel
      key={`${target.id}/${preference}/${item.entry ?? "builtin"}/${item.origin === "builtin" ? item.generation : (data.safeMode?.revision ?? 0)}`}
      target={target}
      item={item}
      catalogSeq={data.seq}
      openPanelAction={openPanelAction}
      start={start}
    />
  );
}

/** A pin is local layout, never consent to run at startup or when a revision changes. */
function Panel({ target, item, start, catalogSeq, openPanelAction }: PanelProps & { catalogSeq: number }) {
  const t = useT();
  const { perform, busy, failure } = usePluginMutation();
  const owner = useViewOwner();
  const [opened, setOpened] = useState(false);
  const [run, setRun] = useState<{ id: string; session: AbortSignal; generation: number } | null>(null);
  const refresh = () =>
    void perform(async () => {
      const id = await owner.show(start(target, item));
      if (!target.session.aborted) setRun({ id, session: target.session, generation: item.generation });
    });
  const title = pluginTitle(t, item.origin, item.title);
  const label = item.origin === "private" ? `${title} · ${pluginSourceLabel(t, item)}` : title;
  return (
    <div className="plugin-pinned">
      <Disclosure
        variant="card"
        summary={<bdi title={label}>{label}</bdi>}
        onToggle={(open) => {
          setOpened(open);
          if (open) refresh();
          else {
            owner.clear();
            setRun(null);
          }
        }}
      >
        {opened ? (
          <div className="plugin-stack">
            <div className="plugin-line">
              <span className="plugin-caption plugin-grow">
                <bdi>{pluginSourceLabel(t, item)}</bdi>
              </span>
              <button
                type="button"
                className="ibtn sm"
                aria-label={t("right.refresh")}
                disabled={busy}
                onClick={refresh}
              >
                <Icon name="reload" cls="xs" />
              </button>
              <PinChangeView item={item} target={target} />
            </div>
            {busy ? <span role="status">{t("common.loading")}</span> : null}
            {failure ? <PluginProblem reason={failure} /> : null}
            {run?.session === target.session ? (
              run.generation === item.generation ? (
                <PluginRunView
                  key={run.id}
                  target={target}
                  runId={run.id}
                  installed={item}
                  openPanelAction={openPanelAction}
                />
              ) : (
                <>
                  <span role="status">{t("plugins.changedVersion")}</span>
                  <PreviousPluginFrame
                    key={run.id}
                    target={target}
                    runId={run.id}
                    generation={run.generation}
                    item={item}
                    catalogSeq={catalogSeq}
                  />
                </>
              )
            ) : null}
          </div>
        ) : null}
      </Disclosure>
    </div>
  );
}
