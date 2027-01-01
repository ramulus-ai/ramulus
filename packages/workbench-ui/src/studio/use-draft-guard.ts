import {
  type StudioProject,
  StudioTimeline,
  studioEffectSpans,
  studioProtectionReduced,
  studioTimelineValid,
} from "@ramulus/core";
import { useRef, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { useShell } from "../shell/context.ts";
import { breaksLock, sameContent } from "./effects.ts";
import { segments, splitClip, timecode } from "./timeline.ts";

// Undoing a split lengthens the left instance, but all of its source
// frames were already present. Only suppress the informational notice for
// an exact inverse. The independent cover-reduction check still runs.
function rejoinsCut(current: StudioTimeline, next: StudioTimeline, speech: StudioProject["speech"]) {
  if (current.clips.length !== next.clips.length + 1 || current.fps !== next.fps) return false;
  const index = next.clips.findIndex((c, i) => c.endMs !== current.clips[i]?.endMs);
  const left = current.clips[index],
    right = current.clips[index + 1];
  if (!left || !right || left.endMs !== right.startMs) return false;
  const split = splitClip(next.clips, index, left.endMs, right.id, speech);
  return split.length === current.clips.length && split.every((c, i) => sameContent(c, current.clips[i]));
}

export function useDraftGuard(
  project: StudioProject,
  timeline: StudioTimeline,
  enabled: boolean,
  alive: { current: boolean },
  notify: (message: string) => void,
) {
  const t = useT(),
    locale = useLocale();
  const { overlays } = useShell();
  const [confirming, setConfirming] = useState(false);
  const pending = useRef(false);
  const current = useRef({ timeline, id: project.id, version: project.version, enabled });
  current.current = { timeline, id: project.id, version: project.version, enabled };
  const isCurrent = () =>
    alive.current &&
    current.current.timeline === timeline &&
    current.current.id === project.id &&
    current.current.version === project.version &&
    current.current.enabled === enabled;
  const check = (next: StudioTimeline, apply: () => void, history = false) => {
    if (pending.current || !isCurrent()) return;
    if (!enabled && next.schemaVersion) return notify(t("studio.effect.unsupported"));
    if (!enabled) return apply();
    if (!studioTimelineValid(next, project.takes)) return notify(t("studio.invalid"));
    const structural = timeline.clips !== next.clips || next.fps !== timeline.fps;
    if (
      structural &&
      segments(next.clips).spans.some(
        ({ start, end }) => Math.round((start * next.fps) / 1000) >= Math.round((end * next.fps) / 1000),
      )
    )
      return notify(t("studio.effect.frame"));
    if (!StudioTimeline.safeParse(next).success)
      return notify(t(next.effects && next.effects.length >= 32 ? "studio.effect.limit" : "studio.invalid"));
    if (!history && breaksLock(timeline, next)) return notify(t("studio.effect.unlockFirst"));
    const before = new Map(timeline.clips.map((c, i) => [c.id, { clip: c, index: i }]));
    const added =
      structural &&
      !(history && rejoinsCut(timeline, next, project.speech)) &&
      next.clips.some((c) => {
        const old = before.get(c.id)?.clip;
        return old && (c.startMs < old.startMs || c.endMs > old.endMs);
      });
    const accept = () => {
      notify(added ? t("studio.effect.reviewAdded") : "");
      apply();
    };
    if (!studioProtectionReduced(timeline, next)) return accept();
    const covers = studioEffectSpans(timeline).filter(
      ({ effect }) => effect.kind === "cover" && effect.enabled !== false,
    );
    const nextById = new Map(studioEffectSpans(next).map(({ effect }) => [effect.id, effect]));
    const changed = covers.filter(({ effect }) => !sameContent(effect, nextById.get(effect.id)));
    const impacted = (changed.length ? changed : covers).map(({ effect, startMs, endMs }) => {
      const names = effect.parts.map((p) => t("studio.edit.segment", { n: (before.get(p.clipId)?.index ?? 0) + 1 }));
      return `${names.join(" · ")} · ${timecode(startMs, locale, "ms")} – ${timecode(endMs, locale, "ms")}`;
    });
    // Keep the original draft visible until the operator accepts this exact transition.
    pending.current = true;
    setConfirming(true);
    void overlays
      .confirm({
        title: t("studio.effect.reduce"),
        body: `${t("studio.effect.exposed")}\n${impacted.join("\n")}`,
        ok: t("studio.effect.reduceOk"),
        danger: true,
      })
      .then((ok) => {
        if (ok && isCurrent()) accept();
      })
      .catch(() => {
        if (alive.current) notify(t("studio.invalid"));
      })
      .finally(() => {
        pending.current = false;
        if (alive.current) setConfirming(false);
      });
  };
  return { check, confirming };
}
