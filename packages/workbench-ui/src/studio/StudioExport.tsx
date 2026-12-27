import {
  type StudioDelivery,
  type StudioOutput,
  type StudioOutputCapabilities,
  type StudioProject,
  StudioTimeline,
  studioAudioPlan,
  studioFrameRates,
  studioMarkerIssue,
  studioOutputIssue,
  studioOutputPlan,
} from "@ramulus/core";
import { type ReactNode, useState } from "react";
import { type T, useLocale, useT } from "../i18n.tsx";
import { Seg } from "../settings/controls.tsx";
import { Disclosure } from "../ui/Disclosure.tsx";
import { WizardToggleList, WizardToggleRow } from "../ui/Wizard.tsx";
import { segments, timecode } from "./timeline.ts";
import "./export.css";

export const exportMessages = {
  studio_invalid_master: "studio.output.invalid",
  studio_output_unsupported: "studio.output.unsupported",
  studio_format_unsupported: "studio.output.format",
  studio_fps_unsupported: "studio.output.fps",
  studio_output_rate: "studio.output.rate",
  studio_invalid_path: "studio.output.missing",
  studio_unknown_take: "studio.output.missing",
  studio_invalid_media: "studio.invalidMedia",
  studio_missing_screen: "studio.output.missing",
  studio_invalid_timeline: "studio.invalid",
  studio_clip_too_short: "studio.output.short",
  studio_upscaled: "studio.output.upscaled",
  studio_ffmpeg_unavailable: "studio.output.format",
  studio_ffprobe_unavailable: "studio.output.format",
  studio_ffprobe_failed: "studio.invalidMedia",
  studio_ffmpeg_failed: "studio.studio_processing_failed",
  studio_busy: "studio.output.busy",
  studio_marker_private: "studio.markerPrivate",
  studio_marker_review: "studio.markerPending",
  studio_transcription_unavailable: "studio.studio_transcription_unavailable",
} as const satisfies Record<string, Parameters<T>[0]>;

export function exportPhase(progress: string | undefined, t: T) {
  if (progress === "queued") return t("studio.output.queued");
  if (progress === "checking") return t("studio.output.checking");
  return t(progress === "render" ? "studio.shelf.rendering" : "studio.shelf.processing");
}

export function projectPhase(project: StudioProject, t: T) {
  if (project.status === "processing") return exportPhase(project.progress, t);
  if (project.status === "failed" && project.error === "studio_disk_space") return t("studio.chunks.freeSpace");
  if (
    project.status === "ready" &&
    project.warnings.some((code) =>
      ["studio_camera_partial", "studio_recording_interrupted", "studio_input_interrupted"].includes(code),
    )
  )
    return t("studio.chunks.recovered");
  return t(`studio.${project.status}`);
}

export function currentOutputs(project: StudioProject) {
  const { outputs, status } = project;
  if (status !== "review" && status !== "complete") return;
  if (outputs?.delivery && outputs.delivery.version !== project.version) return;
  return outputs;
}

export function preflight(
  project: StudioProject,
  timeline: StudioTimeline,
  caps: StudioOutputCapabilities | undefined,
  fps120: boolean,
) {
  const takes = new Map(project.takes.map((take) => [take.id, take]));
  const first = takes.get(timeline.clips[0]?.take ?? "");
  const plan = first && studioOutputPlan(timeline, first);
  const missing = timeline.clips.findIndex((clip) => !takes.get(clip.take)?.screen);
  const problem: keyof typeof exportMessages | undefined =
    studioMarkerIssue(project) ??
    (!plan || missing !== -1 ? "studio_unknown_take" : studioOutputIssue(plan, caps, fps120));
  const muted = timeline.clips.every((clip) => clip.muted);
  let hasSource = false;
  const audible = segments(timeline.clips).spans.some(({ clip, start }) => {
    const take = takes.get(clip.take);
    if (!take) return false;
    const audio = studioAudioPlan(timeline, take, clip, start);
    hasSource ||= audio.hasSource;
    // The event file is decoded later. Count possible clicks only on eligible clips.
    return audio.audible || !!(!clip.muted && !clip.cursorHidden && take.events && timeline.clickSound);
  });
  const noCamera = timeline.clips.findIndex(
    (clip) => clip.camera && clip.camera.layout !== "hidden" && !takes.get(clip.take)?.camera,
  );
  const covered = timeline.clips.findIndex((clip) => clip.masks?.some((m) => m.kind === "cover"));
  return { caps, fps120, plan, problem, muted, audible, hasSource, noCamera, covered, missing };
}

