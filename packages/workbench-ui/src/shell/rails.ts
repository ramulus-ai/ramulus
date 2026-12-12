// Connector rails for the Workbench tree, computed instead of patched into
// the DOM. Per row at depth ≥ 2: an elbow into the row, the trunk arriving from above, the trunk continuing
// to a later sibling, and through-guides for ancestors that still have later siblings. An expanded parent
// drops a stem. The current row's route is marked so CSS accents it. Depth caps at TREE_CAP.

export interface Rail {
  cls: string;
  g: number;
  path: boolean;
}

const TREE_CAP = 5;

export interface AncestorGuide {
  g: number;
  path: boolean;
}

/**
 * Computes connector rails for a single node in a nested collapsible tree (Workbench sidebar),
 * producing identical column geometry and active-path highlighting as `computeRails` while allowing
 * each branch to animate independently inside `<SidebarCollapse>` and `<FlipList>`.
 */
export function buildRowRails({
  d,
  hasNextSibling,
  isSelfOnPath,
  isAboveActiveSibling,
  hasExpandedChildren,
  childrenContainActive,
  ancestors,
  isRow = true,
}: {
  d: number;
  hasNextSibling: boolean;
  isSelfOnPath: boolean;
  isAboveActiveSibling: boolean;
  hasExpandedChildren: boolean;
  childrenContainActive: boolean;
  ancestors: readonly AncestorGuide[];
  isRow?: boolean;
}): Rail[] {
  const out: Rail[] = [];
  if (d >= 2) {
    const own = Math.min(d, TREE_CAP);
    const thru = new Map<number, boolean>();
    let down = hasNextSibling;
    let upPath = isSelfOnPath || isAboveActiveSibling;
    let downPath = isAboveActiveSibling;
    for (const anc of ancestors) {
      const c = Math.min(anc.g, TREE_CAP);
      if (c === own) {
        down = true;
        upPath ||= anc.path;
        downPath ||= anc.path;
      } else {
        thru.set(c, (thru.get(c) ?? false) || anc.path);
      }
    }
    for (const [c, p] of thru) out.push({ cls: "guide", g: c, path: p });
    out.push({ cls: down ? "elbow mid" : "elbow end", g: own, path: isSelfOnPath });
    out.push({ cls: `guide up${down ? "" : " end"}`, g: own, path: upPath });
    if (down) out.push({ cls: "guide tail", g: own, path: downPath });
  }
  if (d >= 1 && d < TREE_CAP && isRow && hasExpandedChildren) {
    out.push({ cls: "guide stem", g: d + 1, path: childrenContainActive });
  }
  return out;
}
