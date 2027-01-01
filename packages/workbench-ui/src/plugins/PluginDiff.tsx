import { useMemo } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { diffLineArrays } from "../workbench/preview/diff.ts";

const lines = (text: string) => (text === "" ? [] : text.split("\n"));
export function PluginDiff({ before, after }: { before: string; after: string }) {
  const t = useT();
  const locale = useLocale();
  const rows = useMemo(
    () => diffLineArrays(lines(before), lines(after), 192).filter((row) => row.kind !== "equal"),
    [before, after],
  );
  if (!rows.length) return null;
  return (
    <pre className="plugin-source" dir="ltr">
      {rows.slice(0, 200).map((r) => (
        <span key={`${r.kind}${r.oldLine ?? r.newLine}`} className={r.kind === "del" ? "plugin-minus" : "plugin-plus"}>
          <bdi className="num">{(r.oldLine ?? r.newLine)?.toLocaleString(locale)}</bdi>
          {r.kind === "del" ? " − " : " + "}
          {r.text.endsWith("\r") ? `${r.text.slice(0, -1)}␍` : r.text || "↵"}
          {"\n"}
        </span>
      ))}
      {rows.length > 200 ? t("plugins.truncated", { n: (rows.length - 200).toLocaleString(locale) }) : null}
    </pre>
  );
}
