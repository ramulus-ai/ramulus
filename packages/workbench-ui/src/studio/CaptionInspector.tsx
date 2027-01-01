import {
  type StudioCaptionStyle,
  type StudioClip,
  type StudioPointerSample,
  type StudioProject,
  type StudioTake,
  type StudioTimeline,
  type StudioTranscriptSuggestion,
  studioCaptionAlignment,
  studioCaptionFragment,
  studioCutSentence,
  studioReviewTranscript,
  studioTimelineV2,
  studioTranscriptLocked,
  studioTranscriptSuggestions,
} from "@ramulus/core";
import { useMemo, useState } from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Seg } from "../settings/controls.tsx";
import { newId } from "../state/ui-store.ts";
import { WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import { cutSpeech, locate, segments, timecode } from "./timeline.ts";
import type { TranscriptAudition } from "./use-transcript-audition.ts";

export type TranscriptControls = {
  events: StudioPointerSample[] | undefined;
  active: string | undefined;
  audition: (request?: TranscriptAudition) => void;
  commit: (next: StudioTimeline, after?: () => void) => void;
};

type Props = {
  project: StudioProject;
  timeline: StudioTimeline;
  timelineV2?: boolean;
  transcript?: TranscriptControls;
  index: number;
  take: StudioTake;
  clip: StudioClip;
  replace: (patch: Partial<StudioClip>) => void;
  change: (patch: Partial<StudioTimeline>) => void;
  jump: (index: number, ms?: number) => void;
};

function Appearance({ timeline, clip, project, controls }: Props & { controls: TranscriptControls }) {
  const t = useT();
  const style = timeline.captionStyle;
  const update = (patch: StudioCaptionStyle) =>
    controls.commit({
      ...studioTimelineV2(timeline),
      captionStyle: { ...style, ...patch },
    });
  return (
    <>
      <div className="vse-options">
        <span>{t("studio.captions.theme")}</span>
        <Seg
          label={t("studio.captions.theme")}
          value={style?.theme ?? "dark"}
          options={
            [
              ["dark", t("studio.captions.dark")],
              ["light", t("studio.captions.light")],
            ] as const
          }
          onChange={(theme) => update({ theme })}
        />
      </div>
      <div className="vse-options">
        <span>{t("studio.captions.size")}</span>
        <Seg
          label={t("studio.captions.size")}
          value={style?.size ?? "medium"}
          options={
            [
              ["small", t("studio.captions.small")],
              ["medium", t("studio.captions.medium")],
              ["large", t("studio.captions.large")],
            ] as const
          }
          onChange={(size) => update({ size })}
        />
      </div>
      <div className="vse-options">
        <span>{t("studio.captions.position")}</span>
        <Seg
          label={t("studio.captions.position")}
          value={style?.position ?? "auto"}
          options={
            [
              ["auto", t("studio.captions.auto")],
              ["top", t("studio.captions.top")],
              ["center", t("studio.captions.center")],
              ["bottom", t("studio.captions.bottom")],
            ] as const
          }
          onChange={(position) => update({ position })}
        />
      </div>
      <WizardToggleList>
        <WizardToggleRow
          title={t("studio.captions.emphasis")}
          checked={!!style?.emphasis}
          onChange={(emphasis) => update({ emphasis })}
        />
      </WizardToggleList>
      {clip.caption && !studioCaptionAlignment(clip, project.speech) ? (
        <small role="status">{t("studio.captions.fallback")}</small>
      ) : null}
    </>
  );
}

function Suggestions({ project, timeline, take, jump, controls }: Props & { controls: TranscriptControls }) {
  const t = useT(),
    locale = useLocale();
  const [failed, setFailed] = useState<StudioTimeline>();
  const [visible, setVisible] = useState(12);
  const input = useMemo(
    () => ({ timeline, take, speech: project.speech, events: controls.events }),
    [timeline, take, project.speech, controls.events],
  );
  const suggestions = useMemo(() => studioTranscriptSuggestions(input), [input]);
  const decide = (item: StudioTranscriptSuggestion, action: "preview" | "original" | "accept" | "reject") => {
    const id = item.id + action;
    if (controls.active === id) return controls.audition();
    const next =
      action === "original"
        ? timeline
        : studioReviewTranscript(input, item.id, action === "reject" ? "reject" : "accept");
    if (!next) return setFailed(timeline);
    setFailed(undefined);
    if (action === "preview" || action === "original") {
      const endMs =
        action === "original" ? item.endMs : item.startMs + (item.rate ? (item.endMs - item.startMs) / item.rate : 0);
      controls.audition({ id, clipId: item.clipId, timeline: next, startMs: item.startMs, endMs });
    } else {
      controls.audition();
      controls.commit(next, () => {
        if (action !== "accept") return;
        const at = locate(segments(next.clips).spans, item.startMs);
        if (at) jump(at.index, at.ms);
      });
    }
  };
  return (
    <>
      <strong>{t("studio.captions.suggestions")}</strong>
      <small role="status">
        {t(
          take.events && !controls.events
            ? "studio.captions.events"
            : suggestions.length
              ? "studio.captions.review"
              : "studio.captions.empty",
        )}
      </small>
      {failed === timeline ? <small role="alert">{t("studio.captions.blocked")}</small> : null}
      {suggestions.slice(0, visible).map((item) => {
        const source = timeline.clips.find((c) => c.id === item.clipId);
        const fragment = item.sentence && source && studioCaptionFragment(item.sentence, source);
        const text = fragment?.text ?? item.sentence?.text;
        const word =
          item.kind === "filler" && fragment?.words.find((w) => w.startMs === item.fromMs && w.endMs === item.toMs);
        const range = `${timecode(item.startMs, locale)} – ${timecode(item.endMs, locale)}`;
        const label = t(`studio.captions.${item.kind}`);
        const playing = (action: string) => controls.active === item.id + action;
        return (
          <section className="vse-sentence" key={item.id} aria-label={`${label} · ${range}`}>
            <strong>{label}</strong>
            <time>{range}</time>
            {text ? (
              <p>
                {word ? (
                  <>
                    {text.slice(0, word.at)}
                    <del>{text.slice(word.at, word.end)}</del>
                    {text.slice(word.end)}
                  </>
                ) : item.kind === "filler" ? (
                  <del>{text}</del>
                ) : (
                  text
                )}
              </p>
            ) : null}
            {item.kind === "input" ? <small>{t("studio.captions.pointer")}</small> : null}
            <div className="vs-row">
              <button
                className="btn sm"
                type="button"
                aria-pressed={playing("original")}
                onClick={() => decide(item, "original")}
              >
                {t(playing("original") ? "studio.pause" : "studio.captions.original")}
              </button>
              <button
                className="btn sm"
                type="button"
                aria-pressed={playing("preview")}
                onClick={() => decide(item, "preview")}
              >
                {t(playing("preview") ? "studio.pause" : "studio.captions.preview")}
              </button>
            </div>
            <div className="vs-row">
              <button className="btn sm" type="button" onClick={() => decide(item, "reject")}>
                {t("studio.captions.reject")}
              </button>
              <button className="btn sm primary" type="button" onClick={() => decide(item, "accept")}>
                {t(item.rate ? "studio.captions.acceptSpeed" : "studio.captions.acceptCut")}
              </button>
            </div>
          </section>
        );
      })}
      {suggestions.length > visible ? (
        <button className="btn sm" type="button" onClick={() => setVisible(visible + 12)}>
          {t("studio.captions.more")}
        </button>
      ) : null}
      {timeline.dismissedTranscript?.length ? (
        <button
          type="button"
          className="btn sm"
          onClick={() => controls.commit({ ...timeline, dismissedTranscript: undefined })}
        >
          {t("studio.captions.reset")}
        </button>
      ) : null}
    </>
  );
}

export function CaptionInspector(props: Props) {
  const { project, timeline, clip, index, replace, change, jump } = props;
  const controls = props.timelineV2 ? props.transcript : undefined;
  const t = useT(),
    locale = useLocale();
  const speaker = project.speech.flatMap((s) => {
    if (s.take !== clip.take || s.startMs >= clip.endMs || s.endMs <= clip.startMs) return [];
    const text = s.words ? studioCaptionFragment(s, clip)?.text : s.text;
    return text ? [{ cue: s, text }] : [];
  });
  const { clips } = timeline;
  const [failed, setFailed] = useState<StudioClip>();
  const locked = studioTranscriptLocked(timeline, clip);
  const start = segments(clips).spans[index]?.start ?? 0;
  return (
    <>
      <WizardToggleList>
        <WizardToggleRow
          title={t("studio.subtitles")}
          checked={timeline.subtitles !== false}
          onChange={(subtitles) => change({ subtitles })}
        />
      </WizardToggleList>
      <label>
        {t("studio.caption")}
        <textarea
          className="input"
          rows={3}
          value={clip.caption ?? ""}
          maxLength={1200}
          onChange={(e) => replace({ caption: e.target.value })}
        />
      </label>
      {controls && timeline.subtitles !== false ? <Appearance {...props} controls={controls} /> : null}
      <strong>{t("studio.transcript")}</strong>
      {!speaker.length ? (
        <small>{t(project.speech.length ? "studio.captions.unavailable" : "studio.noSpeech")}</small>
      ) : null}
      {locked && !clip.locked ? <small>{t("studio.captions.locked")}</small> : null}
      {failed === clip ? <small role="alert">{t("studio.captions.blocked")}</small> : null}
      {speaker.map(({ cue: s, text }) => {
        const at = Math.max(clip.startMs, s.startMs);
        const end = Math.min(clip.endMs, s.endMs);
        const out = (ms: number) => timecode(start + (ms - clip.startMs) / clip.rate, locale);
        return (
          <div className="vse-sentence" key={s.startMs}>
            <button
              type="button"
              onClick={() => {
                controls?.audition();
                jump(index, at);
              }}
            >
              <time>
                {out(at)} – {out(end)}
              </time>
              {text}
            </button>
            <div className="vs-row">
              <button
                type="button"
                className="btn sm"
                disabled={locked || text.length > 1200}
                onClick={() => replace({ caption: text })}
              >
                {t("studio.caption")}
              </button>
              <button
                type="button"
                className="btn sm"
                disabled={
                  locked ||
                  (clips.length >= 2000 && at > clip.startMs && end < clip.endMs) ||
                  (clips.length === 1 && at === clip.startMs && end === clip.endMs)
                }
                onClick={() => {
                  if (controls) {
                    const next = studioCutSentence(timeline, clip, s);
                    if (!next) return setFailed(clip);
                    controls.commit(next, () => {
                      const hit = locate(segments(next.clips).spans, start + (at - clip.startMs) / clip.rate);
                      if (hit) jump(hit.index, hit.ms);
                    });
                  } else {
                    change({ clips: cutSpeech(clips, index, s, newId("clip")) });
                    jump(index, clip.startMs);
                  }
                }}
              >
                {t("studio.cut")}
              </button>
            </div>
          </div>
        );
      })}
      {controls ? <Suggestions key={props.take.id} {...props} controls={controls} /> : null}
    </>
  );
}
