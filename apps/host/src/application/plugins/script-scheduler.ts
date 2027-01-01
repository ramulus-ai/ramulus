import type { PluginRun } from "@ramulus/core";
import { reject } from "./context.ts";

type Instance = {
  owner: string;
  viewer?: { id: string };
  preview: boolean;
  run: Pick<PluginRun, "workspaceId" | "installationId" | "generation" | "mode">;
};
type Waiting = { key: string; start: () => void };

/** One Host owns one scheduler. No action or run identifier in the key:
 * all entry points to the same private state share one execution slot. */
export class ScriptScheduler {
  readonly #active = new Set<string>();
  readonly #waiting = new Set<Waiting>();

  async acquire({ owner, viewer, preview, run }: Instance, signal: AbortSignal) {
    signal.throwIfAborted();
    const key = JSON.stringify([
      viewer?.id ?? owner,
      run.workspaceId,
      run.installationId,
      run.generation,
      preview,
      run.mode,
    ]);
    if (this.#active.size >= 4 || this.#active.has(key)) {
      if (this.#waiting.size >= 16) reject("quota_exceeded");
      await new Promise<void>((resolve, fail) => {
        const entry = {
          key,
          start: () => {
            signal.removeEventListener("abort", cancel);
            this.#active.add(key);
            resolve();
          },
        };
        const cancel = () => {
          this.#waiting.delete(entry);
          fail(signal.reason);
        };
        signal.addEventListener("abort", cancel, { once: true });
        this.#waiting.add(entry);
      });
    } else this.#active.add(key);
    // Cancellation stops the child. Only its owner can release the slot,
    // after the child has settled and any state transaction has finished.
    return () => {
      this.#active.delete(key);
      for (const entry of this.#waiting) {
        if (this.#active.has(entry.key)) continue;
        this.#waiting.delete(entry);
        entry.start();
        break;
      }
    };
  }

  async run<T>(instance: Instance, signal: AbortSignal, operation: () => Promise<T>) {
    const release = await this.acquire(instance, signal);
    try {
      signal.throwIfAborted();
      return await operation();
    } finally {
      release();
    }
  }
}
