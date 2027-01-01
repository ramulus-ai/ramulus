import type { MouseEvent } from "react";
import type { ShellApi } from "../shell/api.ts";
import { isTouchContextMenu } from "../shell/environment.ts";
import type { MenuItem } from "../ui/overlays.tsx";
import { writeClipboardText } from "./actions.tsx";
import { hasRichUserMarkdown } from "./UserMessageContent.tsx";
export function threadMenuTarget(e: MouseEvent<HTMLDivElement>) {
  const targetEl = e.target instanceof Element ? e.target : null;
  // A hold may dispatch contextmenu before the browser marks the selected word.
  if (isTouchContextMenu(e.nativeEvent) && targetEl?.closest("[data-msg-role]")) return;
  if (globalThis.getSelection?.()?.toString()) return;
  if (targetEl?.closest("input, textarea, [contenteditable='true'], a[href], .composer")) return;

  e.preventDefault();

  return targetEl;
}

export function messageMenuItems(
  api: ShellApi,
  msgEl: HTMLElement | null | undefined,
  msgText: string,
  quote?: (text: string) => void,
  disabled = false,
) {
  const t = api.t;
  const items: MenuItem[] = [
    {
      label: t("msg.copyMessage"),
      icon: "copy",
      run: () => {
        void writeClipboardText(msgText).then((ok) => {
          if (ok) api.overlays.toast(t("msg.copied"));
        });
      },
    },
  ];
  if (quote)
    items.push({
      label: t("msg.quoteReply"),
      icon: "quote",
      disabled,
      run: () => {
        const trimmed = msgText.trim();
        if (trimmed) quote(trimmed.length > 4000 ? `${trimmed.slice(0, 4000)}…` : trimmed);
      },
    });
  if (msgEl?.dataset.msgRole === "user" && hasRichUserMarkdown(msgText)) {
    const isRaw = msgEl.dataset.userRaw === "true";
    items.push({
      label: t(isRaw ? "msg.viewRendered" : "msg.viewRaw"),
      icon: isRaw ? "read" : "code",
      run: () => {
        msgEl.dispatchEvent(new CustomEvent("ramulus:toggle-user-raw"));
      },
    });
  }

  return items;
}
