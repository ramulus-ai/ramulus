import type { Item } from "@ramulus/core";
import type { MouseEvent } from "react";
import type { ShellApi } from "../shell/api.ts";
import { isTouchContextMenu } from "../shell/environment.ts";
import type { MenuItem } from "../ui/overlays.tsx";
import { writeClipboardText } from "./actions.tsx";
import { hasRichUserMarkdown } from "./UserMessageContent.tsx";
export function threadMenuTarget(e: MouseEvent<HTMLDivElement>, items: readonly Item[] | undefined) {
  const targetEl = e.target instanceof Element ? e.target : null;
  // A hold may dispatch contextmenu before the browser marks the selected word.
  if (isTouchContextMenu(e.nativeEvent) && targetEl?.closest("[data-msg-role]")) return;
  if (globalThis.getSelection?.()?.toString()) return;
  if (targetEl?.closest("input, textarea, [contenteditable='true'], a[href], .composer")) return;

  e.preventDefault();

  const msgEl = targetEl?.closest<HTMLElement>("[data-msg-turn-id]");
  const msgEntryId = msgEl?.dataset.msgEntryId ?? null;
  const item = msgEntryId ? items?.find((item) => item.id === msgEntryId) : undefined;
  const msgText =
    item && (item.kind === "user_message" || item.kind === "agent_message")
      ? item.text
      : (msgEl?.textContent?.trim() ?? "");
  return {
    targetEl,
    msgEl,
    msgEntryId,
    msgItem: item,
    msgText,
    msgTurnId: msgEl?.dataset.msgTurnId ?? null,
    point: { x: e.clientX, y: e.clientY },
  };
}

export function copyMessage(api: ShellApi, text: string) {
  void writeClipboardText(text).then((ok) => {
    if (ok) api.overlays.toast(api.t("msg.copied"));
  });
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
      run: () => copyMessage(api, msgText),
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
