import { DEFAULT_SENSITIVE_APP_BLOCKLIST } from "@ramulus/core";
import { formatList } from "@ramulus/i18n/runtime";
import { useEffect, useId, useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { Row } from "../settings/controls.tsx";

// Match the Host's case-insensitive union. Older settings can contain any
// subset of the built-ins, so never rewrite the stored list just to render it.
function appKey(value: string) {
  return value.trim().toLowerCase();
}

const fixedApps = new Set(DEFAULT_SENSITIVE_APP_BLOCKLIST.map(appKey));

function includesApp(apps: readonly string[], name: string) {
  const key = appKey(name);
  return fixedApps.has(key) || apps.some((app) => appKey(app) === key);
}

export function ProtectedApps({
  apps,
  disabled,
  edit,
}: {
  apps: readonly string[];
  disabled: boolean;
  edit: (change: (current: string[]) => string[]) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const [draft, setDraft] = useState<string | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const add = useRef<HTMLButtonElement>(null);
  const duplicateId = useId();
  const editing = draft !== null;
  const name = draft?.trim() ?? "";
  const duplicate = !!name && includesApp(apps, name);
  const custom = new Map<string, string>();
  for (const app of apps) {
    const key = appKey(app);
    if (key && !fixedApps.has(key) && !custom.has(key)) custom.set(key, app.trim());
  }

  useEffect(() => {
    if (editing) field.current?.focus();
  }, [editing]);

  const close = () => {
    setDraft(null);
    add.current?.focus();
  };

  return (
    <div className="comp-set-block comp-protected" data-setting="computer.settings.safety.blocklist" tabIndex={-1}>
      <Row title={t("computer.settings.safety.blocklist")} sub={t("computer.settings.safety.matches")}>
        <button
          ref={add}
          type="button"
          className="btn sm"
          aria-expanded={editing}
          disabled={disabled}
          onClick={() => (editing ? close() : setDraft(""))}
        >
          <Icon name={editing ? "x" : "plus"} cls="xs" />
          {editing ? t("common.cancel") : t("computer.settings.safety.blocklistAdd")}
        </button>
      </Row>
      {editing && (
        <form
          className="comp-blocklist-add"
          onSubmit={(event) => {
            event.preventDefault();
            if (disabled || !name || duplicate) return;
            edit((current) => (includesApp(current, name) ? current : [...current, name]));
            close();
          }}
        >
          <input
            ref={field}
            type="text"
            className="input"
            value={draft}
            disabled={disabled}
            aria-label={t("computer.settings.safety.blocklistAdd")}
            aria-invalid={duplicate}
            aria-describedby={duplicate ? duplicateId : undefined}
            placeholder={t("computer.settings.safety.blocklistPlaceholder")}
            onChange={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || (event.key !== "Escape" && event.key !== "Enter")) return;
              event.preventDefault();
              event.stopPropagation();
              if (event.key === "Escape") close();
              else event.currentTarget.form?.requestSubmit();
            }}
          />
          <button type="submit" className="btn sm primary" disabled={disabled || !name || duplicate}>
            {t("computer.settings.safety.blocklistAdd")}
          </button>
          {duplicate && (
            <span className="set-sub" id={duplicateId} role="status">
              {t("computer.settings.safety.duplicate")}
            </span>
          )}
        </form>
      )}
      {custom.size > 0 && (
        <div className="comp-blocklist-chips">
          {Array.from(custom, ([key, app]) => (
            <span key={key} className="comp-app-chip">
              <span dir="auto">{app}</span>
              <button
                type="button"
                className="ibtn"
                disabled={disabled}
                aria-label={`${t("common.delete")} ${app}`}
                onClick={() => edit((current) => current.filter((entry) => appKey(entry) !== key))}
              >
                <Icon name="x" cls="xs" />
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="comp-fixed-apps">
        <span>
          <Icon name="lock" cls="xs" />
          {t("computer.settings.safety.fixed")}
        </span>
        <span>{formatList(DEFAULT_SENSITIVE_APP_BLOCKLIST, locale)}</span>
      </div>
    </div>
  );
}
