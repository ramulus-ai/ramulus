// @schovest/pi-goal 0.2.1 persists custom entries. Its setStatus text is presentation only.
// Pi 1.9.1 get_entries returns an append log, including abandoned branches, and the current leaf.
import { NativeGoal } from "@ramulus/core";
import { type JsonObject, num, obj, str } from "./json.ts";

export function isPiGoalCommand(raw: unknown): boolean {
  const command = obj(raw);
  return (
    command.name === "goal" &&
    command.source === "extension" &&
    command.enabled !== false &&
    str(obj(command.sourceInfo).path).replaceAll("\\", "/").endsWith("/node_modules/@schovest/pi-goal/src/index.ts")
  );
}

function parseGoal(data: JsonObject, nativeId: string): NativeGoal | null | undefined {
  if ("queue" in data || "pendingAction" in data) return undefined;
  if (data.goal === null) return null;
  const goal = obj(data.goal);
  const seconds = num(goal.timeUsedSeconds);
  if (
    !str(goal.id).trim() ||
    str(goal.id).trim() !== goal.id ||
    str(goal.text).length > 4000 ||
    seconds === null ||
    seconds < 0 ||
    [goal.startedAt, goal.updatedAt, goal.iteration, goal.baselineTokens].some((n) => num(n) === null)
  )
    return undefined;
  const status =
    goal.status === "usage_limited"
      ? "usageLimited"
      : goal.status === "budget_limited"
        ? "budgetLimited"
        : ["active", "paused", "blocked", "complete"].includes(str(goal.status))
          ? goal.status
          : undefined;
  const parsed = NativeGoal.safeParse({
    nativeId,
    objective: goal.text,
    status,
    tokensUsed: goal.tokensUsed,
    tokenBudget: goal.tokenBudget ?? null,
    timeUsedSeconds: Math.floor(seconds),
  });
  return parsed.success ? parsed.data : undefined;
}

type BranchState = NativeGoal | null | undefined;

/** In append order every entry inherits its parent's projection, including an explicit clear.
 * Keep only the shared projection references, never message bodies or tool results. */
export class PiGoalBranch {
  readonly #entries = new Map<string, BranchState>();
  cursor: string | undefined;

  apply(snapshot: JsonObject, nativeId: string): NativeGoal | null | undefined {
    if (!Array.isArray(snapshot.entries) || (snapshot.leafId !== null && !str(snapshot.leafId))) return undefined;
    const batch = new Map<string, BranchState>();
    for (const raw of snapshot.entries) {
      const entry = obj(raw);
      const id = str(entry.id);
      const parentId = entry.parentId === null ? null : str(entry.parentId);
      if (!id || parentId === "" || batch.has(id) || this.#entries.has(id)) return undefined;
      if (parentId && !batch.has(parentId) && !this.#entries.has(parentId)) return undefined;
      const inherited =
        parentId === null ? null : batch.has(parentId) ? batch.get(parentId) : this.#entries.get(parentId);
      batch.set(
        id,
        entry.type === "custom" && entry.customType === "goal-state" ? parseGoal(obj(entry.data), nativeId) : inherited,
      );
    }
    const leafId = snapshot.leafId === null ? null : str(snapshot.leafId);
    if (leafId && !batch.has(leafId) && !this.#entries.has(leafId)) return undefined;
    for (const [id, state] of batch) {
      this.#entries.set(id, state);
      this.cursor = id;
    }
    return leafId === null ? null : this.#entries.get(leafId);
  }
}
