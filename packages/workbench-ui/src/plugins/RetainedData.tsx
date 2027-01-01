import type { PluginProposal } from "@ramulus/core";
import { type T, useLocale, useT } from "../i18n.tsx";

export type DataChoice = "restore" | "discard";

export function stateChanges(t: T, change: PluginProposal["stateChange"], direction: "upgrade" | "restore") {
  if (!change) return [];
  const separate = change.hidden.filter((name) => change.visible.includes(name));
  const hidden = change.hidden.filter((name) => !separate.includes(name));
  const visible = change.visible.filter((name) => !separate.includes(name));
  return [
    ...change.renamed.map(({ from, to }) => `${from} → ${to}`),
    ...(separate.length ? [t("plugins.separateValues"), ...separate] : []),
    ...(hidden.length
      ? [t(direction === "upgrade" ? "plugins.upgradeHidden" : "plugins.rollbackHidden"), ...hidden]
      : []),
    ...(visible.length
      ? [t(direction === "upgrade" ? "plugins.upgradeVisible" : "plugins.rollbackVisible"), ...visible]
      : []),
  ];
}

export function StoredBytes({ bytes }: { bytes: number }) {
  const t = useT();
  const locale = useLocale();
  return (
    <span className="plugin-caption">
      {t("plugins.retained")} ·{" "}
      {new Intl.NumberFormat(locale, { style: "unit", unit: "byte", unitDisplay: "narrow" }).format(bytes)}
    </span>
  );
}

export function RestoreChoices({
  bytes,
  disabled,
  install,
}: {
  bytes: number;
  disabled: boolean;
  install: (choice: DataChoice) => void;
}) {
  const t = useT();
  return (
    <div className="plugin-stack">
      <StoredBytes bytes={bytes} />
      <div className="plugin-line">
        <button type="button" className="btn sm" disabled={disabled} onClick={() => install("restore")}>
          {t("plugins.restoreData")}
        </button>
        <button type="button" className="btn sm ghost" disabled={disabled} onClick={() => install("discard")}>
          {t("plugins.discardData")}
        </button>
      </div>
    </div>
  );
}
