import type { PluginInstallation, PluginNode, PluginRun } from "@ramulus/core";
import { useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { copyClientText } from "../platform-io.ts";
import { storeBuild } from "./channel.ts";
import type { PluginTarget } from "./connection.ts";

export type OpenPanelAction = (target: PluginTarget, item: PluginInstallation, actionId: string, note?: string) => void;

/** A suggestion only opens a new, operator-owned decision. It never forwards
 * the panel's selection, inputs, permissions or any guest-provided text.
 * Zero-capability installed panels also use sample data. Only an installed
 * run owner can supply the destination handler, never a draft renderer. */
export function panelLinks(target: PluginTarget, run: PluginRun, item?: PluginInstallation, open?: OpenPanelAction) {
  if (
    storeBuild ||
    !open ||
    !item ||
    !target.operator ||
    !target.online ||
    target.session.aborted ||
    item.status !== "active" ||
    item.origin !== "private" ||
    item.entry !== "script" ||
    item.view !== "open" ||
    item.workspaceId !== target.workspaceId ||
    item.workspaceId !== run.workspaceId ||
    item.installationId !== run.installationId ||
    item.generation !== run.generation ||
    run.actionId !== "open" ||
    run.status !== "succeeded" ||
    run.frame?.instance !== run.runId ||
    run.frame.generation !== run.generation
  )
    return;
  return (id: string, annotation: boolean) => {
    if (id === "open" || !item.actions.includes(id) || item.unavailableActions?.includes(id)) return;
    const max = item.textActions?.find((a) => a.actionId === id)?.maxBytes;
    if (annotation && max === undefined) return;
    return {
      maxBytes: max ?? 16384,
      show(note?: string) {
        if (target.session.aborted || !target.online || (note !== undefined) !== annotation) return;
        if (note !== undefined && (max === undefined || new TextEncoder().encode(note).length > max)) return;
        open(target, item, id, note);
      },
    };
  };
}
export type PanelLinks = ReturnType<typeof panelLinks>;

export function InlineAnnotation({
  item,
  disabled,
  links,
}: {
  item: Extract<PluginNode, { kind: "annotation" }>;
  disabled: boolean;
  links: PanelLinks;
}) {
  const t = useT(),
    locale = useLocale();
  const [note, edit] = useState("");
  const [copied, mark] = useState<{ note: string; ok: boolean }>();
  const link = item.actionId && links ? links(item.actionId, true) : undefined;
  const limit = link?.maxBytes ?? 16384;
  const over = new TextEncoder().encode(note).length > limit;
  return (
    <div className="plugin-stack plugin-annotation">
      <div className="plugin-line">
        {item.line !== undefined ? (
          <span className="plugin-caption num">
            {t("plugins.noteLine", { line: item.line.toLocaleString(locale) })}
          </span>
        ) : null}
        <strong dir="auto">{item.label}</strong>
      </div>
      <pre className="plugin-source" dir="auto">
        {item.excerpt}
      </pre>
      <label className="plugin-stack">
        <span>{t("plugins.localNote")}</span>
        <textarea
          className="input"
          dir="auto"
          rows={3}
          value={note}
          disabled={disabled}
          maxLength={16384}
          aria-invalid={over}
          onChange={(event) => edit(event.currentTarget.value)}
        />
      </label>
      <div className="plugin-line">
        <button
          type="button"
          className="btn sm"
          disabled={disabled || !note.trim()}
          onClick={async () => mark({ note, ok: await copyClientText(note) })}
        >
          {t(copied?.note === note && copied.ok ? "msg.copied" : "common.copy")}
        </button>
        {link && item.actionId ? (
          <button
            type="button"
            className="btn sm"
            disabled={disabled || over || !note.trim()}
            onClick={() => link.show(note)}
          >
            {t("plugins.openWithNote", { action: item.actionId })}
          </button>
        ) : null}
      </div>
      {copied?.note === note && !copied.ok ? (
        <span className="plugin-warning" role="status">
          {t("common.copyFailed")}
        </span>
      ) : null}
      {over ? (
        <span className="plugin-warning" role="status">
          {t("plugins.textTooLong", { max: limit })}
        </span>
      ) : null}
    </div>
  );
}
