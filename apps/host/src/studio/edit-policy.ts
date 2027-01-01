import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  type StudioProject,
  type StudioRequest,
  type StudioTimeline,
  studioProtectionReduced,
  studioTimelineV2,
} from "@ramulus/core";
import type { ComputerActor } from "../computer/coordinator.ts";
import { issue } from "./store.ts";

type Write = Extract<StudioRequest, { action: "save" | "render" }>;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function studioOperation(input: Write, actor: ComputerActor) {
  if (!input.operationId) return;
  return {
    id: input.operationId,
    request: digest([actor.actorId, input.id, input.action, input.version, input.timeline]),
  };
}

function sameExceptUnlock<T extends { locked?: boolean | undefined }>(
  prior: T,
  current: T | undefined,
  operator: boolean,
) {
  if (!current) return false;
  if (prior.locked && operator && !current.locked)
    return isDeepStrictEqual({ ...prior, locked: false }, { ...current, locked: false });
  return isDeepStrictEqual(prior, current);
}

export function checkStudioLocks(before: StudioTimeline, after: StudioTimeline, operator: boolean) {
  if (!before.clips.some((c) => c.locked) && !before.effects?.some((e) => e.locked)) return;
  const old = studioTimelineV2(before),
    next = studioTimelineV2(after);
  const clips = new Map(next.clips.map((c) => [c.id, c]));
  const effects = new Map(next.effects.map((e) => [e.id, e]));
  for (const c of old.clips) {
    if (!c.locked) continue;
    if (!sameExceptUnlock(c, clips.get(c.id), operator)) issue("studio_locked");
    const children = (t: typeof old) => t.effects.filter((e) => e.parts.some((p) => p.clipId === c.id));
    if (!isDeepStrictEqual(children(old), children(next))) issue("studio_locked");
  }
  for (const e of old.effects) {
    if (!e.locked) continue;
    if (!sameExceptUnlock(e, effects.get(e.id), operator)) issue("studio_locked");
    for (const part of e.parts) {
      const a = old.clips.find((c) => c.id === part.clipId);
      const b = clips.get(part.clipId);
      if (!a || !b || a.take !== b.take || a.startMs !== b.startMs || a.endMs !== b.endMs || a.rate !== b.rate)
        issue("studio_locked");
    }
  }
}

// The operator must explicitly confirm a draft that unlocks then edits
// an item before the next save. Items still locked retain the normal checks.
function afterUnlock(before: StudioTimeline, after: StudioTimeline) {
  const prior = studioTimelineV2(before),
    next = studioTimelineV2(after);
  const released = <T extends { id: string; locked?: boolean | undefined }>(old: T[], current: T[]) => {
    const held = new Set(current.filter((v) => v.locked).map((v) => v.id));
    return old.map((v) => (v.locked && !held.has(v.id) ? { ...v, locked: false } : v));
  };
  return { ...prior, clips: released(prior.clips, next.clips), effects: released(prior.effects, next.effects) };
}

// No authorization state is carried by the caller-provided timeline. Scope
// an explicit local review to the entire proposed replacement and revision.
export class StudioEditReviews {
  private pending = new Map<string, { scope: string; until: number; unlock: boolean }>();
  private scope(p: StudioProject, t: StudioTimeline, actor: ComputerActor) {
    return digest([actor.actorId, actor.kind, p.workspaceId, p.id, p.version, t]);
  }
  prepare(p: StudioProject, t: StudioTimeline, actor: ComputerActor, unlock = false) {
    if (actor.agentPrincipal || !["browser", "local-operator"].includes(actor.kind)) issue("studio_forbidden", 403);
    checkStudioLocks(unlock ? afterUnlock(p.timeline, t) : p.timeline, t, true);
    const now = Date.now();
    for (const [key, value] of this.pending)
      if (value.until <= now || this.pending.size >= 128) this.pending.delete(key);
    const id = randomUUID();
    this.pending.set(id, { scope: this.scope(p, t, actor), until: now + 300000, unlock });
    return id;
  }
  validate(p: StudioProject, input: Write, actor: ComputerActor) {
    const review = input.reviewId ? this.pending.get(input.reviewId) : undefined;
    const human = !actor.agentPrincipal && ["browser", "local-operator"].includes(actor.kind);
    const approved =
      human && review && review.until > Date.now() && review.scope === this.scope(p, input.timeline, actor);
    const before = approved && review.unlock ? afterUnlock(p.timeline, input.timeline) : p.timeline;
    checkStudioLocks(before, input.timeline, human);
    if (studioProtectionReduced(p.timeline, input.timeline)) {
      if (!human) issue("studio_locked", 403);
      if (!approved) issue("studio_protection_review");
    }
    if (approved && input.reviewId) this.pending.delete(input.reviewId);
  }
}
