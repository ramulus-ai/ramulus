import type { PluginTarget } from "./connection.ts";
import { changedFile, type SourceProject } from "./source-project.ts";

// Keep unsaved private edits only in the current authenticated UI session.
// A reopened editor must still obtain the draft from the Host first.
const edits = new WeakMap<AbortSignal, Map<string, SourceProject>>();
export function localEdits(target: PluginTarget) {
  const { editingSession: session } = target;
  let cache = edits.get(session);
  if (!cache) {
    cache = new Map();
    if (!session.aborted) {
      edits.set(session, cache);
      session.addEventListener("abort", () => edits.delete(session), { once: true });
    }
  }
  return cache;
}
export const cacheKey = (target: PluginTarget, id: string) =>
  JSON.stringify([target.sourceHost?.hostId ?? target.id, target.sourceHost?.dataEpoch, id]);
export function hasUnsavedSource(target: PluginTarget, id: string) {
  const edit = edits.get(target.editingSession)?.get(cacheKey(target, id));
  return !!edit?.files.some(changedFile);
}
export function forgetEditor(target: PluginTarget, id: string) {
  edits.get(target.editingSession)?.delete(cacheKey(target, id));
}