function Summary({
  value,
  estimate,
}: {
  estimate?: string;
  value: Pick<StudioDelivery, "format" | "width" | "height" | "fps" | "frames" | "durationMs">;
}) {
  const locale = useLocale();
  const t = useT();
  const number = (value: number) => value.toLocaleString(locale, { useGrouping: false, maximumFractionDigits: 2 });
  const target = t("studio.output.target", {
    format: value.format.toUpperCase(),
    width: number(value.width),
    height: number(value.height),
    fps: number(value.fps),
  });
  const frames = t("studio.output.frames", { count: value.frames, duration: timecode(value.durationMs, locale) });
  if (estimate) {
    return (
      <Disclosure
        className="vse-estimate"
        variant="section"
        summary={
          <>
            <strong>{target}</strong>
            <span>{estimate}</span>
          </>
        }
      >
        <span>{frames}</span>
        {value.format === "mp4" ? <span>{t("studio.output.audio")}</span> : null}
        <small>{t("studio.output.basis")}</small>
      </Disclosure>
    );
  }
  return (
    <>
      <strong>{target}</strong>
      <span>{frames}</span>
    </>
  );
}

export function DeliverySummary({ delivery }: { delivery: StudioDelivery | undefined }) {
  const t = useT();
  if (!delivery) return <span>{t("studio.output.unverified")}</span>;
  return (
    <div className="vse-delivery" role="status">
      <Summary value={delivery} />
      <span>{t(delivery.audio ? "studio.output.audio" : "studio.output.gif")}</span>
      <span>{t("studio.output.measured", { version: delivery.version, bytes: delivery.bytes })}</span>
    </div>
  );
}

type Preset = Pick<StudioTimeline, "format" | "aspect" | "fps" | "output">;
const presetKey = "ramulus.studio.output.v1";
function readPreset(): Preset | undefined {
  try {
    const saved = JSON.parse(localStorage.getItem(presetKey) ?? "null");
    if (!saved) return;
    const { format, aspect, fps, output } = StudioTimeline.parse({ ...saved, clips: [] });
    return { format, aspect, fps, output };
  } catch {
    return;
  }
}

