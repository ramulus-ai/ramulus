// Sidebar row grammar: gutter-separated `.row-pill` interactive surface so
// tree rails and folder guides never slice through active/hover pills or focus rings. Rows that open a tab
// carry its key and can be dragged onto the stage.
import {
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  memo,
  type ReactNode,
  type RefObject,
  type PointerEvent as RPointerEvent,
  useContext,
  useRef,
} from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { ReferenceText } from "../workbench/ReferenceText.tsx";
import { getActiveCssZoom, ShellContext } from "./context.ts";
import { isTouchContextMenu, triggerHaptic } from "./environment.ts";
import { type Rail, TREE_CAP } from "./rails.ts";
import { parseTabKeyMention, useTouchDragLongPress } from "./touch-drag.ts";
import { openKeyboardMenu } from "./use-press-menu.ts";

export const TAB_DRAG_TYPE = "application/x-ramulus-tab";

export interface TreeRowProps {
  d: number;
  title: string;
  position?: number | undefined;
  total?: number | undefined;
  /** A shorter visible label. Keep title for previews, drag and accessibility. */
  displayTitle?: string | undefined;
  node?: string;
  cls?: string;
  expandable?: boolean;
  open?: boolean;
  onToggle?: () => void;
  onOpen?: () => void;
  onPointerEnter?: (event: RPointerEvent<HTMLDivElement>) => void;
  onPointerMove?: (event: RPointerEvent<HTMLDivElement>) => void;
  onPointerLeave?: (event: RPointerEvent<HTMLDivElement>) => void;
  onPointerDown?: (event: RPointerEvent<HTMLDivElement>) => void;
  id?: ReactNode;
  /** Custom label cell (Workspace two-line/compact grammar). */
  two?: ReactNode;
  sub?: ReactNode;
  count?: number;
  meta?: ReactNode;
  metaCls?: string;
  /** Optional subtle signal indicators (e.g. collapsed workspace live pulse / attention dot). */
  signals?: ReactNode;
  hov?: ReactNode;
  current?: boolean;
  /** True when a descendant inside this branch is the active item. */
  branchActive?: boolean;
  /** Show a rotating disclosure chevron inside the pill for expandable rows. */
  chevron?: boolean;
  /** Optional stagger index for gentle entrance cascade. */
  index?: number;
  /** Marks a leaf row for filter Enter activation. */
  leaf?: boolean;
  aria?: string;
  tip?: string;
  tabKey?: string | null | undefined;
  dragOrigin?: "sidebar" | "right-sheet";
  draggable?: boolean | undefined;
  onDragStart?: ((e: DragEvent<HTMLDivElement>) => void) | undefined;
  onDragEnd?: ((e: DragEvent<HTMLDivElement>) => void) | undefined;
  /** Optional keyboard reorder callback triggered via Alt+ArrowUp / Alt+ArrowDown. */
  onMove?: ((direction: "up" | "down") => void) | undefined;
  rails?: Rail[];
  folder?: boolean;
  selected?: boolean;
  onContextMenu?: (e: MouseEvent<HTMLDivElement>) => void;
  onLongPress?: (point: { x: number; y: number }, anchor: HTMLElement) => void;
}

const FOLDER_GUIDE_COLUMNS = Array.from({ length: TREE_CAP }, (_, i) => i + 1);

/** Renders vertical guide spines and smooth cubic-Bézier branch elbows for rails trees. */
export function TreeRails({ rails }: { rails?: readonly Rail[] | undefined }) {
  if (!rails?.length) return null;
  const seen = new Map<string, number>();
  return (
    <>
      {rails.map((r) => {
        const base = `${r.cls}:${r.g}`;
        const occ = (seen.get(base) ?? 0) + 1;
        seen.set(base, occ);
        const railKey = `${base}#${occ}`;
        return r.cls.startsWith("elbow") ? (
          <svg
            key={railKey}
            className={r.cls}
            viewBox="0 0 9 12"
            fill="none"
            style={{ "--g": r.g } as CSSProperties}
            data-g={r.g}
            data-path={r.path ? "" : undefined}
            aria-hidden="true"
          >
            <path
              d={
                r.cls.includes("mid") ? "M 0.5 2 C 0.5 6.5 2.8 9 6.5 9 H 8" : "M 0.5 0 V 2.5 C 0.5 6.5 2.8 9 6.5 9 H 8"
              }
            />
          </svg>
        ) : (
          <i
            key={railKey}
            className={r.cls}
            style={{ "--g": r.g } as CSSProperties}
            data-g={r.g}
            data-path={r.path ? "" : undefined}
            aria-hidden="true"
          />
        );
      })}
    </>
  );
}

