// Pure drag-and-drop & keyboard reordering helpers for the Workbench sidebar tree
// (Projects, Workspaces with Worktree Family grouping, and sibling Agents).
import type { Workspace } from "@ramulus/core";
import type { SidebarOrderPrefs, WorkbenchView } from "../../state/ui-store.ts";

export type DropSide = "before" | "after";

export interface WorkspaceFamilyEntry {
  ws: Workspace;
  isFamilyChild: boolean;
  depth?: number;
  parentWsId?: string | null;
}

function belongsToView(key: string, view: WorkbenchView): boolean {
  return (key.startsWith("p:") || key.startsWith("t:")) === (view === "threads");
}

export function hasCustomSidebarOrder(order: SidebarOrderPrefs, view: WorkbenchView): boolean {
  return (
    order.projects.length > 0 ||
    (view === "worktrees" && Object.keys(order.workspaces).length > 0) ||
    Object.keys(order.agents).some((key) => belongsToView(key, view))
  );
}

/** Projects are shared across destinations. Only reset the list's own workspace and conversation orders. */
export function resetSidebarOrder(order: SidebarOrderPrefs, view: WorkbenchView): SidebarOrderPrefs {
  return {
    projects: [],
    workspaces: view === "worktrees" ? {} : order.workspaces,
    agents: Object.fromEntries(Object.entries(order.agents).filter(([key]) => !belongsToView(key, view))),
  };
}

/**
 * Moves `draggedId` before or after `targetId` within `list`.
 * Returns `null` when either ID is missing, equal, or the order would not change.
 */
export function moveIdInList(
  list: readonly string[],
  draggedId: string,
  targetId: string,
  side: DropSide,
): string[] | null {
  if (draggedId === targetId) return null;
  const fromIdx = list.indexOf(draggedId);
  const targetIdx = list.indexOf(targetId);
  if (fromIdx < 0 || targetIdx < 0) return null;

  const next = list.filter((id) => id !== draggedId);
  const nextTargetIdx = next.indexOf(targetId);
  const insertAt = side === "before" ? nextTargetIdx : nextTargetIdx + 1;
  next.splice(insertAt, 0, draggedId);

  for (let i = 0; i < list.length; i++) {
    if (next[i] !== list[i]) return next;
  }
  return null;
}

/**
 * Resolves the effective drop side for `draggedId` hovered over `targetId`.
 * If `rawSide` would be a no-op (e.g. hovering the top half of the immediate next sibling),
 * automatically flips to the opposite side when that produces a real move.
 */
export function resolveEffectiveDropSide(
  list: readonly string[],
  draggedId: string,
  targetId: string,
  rawSide: DropSide,
): DropSide | null {
  if (draggedId === targetId) return null;
  if (moveIdInList(list, draggedId, targetId, rawSide) !== null) return rawSide;
  const flipped: DropSide = rawSide === "before" ? "after" : "before";
  if (moveIdInList(list, draggedId, targetId, flipped) !== null) return flipped;
  return null;
}

/** Moves `id` one slot up or down inside `list`; returns `null` when already at the edge. */
export function nudgeIdInList(list: readonly string[], id: string, direction: "up" | "down"): string[] | null {
  const idx = list.indexOf(id);
  if (idx < 0) return null;
  const nextIdx = direction === "up" ? idx - 1 : idx + 1;
  if (nextIdx < 0 || nextIdx >= list.length) return null;
  const next = [...list];
  const [moved] = next.splice(idx, 1);
  if (moved === undefined) return null;
  next.splice(nextIdx, 0, moved);
  return next;
}

/**
 * Merges a reordered visible subset (`nextVisibleIds`) back into a persisted full order (`existing`),
 * keeping any non-visible IDs (e.g. offline/other Hosts or hidden archived items) in place.
 */
