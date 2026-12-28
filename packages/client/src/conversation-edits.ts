import type { Item } from "@ramulus/core";

type Items = readonly Item[];
// Never keep an earlier publication alive through a newer one. A change hint
// describes the latest event only, so it cannot prove a shared prefix by itself.
const edits = new WeakMap<Items, WeakMap<Items, readonly number[]>>();
const positions = new WeakMap<Items, Map<string, number>>();
const layouts = new WeakMap<Items, WeakRef<Items>>();

/** The Workbench keeps this layout while streaming text is painted separately. */
export function trackItemLayout(items: Items, layout: Items) {
  if (items !== layout && items.length === layout.length && edits.get(items)?.has(layout))
    layouts.set(items, new WeakRef(layout));
}

/** Positions changed by a direct replacement, frame batch or sorted tail append. */
export function conversationItemEdits(items: Items, previous: Items) {
  return edits.get(items)?.get(previous);
}

/** Only for an unchanged prefix with one new item, or unchanged IDs at stable positions. */
export function recordItemEdits(previous: Items, items: Items, changed: readonly number[]) {
  const proofs = new WeakMap([[previous, changed]]);
  edits.set(items, proofs);
  // Carry exactly one additional base across deltas. Never walk a chain of
  // snapshots, or keep growing a list for unusually wide parallel streams.
  const layout = layouts.get(previous)?.deref();
  const prior = layout && conversationItemEdits(previous, layout);
  if (layout && prior && prior.length <= 64 && changed.length <= 64) {
    const union = new Set(prior);
    for (const pos of changed) union.add(pos);
    if (union.size <= 64) proofs.set(layout, [...union]);
  }
  const index = positions.get(previous);
  if (!index) return;
  // Transfer ownership instead of keeping a map per snapshot. A branch from
  // an older publication lazily rebuilds its own index.
  positions.delete(previous);
  const appended = items[previous.length];
  if (appended) index.set(appended.id, previous.length);
  positions.set(items, index);
}

/** A stream on the last item needs no index. Structural appends would
 * otherwise search every preceding row to rule out an existing ID. */
export function upsertPosition(items: Items, id: string): number {
  if (items.at(-1)?.id === id) return items.length - 1;
  if (items.length < 256) return items.findLastIndex((item) => item.id === id);
  let index = positions.get(items);
  if (!index) {
    index = new Map();
    for (const [i, item] of items.entries()) index.set(item.id, i);
    positions.set(items, index);
  }
  return index.get(id) ?? -1;
}
