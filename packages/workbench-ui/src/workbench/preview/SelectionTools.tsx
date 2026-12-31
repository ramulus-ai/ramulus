import type { EditorView } from "@codemirror/view";
import { type RefObject, useEffect } from "react";
import { useT } from "../../i18n.tsx";
import { textActionLabel } from "../../plugins/change-routes.ts";
import { textActions } from "../../plugins/text-actions.ts";
import { openPlugin, usePluginList } from "../../plugins/WorkspacePlugins.tsx";
import { foldSubmenu, type MenuItem, type Overlays } from "../../ui/overlays.tsx";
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
    if (!target || offline || !data) return;
    const read = () => {
      const editor = view.current;
      const stamp = version.current;
      if (!editor || target.session.aborted) return [];
      const actions = textActions(target, data);
      if (!actions.length) return [];
      const max = actions.reduce((limit, action) => Math.max(limit, action.maxBytes), 0);
      const tooLong = (): MenuItem[] => [
        { icon: "puzzle", label: t("plugins.forText"), disabled: t("plugins.textTooLong", { max }) },
      ];
      // Skip copying the selection if even its UTF-16 length exceeds every byte limit.
      const { ranges, main } = editor.state.selection;
      if (ranges.length === 1 && main.to - main.from > max) return tooLong();
      const snapshot = captureTextSelection(editor, () => view.current === editor && stamp === version.current);
      if (!snapshot) return [];
      const bytes = new TextEncoder().encode(snapshot.input).length;
      const choices = actions.filter((action) => action.maxBytes >= bytes);
      if (!choices.length) return tooLong();
      const tools = choices.map(
        ({ item, actionId }): MenuItem => ({
          icon: "puzzle",
          label: item.title,
          sub: textActionLabel(t, item, actionId),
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
        }),
      );
      const primary = choices[0]?.preferred ? tools.splice(0, 1) : [];
      return [...primary, ...foldSubmenu(t("plugins.forText"), "puzzle", tools)];
    };
    menu.current = read;
    return () => {
      if (menu.current === read) menu.current = null;
    };
  }, [workspace, overlays, view, version, menu, target, offline, data, t]);
  return null;
}
