// Dedicated high-frequency draft persistence (300ms debounced localStorage) + IndexedDB DraftBlobStore
// so typing never triggers synchronous full-UiState serialization, and pending image/file attachments survive reload.
import { AgentAuthOverride, type AttachmentRef, type ContextCarryPreset, type Mention } from "@ramulus/core";
import { BUCKET_ROOT, changeDraftLayout, draftBucketWrites, isBucketKey, readDraftBuckets } from "./draft-buckets.ts";
import { saveSharedDraft } from "./draft-handoff.ts";

export type DraftMaterial =
  | {
      id: string;
      kind: "image";
      name: string;
      mime: string;
      size: number;
      width?: number | null;
      height?: number | null;
      sha256?: string | null;
      lqip?: string | null;
      localUrl: string;
      blobKey?: string;
      status: "uploading" | "ready" | "error";
      error?: string;
      ref?: AttachmentRef;
      refWorkspaceId?: string;
    }
  | {
      id: string;
      kind: "file";
      name: string;
      mime: string;
      size: number;
      blobKey?: string;
      status: "uploading" | "ready" | "error";
      error?: string;
      ref?: AttachmentRef;
      refWorkspaceId?: string;
    }
  | {
      id: string;
      kind: "snippet";
      name: string;
      content: string;
      sourcePath?: string;
      /** Originating workspace id (preserves exact jump target across worktrees and hostFs). */
      sourceWorkspaceId?: string;
      /** Sibling worktree branch label when the snippet originated from another worktree. */
      sourceBranch?: string | null;
      /** Logical sub-location label when not line-indexed (e.g. JSONPath, PDF page, Diff hunk). */
      locationLabel?: string;
      /** When true, only the path + location reference is emitted into the prompt (no inline code block). */
      referenceOnly?: boolean;
      lineStart?: number;
      lineEnd?: number;
      lineCount: number;
      collapsiblePaste?: boolean;
      pasteMode?: "text" | "code";
      lang?: string | null;
      /** Optional user review annotation attached to this excerpt or quote. */
      note?: string;
      /** Originating surface when quoted from a conversation, history preview, or companion stream. */
      sourceKind?: "file" | "conversation" | "history" | "companion";
      sourceAgentId?: string;
      sourceAgentTitle?: string;
      sourceTurnId?: string;
      sourceTurnIndex?: number;
      sourceRole?: "user" | "assistant" | "companion";
      sourceMessageId?: string;
    }
  | {
      id: string;
      kind: "capture";
      name: string;
      error?: string;
      url?: string;
      selector?: string;
      note?: string;
      localUrl?: string;
      ref?: AttachmentRef;
      refWorkspaceId?: string;
    }
  | {
      id: string;
      kind: "context_bundle";
      sourceAgentId: string;
      sourceTitle: string;
      upToTurnId?: string | null;
      upToTurnIndex: number;
      turnCount: number;
      preset: ContextCarryPreset;
      estimatedTokens: number;
      truncated?: boolean;
      markdown: string;
    };

// ── Debounced Draft Text Persistence ──

// A single immutable composer edit can tell the desktop subscriber whether
// the set of protected targets changed. Markers never retain drafts. Bulk
// restores, transfer and other writers default to rechecking the full summary.
const draftMembership = new WeakMap<Record<string, string>, object>();

// Two immutable maps sharing this marker can only differ at its target.
// A change of target starts a new run, never a chain retaining old maps.
const draftEdits = new WeakMap<Record<string, string>, { target: string }>();

// Target IDs are data. A missing entry must not resolve to an inherited
// object member when another part of that target has no stored value.
function draftEntry<T>(map: Record<string, T>, target: string): T | undefined {
  return Object.hasOwn(map, target) ? map[target] : undefined;
}

export function editDraft(drafts: Record<string, string>, target: string, text: string) {
  const before = draftEntry(drafts, target);
  if (before === text) return drafts;
  const next = { ...drafts, [target]: text };
  let edit = draftEdits.get(drafts);
  if (edit?.target !== target) {
    edit = { target };
    draftEdits.set(drafts, edit);
  }
  draftEdits.set(next, edit);
  if (Boolean(before) === Boolean(text)) {
    const membership = draftMembership.get(drafts) ?? {};
    draftMembership.set(drafts, membership);
    draftMembership.set(next, membership);
  }
  return next;
}

export function sameDraftTargets(before: Record<string, string>, after: Record<string, string>) {
  if (before === after) return true;
  const membership = draftMembership.get(before);
  return membership !== undefined && membership === draftMembership.get(after);
}

function draftsStorageKey(baseKey: string): string {
  return `${baseKey}.drafts`;
}

function draftTokensStorageKey(baseKey: string): string {
  return `${baseKey}.draftTokens`;
}

export function materialsStorageKey(baseKey: string): string {
  return `${baseKey}.materials`;
}

function newDraftStashStorageKey(baseKey: string): string {
  return `${baseKey}.newDraftStash`;
}

export interface DraftAccountState {
  accountChoice?: { executor: string; hostKey: string; scope: string; target: AgentAuthOverride } | null;
  reviewedDefault?: string | null;
}

export function readDraftAccount(row: DraftAccountState): DraftAccountState {
  const choice = row.accountChoice;
  if (choice == null) {
    if (row.reviewedDefault == null) return {};
    return { reviewedDefault: typeof row.reviewedDefault === "string" ? row.reviewedDefault : "unverified" };
  }
  const target = AgentAuthOverride.safeParse(choice.target);
  if (!target.success || typeof choice.executor !== "string" || typeof choice.hostKey !== "string") {
    return { reviewedDefault: "unverified" };
  }
  return {
    accountChoice: {
      executor: choice.executor,
      hostKey: choice.hostKey,
      scope: typeof choice.scope === "string" ? choice.scope : "",
      target: target.data,
    },
  };
}

export interface StashedNewDraft extends DraftAccountState {
  text: string;
  materials: DraftMaterial[];
  suite?: string | null;
  profile?: string | null;
  /** True when stashed by closing the sole tab in a workspace (restore only on request from the Add menu). */
  requirePrompt?: boolean;
  savedAt: number;
}

const MAX_STASHED_NEW_DRAFTS = 60;

