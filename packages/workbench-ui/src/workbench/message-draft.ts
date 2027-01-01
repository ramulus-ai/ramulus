import type { ShellApi } from "../shell/api.ts";

export function appendQuote(draft: string, text: string, note?: string) {
  const excerpt = text.trim();
  if (!excerpt) return draft;
  const quote = excerpt
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
  return [draft.trim() ? draft : "", quote, note].filter(Boolean).join("\n\n") + (note ? "" : "\n\n");
}

export function restoreWithdrawnText(draft: string, text: string) {
  return draft.trim() && text ? `${draft}\n${text}` : text || draft;
}

// Only a confirmed withdrawal offers recovery. The caller owns the destination
// and resolves the current draft when the action runs.
export function offerWithdrawnMessage(api: ShellApi, restore: () => void) {
  api.overlays.toast(api.t("queue.withdrawn"), { action: { label: api.t("queue.putBack"), run: restore } });
}
