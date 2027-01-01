import type { Item, Turn } from "@ramulus/core";

import type { TurnsWindowOptions, TurnsWindowResult } from "./storage/turns-window.ts";

export function conversationPageAnchor(turns: Turn[], opts: TurnsWindowOptions): number {
  const around = opts.aroundTurn;
  if (around !== undefined)
    return Math.max(
      0,
      turns.findLastIndex((turn) => turn.index <= around),
    );
  return opts.afterTurn !== undefined ? 0 : Math.max(0, turns.length - 1);
}

export interface SerializedConversationItem {
  turnId: string;
  json: string;
  bytes: number;
}

export interface CompactConversationPageSlice {
  turnJson: string[];
  itemJson: string[];
  hasMore: boolean;
  hasNewer: boolean;
  oldestTurnIndex: number | null;
  newestTurnIndex: number | null;
}

export interface CompactConversationPageSources {
  itemsForTurn: (turnId: string) => Iterable<SerializedConversationItem>;
  pendingItems?: () => Iterable<SerializedConversationItem>;
}

export function serializeCompactConversationBody(
  agentId: string,
  slice: CompactConversationPageSlice,
  agentJson: string | null,
  seq: number,
): string {
  return (
    `{"agentId":${JSON.stringify(agentId)},"turns":[${slice.turnJson.join(",")}],"items":[${slice.itemJson.join(",")}]` +
    (agentJson !== null ? `,"agent":${agentJson}` : "") +
    `,"hasMore":${slice.hasMore},"oldestTurnIndex":${JSON.stringify(slice.oldestTurnIndex)}` +
    `,"hasNewer":${slice.hasNewer},"newestTurnIndex":${JSON.stringify(slice.newestTurnIndex)}` +
    `,"seq":${seq}}`
  );
}

/**
 * Selects a compact conversation window from already-projected item JSON.
 *
 * The projection source deliberately owns parsing and compacting. This helper only performs
 * contiguous turn selection and byte accounting, so the same semantics can run on the Host or
 * on the compact-read worker without sharing a SQLite connection across threads.
 */
export function compactConversationPageFromSources(
  page: TurnsWindowResult,
  anchor: number,
  maxBytes: number | undefined,
  includePending: boolean,
  sources: CompactConversationPageSources,
): CompactConversationPageSlice {
  const chunks: { turn: string; items: string[] }[] = [];
  let remaining = maxBytes ?? Number.POSITIVE_INFINITY;
  const safeAnchor = Math.max(0, Math.min(anchor, page.turns.length - 1));

  function take(index: number): boolean {
    const turn = page.turns[index];
    if (!turn) return false;
    const raw = JSON.stringify(turn);
    let bytes = Buffer.byteLength(raw);
    const isAnchor = maxBytes !== undefined && index === safeAnchor;
    if (maxBytes !== undefined && !isAnchor && bytes > remaining) return false;

    const items: string[] = [];
    for (const item of sources.itemsForTurn(turn.id)) {
      bytes += item.bytes;
      if (maxBytes !== undefined && !isAnchor && bytes > remaining) return false;
      items.push(item.json);
    }

    chunks[index] = { turn: raw, items };
    remaining -= bytes;
    return true;
  }

  let start = 0;
  let end = page.turns.length - 1;
  if (maxBytes !== undefined) {
    take(safeAnchor);
    start = safeAnchor;
    end = safeAnchor;

    let older = start > 0;
    let newer = end + 1 < page.turns.length;
    while (remaining > 0 && (older || newer)) {
      if (older && (!newer || safeAnchor - start <= end - safeAnchor)) {
        if (take(start - 1)) start--;
        else older = false;
      } else {
        if (take(end + 1)) end++;
        else newer = false;
      }
    }
  } else {
    for (let index = 0; index < page.turns.length; index++) take(index);
  }

  const turns = page.turns.slice(start, end + 1);
  const selected = chunks.slice(start, end + 1);
  const itemJson = selected.flatMap((chunk) => chunk.items);
  const hasNewer = page.hasNewer || (maxBytes !== undefined && end + 1 < page.turns.length);
  if (includePending && !hasNewer && sources.pendingItems) {
    const ids = new Set(turns.map((turn) => turn.id));
    for (const item of sources.pendingItems()) {
      if (ids.has(item.turnId)) continue;
      if (maxBytes !== undefined && item.bytes > remaining) break;
      itemJson.push(item.json);
      remaining -= item.bytes;
    }
  }

  return {
    turnJson: selected.map((chunk) => chunk.turn),
    itemJson,
    hasMore: page.hasMore || (maxBytes !== undefined && start > 0),
    hasNewer,
    oldestTurnIndex: turns[0]?.index ?? null,
    newestTurnIndex: turns.at(-1)?.index ?? null,
  };
}

export function serializedItem(item: Item, json = JSON.stringify(item)): SerializedConversationItem {
  return { turnId: item.turnId, json, bytes: Buffer.byteLength(json) };
}