function sanitizeMaterialList(v: unknown): DraftMaterial[] {
  if (!Array.isArray(v) || v.length === 0) return [];
  const cleaned: DraftMaterial[] = [];
  for (const item of v) {
    if (!item || typeof item !== "object") continue;
    const m = item as DraftMaterial;
    if (m.kind === "image") {
      cleaned.push({
        ...m,
        localUrl: m.lqip ?? "",
        status: m.status === "uploading" ? "error" : m.status,
        ...(m.status === "uploading" ? { error: "Interrupted" } : {}),
      });
    } else if (m.kind === "file") {
      cleaned.push({
        ...m,
        status: m.status === "uploading" ? "error" : m.status,
        ...(m.status === "uploading" ? { error: "Interrupted" } : {}),
      });
    } else if (m.kind === "snippet" || m.kind === "capture" || m.kind === "context_bundle") {
      cleaned.push(m);
    }
  }
  return cleaned;
}

export function revokeDraftMaterialUrls(materials: readonly DraftMaterial[] | undefined | null): void {
  if (!materials || materials.length === 0) return;
  if (typeof URL === "undefined" || typeof URL.revokeObjectURL !== "function") return;
  for (const m of materials) {
    if ((m.kind === "image" || m.kind === "capture") && m.localUrl?.startsWith("blob:")) {
      try {
        URL.revokeObjectURL(m.localUrl);
      } catch {
        /* ignore */
      }
    }
  }
}

function compactMaterialsForStorage(list: readonly DraftMaterial[]): DraftMaterial[] {
  return list.map((m) => {
    if (m.kind === "image") {
      // Strip ephemeral blob: URLs; blobs live in IndexedDB DraftBlobStore.
      return { ...m, localUrl: "" };
    }
    if (m.kind === "capture" && m.localUrl && m.localUrl.length > 8192) {
      return { ...m, localUrl: "" };
    }
    return m;
  });
}

function safeLocalStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

export function loadPersistedMaterials(baseKey: string | null): Record<string, DraftMaterial[]> {
  const storage = safeLocalStorage();
  if (!baseKey || !storage) return {};
  try {
    const raw = storage.getItem(materialsStorageKey(baseKey));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, DraftMaterial[]> = Object.create(null);
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const cleaned = sanitizeMaterialList(v);
      if (cleaned.length > 0) out[k] = cleaned;
    }
    return { ...out };
  } catch {
    return {};
  }
}

// Composer choices and pending sends live in the window envelope, but
// belong to the same target as the dedicated text, mentions and materials.
const windowParts = ["comp", "submissions"] as const;
type DraftWindow = Record<(typeof windowParts)[number], Record<string, object>>;

function windowRows(state: Partial<DraftWindow> | null): DraftWindow {
  return {
    comp: Object.assign(Object.create(null), state?.comp),
    submissions: Object.assign(Object.create(null), state?.submissions),
  };
}

