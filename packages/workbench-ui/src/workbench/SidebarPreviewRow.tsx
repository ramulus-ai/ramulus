import { type Agent, unscopeIdentifier } from "@ramulus/core";
import type { ReactNode } from "react";
import { useHostStore, useHostTree } from "../host.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon, type IconName } from "../icons.tsx";
import { preservePreviewLinks } from "../model/ramulus-entities.ts";
import { useShell } from "../shell/context.ts";
import { TreeRow, type TreeRowProps } from "../shell/TreeRow.tsx";
import { HoverCardShell, useHoverCard } from "../ui/HoverCard.tsx";
import type { MenuItem } from "../ui/overlays.tsx";
import { modelDisplayName, modelEffortBadge } from "./ModelPicker.tsx";
import { textExcerpt } from "./model/entries.ts";
import { effortSummary } from "./model/picker-labels.ts";
import { ReferenceText } from "./ReferenceText.tsx";

export interface SidebarPreview {
  icon: ReactNode;
  summary: ReactNode;
  detail?: ReactNode;
  action?: { label: string; open: () => void } | undefined;
}

/** Build the summary only for the open row. Keep prefetch, drag and touch on the original tree item. */
export function useSidebarPreview(node: string, title: string, preview: () => SidebarPreview) {
  const { triggerProps } = useHoverCard({
    key: `sidebar:${node}`,
    side: "right",
    size: "compact",
    group: "navigation",
    cls: "sb-preview",
    ariaLabel: title,
    render: (ctx) => {
      const { icon, summary, detail, action } = preview();
      return (
        <HoverCardShell
          ctx={ctx}
          icon={icon}
          title={<ReferenceText text={title} inert={node.startsWith("team:")} />}
          subtitle={summary}
          actions={
            action ? (
              <button
                type="button"
                className="ibtn sm"
                data-tip={action.label}
                aria-label={action.label}
                onClick={() => {
                  ctx.close();
                  action.open();
                }}
              >
                <Icon name="arrowR" cls="xs" />
              </button>
            ) : null
          }
        >
          {detail}
        </HoverCardShell>
      );
    },
  });
  return triggerProps;
}

interface MenuRowProps extends TreeRowProps {
  menu?: () => MenuItem[];
  menuLabel?: string;
  touchMenu?: () => MenuItem[];
}

export function SidebarMenuRow({ menu, menuLabel, touchMenu, ...row }: MenuRowProps) {
  const api = useShell();
  if (!menu) return <TreeRow {...row} />;
  const conversation = !!row.tabKey;
  const label = menuLabel ?? api.t("common.more");
  return (
    <TreeRow
      {...row}
      onContextMenu={(e) => {
        e.preventDefault();
        api.overlays.menu(e.currentTarget, menu(), { point: { x: e.clientX, y: e.clientY } });
      }}
      onLongPress={(point, anchor) =>
        api.overlays.menu(
          anchor,
          (touchMenu ?? menu)(),
          conversation
            ? { point: { x: anchor.getBoundingClientRect().right, y: point.y }, side: "right", align: "center" }
            : { point },
        )
      }
      hov={
        <>
          {row.hov}
          <button
            type="button"
            className="ibtn"
            aria-label={label}
            data-tip={conversation ? label : undefined}
            aria-haspopup="menu"
            onClick={(e) =>
              api.overlays.menu(
                e.currentTarget,
                menu(),
                conversation ? { side: "right", align: "center", toggle: true } : { align: "end" },
              )
            }
          >
            <Icon name="more" />
          </button>
        </>
      }
    />
  );
}

export function SidebarPreviewRow({ preview, ...row }: MenuRowProps & { node: string; preview: () => SidebarPreview }) {
  const triggerProps = useSidebarPreview(row.node, row.title, preview);
  return (
    <SidebarMenuRow
      {...row}
      onPointerEnter={(event) => {
        row.onPointerEnter?.(event);
        if (!(event.target as Element).closest("button, .hov")) triggerProps.onPointerEnter(event);
      }}
      onPointerLeave={(event) => {
        row.onPointerLeave?.(event);
        triggerProps.onPointerLeave(event);
      }}
      onPointerDown={(event) => {
        row.onPointerDown?.(event);
        triggerProps.onPointerDown(event);
      }}
    />
  );
}

export function SidebarProjectRow({
  id,
  ...props
}: Omit<MenuRowProps, "d"> & { node: string; preview: () => SidebarPreview }) {
  return (
    <SidebarPreviewRow
      d={0}
      cls="proj"
      expandable
      chevron
      {...props}
      id={
        <span className="sb-ic-badge proj-badge" aria-hidden="true">
          {id}
        </span>
      }
    />
  );
}

export function PreviewStat({ icon, count, label }: { icon: IconName; count: number; label: string }) {
  const locale = useLocale();
  return (
    <span className="sb-preview-stat" role="img" aria-label={label} data-tip={label}>
      <Icon name={icon} cls="sm" />
      {count.toLocaleString(locale)}
    </span>
  );
}

/** Read only the workspace's cached catalog. Hovering must never initiate a model probe. */
export function AgentModel({ agent }: { agent: Agent }) {
  const t = useT();
  const host = useHostStore();
  const latest = useHostTree((s) => {
    const conv = s.conversations[agent.id];
    const turn = conv?.hasNewer ? undefined : conv?.turns.at(-1);
    if (
      turn?.executor !== agent.executor ||
      ((agent.state === "running" || agent.state === "waiting") && turn.status !== "running")
    )
      return undefined;
    return turn;
  });
  const observed = latest?.runtimeModel;
  const delivery = latest?.effortDelivery;
  const selected = delivery ? (latest?.model ?? null) : agent.model;
  const sameModel = latest?.model === undefined || latest.model === agent.model;
  const summary = effortSummary(t, sameModel ? agent.effort : null, delivery, observed);
  const option = useHostTree((s) =>
    (host.executorsForWorkspace?.(agent.workspaceId) ?? s.executors)
      .find((e) => e.id === agent.executor)
      ?.readiness.models.find((m) => m.id === (observed?.model ?? selected)),
  );
  const name = modelDisplayName(option, selected, "");
  const label =
    observed?.model ??
    (delivery
      ? unscopeIdentifier(name) || t("model.defaultBadge")
      : name
        ? t("model.nextTurn", { name: unscopeIdentifier(name) })
        : t("model.defaultBadge"));
  const showDetail = summary.difference || delivery?.update || (!observed?.effort && summary.text);
  const { badge } = modelEffortBadge(t, option, observed || delivery ? summary.level : agent.effort);
  if (!label && !badge) return null;
  return (
    <div className="sb-preview-model">
      {label ? (
        <span className="ell" data-tip={label}>
          {label}
        </span>
      ) : null}
      {showDetail ? <span className="sb-preview-effort">{summary.text}</span> : badge}
    </div>
  );
}

/** Only show conversation prose. Tool titles can contain raw commands and internal identifiers. */
export function AgentExcerpt({ id, title }: { id: string; title: string }) {
  const excerpt = useHostTree((state) => {
    const items = state.conversations[id]?.items;
    if (!items) return null;
    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (item?.kind !== "agent_message" && item?.kind !== "user_message") continue;
      const line = preservePreviewLinks(item.text.slice(0, 2048), (raw) => textExcerpt(raw, false, 160) ?? "");
      if (line) return line === title.trim() ? null : line;
    }
    return null;
  });
  return excerpt ? (
    <div className="sb-preview-excerpt">
      <ReferenceText text={excerpt} />
    </div>
  ) : null;
}
