import type { Prefs } from "../state/ui-store.ts";
export function canExpandDraft(text: string) {
  return text.length > 260 || text.split("\n", 4).length === 4;
}
export function composerSendChord(key: Prefs["sendKey"]) {
  return key === "mod-enter" ? "⌘↵" : "↵";
}

export function handleComposerSendKey(
  event: KeyboardEvent,
  key: Prefs["sendKey"],
  virtual: boolean,
  send: (alternate: boolean) => void,
) {
  if (event.key !== "Enter" || virtual || event.isComposing || event.keyCode === 229 || event.altKey) return false;
  const mod = event.metaKey || event.ctrlKey;
  if (key === "mod-enter" ? !mod : event.shiftKey) return false;
  event.preventDefault();
  if (!event.repeat) send(key === "mod-enter" ? event.shiftKey : mod);
  return true;
}
