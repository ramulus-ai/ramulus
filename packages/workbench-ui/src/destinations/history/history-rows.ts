import type { HostState } from "@ramulus/client";
import type { HistorySearchHit, HistorySessionSummary } from "@ramulus/core";

function changed<T extends object>(prev: T[], next: T[], keys: (keyof T)[]) {
  if (prev === next) return false;
  if (prev.length !== next.length) return true;
  return next.some((row, i) => {
    const prior = prev[i];
    return !prior || (row !== prior && keys.some((key) => row[key] !== prior[key]));
  });
}

// Compare immutable tree slices, never the growing list of loaded pages. A rename
// can preserve updatedAt, and usage or read receipts need not move the cursor.
type HistoryTree = Pick<HostState, "agents" | "workspaces" | "projects" | "archivedAgentTotal">;

export function createHistoryRevision() {
  let previous: Pick<HistoryTree, "agents" | "workspaces" | "projects"> | undefined;
  let archived: number | undefined;
  let revision = 0;
  return ({ agents, workspaces, projects, archivedAgentTotal }: HistoryTree) => {
    if (
      previous &&
      (archived !== archivedAgentTotal ||
        changed(previous.agents, agents, [
          "id",
          "title",
          "archived",
          "updatedAt",
          "createdAt",
          "workspaceId",
          "executor",
          "model",
        ]) ||
        changed(previous.workspaces, workspaces, ["id", "projectId", "name", "branch", "path"]) ||
        changed(previous.projects, projects, ["id", "name"]))
    )
      revision++;
    previous = { agents, workspaces, projects };
    archived = archivedAgentTotal;
    return revision;
  };
}

export interface HistoryRow {
  session: HistorySessionSummary;
  hit: HistorySearchHit | null;
}

type Page = { items: readonly HistorySessionSummary[] } | { hits: readonly HistorySearchHit[] };

// Each request owns one append-only sequence. Snapshots expose a bounded
// prefix so an in-progress React render never sees half of a later page.
// Reset with a new sequence on query, authorization or refresh changes.
export function createHistoryRows() {
  const rows: HistoryRow[] = [];
  const keys: string[] = [];
  const byKey = new Map<string, number>();
  const identity = {};
  let totalMatches = 0;
  const add = (session: HistorySessionSummary, hit: HistorySearchHit | null) => {
    const key = session.key;
    if (byKey.has(key)) return;
    byKey.set(key, rows.length);
    keys.push(key);
    rows.push({ session, hit });
    if (hit) totalMatches += Math.max(1, hit.matchCount);
  };
  return function append(page: Page) {
    if ("hits" in page) for (const hit of page.hits) add(hit.session, hit);
    else for (const session of page.items) add(session, null);
    const length = rows.length;
    const indexOf = (key: string) => {
      const index = byKey.get(key);
      return index !== undefined && index < length ? index : -1;
    };
    return {
      length,
      totalMatches,
      keys: { length, at: (i: number) => (i >= 0 && i < length ? keys[i] : undefined), indexOf, identity },
      at: (i: number) => (i >= 0 && i < length ? rows[i] : undefined),
      get: (key: string) => rows[indexOf(key)],
    };
  };
}

export type HistoryRows = ReturnType<ReturnType<typeof createHistoryRows>>;
export const EMPTY_HISTORY_ROWS = createHistoryRows()({ items: [] });
