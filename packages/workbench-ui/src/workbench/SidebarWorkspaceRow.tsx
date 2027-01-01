import type { Agent, Workspace } from "@ramulus/core";
import { joinLocalizedClauses } from "@ramulus/i18n/runtime";
import {
  type ComponentProps,
  type DragEvent,
  memo,
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useRef,
} from "react";
import { useLocale, useT } from "../i18n.tsx";
import { AgentMark, Icon } from "../icons.tsx";
import { formatWorkspacePath } from "../model/tree.ts";
import { useShell } from "../shell/context.ts";
import type { Rail } from "../shell/rails.ts";
import { paneOfKey } from "../state/layout.ts";
import { WorkspaceAvatar } from "../ui/EntityAvatar.tsx";
import type { HoverCardTriggerProps } from "../ui/HoverCard.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { openListedTab, switchWorkspace, workspaceMenuItems } from "./actions.tsx";
import { agentKey } from "./keys.ts";
import type { useAgentLabel } from "./labels.ts";
import { formatWorktreeCreator } from "./model/agent-ownership.ts";
import { SidebarMenuRow, type SidebarPreview, useSidebarPreview } from "./SidebarPreviewRow.tsx";

export function SidebarWorkspacePreview({
  preview,
  ...row
}: ComponentProps<typeof SidebarWorkspaceHeading> & { node: string; preview: () => SidebarPreview }) {
  const triggers = useSidebarPreview(row.node, row.title, preview);
  return <SidebarWorkspaceHeading {...row} {...triggers} />;
}

export function SidebarWorkspaceHeading({
  mark,
  tone,
  tags,
  detail,
  create,
  newAgentKbd,
  totalItems,
  attention,
  onSelect,
  onToggle,
  open,
  hov,
  ...row
}: ComponentProps<typeof SidebarMenuRow> & {
  mark: ReactNode;
  tone?: string;
  tags?: ReactNode;
  detail?: ReactNode;
  create?: (() => void) | undefined;
  newAgentKbd?: string | undefined;
  totalItems: number;
  attention: boolean;
  onSelect: () => void;
}) {
  const t = useT();
  const name = row.title;
  return (
    <SidebarMenuRow
      cls="ws"
      {...row}
      {...(row.expandable ? { open: !!open, chevron: true, onToggle: () => onToggle?.() } : { onOpen: onSelect })}
      meta={totalItems ? String(totalItems) : ""}
      metaCls={attention ? "ws-count is-att" : "ws-count"}
      menuLabel={t("ws.actions")}
      two={
        <span className="ws-two">
          <span className="l1">
            <span className={tone ? `wim ${tone}` : "wim"} aria-hidden="true">
              {mark}
            </span>
            <span className="n">{name}</span>
            {tags}
          </span>
          <span className="l2">{detail}</span>
        </span>
      }
      hov={
        <>
          {create && (
            <button
              type="button"
              className="ibtn"
              data-tip={t("ws.newAgentIn", { name })}
              data-kbd={newAgentKbd}
              aria-label={t("ws.newAgentIn", { name })}
              onClick={create}
            >
              <Icon name="plus" />
            </button>
          )}
          {hov}
        </>
      }
    />
  );
}

interface WorkspaceCommands {
  toggle: () => void;
  remove: () => void;
  move: (dir: "up" | "down") => void;
  startDrag: (event: DragEvent<HTMLDivElement>) => void;
}

interface WorkspaceRowProps {
  ws: Workspace;
  name: string;
  projectName: string;
  remote: boolean;
  hostName: string | null;
  depth: number;
  rails: Rail[];
  expanded: boolean;
  expandable: boolean;
  current: boolean;
  branchActive: boolean;
  total: number;
  attention: boolean;
  creator: Agent | null | undefined;
  linked: boolean;
  label: ReturnType<typeof useAgentLabel>;
  newAgentKbd: string | undefined;
  removing: boolean;
  removeDisabled: boolean;
  canReorderWs: boolean;
  canWsUp: boolean;
  canWsDown: boolean;
  clearDrag: () => void;
  withTouchReorder: (items: MenuItem[], up: (() => void) | null, down: (() => void) | null) => MenuItem[];
}

// Keep the open preview live even when changes to its counts do not affect
// the row. Reorder commands must always use the latest committed family.
export function SidebarWorkspaceRow({
  preview,
  commands,
  rails,
  ...props
}: WorkspaceRowProps & { preview: () => SidebarPreview; commands: WorkspaceCommands }) {
  const triggers = useSidebarPreview(`w:${props.ws.id}`, props.name, preview);
  const committed = useRef(commands);
  const lastRails = useRef(rails);
  const previous = lastRails.current;
  const guides =
    previous.length === rails.length &&
    rails.every(
      (rail, i) => rail.g === previous[i]?.g && rail.cls === previous[i]?.cls && rail.path === previous[i]?.path,
    )
      ? previous
      : rails;
  useLayoutEffect(() => {
    committed.current = commands;
    lastRails.current = guides;
  });
  return <WorkspaceRowView {...props} {...triggers} commands={committed} rails={guides} />;
}

