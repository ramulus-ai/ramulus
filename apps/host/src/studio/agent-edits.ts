import { isDeepStrictEqual } from "node:util";
import {
  type StudioClip,
  type StudioEditArea,
  type StudioEditChange,
  type StudioEditScope,
  type StudioProject,
  type StudioRequest,
  type StudioResult,
  type StudioTimeline,
  studioDuration,
  studioEffectSpans,
  studioNeedsUpgrade,
  studioTimelineV2,
} from "@ramulus/core";
import type { ComputerActor } from "../computer/coordinator.ts";
import { FileAccessError } from "../workspace/files.ts";
import { studioOperation } from "./edit-policy.ts";
import { issue, type StudioStore } from "./store.ts";

type Edit = NonNullable<StudioResult["edit"]>;
type Operation = NonNullable<Extract<StudioRequest, { action: "get" }>["operation"]>;

// Classify the actual replacement. New fields need an explicit decision before
// an Agent can edit them, even when the rest of the timeline is unchanged.
const projectAreas: Record<Exclude<keyof StudioTimeline, "clips" | "effects">, StudioEditArea> = {
  schemaVersion: "upgrade",
  dismissedZooms: "zoom",
  motion: "zoom",
  subtitles: "captions",
  captionStyle: "captions",
  dismissedTranscript: "captions",
  aspect: "framing",
  fps: "output",
  format: "output",
  output: "output",
  mix: "audio",
  normalize: "audio",
  clickSound: "audio",
  padding: "style",
  radius: "style",
  shadow: "style",
  background: "style",
  wallpaper: "style",
  wallpaperBlur: "style",
  backdrop: "style",
  cursorScale: "style",
  cursorStyle: "style",
  cursorSmooth: "style",
  cursorHideIdle: "style",
  cursorEffects: "style",
  clickEffect: "style",
};
const clipAreas: Record<Exclude<keyof StudioClip, "zoom" | "masks" | "id"> | "order", StudioEditArea | null> = {
  take: "cuts",
  startMs: "cuts",
  endMs: "cuts",
  rate: "cuts",
  order: "cuts",
  reason: "cuts",
  caption: "captions",
  muted: "audio",
  legacyZoomEnd: "zoom",
  crop: "framing",
  camera: "framing",
  cameraCues: "framing",
  cursorHidden: "style",
  cursorRaw: "style",
  showShortcuts: null,
  locked: null,
};

function fields(a: Record<string, unknown> = {}, b: Record<string, unknown> = {}) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((key) => !isDeepStrictEqual(a[key], b[key]));
}

function index(t: StudioTimeline) {
  let endMs = 0;
  const clips = new Map(
    studioTimelineV2(t).clips.map(({ id, ...clip }, order) => {
      const startMs = endMs;
      endMs += (clip.endMs - clip.startMs) / clip.rate;
      return [id, { value: { ...clip, order }, range: { startMs, endMs } }] as const;
    }),
  );
  const effects = new Map(
    studioEffectSpans(t).map(
      ({ effect, startMs, endMs }) => [effect.id, { value: effect, range: { startMs, endMs } }] as const,
    ),
  );
  const { clips: _clips, effects: _effects, ...settings } = t;
  return { clips, effects, settings, range: { startMs: 0, endMs: studioDuration(t) } };
}