function sameRow(a: unknown, b: unknown) {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

function putRow(map: Record<string, object>, target: string, row: object | undefined) {
  if (row === undefined) delete map[target];
  else map[target] = row;
}

interface DraftSnapshot extends DraftWindow {
  drafts: Record<string, string>;
  draftTokens: Record<string, Mention[]>;
  draftMaterials: Record<string, DraftMaterial[]>;
}

function storedLists<T>(raw: string | null): Record<string, T[]> {
  const parsed: unknown = raw ? JSON.parse(raw) : {};
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Invalid draft metadata");
  return Object.assign(Object.create(null), parsed);
}

function sameTokens(a: Mention[] | undefined, b: Mention[] | undefined) {
  if (a === b) return true;
  if (!a?.length || !b?.length) return !a?.length && !b?.length;
  return (
    a.length === b.length &&
    a.every((token, index) => {
      const other = b[index];
      return (
        other &&
        token.kind === other.kind &&
        token.ref === other.ref &&
        token.label === other.label &&
        (token.invokeText || "") === (other.invokeText || "") &&
        token.gitStatus === other.gitStatus
      );
    })
  );
}

function sameMaterials(a: DraftMaterial[] | undefined, b: DraftMaterial[] | undefined) {
  if (a === b) return true;
  if (!a?.length || !b?.length) return !a?.length && !b?.length;
  // Hydration replaces transient URLs and marks interrupted uploads as failed.
  // Compare the recoverable data so a reload doesn't invent a peer edit.
  return (
    a.length === b.length &&
    JSON.stringify(compactMaterialsForStorage(sanitizeMaterialList(a))) ===
      JSON.stringify(compactMaterialsForStorage(sanitizeMaterialList(b)))
  );
}

function sameMetadata(a: DraftSnapshot, b: DraftSnapshot, target: string) {
  return (
    windowParts.every(
      (part) => a[part] === b[part] || sameRow(draftEntry(a[part], target), draftEntry(b[part], target)),
    ) &&
    (a.draftTokens === b.draftTokens ||
      sameTokens(draftEntry(a.draftTokens, target), draftEntry(b.draftTokens, target))) &&
    (a.draftMaterials === b.draftMaterials ||
      sameMaterials(draftEntry(a.draftMaterials, target), draftEntry(b.draftMaterials, target)))
  );
}

function sameTarget(a: DraftSnapshot, b: DraftSnapshot, target: string) {
  return (draftEntry(a.drafts, target) || "") === (draftEntry(b.drafts, target) || "") && sameMetadata(a, b, target);
}

function copyTarget(to: DraftSnapshot, from: DraftSnapshot, target: string) {
  for (const part of windowParts) putRow(to[part], target, draftEntry(from[part], target));
  const text = draftEntry(from.drafts, target);
  const tokens = draftEntry(from.draftTokens, target);
  const materials = draftEntry(from.draftMaterials, target);
  if (text) to.drafts[target] = text;
  else delete to.drafts[target];
  if (tokens?.length) to.draftTokens[target] = tokens;
  else delete to.draftTokens[target];
  if (materials?.length) to.draftMaterials[target] = materials;
  else delete to.draftMaterials[target];
}

function serializeDraftMap(map: object) {
  return Object.keys(map).length ? JSON.stringify(map) : null;
}

// Keep one verified encoding and at most one offset into it. Only index
// maps we encoded ourselves (flat, unique string keys). The total retained
// storage strings are bounded in UTF-16 code units per active writer.
const MIN_REUSABLE_DRAFT_CHARS = 64 * 1024;
const MAX_REUSABLE_DRAFT_CHARS = 4 * 1024 * 1024;
type DraftTextSpan = { target: string; start: number; end: number };
type DraftBuffer = {
  raw: string;
  span?: DraftTextSpan;
  metadata?: { target: string; tokens: string | null; materials: string | null };
};

function verifiedTextSpan({ raw, span }: DraftBuffer, target: string, text: string | undefined) {
  if (!text || text.length > raw.length / 2) return;
  if (span?.target === target) return span;
  // JSON.stringify emitted a flat map of unique strings. A literal opening
  // quote after a comma can't occur inside a string, where it must be escaped.
  const key = `${JSON.stringify(target)}:`;
  const position = raw.startsWith(key, 1) ? 0 : raw.indexOf(`,${key}`);
  if (position < 0) return;
  const start = position + 1 + key.length;
  const value = JSON.stringify(text);
  if (!raw.startsWith(value, start)) return;
  return { target, start, end: start + value.length };
}

function writeDraftMap(storage: Storage, key: string, value: string | null) {
  if (value === null) storage.removeItem(key);
  else storage.setItem(key, value);
}

interface DraftWrite {
  key: string;
  before: string | null;
  after: string | null;
}

function undoRows(
  original: Record<string, unknown>,
  written: Record<string, unknown>,
  latest: Record<string, unknown>,
) {
  let changed = false;
  for (const target of new Set([...Object.keys(original), ...Object.keys(written)])) {
    const row = draftEntry(written, target);
    if (sameRow(row, draftEntry(original, target)) || !sameRow(row, latest[target])) continue;
    if (Object.hasOwn(original, target)) latest[target] = original[target];
    else delete latest[target];
    changed = true;
  }
  return changed;
}

function undoDraftWrite(storage: Storage, { key, before, after }: DraftWrite, windowKey = false) {
  const current = storage.getItem(key);
  if (current === before) return;
  if (current === after) {
    writeDraftMap(storage, key, before);
    return;
  }
  if (!current) return;
  // Another window can merge an unrelated target between our synchronous
  // writes. Undo just our changed entries, preserving that window's edits.
  if (windowKey) {
    const original = windowRows(parseWindow(before).state);
    const written = windowRows(parseWindow(after).state);
    const { state, envelope } = parseWindow(current);
    if (!state) return;
    const latest = windowRows(state);
    let changed = false;
    for (const part of windowParts) {
      if (undoRows(original[part], written[part], latest[part])) changed = true;
    }
    if (changed && storage.getItem(key) === current) {
      Object.assign(state, latest);
      storage.setItem(key, JSON.stringify(envelope));
    }
    return;
  }
  const original = JSON.parse(before ?? "{}") as Record<string, unknown>;
  const written = JSON.parse(after ?? "{}") as Record<string, unknown>;
  const latest: Record<string, unknown> = Object.assign(Object.create(null), JSON.parse(current));
  if (undoRows(original, written, latest) && storage.getItem(key) === current)
    writeDraftMap(storage, key, serializeDraftMap(latest));
}

function draftValues(value: unknown): Record<string, string> {
  const drafts: Record<string, string> = Object.create(null);
  if (value && typeof value === "object" && !Array.isArray(value)) {
    for (const [key, text] of Object.entries(value)) {
      if (typeof text === "string" && text) drafts[key] = text;
    }
  }
  return drafts;
}

function parseWindow(raw: string | null) {
  const envelope = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
  const state = envelope?.state && typeof envelope.state === "object" ? envelope.state : envelope;
  if (state !== null && (typeof state !== "object" || Array.isArray(state))) throw new Error("Invalid draft window");
  return { raw, envelope, state: state as (Record<string, unknown> & Partial<DraftWindow>) | null };
}

export function loadPersistedDrafts(baseKey: string | null, includeLegacy = false): Record<string, string> {
  const storage = safeLocalStorage();
  if (!baseKey || !storage) return {};
  try {
    const state = includeLegacy ? parseWindow(storage.getItem(baseKey)).state : null;
    const raw = storage.getItem(draftsStorageKey(baseKey));
    return {
      ...draftValues(state && "drafts" in state ? state.drafts : null),
      ...(raw === BUCKET_ROOT
        ? readDraftBuckets(storage, draftsStorageKey(baseKey)).drafts
        : draftValues(raw && JSON.parse(raw))),
    };
  } catch {
    return {};
  }
}

export type DraftSaveStatus = "unconfirmed" | "conflict" | "saved";

export class DebouncedDraftWriter {
  private readonly baseKey: string;
  private hasLegacyDrafts: boolean;
  private readonly delayMs: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private latest: DraftSnapshot | null = null;
  private generation = 0;
  private verifiedWrites = 0;
  // Only target IDs, bounded by this editor's unresolved changes. Once a
  // peer wins, returning to the original value (including absence) is not
  // permission for an old pending edit to overwrite it on the next flush.
  private readonly conflicts = new Set<string>();
  // This tab's last acknowledged view. Never adopt other tabs' edits as local
  // changes on a later flush of the still-open editor.
  private baseline: DraftSnapshot;
  // Hydration fills composer defaults and resets transient sending flags.
  // Compare the stored rows with their original wire form, never a peer's
  // rows merged while saving an unrelated target.
  private readonly savedWindow: DraftWindow | undefined;
  private lastText: DraftBuffer | undefined;
  private layoutAttempted = false;
  private saveStatus: DraftSaveStatus = "saved";
  private readonly observers = new Set<(status: DraftSaveStatus) => void>();
  private retrying = false;

  constructor(
    baseKey: string,
    delayMs = 300,
    hasLegacyDrafts = false,
    initial?: Record<string, string>,
    metadata?: Pick<DraftSnapshot, "draftTokens" | "draftMaterials"> & Partial<DraftWindow>,
    persisted?: Partial<DraftWindow>,
  ) {
    this.baseKey = baseKey;
    this.delayMs = delayMs;
    this.hasLegacyDrafts = hasLegacyDrafts;
    this.savedWindow = persisted && windowRows(persisted);
    this.baseline = {
      comp: metadata?.comp ?? {},
      submissions: metadata?.submissions ?? {},
      drafts: initial ?? loadPersistedDrafts(baseKey, hasLegacyDrafts),
      draftTokens: metadata?.draftTokens ?? loadPersistedDraftTokens(baseKey),
      draftMaterials: metadata?.draftMaterials ?? loadPersistedMaterials(baseKey),
    };
  }

  observeSave = (listener: (status: DraftSaveStatus) => void) => {
    this.observers.add(listener);
    if (this.saveStatus !== "saved") listener(this.saveStatus);
    return () => {
      this.observers.delete(listener);
    };
  };

  private reportSave(confirmed: boolean) {
    const next = confirmed ? "saved" : this.conflicts.size ? "conflict" : "unconfirmed";
    if (this.saveStatus === next && !this.retrying) return;
    this.retrying = false;
    this.saveStatus = next;
    for (const listener of this.observers) listener(next);
  }

  retrySave(): void {
    if (!this.latest || this.saveStatus !== "unconfirmed") return;
    this.retrying = true;
    const { drafts, draftTokens, draftMaterials } = this.latest;
    // Retry the latest edit through normal cross-window coordination.
    this.schedule(drafts, draftTokens, draftMaterials, this.latest);
  }

  schedule(
    drafts = this.baseline.drafts,
    draftTokens = this.baseline.draftTokens,
    draftMaterials = this.baseline.draftMaterials,
    { comp, submissions }: DraftWindow = this.baseline,
  ): void {
    this.latest = { drafts, draftTokens, draftMaterials, comp, submissions };
    const generation = ++this.generation;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      const changed = this.pendingChanges();
      if (!changed) return;
      // Serialize routine writes across same-origin tabs. Explicit flushes
      // (pagehide and window transfer) must still be synchronous.
      const key = draftsStorageKey(this.baseKey);
      const save = (coordinated = false) => {
        if (generation !== this.generation) return false;
        ++this.generation;
        const before = this.verifiedWrites;
        const confirmed = this.flushChanges(changed);
        const layout = import.meta.env?.DEV && import.meta.env.VITE_RAMULUS_DRAFT_LAYOUT;
        if (coordinated && confirmed && !this.layoutAttempted && (layout === "buckets" || layout === "single")) {
          const storage = safeLocalStorage();
          if (storage) {
            try {
              this.layoutAttempted = true;
              if (changeDraftLayout(storage, key, layout)) {
                this.releaseTextBuffer();
                return true;
              }
            } catch {
              // Storage pressure can prevent staging a second copy. The
              // confirmed edit still needs its normal cross-window receipt.
            }
          }
        }
        return this.verifiedWrites !== before;
      };
      try {
        const locks = globalThis.navigator?.locks;
        if (locks)
          void locks
            .request(key, async () => {
              if (generation !== this.generation) return;
              await saveSharedDraft(safeLocalStorage(), `${key}.handoff`, save);
              if (generation === this.generation && this.latest) this.reportSave(false);
            })
            .catch(() => save());
        else save();
      } catch {
        save();
      }
    }, this.delayMs);
  }

  releaseTextBuffer(): void {
    this.lastText = undefined;
  }

  observeStorageChange(event: StorageEvent): void {
    if (!this.latest && !this.lastText) return;
    const key = draftsStorageKey(this.baseKey);
    const metadata =
      event.key === draftTokensStorageKey(this.baseKey) || event.key === materialsStorageKey(this.baseKey);
    if (event.key === null || event.key === key || metadata) this.releaseTextBuffer();
    if (!this.latest || event.key === null) return;
    if (this.savedWindow && event.key === this.baseKey) {
      this.observeDraftChange(event.oldValue, event.newValue, "window");
      return;
    }
    if (isBucketKey(key, event.key)) {
      try {
        if (safeLocalStorage()?.getItem(key) === BUCKET_ROOT)
          this.observeDraftChange(event.oldValue, event.newValue, "bucket");
      } catch {
        // A disabled storage area keeps the current edit pending at flush.
      }
      return;
    }
    if (event.key === key && (event.oldValue === BUCKET_ROOT || event.newValue === BUCKET_ROOT)) return;
    if (event.key === key || metadata) this.observeDraftChange(event.oldValue, event.newValue);
  }

  private observeDraftChange(oldValue: string | null, newValue: string | null, kind?: "bucket" | "window"): void {
    if (!this.latest) return;
    // A peer can create and clear a draft entirely between two debounced
    // reads. Remember the collision without importing its text into this tab.
    try {
      if (kind === "window") {
        const previous = windowRows(parseWindow(oldValue).state);
        const next = windowRows(parseWindow(newValue).state);
        for (const target of this.changedTargets(this.latest)) {
          if (windowParts.some((part) => !sameRow(previous[part][target], next[part][target])))
            this.conflicts.add(target);
        }
        return;
      }
      const previous = oldValue ? (JSON.parse(oldValue) as Record<string, unknown>) : null;
      const next = newValue ? (JSON.parse(newValue) as Record<string, unknown>) : null;
      for (const target of this.changedTargets(this.latest)) {
        const oldEntry = previous && draftEntry(previous, target);
        const newEntry = next && draftEntry(next, target);
        // Staged copies may arrive after the layout marker. An unchanged
        // copy of the local baseline is not a competing edit.
        if (kind === "bucket" && oldValue === null && newEntry === draftEntry(this.baseline.drafts, target)) continue;
        if (JSON.stringify(oldEntry ?? undefined) !== JSON.stringify(newEntry ?? undefined)) this.conflicts.add(target);
      }
    } catch {
      // The synchronous flush will independently validate the stored record.
    }
  }

  flush(): boolean {
    // A queued lock may still be granted after a failed synchronous flush
    // or disposal. Only an explicit retry or a new edit may write again.
    ++this.generation;
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const changed = this.pendingChanges();
    return changed ? this.flushChanges(changed) : !this.latest;
  }

  private pendingChanges(): string[] | undefined {
    if (!this.latest) return;
    let changed: string[];
    try {
      changed = this.changedTargets(this.latest);
    } catch {
      this.reportSave(false);
      return;
    }
    if (this.hasLegacyDrafts || changed.length) return changed;
    // A complete undo needs no lock, handoff database or storage access.
    // In particular a delayed peer marker cannot turn it into a failed save.
    this.baseline = this.latest;
    this.conflicts.clear();
    this.latest = null;
    this.reportSave(true);
  }

  private flushChanges(changed: string[]): boolean {
    if (!this.latest) return true;
    const storage = safeLocalStorage();
    let confirmed = false;
    try {
      if (storage) confirmed = this.persist(storage, this.latest, changed, true);
    } catch {
      // Keep the editor snapshot available for a coordinated retry.
    }
    this.reportSave(confirmed);
    return confirmed;
  }

  private changedTargets(next: DraftSnapshot) {
    // Missing keys are pending deletions, just like explicitly empty values.
    const targets = new Set<string>();
    for (const part of ["drafts", "draftTokens", "draftMaterials", ...windowParts] as const) {
      const before = this.baseline[part];
      const after = next[part];
      if (after === before) continue;
      if (part === "drafts") {
        const edit = draftEdits.get(next.drafts);
        if (edit && edit === draftEdits.get(this.baseline.drafts)) {
          targets.add(edit.target);
          continue;
        }
      }
      // Bulk replacements have no edit marker. Only collect candidates that
      // need a value comparison, including keys removed from the new map.
      for (const key of Object.keys(before)) if (!Object.hasOwn(after, key)) targets.add(key);
      for (const key of Object.keys(after)) {
        if (!Object.hasOwn(before, key) || before[key] !== after[key]) targets.add(key);
      }
    }
    return [...targets].filter((target) => !sameTarget(this.baseline, next, target));
  }

  private persist(storage: Storage, toWrite: DraftSnapshot, changed: string[], retry: boolean): boolean {
    const key = draftsStorageKey(this.baseKey);
    const windowRecord = this.hasLegacyDrafts || this.savedWindow ? parseWindow(storage.getItem(this.baseKey)) : null;
    const legacy = this.hasLegacyDrafts ? windowRecord : null;
    const state = legacy?.state;
    const embedded = state && "drafts" in state ? draftValues(state.drafts) : null;
    const single = !legacy && changed.length === 1 ? changed[0] : undefined;
    const nextText = single && draftEntry(toWrite.drafts, single);
    // A verified map can include peer edits this editor never displayed.
    // When switching targets, first match the exact encoded baseline value.
    // The preflight below still checks every complete storage record.
    const buffer = this.lastText;
    this.lastText = undefined;
    const span =
      retry && buffer && single && nextText
        ? verifiedTextSpan(buffer, single, draftEntry(this.baseline.drafts, single))
        : undefined;
    const raw = span && buffer ? buffer.raw : storage.getItem(key);
    const partition = raw === BUCKET_ROOT ? readDraftBuckets(storage, key, embedded ? undefined : changed) : null;
    const dedicated = span
      ? { [span.target]: draftEntry(this.baseline.drafts, span.target) ?? "" }
      : (partition?.drafts ?? draftValues(raw && JSON.parse(raw)));
    const tokensKey = draftTokensStorageKey(this.baseKey);
    const materialsKey = materialsStorageKey(this.baseKey);
    // Only this target's metadata was acknowledged. A text-only edit can
    // compare its verified records directly, without reparsing all snippets.
    const metadata =
      span &&
      buffer?.metadata &&
      buffer.metadata.target === span.target &&
      toWrite.draftTokens === this.baseline.draftTokens &&
      toWrite.draftMaterials === this.baseline.draftMaterials
        ? buffer.metadata
        : undefined;
    const rawTokens = metadata ? metadata.tokens : storage.getItem(tokensKey);
    const rawMaterials = metadata ? metadata.materials : storage.getItem(materialsKey);
    const stored = this.savedWindow ? { ...this.baseline, ...this.savedWindow } : this.baseline;
    const merged: DraftSnapshot = {
      ...windowRows(this.savedWindow ? (windowRecord?.state ?? null) : null),
      drafts: embedded ? Object.assign(draftValues(null), embedded, dedicated) : dedicated,
      draftTokens: metadata ? this.baseline.draftTokens : storedLists<Mention>(rawTokens),
      draftMaterials: metadata ? this.baseline.draftMaterials : storedLists<DraftMaterial>(rawMaterials),
    };

    // Only acknowledge entire targets. A newer attachment also protects its
    // associated text and mentions from a stale tab, even on a text-only edit.
    let accepted: DraftSnapshot | undefined;
    let deferredDeletion = false;
    let textChanged = Boolean(embedded);
    let windowChanged = false;
    let tokensChanged = false;
    let materialsChanged = false;
    for (const target of changed) {
      if (sameTarget(merged, toWrite, target)) continue;
      const conflict = this.conflicts.has(target) || !sameTarget(merged, stored, target);
      if (conflict || (!draftEntry(toWrite.drafts, target) && embedded?.[target])) {
        if (conflict) this.conflicts.add(target);
        else {
          // Preserve the old target until retirement, without duplicating
          // text that only exists in the embedded draft and is being cleared.
          deferredDeletion = true;
          if (!dedicated[target] && sameMetadata(this.baseline, toWrite, target)) delete merged.drafts[target];
        }
        accepted ??= {
          ...windowRows(toWrite),
          drafts: Object.assign(Object.create(null), toWrite.drafts),
          draftTokens: Object.assign(Object.create(null), toWrite.draftTokens),
          draftMaterials: Object.assign(Object.create(null), toWrite.draftMaterials),
        };
        copyTarget(accepted, this.baseline, target);
        continue;
      }
      for (const part of windowParts) {
        const row = draftEntry(toWrite[part], target);
        if (sameRow(draftEntry(this.baseline[part], target), row)) continue;
        putRow(merged[part], target, row);
        windowChanged = true;
      }
      const text = draftEntry(toWrite.drafts, target);
      if ((merged.drafts[target] || "") !== (text || "")) textChanged = true;
      if (text) merged.drafts[target] = text;
      else delete merged.drafts[target];
      const tokens = draftEntry(toWrite.draftTokens, target);
      if (!sameTokens(draftEntry(this.baseline.draftTokens, target), tokens)) {
        tokensChanged = true;
        if (tokens?.length) merged.draftTokens[target] = tokens;
        else delete merged.draftTokens[target];
      }
      const materials = draftEntry(toWrite.draftMaterials, target);
      if (!sameMaterials(draftEntry(this.baseline.draftMaterials, target), materials)) {
        materialsChanged = true;
        if (materials?.length) merged.draftMaterials[target] = compactMaterialsForStorage(materials);
        else delete merged.draftMaterials[target];
      }
    }

    // Keep the window format and only encode it for changed rows.
    // A pending send must be readable before clearing its source draft.
    let afterWindow = windowRecord?.raw ?? null;
    if (windowChanged && windowRecord) {
      const rows = { comp: merged.comp, submissions: merged.submissions };
      if (windowRecord.state) Object.assign(windowRecord.state, rows);
      afterWindow = JSON.stringify(windowRecord.envelope ?? { state: rows, version: 1 });
    }
    let afterText = raw;
    if (textChanged && !partition) {
      afterText =
        span && raw && nextText
          ? raw.slice(0, span.start) + JSON.stringify(nextText) + raw.slice(span.end)
          : serializeDraftMap(merged.drafts);
    }
    const records: DraftWrite[] = [
      ...(this.savedWindow && windowRecord
        ? [{ key: this.baseKey, before: windowRecord.raw, after: afterWindow }]
        : []),
      { key: tokensKey, before: rawTokens, after: tokensChanged ? serializeDraftMap(merged.draftTokens) : rawTokens },
      {
        key: materialsKey,
        before: rawMaterials,
        after: materialsChanged ? serializeDraftMap(merged.draftMaterials) : rawMaterials,
      },
      ...(partition
        ? draftBucketWrites(
            partition,
            merged.drafts,
            embedded ? [...new Set([...changed, ...Object.keys(embedded)])] : changed,
          )
        : []),
      { key, before: raw, after: afterText },
    ];
    if (
      (legacy && !this.savedWindow && storage.getItem(this.baseKey) !== legacy.raw) ||
      records.some((record) => storage.getItem(record.key) !== record.before)
    ) {
      return retry && this.persist(storage, toWrite, changed, false);
    }
    const written: typeof records = [];
    let verified = false;
    let verifiedText: string | null = null;
    let interference = false;
    try {
      for (const record of records) {
        if (record.before === record.after) continue;
        // The preflight just checked the text key last. Check it again only
        // after writing metadata, which can interleave with a peer flush.
        if ((written.length > 0 || record.key !== key) && storage.getItem(record.key) !== record.before) {
          interference = true;
          break;
        }
        writeDraftMap(storage, record.key, record.after);
        written.push(record);
        if (record.key === this.baseKey) {
          const committed = storage.getItem(record.key);
          if (committed === record.after) continue;
          interference = committed !== record.before;
          if (!interference) return false;
          break;
        }
      }
      if (!interference) {
        let matches = true;
        for (const record of records) {
          const committed = storage.getItem(record.key);
          if (committed === record.after) {
            if (record.key === key) verifiedText = committed;
            continue;
          }
          matches = false;
          // A dropped write can be retried. A peer may have committed and
          // cleared this target while retiring the last embedded draft.
          if (committed !== record.before || (legacy && storage.getItem(this.baseKey) !== afterWindow)) {
            this.observeDraftChange(record.after, committed, record.key === this.baseKey ? "window" : undefined);
            interference = true;
          }
        }
        verified = matches;
      }
    } finally {
      // localStorage has no multi-key transaction. Keep failed edits pending.
      if (!verified) {
        for (const record of written.reverse()) {
          // A peer can finish migration before our readback. Its unedited
          // targets may now exist only in the dedicated record.
          if (record.key === key && embedded && storage.getItem(this.baseKey) !== afterWindow) {
            undoDraftWrite(storage, { ...record, before: serializeDraftMap({ ...embedded, ...dedicated }) });
          } else {
            undoDraftWrite(storage, record, record.key === this.baseKey);
          }
        }
      }
    }
    if (!verified) return interference && retry && this.persist(storage, toWrite, changed, false);
    if (written.length) this.verifiedWrites++;

    // This write is already visible to other windows even when retiring the
    // legacy copy fails. Compare subsequent edits against what we verified.
    if (this.savedWindow) {
      for (const target of changed) {
        if (accepted && !sameTarget(accepted, toWrite, target)) continue;
        for (const part of windowParts) putRow(this.savedWindow[part], target, draftEntry(merged[part], target));
      }
    }
    this.baseline = accepted ?? toWrite;
    for (const target of this.conflicts) {
      if (sameTarget(this.baseline, toWrite, target)) this.conflicts.delete(target);
    }
    if (legacy) {
      if (state && "drafts" in state) {
        delete state.drafts;
        const retired = JSON.stringify(legacy.envelope);
        if (storage.getItem(this.baseKey) !== afterWindow) return false;
        storage.setItem(this.baseKey, retired);
        if (storage.getItem(this.baseKey) !== retired) return false;
      }
      this.hasLegacyDrafts = false;
      // Re-read before removing shadowing values in case a peer edited them.
      if (deferredDeletion && this.latest === toWrite)
        return this.persist(storage, toWrite, this.changedTargets(toWrite), retry);
    }
    if (accepted || this.latest !== toWrite) return false;
    if (
      !legacy &&
      !partition &&
      textChanged &&
      verifiedText &&
      verifiedText.length >= MIN_REUSABLE_DRAFT_CHARS &&
      verifiedText.length <= MAX_REUSABLE_DRAFT_CHARS
    ) {
      this.lastText = { raw: verifiedText };
      if (span && raw) this.lastText.span = { ...span, end: span.end + verifiedText.length - raw.length };
      if (
        single &&
        nextText &&
        !tokensChanged &&
        !materialsChanged &&
        verifiedText.length + (rawTokens?.length ?? 0) + (rawMaterials?.length ?? 0) <= MAX_REUSABLE_DRAFT_CHARS
      ) {
        this.lastText.metadata = { target: single, tokens: rawTokens, materials: rawMaterials };
      }
    }
    this.latest = null;
    return true;
  }
}

