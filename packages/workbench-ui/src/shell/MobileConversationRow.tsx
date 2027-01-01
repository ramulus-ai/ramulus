import { formatNumber, formatRelativeShort } from "@ramulus/i18n/runtime";
import { type ComponentPropsWithoutRef, type ReactNode, useRef } from "react";
import { useLocale } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { ConversationSummary } from "../model/tree.ts";
import type { MenuItem } from "../ui/overlays.tsx";
import { type SwipeAction, SwipeableRow } from "../ui/SwipeableRow.tsx";
import { openListedTab } from "../workbench/actions.tsx";
import { useShell } from "./context.ts";
import { triggerHaptic } from "./environment.ts";
import { parseTabKeyMention, useTouchDragLongPress } from "./touch-drag.ts";
import { openKeyboardMenu, openPointerMenu, usePressMenu } from "./use-press-menu.ts";

type GroupButtonProps = ComponentPropsWithoutRef<"button"> & { menu?: () => MenuItem[] };
function GroupButton({ menu, ...props }: GroupButtonProps) {
  const api = useShell();
  const press = usePressMenu((anchor, point) => {
    if (menu) api.overlays.menu(anchor, menu(), { point });
  });
  return <button type="button" {...props} {...(menu ? press : {})} />;
}

export function MobileProjectHeading({
  mark,
  name,
  detail,
  ...props
}: GroupButtonProps & { mark: ReactNode; name: string; detail?: string | undefined }) {
  return (
    <GroupButton {...props} className="mob-tree-project-head">
      {mark}
      <b className="ell">{name}</b>
      {detail && <span className="ell">{detail}</span>}
      <Icon name="chev" cls="xs mob-tree-chev" />
    </GroupButton>
  );
}

export function MobileWorkspaceHeading({
  mark,
  name,
  count,
  needs,
  children,
  ...props
}: GroupButtonProps & { mark: ReactNode; name: string; count: number; needs: boolean }) {
  const locale = useLocale();
  return (
    <GroupButton {...props} className="mob-tree-label">
      {mark}
      <span className="mob-tree-name">
        <span className="ell">{name}</span>
        {children}
      </span>
      <span className="mob-tree-count num" data-attention={needs || undefined}>
        {formatNumber(count, locale)}
      </span>
      {count > 0 && <Icon name="chev" cls="xs mob-tree-chev" />}
    </GroupButton>
  );
}

// Only personal cards supply an Agent ID for viewport prefetch and Host reads.
export function MobileConversationCard({
  tabKey,
  conversation,
  stateLabel,
  mark,
  menu,
  agentId,
  hasChildren,
  rightActions,
  children,
  meta,
  retry,
}: {
  tabKey: string;
  conversation: ConversationSummary;
  stateLabel: string;
  mark: ReactNode;
  menu: () => MenuItem[];
  agentId?: string;
  hasChildren?: boolean;
  rightActions?: SwipeAction[];
  children?: ReactNode;
  meta: ReactNode;
  retry?: ReactNode;
}) {
  const api = useShell();
  const locale = useLocale();
  const { state, attention, title, updatedAt, archived, pinned } = conversation;
  const statusCls = attention ? "att" : state === "running" ? "run" : state === "failed" ? "err" : "";
  const cardRef = useRef<HTMLDivElement>(null);
  const openAgentMenu = (anchor: HTMLElement, point: { x: number; y: number }) =>
    api.overlays.menu(anchor, menu(), { point });
  const longPress = useTouchDragLongPress({
    dragToward: "right",
    getDragPayload: () => ({
      tabKey,
      title,
      fromPaneId: null,
      mention: agentId ? parseTabKeyMention(tabKey, api.host.getState()) : null,
      origin: "hub",
    }),
    onLongPress: ({ x, y }) => {
      if (cardRef.current) openAgentMenu(cardRef.current, { x, y });
    },
    haptic: (cue) => triggerHaptic(api.platform, api.ui, cue),
  });

  return (
    <SwipeableRow
      id={agentId ? `mob-agent:${agentId}` : tabKey}
      rightActions={
        rightActions ?? [
          {
            id: "more",
            label: api.t("common.more"),
            icon: "more",
            onTrigger: () => {
              if (cardRef.current) api.overlays.menu(cardRef.current, menu());
            },
          },
        ]
      }
      onHaptic={(cue) => triggerHaptic(api.platform, api.ui, cue)}
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: long-press & context-menu wrapper around interactive card buttons */}
      <div
        ref={cardRef}
        className={`mob-agent-card${hasChildren ? " has-subs" : ""}`}
        data-mobile-agent-id={agentId}
        data-tab-key={tabKey}
        data-state={state}
        data-attention={attention ? "true" : undefined}
        data-touch-drag=""
        data-pressing={longPress.pressing ? "true" : undefined}
        data-drag-armed={longPress.dragArmed ? "true" : undefined}
        onPointerDown={(e) => {
          if (
            (e.target as Element | null)?.closest(
              ".mob-host-retry, .mob-agent-acts, .mob-agent-more, .mob-quick-approval, .mob-subagents-toggle, .mob-subagents-list",
            )
          ) {
            return;
          }
          longPress.onPointerDown(e);
        }}
        onPointerMove={longPress.onPointerMove}
        onPointerUp={longPress.onPointerUp}
        onPointerCancel={longPress.onPointerCancel}
        onContextMenu={(e) => openPointerMenu(e, openAgentMenu)}
      >
        <div className="mob-agent-card-head">
          <button
            type="button"
            className="mob-agent-main"
            onKeyDown={(e) => openKeyboardMenu(e, openAgentMenu)}
            onPointerDown={(e) => {
              if (agentId && !archived && e.button === 0 && !e.ctrlKey && !api.host.getState().conversations[agentId]) {
                void api.host.loadConversation(agentId, { silent: true, prefetch: true, intent: "commit" });
              }
            }}
            onClick={() => {
              if (agentId && !archived && !api.host.getState().conversations[agentId]?.hasNewer) {
                void api.host.loadConversation(agentId, { silent: true, reuseCurrent: true });
              }
              openListedTab(api, tabKey);
            }}
          >
            <span className="mob-agent-mark">{mark}</span>
            <span className="mob-agent-copy">
              <span className="mob-agent-top">
                <b className="mob-agent-title">
                  {pinned ? <Icon name="pin" cls="xs" /> : null}
                  <span>{title}</span>
                </b>
                <time className="num">{formatRelativeShort(updatedAt, locale)}</time>
              </span>
              <span className="mob-agent-meta">
                <span className={`mob-pill ${statusCls}`}>{stateLabel}</span>
                {meta}
              </span>
            </span>
          </button>
          {retry}
        </div>
        {children}
      </div>
    </SwipeableRow>
  );
}
