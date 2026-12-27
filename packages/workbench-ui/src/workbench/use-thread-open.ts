import { createContext, useCallback, useContext, useState } from "react";
import { UiContext, useOptionalUi } from "../state/ui-store.ts";

// Virtual rows can unmount while their expanded height is still cached.
// Keep explicit choices in the same bounded store as process and tool rows.
// Snapshots and standalone previews use component-local state.
export function useThreadOpenState(key: string | null): [boolean | undefined, (next: boolean) => void] {
  const ui = useContext(UiContext);
  const [local, setLocal] = useState<boolean>();
  const stored = useOptionalUi((s) => (key ? s.open[key] : undefined), undefined);
  const setStored = useCallback(
    (next: boolean) => {
      if (!key || !ui) return setLocal(next);
      ui.getState().set((s) => ({ open: { ...s.open, [key]: next } }));
    },
    [ui, key],
  );
  return [key && ui ? stored : local, setStored];
}

export const MessageFoldContext = createContext<string | null>(null);

export function useMessageFold(key: string | undefined) {
  const message = useContext(MessageFoldContext);
  return useThreadOpenState(message && key ? `${message}:${key}` : null);
}
