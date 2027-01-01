import type { PluginDetails, PluginInstallation } from "@ramulus/core";
import { type ReactNode, useLayoutEffect, useRef } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { pluginSourceLabel } from "./change-routes.ts";
import { type PluginTarget, sendPlugin, type usePluginMutation } from "./connection.ts";
import { stateChanges } from "./RetainedData.tsx";
import { DependencyChanges } from "./VersionChanges.tsx";

type Previous = PluginDetails["history"][number];

export function canRestore(data: PluginDetails, previous: Previous) {
  const { actions } = data.installation;
  return (
    !previous.rollbackUnavailable &&
    previous.source === data.source &&
    previous.actions.length === actions.length &&
    previous.actions.every((id, i) => actions[i] === id)
  );
}

export function useInstallationActions(
  target: PluginTarget,
  item: PluginInstallation,
  perform: ReturnType<typeof usePluginMutation>["perform"],
  refresh: () => void,
) {
  const t = useT();
  const locale = useLocale();
  const overlays = useOverlays();
  const { installationId, generation, digest, pinned, status, dataLocked } = item;
  // The overlay may outlive its card or its authorization. Pinning does not advance the generation.
  const scope = JSON.stringify([target.id, installationId, generation, digest, pinned, status, dataLocked]);
  const active = useRef<{ scope: string; signal: AbortSignal } | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    active.current = { scope, signal: AbortSignal.any([target.session, controller.signal]) };
    return () => controller.abort();
  }, [scope, target.session]);
  const confirm = (title: string, detail: string, action: () => Promise<unknown>, changes?: ReactNode) =>
    void perform(async () => {
      const signal = active.current?.scope === scope ? active.current.signal : null;
      if (!signal || signal.aborted) return;
      const approved = await overlays.confirm({
        signal,
        title,
        body: (
          <div className="plugin-stack">
            <strong>
              <bdi>{item.title}</bdi>
            </strong>
            <bdi className="plugin-caption">{pluginSourceLabel(t, item)}</bdi>
            <span>{detail}</span>
            {changes}
          </div>
        ),
        danger: true,
      });
      if (!approved || signal.aborted) return;
      await action();
      refresh();
    });
  const restore = (previous: Previous, hasDraft: boolean) =>
    confirm(
      t("plugins.restore"),
      [
        ...(previous.draftRevision
          ? [t("plugins.revision", { n: previous.draftRevision.toLocaleString(locale) })]
          : []),
        previous.digest.slice(0, 12),
        ...stateChanges(t, previous.stateChange, "restore"),
        ...(hasDraft ? [t("plugins.restoreLeavesDraft")] : []),
      ].join(" · "),
      () =>
        sendPlugin(target, "plugin.rollback", {
          workspaceId: target.workspaceId,
          installationId,
          expectedGeneration: generation,
          digest: previous.digest,
          generation: previous.generation,
          ...(previous.stateChange ? { stateReview: previous.stateChange.review } : {}),
        }),
      previous.dependencyChanges !== undefined ? <DependencyChanges changes={previous.dependencyChanges} /> : undefined,
    );
  return { confirm, restore };
}
