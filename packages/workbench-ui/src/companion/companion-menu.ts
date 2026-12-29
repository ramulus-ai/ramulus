import type { CompanionSummary } from "@ramulus/core";
import { companionCopyItems } from "../model/entity-copy.ts";
import type { ShellApi } from "../shell/api.ts";
import type { MenuItem } from "../ui/overlays.tsx";
import { writeClipboardText } from "../workbench/actions.tsx";
import { openCompanionViewTab } from "./keys.ts";

/** Keep the main destinations identical in More and the phone conversation header. */
export function companionPageItems(api: ShellApi, companionId: string): MenuItem[] {
  const { t } = api;
  return [
    {
      label: t("companion.view.matters"),
      icon: "goal",
      run: () => openCompanionViewTab(api, "matters", { companionId }),
    },
    {
      label: t("companion.menu.reminders"),
      icon: "bolt",
      run: () => openCompanionViewTab(api, "triggers", { companionId }),
    },
    {
      label: t("companion.memory"),
      icon: "sparkles",
      run: () => openCompanionViewTab(api, "workspace", { companionId }),
    },
  ];
}

export function companionCopyMenu(api: ShellApi, companion: CompanionSummary): MenuItem {
  const { t } = api;
  const { workspacePath } = companion;
  const submenu = companionCopyItems(api, companion);
  if (workspacePath) {
    submenu.push({
      label: t("file.copyFullPath"),
      preview: workspacePath,
      icon: "copy",
      run: () =>
        void writeClipboardText(workspacePath).then((ok) => {
          api.overlays.toast(ok ? t("ws.pathCopied") : t("common.copyFailed"), { kind: ok ? "ok" : "err" });
        }),
    });
  }
  return { label: t("companion.menu.copyInfo"), icon: "copy", submenu };
}
