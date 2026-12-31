import { type ReactNode, type RefObject, useRef } from "react";
import { useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { ReloadButton, type ReloadPhase } from "../ui/ReloadButton.tsx";

// The active panel supplies its own file source and only the actions it can authorize.
export function FilePanelHeader({
  tree,
  q,
  setQ,
  needle,
  label,
  visibleTreeCount,
  hasOpenFolders,
  collapseAll,
  phase,
  refreshDisabled,
  onRefresh,
  meta,
  actions,
}: {
  tree: RefObject<HTMLDivElement | null>;
  q: string;
  setQ: (value: string) => void;
  needle: string;
  label: string;
  visibleTreeCount: number;
  hasOpenFolders: boolean;
  collapseAll: () => void;
  phase: ReloadPhase;
  refreshDisabled: boolean;
  onRefresh: () => void;
  meta?: ReactNode;
  actions?: ReactNode;
}) {
  const t = useT();
  const searchInputRef = useRef<HTMLInputElement>(null);
  return (
    <div className="fhead">
      <div className="fbar">
        <label className="ff fsearch">
          <Icon name="search" />
          <input
            ref={searchInputRef}
            placeholder={label}
            aria-label={label}
            value={q}
            autoComplete="off"
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === "Escape") {
                if (q) setQ("");
                else e.currentTarget.blur();
                e.preventDefault();
                e.stopPropagation();
              } else if (e.key === "ArrowDown" || (e.key === "Enter" && needle)) {
                const first = tree.current?.querySelector<HTMLElement>(".row");
                if (!first) return;
                e.preventDefault();
                if (e.key === "Enter") first.click();
                else (tree.current?.querySelector<HTMLElement>('[tabindex="0"]') ?? first).focus();
              }
            }}
          />
          {q ? (
            <button
              type="button"
              className="sb-filter-clear"
              aria-label={t("sidebar.clearFilter")}
              onClick={(e) => {
                e.preventDefault();
                setQ("");
                searchInputRef.current?.focus();
              }}
            >
              <Icon name="x" cls="xs" />
            </button>
          ) : null}
        </label>
      </div>

      <div className="ftoolbar">
        <div className="ftoolbar-meta">
          {visibleTreeCount > 0 ? (
            <span className="ftoolbar-count num">{t("right.count", { n: visibleTreeCount })}</span>
          ) : null}
          {meta}
        </div>
        <div className="ftoolbar-acts">
          {actions}
          <button
            type="button"
            className="ibtn sm"
            data-tip={t("files.collapseAll")}
            aria-label={t("files.collapseAll")}
            disabled={!hasOpenFolders || Boolean(needle)}
            onClick={collapseAll}
          >
            <Icon name="collapseAll" cls="sm" />
          </button>
          <ReloadButton
            cls="sm"
            phase={phase}
            disabled={refreshDisabled}
            label={t("right.refresh")}
            busyLabel={t("right.refreshing")}
            doneLabel={t("right.refreshed")}
            onClick={onRefresh}
          />
        </div>
      </div>
    </div>
  );
}
