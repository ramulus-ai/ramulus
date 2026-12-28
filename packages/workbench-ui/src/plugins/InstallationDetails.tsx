import type { PluginDetails, PluginInstallation } from "@ramulus/core";
import { useEffect, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { useOverlays } from "../ui/overlays.tsx";
import { type PluginTarget, sendPlugin, usePluginMutation } from "./connection.ts";
import { Diagnostics, RecentRuns } from "./Diagnostics.tsx";
import { PluginDrafts } from "./PluginDrafts.tsx";
import { PluginProblem } from "./PluginView.tsx";
import { StoredBytes, stateChanges } from "./RetainedData.tsx";

export function InstallationDetails({
  target,
  item,
  refresh,
}: {
  target: PluginTarget;
  item: PluginInstallation;
  refresh: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const overlays = useOverlays();
  const { failure, perform, busy } = usePluginMutation();
  const [snapshot, setSnapshot] = useState<{ data: PluginDetails; session: AbortSignal; id: number } | null>(null);
  const [failed, setFailed] = useState(false);
  const [refreshId, reload] = useState(0);
  const { installationId, generation, pinned } = item;
  const data =
    snapshot?.session === target.session &&
    snapshot.data.installation.workspaceId === target.workspaceId &&
    snapshot.data.installation.installationId === installationId
      ? snapshot.data
      : null;
  const scope = { workspaceId: target.workspaceId, installationId, expectedGeneration: generation };
  useEffect(() => {
    if (!target.online || target.session.aborted) return;
    const controller = new AbortController();
    void target.api
      .details(target.workspaceId, installationId, controller.signal)
      .then((next) => {
        if (controller.signal.aborted || target.session.aborted) return;
        if (next.installation.generation !== generation) {
          refresh();
          return;
        }
        setSnapshot({ data: next, session: target.session, id: refreshId });
        setFailed(false);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [installationId, generation, target, refresh, refreshId]);
  const confirm = (title: string, detail: string, action: () => Promise<unknown>) =>
    void perform(async () => {
      if (!(await overlays.confirm({ title, body: `${item.title} · ${detail}`, danger: true }))) return;
      await action();
      refresh();
    });
  if (failed || !target.online || target.session.aborted || (data && generation !== data.installation.generation))
    return (
      <PluginProblem
        reason={failed ? "unavailable" : "offline"}
        refresh={() => {
          setFailed(false);
          setSnapshot(null);
          reload((value) => value + 1);
          refresh();
        }}
      />
    );
  if (!data) return <span role="status">{t("common.loading")}</span>;
  const draft = data.authoring;
  return (
    <div className="plugin-stack plugin-details">
      <div className="plugin-line">
        <span className="plugin-grow">
          {t(
            data.source === "state"
              ? "plugins.privateScript"
              : data.source === "selection"
                ? "plugins.selectedRead"
                : data.source === "sample"
                  ? "plugins.sample"
                  : "plugins.read",
          )}
        </span>
        <code>{new Intl.ListFormat(locale).format(item.actions)}</code>
        {draft && item.origin === "private" && draft.draftId === installationId ? (
          <button
            type="button"
            className="btn xs"
            disabled={busy}
            onClick={() =>
              overlays.dialog(() => <PluginDrafts target={target} initial={draft.draftId} agentId={draft.agentId} />, {
                title: t(draft.agentId ? "plugins.conversationDrafts" : "plugins.drafts"),
              })
            }
          >
            {t("plugins.openSourceDraft")}
          </button>
        ) : null}
      </div>
      {data.installation.dataLocked ? (
        <span role="status" className="plugin-warning">
          {t("plugins.dataLocked")}
        </span>
      ) : null}
      {data.installation.unavailableActions?.length ? (
        <span className="plugin-caption">
          {t("plugins.missingActions")}{" "}
          <bdi>{new Intl.ListFormat(locale).format(data.installation.unavailableActions)}</bdi>
        </span>
      ) : null}
      {data.recent ? (
        <RecentRuns rows={data.recent} loading={snapshot?.id !== refreshId} refresh={() => reload((i) => i + 1)} />
      ) : null}
      <Diagnostics
        data={data}
        target={target}
        loading={snapshot?.id !== refreshId}
        refresh={() => reload((i) => i + 1)}
      />
      {data.storedBytes > 0 ? <StoredBytes bytes={data.storedBytes} /> : null}
      {data.privateState ? (
        <Disclosure
          variant="card"
          summary={t("plugins.privateValues")}
          onToggle={(open) => {
            if (open) reload((i) => i + 1);
          }}
        >
          <pre className="plugin-source" dir="ltr">
            {snapshot?.id === refreshId ? JSON.stringify(data.privateState, null, 2) : t("common.loading")}
          </pre>
          {snapshot?.id === refreshId && data.stateKeys ? (
            <div className="plugin-stack">
              <strong>{t("plugins.stateKeys")}</strong>
              {Object.entries(data.stateKeys).map(([name, id]) => (
                <code key={id} dir="ltr">
                  {id} → {name}
                </code>
              ))}
            </div>
          ) : null}
          {snapshot?.id === refreshId && data.preservedState ? (
            <>
              <strong>{t("plugins.preservedState")}</strong>
              <pre className="plugin-source" dir="ltr">
                {JSON.stringify(data.preservedState, null, 2)}
              </pre>
            </>
          ) : null}
          <button type="button" className="btn xs" onClick={() => reload((i) => i + 1)}>
            {t("right.refresh")}
          </button>
        </Disclosure>
      ) : null}
      {data.agents.map((agent) => (
        <div className="plugin-line" key={agent.id}>
          <bdi className="plugin-grow">{agent.name}</bdi>
          <button
            type="button"
            className="btn xs"
            disabled={busy}
            onClick={() =>
              confirm(t("plugins.revoke"), agent.name, () =>
                sendPlugin(target, "plugin.permission.revoke", { ...scope, agentId: agent.id }),
              )
            }
          >
            {t("plugins.revoke")}
          </button>
        </div>
      ))}
      {item.origin !== "builtin" &&
        data.history.map((previous) => (
          <div key={previous.digest} className="plugin-line">
            <span className="plugin-grow">
              <code>{previous.digest.slice(0, 12)}</code> · {previous.action} ·{" "}
              {t(
                previous.source === "state"
                  ? "plugins.privateValues"
                  : previous.source === "selection"
                    ? "plugins.selectedRead"
                    : previous.source === "sample"
                      ? "plugins.sample"
                      : "plugins.read",
              )}
              {previous.stateChange ? (
                <span className="plugin-state-changes" dir="auto">
                  {stateChanges(t, previous.stateChange, "restore").join(" · ")}
                </span>
              ) : null}
            </span>
            {previous.rollbackUnavailable ? (
              <span className="plugin-caption">{t("plugins.restoreChanged")}</span>
            ) : previous.source === data.source && item.actions.includes(previous.action) ? (
              <button
                type="button"
                className="btn xs"
                disabled={busy || pinned || snapshot?.id !== refreshId}
                onClick={() =>
                  confirm(
                    t("plugins.restore"),
                    [previous.digest.slice(0, 12), ...stateChanges(t, previous.stateChange, "restore")].join(" · "),
                    async () => {
                      return sendPlugin(target, "plugin.rollback", {
                        ...scope,
                        digest: previous.digest,
                        generation: previous.generation,
                        ...(previous.stateChange ? { stateReview: previous.stateChange.review } : {}),
                      });
                    },
                  )
                }
              >
                {t("plugins.restore")}
              </button>
            ) : null}
          </div>
        ))}
      {item.status === "quarantined" && pinned && data.history.length > 0 ? (
        <span className="plugin-caption">{t("plugins.pinnedRecovery", { action: t("plugins.unpin") })}</span>
      ) : null}
      {item.origin !== "builtin" ? (
        <div className="plugin-line">
          <button
            type="button"
            className="btn xs"
            disabled={busy}
            onClick={() =>
              void perform(async () => {
                await sendPlugin(target, "plugin.pin", { ...scope, pinned: !pinned });
                refresh();
              })
            }
          >
            {t(pinned ? "plugins.unpin" : "plugins.pin")}
          </button>
          {data.storedBytes > 0 ? (
            <button
              type="button"
              className="btn xs"
              disabled={busy}
              onClick={() =>
                confirm(t("plugins.deleteData"), t("plugins.irreversible"), () =>
                  sendPlugin(target, "plugin.data.delete", scope),
                )
              }
            >
              {t("plugins.deleteData")}
            </button>
          ) : null}
          <button
            type="button"
            className="btn xs"
            disabled={busy}
            onClick={() =>
              confirm(t("plugins.remove"), item.digest.slice(0, 12), () =>
                sendPlugin(target, "plugin.uninstall", { ...scope, deleteData: false }),
              )
            }
          >
            {t("plugins.remove")}
          </button>
          {data.storedBytes > 0 ? (
            <button
              type="button"
              className="btn xs ghost"
              disabled={busy}
              onClick={() =>
                confirm(t("plugins.removeData"), t("plugins.irreversible"), () =>
                  sendPlugin(target, "plugin.uninstall", { ...scope, deleteData: true }),
                )
              }
            >
              {t("plugins.removeData")}
            </button>
          ) : null}
        </div>
      ) : null}
      {failure ? (
        <PluginProblem
          reason={failure}
          refresh={() => {
            reload((i) => i + 1);
            refresh();
          }}
        />
      ) : null}
    </div>
  );
}
