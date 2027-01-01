// Root-relative placement for delegation trees. Only the root chooses sides;
// a whole subtree keeps the same outward direction as it grows.
import type { GraphEdge } from "@ramulus/core";
import type { EnrichedGraphNode } from "./delegation-graph.ts";

export type GraphSide = "left" | "right" | "top" | "bottom";
export const oppositeSide = { left: "right", right: "left", top: "bottom", bottom: "top" } as const;

interface HubSlot {
  primary: number;
  cross: number;
  /** The incoming edge leaves the parent through `exit`. On a narrow spine
   * it turns into the card from the side before the next branch starts. */
  exit: GraphSide;
  inSide: GraphSide;
  outSide: GraphSide;
}

interface CardSpacing {
  cardW: number;
  cardH: number;
  siblingGap: number;
  layerGap: number;
}

const horizontal = (side: GraphSide) => side === "left" || side === "right";

// Exchange only the two slots involved, rather than sorting the entire graph
// by subtree size whenever a worker starts delegating.
function spreadBranches(order: GraphSide[], buckets: Record<GraphSide, string[]>, continuing: Set<string>) {
  const active = (id: string) => continuing.has(id);
  const available = new Set(order.filter((side) => !buckets[side].some(active)));
  for (const side of order) {
    const group = buckets[side];
    for (const id of group.filter(active).slice(1)) {
      const opposite = oppositeSide[side];
      const target = available.has(opposite) ? opposite : available.values().next().value;
      if (!target) return;
      const other = buckets[target];
      const leaf = other[0];
      if (leaf === undefined) return;
      group[group.indexOf(id)] = leaf;
      other[0] = id;
      available.delete(target);
    }
  }
}