export function mergeSubsetOrder(
  existing: readonly string[] | undefined,
  visibleIds: readonly string[],
  nextVisibleIds: readonly string[],
): string[] {
  const visibleSet = new Set(visibleIds);
  const out: string[] = [];
  const seen = new Set<string>();
  let cursor = 0;

  const pushUnique = (id: string) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push(id);
  };

  for (const id of existing ?? []) {
    if (visibleSet.has(id)) {
      while (cursor < nextVisibleIds.length) {
        const nextId = nextVisibleIds[cursor++] as string;
        if (!seen.has(nextId)) {
          pushUnique(nextId);
          break;
        }
      }
    } else {
      pushUnique(id);
    }
  }

  while (cursor < nextVisibleIds.length) {
    pushUnique(nextVisibleIds[cursor++] as string);
  }

  return out;
}

/**
 * Promotes `id` to the front of an existing custom order list (used when pinning an Agent in manual mode).
 * Returns `undefined` when no custom list exists yet.
 */
export function promoteIdInOrder(existing: readonly string[] | undefined, id: string): string[] | undefined {
  if (!existing || existing.length === 0) return undefined;
  return [id, ...existing.filter((item) => item !== id)];
}

interface WorkspaceTreeNode {
  id: string;
  parentId: string | null;
  children: WorkspaceTreeNode[];
}

function buildWorkspaceTree(entries: readonly WorkspaceFamilyEntry[]): {
  roots: WorkspaceTreeNode[];
  byId: Map<string, WorkspaceTreeNode>;
} {
  const roots: WorkspaceTreeNode[] = [];
  const byId = new Map<string, WorkspaceTreeNode>();
  let lastHeadId: string | null = null;
  for (const entry of entries) {
    const id = entry.ws.id;
    let parentId: string | null = null;
    if (entry.parentWsId && byId.has(entry.parentWsId)) {
      parentId = entry.parentWsId;
    } else if (entry.isFamilyChild && lastHeadId && byId.has(lastHeadId)) {
      parentId = lastHeadId;
    }
    const node: WorkspaceTreeNode = { id, parentId, children: [] };
    byId.set(id, node);
    const parent = parentId ? byId.get(parentId) : undefined;
    if (parent) {
      parent.children.push(node);
    } else {
      lastHeadId = id;
      roots.push(node);
    }
  }
  return { roots, byId };
}

/** Check each subtree against the edges of its sibling list without simulating moves. */
export function workspaceMoveFlags(entries: readonly WorkspaceFamilyEntry[]) {
  const { roots, byId } = buildWorkspaceTree(entries);
  const flags = new Map<string, { up: boolean; down: boolean }>();
  for (const node of byId.values()) {
    const siblings = node.parentId ? byId.get(node.parentId)?.children : roots;
    if (siblings) flags.set(node.id, { up: siblings[0] !== node, down: siblings.at(-1) !== node });
  }
  return flags;
}

function flattenWorkspaceTree(nodes: readonly WorkspaceTreeNode[], out: string[] = []): string[] {
  for (const n of nodes) {
    out.push(n.id);
    if (n.children.length > 0) flattenWorkspaceTree(n.children, out);
  }
  return out;
}

function lastDescendantId(node: WorkspaceTreeNode): string {
  let cur = node;
  for (let child = cur.children.at(-1); child; child = cur.children.at(-1)) cur = child;
  return cur.id;
}

function isAncestor(byId: ReadonlyMap<string, WorkspaceTreeNode>, maybeAncestorId: string, nodeId: string): boolean {
  let cur = byId.get(nodeId)?.parentId ?? null;
  while (cur) {
    if (cur === maybeAncestorId) return true;
    cur = byId.get(cur)?.parentId ?? null;
  }
  return false;
}

export interface WorkspaceDropResolution {
  /** Logical target workspace ID used to commit the drop. */
  targetId: string;
  /** Logical side (`before` or `after`) used to commit the drop. */
  side: DropSide;
  /** Visual anchor workspace ID where the insertion line should be painted (avoids splitting Worktree subtrees). */
  visualAnchorId: string;
  /** Visual side on `visualAnchorId` where the insertion line should be painted. */
  visualSide: DropSide;
}

