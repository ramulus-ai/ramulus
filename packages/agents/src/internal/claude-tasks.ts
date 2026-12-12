// Claude Code 2.1.341 stream-json attaches tool_use_result to the user frame,
// not the tool_result text block. TaskList is a full snapshot, the others are deltas.
import type { PlanEntry } from "@ramulus/core";
import { arr, type JsonObject, obj, str } from "./json.ts";

function status(value: unknown): PlanEntry["status"] | null {
  return value === "pending" || value === "in_progress" || value === "completed" ? value : null;
}

export class ClaudeTaskPlan {
  #tasks = new Map<string, PlanEntry>();

  apply(name: string, input: JsonObject, result: JsonObject): PlanEntry[] | null {
    if (name === "TaskList" && Array.isArray(result.tasks)) {
      const next = new Map<string, PlanEntry>();
      for (const item of result.tasks) {
        const task = obj(item);
        const id = str(task.id);
        const text = str(task.subject).trim();
        const state = status(task.status);
        if (!id || !text || !state || next.has(id)) return null;
        next.set(id, { text, status: state });
      }
      this.#tasks = next;
    } else if (name === "TaskCreate") {
      const task = obj(result.task);
      const id = str(task.id);
      const text = str(task.subject).trim();
      if (!id || !text || this.#tasks.has(id)) return null;
      this.#tasks.set(id, { text, status: "pending" });
    } else if (name === "TaskUpdate" && result.success === true) {
      const id = str(result.taskId);
      const previous = this.#tasks.get(id);
      if (!previous || input.taskId !== id) return null;
      const fields = arr(result.updatedFields);
      const change = obj(result.statusChange);
      if (fields.includes("deleted") && change.to === "deleted") {
        this.#tasks.delete(id);
      } else {
        const state = fields.includes("status") ? status(change.to) : previous.status;
        const text = fields.includes("subject") ? str(input.subject).trim() : previous.text;
        if (!state || !text || (state === previous.status && text === previous.text)) return null;
        this.#tasks.set(id, { text, status: state });
      }
    } else {
      return null;
    }
    return [...this.#tasks.values()];
  }
}
