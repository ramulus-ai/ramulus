// Unified multilingual Language Picker components & helpers shared across Settings, Onboarding,
// Account popover, Mobile More hub, and Command Palette.
// Always displays native autonyms first (with `lang={code}` for script-accurate rendering),
// supports cross-language search so users can recover from any unfamiliar language, and
// preloads catalog chunks on hover/focus for instant switching.
import "./language-picker.css";
import {
  formatDateTime,
  formatNumber,
  formatRelativeShort,
  getLocaleMeta,
  LOCALE_META_LIST,
  type Locale,
  type LocaleMeta,
  type LocalePreference,
  loadCatalog,
} from "@ramulus/i18n/runtime";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { type T, useSystemLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import { BottomSheet } from "./BottomSheet.tsx";
import type { MenuItem } from "./overlays.tsx";

/** Normalizes text for accent-insensitive, case-insensitive multilingual matching. */
function foldSearchText(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

/** Matches a locale against a free-form search query in any script, exonym, autonym, or BCP-47 code. */
export function matchesLocaleSearch(meta: LocaleMeta, localizedName: string, query: string): boolean {
  const q = foldSearchText(query);
  if (!q) return true;
  if (foldSearchText(meta.code).includes(q)) return true;
  if (foldSearchText(meta.autonym).includes(q)) return true;
  if (foldSearchText(meta.englishName).includes(q)) return true;
  if (foldSearchText(localizedName).includes(q)) return true;
  return meta.searchAliases.some((alias) => foldSearchText(alias).includes(q));
}

/** Formats user-facing language display parts for triggers and summary rows. */
export function formatLocaleDisplay(
  pref: LocalePreference,
  resolvedLocale: Locale,
  t: T,
): {
  primary: string;
  secondary: string | null;
  compact: string;
  resolvedAutonym: string;
} {
  const meta = getLocaleMeta(resolvedLocale);
  const localized = t(meta.nameKey);
  if (pref === "system") {
    return {
      primary: meta.autonym,
      secondary: t("locale.systemShort"),
      compact: meta.shortLabel,
      resolvedAutonym: meta.autonym,
    };
  }
  return {
    primary: meta.autonym,
    secondary: localized !== meta.autonym ? localized : null,
    compact: meta.shortLabel,
    resolvedAutonym: meta.autonym,
  };
}

/** Warms a locale catalog chunk quietly in the background on pointer hover or keyboard focus. */
export function preloadLocaleCatalog(locale: Locale): void {
  void loadCatalog(locale).catch(() => {});
}

/** Builds clean autonym-first MenuItem entries for anchored popovers (Onboarding, Account menu). */
export function buildLanguageMenuItems({
  pref,
  systemLocale,
  t,
  onSelect,
}: {
  pref: LocalePreference;
  systemLocale: Locale;
  t: T;
  onSelect: (next: LocalePreference) => void;
}): MenuItem[] {
  const sysMeta = getLocaleMeta(systemLocale);
  const items: MenuItem[] = [
    {
      label: t("locale.system"),
      sub: sysMeta.autonym,
      icon: "monitor",
      checked: pref === "system",
      run: () => onSelect("system"),
    },
    { sep: true },
  ];
  for (const meta of LOCALE_META_LIST) {
    const localized = t(meta.nameKey);
    items.push({
      label: meta.autonym,
      ...(localized !== meta.autonym ? { sub: localized } : {}),
      r: meta.code,
      checked: pref === meta.code,
      run: () => onSelect(meta.code),
    });
  }
  return items;
}

/** Compact capsule trigger button used in Settings › General and Onboarding. */
export function LanguagePickerTrigger({
  pref,
  resolvedLocale,
  label,
  block = false,
  hasPopup = "dialog",
  onClick,
  className,
}: {
  pref: LocalePreference;
  resolvedLocale: Locale;
  label: string;
  block?: boolean;
  hasPopup?: "dialog" | "menu";
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
  className?: string;
}) {
  const t = useT();
  const display = formatLocaleDisplay(pref, resolvedLocale, t);

  if (block) {
    return (
      <button
        type="button"
        className={`lang-trigger is-block${className ? ` ${className}` : ""}`}
        aria-label={label}
        aria-haspopup={hasPopup}
        onClick={onClick}
      >
        <span className="lang-trigger-lead">
          <span className="lang-trigger-ic" aria-hidden="true">
            <Icon name={pref === "system" ? "monitor" : "globe"} cls="sm" />
          </span>
          <span className="lang-trigger-main" lang={resolvedLocale}>
            {display.primary}
          </span>
        </span>
        <span className="lang-trigger-tail">
          {pref === "system" ? <span className="lang-trigger-badge">{t("locale.systemShort")}</span> : null}
          <span className="lang-trigger-chev" aria-hidden="true">
            <Icon name="down" cls="xs" />
          </span>
        </span>
      </button>
    );
  }

  return (
    <button
      type="button"
      className={`lang-trigger${className ? ` ${className}` : ""}`}
      aria-label={label}
      aria-haspopup={hasPopup}
      onClick={onClick}
    >
      <span className="lang-trigger-ic" aria-hidden="true">
        <Icon name={pref === "system" ? "monitor" : "globe"} cls="xs" />
      </span>
      <span className="lang-trigger-main" lang={resolvedLocale}>
        {display.primary}
      </span>
      {pref === "system" ? <span className="lang-trigger-badge">{t("locale.systemShort")}</span> : null}
      <span className="lang-trigger-chev" aria-hidden="true">
        <Icon name="down" cls="xs" />
      </span>
    </button>
  );
}

/** Shared body used by both the Tier-3 Settings slide-over sheet and the Mobile BottomSheet. */
function LanguagePickerListBody({
  pref,
  resolvedLocale,
  onSelect,
  showPreview,
  compact = false,
}: {
  pref: LocalePreference;
  resolvedLocale: Locale;
  onSelect: (next: LocalePreference) => void;
  showPreview: boolean;
  compact?: boolean;
}) {
  const api = useShell();
  const t = useT();
  const systemLocale = useSystemLocale();
  const searchId = useId();
  const radioName = useId();
  const [query, setQuery] = useState("");
  const [hoveredLocale, setHoveredLocale] = useState<Locale | null>(null);
  const [pendingPref, setPendingPref] = useState<LocalePreference | null>(null);

  const previewLocale = hoveredLocale ?? resolvedLocale;
  const previewNow = useMemo(() => Date.now(), []);
  const systemMeta = getLocaleMeta(systemLocale);

  const systemMatches = useMemo(() => {
    const q = foldSearchText(query);
    if (!q) return true;
    const sysText = foldSearchText(`${t("locale.system")} ${t("locale.systemShort")} system auto`);
    return sysText.includes(q) || matchesLocaleSearch(systemMeta, t(systemMeta.nameKey), query);
  }, [query, systemMeta, t]);

  const filteredLocales = useMemo(
    () => LOCALE_META_LIST.filter((meta) => matchesLocaleSearch(meta, t(meta.nameKey), query)),
    [query, t],
  );

  const handleChoose = async (next: LocalePreference) => {
    triggerHaptic(api.platform, api.ui, "selection");
    const targetLocale = next === "system" ? systemLocale : next;
    setPendingPref(next);
    try {
      await loadCatalog(targetLocale);
      onSelect(next);
    } catch {
      api.overlays.toast(t("locale.loadFailed", { lang: getLocaleMeta(targetLocale).autonym }), { kind: "err" });
    } finally {
      setPendingPref((cur) => (cur === next ? null : cur));
    }
  };

  return (
    <>
      <div className="lang-search-bar">
        <Icon name="search" cls="xs" />
        <label className="sr" htmlFor={searchId}>
          {t("locale.searchPlaceholder")}
        </label>
        <input
          id={searchId}
          type="search"
          value={query}
          placeholder={t("locale.searchPlaceholder")}
          aria-label={t("locale.searchPlaceholder")}
          onChange={(e) => setQuery(e.target.value)}
        />
        {query ? (
          <button type="button" className="ibtn sm" aria-label={t("locale.searchClear")} onClick={() => setQuery("")}>
            <Icon name="x" cls="xs" />
          </button>
        ) : null}
      </div>

      {showPreview ? (
        <section className="lang-preview" aria-label={t("locale.previewLabel")} lang={previewLocale}>
          <div className="lang-preview-hd">
            <span>{t("locale.previewLabel")}</span>
            <span className="lang-card-code">{getLocaleMeta(previewLocale).autonym}</span>
          </div>
          <div className="lang-preview-grid">
            <div className="lang-preview-cell">
              <span>{t("locale.previewDate")}</span>
              <strong className="num">
                {formatDateTime(previewNow, previewLocale, {
                  month: "short",
                  day: "numeric",
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </strong>
            </div>
            <div className="lang-preview-cell">
              <span>{t("locale.previewNumber")}</span>
              <strong className="num">{formatNumber(12345.67, previewLocale)}</strong>
            </div>
            <div className="lang-preview-cell">
              <span>{t("locale.previewRelative")}</span>
              <strong>{formatRelativeShort(previewNow - 5 * 60_000, previewLocale, previewNow)}</strong>
            </div>
          </div>
        </section>
      ) : null}

      {systemMatches ? (
        <div className="lang-sec">
          <div className="lang-sec-h">{t("locale.groupRecommended")}</div>
          <label
            className={`lang-card lang-card-system${pref === "system" ? " is-active" : ""}`}
            onPointerEnter={() => {
              setHoveredLocale(systemLocale);
              preloadLocaleCatalog(systemLocale);
            }}
            onPointerLeave={() => setHoveredLocale(null)}
          >
            <input
              type="radio"
              name={radioName}
              className="sr"
              checked={pref === "system"}
              onFocus={() => {
                setHoveredLocale(systemLocale);
                preloadLocaleCatalog(systemLocale);
              }}
              onBlur={() => setHoveredLocale(null)}
              onChange={() => void handleChoose("system")}
            />
            <span className="lang-card-tile" aria-hidden="true">
              <Icon name="monitor" cls="sm" />
            </span>
            <span className="lang-card-copy">
              <span className="lang-card-top">
                <span className="lang-card-name">{t("locale.system")}</span>
                <span className="lang-card-pill" lang={systemLocale}>
                  {systemMeta.autonym}
                </span>
              </span>
              <span className="lang-card-sub">{t("locale.systemDesc", { lang: systemMeta.autonym })}</span>
            </span>
            <span
              className={`lang-card-check${pendingPref === "system" ? " is-pending" : pref === "system" ? " is-on" : ""}`}
              aria-hidden="true"
            >
              <Icon name={pendingPref === "system" ? "reload" : "check"} cls="xs" />
            </span>
          </label>
        </div>
      ) : null}

      <div className="lang-sec">
        <div className="lang-sec-h">{t("locale.groupAll", { n: filteredLocales.length })}</div>
        {filteredLocales.length > 0 ? (
          <div
            className={compact ? "lang-mob-list" : "lang-grid"}
            role="radiogroup"
            aria-label={t("locale.pickerTitle")}
          >
            {filteredLocales.map((meta) => {
              const active = pref === meta.code;
              const isSystem = systemLocale === meta.code;
              const isPending = pendingPref === meta.code;
              const localized = t(meta.nameKey);
              const showLocalized = localized !== meta.autonym;
              return (
                <label
                  key={meta.code}
                  lang={meta.code}
                  className={`lang-card${active ? " is-active" : ""}`}
                  onPointerEnter={() => {
                    setHoveredLocale(meta.code);
                    preloadLocaleCatalog(meta.code);
                  }}
                  onPointerLeave={() => setHoveredLocale(null)}
                >
                  <input
                    type="radio"
                    name={radioName}
                    className="sr"
                    checked={active}
                    onFocus={() => {
                      setHoveredLocale(meta.code);
                      preloadLocaleCatalog(meta.code);
                    }}
                    onBlur={() => setHoveredLocale(null)}
                    onChange={() => void handleChoose(meta.code)}
                  />
                  <span className="lang-card-tile" aria-hidden="true">
                    {meta.shortLabel}
                  </span>
                  <span className="lang-card-copy">
                    <span className="lang-card-top">
                      <span className="lang-card-name">{meta.autonym}</span>
                      {isSystem ? <span className="lang-card-pill">{t("locale.systemBadge")}</span> : null}
                    </span>
                    <span className="lang-card-sub">
                      {showLocalized ? (
                        <>
                          <span className="lang-card-sub-lbl">{localized}</span>
                          <span aria-hidden="true">·</span>
                        </>
                      ) : null}
                      <span className="lang-card-code">{meta.code}</span>
                    </span>
                  </span>
                  <span
                    className={`lang-card-check${isPending ? " is-pending" : active ? " is-on" : ""}`}
                    aria-hidden="true"
                  >
                    <Icon name={isPending ? "reload" : "check"} cls="xs" />
                  </span>
                </label>
              );
            })}
          </div>
        ) : (
          <div className="lang-empty">
            <span>{t("locale.searchEmpty")}</span>
            <button type="button" className="btn sm" onClick={() => setQuery("")}>
              {t("locale.searchClear")}
            </button>
          </div>
        )}
      </div>
    </>
  );
}

/** Tier-3 slide-over sheet (.set-sheet) for Settings › General, portaled cleanly into `.set-stage`. */
export function LanguagePickerSheet({
  pref,
  resolvedLocale,
  onSelect,
  onClose,
}: {
  pref: LocalePreference;
  resolvedLocale: Locale;
  onSelect: (next: LocalePreference) => void;
  onClose: () => void;
}) {
  const api = useShell();
  const t = useT();
  const sheetRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLSpanElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [sheetHost, setSheetHost] = useState<HTMLElement | null>(null);

  useLayoutEffect(() => {
    setSheetHost(anchorRef.current?.closest<HTMLElement>(".set-stage") ?? document.body);
  }, []);

  useEffect(() => {
    sheetRef.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || api.overlays.hasOverlay()) return;
      e.preventDefault();
      e.stopPropagation();
      e.stopImmediatePropagation();
      onCloseRef.current();
    };
    const onSettingsBack = (e: Event) => {
      if (e.defaultPrevented) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("ramulus:settings-back", onSettingsBack);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("ramulus:settings-back", onSettingsBack);
    };
  }, [api.overlays]);

  const sheetContent = (
    <>
      <div className="set-sheet-backdrop" aria-hidden="true" onClick={onClose} />
      <div
        ref={sheetRef}
        className="set-sheet wide lang-sheet"
        role="dialog"
        aria-label={t("locale.pickerTitle")}
        tabIndex={-1}
      >
        <header className="lang-sheet-hd">
          <div className="lang-sheet-title">
            <h2>{t("locale.pickerTitle")}</h2>
            <p>{t("locale.pickerLead")}</p>
          </div>
          <button type="button" className="ibtn sm" aria-label={t("common.close")} onClick={onClose}>
            <Icon name="x" cls="sm" />
          </button>
        </header>
        <div className="lang-sheet-body">
          <LanguagePickerListBody
            pref={pref}
            resolvedLocale={resolvedLocale}
            showPreview
            onSelect={(next) => {
              onSelect(next);
            }}
          />
        </div>
      </div>
    </>
  );

  return (
    <>
      <span ref={anchorRef} hidden />
      {sheetHost ? createPortal(sheetContent, sheetHost) : null}
    </>
  );
}

/** Native draggable BottomSheet language picker for Phone / Mobile More hub. */
export function LanguageBottomSheet({
  open,
  pref,
  resolvedLocale,
  onSelect,
  onClose,
}: {
  open: boolean;
  pref: LocalePreference;
  resolvedLocale: Locale;
  onSelect: (next: LocalePreference) => void;
  onClose: () => void;
}) {
  const api = useShell();
  const t = useT();
  const closeButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!open) return;
    closeButton.current?.focus({ preventScroll: true });
    // This standalone sheet sits outside OverlayProvider. Consume native Back
    // before Shell navigates the hub, but defer to overlays opened above us.
    const onBack = (event: Event) => {
      if (event.defaultPrevented || api.overlays.hasOverlay()) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener("ramulus:back-navigation", onBack, true);
    return () => window.removeEventListener("ramulus:back-navigation", onBack, true);
  }, [api.overlays, open, onClose]);
  const sheetNode = (
    <BottomSheet
      open={open}
      onClose={onClose}
      ariaLabel={t("locale.pickerTitle")}
      layer="modal"
      closeLabel={t("common.close")}
      initialDetent="full"
      detents={["half", "full"]}
      onHaptic={(cue) => triggerHaptic(api.platform, api.ui, cue)}
      header={
        <div className="lang-sheet-hd">
          <div className="lang-sheet-title">
            <h2>{t("locale.pickerTitle")}</h2>
            <p>{t("locale.pickerLead")}</p>
          </div>
          <button ref={closeButton} type="button" className="ibtn sm" aria-label={t("common.close")} onClick={onClose}>
            <Icon name="x" cls="sm" />
          </button>
        </div>
      }
    >
      <div className="lang-mob-sheet">
        <LanguagePickerListBody
          pref={pref}
          resolvedLocale={resolvedLocale}
          showPreview={false}
          compact
          onSelect={(next) => {
            onSelect(next);
            onClose();
          }}
        />
      </div>
    </BottomSheet>
  );
  return typeof document !== "undefined" ? createPortal(sheetNode, document.body) : sheetNode;
}
