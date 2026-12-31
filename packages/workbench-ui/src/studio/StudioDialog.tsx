import type {
  StudioAsset,
  StudioCameraConfirmation,
  StudioCapture,
  StudioCaptureRequest,
  StudioProject,
  StudioRequest,
  StudioResult,
} from "@ramulus/core";
import {
  isBuiltinSkillEnabled,
  studioAudioBlocksAnalysis,
  studioCameraLimits,
  studioCaptureLookup,
  studioCaptureMatches,
  studioInputMatches,
  studioMarkerIssue,
  studioNeedsUpgrade,
  studioProtectionReduced,
  studioRequestFits,
} from "@ramulus/core";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { formatUserError } from "../errors.ts";
import { useHostTree } from "../host.tsx";
import type { T } from "../i18n.tsx";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import type { ShellApi } from "../shell/api.ts";
import { useShell } from "../shell/context.ts";
import { useWindowTrafficLights } from "../shell/window-actions.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { WizardStep } from "../ui/Wizard.tsx";
import { saveMediaFile } from "../workbench/rich/media-actions.ts";
import { type CameraDecision, CameraRecovery, RecordingCheckpoint } from "./CameraRecovery.tsx";
import { CameraSettings, useCameras } from "./CameraSettings.tsx";
import { CaptureSetup } from "./CaptureSetup.tsx";
import { type CameraFile, CameraTrack, cameraHeights } from "./camera.ts";
import { cameraCacheReady, releaseConfirmedCameraCaches } from "./camera-cache.ts";
import { CameraUpload, emptyProgress } from "./camera-upload.ts";
import { recoverDraft } from "./drafts.ts";
import { breaksLock } from "./effects.ts";
import { recorder, type StudioStep, studioOutlet } from "./float.ts";
import { ProjectShelf, SourceInput, StudioAssetShelf } from "./ProjectShelf.tsx";
import { StudioEditor } from "./StudioEditor.tsx";
import { exportMessages, projectPhase } from "./StudioExport.tsx";
import { StudioNotes } from "./StudioNotes.tsx";
import "./studio.css";

// A discarded first segment leaves a receipt but no editable footage.
function emptyCancellation(p: StudioProject) {
  return p.status === "cancelled" && !!p.abandonedCamera && !p.takes.length && !p.cameraUpload && !p.pendingRecording;
}

const messages = new Map<string, Parameters<T>[0]>([
  ...Object.entries(exportMessages),
  ["studio_invalid_wallpaper", "studio.shelf.wallpaper"],
  ["studio_marker_review", "studio.markerReview"],
  ["studio_marker_private", "studio.markerPrivate"],
  ["studio_window_protected", "studio.window.protected"],
  ["studio_region_changed", "studio.region.changed"],
  ["studio_input_interrupted", "studio.input.interrupted"],
  ["studio_shortcuts_empty", "studio.input.empty"],
  ["studio_shortcut_render", "studio.input.paint"],
  ["cursor_unavailable", "studio.input.cursorMissing"],
  ["studio_mic_interrupted", "studio.mix.micInterrupted"],
  ["studio_system_audio_gap", "studio.mix.systemGap"],
  ["studio_mic_unavailable", "studio.micLost"],
  ["studio_audio_missing", "studio.studio_audio_missing"],
  ["studio_system_audio_protected", "studio.systemProtected"],
  ["studio_camera_pending", "studio.studio_camera_pending"],
  ["studio_camera_partial", "studio.chunks.partial"],
  ["studio_storage_low", "studio.chunks.space"],
  ["studio_disk_space", "studio.chunks.full"],
  ["studio_transcription_unavailable", "studio.studio_transcription_unavailable"],
  ["clicks_unavailable", "studio.clicks_unavailable"],
  ["clicks_limited", "studio.clicks_limited"],
  ["camera_unavailable", "studio.camera_unavailable"],
  ["camera_cutout_fallback", "studio.camera_cutout_fallback"],
  ["cursor_embedded", "studio.cursor_embedded"],
  ["audio_duration_mismatch", "studio.audio_duration_mismatch"],
  ["black_intervals", "studio.black_intervals"],
  ["unexpected_silence", "studio.mix.unexpected"],
  ["muted_audio", "studio.mix.muted"],
  ["no_audio_source", "studio.mix.empty"],
  ["studio_audio_unavailable", "studio.mix.unavailable"],
  ["silent_audio", "studio.silent_audio"],
  ["check_loudness", "studio.check_loudness"],
  ["preview_oversized", "studio.preview_oversized"],
  ["captions_external", "studio.captions_external"],
  ["preview_failed", "studio.preview_failed"],
  ["gif_no_audio", "studio.gif_no_audio"],
  ["studio_interrupted", "studio.studio_interrupted"],
  ["studio_recording_interrupted", "studio.studio_recording_interrupted"],
  ["studio_processing_failed", "studio.studio_processing_failed"],
  ["studio_agent_unavailable", "studio.studio_agent_unavailable"],
  ["codex", "studio.codex"],
  ["analyze", "studio.analyze"],
  ["render", "studio.render"],
]);
const message = (code: string, t: T) => {
  const key = messages.get(code);
  return key ? t(key) : code;
};
function StudioWarnings({ project }: { project: StudioProject }) {
  const t = useT();
  const codes = project.warnings;
  const firstCode = codes[0];
  if (firstCode === undefined) return null;
  const issue = studioMarkerIssue(project);
  const label = (code: string) =>
    code === "studio_marker_review" && issue === code ? t("studio.markerPending") : message(code, t);
  const warning = (code: string) => (
    <small key={code}>
      {label(code)}
      {code === "studio_camera_partial" ? <RecordingCheckpoint project={project} code={code} /> : null}
    </small>
  );
  // Keep privacy and input loss visible on narrow screens. Never collapse
  // live storage alerts, camera recovery actions or unrelated warnings.
  if (
    project.spokenMarkers &&
    codes.length > 1 &&
    !project.cameraUpload &&
    project.status !== "recording" &&
    project.status !== "paused" &&
    codes.every((w) =>
      [
        "studio_marker_review",
        "studio_marker_private",
        "studio_transcription_unavailable",
        "studio_mic_interrupted",
        "studio_system_audio_gap",
        "studio_audio_missing",
        "audio_duration_mismatch",
      ].includes(w),
    )
  ) {
    const first = issue && codes.includes(issue) ? issue : firstCode;
    return (
      <div className="vse-input-warnings" role="status">
        <Disclosure summary={label(first)}>{codes.filter((code) => code !== first).map(warning)}</Disclosure>
      </div>
    );
  }
  return (
    <div className="vs-warnings" role="status">
      {codes.map(warning)}
    </div>
  );
}

function studioError(err: unknown, t: T) {
  const code =
    err && typeof err === "object" && "code" in err && typeof err.code === "string"
      ? err.code
      : err instanceof Error
        ? err.message
        : "";
  if (code === "studio_camera_invalid" || code === "studio_track_missing") return t("studio.chunks.interrupted");
  return messages.has(code) ? message(code, t) : formatUserError(err, t);
}
// A single mounted owner keeps camera, upload retries and editor state alive
// while the user works elsewhere. Reopening reveals that owner in place.
const opened = new WeakMap<ShellApi, (quick: boolean) => void>();
export function openStudioDialog(api: ShellApi, workspace: string, agentId: string | null, id?: string, quick = false) {
  const reveal = opened.get(api);
  if (reveal) return reveal(quick);
  if (api.host.directory && !api.host.directory.sourceForWorkspace(workspace)?.local) {
    api.overlays.toast(api.t("studio.localOnly"), { kind: "err" });
    return;
  }
  const outlet = studioOutlet(api);
  const close = () => {
    opened.delete(api);
    outlet.set(null);
  };
  const bridge = recorder();
  opened.set(api, () => void bridge?.highlight?.());
  outlet.set(
    <StudioDialog
      workspace={workspace}
      initialAgent={agentId}
      initialId={id}
      initialQuick={quick && !id && !!bridge?.local && !!bridge.prepare}
      close={close}
    />,
    workspace,
  );
}

type Control =
  "workbench" | "restart" | "pause" | "resume" | "stop" | "mark" | "save" | "togglePreview" | "disableCamera";
type Upload = { project: StudioProject; take: string; file: CameraFile; analyze?: StudioRequest | undefined };
function changed(project: StudioProject, capture?: StudioCapture, cameraStatus?: string, cameraWarning?: boolean) {
  window.dispatchEvent(
    new CustomEvent("ramulus:studio-changed", { detail: { project, capture, cameraStatus, cameraWarning } }),
  );
}

