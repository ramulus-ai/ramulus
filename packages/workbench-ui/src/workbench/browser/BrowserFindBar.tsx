import { useEffect, useRef } from "react";
import { useT } from "../../i18n.tsx";
import { Icon } from "../../icons.tsx";

export interface BrowserFindBarProps {
  query: string;
  activeMatch: number;
  totalMatches: number;
  onQueryChange(next: string): void;
  onStep(forward: boolean): void;
  onClose(): void;
}

export function BrowserFindBar(p: BrowserFindBarProps) {
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  return (
    <search className="wbb-findbar" aria-label={t("browser.findOnPage")}>
      <Icon name="search" cls="sm" />
      <input
        ref={inputRef}
        className="wbb-findbar-input"
        type="text"
        value={p.query}
        placeholder={t("browser.findPlaceholder")}
        aria-label={t("browser.findOnPage")}
        onChange={(e) => p.onQueryChange(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === "Escape") {
            e.preventDefault();
            p.onClose();
          } else if (e.key === "Enter") {
            e.preventDefault();
            p.onStep(!e.shiftKey);
          }
        }}
      />
      <span className="wbb-findbar-count num" aria-live="polite">
        {p.query ? `${p.activeMatch} / ${p.totalMatches}` : ""}
      </span>
      <span className="wbb-findbar-sep" aria-hidden="true" />
      <button
        type="button"
        className="ibtn sm"
        aria-label={t("browser.findPrev")}
        disabled={!p.query}
        onClick={() => p.onStep(false)}
      >
        <Icon name="arrowUp" cls="xs" />
      </button>
      <button
        type="button"
        className="ibtn sm"
        aria-label={t("browser.findNext")}
        disabled={!p.query}
        onClick={() => p.onStep(true)}
      >
        <Icon name="arrowDown" cls="xs" />
      </button>
      <button type="button" className="ibtn sm" aria-label={t("common.close")} onClick={p.onClose}>
        <Icon name="x" cls="xs" />
      </button>
    </search>
  );
}
