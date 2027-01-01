import type { ShellApi } from "../shell/api.ts";

/** Handoffs must append to the same draft as Talk, including in secondary Desktop windows. */
export async function editCompanionDraft(api: ShellApi, companionId: string, edit: (text: string) => string) {
  const windows = api.platform.desktop?.windows;
  const prior =
    !windows || windows.identity.id === "initial" ? api.host.getState().companionDrafts?.[companionId] : null;
  if (windows) {
    const key = `companion-main:${companionId}`;
    api.ui.getState().set((s) => ({
      drafts: { ...s.drafts, [key]: edit(s.drafts[key] ?? prior?.text ?? "") },
    }));
    return;
  }
  await api.host.saveCompanionDraft?.(companionId, {
    text: edit(prior?.text ?? ""),
    matterId: prior?.matterId ?? null,
    mode: prior?.mode ?? "queue",
  });
}