export function treeRowKeyDown(
  e: KeyboardEvent<HTMLDivElement>,
  p: Pick<TreeRowProps, "onMove" | "onOpen" | "onToggle" | "expandable" | "open">,
) {
  if (e.target !== e.currentTarget) return;
  if (e.altKey && p.onMove && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
    e.preventDefault();
    e.stopPropagation();
    p.onMove(e.key === "ArrowUp" ? "up" : "down");
    return;
  }
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    if (p.onOpen) p.onOpen();
    else p.onToggle?.();
  } else if (e.key === "ArrowRight" && p.expandable && !p.open) {
    e.preventDefault();
    p.onToggle?.();
  } else if (e.key === "ArrowLeft" && p.expandable && p.open) {
    e.preventDefault();
    p.onToggle?.();
  }
}

export const TreeRow = memo(function TreeRow(p: TreeRowProps) {
  const t = useT();
  const shell = useContext(ShellContext);
  const rowRef = useRef<HTMLDivElement>(null);
  const d = p.d;
  const hasLongPress = Boolean(p.onLongPress || p.onContextMenu);
  const canTouchDrag = Boolean(p.tabKey);
  const longPress = useTouchDragLongPress({
    enabled: hasLongPress || canTouchDrag,
    ...(canTouchDrag
      ? {
          dragToward: p.dragOrigin === "right-sheet" ? ("left" as const) : ("right" as const),
          getDragPayload: () =>
            p.tabKey
              ? {
                  tabKey: p.tabKey,
                  title: p.title,
                  fromPaneId: null,
                  mention: parseTabKeyMention(p.tabKey, shell?.host.getState()),
                  origin: p.dragOrigin ?? ("sidebar" as const),
                }
              : null,
        }
      : {}),
    ...(hasLongPress
      ? {
          onLongPress: ({ x, y }) => {
            const el = rowRef.current;
            if (!el) return;
            if (p.onLongPress) {
              p.onLongPress({ x, y }, el);
            } else if (p.onContextMenu) {
              el.dispatchEvent(
                new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: x, clientY: y }),
              );
            }
          },
        }
      : {}),
    haptic: (cue) => triggerHaptic(shell?.platform, shell?.ui, cue),
  });
  const style = {
    "--d": Math.min(d, TREE_CAP),
    ...(p.index !== undefined ? { "--i": Math.min(p.index, 10) } : {}),
  } as CSSProperties;
  const click = (e: MouseEvent) => {
    const target = e.target as Element;
    if (target.closest(".idtw button,.idtw[role=button],.hov,.tw,.row-chev")) return;
    if (p.onOpen) p.onOpen();
    else p.onToggle?.();
  };
  const toggleLabel = `${p.open ? t("tree.collapse") : t("tree.expand")}${p.title}`;
  const hasMeta = p.meta !== undefined && p.meta !== "" && p.meta !== null;
  const tail = (
    <>
      {p.signals}
      {hasMeta ? (
        p.hov ? (
          <span className="row-meta-slot">
            <span className="row-meta-in">
              <span className={`meta ${p.metaCls ?? ""} h`}>{p.meta}</span>
            </span>
          </span>
        ) : (
          <span className={`meta ${p.metaCls ?? ""}`}>{p.meta}</span>
        )
      ) : null}
      {p.hov ? (
        // biome-ignore lint/a11y/noStaticElementInteractions: container for row actions; stops row activation
        <span className="hov" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
          <span className="hov-in">{p.hov}</span>
        </span>
      ) : null}
    </>
  );
  const count = p.count ? (
    <span className="tree-count" data-tip={t("tree.childAttention", { n: p.count })} aria-hidden="true">
      {p.count}
    </span>
  ) : null;
  const label = (
    <span className="lbl">
      <span className="t">
        <ReferenceText text={p.displayTitle ?? p.title} inert={p.node?.startsWith("team:")} />
      </span>
      {count}
      {p.sub ? <span className="s">{p.sub}</span> : null}
    </span>
  );
  const isDraggable = Boolean(p.draggable || p.tabKey);
  const common = {
    ref: rowRef,
    className: `row ${p.cls ?? ""}`.trim(),
    role: "treeitem",
    tabIndex: -1,
    style,
    "data-d": d,
    "data-node": p.node,
    "data-branch-active": p.branchActive ? "true" : undefined,
    "data-leaf": p.leaf ? "" : undefined,
    "data-has-hov": p.hov ? "" : undefined,
    "data-touch-drag": canTouchDrag ? "" : undefined,
    "data-pressing": longPress.pressing ? "true" : undefined,
    "data-drag-armed": longPress.dragArmed ? "true" : undefined,
    "aria-expanded": p.expandable ? !!p.open : undefined,
    "aria-level": d + 1,
    "aria-posinset": p.position,
    "aria-setsize": p.total,
    "aria-current": p.current ? true : undefined,
    "aria-selected": p.selected,
    "aria-label": p.aria ?? p.title,
    "data-tip": p.tip,
    draggable: isDraggable ? true : undefined,
    onDragStart: isDraggable
      ? (e: DragEvent<HTMLDivElement>) => {
          if ((e.target as Element | null)?.closest(".hov, .row-chev, .sb-orch-pill")) {
            e.preventDefault();
            return;
          }
          if (p.tabKey) {
            e.dataTransfer.setData(TAB_DRAG_TYPE, p.tabKey);
            e.dataTransfer.setData("text/plain", p.tabKey);
            e.dataTransfer.effectAllowed = "copyMove";
          } else {
            e.dataTransfer.setData("text/plain", p.title);
            e.dataTransfer.effectAllowed = "move";
          }
          const pill = e.currentTarget.querySelector<HTMLElement>(":scope > .row-pill");
          if (pill && typeof e.dataTransfer?.setDragImage === "function") {
            const rect = pill.getBoundingClientRect();
            const zoom = getActiveCssZoom();
            if (rect.width > 0 && rect.height > 0) {
              const w = rect.width / zoom;
              const h = rect.height / zoom;
              const ox = Math.max(8, Math.min(w - 8, (e.clientX - rect.left) / zoom));
              const oy = Math.max(6, Math.min(h - 6, (e.clientY - rect.top) / zoom));
              e.dataTransfer.setDragImage(pill, ox, oy);
            }
          }
          p.onDragStart?.(e);
        }
      : undefined,
    onDragEnd: isDraggable ? p.onDragEnd : undefined,
    onClick: click,
    onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => {
      if (p.onLongPress && event.target === event.currentTarget) {
        openKeyboardMenu(event, (anchor, point) => p.onLongPress?.(point, anchor));
        if (event.defaultPrevented) return;
      }
      treeRowKeyDown(event, p);
    },
    onContextMenu:
      p.onContextMenu &&
      ((event: MouseEvent<HTMLDivElement>) => {
        if (p.onLongPress && isTouchContextMenu(event.nativeEvent)) {
          event.preventDefault();
          return;
        }
        p.onContextMenu?.(event);
      }),
    onPointerEnter: p.onPointerEnter,
    onPointerLeave: p.onPointerLeave,
    onPointerDown: (event: RPointerEvent<HTMLDivElement>) => {
      p.onPointerDown?.(event);
      if (
        !(hasLongPress || canTouchDrag) ||
        (event.target as Element).closest(".idtw[role=button],.hov,.tw,.row-chev,button")
      )
        return;
      longPress.onPointerDown(event);
    },
    onPointerMove: p.onPointerMove
      ? (event: RPointerEvent<HTMLDivElement>) => {
          p.onPointerMove?.(event);
          if (hasLongPress || canTouchDrag) longPress.onPointerMove(event);
        }
      : hasLongPress || canTouchDrag
        ? longPress.onPointerMove
        : undefined,
    ...(hasLongPress || canTouchDrag
      ? {
          onPointerUp: longPress.onPointerUp,
          onPointerCancel: longPress.onPointerCancel,
        }
      : {}),
  } as const;
  const rails = <TreeRails rails={p.rails} />;
  if (p.folder) {
    const guides = FOLDER_GUIDE_COLUMNS.slice(0, Math.max(0, d)).map((col) => (
      <span
        key={`guide-${col}`}
        className="guide"
        data-g={col}
        style={{ "--g": col } as CSSProperties}
        aria-hidden="true"
      />
    ));
    return (
      <div {...common}>
        {guides}
        <span className="row-pill">
          {p.expandable ? (
            <button
              type="button"
              className="tw"
              data-open={String(!!p.open)}
              aria-label={toggleLabel}
              tabIndex={-1}
              onClick={(e) => {
                e.stopPropagation();
                p.onToggle?.();
              }}
            >
              <Icon name="chev" />
            </button>
          ) : (
            <span className="tw sp" aria-hidden="true" />
          )}
          <span className="id">{p.id}</span>
          {label}
          {tail}
        </span>
      </div>
    );
  }
  const idtw =
    p.two !== undefined ? null : p.expandable ? (
      <button
        type="button"
        className="idtw"
        data-open={String(!!p.open)}
        aria-expanded={!!p.open}
        aria-label={toggleLabel}
        tabIndex={-1}
        onClick={(e) => {
          e.stopPropagation();
          p.onToggle?.();
        }}
      >
        {p.id ?? <Icon name="chev" />}
      </button>
    ) : (
      <span className="idtw" aria-hidden="true">
        {p.id}
      </span>
    );
  const inlineChev =
    p.chevron && p.expandable ? (
      <button
        type="button"
        className="row-chev"
        data-open={String(!!p.open)}
        aria-label={toggleLabel}
        tabIndex={-1}
        onClick={(e) => {
          e.stopPropagation();
          p.onToggle?.();
        }}
      >
        <Icon name="chev" />
      </button>
    ) : null;
  return (
    <div {...common} data-sub={p.two === undefined && p.expandable && p.id === undefined ? "" : undefined}>
      {rails}
      <span className="row-pill">
        {idtw}
        {p.two !== undefined ? p.two : label}
        {tail}
        {inlineChev}
      </span>
    </div>
  );
});

