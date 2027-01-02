import { type WorktreeCarryChangesMode, WorktreeSparsePath } from "@ramulus/core";

/** Picker choices and plan targets are directories. A top-level or scoped
 * path can also be the name of a different package in the same repository. */
export function worktreePackageDirectory(path: string): string {
  return !path.includes("/") || path.startsWith("@") ? `./${path}` : path;
}

export interface ReviewedWorktreeScope {
  selected: { path: string; name: string | null; pkg: boolean }[];
  commit: string;
  count: number;
  /** Stored folders are suggestions until the user saves them in this session. */
  needsReview?: true;
}

export interface DraftWorktreeState {
  mode: "current" | "new";
  branch: string;
  baseRef: string | null;
  carry: WorktreeCarryChangesMode;
  scope?: ReviewedWorktreeScope | undefined;
  /** One send only. Never restore an installation choice as execution consent. */
  install?: { command: string; targets: string[] } | undefined;
}

/** Keep the branch editor intact. Scope, install and carry belong to one choice of destination. */
export function switchWorktreeMode(state: DraftWorktreeState, mode: DraftWorktreeState["mode"]): DraftWorktreeState {
  if (mode === state.mode) return state;
  return { mode, branch: state.branch, baseRef: state.baseRef, carry: "none" };
}

export interface DraftWorktreeTarget {
  authority: string;
  state: DraftWorktreeState;
}

/** Restore only the reviewed selection. A future send still needs the Host to
 * check the revision and recompute dependencies. Working changes may have
 * changed while the app was closed, so copying or moving them requires a fresh pick. */
export function restoreWorktreeTarget(saved: DraftWorktreeTarget | undefined): DraftWorktreeTarget | undefined {
  if (!saved || typeof saved.authority !== "string" || saved.state?.mode !== "new") return;
  const { branch, baseRef, scope } = saved.state;
  if (typeof branch !== "string" || !(baseRef === null || typeof baseRef === "string")) return;
  if (scope !== undefined) {
    if (
      !baseRef ||
      !scope ||
      typeof scope.commit !== "string" ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(scope.commit) ||
      !Number.isInteger(scope.count) ||
      scope.count < 1 ||
      !Array.isArray(scope.selected) ||
      !scope.selected.length ||
      scope.selected.some(
        (item) =>
          !item ||
          typeof item.pkg !== "boolean" ||
          !(item.name === null || typeof item.name === "string") ||
          !WorktreeSparsePath.safeParse(item.path).success,
      )
    )
      return;
  }
  return {
    authority: saved.authority,
    state: { mode: "new", branch, baseRef, carry: "none", scope: scope ? { ...scope, needsReview: true } : undefined },
  };
}