export function loadPersistedDraftTokens(baseKey: string | null): Record<string, Mention[]> {
  const storage = safeLocalStorage();
  if (!baseKey || !storage) return {};
  try {
    const raw = storage.getItem(draftTokensStorageKey(baseKey));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, Mention[]> = Object.create(null);
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!Array.isArray(v) || v.length === 0) continue;
      const valid: Mention[] = [];
      for (const item of v) {
        if (!item || typeof item !== "object") continue;
        const m = item as Partial<Mention>;
        if (
          (m.kind === "file" ||
            m.kind === "agent" ||
            m.kind === "worktree" ||
            m.kind === "skill" ||
            m.kind === "terminal" ||
            m.kind === "browser" ||
            m.kind === "computer" ||
            m.kind === "command") &&
          typeof m.ref === "string" &&
          m.ref.length > 0 &&
          typeof m.label === "string"
        ) {
          valid.push({
            kind: m.kind,
            ref: m.ref,
            label: m.label,
            ...(typeof m.invokeText === "string" && m.invokeText ? { invokeText: m.invokeText } : {}),
            ...(m.gitStatus ? { gitStatus: m.gitStatus } : {}),
          });
        }
      }
      if (valid.length > 0) out[k] = valid;
    }
    return { ...out };
  } catch {
    return {};
  }
}