export function planWorkerHub(
  byLayer: Map<number, EnrichedGraphNode[]>,
  layerOf: Map<string, number>,
  edges: readonly Pick<GraphEdge, "from" | "to" | "kind">[],
  isLR: boolean,
  sizes: CardSpacing,
  compact: boolean,
  viewport?: { w: number; h: number },
) {
  const roots = byLayer.get(0);
  const root = roots?.[0];
  const workers = byLayer.get(1);
  if (!viewport || viewport.w <= 0 || viewport.h <= 0 || roots?.length !== 1 || !root?.isRoot) return null;
  if (!workers || workers.length < 3 || !workers.every((w) => w.parentId === root.id)) return null;

  // Only project a tree if every visible edge has a unique slot in it. A
  // dependency join or bypass still needs the layered router and its lanes.
  const parents = new Map<string, string>();
  const continuing = new Set<string>();
  let tree = edges.length === layerOf.size - 1;
  for (const edge of edges) {
    const from = layerOf.get(edge.from);
    const to = layerOf.get(edge.to);
    if (from === undefined || to === undefined || to <= from) return null;
    if ((from === 0 || to === 1) && (from !== 0 || to !== 1 || edge.kind !== "delegates")) return null;
    if (from === 1) continuing.add(edge.from);
    if (parents.has(edge.to) || to !== from + 1) tree = false;
    parents.set(edge.to, edge.from);
  }

  const forward = isLR ? "right" : "bottom";
  const back = oppositeSide[forward];
  const near = isLR ? "top" : "left";
  const far = oppositeSide[near];
  const { cardW, cardH, siblingGap, layerGap } = sizes;
  const primarySize = isLR ? cardW : cardH;
  const crossSize = isLR ? cardH : cardW;
  const narrow = compact || (isLR ? viewport.h : viewport.w) < 2.5 * crossSize;
  if (!tree && (narrow ? continuing.size > 2 : workers.length - continuing.size < 2)) return null;

  // Measure bottom-up, then give siblings disjoint intervals in source order.
  // Using the original order rather than the DAG crossing sort keeps a new
  // grandchild from swapping the sides of unrelated first-level branches.
  const children = new Map<string, string[]>();
  const leaves = new Map<string, number>();
  const span = (id: string) => leaves.get(id) ?? 1;
  if (tree) {
    for (let l = byLayer.size - 1; l >= 2; l--) {
      for (const { id } of byLayer.get(l) ?? []) {
        const parent = parents.get(id);
        if (parent === undefined) return null;
        const list = children.get(parent) ?? [];
        list.push(id);
        children.set(parent, list);
        leaves.set(parent, (leaves.get(parent) ?? 0) + span(id));
      }
    }
  }

  function project(
    group: string[],
    step: number,
    fan: boolean,
    visit: (id: string, depth: number, offset: number) => void,
  ) {
    const queue: { id: string; depth: number; start: number; drift: number }[] = [];
    let start = -group.reduce((sum, id) => sum + span(id), 0) / 2;
    group.forEach((id, i) => {
      const position = i - (group.length - 1) / 2;
      visit(id, 1, position * step);
      // Ease long parallel chains apart towards the corners, then stay straight.
      const drift = fan && byLayer.size > 3 ? (position * 0.8) / Math.max(1, group.length - 1) : 0;
      queue.push({ id, depth: 1, start, drift });
      start += span(id);
    });
    for (const branch of queue) {
      let cursor = branch.start;
      for (const id of children.get(branch.id) ?? []) {
        const depth = branch.depth + 1;
        const center = cursor + span(id) / 2 + branch.drift * Math.min(2, depth - 1);
        visit(id, depth, Math.round(center * step));
        queue.push({ id, depth, start: cursor, drift: branch.drift });
        cursor += span(id);
      }
    }
  }

  const slots = new Map<string, HubSlot>();
  const sides = new Set<GraphSide>();
  let min = 0;
  let max = 0;
  let radius = 0;
  const place = (id: string, primary: number, cross: number, exit: GraphSide, side = exit, outSide = side) => {
    min = Math.min(min, primary);
    max = Math.max(max, primary);
    radius = Math.max(radius, Math.abs(cross));
    slots.set(id, { primary, cross, exit, inSide: oppositeSide[side], outSide });
    if (layerOf.get(id) === 1) sides.add(exit);
  };
  // A joined DAG may still wrap its terminal workers around the coordinator.
  // Keep all continuing paths on the forward side for the shared next rank.
  const pinned = tree ? [] : workers.filter((w) => continuing.has(w.id)).map((w) => w.id);
  const free = workers.filter((w) => tree || !continuing.has(w.id)).map((w) => w.id);
  if (narrow) {
    // A central spine keeps two columns at reading size on a phone. The end
    // pairs grow along the spine; inner pairs grow out of its left/right banks.
    const front = [...pinned];
    const rear: string[] = [];
    for (const [index, id] of free.entries()) {
      const keepPair = pinned.length === 2 && index === free.length - 1 && front.length % 2 === 0;
      if (!keepPair && Math.floor(front.length / 2) <= Math.floor(rear.length / 2)) front.push(id);
      else rear.push(id);
    }
    for (const sign of [-1, 1]) {
      const group = sign < 0 ? rear : front;
      const exit = sign < 0 ? back : forward;
      let distance = primarySize + layerGap;
      const rowStep = primarySize + siblingGap;
      const pairStep = crossSize + 38;
      const endCount = group.length % 2 || 2;
      for (let i = endCount; i < group.length; i += 2) {
        const a = group[i];
        const b = group[i + 1];
        if (a === undefined || b === undefined) return null;
        const half = ((Math.max(span(a), span(b)) - 1) * rowStep) / 2;
        distance += half;
        for (const [id, dir] of [
          [a, -1],
          [b, 1],
        ] as const) {
          const side = dir < 0 ? near : far;
          project([id], rowStep, false, (node, depth, offset) => {
            const cross = dir * (pairStep / 2 + (depth - 1) * (crossSize + layerGap));
            place(node, sign * distance + offset, cross, depth === 1 ? exit : side, side);
          });
        }
        distance += half + rowStep;
      }
      project(group.slice(0, endCount), pairStep, false, (id, depth, offset) => {
        const side = depth > 1 || !offset ? exit : offset < 0 ? near : far;
        place(id, sign * (distance + (depth - 1) * (primarySize + layerGap)), offset, exit, side, exit);
      });
    }
  } else {
    const buckets: Record<GraphSide, string[]> = { left: [], right: [], top: [], bottom: [] };
    const order: GraphSide[] = workers.length === 3 ? [forward, near, far] : [forward, back, near, far];
    const next: GraphSide[] = [near, far, forward, back];
    const stepX = cardW + siblingGap;
    const stepY = cardH + siblingGap;
    const load = (side: GraphSide) => {
      const count = buckets[side].length;
      if (count < 2) return count;
      return 2 + (count + 1) * (horizontal(side) ? stepY / viewport.h : stepX / viewport.w);
    };
    buckets[forward].push(...pinned);
    // In portrait, a horizontal chain spends most of the available width on
    // just two cards. Prefer the long axis for branches, then fill the flanks.
    const tall = tree && !isLR && viewport.h > viewport.w && workers.length > 3;
    const vertical = new Set<string>();
    if (tall) {
      const limit = Math.min(workers.length - 2, 2 * Math.ceil(viewport.w / stepX));
      for (const id of free) {
        if (!continuing.has(id) || vertical.size >= limit) continue;
        buckets[vertical.size % 2 ? back : forward].push(id);
        vertical.add(id);
      }
    }
    for (const id of free) {
      if (vertical.has(id)) continue;
      const priority = order.every((side) => buckets[side].length > 0) ? next : order;
      const side = priority.reduce((a, b) => (load(a) <= load(b) ? a : b));
      buckets[side].push(id);
    }
    if (tree && !tall) spreadBranches(order, buckets, continuing);

    // Expand each ring just enough to clear the widest fan on its perpendicular
    // sides. A broad outer wave must not push the inner ring away from the root.
    const rings = Array.from({ length: byLayer.size }, () => ({
      spanX: 0,
      spanY: 0,
      nodes: [] as { id: string; side: GraphSide; offset: number }[],
    }));
    for (const side of order) {
      const group = buckets[side];
      if (side === back || side === far) group.reverse();
      project(group, horizontal(side) ? stepY : stepX, !tall || horizontal(side), (id, depth, offset) => {
        const ring = rings[depth];
        if (!ring) return;
        if (horizontal(side)) ring.spanY = Math.max(ring.spanY, Math.abs(offset));
        else ring.spanX = Math.max(ring.spanX, Math.abs(offset));
        ring.nodes.push({ id, side, offset });
      });
    }
    let rx = 0;
    let ry = 0;
    for (const [depth, ring] of rings.entries()) {
      if (!depth) continue;
      rx = Math.max(rx + cardW + (depth === 1 ? 78 : 64), ring.spanX + cardW / 2 + 56);
      ry = Math.max(ry + cardH + (depth === 1 ? 74 : 36), ring.spanY + cardH + siblingGap);
      for (const { id, side, offset } of ring.nodes) {
        const x = horizontal(side) ? (side === "left" ? -rx : rx) : offset;
        const y = horizontal(side) ? offset : side === "top" ? -ry : ry;
        const primary = isLR ? x : y;
        const triangle = workers.length === 3 && side !== forward;
        place(id, triangle ? primary - (isLR ? rx : ry) / 2 : primary, isLR ? y : x, side);
      }
    }
  }
  return { slots, sides: [...sides], min: tree ? -Math.max(-min, max) : min, max, radius, tree };
}

