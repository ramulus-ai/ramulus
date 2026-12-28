import { createContext, useCallback, useContext, useState } from "react";
import { UiContext, useOptionalUi } from "../state/ui-store.ts";

/** A saved turn keeps its own disclosure and speech state, separate from the live tab. */
export const SnapshotContext = createContext<{
  hostScopeId: string | undefined;
  disclosures: Map<string, boolean>;
} | null>(null);

// Virtual rows can unmount while their expanded height is still cached.
// Keep explicit choices in the same bounded store as process and tool rows.
// A snapshot owns its choices across nested row unmounts. Never read or
// overwrite the live conversation's preferences while inspecting a snapshot.
export function useThreadOpenState(key: string | null): [boolean | undefined, (next: boolean) => void] {
  const snapshot = useContext(SnapshotContext)?.disclosures;
  const ui = useContext(UiContext);
  const [local, setLocal] = useState(() => (key ? snapshot?.get(key) : undefined));
  const stored = useOptionalUi((s) => (key && !snapshot ? s.open[key] : undefined), undefined);
  const setStored = useCallback(
    (next: boolean) => {
      if (key && snapshot) snapshot.set(key, next);
      if (!key || !ui || snapshot) return setLocal(next);
      ui.getState().set((s) => ({ open: { ...s.open, [key]: next } }));
    },
    [ui, key, snapshot],
  );
  return [key && ui && !snapshot ? stored : local, setStored];
}

export const MessageFoldContext = createContext<string | null>(null);

export function useMessageFold(key: string | undefined) {
  const message = useContext(MessageFoldContext);
  return useThreadOpenState(message && key ? `${message}:${key}` : null);
}