function StudioDialog({
  workspace,
  initialAgent,
  initialId,
  initialQuick,
  close,
}: {
  close: () => void;
  initialQuick: boolean;
  workspace: string;
  initialAgent: string | null;
  initialId: string | undefined;
}) {
  const api = useShell();
  const lights = useWindowTrafficLights(api.platform?.window);
  const client = api.host.client;
  const t = useT();
  const locale = useLocale();
  const agents = useHostTree((s) => s.agents).filter(
    (a) =>
      a.workspaceId === workspace &&
      a.executor === "codex" &&
      !a.archived &&
      !a.nativeSubagent &&
      a.permissionMode !== "read-only" &&
      !a.scopeFence &&
      isBuiltinSkillEnabled("ramulus-video-studio", a.builtinSkills),
  );
  // The panel and the native picker share a single mounted CaptureSetup.
  const [expanded, setExpanded] = useState(!initialQuick);
  const bridge = recorder();
  const canFloat = !!bridge?.local && !!bridge.prepare;
  const [minimized, setMinimized] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const [cutout, setCutout] = useState(false);
  const saveAndClose = useRef(false);
  // Sharing with an Agent always requires explicit selection.
  const [agent, setAgent] = useState("");
  const selected = agents.find((a) => a.id === agent);
  const localWallpapers = useRef(new Map<string, File[]>());
  const [projects, setProjects] = useState<StudioProject[]>([]);
  // Never offer encoder choices from a previously connected Host while the
  // replacement client's list is still pending.
  const [negotiated, setNegotiated] = useState<{
    client: typeof client;
    workspace: string;
    caps: StudioResult["capabilities"];
  }>();
  const caps = negotiated?.client === client && negotiated.workspace === workspace ? negotiated.caps : undefined;
  const setCaps = useCallback(
    (caps: StudioResult["capabilities"]) => {
      setNegotiated({ client, workspace, caps });
    },
    [client, workspace],
  );
  const [unconfirmed, setUnconfirmed] = useState<string>();
  const [uncertain, setUncertain] = useState<{
    client: typeof client;
    input: StudioCaptureRequest;
    stop: boolean;
  }>();
  const [current, setCurrent] = useState<StudioProject>();
  const [step, setStep] = useState<StudioStep>(initialQuick ? "record" : "recent");
  const [paths, setPaths] = useState({ screen: "", camera: "", mic: "", system: "", subtitles: "" });
  const [moreTracks, setMoreTracks] = useState(false);
  const [assetState, setAssetState] = useState<"loading" | "ready" | "error">("loading");
  const [assets, setAssets] = useState<StudioAsset[]>([]);
  const [assetTarget, setAssetTarget] = useState<"screen" | "camera" | "mic" | "system" | "subtitles">("screen");
  const [name, setName] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [localUpload, setPending] = useState<Upload>();
  const [chunkCapable, setChunkCapable] = useState(false);
  const [singleFile, setSingleFile] = useState(false);
  const [cameraProgress, setCameraProgress] = useState(emptyProgress);
  const [pauseSession, setPauseSession] = useState<string>();
  const transfer = useRef<{ id: string; uploader: CameraUpload } | null>(null);
  const chunkPending = !!current?.cameraUpload && current.status !== "recording";
  const lastTake = current?.takes.at(-1);
  const legacyRecovery =
    current &&
    !current.cameraUpload &&
    !current.pendingRecording &&
    current.status !== "recording" &&
    caps?.cameraChunks &&
    lastTake &&
    !lastTake.camera &&
    current.warnings.includes("studio_camera_pending");
  const legacy =
    localUpload ?? (legacyRecovery && current && lastTake ? { project: current, take: lastTake.id } : undefined);
  const pending = !!legacy || chunkPending;
  const owned = useRef<string | null>(null);
  const detachedCamera = useRef<Promise<CameraFile> | undefined>(undefined);
  const closing = useRef(false);
  const [windowSelected, setWindowSelected] = useState(false);
  const [capture, setCapture] = useState<StudioCapture>();
  const resumeButton = useRef<HTMLButtonElement>(null);
  const [hidden, setHidden] = useState(false);
  const [fps, setFps] = useState<StudioCapture["fps"]>(30);
  const [hasCamera, setHasCamera] = useState(false);
  const [cameraId, setCameraId] = useState("");
  const [resolution, setResolution] = useState(1080);
  const retryCamera = useRef<{ id: string; height: number } | null>(null);
  const onCameraLost = useRef(() => {});
  const [camera] = useState(() => new CameraTrack(() => onCameraLost.current()));
  const device = hasCamera ? camera.device : undefined;
  const cameras = useCameras(device);
  const busyRef = useRef(false);
  const mounted = useRef(true);
  const live = useRef<StudioProject | undefined>(undefined);
  const workspaceName = useHostTree((s) => s.workspaces.find((w) => w.id === workspace)?.name ?? "");
  const agentOpts = selected ? { agentId: selected.id } : {};
  const active = current?.status === "recording" || current?.status === "paused";
  const claimCapture = useCallback(async () => {
    if ((await recorder()?.claimCapture?.()) === false) throw new Error(t("window.captureOwner"));
    if (!mounted.current) {
      await recorder()?.leave(false);
      return false;
    }
    return true;
  }, [t]);

  const uploadFor = useCallback(
    (project: StudioProject) => {
      const upload = project.cameraUpload;
      if (!upload) throw new Error(t("studio.chunks.invalid"));
      if (transfer.current?.id === upload.uploadId) return transfer.current.uploader;
      setCameraProgress(emptyProgress);
      const uploader = new CameraUpload(
        client,
        workspace,
        project,
        (progress) => {
          if (transfer.current?.id !== upload.uploadId || !mounted.current) return;
          setCameraProgress(progress);
          const liveProject = live.current;
          if (liveProject?.sessionId === upload.sessionId) {
            changed(
              liveProject,
              undefined,
              progress.issue
                ? t(`studio.chunks.${progress.issue}`)
                : t("studio.chunks.camera", {
                    time: `${((progress.confirmation?.recoverableMs ?? 0) / 1000).toLocaleString(locale)}s`,
                  }),
              !!progress.issue,
            );
          }
        },
        () => {
          if (mounted.current && live.current?.sessionId === upload.sessionId) setPauseSession(upload.sessionId);
        },
      );
      transfer.current = { id: upload.uploadId, uploader };
      return uploader;
    },
    [client, workspace, t, locale],
  );

  const apply = useCallback(
    (data: StudioResult, recording?: StudioCapture, background = false) => {
      const p = data.projects[0];
      if (!p) throw new Error(t("err.notFound"));
      const capturing = p.status === "recording" || p.status === "paused";
      const wasLive = live.current?.id === p.id;
      live.current = capturing ? p : undefined;
      if (capturing || wasLive) changed(p, recording);
      if (wasLive && p.status !== "recording" && owned.current === p.id && !busyRef.current) {
        detachedCamera.current ??= camera.finish();
        setHasCamera(false);
      }
      setCaps(data.capabilities);
      setUnconfirmed((id) => (p.id === id ? undefined : id));
      setProjects((list) => [p, ...list.filter((item) => item.id !== p.id)]);
      if (p.status === "processing" && ((background && !data.capabilities.timelineV2) || wasLive)) setMinimized(true);
      if (emptyCancellation(p)) {
        setAgent("");
        setCapture(undefined);
        setCurrent(undefined);
        setStep("recent");
        setExpanded(true);
        setMinimized(false);
      } else setCurrent(p);
      return p;
    },
    [camera, setCaps, t],
  );
  const resolveCamera = useCallback(
    async (p: StudioProject, choice: CameraDecision, reviewed?: StudioCameraConfirmation) => {
      const uploader = uploadFor(p);
      const result = await uploader.finish(p, choice, reviewed);
      const data = await client.studio(workspace, { action: "get", id: p.id });
      const refreshed = apply(data);
      if (refreshed.version < result.version || refreshed.cameraUpload?.uploadId === p.cameraUpload?.uploadId)
        throw new Error(t("studio.studio_camera_pending"));
      transfer.current = null;
      detachedCamera.current = undefined;
      return result.state === "complete" && refreshed.version === result.version;
    },
    [uploadFor, client, workspace, apply, t],
  );
  const upload = useCallback(
    async (u: Upload, confirmed?: StudioResult) => {
      if (!u.file.blob.size) throw new Error(t("studio.cameraLost"));
      const result =
        confirmed ?? (await client.studioCamera(workspace, u.project.id, u.take, u.file.blob, u.file.offsetMs));
      setPending(undefined);
      const attached = apply(result);
      if (u.analyze && !studioAudioBlocksAnalysis(attached))
        apply(await client.studio(workspace, u.analyze), undefined, true);
    },
    [client, workspace, t, apply],
  );
  const finish = useCallback(
    async (p: StudioProject, pause: boolean, autoEdit: boolean, agentId?: string) => {
      const recording = detachedCamera.current ?? camera.finish();
      detachedCamera.current = recording;
      setHasCamera(false);
      const options = agentId ? { agentId } : {};
      const session = caps?.captureOperations && p.sessionId ? { sessionId: p.sessionId } : {};
      const data = await client
        .studio(
          workspace,
          pause
            ? { action: "pause", id: p.id, ...session }
            : { action: "stop", id: p.id, autoEdit: autoEdit && !recording, ...options, ...session },
        )
        .catch(async (err) => {
          // A failed response does not imply that the driver is still recording.
          // Reconcile before asking for retry, retaining the precise camera blob.
          const recovery = await client.studio(workspace, { action: "get", id: p.id });
          const outcome = recovery.projects[0];
          if (!outcome || outcome.status === p.status || (outcome.status === "failed" && !outcome.cameraUpload))
            throw err;
          return recovery;
        });
      const saved = apply(data);
      if (saved.cameraUpload) {
        await recording;
        detachedCamera.current = undefined;
        if (saved.status === "recording" || saved.takes.length < saved.cameraUpload.segment)
          throw new Error(t("studio.studio_camera_pending"));
        const complete = await resolveCamera(saved, "complete");
        if (complete && autoEdit && !pause && saved.status === "ready" && !studioAudioBlocksAnalysis(saved))
          apply(await client.studio(workspace, { action: "analyze", id: p.id, ...options }), undefined, true);
        return;
      }
      if (!recording) return;
      const take = saved.takes.at(-1);
      if (!take || p.takes.some((item) => item.id === take.id)) throw new Error(t("studio.cameraLost"));
      const u: Upload = {
        file: await recording,
        project: saved,
        take: take.id,
        analyze: autoEdit && !pause ? { action: "analyze", id: p.id, ...options } : undefined,
      };
      setPending(u);
      detachedCamera.current = undefined;
      await upload(u);
    },
    [camera, client, workspace, apply, upload, t, resolveCamera, caps?.captureOperations],
  );
  const retryUpload = (u: Upload) =>
    void run(async () => {
      const result = await client.studio(workspace, { action: "get", id: u.project.id });
      const already = result.projects[0]?.takes.some((take) => take.id === u.take && take.camera);
      await upload(u, already ? result : undefined);
    });
  const keepScreen = async (u: Pick<Upload, "project" | "take">) => {
    if (
      (localUpload?.file.blob.size || !localUpload) &&
      !(await api.overlays.confirm({
        title: t("studio.keepScreen"),
        body: t("studio.chunks.drop", { take: u.project.takes.length }),
        ok: t("studio.keepScreen"),
        danger: true,
      }))
    )
      return;
    if (!mounted.current) return;
    void run(async () => {
      if (caps?.cameraChunks && client.studioCameraChunks) {
        const check = await client.studio(workspace, { action: "get", id: u.project.id });
        const p = check.projects[0];
        if (p?.takes.at(-1)?.id !== u.take || !p) throw new Error(t("studio.cameraLost"));
        if (p.warnings.includes("studio_camera_pending")) {
          await client.studioCameraChunks(workspace, {
            action: "discard",
            id: p.id,
            version: p.version,
            takeId: u.take,
          });
          apply(await client.studio(workspace, { action: "get", id: p.id }));
        } else apply(check);
        setPending(undefined);
        return;
      }
      // The Host cannot resume a take with a missing camera. Finalize the
      // paused project first and retain the local file if that request fails.
      if (u.project.status === "paused") {
        const result = await client.studio(workspace, { action: "stop", id: u.project.id, autoEdit: false });
        apply(result);
      }
      setPending(undefined);
    });
  };
  const onExit = useRef(() => {});
  onExit.current = () => {
    const p = live.current;
    if (
      p &&
      !(p.status === "paused" && p.cameraUpload) &&
      owned.current === p.id &&
      !busyRef.current &&
      !closing.current
    ) {
      closing.current = true;
      void finish(p, false, false).catch((err) => api.overlays.toast(studioError(err, t), { kind: "err" }));
    } else camera.release();
  };
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      onExit.current();
      if (!live.current && !busyRef.current)
        void recorder()
          ?.leave(false)
          .catch(() => {});
    };
  }, []);
  const run = useCallback(
    async (fn: () => Promise<unknown>) => {
      if (busyRef.current) return;
      busyRef.current = true;
      retryCamera.current = null;
      setBusy(true);
      setError("");
      try {
        await fn();
      } catch (err) {
        const detail = studioError(err, t);
        setError(detail);
        if (!mounted.current) api.overlays.toast(detail, { kind: "err" });
      } finally {
        busyRef.current = false;
        setBusy(false);
        if (!mounted.current) onExit.current();
      }
    },
    [api, t],
  );
  useEffect(() => {
    if (!current || current.status === "recording" || busy || !caps?.cameraChunks) return;
    void releaseConfirmedCameraCaches(current).catch(() => {});
  }, [current, caps?.cameraChunks, busy]);
  useEffect(() => {
    if (!current?.cameraUpload || busy || (!chunkPending && owned.current === current.id)) return;
    let stale = false;
    void (async () => {
      const ack = await uploadFor(current).inspect();
      if (!stale && ["complete", "prefix", "cancelled"].includes(ack.state)) {
        const result = await client.studio(workspace, { action: "get", id: current.id });
        if (!stale) apply(result);
      }
    })().catch((err) => {
      if (!stale) setError(studioError(err, t));
    });
    return () => {
      stale = true;
    };
  }, [chunkPending, current, client, workspace, uploadFor, busy, apply, t]);

  const cameraDecision = (choice: CameraDecision) => {
    if (!current?.cameraUpload || busyRef.current) return;
    const project = current;
    const upload = current.cameraUpload;
    void run(async () => {
      const data = await client.studio(workspace, { action: "get", id: project.id });
      const latest = data.projects[0];
      if (
        !latest ||
        latest.cameraUpload?.uploadId !== project.cameraUpload?.uploadId ||
        latest.version !== project.version ||
        (choice === "abandon"
          ? !data.capabilities.cameraAbandon || latest.takes.length >= upload.segment
          : latest.takes.length < upload.segment)
      ) {
        apply(data);
        return;
      }
      await resolveCamera(latest, choice, cameraProgress.confirmation);
      if (choice === "abandon" && !latest.takes.length)
        api.overlays.toast(t("studio.chunks.abandoned"), { kind: "ok" });
    });
  };

  const [staleRevision, setStaleRevision] = useState<{ id: string; version: number }>();
  async function reconcileConflict(id: string, version: number, error: unknown) {
    if (!error || typeof error !== "object" || !("code" in error) || error.code !== "studio_version_conflict")
      return false;
    setStaleRevision({ id, version });
    const latest = await client.studio(workspace, { action: "get", id }).catch(() => undefined);
    const project = latest?.projects[0];
    if (!latest || !project || project.id !== id || project.version === version) return false;
    const conflict = recoverDraft(api.host, JSON.stringify([workspace, id]), project)?.conflict;
    apply(latest);
    return !!conflict;
  }
  const request = (input: StudioRequest) =>
    run(async () => {
      if ((input.action === "save" || input.action === "render") && caps?.timelineV2 && current?.id === input.id) {
        const operationId = crypto.randomUUID();
        const unlock = breaksLock(current.timeline, input.timeline);
        const reduced = studioProtectionReduced(current.timeline, input.timeline);
        const reviewed = unlock || reduced;
        if (!studioRequestFits({ ...input, operationId, ...(reviewed ? { reviewId: operationId } : {}) })) {
          setError(t("studio.effects.tooLarge"));
          return;
        }
        if (
          studioNeedsUpgrade(input.timeline) &&
          !studioNeedsUpgrade(current.timeline) &&
          !(await api.overlays.confirm({
            title: t("studio.effects.upgrade"),
            body: t("studio.effects.upgradeInfo"),
            ok: t("studio.effects.upgrade"),
          }))
        )
          return;
        if (reviewed) {
          if (
            unlock &&
            !(await api.overlays.confirm({
              title: t("studio.effects.unlockTitle"),
              body: t("studio.effects.unlockInfo"),
              ok: t("studio.effects.unlockOK"),
              danger: true,
            }))
          )
            return;
          if (
            reduced &&
            !(await api.overlays.confirm({
              title: t("studio.effects.reviewTitle"),
              body: t("studio.effects.reviewInfo"),
              ok: t("studio.effects.reviewOK"),
              danger: true,
            }))
          )
            return;
          if (!mounted.current) return;
          const check = await client
            .studio(workspace, {
              action: "reviewEdit",
              id: current.id,
              version: input.version,
              timeline: input.timeline,
              ...(unlock ? { unlock: true } : {}),
            })
            .catch(async (error: unknown) => {
              if (await reconcileConflict(current.id, current.version, error)) return undefined;
              throw error;
            });
          if (!check) return;
          if (!check.reviewId) {
            setError(t("studio.invalid"));
            return;
          }
          input = { ...input, reviewId: check.reviewId };
        }
        if (!mounted.current) return;
        input = { ...input, operationId };
      }
      const data = await client.studio(workspace, input).catch(async (error) => {
        const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
        // The SDK already checked the original operation after an ambiguous
        // response. Only a version conflict calls for a new project snapshot.
        if (
          (input.action === "reviewMarkers" ||
            ((input.action === "save" || input.action === "render") && input.operationId)) &&
          code === "studio_version_conflict"
        ) {
          if (await reconcileConflict(input.id, input.version, error)) return undefined;
        }
        if (
          (input.action === "render" || input.action === "save" || input.action === "reviewMarkers") &&
          !code.startsWith("studio_")
        ) {
          setUnconfirmed(input.id);
          setError(t("err.outcomeUnknown"));
          return undefined;
        }
        throw error;
      });
      if (!data) return;
      const project = data.projects[0];
      if (project && (project.status === "recording" || project.status === "paused") && !(await claimCapture())) return;
      return apply(data, undefined, input.action !== "get");
    });
  const [reload, setReload] = useState(0);
  const home = !current && step === "recent";
  const shelfVisible = home && !minimized;
  const listed = useRef<{ client: typeof client; workspace: string } | null>(null);
  // Abort the shelf read in the same commit that reveals the editor. A late
  // response can otherwise replace project cards or capabilities before cleanup.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry explicitly invalidates the project list.
  useLayoutEffect(() => {
    // Other clients can import, record or render while this editor is open.
    // Refresh cached cards on return, but only restore a session on first load.
    const opening = listed.current?.client !== client || listed.current.workspace !== workspace;
    // A list cannot establish which capture a lost response belonged to.
    if (uncertain || (!opening && !shelfVisible)) return;
    const ac = new AbortController();
    setError("");
    // Let an immediate unmount cancel the read before it reaches the Host.
    void Promise.resolve()
      .then(() => (ac.signal.aborted ? undefined : client.studio(workspace, { action: "list" }, ac.signal)))
      .then(async (data) => {
        if (!data || ac.signal.aborted || busyRef.current || live.current) return;
        const liveProjects = data.projects.filter((p) => p.status === "recording" || p.status === "paused");
        const found = opening
          ? (data.projects.find((p) => p.id === initialId) ??
            (liveProjects.length === 1 && !liveProjects[0]?.lastOperation ? liveProjects[0] : undefined))
          : undefined;
        if (found && (found.status === "recording" || found.status === "paused")) {
          if (!(await claimCapture()) || ac.signal.aborted) return;
        }
        listed.current = { client, workspace };
        setProjects(data.projects);
        if (data.capabilities.cameraChunks) {
          for (const item of data.projects.filter(emptyCancellation))
            void releaseConfirmedCameraCaches(item).catch(() => {});
        }
        setCaps(data.capabilities);
        if (found) apply({ ...data, projects: [found] });
        if (opening && initialQuick && (found || liveProjects.length || !data.capabilities.recording)) {
          setExpanded(true);
          setStep("recent");
          if (!found)
            void recorder()
              ?.leave(true)
              .catch((err) => setError(studioError(err, t)));
        }
      })
      .catch((err) => {
        if (!ac.signal.aborted && !busyRef.current && !live.current) setError(studioError(err, t));
      });
    return () => ac.abort();
  }, [client, workspace, initialId, apply, t, reload, initialQuick, claimCapture, setCaps, shelfVisible]);
  // Opening the shelf or native picker never needs an asset-library read.
  useEffect(() => {
    if (!caps || current || step !== "import") return;
    const ac = new AbortController();
    setAssetState("loading");
    void client
      .studioAssets(workspace, ac.signal)
      .then((items) => {
        if (!ac.signal.aborted) {
          setAssets(items);
          setAssetState("ready");
        }
      })
      .catch(() => {
        if (!ac.signal.aborted) setAssetState("error");
      });
    return () => ac.abort();
  }, [caps, client, current, step, workspace]);
  // While Projects stays open, poll only cards with unfinished jobs.
  useEffect(() => {
    if (!shelfVisible || busy || error) return;
    const jobs = projects.filter((p) => p.status === "processing" || p.progress === "codex");
    if (!jobs.length) return;
    const ac = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const updates = new Map<string, StudioProject>();
        for (const job of jobs) {
          const result = await client.studio(workspace, { action: "get", id: job.id }, ac.signal);
          if (ac.signal.aborted) return;
          if (result.projects[0]) updates.set(job.id, result.projects[0]);
        }
        setProjects((list) => list.map((p) => updates.get(p.id) ?? p));
      } catch (err) {
        if (!ac.signal.aborted) setError(studioError(err, t));
      }
    }, 3200);
    return () => {
      window.clearTimeout(timer);
      ac.abort();
    };
  }, [busy, client, error, projects, shelfVisible, t, workspace]);
  // Desktop controls can act even while another application is frontmost.
  const [refresh, setRefresh] = useState(0);
  // The connection can return as soon as the unconfirmed state is visible.
  // Subscribe before paint so that first online event triggers a status read.
  useLayoutEffect(() => {
    if (!current || !error || busy || (current.status !== "processing" && unconfirmed !== current.id)) return;
    const reconnect = () => {
      void run(async () => {
        const data = await client.studio(workspace, { action: "get", id: current.id });
        apply(data);
      });
    };
    window.addEventListener("online", reconnect);
    return () => window.removeEventListener("online", reconnect);
  }, [client, current, error, busy, run, apply, unconfirmed, workspace]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Retry restarts polling after network failure.
  useEffect(() => {
    if (uncertain || !current || (current.status !== "processing" && current.progress !== "codex" && !active) || busy)
      return;
    const ac = new AbortController();
    const id = window.setTimeout(() => {
      void client
        .studio(workspace, { action: "get", id: current.id }, ac.signal)
        .then((data) => {
          if (!ac.signal.aborted && !busyRef.current) {
            const next = data.projects[0];
            if (
              next &&
              next.status === current.status &&
              next.updatedAt === current.updatedAt &&
              next.warnings.includes("studio_storage_low") === current.warnings.includes("studio_storage_low")
            ) {
              setCaps(data.capabilities);
              setRefresh((v) => v + 1);
            } else apply(data);
          }
        })
        .catch((err) => {
          if (!ac.signal.aborted) setError(studioError(err, t));
        });
    }, 1600);
    return () => {
      window.clearTimeout(id);
      ac.abort();
    };
  }, [current, client, workspace, apply, t, busy, refresh, active, setCaps, uncertain]);
  useEffect(() => {
    const hide = () => {
      if (camera.ready) {
        camera.preview(false);
        setHidden(true);
      }
    };
    window.addEventListener("ramulus:studio-preview-hide", hide);
    return () => window.removeEventListener("ramulus:studio-preview-hide", hide);
  }, [camera]);
  useEffect(() => {
    const toggle = () => {
      if (camera.ready && caps?.cameraCutout && !busyRef.current && !active) setCutout((on) => !on);
    };
    window.addEventListener("ramulus:studio-cutout", toggle);
    camera.portrait = cutout && !!caps?.cameraCutout;
    if (hasCamera && !hidden) recorder()?.portrait?.(cutout, !!caps?.cameraCutout && !active && !busy);
    return () => window.removeEventListener("ramulus:studio-cutout", toggle);
  }, [camera, hasCamera, hidden, cutout, caps?.cameraCutout, active, busy]);
  const togglePreview = () => {
    if (!camera.ready) return;
    camera.preview(!camera.previewVisible);
    setHidden(!camera.previewVisible);
  };
  async function openCamera(id: string, height: number, rate = fps) {
    if (!(await claimCapture())) return false;
    try {
      if (!(await camera.open(id, height, !hidden, rate))) return false;
      if (!mounted.current || !camera.ready) return false;
      const chunks =
        !!caps?.cameraChunks &&
        !!client.studioCameraChunks &&
        (await cameraCacheReady(studioCameraLimits.offlineBytes)) &&
        (await camera.supportsChunks());
      if (!mounted.current || !camera.ready) return false;
      setChunkCapable(chunks);
      setCameraId(camera.device?.id ?? id);
      setResolution(height);
      setHasCamera(true);
      return true;
    } catch {
      retryCamera.current = { id, height };
      throw new Error(t(camera.ready ? "studio.device.switchFailed" : "studio.cameraLost"));
    }
  }
  const confirmControls = useCallback(
    async (input: StudioCaptureRequest, project: StudioProject) => {
      const lookup = studioCaptureLookup(input);
      const session = project.sessionId;
      if (!input.guardControls || !lookup || !session) return;
      const current = () => mounted.current && live.current?.sessionId === session;
      // apply() sent studio:state first. Only Desktop can attest that it
      // installed the exact session's loss handler. SDK recovery reads alone
      // must never let a headless recorder continue.
      for (let attempt = 0; attempt < 2 && current(); attempt++) {
        try {
          if (!(await recorder()?.ownsCapture?.(project.id, session)) || !current()) break;
          const reply = await client.studio(workspace, { ...lookup, confirmSessionId: session });
          if (studioCaptureMatches(reply, workspace, input) && reply.projects[0]?.sessionId === session) return;
        } catch {
          // Retrying this confirmation cannot start or extend a recording.
        }
      }
      if (current()) setError(t("studio.capture.controlsLost"));
    },
    [client, workspace, t],
  );
  const launch = (next: StudioCapture) =>
    run(async () => {
      if (uncertain) return;
      // Recheck the display geometry before resuming a region recording.
      if (next.region && current?.status === "paused") {
        const target = (await client.computer.listTargets({})).find((item) => item.id === next.targetId);
        if (!next.inputSource || !target || !studioInputMatches(next.inputSource, target)) {
          setExpanded(true);
          setMinimized(false);
          await recorder()
            ?.conceal(true)
            .catch(() => {});
          throw new Error(t("studio.region.changed"));
        }
      }
      if (!next.camera) release();
      if (next.camera && !camera.ready) {
        // Only a paused take can legitimately start without an open camera.
        if (current?.status !== "paused") throw new Error(t("studio.cameraLost"));
        if (!(await openCamera(cameraId, resolution, next.fps))) return;
      }
      if (next.camera) await camera.setFrameRate(next.fps);
      const chunks = next.camera && chunkCapable && !singleFile && !!caps?.cameraChunks;
      if (chunks && (!(await camera.supportsChunks()) || !(await cameraCacheReady(studioCameraLimits.offlineBytes)))) {
        setChunkCapable(false);
        throw new Error(t("studio.chunks.legacy"));
      }
      // ScreenCaptureKit needs the current preview's native window ID on every take.
      // Never reuse a previous take's ID after a pause or device switch.
      const {
        cameraWindowId: _previousWindow,
        notesWindowId: _oldNotes,
        controlsWindowId: _oldControls,
        cameraCutout: _oldCutout,
        cameraChunks: _oldChunks,
        ...fresh
      } = next;
      next = next.camera && caps?.cameraCutout && cutout ? { ...fresh, cameraCutout: true } : fresh;
      if (chunks) next = { ...next, cameraChunks: true };
      if (!next.targetId.startsWith("window:")) {
        const notesWindowId = await recorder()?.notesId?.(!!caps?.region);
        if (notesWindowId) next = { ...next, notesWindowId };
      }
      if (next.camera && !next.targetId.startsWith("window:") && camera.previewVisible) {
        const id = caps?.region
          ? await recorder()
              ?.previewId?.()
              .catch(() => null)
          : null;
        if (id) next = { ...next, cameraWindowId: id };
        else {
          camera.preview(false);
          setHidden(true);
        }
      }
      const operation = caps?.captureOperations
        ? {
            operationId: crypto.randomUUID(),
            ...(caps.captureControlGuard && recorder()?.ownsCapture ? { guardControls: true as const } : {}),
          }
        : {};
      const input: StudioCaptureRequest =
        current?.status === "paused"
          ? {
              action: "resume",
              id: current.id,
              capture: next,
              ...operation,
              ...(caps?.captureOperations ? { version: current.version } : {}),
            }
          : {
              action: "start",
              ...operation,
              capture: next,
              title:
                name.trim() ||
                [workspaceName, new Date().toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" })]
                  .filter(Boolean)
                  .join(" · ")
                  .slice(-160),
              ...agentOpts,
            };
      if (!expanded) await recorder()?.conceal();
      if (!mounted.current) return;
      if (next.camera && !camera.ready) throw new Error(t("studio.cameraLost"));
      if (!(await claimCapture())) return;
      const bridge = recorder();
      if (!next.targetId.startsWith("window:")) {
        const id = caps?.controlsExclusion ? await bridge?.controlsId?.().catch(() => null) : null;
        if (id) next = { ...next, controlsWindowId: id };
        // A paused toolbar can be on the target display. Dismiss it before
        // resuming if this Host cannot exclude the current native window.
        else if (current?.status === "paused") await bridge?.cancelControls?.();
      }
      // The preview can end while the native toolbar is being resolved.
      // Recheck after the last await, before dispatching any screen request.
      if (!mounted.current || (next.camera && !camera.ready)) {
        if (next.controlsWindowId && current?.status !== "paused") await bridge?.cancelControls?.().catch(() => {});
        if (!mounted.current) return;
        throw new Error(t("studio.cameraLost"));
      }
      if (next.camera && caps?.cameraMp4 && !chunks) camera.prepare();
      // Keep the original display geometry locally even on a strict legacy Host.
      const { inputSource: _source, ...legacyCapture } = next;
      input.capture =
        !caps?.captureOperations && caps?.separateCursorTargets === undefined && !caps?.shortcutHints
          ? legacyCapture
          : next;
      if (current?.status === "paused") finishingAfter.current = { id: current.id };
      let result: StudioResult;
      try {
        result = await client.studio(workspace, input);
        if (input.operationId && !studioCaptureMatches(result, workspace, input)) throw new Error("outcome_unknown");
      } catch (err) {
        camera.cancelPreparation();
        const rejected =
          err &&
          typeof err === "object" &&
          "status" in err &&
          [400, 401, 403, 404, 409, 413, 422, 429].includes(Number(err.status));
        if (rejected) {
          if (next.controlsWindowId && current?.status !== "paused") await bridge?.cancelControls?.().catch(() => {});
          throw err;
        }
        // The screen may be live. Preserve the controls and the exact lookup,
        // but never open a camera later on the strength of a delayed read.
        release();
        owned.current = null;
        setUncertain({ client, input, stop: !!input.operationId && !!finishingAfter.current?.action });
        finishingAfter.current = null;
        setExpanded(true);
        setMinimized(false);
        await bridge?.conceal(true).catch(() => {});
        return;
      }
      if (result.projects[0]?.status !== "recording") {
        release();
        apply(result);
        return;
      }
      setCapture(next);
      detachedCamera.current = undefined;
      setCameraProgress(emptyProgress);
      const p = apply(result, next);
      void confirmControls(input, p);
      finishingAfter.current ??= { id: p.id };
      owned.current = p.id;
      if (bridge?.prepare) {
        // Only show the Workbench fallback if native controls may be unavailable.
        const fallback = !next.targetId.startsWith("window:") && !next.controlsWindowId;
        setExpanded(fallback);
        setMinimized(fallback);
      }
      if (next.camera && mounted.current) {
        try {
          if (chunks && !p.cameraUpload) throw new Error(t("studio.chunks.legacy"));
          await camera.start(
            Math.max(0, Date.now() - (p.captureStartedAt ?? p.updatedAt)),
            result.capabilities.cameraMp4,
            p.cameraUpload ? uploadFor(p) : undefined,
          );
        } catch {
          setSingleFile(true);
          await finish(p, false, false);
          throw new Error(t("studio.cameraLost"));
        }
      }
    });
  // Retry reads only. A requested stop is consumed once, after the Host has
  // proved the original request and the exact live session is known.
  useEffect(() => {
    if (!uncertain || busy || client !== uncertain.client) return;
    const { input, stop } = uncertain;
    const lookup = studioCaptureLookup(input);
    if (!lookup) return;
    const ac = new AbortController();
    let timer: number;
    const check = async () => {
      const result = await client.studio(workspace, lookup, ac.signal).catch(() => undefined);
      if (ac.signal.aborted || busyRef.current) return;
      if (!result || !studioCaptureMatches(result, workspace, input)) {
        timer = window.setTimeout(check, 3000);
        return;
      }
      void run(async () => {
        setUncertain(undefined);
        const recovered = { ...input.capture, camera: false };
        setCapture(recovered);
        const p = apply(result, recovered);
        if (p.status !== "recording") return;
        owned.current = p.id;
        if (stop) await finish(p, false, false);
        else {
          void confirmControls(input, p);
          if (input.capture.camera) setError(t("studio.cameraLost"));
        }
      });
    };
    void check();
    return () => {
      ac.abort();
      window.clearTimeout(timer);
    };
  }, [uncertain, busy, client, workspace, run, apply, finish, confirmControls, t]);
  const inspectProjects = () =>
    void run(async () => {
      const data = await client.studio(workspace, { action: "list" });
      // The operator must choose the actual project on a legacy Host.
      setProjects(data.projects);
      setCaps(data.capabilities);
      live.current = undefined;
      setCurrent(undefined);
      setCapture(undefined);
      setUncertain(undefined);
      setStep("recent");
    });
  function disableCamera() {
    // Preserve footage up to the end of the camera track, even when the
    // device was unplugged or a screen recording continues without it.
    detachedCamera.current ??= camera.finish();
    retryCamera.current = null;
    setHasCamera(false);
    setCameraId("");
    setHidden(false);
    if (capture?.camera && current && active) {
      const { cameraWindowId: _previousWindow, ...rest } = capture;
      const next = { ...rest, camera: false };
      changed(current, next);
      setCapture(next);
    }
  }
  onCameraLost.current = () => {
    if (live.current?.status === "recording" && transfer.current?.id === live.current.cameraUpload?.uploadId)
      transfer.current?.uploader.deviceLost();
    disableCamera();
    setError(t("studio.cameraLost"));
  };
  // Native controls remain clickable while a marker or a pause is saving.
  // A marker may delay one pause on its original session. The first terminal
  // action supersedes that pause, including a device-loss pause.
  const finishingAfter = useRef<{
    id: string;
    marker?: { sessionId: string | undefined };
    action?: "pause" | "stop" | "save";
  } | null>(null);
  const control = (action: Control) => {
    if (action === "workbench") {
      setExpanded(true);
      setMinimized(false);
      return;
    }
    if (uncertain) {
      if (uncertain.input.operationId && (action === "stop" || action === "save"))
        setUncertain({ ...uncertain, stop: true });
      return;
    }
    if (!active || !current) return;
    if (busyRef.current || pending) {
      const queued = finishingAfter.current;
      if (queued?.id !== current.id || queued.action === "stop" || queued.action === "save") return;
      if (action === "stop" || action === "save" || (action === "pause" && queued.marker)) queued.action = action;
      return;
    }
    if (action === "mark" && current.status === "recording") {
      finishingAfter.current = { id: current.id, marker: { sessionId: current.sessionId } };
      void run(async () => apply(await client.studio(workspace, { action: "mark", id: current.id })));
    }
    if (action === "resume" && current.status === "paused") {
      // Only the current setup owns input consent, readiness and countdown.
      if (expanded && !minimized) resumeButton.current?.click();
      else {
        setExpanded(true);
        setMinimized(false);
        void recorder()
          ?.conceal?.(true)
          .catch((err) => setError(studioError(err, t)));
      }
      return;
    }
    if (action === "restart" && capture)
      void run(async () => {
        await finish(current, false, false);
        if (!mounted.current) return;
        setCurrent(undefined);
        setAgent("");
        owned.current = null;
        setStep("record");
        setExpanded(!canFloat);
        setMinimized(false);
        setHidden(false);
      });
    if (action === "togglePreview" && hasCamera) togglePreview();
    if (action === "disableCamera" && capture?.camera) disableCamera();
    if (action === "stop" || action === "save" || (action === "pause" && current.status === "recording"))
      void run(async () => {
        if (action === "pause") finishingAfter.current = { id: current.id };
        saveAndClose.current = action === "save";
        await finish(current, action === "pause", action === "stop", selected?.id);
      });
  };
  const controlRef = useRef(control);
  controlRef.current = control;
  useEffect(() => {
    // A toolbar event can start a marker after this render but before this
    // effect runs. Leave its queued action for the commit that finishes it.
    if (busy || busyRef.current || pending) return;
    const queued = finishingAfter.current;
    finishingAfter.current = null;
    if (pauseSession) setPauseSession(undefined);
    if (!current || !active) return;
    if (
      queued?.action &&
      queued.id === current.id &&
      (!queued.marker || queued.marker.sessionId === current.sessionId)
    ) {
      controlRef.current(queued.action);
    } else if (pauseSession && current.sessionId === pauseSession && current.status === "recording") {
      controlRef.current("pause");
    }
  }, [busy, pending, current, active, pauseSession]);
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = (e as CustomEvent<{ id: string; action: Control }>).detail;
      if (detail?.id && detail.id === live.current?.id) controlRef.current(detail.action);
    };
    window.addEventListener("ramulus:studio-control", handler);
    return () => window.removeEventListener("ramulus:studio-control", handler);
  }, []);
  function release() {
    retryCamera.current = null;
    camera.release();
    setHasCamera(false);
    setCameraId("");
    setHidden(false);
  }
  function chooseCamera(enabled: boolean) {
    if (!enabled) return release();
    void run(() => openCamera(cameraId, resolution));
  }
  function configureCamera(id: string, height: number) {
    if (busyRef.current || !cameraHeights.some((h) => h === height)) return;
    if (id && !cameras.some((c) => c.id === id)) return;
    if (cameraId === id && resolution === height) return;
    if (!hasCamera) {
      setResolution(height);
      return;
    }
    void run(() => openCamera(id, height));
  }
  const cameraSettings = {
    cameras,
    cameraId,
    resolution,
    cameraLimited: hasCamera && (!caps?.cameraChunks || !chunkCapable || singleFile),
    cameraActual: device?.frameRate
      ? `${device.actual} · ${device.frameRate.toLocaleString(locale, { maximumFractionDigits: 2 })} fps`
      : (device?.actual ?? ""),
    cutout,
    toggleCutout: caps?.cameraCutout ? () => setCutout((on) => !on) : undefined,
    configureCamera,
    previewHidden: hidden,
    togglePreview,
  };
  const selectedAsset = (path: string) => assets.find((asset) => asset.path === path.trim());
  const videoName = selectedAsset(paths.screen)?.name ?? paths.screen.trim().split(/[\\/]/).at(-1);
  const suggestedTitle =
    videoName
      ?.replace(/\.[^.]+$/, "")
      .trim()
      .slice(0, 160) || videoName?.slice(0, 160);
  const importTake = () => {
    const input: StudioRequest = {
      action: "import",
      screen: paths.screen.trim(),
      ...agentOpts,
      title: name.trim() || suggestedTitle,
    };
    for (const k of ["mic", "camera", "system", "subtitles"] as const) if (paths[k].trim()) input[k] = paths[k].trim();
    void request(input);
  };
  const importAssets = (files: FileList) =>
    void run(async () => {
      const imported: StudioAsset[] = [];
      for (const file of Array.from(files)) {
        imported.push(await client.studioImportAsset(workspace, file, file.name));
      }
      const [video] = imported;
      if (assetTarget === "screen" && !paths.screen.trim() && imported.length === 1 && video?.kind === "video") {
        setPaths((current) => (current.screen.trim() ? current : { ...current, screen: video.path }));
      }
      setAssets((currentAssets) => [
        ...imported,
        ...currentAssets.filter((asset) => !imported.some((item) => item.id === asset.id)),
      ]);
    });
  const changePath = (kind: keyof typeof paths, value: string) => {
    setError("");
    setPaths((current) => ({ ...current, [kind]: value }));
  };
  const selectAsset = (asset: StudioAsset) => {
    if (assetTarget !== "screen") setMoreTracks(true);
    changePath(assetTarget, asset.path);
  };
  const deleteAsset = (asset: StudioAsset) =>
    void run(async () => {
      await client.studioDeleteAsset(workspace, asset.id);
      setAssets((currentAssets) => currentAssets.filter((item) => item.id !== asset.id));
      setPaths((current) => {
        const next = { ...current };
        for (const key of Object.keys(next) as (keyof typeof next)[]) {
          if (next[key].trim() === asset.path) next[key] = "";
        }
        return next;
      });
    });
  const setup =
    !uncertain &&
    !!caps &&
    (!current || current.status === "paused") &&
    (step === "record" || current?.status === "paused");
  useEffect(() => {
    if (busy || uncertain || !mounted.current) return;
    if (saveAndClose.current && !active && !pending && !error && current?.status === "ready") {
      saveAndClose.current = false;
      api.overlays.toast(t("file.savedToast", { name: current.title }), { kind: "ok" });
      close();
      return;
    }
    if (!expanded && (pending || (current && (!active || error)) || (error && !caps))) {
      setExpanded(true);
      void recorder()
        ?.leave(true)
        .catch((err) => setError(studioError(err, t)));
    }
  }, [active, api, busy, caps, close, current, error, expanded, pending, t, uncertain]);

  function navigate(next: StudioStep) {
    if (step !== next) {
      release();
      if (expanded && step === "record") void bridge?.leave(false).catch((err) => setError(studioError(err, t)));
      setAgent("");
      setCapture(undefined);
      setError("");
      setStep(next);
    }
    setMinimized(false);
  }
  function showPanel(next?: StudioStep) {
    if (!next) return close();
    // Conceal just the picker. Leaving capture entirely would tear down
    // camera and prompter windows that the detailed controls still own.
    setExpanded(true);
    navigate(next);
    const transition = next === "record" ? bridge?.conceal(true) : bridge?.leave(true);
    void transition?.catch((err) => setError(studioError(err, t)));
  }
  useEffect(() => {
    opened.set(api, (quick) => {
      if (!expanded && quick) void recorder()?.highlight();
      else {
        if (!expanded && !active)
          void recorder()
            ?.conceal(true)
            .catch((err) => setError(studioError(err, t)));
        setExpanded(true);
        setMinimized(false);
      }
    });
    return () => {
      opened.delete(api);
    };
  }, [api, active, expanded, t]);
  const picker = (
    <label className="vs-inline">
      {t("studio.editor")}
      <select className="input" value={selected?.id ?? ""} disabled={busy} onChange={(e) => setAgent(e.target.value)}>
        <option value="">{t("studio.local")}</option>
        {agents.map((a) => (
          <option key={a.id} value={a.id}>
            {a.title}
            {a.id === initialAgent ? t("studio.current") : ""}
          </option>
        ))}
      </select>
      {selected ? <small>{t("studio.permissions")}</small> : null}
    </label>
  );
  const setupFields = (
    <div className="vs-row vs-setup-fields">
      <label className="vs-inline">
        {t("common.name")}
        <input
          className="input"
          value={name}
          placeholder={step === "import" ? suggestedTitle || t("common.optional") : undefined}
          maxLength={160}
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      {picker}
    </div>
  );
  const processing = current?.status === "processing";
  const phase = current ? projectPhase(current, t) : t("studio.title");
  const projectHead = current ? (
    <div
      className="vs-row vs-project-head"
      data-settled={current.status === "complete" || (current.status === "ready" && current.warnings.length === 0)}
    >
      <button
        type="button"
        className="btn ghost"
        disabled={busy || !!pending}
        onClick={() => {
          setCurrent(undefined);
          setAgent("");
          setStep("recent");
          setCapture(undefined);
          setError("");
        }}
      >
        <Icon name="left" />
        {t("studio.recent")}
      </button>
      <strong className="ell" title={current.title}>
        {current.title}
      </strong>
      {!processing || (caps?.timelineV2 && current.timeline.clips.length > 0) ? (
        <span role="status">{phase}</span>
      ) : null}
      {processing && caps?.timelineV2 && current.timeline.clips.length ? (
        <button
          type="button"
          className="btn sm"
          disabled={busy}
          onClick={() =>
            void request({
              action: "cancel",
              id: current.id,
              version: current.version,
              operationId: current.lastOperation?.id,
            })
          }
        >
          {t("common.cancel")}
        </button>
      ) : null}
    </div>
  ) : null;
  const notices = current ? (
    <>
      {current.error ? (
        <div className="vs-alert" role="alert">
          {message(current.error, t)}
          <RecordingCheckpoint project={current} code={current.error} />
        </div>
      ) : null}
      <StudioWarnings project={current} />
      {current.status === "review" && current.progress === "codex" ? <small>{t("studio.codex")}</small> : null}
    </>
  ) : null;
  const compact = minimized;
  const lowSpace = current?.warnings.includes("studio_storage_low");
  const resumeStatus = error || lowSpace || current?.status === "failed" ? "error" : current?.status;
  const resumeText = uncertain
    ? t("studio.capture.check")
    : lowSpace
      ? t("studio.chunks.space")
      : pending
        ? t(busy ? "studio.savingCamera" : "studio.studio_camera_pending")
        : error
          ? t("common.retry")
          : current
            ? phase
            : t(`studio.${step}`);
  const visible = expanded || chunkPending || (pending && !busy);
  const importing = !!caps && !current && step === "import";
  const alert = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (error && visible && !compact) alert.current?.scrollIntoView?.({ block: "center" });
  }, [error, visible, compact]);
  const [opener] = useState(() => document.activeElement);
  useEffect(
    () => () => {
      if (opener instanceof HTMLElement && opener.isConnected && document.activeElement === document.body)
        opener.focus({ preventScroll: true });
    },
    [opener],
  );
  useEffect(() => {
    if (visible && !compact) panel.current?.focus({ preventScroll: true });
    else if (compact && opener instanceof HTMLElement && opener.isConnected && document.activeElement === document.body)
      opener.focus({ preventScroll: true });
  }, [visible, compact, opener]);
  const dismiss = () => {
    if (uncertain) return;
    if (chunkPending && !busy) close();
    else if (active) control("save");
    else if (!pending && !busy) close();
  };
  const minimize = () => setMinimized(true);
  const shelf = home ? projects.filter((p) => !emptyCancellation(p)) : [];
  return (
    <>
      {compact && visible ? (
        <div className="vs-task" data-status={resumeStatus} data-processing={processing || (!!pending && busy)}>
          <button
            type="button"
            className="vs-resume"
            aria-label={`${current?.title || workspaceName} · ${resumeText}`}
            onClick={() => setMinimized(false)}
          >
            <Icon
              name={
                resumeStatus === "error" ? "info" : resumeStatus === "complete" ? "check" : active ? "monitor" : "film"
              }
            />
            <span>
              <b className="ell">{current?.title || workspaceName}</b>
              <span role="status">
                {resumeText} {active && current && !pending ? <Elapsed project={current} /> : null}
              </span>
            </span>
          </button>
          {!uncertain && active && !pending && (current?.status === "recording" || capture) ? (
            <button
              className="ibtn"
              type="button"
              disabled={busy}
              title={t(current?.status === "recording" ? "studio.pause" : "studio.resume")}
              aria-label={t(current?.status === "recording" ? "studio.pause" : "studio.resume")}
              onClick={() => control(current?.status === "recording" ? "pause" : "resume")}
            >
              <Icon name={current?.status === "recording" ? "pause" : "play"} />
            </button>
          ) : null}
          {uncertain?.input.operationId ? (
            <button className="btn primary" type="button" disabled={uncertain.stop} onClick={() => control("save")}>
              {t("studio.capture.stop")}
            </button>
          ) : !uncertain && active && !pending ? (
            <button className="btn primary" type="button" disabled={busy} onClick={() => control("stop")}>
              {t("studio.stop")}
            </button>
          ) : null}
          {!uncertain && !pending ? (
            <button
              type="button"
              className="ibtn"
              disabled={busy}
              aria-label={active ? t("studio.onlySave") : t("common.close")}
              title={active ? t("studio.closeBehavior") : t("common.close")}
              onClick={dismiss}
            >
              <Icon name={active ? "download" : "x"} cls="sm" />
            </button>
          ) : null}
        </div>
      ) : null}
      <div
        className={visible && !compact ? "vs-layer veil centered" : "vs-layer"}
        data-home={home}
        onPointerDown={(e) => {
          if (e.target === e.currentTarget) {
            e.preventDefault();
            minimize();
          }
        }}
        data-lights={lights ? "on" : "off"}
        hidden={!visible || compact}
      >
        <section
          ref={panel}
          tabIndex={-1}
          role="dialog"
          aria-modal={visible && !compact}
          className="dlg wiz studio-dialog"
          aria-label={t("studio.title")}
          onKeyDown={(event) => {
            if (event.key === "Tab") {
              const items = Array.from(
                event.currentTarget.querySelectorAll<HTMLElement>(
                  "button, input, textarea, select, summary, a[href], [tabindex]",
                ),
              ).filter((el) => el.tabIndex >= 0 && !el.matches(":disabled") && el.getClientRects().length);
              const end = event.shiftKey ? items[0] : items.at(-1);
              if (!items.length || event.target === end || event.target === event.currentTarget) {
                event.preventDefault();
                (event.shiftKey ? items.at(-1) : items[0])?.focus();
              }
              return;
            }
            if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            minimize();
          }}
        >
          <div className="dlg-h">
            {!uncertain && caps && !current && !home ? (
              <button
                className="ibtn"
                type="button"
                aria-label={t("studio.recent")}
                title={t("studio.recent")}
                disabled={busy}
                onClick={() => navigate("recent")}
              >
                <Icon name="left" />
              </button>
            ) : null}
            <h3>
              {!current && caps && !home ? (
                t(`studio.${step}`)
              ) : (
                <>
                  <Icon name="film" />
                  {t("studio.title")}
                </>
              )}
              <span className="ell">{workspaceName}</span>
            </h3>
            <button
              className="ibtn"
              type="button"
              title={t("studio.shelf.back")}
              aria-label={t("studio.shelf.back")}
              onClick={minimize}
            >
              <Icon name="minus" cls="sm" />
            </button>
            {!uncertain && !legacy ? (
              <button
                className="ibtn"
                type="button"
                disabled={busy}
                title={active && !pending ? t("studio.closeBehavior") : t("common.close")}
                aria-label={active && !pending ? t("studio.onlySave") : t("common.close")}
                onClick={dismiss}
              >
                <Icon name={active && !pending ? "download" : "x"} cls="sm" />
              </button>
            ) : null}
          </div>
          <div className="dlg-b">
            <div
              className={`vs-studio${current && !pending && !active && (current.status !== "processing" || (caps?.timelineV2 && !!current.timeline.clips.length)) ? " vs-is-editing" : ""}`}
              aria-busy={busy}
            >
              {uncertain ? (
                <div className="vs-stack vs-recovery">
                  <strong role="alert">
                    {t(
                      !uncertain.input.operationId
                        ? "studio.capture.legacy"
                        : uncertain.stop
                          ? "studio.capture.stopping"
                          : "studio.capture.unknown",
                    )}
                  </strong>
                  {error ? <small role="alert">{error}</small> : null}
                  <div className="vs-row">
                    {uncertain.input.operationId ? (
                      <>
                        <button
                          className="btn primary"
                          type="button"
                          disabled={busy || uncertain.stop}
                          onClick={() => control("save")}
                        >
                          {t("studio.capture.stop")}
                        </button>
                        <button
                          className="btn"
                          type="button"
                          disabled={busy}
                          onClick={() => setUncertain({ ...uncertain })}
                        >
                          {t("studio.capture.check")}
                        </button>
                      </>
                    ) : null}
                    {uncertain.stop ? (
                      <button
                        className="btn"
                        type="button"
                        disabled={busy}
                        onClick={() => setUncertain({ ...uncertain, stop: false })}
                      >
                        {t("common.cancel")}
                      </button>
                    ) : (
                      <button className="btn" type="button" disabled={busy} onClick={inspectProjects}>
                        {t("studio.recent")}
                      </button>
                    )}
                  </div>
                </div>
              ) : null}
              {error && !uncertain && !pending && !importing ? (
                <div ref={alert} className="vs-row vs-alert" role="alert">
                  {error}
                  <button
                    className="btn sm"
                    type="button"
                    onClick={() => {
                      setError("");
                      const retry = retryCamera.current;
                      if (retry && setup) void run(() => openCamera(retry.id, retry.height));
                      else if (current?.status === "processing" || current?.progress === "codex")
                        setRefresh((v) => v + 1);
                      else if (current) void request({ action: "get", id: current.id });
                      else setReload((v) => v + 1);
                    }}
                  >
                    {t("common.retry")}
                  </button>
                </div>
              ) : null}
              {!caps && !error ? <SurfacePending variant="inline" /> : null}
              {current?.cameraUpload ? (
                <CameraRecovery
                  project={current}
                  progress={cameraProgress}
                  busy={busy}
                  error={chunkPending ? error : ""}
                  canAbandon={!!caps?.cameraAbandon}
                  onDecision={cameraDecision}
                />
              ) : null}
              {legacy ? (
                <div className="vs-stack vs-recovery">
                  <div className="vs-row">
                    <Icon name="camera" />
                    <strong role="status">{t(busy ? "studio.savingCamera" : "studio.studio_camera_pending")}</strong>
                    <span className="ell">{legacy.project.title}</span>
                  </div>
                  {!busy ? (
                    <>
                      {error ? <small role="alert">{error}</small> : null}
                      <div className="vs-row">
                        {localUpload?.file.blob.size ? (
                          <>
                            <button type="button" className="btn primary" onClick={() => retryUpload(localUpload)}>
                              <Icon name="reload" cls="sm" />
                              {t("common.retry")}
                            </button>
                            <button
                              type="button"
                              className="btn"
                              onClick={() =>
                                void saveMediaFile({
                                  filename: `${localUpload.take}-camera.${localUpload.file.blob.type === "video/mp4" ? "mp4" : "webm"}`,
                                  blob: localUpload.file.blob,
                                  // Use the shared Blob download path. Desktop byte IPC
                                  // caps at 100 MiB and would copy the entire recording.
                                  platform: {},
                                  silentSuccess: true,
                                  overlays: api.overlays,
                                  t,
                                })
                              }
                            >
                              <Icon name="download" cls="sm" />
                              {t("common.download")}
                            </button>
                          </>
                        ) : null}
                        <button type="button" className="btn ghost" onClick={() => void keepScreen(legacy)}>
                          {t("studio.keepScreen")}
                        </button>
                      </div>
                    </>
                  ) : null}
                </div>
              ) : null}
              {!uncertain && caps && !current && expanded ? (
                <WizardStep stepKey={step}>
                  {step === "recent" ? (
                    <>
                      <div className="vs-launch">
                        {caps.recording ? (
                          <button
                            type="button"
                            className="btn primary"
                            disabled={busy}
                            onClick={() => {
                              navigate("record");
                              if (canFloat) setExpanded(false);
                            }}
                          >
                            <Icon name="monitor" />
                            {t("studio.record")}
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className={caps.recording ? "btn" : "btn primary"}
                          disabled={busy}
                          onClick={() => navigate("import")}
                        >
                          <Icon name="importData" />
                          {t("studio.importVideo")}
                        </button>
                      </div>
                      {!caps.recording ? <small className="vs-capability">{t("studio.unavailable")}</small> : null}
                      {shelf.length ? (
                        <h4 className="vs-recent">
                          {t("studio.recent")} <span>{shelf.length.toLocaleString(locale)}</span>
                        </h4>
                      ) : null}
                      <ProjectShelf
                        workspace={workspace}
                        projects={shelf}
                        busy={busy}
                        open={(id) => void request({ action: "get", id })}
                      />
                    </>
                  ) : step === "import" ? (
                    <div className="vs-stack vs-import">
                      <StudioAssetShelf
                        workspace={workspace}
                        assets={assets}
                        busy={busy || assetState === "loading"}
                        state={assetState}
                        target={assetTarget}
                        selectedPath={paths[assetTarget].trim()}
                        onTargetChange={setAssetTarget}
                        onImport={importAssets}
                        onSelect={selectAsset}
                        onDelete={deleteAsset}
                      />
                      <SourceInput
                        workspace={workspace}
                        kind="screen"
                        value={paths.screen}
                        assetName={selectedAsset(paths.screen)?.name}
                        shownInShelf={assetTarget === "screen"}
                        change={(value) => changePath("screen", value)}
                      />
                      {error ? (
                        <div ref={alert} className="vs-alert" role="alert">
                          {error}
                        </div>
                      ) : null}
                      <Disclosure
                        summary={t("studio.tracks")}
                        variant="section"
                        open={moreTracks}
                        onToggle={setMoreTracks}
                        bodyClassName="vs-stack"
                      >
                        {(["mic", "camera", "system", "subtitles"] as const).map((k) => (
                          <SourceInput
                            key={k}
                            workspace={workspace}
                            kind={k}
                            value={paths[k]}
                            assetName={selectedAsset(paths[k])?.name}
                            change={(value) => changePath(k, value)}
                          />
                        ))}
                      </Disclosure>
                      {setupFields}
                      <div className="vs-row vs-import-foot">
                        <button
                          type="button"
                          className="btn primary"
                          disabled={busy || !paths.screen.trim()}
                          onClick={importTake}
                        >
                          {t(selected ? "studio.import" : "studio.openEditor")}
                          <Icon name="chev" cls="sm" />
                        </button>
                      </div>
                    </div>
                  ) : (
                    setupFields
                  )}
                </WizardStep>
              ) : null}
              {!uncertain && current && active && expanded && !pending ? (
                <div className="vs-stack">
                  {lowSpace ? (
                    <div className="vs-alert" role="alert">
                      {t("studio.chunks.space")}
                    </div>
                  ) : null}
                  <div className="vs-row">
                    <strong>{t(`studio.${current.status}`)}</strong>
                    <Elapsed project={current} />
                    <span className="ell">{current.title}</span>
                    {hasCamera && !setup && capture ? (
                      <button type="button" disabled={busy} className="btn" onClick={disableCamera}>
                        <Icon name="camera" />
                        {t("studio.device.off")}
                      </button>
                    ) : null}
                    {hasCamera && !setup ? (
                      <button type="button" className="btn" onClick={togglePreview}>
                        {t(hidden ? "studio.showPreview" : "studio.hidePreview")}
                      </button>
                    ) : null}
                  </div>
                  <div className="vs-row">
                    {current.status === "recording" ? (
                      <>
                        <button className="btn" type="button" disabled={busy} onClick={() => control("pause")}>
                          <Icon name="pause" />
                          {t("studio.pause")}
                        </button>
                        <button className="btn" type="button" disabled={busy} onClick={() => control("mark")}>
                          <Icon name="mark" />
                          {t("studio.mark")} {current.markers.length}
                        </button>
                      </>
                    ) : null}
                    <button className="btn" type="button" disabled={busy || !!pending} onClick={() => control("save")}>
                      {t("studio.onlySave")}
                    </button>
                    <button
                      className="btn primary"
                      type="button"
                      disabled={busy || !!pending}
                      onClick={() => control("stop")}
                    >
                      <Icon name="stop" />
                      {t("studio.stop")}
                    </button>
                  </div>
                  {current.status === "paused" && current.warnings.includes("studio_system_audio_gap") ? (
                    <small role="status">{t("studio.mix.systemGap")}</small>
                  ) : null}
                  {owned.current === current.id ? <small>{t("studio.closeBehavior")}</small> : null}
                </div>
              ) : null}
              {!uncertain && !pending && (setup || active) ? (
                <StudioNotes
                  active={current?.status === "recording"}
                  disabled={setup ? !windowSelected : !capture?.targetId.startsWith("window:")}
                />
              ) : null}
              {caps && setup && !pending && (!active || expanded) ? (
                <CaptureSetup
                  caps={caps}
                  previous={capture}
                  resumeButton={resumeButton}
                  refreshCapabilities={() =>
                    void run(async () => {
                      const { capabilities } = await client.studio(workspace, { action: "list" });
                      if (mounted.current) setCaps(capabilities);
                    })
                  }
                  suspended={compact}
                  fps={fps}
                  setFps={(rate) => {
                    if (busyRef.current || fps === rate) return;
                    setFps(rate);
                    if (camera.ready)
                      void run(async () => {
                        await camera.setFrameRate(rate);
                        if (
                          caps.cameraChunks &&
                          client.studioCameraChunks &&
                          (await cameraCacheReady(studioCameraLimits.offlineBytes))
                        )
                          setChunkCapable(await camera.supportsChunks());
                      });
                  }}
                  cameraSettings={
                    expanded && hasCamera ? (
                      <>
                        <CameraSettings {...cameraSettings} />
                        {cameraSettings.cameraLimited ? <small role="status">{t("studio.chunks.legacy")}</small> : null}
                        {caps?.cameraChunks && chunkCapable ? (
                          <button
                            type="button"
                            className="btn"
                            disabled={busy}
                            onClick={() => setSingleFile(!singleFile)}
                          >
                            {t(singleFile ? "studio.chunks.mode" : "studio.chunks.useLegacy")}
                          </button>
                        ) : null}
                      </>
                    ) : null
                  }
                  quick={
                    !expanded
                      ? {
                          workspace: workspaceName,
                          agentId: agent,
                          agents: agents.map((a) => ({ id: a.id, title: a.title })),
                          setAgent,
                          error,
                          finish: showPanel,
                          ...cameraSettings,
                        }
                      : undefined
                  }
                  busy={busy || !!pending}
                  hasCamera={hasCamera}
                  onCamera={chooseCamera}
                  onWindow={setWindowSelected}
                  onFloat={canFloat && !active && expanded ? () => setExpanded(false) : undefined}
                  onStart={launch}
                />
              ) : null}
              {current && !active && expanded && !pending ? (
                <>
                  {processing && (!caps?.timelineV2 || !current.timeline.clips.length) ? (
                    <>
                      {projectHead}
                      {notices}
                    </>
                  ) : null}
                  {current.status === "processing" && (!caps?.timelineV2 || !current.timeline.clips.length) ? (
                    <div className="vs-processing" role="status">
                      <Icon name="film" />
                      <strong>{phase}</strong>
                      <button type="button" className="btn primary" onClick={minimize}>
                        {t("studio.shelf.back")}
                      </button>
                      <button
                        type="button"
                        className="btn"
                        disabled={busy}
                        onClick={() => void request({ action: "cancel", id: current.id })}
                      >
                        {t("common.cancel")}
                      </button>
                    </div>
                  ) : (
                    <StudioEditor
                      key={`${current.id}:${current.version}`}
                      project={current}
                      mixEditing={caps?.timelineV2 === true}
                      fps120={caps?.fps120 === true}
                      timelineV2={caps?.timelineV2 === true}
                      pictureWindows={caps?.pictureWindows === true}
                      editOperations={caps?.editOperations === true && caps.timelineV2 === true}
                      markerReview={caps?.markerReview === true && caps.timelineV2 === true}
                      outputCapabilities={caps?.output}
                      staleRevision={staleRevision?.id === current.id && staleRevision.version === current.version}
                      awaitingStatus={!caps || unconfirmed === current.id}
                      refreshOutput={() =>
                        void run(async () => {
                          const data = await client.studio(workspace, { action: "get", id: current.id });
                          if (unconfirmed === current.id) apply(data);
                          else setCaps(data.capabilities);
                        })
                      }
                      pointerEditing={caps?.cursorEffects === true}
                      shortcutDisplay={caps?.shortcutDisplay === true}
                      pointingHand={caps?.pointingHand}
                      heading={projectHead}
                      notices={notices}
                      suspended={compact}
                      localWallpapers={localWallpapers.current}
                      workspace={workspace}
                      busy={busy || !!pending}
                      picker={picker}
                      onRequest={request}
                      agentId={selected?.id}
                    />
                  )}
                </>
              ) : null}
              {busy && !pending ? <SurfacePending variant="inline" /> : null}
            </div>
          </div>
        </section>
      </div>
    </>
  );
}

function Elapsed({ project }: { project: StudioProject }) {
  const [now, setNow] = useState(Date.now);
  const start = useRef(project.captureStartedAt ?? project.updatedAt);
  useEffect(() => {
    if (project.status !== "recording") return;
    start.current = project.captureStartedAt ?? project.updatedAt;
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [project.status, project.captureStartedAt, project.updatedAt]);
  const seconds = Math.floor(
    (project.takes.reduce((v, a) => v + a.durationMs, 0) +
      (project.status === "recording" ? Math.max(0, now - start.current) : 0)) /
      1000,
  );
  return (
    <output>
      {String(Math.floor(seconds / 60)).padStart(2, "0")}:{String(seconds % 60).padStart(2, "0")}
    </output>
  );
}