// Standalone callers use the same conflict checks and storage keys as UiStore.
export class DebouncedDraftTokensWriter {
  private readonly writer: DebouncedDraftWriter;

  constructor(baseKey: string, delayMs = 300) {
    this.writer = new DebouncedDraftWriter(baseKey, delayMs);
  }

  schedule(tokens: Record<string, Mention[]>): void {
    this.writer.schedule(undefined, tokens);
  }

  flush(): boolean {
    return this.writer.flush();
  }
}

export class DebouncedMaterialsWriter {
  private readonly writer: DebouncedDraftWriter;

  constructor(baseKey: string, delayMs = 300) {
    this.writer = new DebouncedDraftWriter(baseKey, delayMs);
  }

  schedule(materials: Record<string, DraftMaterial[]>): void {
    this.writer.schedule(undefined, undefined, materials);
  }

  flush(): boolean {
    return this.writer.flush();
  }
}

export function loadPersistedNewDraftStash(baseKey: string | null): Record<string, StashedNewDraft> {
  const storage = safeLocalStorage();
  if (!baseKey || !storage) return {};
  try {
    const raw = storage.getItem(newDraftStashStorageKey(baseKey));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, StashedNewDraft> = {};
    for (const [wsId, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (!wsId || !v || typeof v !== "object" || Array.isArray(v)) continue;
      const rec = v as Record<string, unknown>;
      const text = typeof rec.text === "string" ? rec.text : "";
      const materials = sanitizeMaterialList(rec.materials);
      if (!text.trim() && materials.length === 0) continue;
      out[wsId] = {
        text,
        materials,
        ...readDraftAccount(rec),
        ...(typeof rec.suite === "string" && rec.suite.trim() ? { suite: rec.suite.trim() } : {}),
        ...(typeof rec.profile === "string" && rec.profile.trim() ? { profile: rec.profile.trim() } : {}),
        ...(rec.requirePrompt === true ? { requirePrompt: true } : {}),
        savedAt: typeof rec.savedAt === "number" && Number.isFinite(rec.savedAt) ? rec.savedAt : 0,
      };
    }
    return out;
  } catch {
    return {};
  }
}

export class DebouncedNewDraftStashWriter {
  private readonly baseKey: string;
  private readonly delayMs: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private latest: Record<string, StashedNewDraft> | null = null;

  constructor(baseKey: string, delayMs = 300) {
    this.baseKey = baseKey;
    this.delayMs = delayMs;
  }

  schedule(stash: Record<string, StashedNewDraft>): void {
    this.latest = stash;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush();
    }, this.delayMs);
  }

  flush(): boolean {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const storage = safeLocalStorage();
    if (!this.latest || !storage) return !this.latest;
    const toWrite = this.latest;
    this.latest = null;
    try {
      const entries = Object.entries(toWrite)
        .filter(([, item]) => Boolean(item.text.trim() || item.materials.length > 0))
        .sort((a, b) => b[1].savedAt - a[1].savedAt)
        .slice(0, MAX_STASHED_NEW_DRAFTS);
      if (entries.length === 0) {
        storage.removeItem(newDraftStashStorageKey(this.baseKey));
        return true;
      }
      const compact: Record<string, StashedNewDraft> = {};
      for (const [wsId, item] of entries) {
        compact[wsId] = {
          ...item,
          materials: compactMaterialsForStorage(item.materials),
        };
      }
      storage.setItem(newDraftStashStorageKey(this.baseKey), JSON.stringify(compact));
      return true;
    } catch {
      this.latest = toWrite;
      return false;
    }
  }
}