const WorkspaceRowView = memo(function WorkspaceRowView({
  name,
  ws,
  projectName,
  remote,
  hostName,
  depth,
  rails,
  expanded,
  expandable,
  current,
  branchActive,
  total,
  attention,
  creator,
  linked,
  label,
  newAgentKbd,
  removing,
  removeDisabled,
  canReorderWs,
  canWsUp,
  canWsDown,
  clearDrag,
  withTouchReorder,
  commands,
  onPointerEnter,
  onPointerLeave,
  onPointerDown,
}: WorkspaceRowProps & HoverCardTriggerProps & { commands: RefObject<WorkspaceCommands> }) {
  const api = useShell();
  const t = useT();
  const locale = useLocale();
  const isFamilyChild = depth > 0;
  const moveWorkspace = (dir: "up" | "down") => commands.current.move(dir);
  const creatorTip = creator
    ? `${linked ? t("wt.owner.linked", { name: creator.title }) : formatWorktreeCreator(creator, t)} · ${t("orch.openAgent")}`
    : undefined;
  const creatorShortcut = creator ? (
    <button
      type="button"
      className={creator.archived ? "ws-wt-owner-dot is-archived" : "ws-wt-owner-dot"}
      aria-label={creatorTip}
      data-tip={creatorTip}
      onClick={(e) => {
        e.stopPropagation();
        const key = agentKey(creator.id);
        const pane = paneOfKey(api.group(), key);
        openListedTab(api, key, pane ? { paneId: pane.id } : undefined);
      }}
    >
      <AgentMark agent={creator} label={label.mark(creator)} stateLabel={label.state(creator)} />
    </button>
  ) : null;

  return (
    <SidebarWorkspaceHeading
      d={1 + depth}
      rails={rails}
      title={name}
      node={`w:${ws.id}`}
      cls={`ws${ws.unavailable ? " unav" : ""}${isFamilyChild ? " is-wt-child" : ""}`}
      expandable={expandable}
      current={current}
      branchActive={branchActive}
      open={expanded}
      onToggle={() => commands.current.toggle()}
      onSelect={() => switchWorkspace(api, ws.id)}
      totalItems={total}
      attention={attention}
      create={() => api.actions.newAgent(ws.id)}
      newAgentKbd={newAgentKbd}
      mark={<WorkspaceAvatar workspace={ws} size="sm" />}
      tone={ws.role === "home" ? "is-home" : ws.role === "companion" ? "is-companion" : remote ? "is-remote" : ""}
      tags={
        <>
          {ws.primary && name !== t("ws.primary") ? <span className="tag">{t("ws.primary")}</span> : null}
          {!ws.worktree && ws.git?.repoSubpath ? <span className="tag mono">{ws.git.repoSubpath}</span> : null}
          {ws.role === "companion" ? <span className="tag">{t("ws.companionSpace")}</span> : null}
        </>
      }
      detail={
        hostName ? (
          <span className="ws-host" title={hostName}>
            {hostName}
          </span>
        ) : ws.branch && (!ws.worktree || name !== ws.branch) ? (
          <span className="ws-br">
            <Icon name="branch" />
            <span className="br">{ws.branch}</span>
          </span>
        ) : !ws.worktree ? (
          <span className="br">{formatWorkspacePath(ws.path)}</span>
        ) : null
      }
      hov={
        ws.worktree && !ws.primary ? (
          <button
            type="button"
            className="ibtn danger"
            data-tip={t("wt.remove.oneClick")}
            aria-label={t("wt.remove.oneClick")}
            disabled={removeDisabled || removing}
            onClick={() => commands.current.remove()}
          >
            {removing ? <span className="spin" /> : <Icon name="trash" />}
          </button>
        ) : null
      }
      draggable={canReorderWs}
      onDragStart={canReorderWs ? (event) => commands.current.startDrag(event) : undefined}
      onDragEnd={clearDrag}
      onMove={canReorderWs ? moveWorkspace : undefined}
      aria={joinLocalizedClauses([name, projectName, hostName], locale)}
      onPointerEnter={(event) => {
        if (!(event.target as Element).closest("button, .hov")) onPointerEnter(event);
      }}
      onPointerLeave={onPointerLeave}
      onPointerDown={onPointerDown}
      signals={creatorShortcut}
      menu={() => workspaceMenuItems(api, ws)}
      touchMenu={() =>
        withTouchReorder(
          workspaceMenuItems(api, ws),
          canWsUp ? () => moveWorkspace("up") : null,
          canWsDown ? () => moveWorkspace("down") : null,
        )
      }
    />
  );
});