function focusTreeRow(root: HTMLElement, row: HTMLElement) {
  // Assigning -1 again still mutates the DOM. Only retire actual tab stops.
  for (const prior of root.querySelectorAll<HTMLElement>('.row[tabindex="0"]')) {
    if (prior !== row) prior.tabIndex = -1;
  }
  if (row.tabIndex !== 0) row.tabIndex = 0;
  row.focus();
}

// Gaps have no accessibility node. Arrow navigation crossing a window boundary
// materializes the adjacent sibling before handing focus to its actual treeitem.
const gaps = new WeakMap<HTMLElement, (step: number) => HTMLElement | undefined>();

export function TreeRowGap({ height, reveal }: { height: number; reveal: (step: number) => HTMLElement | undefined }) {
  return (
    <div
      data-tree-gap=""
      aria-hidden="true"
      style={{ height }}
      ref={(node) => {
        if (node) gaps.set(node, reveal);
      }}
    />
  );
}

const treeNavigationKeys = new Set(["ArrowDown", "ArrowUp", "ArrowLeft", "Home", "End"]);

/** Tree keyboard on a `.sbb` container: Arrow/Home/End move between visible rows. */
export function treeKeyDown(e: KeyboardEvent<HTMLElement>, filter = '.sb-top:not([data-sb-active="false"]) input') {
  if (e.defaultPrevented || e.altKey || e.metaKey || e.ctrlKey || !treeNavigationKeys.has(e.key)) return;
  const row = (e.target as Element).closest?.<HTMLElement>(".row");
  if (!row || (e.target as Element).closest("input,textarea")) return;
  if (e.key === "ArrowLeft" && row.getAttribute("aria-expanded") === "true") return;
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>(".row, [data-tree-gap]")];
  const index = rows.indexOf(row);
  if (index < 0) return;
  const step = e.key === "Home" || e.key === "ArrowDown" ? 1 : -1;
  const start = e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1 : index + step;
  const depth = Number(row.dataset.d ?? 0);
  // Usually just one candidate needs an ancestor check. Collapsing groups
  // can still contain mounted rows until their exit transition finishes.
  for (let i = start; i >= 0 && i < rows.length; i += step) {
    let next = rows[i];
    if (!next) continue;
    if (next.hasAttribute("data-tree-gap")) {
      // The parent and the two ends of every list are always mounted.
      if (e.key === "ArrowLeft" || next.parentElement?.closest("[inert], [aria-hidden='true']")) continue;
      next = gaps.get(next)?.(step);
      if (!next) continue;
    }
    if (e.key === "ArrowLeft" && Number(next.dataset.d ?? 0) >= depth) continue;
    if (next.closest("[inert], [aria-hidden='true']")) continue;
    focusTreeRow(e.currentTarget, next);
    e.preventDefault();
    return;
  }
  if (e.key === "ArrowUp") {
    const field = e.currentTarget.parentElement?.querySelector<HTMLInputElement>(filter);
    if (field && !field.disabled) {
      field.focus();
      e.preventDefault();
    }
  }
}

