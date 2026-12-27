import { type StudioProject, StudioTimeline } from "@ramulus/core";

// A client instance represents the authenticated Host connection. Nothing
// containing a transcript or media reference is written to shared storage.
export type StudioDraft = { base: StudioTimeline; version: number; present: StudioTimeline };
const cache = new WeakMap<object, Map<string, StudioDraft>>();
function comparable(t: StudioTimeline) {
  const result = StudioTimeline.safeParse(t);
  return JSON.stringify(result.success ? result.data : t);
}
export function recoverDraft(host: object, key: string, p: StudioProject) {
  const saved = cache.get(host)?.get(key);
  if (!saved) return;
  const current = comparable(p.timeline);
  if (current === comparable(saved.present)) return;
  return { ...saved, conflict: saved.version !== p.version && current !== comparable(saved.base) };
}
export function rememberDraft(host: object, key: string, draft?: StudioDraft) {
  const drafts = cache.get(host) ?? new Map<string, StudioDraft>();
  drafts.delete(key);
  if (draft) drafts.set(key, draft);
  cache.set(host, drafts);
}
export function draftDiff(a: StudioTimeline, b: StudioTimeline) {
  const ids = <T extends { id: string }>(left: T[], right: T[]) => {
    const indexed = new Map(left.map((v, i) => [v.id, JSON.stringify([i, v])]));
    const diff = new Set(indexed.keys());
    for (const [i, v] of right.entries()) {
      if (indexed.get(v.id) === JSON.stringify([i, v])) diff.delete(v.id);
      else diff.add(v.id);
    }
    return diff.size;
  };
  const { clips: ac, effects: ae, ...aStyle } = a,
    { clips: bc, effects: be, ...bStyle } = b;
  return {
    clips: ids(ac, bc),
    effects: ids(ae ?? [], be ?? []),
    settings: Object.keys({ ...aStyle, ...bStyle }).filter(
      (k) => JSON.stringify(a[k as keyof StudioTimeline]) !== JSON.stringify(b[k as keyof StudioTimeline]),
    ).length,
  };
}
