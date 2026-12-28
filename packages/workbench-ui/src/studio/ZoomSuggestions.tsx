import {
  type StudioEffect,
  type StudioProject,
  type StudioResult,
  type StudioTimeline,
  studioEffectSpans,
  studioRequestFits,
  studioTimelineV2,
} from "@ramulus/core";
import { useEffect, useMemo, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { timecode } from "./timeline.ts";

type Result = NonNullable<StudioResult["suggestions"]>;
export type ZoomAudition = { base: StudioTimeline; draft: StudioTimeline; id: string };
export function ZoomSuggestions({
  workspace,
  project,
  timeline,
  commit,
  seek,
  audition,
  onAudition,
}: {
  workspace: string;
  project: StudioProject;
  timeline: StudioTimeline;
  commit: (value: StudioTimeline) => void;
  seek: (ms: number) => void;
  audition: ZoomAudition | undefined;
  onAudition: (a: ZoomAudition | undefined) => void;
}) {
  const { host } = useShell();
  const t = useT(),
    locale = useLocale();
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<{ base: StudioTimeline; data: Result }>();
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  const snapshot = useRef(timeline);
  snapshot.current = timeline;
  useEffect(
    () => () => {
      active.current?.abort();
      onAudition(undefined);
    },
    [onAudition],
  );
  const data = result?.base === timeline && project.version === result.data.version ? result.data : undefined;
  const stale = result && !data;
  const counts = data?.skipped ?? project.autoZoom?.skipped;
  const v2 = useMemo(() => studioTimelineV2(timeline), [timeline]);
  const spans = useMemo(() => (data ? studioEffectSpans({ ...v2, effects: data.effects }) : []), [data, v2]);
  const request = async () => {
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setPending(true);
    setError("");
    setResult(undefined);
    onAudition(undefined);
    try {
      const input = { action: "suggest" as const, id: project.id, version: project.version, timeline };
      if (!studioRequestFits(input)) {
        setError(t("studio.effects.tooLarge"));
        return;
      }
      const reply = await host.client.studio(workspace, input, controller.signal);
      if (controller.signal.aborted) return;
      if (snapshot.current !== timeline || reply.suggestions?.version !== project.version) {
        setError(t("studio.suggestions.stale"));
        return;
      }
      setResult({ base: timeline, data: reply.suggestions });
    } catch (e) {
      if (!controller.signal.aborted) setError(formatUserError(e, t));
    } finally {
      if (!controller.signal.aborted) setPending(false);
    }
  };
  const decide = (items: StudioEffect[], accept: boolean) => {
    if (!data || snapshot.current !== timeline) return;
    onAudition(undefined);
    const ids = new Set(items.map((e) => e.id));
    const next = accept
      ? { ...v2, effects: [...v2.effects, ...items] }
      : { ...v2, dismissedZooms: [...(v2.dismissedZooms ?? []), ...ids] };
    commit(next);
    setResult({ base: next, data: { ...data, effects: data.effects.filter((e) => !ids.has(e.id)) } });
  };
  if (!project.takes.some((take) => take.events)) {
    return timeline.effects?.some((effect) => effect.kind === "zoom") ? null : (
      <p className="vs-muted">{t("studio.suggestions.noEvents")}</p>
    );
  }
  return (
    <section className="vse-section" aria-label={t("studio.suggestions.title")}>
      <div className="vs-row">
        <button type="button" className="btn" disabled={pending} onClick={() => void request()}>
          <Icon name="sparkles" />
          {t(pending ? "studio.suggestions.working" : "studio.suggestions.title")}
        </button>
        {pending ? (
          <button
            type="button"
            className="btn"
            onClick={() => {
              active.current?.abort();
              setPending(false);
            }}
          >
            {t("common.cancel")}
          </button>
        ) : null}
        {timeline.dismissedZooms?.length ? (
          <button
            type="button"
            className="btn"
            onClick={() => {
              onAudition(undefined);
              commit({ ...v2, dismissedZooms: [] });
              setResult(undefined);
            }}
          >
            {t("studio.suggestions.reset")}
          </button>
        ) : null}
      </div>
      {error || stale ? <small role="alert">{error || t("studio.suggestions.stale")}</small> : null}
      {data ? (
        <>
          {spans.length > 1 ? (
            <button type="button" className="btn primary" onClick={() => decide(data.effects, true)}>
              {t("studio.suggestions.acceptAll", { count: spans.length })}
            </button>
          ) : null}
          {!spans.length ? <small role="status">{t("studio.suggestions.empty")}</small> : null}
          {spans.map(({ effect, startMs, endMs }) => {
            const selected = audition?.base === timeline && audition.id === effect.id;
            return (
              <div key={effect.id} className="vse-sentence">
                <strong>
                  {timecode(startMs, locale)} – {timecode(endMs, locale)}
                </strong>
                <small>
                  {t("studio.suggestions.reason", {
                    scale: (effect.kind === "zoom" ? effect.scale : 1).toLocaleString(locale),
                  })}
                </small>
                <div className="vs-row">
                  <button
                    type="button"
                    className="btn"
                    aria-pressed={selected}
                    onClick={() => {
                      onAudition(
                        selected
                          ? undefined
                          : { base: timeline, id: effect.id, draft: { ...v2, effects: [...v2.effects, effect] } },
                      );
                      seek((startMs + endMs) / 2);
                    }}
                  >
                    {t(selected ? "studio.suggestions.stop" : "studio.suggestions.preview")}
                  </button>
                  <button type="button" className="btn" onClick={() => decide([effect], true)}>
                    {t("studio.suggestions.accept")}
                  </button>
                  <button type="button" className="btn" onClick={() => decide([effect], false)}>
                    {t("studio.suggestions.reject")}
                  </button>
                </div>
              </div>
            );
          })}
        </>
      ) : null}
      {counts && Object.values(counts).some(Boolean) ? (
        <>
          {!data ? <strong>{t("studio.suggestions.last")}</strong> : null}
          {(["occupied", "protected", "locked", "short", "dismissed"] as const).map((key) =>
            counts[key] ? <small key={key}>{t(`studio.suggestions.${key}`, { count: counts[key] })}</small> : null,
          )}
        </>
      ) : null}
    </section>
  );
}