// ── IndexedDB DraftBlobStore (with bounded in-memory fallback) ──

interface StoredDraftBlob {
  key: string;
  target: string;
  blob: Blob;
  savedAt: number;
}

const DB_NAME = "ramulus-drafts-v1";
const STORE_NAME = "blobs";
const MAX_MEM_BLOBS = 48;
const MAX_MEM_BYTES = 32 * 1024 * 1024;

function normalizeScopePrefix(scopePrefix: string): string {
  return scopePrefix.endsWith(":") ? scopePrefix : `${scopePrefix}:`;
}

/** Qualifies a draft blob key with an optional scope prefix (e.g. `storageKey`). */
function scopedDraftBlobKey(scopePrefix: string | null | undefined, key: string): string {
  if (!scopePrefix) return key;
  const prefix = normalizeScopePrefix(scopePrefix);
  return key.startsWith(prefix) ? key : `${prefix}${key}`;
}

class DraftBlobStoreImpl {
  private mem = new Map<string, StoredDraftBlob>();
  private memBytes = 0;
  private dbPromise: Promise<IDBDatabase | null> | null = null;

  private trimMem() {
    if (this.mem.size <= MAX_MEM_BLOBS && this.memBytes <= MAX_MEM_BYTES) return;
    const sorted = [...this.mem.entries()].sort((a, b) => a[1].savedAt - b[1].savedAt);
    for (const [k, rec] of sorted) {
      if (this.mem.size <= MAX_MEM_BLOBS && this.memBytes <= MAX_MEM_BYTES) break;
      this.mem.delete(k);
      this.memBytes = Math.max(0, this.memBytes - rec.blob.size);
    }
  }