/** Shared sidebar filter field: ↓ enters the tree, Enter opens the first match, Esc clears then leaves. */
export function SidebarFilter({
  label,
  value,
  onChange,
  cls = "",
  disabled = false,
  title,
  resultsRef,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  cls?: string;
  disabled?: boolean;
  title?: string;
  resultsRef?: RefObject<HTMLElement | null>;
}) {
  const t = useT();
  const placeholder = label.endsWith("…") || label.endsWith("...") ? label : `${label}…`;
  return (
    <label className={`sb-filter${cls ? ` ${cls}` : ""}${disabled ? " is-disabled" : ""}`} title={title}>
      <Icon name="search" />
      <input
        placeholder={placeholder}
        aria-label={label}
        autoComplete="off"
        disabled={disabled}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key !== "ArrowDown" && e.key !== "Enter" && e.key !== "Escape") return;
          const sbb =
            resultsRef?.current ??
            (e.currentTarget.closest(".sb") ?? document).querySelector<HTMLElement>(
              '.sbb:not([data-sb-active="false"])',
            );
          if (e.key === "ArrowDown") {
            const r = [...(sbb?.querySelectorAll<HTMLElement>(".row") ?? [])].find(
              (node) => !node.closest("[inert], [aria-hidden='true']"),
            );
            if (r && sbb) {
              focusTreeRow(sbb, r);
              e.preventDefault();
            }
          } else if (e.key === "Enter" && value.trim()) {
            sbb?.querySelector<HTMLElement>(".row[data-leaf]")?.click();
            e.preventDefault();
          } else if (e.key === "Escape") {
            if (value) onChange("");
            else e.currentTarget.blur();
            e.preventDefault();
            e.stopPropagation();
          }
        }}
      />
      {value && !disabled ? (
        <button
          type="button"
          className="sb-filter-clear"
          aria-label={t("sidebar.clearFilter")}
          onClick={(e) => {
            e.preventDefault();
            onChange("");
            const input = e.currentTarget.parentElement?.querySelector("input");
            input?.focus();
          }}
        >
          <Icon name="x" cls="xs" />
        </button>
      ) : null}
    </label>
  );
}
