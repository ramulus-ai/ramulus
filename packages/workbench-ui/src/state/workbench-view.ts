import type { Prefs, UiState, UiStore, WorkbenchView } from "./ui-store.ts";

export function savedWorkbenchView(prefs: Prefs): WorkbenchView {
  return prefs.workbenchView ?? "threads";
}

export function workbenchView(s: UiState): WorkbenchView {
  return savedWorkbenchView(s.prefs);
}

export function chooseWorkbenchView(ui: UiStore, view: WorkbenchView) {
  ui.getState().set((s) => ({
    prefs: { ...s.prefs, workbenchView: view },
  }));
}
