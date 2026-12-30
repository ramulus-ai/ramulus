import { projectReadItem } from "@ramulus/core";
import type { HostInstance } from "./host.ts";
import type { TurnsWindowResult } from "./storage/repo.ts";

/** Size projected items, since a large stored tool output can have a tiny preview.
 * Keep the anchor whole and stop reading each side at the first turn that won't fit. */
export function compactConversationPage(
  host: HostInstance,
  agentId: string,
  page: TurnsWindowResult,
  anchor: number,
  maxBytes: number,
  includePending: boolean,
) {
  const live = new Map(host.runtimeLiveItems(agentId).map((item) => [item.id, item]));
  const chunks: { turn: string; items: string[] }[] = [];
  let remaining = maxBytes;
  function take(index: number): boolean {
    const turn = page.turns[index];
    if (!turn) return false;
    const raw = JSON.stringify(turn);
    let bytes = Buffer.byteLength(raw);
    if (index !== anchor && bytes > remaining) return false;
    const items: string[] = [];
    for (const stored of host.repo.iterateTurnItems(agentId, turn.id)) {
      const item = JSON.stringify(projectReadItem(live.get(stored.id) ?? stored, { compact: true }));
      bytes += Buffer.byteLength(item);
      if (index !== anchor && bytes > remaining) return false;
      items.push(item);
    }
    if (index < anchor) chunks.unshift({ turn: raw, items });
    else chunks.push({ turn: raw, items });
    remaining -= bytes;
    return true;
  }

  take(anchor);
  let start = anchor;
  let end = anchor;
  let older = start > 0;
  let newer = end + 1 < page.turns.length;
  while (remaining > 0 && (older || newer)) {
    if (older && (!newer || anchor - start <= end - anchor)) {
      if (take(start - 1)) start--;
      else older = false;
    } else {
      if (take(end + 1)) end++;
      else newer = false;
    }
  }

  const turns = page.turns.slice(start, end + 1);
  const itemJson = chunks.flatMap((chunk) => chunk.items);
  const hasNewer = page.hasNewer || end + 1 < page.turns.length;
  if (includePending && !hasNewer) {
    const ids = new Set(turns.map((turn) => turn.id));
    for (const item of host.runtimeItemsForTurns(agentId, [], true)) {
      if (!ids.has(item.turnId)) itemJson.push(JSON.stringify(item));
    }
  }
  return {
    turnJson: chunks.map((chunk) => chunk.turn),
    itemJson,
    hasMore: page.hasMore || start > 0,
    hasNewer,
    oldestTurnIndex: turns[0]?.index ?? null,
    newestTurnIndex: turns.at(-1)?.index ?? null,
  };
}
