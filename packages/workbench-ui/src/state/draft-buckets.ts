// Only a development build on a separate origin may change the layout. Every
// current reader understands both layouts, including after the trial is disabled.
// The root is the commit point. It can never be mistaken for a map of drafts.
export const BUCKET_ROOT = '["ramulus.drafts",1]';
const COUNT = 64;
const ALL = Array.from({ length: COUNT }, (_, index) => index);
const MIN_CHARS = 256 * 1024;

export function draftBucket(target: string) {
  let hash = 0;
  for (let i = 0; i < target.length; i++) hash = (Math.imul(hash, 31) + target.charCodeAt(i)) | 0;
  return (hash ^ (hash >>> 16)) & (COUNT - 1);
}

function partKey(key: string, index: number) {
  return `${key}.v1.${index}`;
}

export function isBucketKey(key: string, candidate: string) {
  if (!candidate.startsWith(`${key}.v1.`)) return false;
  const index = Number(candidate.slice(key.length + 4));
  return Number.isInteger(index) && index >= 0 && index < COUNT && candidate === partKey(key, index);
}

type DraftMap = Record<string, string>;

function parseMap(raw: string): DraftMap {
  const map = JSON.parse(raw);
  if (
    !map ||
    typeof map !== "object" ||
    Array.isArray(map) ||
    Object.values(map).some((v) => typeof v !== "string" || !v)
  )
    throw new Error("Invalid draft text record");
  return map;
}

export function readDraftBuckets(storage: Storage, key: string, targets?: string[]) {
  const drafts: DraftMap = Object.create(null);
  const parts = new Map<number, { key: string; before: string | null; values: DraftMap }>();
  for (const index of targets ? new Set(targets.map(draftBucket)) : ALL) {
    const name = partKey(key, index);
    const before = storage.getItem(name);
    const values: DraftMap = Object.create(null);
    if (before !== null) {
      for (const [target, value] of Object.entries(parseMap(before))) {
        if (draftBucket(target) !== index) throw new Error("Unexpected draft bucket");
        values[target] = value;
        drafts[target] = value;
      }
    }
    parts.set(index, { key: name, before, values });
  }
  return { drafts, parts };
}

export function draftBucketWrites({ parts }: ReturnType<typeof readDraftBuckets>, merged: DraftMap, targets: string[]) {
  for (const target of targets) {
    const part = parts.get(draftBucket(target));
    if (!part) throw new Error("Unloaded draft bucket");
    const value = merged[target];
    if (value && Object.hasOwn(merged, target)) part.values[target] = value;
    else delete part.values[target];
  }
  return Array.from(parts.values(), ({ key, before, values }) => ({
    key,
    before,
    after: Object.keys(values).length ? JSON.stringify(values) : null,
  }));
}

function clearInactiveParts(storage: Storage, key: string) {
  if (storage.getItem(key) === BUCKET_ROOT) return;
  for (const index of ALL) storage.removeItem(partKey(key, index));
}

// Called under the same Web Lock as autosave. Stage and verify each copy
// before switching the single root key. Explicit flushes never start a move.
// A failed migration cannot undo the save that preceded it. A retry reuses
// the same bounded set of names, even after an interrupted session.
export function changeDraftLayout(storage: Storage, key: string, layout: "buckets" | "single"): boolean {
  const before = storage.getItem(key);
  if (layout === "single") {
    if (before !== BUCKET_ROOT) {
      clearInactiveParts(storage, key);
      return false;
    }
    const { drafts, parts } = readDraftBuckets(storage, key);
    const after = JSON.stringify(drafts);
    for (const part of parts.values()) if (storage.getItem(part.key) !== part.before) return false;
    if (storage.getItem(key) !== before) return false;
    storage.setItem(key, after);
    if (storage.getItem(key) !== after) return false;
    clearInactiveParts(storage, key);
    return true;
  }
  if (!before || before.length < MIN_CHARS) return false;
  const source = parseMap(before);
  const grouped: DraftMap[] = ALL.map(() => Object.create(null));
  for (const [target, value] of Object.entries(source)) {
    const bucket = grouped[draftBucket(target)];
    if (!bucket) throw new Error("Unexpected draft bucket");
    bucket[target] = value;
  }
  const staged = grouped.map((values, index) => ({
    key: partKey(key, index),
    value: Object.keys(values).length ? JSON.stringify(values) : null,
  }));
  try {
    for (const part of staged) {
      if (part.value === null) storage.removeItem(part.key);
      else storage.setItem(part.key, part.value);
    }
    if (staged.some((part) => storage.getItem(part.key) !== part.value) || storage.getItem(key) !== before)
      return false;
    storage.setItem(key, BUCKET_ROOT);
    return storage.getItem(key) === BUCKET_ROOT;
  } finally {
    clearInactiveParts(storage, key);
  }
}