// Object IDs, field names and half-open programme times only. Never include
// captions, paths, coordinates or source samples in the change report.
export function studioChanges(before: StudioTimeline, after: StudioTimeline, scope?: StudioEditScope) {
  const a = index(before);
  const b = index(after);
  const changes: StudioEditChange[] = [];
  const allowed = new Set(scope?.areas);
  const clips = scope?.clipIds && new Set(scope.clipIds);
  function requireArea(area: StudioEditArea | null, clipId?: string) {
    if (scope && (!area || !allowed.has(area) || (clips && (!clipId || !clips.has(clipId)))))
      issue("studio_forbidden", 403);
  }
  // Mix and output settings can require a newer reader even when the clip
  // schema stays unchanged. Crossing that boundary needs its own consent.
  if (!studioNeedsUpgrade(before) && studioNeedsUpgrade(after)) requireArea("upgrade");
  const global = fields(a.settings, b.settings);
  for (const key of global) requireArea(projectAreas[key as keyof typeof projectAreas]);
  if (global.length) changes.push({ target: "timeline", fields: global, before: a.range, after: b.range });
  for (const id of new Set([...a.clips.keys(), ...b.clips.keys()])) {
    const old = a.clips.get(id),
      next = b.clips.get(id);
    const changed = fields(old?.value, next?.value);
    if (!changed.length) continue;
    for (const key of changed) requireArea(clipAreas[key as keyof typeof clipAreas], id);
    // A cut may shorten or split authorized material, never restore omitted footage.
    if (
      scope &&
      next &&
      !before.clips.some(
        (c) =>
          (!old || c.id === id) &&
          c.take === next.value.take &&
          c.startMs <= next.value.startMs &&
          c.endMs >= next.value.endMs,
      )
    )
      issue("studio_forbidden", 403);
    changes.push({ target: "clip", id, fields: changed, before: old?.range, after: next?.range });
  }
  // Compare the relative order of surviving effects. Adding a zoom must
  // not count as moving every mask after its insertion point.
  const priorOrder = new Map(
    studioTimelineV2(before)
      .effects.filter((e) => b.effects.has(e.id))
      .map((e, i) => [e.id, i]),
  );
  const nextOrder = new Map(
    studioTimelineV2(after)
      .effects.filter((e) => a.effects.has(e.id))
      .map((e, i) => [e.id, i]),
  );
  for (const id of new Set([...a.effects.keys(), ...b.effects.keys()])) {
    const old = a.effects.get(id),
      next = b.effects.get(id);
    const changed = fields(old?.value, next?.value);
    if (priorOrder.get(id) !== nextOrder.get(id)) changed.push("order");
    if (!changed.length) continue;
    if (scope && (changed.includes("locked") || old?.value.locked)) issue("studio_forbidden", 403);
    for (const item of [old, next]) {
      if (!item) continue;
      for (const part of item.value.parts) requireArea(item.value.kind === "zoom" ? "zoom" : "masks", part.clipId);
    }
    const changedEffect = next ?? old;
    if (!changedEffect) continue;
    changes.push({ target: changedEffect.value.kind, id, fields: changed, before: old?.range, after: next?.range });
  }
  return changes;
}

export function describeStudioEdit(
  p: StudioProject,
  input: Extract<StudioRequest, { action: "save" | "render" }>,
  scope?: StudioEditScope,
): Edit {
  return {
    id: p.id,
    action: input.action,
    operationId: input.operationId,
    baseVersion: p.version,
    version: p.version + 1,
    changes: studioChanges(p.timeline, input.timeline, scope),
  };
}

// Look up the exact committed edit, even after another author has saved.
// The digest is re-derived from the stored timeline and current principal.
export async function originalStudioEdit(
  store: StudioStore,
  current: StudioProject,
  operation: Operation,
  actor: ComputerActor,
) {
  const { id } = current;
  const version = operation.version + 1;
  if (version > current.version) issue("studio_version_conflict");
  // Analysis can clear the receipt in current.json without advancing the
  // revision. A conflicting live receipt must still fail the checks below.
  let saved = current;
  if (current.version !== version || !current.lastOperation) {
    try {
      saved = await store.get(id, version);
    } catch (error) {
      // A current-only legacy project still reports an unmatched operation.
      if (current.version === version && error instanceof FileAccessError && error.code === "studio_not_found")
        issue("studio_version_conflict");
      throw error;
    }
  }
  const input = { ...operation, id, timeline: saved.timeline };
  if (
    saved.lastOperation?.id !== operation.operationId ||
    saved.lastOperation.request !== studioOperation(input, actor)?.request
  )
    issue("studio_version_conflict");
  const prior = await store.get(id, operation.version);
  if (actor.agentPrincipal && [prior, saved].some((p) => p.warnings.includes("studio_marker_private")))
    issue("studio_marker_private", 403);
  const edit = describeStudioEdit(prior, input);
  // A successful render commits the verified file one revision after the
  // edit. Keep the original receipt, but return its delivery when it is
  // still current. Never attach the output of a later, unrelated edit.
  const delivered =
    operation.action === "render" &&
    current.version === version + 1 &&
    current.outputs?.delivery?.version === current.version &&
    current.lastOperation?.id === operation.operationId &&
    current.lastOperation.request === saved.lastOperation.request &&
    isDeepStrictEqual(current.timeline, saved.timeline);
  return { edit, saved: delivered ? current : saved };
}
