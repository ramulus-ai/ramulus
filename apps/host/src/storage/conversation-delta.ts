import type { HostEvent, Item } from "@ramulus/core";
import type { NewEvent } from "./repo.ts";

export const REPLAY_READ_BYTES = 512 * 1024;
export const MAX_DELTA_EVENTS = 1500;

type Change =
  | { agentId: string; type: "turn"; turnId: string }
  | { agentId: string; type: "upsert"; itemId: string; turnId: string }
  | { agentId: string; type: "remove"; itemId: string }
  | null;

function changeOf(event: NewEvent): Change {
  switch (event.type) {
    case "turn.upserted":
      return { type: "turn", agentId: event.turn.agentId, turnId: event.turn.id };
    case "item.upserted":
      return { type: "upsert", agentId: event.item.agentId, turnId: event.item.turnId, itemId: event.item.id };
    case "item.removed":
      return { type: "remove", agentId: event.agentId, itemId: event.itemId };
    default:
      return null;
  }
}

// One bounded ring per Repo. Store only committed IDs, including explicit slots
// for unrelated events so a partial interval never looks like a complete one.
export class ConversationDeltaIndex {
  private readonly slots: { seq: number; change: Change }[] = [];

  record(events: readonly HostEvent[]) {
    for (const event of events) {
      this.slots[event.seq % MAX_DELTA_EVENTS] = { seq: event.seq, change: changeOf(event) };
    }
  }

  read(agentId: string, since: number, through: number, live: readonly Item[], replay: () => NewEvent[] | null) {
    const turns = new Set<string>();
    const items = new Set<string>();
    const removed = new Set<string>();
    const recreated = new Set<string>();
    const apply = (change: Change) => {
      if (change?.agentId !== agentId) return;
      if (change.type === "remove") {
        items.delete(change.itemId);
        removed.add(change.itemId);
        recreated.delete(change.itemId);
      } else {
        turns.add(change.turnId);
        if (change.type === "upsert") {
          if (removed.delete(change.itemId)) recreated.add(change.itemId);
          items.add(change.itemId);
        }
      }
    };
    for (let seq = since + 1; seq <= through; seq++) {
      const slot = this.slots[seq % MAX_DELTA_EVENTS];
      if (slot?.seq !== seq) {
        // Older process or a write outside this Repo. Replay only if the
        // caller can prove coverage of the entire interval within budget.
        const events = replay();
        if (!events) return null;
        turns.clear();
        items.clear();
        removed.clear();
        recreated.clear();
        for (const event of events) apply(changeOf(event));
        break;
      }
      apply(slot.change);
    }
    const allItems = new Set(items);
    const overlay = new Map<string, Item>();
    for (const item of live) {
      if (item.agentId !== agentId) return null;
      turns.add(item.turnId);
      allItems.add(item.id);
      overlay.set(item.id, item);
      if (removed.delete(item.id)) recreated.add(item.id);
    }
    // A later removal may have brought the final item count back under budget.
    if (turns.size > 20 || allItems.size > 200) return null;
    return { turns, items: allItems, removed, recreated, overlay };
  }
}
