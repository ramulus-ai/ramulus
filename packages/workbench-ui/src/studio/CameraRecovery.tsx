import { type StudioProject, studioCameraCoverage } from "@ramulus/core";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import type { CameraProgress } from "./camera-upload.ts";

export type CameraDecision = "complete" | "prefix" | "cancel" | "abandon";

function time(ms: number) {
  const n = Math.round(ms);
  const seconds = Math.floor(n / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}.${String(n % 1000).padStart(3, "0")}`;
}

export function RecordingCheckpoint({ project, code }: { project: StudioProject; code: string }) {
  const t = useT();
  if (code === "studio_camera_partial") {
    // Show the latest interrupted take. The report covers every referenced take.
    for (let i = project.takes.length - 1; i >= 0; i--) {
      const take = project.takes[i];
      if (!take || (take.cameraReceipt ? take.cameraReceipt.state !== "prefix" : take.cameraOffsetMs === undefined))
        continue;
      const coverage = studioCameraCoverage(take);
      if (!coverage?.range || coverage.range.endMs >= take.durationMs) continue;
      return (
        <>
          {" "}
          {t("studio.chunks.take", { take: i + 1 })} ·{" "}
          {t("studio.chunks.gap", {
            from: time(coverage.range.endMs),
            to: time(take.durationMs),
          })}
        </>
      );
    }
  }
  const last = project.takes.at(-1);
  if (code !== "studio_recording_interrupted" || !last || project.pendingRecording || project.cameraUpload) return null;
  return (
    <>
      {" "}
      {t("studio.chunks.take", { take: project.takes.length })} ·{" "}
      {t("studio.chunks.screen", { time: time(last.durationMs) })}
    </>
  );
}

export function CameraRecovery({
  project,
  progress,
  busy,
  error,
  canAbandon,
  onDecision,
}: {
  project: StudioProject;
  progress: CameraProgress;
  busy: boolean;
  error?: string;
  canAbandon: boolean;
  onDecision: (choice: CameraDecision) => void;
}) {
  const t = useT();
  const locale = useLocale();
  const api = useShell();
  const uploading = project.status === "recording";
  if (!project.cameraUpload) return null;
  const take = project.cameraUpload.segment;
  const ack = progress.confirmation;
  const cameraMs = ack?.recoverableMs ?? 0;
  const screenMs = project.takes[take - 1]?.durationMs ?? 0;
  const number = (n: number) => n.toLocaleString(locale, { maximumFractionDigits: 2 });
  async function confirm(choice: "prefix" | "cancel" | "abandon") {
    const prefix = choice === "prefix";
    const abandon = choice === "abandon";
    const title = t(abandon ? "studio.chunks.abandon" : prefix ? "studio.chunks.prefix" : "studio.keepScreen");
    if (
      await api.overlays.confirm({
        title,
        ok: title,
        danger: true,
        body: abandon
          ? t("studio.chunks.abandonConfirm", { take, time: time(cameraMs) })
          : prefix
            ? t("studio.chunks.trim", { take, time: time(cameraMs) })
            : t("studio.chunks.drop", { take }),
      })
    )
      onDecision(choice);
  }
  return (
    <div className="vs-stack vs-recovery">
      {!uploading ? (
        <div className="vs-row">
          <Icon name="camera" />
          <strong>{t("studio.chunks.take", { take })}</strong>
          <span className="ell" title={project.title}>
            {project.title}
          </span>
        </div>
      ) : null}
      <div className="vs-row" role="status">
        {uploading ? <Icon name="camera" /> : null}
        {!uploading && busy ? <strong>{t("studio.savingCamera")}</strong> : null}
        {!uploading ? (
          <span>{screenMs ? t("studio.chunks.screen", { time: time(screenMs) }) : t("studio.chunks.noScreen")}</span>
        ) : null}
        <span>{t("studio.chunks.camera", { time: time(cameraMs) })}</span>
        {progress.pending ? <span>{t("studio.chunks.pending", { count: progress.pending })}</span> : null}
        {ack?.missing.length ? <span>{t("studio.chunks.missing", { count: ack.missing.length })}</span> : null}
      </div>
      {progress.issue ? (
        <div role="alert" className="vs-alert">
          {t(`studio.chunks.${progress.issue}`)}
        </div>
      ) : null}
      {error ? (
        <div role="alert" className="vs-alert">
          {error}
        </div>
      ) : null}
      {!uploading && !busy ? (
        <>
          {!ack?.gaps.length ? <small>{t("studio.chunks.pendingTip")}</small> : null}
          {ack?.gaps.map((gap) => (
            <span key={gap.startMs}>{t("studio.chunks.gap", { from: time(gap.startMs), to: time(gap.endMs) })}</span>
          ))}
          <div className="vs-row">
            <button type="button" className="btn primary" onClick={() => onDecision("complete")}>
              <Icon name="reload" cls="sm" />
              {t(screenMs ? "studio.chunks.retry" : "studio.chunks.retryScreen")}
            </button>
            {!screenMs &&
            canAbandon &&
            project.status === "failed" &&
            ack?.uploadId === project.cameraUpload.uploadId &&
            ack.version === project.version &&
            !ack.takeId ? (
              <button type="button" className="btn ghost" onClick={() => void confirm("abandon")}>
                {t("studio.chunks.abandon")}
              </button>
            ) : null}
            {cameraMs && screenMs ? (
              <button type="button" className="btn" onClick={() => void confirm("prefix")}>
                {t("studio.chunks.prefix")}
              </button>
            ) : null}
            {screenMs ? (
              <button type="button" className="btn ghost" onClick={() => void confirm("cancel")}>
                {t("studio.keepScreen")}
              </button>
            ) : null}
          </div>
        </>
      ) : null}
      <Disclosure summary={t("studio.chunks.details")}>
        {t("studio.chunks.stats", {
          transfer: number(progress.peakInFlightBytes / 1048576),
          cache: number(progress.peakCacheBytes / 1048576),
          wait: number(progress.longestUnconfirmedMs / 1000),
        })}
      </Disclosure>
    </div>
  );
}
