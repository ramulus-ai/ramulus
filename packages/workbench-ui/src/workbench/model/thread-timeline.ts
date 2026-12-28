import type { ItemOf } from "@ramulus/core";
import {
  type buildEntrySections,
  createCompletedWorkProjection,
  type Entry,
  entryKey,
  type WorkActivity,
} from "./entries.ts";

type Questions = readonly ItemOf<"question">[];
interface VisibleTimeline {
  history: readonly Entry[];
  entries: Entry[];
}

// History ends at a complete turn, so hiding controls and collapsing work
// never cross this boundary. Keep one prepared history per mounted pane.
export function createThreadTimeline() {
  let cached:
    | {
        source: readonly Entry[];
        questions: Questions;
        liveId: string | null;
        history: Entry[];
        project?: ReturnType<typeof createCompletedWorkProjection>;
      }
    | undefined;

  return ({ history, current }: ReturnType<typeof buildEntrySections>, questions: Questions, liveId: string | null) => {
    const keep = (entry: Entry) => {
      if (entry.k === "question" && entry.item.status === "pending")
        return !questions.some((q) => q.id === entry.item.id);
      return entry.k !== "live" || entry.optimistic || entry.turn.id === liveId;
    };
    if (!cached || cached.source !== history || cached.questions !== questions || cached.liveId !== liveId) {
      cached = { source: history, questions, liveId, history: history.filter(keep) };
    }
    const prior = cached;
    const tail = current.filter(keep);
    const entries = prior.history.length ? prior.history.concat(tail) : tail;
    let projectTail: ReturnType<typeof createCompletedWorkProjection> | undefined;
    return {
      entries,
      project(collapse: boolean, activity: WorkActivity): VisibleTimeline {
        if (!collapse) return { history: prior.history, entries };
        // A child or delegation can reopen an old group independently of
        // this turn. Recheck activity even when the raw history is stable.
        prior.project ??= createCompletedWorkProjection(prior.history);
        projectTail ??= createCompletedWorkProjection(tail);
        const before = prior.project(activity);
        const after = projectTail(activity);
        return { history: before, entries: before.length ? before.concat(after) : after };
      },
    };
  };
}

export function createVisibleEntryIndex() {
  let prior: (VisibleTimeline & { entryIds: string[] }) | undefined;
  return ({ entries: projected, history }: VisibleTimeline) => {
    const priorIds = prior?.entryIds ?? [];
    // Only an identical *visible* history proves row and key identity.
    let prefix = prior?.history === history ? history.length : 0;
    let ids: string[] | undefined;
    for (let i = prefix; i < projected.length; i++) {
      const entry = projected[i];
      if (!entry) continue;
      if (prefix === i && prior?.entries[i] === entry) {
        prefix++;
        continue;
      }
      const key = entryKey(entry);
      if (!ids && priorIds[i] !== key) ids = priorIds.slice(0, i);
      ids?.push(key);
    }
    const entries = prior && prefix === projected.length && prefix === prior.entries.length ? prior.entries : projected;
    const entryIds = ids ?? (priorIds.length === entries.length ? priorIds : priorIds.slice(0, entries.length));
    const entryPrefix =
      prior && prior.entries !== entries && prefix ? { entries: prior.entries, length: prefix } : undefined;
    prior = { entries, history, entryIds };
    return { entries, entryIds, entryPrefix };
  };
}
