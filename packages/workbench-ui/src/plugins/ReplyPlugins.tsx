import { type T, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { ShellApi } from "../shell/api.ts";
import { openHostPluginCatalog } from "../workbench/model/plugin-workspace.ts";
import { textActionLabel } from "./change-routes.ts";
import { type PluginTarget, samePluginEditor } from "./connection.ts";
import { PluginProblem } from "./PluginView.tsx";
import { textActions } from "./text-actions.ts";
import { openPlugin, usePluginList } from "./WorkspacePlugins.tsx";

export type ReplyAction = (
  reply: { id: string; turnId: string; text?: string },
  selection?: string,
) => (() => void) | undefined;

// Read only a completed answer in the live conversation. Never use the
// surrounding DOM, a quote excerpt, or the last message as a fallback.
export function replyAction(api: ShellApi, origin: PluginTarget, agentId: string, t: T): ReplyAction {
  return ({ id, turnId, text }, selection) => {
    if (!origin.operator || !origin.online) return;
    const read = () => {
      const state = api.host.getState();
      const view = state.conversations[agentId];
      if (
        origin.session.aborted ||
        view?.status !== "ready" ||
        view.cached ||
        !state.agents.some((a) => a.id === agentId && a.workspaceId === origin.address) ||
        !view.turns.some((turn) => turn.id === turnId && turn.status === "completed")
      )
        return;
      const item = view.items.find((item) => item.id === id && item.agentId === agentId && item.turnId === turnId);
      if (item?.kind === "agent_message" && !item.streaming) return item.text;
    };
    const original = read();
    if (!original || (text !== undefined && original !== text)) return;
    const input = selection ?? original;
    if (!input.trim()) return;
    const valid = () => read() === original;
    return () => {
      if (!valid()) return api.overlays.toast(t("plugins.selectionChanged"));
      api.overlays.dialog(
        (close) => <ReplyPicker origin={origin} input={input} valid={valid} close={close} api={api} />,
        { title: t("plugins.forText") },
      );
    };
  };
}

function ReplyPicker({
  origin,
  input,
  valid,
  close,
  api,
}: {
  origin: PluginTarget;
  input: string;
  valid: () => boolean;
  close: () => void;
  api: ShellApi;
}) {
  const t = useT();
  const { target, data, offline, readFailure, refresh } = usePluginList(origin.address);
  if (!target || origin.session !== target.session || !samePluginEditor(target, origin) || !valid())
    return <PluginProblem reason="scope_changed" />;
  if (offline) return <PluginProblem reason={readFailure ?? "offline"} refresh={refresh} />;
  if (!data) return <span role="status">{t("common.loading")}</span>;
  if (data.safeMode?.enabled) return <PluginProblem reason="safe_mode" refresh={refresh} />;
  const actions = textActions(target, data);
  const bytes = input.length > 16384 ? Infinity : new TextEncoder().encode(input).length;
  const choices = actions.filter((choice) => choice.maxBytes >= bytes);
  return (
    <div className="plugin-stack plugin-dialog">
      <div dir="auto" className="plugin-preview plugin-reply-excerpt">
        {input}
      </div>
      {!choices.length ? (
        <span role="status">
          {actions.length
            ? t("plugins.textTooLong", { max: Math.max(...actions.map((a) => a.maxBytes)) })
            : t("plugins.empty")}
        </span>
      ) : null}
      {!actions.length && data.canManage ? (
        <div className="plugin-line">
          <button
            type="button"
            className="btn sm"
            onClick={() => {
              close();
              if (!valid()) return api.overlays.toast(t("plugins.selectionChanged"));
              openHostPluginCatalog(api, api.host.directory?.sourceForWorkspace(origin.address)?.key);
            }}
          >
            {t("plugins.openPlugins")}
          </button>
        </div>
      ) : null}
      {choices.map(({ item, actionId }) => (
        <button
          type="button"
          className="plugin-line plugin-reply-choice"
          key={`${item.installationId}/${actionId}`}
          onClick={() => {
            close();
            if (!valid()) return api.overlays.toast(t("plugins.selectionChanged"));
            void openPlugin(
              api.overlays,
              origin.address,
              target,
              item,
              item.title,
              data.safeMode?.revision,
              undefined,
              { actionId, input },
            );
          }}
        >
          <Icon name="puzzle" cls="sm" />
          <span className="plugin-grow">
            <strong>
              <bdi>{item.title}</bdi>
            </strong>
            <bdi className="plugin-caption">{textActionLabel(t, item, actionId)}</bdi>
          </span>
          <Icon name="chev" cls="sm" />
        </button>
      ))}
    </div>
  );
}
