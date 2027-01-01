import type { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";

/** Observe the real children of one fixture, including the time their pipes close.
 * No extra flags, wrappers or changes to the launcher's cancellation semantics. */
export function observePluginChildren(program: string) {
  const children = channel("child_process");
  const closed = new Set<ChildProcess>();
  const spawned: ChildProcess[] = [];
  const observe = (message: unknown) => {
    const { process: child } = message as { process: ChildProcess };
    child.once("spawn", () => {
      if (!child.spawnargs.includes(program)) return;
      spawned.push(child);
      child.once("close", () => closed.add(child));
    });
  };
  children.subscribe(observe);
  return { closed, spawned, stop: () => children.unsubscribe(observe) };
}