  private openDb(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === "undefined") return Promise.resolve(null);
    if (this.dbPromise) return this.dbPromise;
    let failedSync = false;
    const promise = new Promise<IDBDatabase | null>((resolve) => {
      try {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            const store = db.createObjectStore(STORE_NAME, { keyPath: "key" });
            store.createIndex("by_target", "target", { unique: false });
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => {
            db.close();
            this.dbPromise = null;
          };
          db.onclose = () => {
            this.dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => {
          this.dbPromise = null;
          resolve(null);
        };
        req.onblocked = () => {
          this.dbPromise = null;
          resolve(null);
        };
      } catch {
        failedSync = true;
        resolve(null);
      }
    });
    this.dbPromise = failedSync ? null : promise;
    return promise;
  }

  private static readonly MAX_IDB_BLOBS = 64;
  private static readonly MAX_IDB_BYTES = 32 * 1024 * 1024;
  private static readonly MAX_IDB_AGE_MS = 7 * 24 * 60 * 60_000;
  private static readonly PRUNE_MIN_INTERVAL_MS = 15_000;
  private static readonly PRUNE_EVERY_N_WRITES = 8;
  private writesSincePrune = 0;
  private lastPrunedAt = 0;
  private pruneInFlight: Promise<void> | null = null;
  private pruneTimer: ReturnType<typeof setTimeout> | null = null;

