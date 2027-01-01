import {
  type PluginChanges,
  type PluginRun,
  storePluginChanges,
  storePluginCommand,
  storeRankingRun,
} from "@ramulus/core";

interface RankingView {
  workspace: string;
  generation: number;
  revision: number;
  event?: string;
  seq: number;
}

/** One authenticated client. Keep only the current control identity,
 * never the paths, displayed data, submitted values or full frames. */
export class StorePluginViews {
  #views = new Map<string, RankingView>();
  clear() {
    this.#views.clear();
  }

  // Keep the sequence and revision floor when a response cannot be trusted.
  // A delayed earlier frame must not re-enable the previous control.
  invalidate(workspace: string, id: string) {
    const previous = this.#views.get(id);
    if (previous?.workspace === workspace) delete previous.event;
  }

  observe(run: PluginRun, workspace: string, id: string) {
    const previous = this.#views.get(id);
    if (!storeRankingRun(run, workspace, id)) {
      this.invalidate(workspace, id);
      throw new Error("unsupported_channel");
    }
    const frame = run.frame;
    const control = frame?.root.kind === "panel" ? frame.root.children[0] : undefined;
    const seq = run.seq ?? 0;
    if (
      previous &&
      (previous.workspace !== workspace ||
        previous.generation !== run.generation ||
        seq < previous.seq ||
        (frame && frame.revision < previous.revision))
    )
      throw new Error("stale_frame");
    this.#views.delete(id);
    if (this.#views.size >= 128) {
      const oldest = this.#views.keys().next();
      if (!oldest.done) this.#views.delete(oldest.value);
    }
    this.#views.set(id, {
      workspace,
      seq,
      generation: run.generation,
      revision: frame?.revision ?? 0,
      ...(!run.diagnostic && control?.kind === "toggle" ? { event: control.event } : {}),
    });
    return run;
  }

  /** Validate the serialized request so both command APIs enforce the same
   * callback identity, including after JSON serialization. */
  checkCommand(type: string, commandId: string, body: string) {
    const { type: wireType, commandId: wireId, ...input } = JSON.parse(body);
    if (wireType !== type || wireId !== commandId || !this.allows(type, input)) throw new Error("unsupported_channel");
  }

  allows(type: string, input: unknown) {
    if (!storePluginCommand(type, input)) return false;
    if (type === "plugin.input") {
      const { instance, workspaceId, generation, revision, event } = input as Record<string, unknown>;
      const view = this.#views.get(String(instance));
      return (
        !!view &&
        view.workspace === workspaceId &&
        view.generation === generation &&
        view.revision === revision &&
        view.event === event
      );
    }
    if (type === "plugin.view.release" || type === "plugin.cancel") {
      // Cancellation and release also apply before the first frame arrives.
      const { workspaceId, runId } = input as { workspaceId: string; runId: string };
      const view = this.#views.get(runId);
      if (view && view.workspace !== workspaceId) return false;
      this.#views.delete(runId);
    }
    return true;
  }

  project(workspace: string, changes: PluginChanges): PluginChanges {
    const events: PluginChanges["events"] = [];
    let invalidate = changes.reset;
    for (const event of storePluginChanges(changes).events) {
      switch (event.type) {
        case "plugin.installation.changed":
        case "plugin.access.changed":
          invalidate = true;
          events.push(event);
          break;
        case "plugin.run.changed": {
          const view = this.#views.get(event.resourceId);
          if (!view || view.workspace !== workspace) continue;
          if (event.seq > view.seq) {
            view.seq = event.seq;
            delete view.event;
          }
          events.push(event);
          break;
        }
      }
    }
    if (invalidate)
      for (const [id, view] of this.#views) {
        if (view.workspace === workspace) this.#views.delete(id);
      }
    return { ...changes, events };
  }
}