export type ExportCheck = ReturnType<typeof preflight>;
export function StudioExport({
  review,
  check,
  timeline,
  change,
  project,
  jump,
  refresh,
}: {
  check: ExportCheck;
  review?: ReactNode;
  timeline: StudioTimeline;
  change: (patch: Partial<StudioTimeline>) => void;
  project: StudioProject;
  jump: (index: number) => void;
  refresh?: (() => void) | undefined;
}) {
  const t = useT();
  const locale = useLocale();
  const [saved, setSaved] = useState(readPreset);
  const [saveStatus, setSaveStatus] = useState<"saved" | "saveError">();
  const { caps, fps120, plan, problem, muted, audible, noCamera, covered, missing } = check;
  if (!plan)
    return (
      <>
        <span role="alert">{t("studio.output.missing")}</span>
        {review}
      </>
    );
  const { effective, estimatedBytes } = plan;
  const gif = effective.format === "gif";
  const setOutput = (patch: StudioOutput) => {
    const next = { ...timeline.output, ...patch };
    change({ output: Object.values(next).some(Boolean) ? next : undefined });
  };
  const fileSize = (n: number) =>
    new Intl.NumberFormat(locale, {
      style: "unit",
      unit: n < 1e6 ? "kilobyte" : n < 1e9 ? "megabyte" : "gigabyte",
      maximumSignificantDigits: 2,
    }).format(n / (n < 1e6 ? 1e3 : n < 1e9 ? 1e6 : 1e9));
  const visit = (index: number, message: string) => (
    <button type="button" className="btn sm" onClick={() => jump(index)}>
      {t("studio.edit.segment", { n: index + 1 })} · {message}
    </button>
  );
  const supported = (patch: Partial<StudioTimeline>) => {
    const take = project.takes.find((take) => take.id === timeline.clips[0]?.take);
    if (!take) return false;
    const issue = studioOutputIssue(studioOutputPlan({ ...timeline, ...patch }, take), caps, fps120);
    return !issue || issue === "studio_clip_too_short";
  };
  const preset = (resolution: "720p" | "1080p", quality: "compact" | "balanced") => {
    const patch = { output: { ...timeline.output, resolution, quality } };
    return (
      <button
        className="btn sm"
        type="button"
        disabled={!supported(patch)}
        aria-pressed={timeline.output?.resolution === resolution && (timeline.output.quality ?? "balanced") === quality}
        onClick={() => change(patch)}
      >
        {t(quality === "compact" ? "studio.output.share" : "studio.output.present")}
      </button>
    );
  };
  return (
    <>
      <div className="vse-options vse-format">
        <Seg
          label={t("studio.format")}
          value={effective.format}
          options={(["mp4", "gif"] as const).map(
            (format) => [format, format.toUpperCase(), !!caps && !caps.formats.includes(format)] as const,
          )}
          onChange={(format) => change({ format })}
        />
      </div>
      {problem ? <span role="alert">{t(exportMessages[problem])}</span> : null}
      {review}
      <div className="vse-delivery vse-estimated" aria-live="polite">
        <Summary
          value={effective}
          estimate={t("studio.output.estimate", {
            min: fileSize(estimatedBytes.min),
            max: fileSize(estimatedBytes.max),
          })}
        />
        {gif || muted || !audible ? (
          <span>
            {t(
              gif
                ? "studio.output.gif"
                : muted
                  ? "studio.output.muted"
                  : check.hasSource
                    ? "studio.mix.muted"
                    : "studio.output.silent",
            )}
          </span>
        ) : null}
      </div>
      {missing !== -1 ? visit(missing, t("studio.output.missing")) : null}
      {plan.shortClip !== undefined ? visit(plan.shortClip, t("studio.output.short")) : null}
      {!caps ? <span>{t("studio.output.legacy")}</span> : null}
      {project.warnings.includes("studio_camera_pending") && <span>{t("studio.studio_camera_pending")}</span>}
      {project.warnings.includes("studio_audio_missing") && <span>{t("studio.studio_audio_missing")}</span>}
      {noCamera !== -1 ? visit(noCamera, t("studio.camera_unavailable")) : null}
      {covered !== -1 ? (
        <>
          <span>{t("studio.output.private")}</span>
          {visit(covered, t("studio.masks"))}
        </>
      ) : null}
      <div className="vse-options">
        <span>{t("studio.aspect")}</span>
        <Seg
          label={t("studio.aspect")}
          value={timeline.aspect}
          options={(["source", "16:9", "9:16", "1:1"] as const).map(
            (a) => [a, a === "source" ? t("studio.source") : a] as const,
          )}
          onChange={(aspect) => change({ aspect })}
        />
      </div>
      {gif ? (
        caps && (
          <div className="vse-options">
            <span>{t("studio.output.gifSize")}</span>
            <Seg
              label={t("studio.output.gifSize")}
              value={timeline.output?.gifSize ?? 800}
              options={([480, 800] as const).map(
                (size) => [size, size.toLocaleString(locale), !caps.gifSizes.includes(size)] as const,
              )}
              onChange={(gifSize) => setOutput({ gifSize: gifSize === 800 ? undefined : gifSize })}
            />
          </div>
        )
      ) : (
        <>
          {caps && (
            <>
              <div className="vse-options">
                <span>{t("studio.output.purpose")}</span>
                <div className="vse-purposes">
                  {preset("720p", "compact")}
                  {preset("1080p", "balanced")}
                </div>
              </div>
              <div className="vse-options">
                <span>{t("studio.output.resolution")}</span>
                <Seg
                  label={t("studio.output.resolution")}
                  value={timeline.output?.resolution ?? "auto"}
                  options={(["auto", "720p", "1080p", "4k"] as const).map(
                    (v) =>
                      [
                        v,
                        v === "auto" ? t("studio.output.default") : v === "4k" ? "4K" : v,
                        v !== "auto" && !caps.resolutions.includes(v),
                      ] as const,
                  )}
                  onChange={(v) => setOutput({ resolution: v === "auto" ? undefined : v })}
                />
              </div>
              <div className="vse-options">
                <span>{t("studio.output.quality")}</span>
                <Seg
                  label={t("studio.output.quality")}
                  value={timeline.output?.quality ?? "balanced"}
                  options={(["compact", "balanced", "high"] as const).map(
                    (v) => [v, t(`studio.output.${v}`), !caps.qualities.includes(v)] as const,
                  )}
                  onChange={(quality) => setOutput({ quality: quality === "balanced" ? undefined : quality })}
                />
              </div>
            </>
          )}
          <div className="vse-options">
            <span>{t("studio.fps")}</span>
            <Seg
              label={t("studio.fps")}
              value={timeline.fps}
              options={studioFrameRates(fps120 || timeline.fps === 120).map(
                (v) =>
                  [
                    v,
                    v.toLocaleString(locale),
                    (v === 120 && !fps120) || (!!caps && plan.canvas.w * plan.canvas.h * v > caps.maxPixelsPerSecond),
                  ] as const,
              )}
              onChange={(fps) => change({ fps })}
            />
          </div>
        </>
      )}
      {plan.upscaled ? <small>{t("studio.output.upscaled")}</small> : null}
      <WizardToggleList>
        <WizardToggleRow
          title={t("studio.subtitles")}
          checked={timeline.subtitles !== false}
          onChange={(subtitles) => change({ subtitles })}
        />
        {!gif && (
          <WizardToggleRow
            title={t("studio.normalize")}
            checked={timeline.normalize !== false}
            onChange={(normalize) => change({ normalize })}
          />
        )}
      </WizardToggleList>
      <div className="vs-row vse-output-actions">
        {refresh && (
          <button className="btn sm" type="button" onClick={refresh}>
            {t("studio.output.refresh")}
          </button>
        )}
        {timeline.output && (
          <button className="btn sm" type="button" onClick={() => change({ output: undefined })}>
            {t("studio.output.reset")}
          </button>
        )}
        {caps && (
          <button
            className="btn sm"
            type="button"
            disabled={!!problem}
            onClick={() => {
              const { format, fps, aspect, output } = timeline;
              const value = { format: format ?? "mp4", fps, aspect, output };
              try {
                localStorage.setItem(presetKey, JSON.stringify(value));
                setSaved(value);
                setSaveStatus("saved");
              } catch {
                setSaveStatus("saveError");
              }
            }}
          >
            {t("studio.output.preset")}
          </button>
        )}
        {saved && (
          <button className="btn sm" type="button" disabled={!supported(saved)} onClick={() => change(saved)}>
            {t("studio.output.apply")}
          </button>
        )}
      </div>
      {saveStatus ? <span role="status">{t(`studio.output.${saveStatus}`)}</span> : null}
    </>
  );
}