/**
 * Resolves a workspace drag-over target within a single Project while preserving recursive Worktree subtrees:
 * - Each node reorders strictly among its sibling group (same `parentId`), carrying its entire descendant subtree intact;
 * - Hovering a descendant of a sibling anchors cleanly after that sibling's subtree.
 */
export function resolveWorkspaceDrop(
  entries: readonly WorkspaceFamilyEntry[],
  draggedId: string,
  hoveredId: string,
  rawSide: DropSide,
): WorkspaceDropResolution | null {
  if (draggedId === hoveredId) return null;
  const { roots, byId } = buildWorkspaceTree(entries);
  const dragged = byId.get(draggedId);
  const hovered = byId.get(hoveredId);
  if (!dragged || !hovered) return null;
  if (isAncestor(byId, draggedId, hoveredId)) return null;

  const siblings = dragged.parentId ? (byId.get(dragged.parentId)?.children ?? []) : roots;
  const siblingIds = siblings.map((s) => s.id);
  const siblingSet = new Set(siblingIds);

  // Lift `hovered` up to the sibling node sharing `dragged.parentId`, if hovered is a descendant of one.
  let targetSibling: WorkspaceTreeNode | undefined = hovered;
  let hoveredWasDescendant = false;
  while (targetSibling && !siblingSet.has(targetSibling.id)) {
    targetSibling = targetSibling.parentId ? byId.get(targetSibling.parentId) : undefined;
    hoveredWasDescendant = true;
  }
  if (!targetSibling || targetSibling.id === draggedId) return null;

  const preferredSide: DropSide = hoveredWasDescendant ? "after" : rawSide;
  const effectiveSide = resolveEffectiveDropSide(siblingIds, draggedId, targetSibling.id, preferredSide);
  if (!effectiveSide) return null;

  const visualAnchorId = effectiveSide === "after" ? lastDescendantId(targetSibling) : targetSibling.id;
  return {
    targetId: targetSibling.id,
    side: effectiveSide,
    visualAnchorId,
    visualSide: effectiveSide,
  };
}

/** Computes the next flat Workspace ID list for a Project after dropping `draggedId` onto `targetId`. */
export function reorderWorkspaceFamilies(
  entries: readonly WorkspaceFamilyEntry[],
  draggedId: string,
  targetId: string,
  side: DropSide,
): string[] | null {
  const { roots, byId } = buildWorkspaceTree(entries);
  const dragged = byId.get(draggedId);
  const target = byId.get(targetId);
  if (!dragged || !target || dragged.parentId !== target.parentId) return null;

  const siblings = dragged.parentId ? (byId.get(dragged.parentId)?.children ?? []) : roots;
  const siblingIds = siblings.map((s) => s.id);
  const nextIds = moveIdInList(siblingIds, draggedId, targetId, side);
  if (!nextIds) return null;

  const reordered = nextIds.map((id) => byId.get(id)).filter((entry) => entry !== undefined);
  const parent = dragged.parentId ? byId.get(dragged.parentId) : undefined;
  if (parent) {
    parent.children = reordered;
    return flattenWorkspaceTree(roots);
  }
  return flattenWorkspaceTree(reordered);
}

/** Moves a workspace (and its descendant subtree) one slot up or down among its siblings. */
export function nudgeWorkspaceFamily(
  entries: readonly WorkspaceFamilyEntry[],
  wsId: string,
  direction: "up" | "down",
): string[] | null {
  const { roots, byId } = buildWorkspaceTree(entries);
  const node = byId.get(wsId);
  if (!node) return null;
  const siblings = node.parentId ? (byId.get(node.parentId)?.children ?? []) : roots;
  const siblingIds = siblings.map((s) => s.id);
  const nextIds = nudgeIdInList(siblingIds, wsId, direction);
  if (!nextIds) return null;

  const reordered = nextIds.map((id) => byId.get(id)).filter((entry) => entry !== undefined);
  const parent = node.parentId ? byId.get(node.parentId) : undefined;
  if (parent) {
    parent.children = reordered;
    return flattenWorkspaceTree(roots);
  }
  return flattenWorkspaceTree(reordered);
}