export function spokePath(x1: number, y1: number, x2: number, y2: number, slot: HubSlot): string {
  const horizontal = slot.exit === "left" || slot.exit === "right";
  const dx = x2 - x1;
  const dy = y2 - y1;
  if (oppositeSide[slot.exit] !== slot.inSide) {
    const rx = Math.sign(dx) * 12;
    const ry = Math.sign(dy) * 12;
    return horizontal
      ? `M ${x1} ${y1} L ${x2 - rx} ${y1} Q ${x2} ${y1} ${x2} ${y1 + ry} L ${x2} ${y2}`
      : `M ${x1} ${y1} L ${x1} ${y2 - ry} Q ${x1} ${y2} ${x1 + rx} ${y2} L ${x2} ${y2}`;
  }
  // On long runs, share a short stem before fanning out. Limit the approach
  // at each card to the clearance between adjacent sides of the hub.
  const distance = horizontal ? dx : dy;
  const stem = Math.sign(distance) * Math.max(0, Math.round((Math.abs(distance) - 120) / 3));
  const pull = (distance + stem) / 2;
  const approach = Math.sign(distance) * Math.min(horizontal ? 56 : 76, Math.abs(distance - stem) / 2);
  return horizontal
    ? `M ${x1} ${y1} L ${x1 + stem} ${y1} C ${x1 + pull} ${y1}, ${x2 - approach} ${y2}, ${x2} ${y2}`
    : `M ${x1} ${y1} L ${x1} ${y1 + stem} C ${x1} ${y1 + pull}, ${x2} ${y2 - approach}, ${x2} ${y2}`;
}
