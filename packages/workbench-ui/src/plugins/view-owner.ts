import { useLayoutEffect, useState } from "react";
import { type PluginTarget, sendPlugin } from "./connection.ts";

export type OpenedView = { runId: string; release: () => void };

/** Older Hosts have no release receipt. They still reclaim idle views. */
export function openedView(target: PluginTarget, { runId, viewLease }: Record<string, string>): OpenedView {
  if (!runId) throw new Error("outcome_unknown");
  let released = false;
  return {
    runId,
    release() {
      if (released || !viewLease || target.session.aborted) return;
      released = true;
      void sendPlugin(target, "plugin.view.release", {
        workspaceId: target.workspaceId,
        runId,
        lease: viewLease,
      }).catch(() => {
        // This session is closing. An unreachable Host expires the frame independently.
      });
    },
  };
}

/** One owner per dialog or pinned panel. A late reply may only retire its own
 * frame. A failed refresh leaves the last usable frame in place. */
export class ViewOwner {
  #current: OpenedView | null;
  #revision = 0;
  #attached = false;
  constructor(initial: OpenedView | null) {
    this.#current = initial;
  }
  attach() {
    this.#attached = true;
    return () => {
      this.#attached = false;
      // React can immediately reattach layout effects on the same instance.
      queueMicrotask(() => {
        if (!this.#attached) this.clear();
      });
    };
  }
  clear(alreadyStopped = false) {
    this.#revision++;
    if (!alreadyStopped) this.#current?.release();
    this.#current = null;
  }
  async show(request: Promise<OpenedView>) {
    const revision = ++this.#revision;
    const next = await request;
    if (!this.#attached || revision !== this.#revision) {
      next.release();
      throw Error("stale_frame");
    }
    this.#current?.release();
    this.#current = next;
    return next.runId;
  }
}

export function useViewOwner(initial: OpenedView | null = null) {
  const [owner] = useState(() => new ViewOwner(initial));
  useLayoutEffect(() => owner.attach(), [owner]);
  return owner;
}
