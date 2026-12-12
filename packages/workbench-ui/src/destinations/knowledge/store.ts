// Presentation-only Zustand store for Spec destination navigation & active selections.
import { create } from "zustand";

export type KnowledgeScopeFilter = "all" | "global" | "project";
type SpecViewMode = "read" | "source" | "diff";

export interface KnowledgeUiState {
  // Spec selection state
  specScopeFilter: KnowledgeScopeFilter;
  specSourceId: string | null;
  specChangeId: string | null;
  specRelPath: string | null;
  specViewMode: SpecViewMode;
  specWorkingCopyId: string | null;
  specActiveThreadId: string | null;

  setSpecScopeFilter: (f: KnowledgeScopeFilter) => void;
  selectSpecChange: (sourceId: string, changeId: string, primaryFile: string) => void;
  selectSpecFile: (relPath: string) => void;
  setSpecViewMode: (mode: SpecViewMode) => void;
  setSpecWorkingCopy: (wsId: string | null) => void;
  setSpecActiveThread: (threadId: string | null) => void;
}

export const useKnowledgeUi = create<KnowledgeUiState>((set) => ({
  specScopeFilter: "all",
  specSourceId: null,
  specChangeId: null,
  specRelPath: null,
  specViewMode: "read",
  specWorkingCopyId: null,
  specActiveThreadId: null,

  setSpecScopeFilter: (specScopeFilter) => set({ specScopeFilter }),
  selectSpecChange: (specSourceId, specChangeId, specRelPath) =>
    set((s) => ({
      specSourceId,
      specChangeId,
      specRelPath,
      specViewMode: "read",
      specActiveThreadId: null,
      specWorkingCopyId: s.specSourceId === specSourceId ? s.specWorkingCopyId : null,
    })),
  selectSpecFile: (specRelPath) => set({ specRelPath, specActiveThreadId: null }),
  setSpecViewMode: (specViewMode) => set({ specViewMode }),
  setSpecWorkingCopy: (specWorkingCopyId) => set({ specWorkingCopyId }),
  setSpecActiveThread: (specActiveThreadId) => set({ specActiveThreadId }),
}));