  private schedulePrune(protectedKey: string): void {
    this.writesSincePrune += 1;
    const now = Date.now();
    const due =
      this.writesSincePrune >= DraftBlobStoreImpl.PRUNE_EVERY_N_WRITES ||
      (this.lastPrunedAt > 0 && now - this.lastPrunedAt >= DraftBlobStoreImpl.PRUNE_MIN_INTERVAL_MS) ||
      this.mem.size > DraftBlobStoreImpl.MAX_IDB_BLOBS / 2;
    if (!due || this.pruneInFlight || this.pruneTimer !== null) return;
    this.pruneTimer = setTimeout(() => {
      this.pruneTimer = null;
      this.writesSincePrune = 0;
      this.lastPrunedAt = Date.now();
      const job = this.pruneIdb(protectedKey).finally(() => {
        if (this.pruneInFlight === job) this.pruneInFlight = null;
      });
      this.pruneInFlight = job;
    }, 500);
  }

  private async pruneIdb(protectedKey: string): Promise<void> {
    const db = await this.openDb();
    if (!db) return;
    const now = Date.now();
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        // Bound IndexedDB draft blobs by age (7d), count (64), and total size (32 MiB) off the upload hot path.
        const entries: Array<{ key: string; size: number; savedAt: number }> = [];
        const cutoff = now - DraftBlobStoreImpl.MAX_IDB_AGE_MS;
        const req = store.openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (cursor) {
            const val = cursor.value as StoredDraftBlob | undefined;
            const k = typeof cursor.primaryKey === "string" ? cursor.primaryKey : "";
            const savedAt = typeof val?.savedAt === "number" ? val.savedAt : 0;
            const size = val?.blob?.size ?? 0;
            if (k && k !== protectedKey && savedAt > 0 && savedAt < cutoff) {
              cursor.delete();
            } else if (k) {
              entries.push({ key: k, size, savedAt });
            }
            cursor.continue();
            return;
          }
          let totalBytes = entries.reduce((sum, e) => sum + e.size, 0);
          if (entries.length > DraftBlobStoreImpl.MAX_IDB_BLOBS || totalBytes > DraftBlobStoreImpl.MAX_IDB_BYTES) {
            entries.sort((a, b) => a.savedAt - b.savedAt);
            let remaining = entries.length;
            for (const entry of entries) {
              if (remaining <= DraftBlobStoreImpl.MAX_IDB_BLOBS && totalBytes <= DraftBlobStoreImpl.MAX_IDB_BYTES) {
                break;
              }
              if (entry.key === protectedKey) continue;
              store.delete(entry.key);
              remaining--;
              totalBytes = Math.max(0, totalBytes - entry.size);
            }
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async put(target: string, key: string, blob: Blob, scopePrefix?: string): Promise<void> {
    const fullKey = scopedDraftBlobKey(scopePrefix, key);
    const now = Date.now();
    const rec: StoredDraftBlob = { key: fullKey, target, blob, savedAt: now };
    const prev = this.mem.get(fullKey);
    if (prev) this.memBytes = Math.max(0, this.memBytes - prev.blob.size);
    this.mem.set(fullKey, rec);
    this.memBytes += blob.size;
    this.trimMem();
    const db = await this.openDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).put(rec);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
    this.schedulePrune(fullKey);
  }

  async get(key: string, scopePrefix?: string): Promise<Blob | null> {
    const fullKey = scopedDraftBlobKey(scopePrefix, key);
    const hit = this.mem.get(fullKey);
    if (hit) {
      hit.savedAt = Date.now();
      return hit.blob;
    }
    const db = await this.openDb();
    if (!db) return null;
    return await new Promise<Blob | null>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const req = tx.objectStore(STORE_NAME).get(fullKey);
        req.onsuccess = () => resolve((req.result as StoredDraftBlob | undefined)?.blob ?? null);
        req.onerror = () => resolve(null);
        tx.onabort = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  async remove(key: string, scopePrefix?: string): Promise<void> {
    const fullKey = scopedDraftBlobKey(scopePrefix, key);
    const prev = this.mem.get(fullKey);
    if (prev) {
      this.mem.delete(fullKey);
      this.memBytes = Math.max(0, this.memBytes - prev.blob.size);
    }
    const db = await this.openDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        tx.objectStore(STORE_NAME).delete(fullKey);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  async clearTarget(target: string, scopePrefix?: string): Promise<void> {
    const prefix = scopePrefix ? normalizeScopePrefix(scopePrefix) : null;
    for (const [k, rec] of this.mem) {
      if (rec.target === target && (!prefix || k.startsWith(prefix))) {
        this.mem.delete(k);
        this.memBytes = Math.max(0, this.memBytes - rec.blob.size);
      }
    }
    const db = await this.openDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        const idx = store.index("by_target");
        const req = idx.openCursor(IDBKeyRange.only(target));
        req.onsuccess = () => {
          const cursor = req.result;
          if (cursor) {
            if (!prefix || (typeof cursor.primaryKey === "string" && cursor.primaryKey.startsWith(prefix))) {
              cursor.delete();
            }
            cursor.continue();
          }
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  /**
   * Remove IndexedDB blobs no longer referenced by any persisted draft material.
   * When `scopePrefix` (e.g. `storageKey`) is supplied, only orphans belonging to that scope are deleted.
   */
  async gcOrphans(liveKeys: ReadonlySet<string>, scopePrefix?: string): Promise<void> {
    const prefix = scopePrefix ? normalizeScopePrefix(scopePrefix) : null;
    let effectiveLive: ReadonlySet<string> = liveKeys;
    if (scopePrefix) {
      const expanded = new Set<string>();
      for (const k of liveKeys) {
        expanded.add(k);
        expanded.add(scopedDraftBlobKey(scopePrefix, k));
      }
      effectiveLive = expanded;
    }
    for (const [k, rec] of this.mem) {
      if (prefix && !k.startsWith(prefix)) continue;
      if (!effectiveLive.has(k)) {
        this.mem.delete(k);
        this.memBytes = Math.max(0, this.memBytes - rec.blob.size);
      }
    }
    const db = await this.openDb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, "readwrite");
        const store = tx.objectStore(STORE_NAME);
        const req = store.openKeyCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) return;
          if (
            typeof cursor.primaryKey === "string" &&
            (!prefix || cursor.primaryKey.startsWith(prefix)) &&
            !effectiveLive.has(cursor.primaryKey)
          ) {
            store.delete(cursor.primaryKey);
          }
          cursor.continue();
        };
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
        tx.onabort = () => resolve();
      } catch {
        resolve();
      }
    });
  }
}

export const draftBlobStore = new DraftBlobStoreImpl();
