import type { EditorView } from "@codemirror/view";
import { type RefObject, useEffect } from "react";
import { useT } from "../../i18n.tsx";
import { openPlugin, usePluginList } from "../../plugins/WorkspacePlugins.tsx";
import type { MenuItem, Overlays } from "../../ui/overlays.tsx";
import { captureTextSelection } from "./text-selection.ts";

export type ToolMenu = () => MenuItem[];

/** Mount only while there is a selection. Reading the catalog sends no text.
 * The menu captures the exact buffer version on open, before any click. */
export function SelectionTools({
  workspace,
  overlays,
  view,
  version,
  menu,
}: {
  workspace: string;
  overlays: Overlays;
  view: RefObject<EditorView | null>;
  version: RefObject<number>;
  menu: RefObject<ToolMenu | null>;
}) {
  const { target, data, offline } = usePluginList(workspace);
  const t = useT();
  useEffect(() => {
    if (!target?.operator || offline || !data?.canManage || data.safeMode?.enabled) return;
    const items = data.items.filter(
      (item) => item.textActions?.length && item.status === "active" && !item.unavailable,
    );
    if (!items.length) return;
    const read = () => {
      const editor = view.current;
      const stamp = version.current;
      if (!editor || target.session.aborted) return [];
      const snapshot = captureTextSelection(editor, () => view.current === editor && stamp === version.current);
      if (!snapshot) return [];
      const tools: MenuItem[] = [];
      for (const item of items) {
        for (const hint of item.textActions ?? []) {
          const { actionId } = hint;
          if (item.unavailableActions?.includes(actionId)) continue;
          tools.push({
            icon: "sparkles",
            label: item.title,
            sub: [actionId, item.digest.slice(0, 8), item.installationId.slice(-6)].join(" · "),
            run: () => {
              if (!snapshot.valid() || target.session.aborted) {
                overlays.toast(t("plugins.selectionChanged"));
                return;
              }
              void openPlugin(overlays, workspace, target, item, item.title, data.safeMode?.revision, undefined, {
                input: snapshot.input,
                actionId,
                ...(snapshot.replace ? { replace: snapshot.replace } : {}),
              });
            },
          });
        }
      }
      return tools;
    };
    menu.current = read;
    return () => {
      if (menu.current === read) menu.current = null;
    };
  }, [workspace, overlays, view, version, menu, target, offline, data, t]);
  return null;
}
