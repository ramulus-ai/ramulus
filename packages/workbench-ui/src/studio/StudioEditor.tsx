import {
  type StudioAudioBus,
  type StudioClip,
  type StudioEditScope,
  type StudioOutputCapabilities,
  type StudioPointingHand,
  type StudioProject,
  type StudioRequest,
  StudioTimeline,
  studioAudioBlocksAnalysis,
  studioMarkerNeedsConfirmation,
  studioNeedsUpgrade,
  studioTimelineEdit,
  studioTimelineV2,
  studioTimelineValid,
} from "@ramulus/core";
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useLocale, useT } from "../i18n.tsx";
import { Icon } from "../icons.tsx";
import { useShell } from "../shell/context.ts";
import { newId } from "../state/ui-store.ts";
import { Disclosure } from "../ui/Disclosure.tsx";
import { SurfacePending } from "../ui/SurfacePending.tsx";
import { type AudioSelection, AudioSelector, audioRows } from "./AudioTrack.tsx";
import { createMixMonitor } from "./audio-mixer.ts";
import { EditorInspector, icons, type Panel, usePanelNames } from "./EditorInspector.tsx";
import { EditorTimebar, type TrimPreview } from "./EditorTimebar.tsx";
import { NumberField, SplitIcon, StepIcon, Tool } from "./EditorTools.tsx";
import type { EffectRange } from "./effects.ts";
import { useDraftGuard } from "./use-draft-guard.ts";
import { useEffectEditor } from "./use-effect-editor.ts";
import { usePictureWindows } from "./use-picture-windows.ts";
import "./editor.css";
import "./effects.css";

import { saveMediaFile } from "../workbench/rich/media-actions.ts";
import { draftDiff, recoverDraft, rememberDraft } from "./drafts.ts";
import { CameraTools, FrameCrop, framingPatch } from "./FramingTools.tsx";
import { useStudioEvents } from "./PointerPreview.tsx";
import { currentOutputs, DeliverySummary, exportMessages, preflight } from "./StudioExport.tsx";
import { StudioPreview } from "./StudioPreview.tsx";
import { StudioStyles } from "./StudioStyles.tsx";
import { Download, MediaRetry, useStudioMedia } from "./studio-media.tsx";
import {
  captionBeforeGap,
  createPlayhead,
  defaultCamera,
  duration,
  edit,
  historyOf,
  locate,
  type Playhead,
  segments,
  splitClip,
  timecode,
  trim,
} from "./timeline.ts";
import { useTranscriptAudition } from "./use-transcript-audition.ts";
import { type ZoomAudition, ZoomSuggestions } from "./ZoomSuggestions.tsx";

function revealTool(button: HTMLButtonElement | null) {
  button?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
}

function PlaybackTime({
  clock,
  read,
  seek,
  pause,
  total,
}: {
  clock: Playhead;
  read: () => number;
  seek: ((ms: number) => void) | undefined;
  pause: () => void;
  total: number;
}) {
  const locale = useLocale();
  const t = useT();
  const ms = useSyncExternalStore(clock.subscribe, read);
  const [editing, setEditing] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const restoreFocus = useRef(false);
  const enabled = !!seek;
  useLayoutEffect(() => {
    if (!editing) {
      if (restoreFocus.current) trigger.current?.focus({ preventScroll: true });
      restoreFocus.current = false;
      return;
    }
    if (!enabled) return setEditing(false);
    const input = popup.current?.querySelector("input");
    if (!input) return;
    input.focus({ preventScroll: true });
    input.select();
  }, [editing, enabled]);
  const formatted = timecode(ms, locale);
  const time = <time>{formatted}</time>;
  if (!seek) return time;
  return (
    <div className="vse-current-time">
      <button
        type="button"
        ref={trigger}
        title={t("studio.effect.seek")}
        aria-label={t("studio.jumpTo", { time: formatted })}
        aria-expanded={editing}
        onMouseDown={(event) => {
          if (editing) event.preventDefault();
        }}
        onClick={() => {
          pause();
          if (editing) popup.current?.querySelector("input")?.blur();
          else setEditing(true);
        }}
      >
        {time}
      </button>
      {editing ? (
        <div className="vse-jump" ref={popup}>
          <NumberField
            label={t("studio.effect.seek")}
            value={Math.round(ms)}
            min={0}
            max={Math.ceil(total)}
            change={seek}
            finish={(returnFocus) => {
              restoreFocus.current = returnFocus;
              setEditing(false);
            }}
          />
        </div>
      ) : null}
    </div>
  );
}

type EditorView = {
  panel: Panel;
  effectId: string | undefined;
  i: number;
  ms: number;
  panEnd: boolean;
  collapsed: boolean;
  range: EffectRange | undefined;
};

type EditorProps = {
  timelineV2?: boolean;
  editOperations?: boolean;
  markerReview?: boolean;
  mixEditing?: boolean;
  fps120?: boolean;
  outputCapabilities?: StudioOutputCapabilities | undefined;
  staleRevision?: boolean;
  awaitingStatus?: boolean;
  refreshOutput?: (() => void) | undefined;
  pictureWindows?: boolean;
  pointerEditing?: boolean;
  shortcutDisplay?: boolean;
  pointingHand?: StudioPointingHand | undefined;
  heading?: ReactNode;
  notices?: ReactNode;
  localWallpapers?: Map<string, File[]>;
  project: StudioProject;
  suspended?: boolean;
  workspace: string;
  busy: boolean;
  picker: ReactNode;
  agentId: string | undefined;
  onRequest: (input: StudioRequest) => Promise<void>;
};

function Output({ workspace, project, suspended }: { workspace: string; project: StudioProject; suspended: boolean }) {
  const player = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (suspended) player.current?.pause();
  }, [suspended]);
  const t = useT();
  const outputs = currentOutputs(project);
  const gif = outputs?.master.endsWith(".gif");
  const result = useStudioMedia(workspace, gif ? outputs?.master : (outputs?.preview ?? outputs?.master));
  if (!outputs) return null;
  return (
    <div className="vse-finished">
      {result?.url ? (
        !gif ? (
          <video ref={player} controls playsInline className="vs-master" src={result.url} onError={result.fail}>
            <track kind="captions" />
          </video>
        ) : (
          <img alt={project.title} className="vs-master" src={result.url} onError={result.fail} />
        )
      ) : null}
      {result?.error ? <MediaRetry media={result} /> : !result ? <SurfacePending variant="inline" /> : null}
      <DeliverySummary delivery={outputs.delivery} />
      <div className="vs-row">
        {(["master", "preview", "subtitles", "cover", "report"] as const).map((key) => {
          const path = gif && key === "preview" ? undefined : outputs[key];
          return path ? <Download key={key} workspace={workspace} path={path} label={t(`studio.${key}`)} /> : null;
        })}
      </div>
    </div>
  );
}

// New revisions can arrive behind the Workbench. Wait for the first reveal
// before opening streams, but keep an existing editor mounted across minimizes.
export function StudioEditor(props: EditorProps) {
  const [deferred, setDeferred] = useState(!!props.suspended);
  useEffect(() => {
    if (!props.suspended) setDeferred(false);
  }, [props.suspended]);
  if (deferred && props.suspended) return null;
  return <EditorBody {...props} previewFirst={deferred} />;
}

// The media clock changes every frame. Keep the inspector (including
// thumbnails, transcript and mask controls) independent of it.
const Inspector = memo(EditorInspector);

function EditorBody({
  project: p,
  timelineV2 = false,
  editOperations = false,
  markerReview = false,
  mixEditing = false,
  fps120 = false,
  outputCapabilities,
  staleRevision = false,
  awaitingStatus = false,
  refreshOutput,
  pictureWindows = false,
  pointerEditing = false,
  shortcutDisplay = false,
  pointingHand,
  heading,
  notices,
  suspended = false,
  workspace,
  busy,
  picker,
  agentId,
  onRequest,
  localWallpapers,
  previewFirst,
}: EditorProps & { previewFirst: boolean }) {
  const t = useT();
  const locale = useLocale();
  const { host, overlays, platform } = useShell();
  const key = JSON.stringify([workspace, p.id]);
  const [initial] = useState(() => recoverDraft(host, key, p));
  const [localConflict, setConflict] = useState(!!initial?.conflict);
  const conflict = staleRevision || localConflict;
  const [state, dispatch] = useReducer(edit, initial?.present ?? p.timeline, historyOf);
  const baseline = useRef(p.timeline);
  const processing = p.status === "processing" || p.progress === "codex";
  const [adjustment, setAdjustment] = useState<StudioTimeline>();
  const timeline = adjustment ?? state.present;
  const [effectId, selectEffect] = useState<string>();
  const [notice, notify] = useState("");
  const [panel, setPanel] = useState<Panel>("frame");
  const [audition, setAudition] = useState<ZoomAudition>();
  const [look, setLook] = useState<{ base: StudioTimeline; draft: StudioTimeline }>();
  const [drawing, setDrawing] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [wide, setWide] = useState(false);
  const [panEnd, setPanEnd] = useState(false);
  const [clock] = useState(createPlayhead);
  const selected = useSyncExternalStore(clock.subscribe, clock.index);
  const [monitor] = useState(createMixMonitor);
  const [solo, setSolo] = useState<StudioAudioBus>();
  // Keep the choice for this editor, including a disconnected input. Panel
  // navigation must never opt back in to a replacement system microphone.
  const [voiceoverDevice, setVoiceoverDevice] = useState<string | null>("");
  const [preview, setPreview] = useState<TrimPreview>();
  const [playing, setPlaying] = useState(false);
  useEffect(() => {
    if (suspended) setPlaying(false);
  }, [suspended]);
  const [instructions, setInstructions] = useState("");
  const outputs = timeline === baseline.current && currentOutputs(p);
  const [showEditor, setShowEditor] = useState(!previewFirst || !outputs);
  const switchView = t(showEditor ? "studio.viewOutput" : "studio.fine");
  const [json, setJson] = useState<string>();
  const [invalidJson, setInvalidJson] = useState(false);
  const [revision, setRevision] = useState(p.version);

  const [restoring, restore] = useState(false);
  const [restoreFailed, setRestoreFailed] = useState(false);
  const alive = useRef(true);
  const { clips } = timeline;
  const { spans, total } = useMemo(() => segments(clips), [clips]);
  const i = Math.min(selected, clips.length - 1);
  const clip = clips[i];
  const captionSource = useMemo(
    () => captionBeforeGap(state.present.clips[i], state.past, p.speech),
    [state, i, p.speech],
  );
  const trimming = clip && preview?.original === clip ? preview : undefined;
  const take = useMemo(() => p.takes.find((a) => a.id === clip?.take), [p.takes, clip?.take]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Changing the active clip or panel closes transient edits.
  useEffect(() => {
    setDrawing(false);
    setLook(undefined);
    setAudition(undefined);
  }, [panel, i, collapsed, suspended]);
  const events = useStudioEvents(workspace, showEditor && !conflict ? take?.events : undefined);
  const cam: NonNullable<StudioClip["camera"]> = clip?.camera ?? defaultCamera;
  const time = useCallback(() => (clip ? clock.read(clip) : 0), [clock, clip]);

  const draft = state.present !== baseline.current;
  const differences = useMemo(
    () => (localConflict ? draftDiff(p.timeline, state.present) : undefined),
    [localConflict, p.timeline, state.present],
  );
  const slider = useRef<{ input: EventTarget; start: StudioTimeline; ms: number; next?: StudioTimeline } | null>(null);
  const adjusting = useRef(false);
  const { check, confirming } = useDraftGuard(p, state.present, timelineV2, alive, notify);
  const blocked = conflict || busy || restoring || confirming || (!!timeline.schemaVersion && !timelineV2);
  const [views] = useState(() => new WeakMap<StudioTimeline, EditorView>());
  const gesture = useRef<EditorView>(undefined);
  const view = (): EditorView => ({
    panel,
    effectId,
    i,
    ms: slider.current?.ms ?? time(),
    panEnd,
    collapsed,
    range: effects?.range,
  });
  const commit = (next: StudioTimeline, after?: () => void, direction?: "undo" | "redo") => {
    if (next.mix === state.present.mix || next.clips !== state.present.clips) setPlaying(false);
    if (timelineV2 && adjusting.current && slider.current) {
      slider.current.next = next;
      setAdjustment(next);
      adjusting.current = false;
      return;
    }
    const previous = gesture.current ?? view();
    check(
      next,
      () => {
        views.set(state.present, previous);
        if (next.clips !== state.present.clips) effects?.clearRange();
        dispatch(
          direction ?? (adjusting.current && slider.current ? { start: slider.current.start, adjusted: next } : next),
        );
        adjusting.current = false;
        after?.();
      },
      !!direction,
    );
  };
  const endAdjustment = (apply = false) => {
    const pending = slider.current;
    adjusting.current = false;
    setAdjustment(undefined);
    if (pending?.next && !blocked && apply) commit(pending.next);
    else if (pending && timelineV2) clock.seek(pending.ms);
    slider.current = null;
  };
  useEffect(() => {
    const cancel = () => {
      if (!slider.current || !timelineV2) return;
      clock.seek(slider.current.ms);
      slider.current = null;
      adjusting.current = false;
      setAdjustment(undefined);
    };
    if (suspended || blocked) cancel();
    window.addEventListener("blur", cancel);
    return () => window.removeEventListener("blur", cancel);
  }, [suspended, blocked, clock, timelineV2]);
  useEffect(() => {
    rememberDraft(
      host,
      key,
      draft
        ? {
            base: conflict && initial ? initial.base : p.timeline,
            version: conflict && initial ? initial.version : p.version,
            present: state.present,
          }
        : undefined,
    );
  }, [host, key, state.present, p.timeline, p.version, draft, conflict, initial]);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const change = (patch: Partial<StudioTimeline>, after?: () => void) => {
    const base = slider.current?.start ?? state.present;
    if (patch.clips && timelineV2) {
      // Re-intersect the gesture baseline on every move so reversing a trim restores its original coverage.
      const hasLegacy = base.clips.some((c) => c.zoom || c.masks?.length);
      const source = hasLegacy ? studioTimelineV2(base) : base;
      commit(studioTimelineEdit(source, patch.clips), after);
    } else commit({ ...timeline, ...patch }, after);
  };
  const replace = (patch: Partial<StudioClip>) => {
    if (clip) change({ clips: clips.with(i, { ...clip, ...patch }) });
  };
  const trimClip = (start: number, end: number, rate?: number) => {
    // Reversing a slider drag must restore words (and zoom) even after
    // an intermediate position trimmed them all away.
    const source = slider.current?.start.clips[i] ?? clip;
    if (source) change({ clips: clips.with(i, trim(source, start, end, rate, p.speech, captionSource)) });
  };
  const camera = (patch: Partial<typeof cam>) => replace({ camera: { ...cam, ...patch } });
  const jump = useCallback(
    (index: number, ms?: number) => {
      clock.seek(ms ?? clips[index]?.startMs ?? 0, index);
    },
    [clips, clock],
  );
  const inspectAt = useCallback(
    (index: number, ms?: number) => {
      setPlaying(false);
      jump(index, ms);
    },
    [jump],
  );
  const render = (action: "save" | "render") => {
    setPlaying(false);
    if (processing || conflict || awaitingStatus || blocked || adjustment || gesture.current) return;
    void onRequest({ action, id: p.id, version: p.version, timeline: state.present });
  };
  const triggerAnalysis = useCallback(
    async (scope?: StudioEditScope) => {
      if (agentId && editOperations && !scope) return;
      setPlaying(false);
      if (
        timelineV2 &&
        !scope &&
        !studioNeedsUpgrade(p.timeline) &&
        (p.spokenMarkers || p.takes.some((take) => take.events)) &&
        !(await overlays.confirm({
          title: t("studio.effects.upgrade"),
          body: t("studio.effects.analysisUpgrade"),
          ok: t("studio.analyze"),
        }))
      )
        return;
      if (!alive.current) return;
      void onRequest({
        action: "analyze",
        id: p.id,
        ...(instructions.trim() ? { instructions: instructions.trim() } : {}),
        ...(agentId ? { agentId } : {}),
        ...(editOperations ? { version: p.version, ...(scope && agentId ? { editScope: scope } : {}) } : {}),
      });
    },
    [agentId, editOperations, instructions, onRequest, overlays, p, t, timelineV2],
  );
  const rawTimeline = useMemo(() => (panel === "options" ? JSON.stringify(timeline, null, 2) : ""), [panel, timeline]);
  const [localWalls, setWalls] = useState<File[]>(() => localWallpapers?.get(p.id) ?? []);
  const setLocalWalls = useCallback(
    (files: File[]) => {
      if (files.length) localWallpapers?.set(p.id, files);
      else localWallpapers?.delete(p.id);
      setWalls(files);
    },
    [localWallpapers, p.id],
  );
  const [wallInput, setWallInput] = useState(timeline.wallpaper ?? "");
  const inspector = useRef<HTMLElement>(null);
  const [soundTarget, revealSound] = useState<AudioSelection>();
  const editingSound = timelineV2 && mixEditing && panel === "audio";
  const rows = useMemo(
    () => (editingSound ? audioRows(spans, new Map(p.takes.map((t) => [t.id, t])), timeline.mix) : []),
    [editingSound, spans, p.takes, timeline.mix],
  );
  const focusedRow = rows.find((row) => row.bus === soundTarget?.bus) ?? rows[0];
  const focusedBus = focusedRow?.bus;
  useLayoutEffect(() => {
    if (!soundTarget) return;
    const { target } = soundTarget;
    const control = target.startsWith("voice-")
      ? inspector.current?.getElementsByClassName(`vse-${target}`)[0]
      : inspector.current?.querySelector(`[data-mix-control="${target === "background" ? "material" : target}"]`);
    if (control?.tagName === "DETAILS") control.setAttribute("open", "");
    control?.scrollIntoView?.({ block: "start", inline: "nearest" });
  }, [soundTarget]);
  const root = useRef<HTMLDivElement>(null);
  const labels = usePanelNames();
  const transcript = useTranscriptAudition(
    timeline,
    clip,
    timelineV2 && panel === "caption" && showEditor && !collapsed && !suspended && !blocked && !playing && !trimming,
  );
  const canSave = useMemo(
    () => !processing && !conflict && !awaitingStatus && studioTimelineValid(timeline, p.takes),
    [timeline, p.takes, processing, conflict, awaitingStatus],
  );
  const exportCheck = useMemo(
    () => preflight(p, timeline, outputCapabilities, fps120),
    [p, timeline, outputCapabilities, fps120],
  );
  const canRender = canSave && !exportCheck.problem;
  const needsReview =
    markerReview &&
    !p.pendingRecording &&
    !p.warnings.includes("studio_camera_pending") &&
    (exportCheck.problem === "studio_marker_review" || exportCheck.problem === "studio_transcription_unavailable");
  const exportToggle = useRef<HTMLButtonElement>(null);
  const priorPanel = useRef<Panel | null>(null);
  const inspectExport = !!outputCapabilities && !needsReview;
  const exportOpen = showEditor && !collapsed && panel === "export";
  useLayoutEffect(() => {
    if (exportOpen && exportToggle.current?.matches(":focus-visible"))
      inspector.current?.focus({ preventScroll: true });
  }, [exportOpen]);
  const exportAction = (
    <button
      type="button"
      className="btn sm primary"
      disabled={blocked || !!adjustment || (needsReview ? draft || !canSave : !canRender)}
      title={exportCheck.problem ? t(exportMessages[exportCheck.problem]) : undefined}
      onClick={() => {
        if (needsReview) void reviewMarkers();
        else render("render");
      }}
    >
      <Icon name={needsReview ? "lock" : "download"} cls="sm" />
      {inspectExport
        ? t("studio.exportFile", {
            format: (exportCheck.plan?.effective.format ?? timeline.format ?? "mp4").toUpperCase(),
          })
        : t(needsReview ? "studio.markerCheck" : "studio.render")}
    </button>
  );
  const reviewMarkers = async () => {
    if (!needsReview || draft || !canSave || blocked || adjustment || gesture.current) return;
    setPlaying(false);
    const missing = studioMarkerNeedsConfirmation(p);
    if (
      !(await overlays.confirm({
        title: t("studio.markerCheck"),
        body: t(missing ? "studio.markerMissing" : "studio.markerScan"),
        ok: t(missing ? "studio.markerChecked" : "studio.markerCheck"),
      })) ||
      !alive.current
    )
      return;
    void onRequest({
      action: "reviewMarkers",
      id: p.id,
      version: p.version,
      ...(missing ? { acknowledgeMissingAudio: true } : {}),
    });
  };
  const at = useCallback(
    () => (spans[i]?.start ?? 0) + (clip ? (time() - clip.startMs) / clip.rate : 0),
    [spans, i, clip, time],
  );
  useEffect(() => {
    if (
      (solo === "background" && !timeline.mix?.background) ||
      (solo === "primary" && !timeline.mix?.voiceovers?.length && !p.takes.some((t) => t.mic || t.hasAudio))
    )
      setSolo(undefined);
  }, [solo, timeline.mix, p.takes]);
  const sound = useMemo(
    () => ({
      monitor,
      clock,
      row: focusedRow,
      voiceoverDevice,
      setVoiceoverDevice,
      solo,
      setSolo,
      enabled: mixEditing,
      at,
      workspace,
      paused: suspended || collapsed || wide,
      stop: () => setPlaying(false),
    }),
    [monitor, clock, focusedRow, voiceoverDevice, solo, mixEditing, at, workspace, suspended, collapsed, wide],
  );
  const canSplit = useSyncExternalStore(
    clock.subscribe,
    () =>
      !!clip &&
      !clip.locked &&
      time() - clip.startMs >= Math.max(1, (1000 / timeline.fps) * clip.rate) &&
      clip.endMs - time() >= Math.max(1, (1000 / timeline.fps) * clip.rate) &&
      clips.length < 2000,
  );
  const open = useCallback(
    (target: Panel) => {
      setShowEditor(true);
      setCollapsed(false);
      if (panel === target && !collapsed) return;
      setPanel(target);
      setPanEnd(false);
      if (inspector.current) inspector.current.scrollTop = 0;
    },
    [collapsed, panel],
  );
  const show = (target: Panel) => {
    if (showEditor && !collapsed && panel === target) setCollapsed(true);
    else open(target);
  };
  const closeExport = () => {
    if (priorPanel.current) open(priorPanel.current);
    else setCollapsed(true);
    exportToggle.current?.focus({ preventScroll: true });
  };
  const play = () => {
    if (transcript.active) return transcript.stop();
    if (!clip || !take || !showEditor) return;
    if (!playing && time() >= clip.endMs) jump(i + 1 === clips.length ? 0 : i + 1);
    setPlaying(!playing);
  };
  const scrub = (ms: number) => {
    const next = locate(spans, ms);
    setPlaying(false);
    if (next) jump(next.index, next.ms);
  };
  const effects = useEffectEditor(timelineV2, {
    timeline,
    clips: spans,
    panel,
    at,
    seek: scrub,
    open,
    commit,
    notify,
    selected: effectId,
    select: selectEffect,
  });
  const effectLane = !!effects && (panel === "zoom" || panel === "mask");
  const frozen = !!effects?.active && effects.index.locked(effects.active.effect);
  const trimTimeline = useMemo(() => {
    if (!trimming || !timelineV2) return;
    return studioTimelineEdit(studioTimelineV2(timeline), clips.with(i, trimming.clip));
  }, [timeline, timelineV2, clips, trimming, i]);
  const editClip = (action: "earlier" | "later" | "duplicate") => {
    if (!clip || clip.locked) return;
    const dest = i + (action === "earlier" ? -1 : 1);
    if (action === "duplicate") {
      const copy = { ...clip, id: newId("clip") };
      const next = clips.toSpliced(dest, 0, copy);
      commit(studioTimelineEdit(studioTimelineV2(timeline), next, new Map([[copy.id, clip.id]])), () =>
        jump(dest, copy.startMs),
      );
    } else {
      const other = clips[dest];
      if (!other || other.locked) return notify(t("studio.effect.unlockFirst"));
      change({ clips: clips.with(i, other).with(dest, clip) }, () => jump(dest, time()));
    }
  };
  const split = () => {
    if (!canSplit) return;
    const source = Math.round(time());
    change({ clips: splitClip(clips, i, source, newId("clip"), p.speech) }, () => jump(i + 1, source));
  };
  const lane =
    panel === "zoom" || panel === "caption" || panel === "camera" || (effects && panel === "mask") ? panel : "clip";
  const canRemove =
    panel === "audio"
      ? false
      : effectLane
        ? !!effects?.active && !frozen && !effects.active.effect.locked
        : !!clip &&
          !clip.locked &&
          (lane === "zoom"
            ? !!clip.zoom
            : lane === "caption"
              ? !!clip.caption
              : lane === "camera"
                ? !!take?.camera && cam.layout !== "hidden"
                : clips.length > 1);
  const remove = () => {
    if (!canRemove) return;
    if (effectLane) return effects?.remove();
    if (lane === "zoom") return replace({ zoom: undefined });
    if (lane === "caption") return replace({ caption: undefined });
    if (lane === "camera") return camera({ layout: "hidden" });
    const next = clips.toSpliced(i, 1);
    const index = Math.min(i, next.length - 1);
    change({ clips: next }, () => jump(index, next[index]?.startMs));
  };
  const toggleLock = () => {
    if (effects?.active && !frozen) effects.toggleLock();
    else if (clip) replace({ locked: !clip.locked });
  };
  const restoreView = (snapshot: EditorView | undefined) => {
    if (!snapshot || !effects) return;
    setPanel(snapshot.panel);
    selectEffect(snapshot.effectId);
    setPanEnd(snapshot.panEnd);
    setCollapsed(snapshot.collapsed);
    effects.restoreRange(snapshot.range);
    jump(snapshot.i, snapshot.ms);
  };
  const rulerGesture = (phase: "start" | "cancel" | "finish") => {
    if (!effects) return;
    if (phase === "cancel") restoreView(gesture.current);
    gesture.current = phase === "start" ? view() : undefined;
  };
  const history = (dir: "undo" | "redo") => {
    const next = dir === "undo" ? state.past.at(-1) : state.future[0];
    if (!next) return;
    commit(next, () => restoreView(views.get(next)), dir);
  };
  const addZoom = (index: number, sourceTime?: number) => {
    if (effects) return effects.addZoom();
    const c = clips[index];
    if (!c || c.locked) return;
    const length = duration(c);
    const now =
      sourceTime !== undefined ? Math.min(length, Math.max(0, (sourceTime - c.startMs) / c.rate)) : length * 0.5;
    const startMs = Math.max(0, Math.min(length - 1500, now - 450));
    const endMs = Math.min(length, Math.max(startMs + 1500, now + 1800));
    const z = c.zoom ?? {
      scale: 1.5,
      x: 0.5,
      y: 0.5,
      ...(sourceTime !== undefined && length > 2500 ? { startMs, endMs } : {}),
    };
    if (!c.zoom) change({ clips: clips.with(index, { ...c, zoom: z }) });
    setPlaying(false);
    jump(index, c.startMs + ((z.startMs ?? 0) + (z.endMs ?? length)) * 0.5 * c.rate);
    open("zoom");
  };
  const viewTimeline =
    transcript.timeline ??
    trimTimeline ??
    effects?.transient ??
    (panel === "zoom" && audition?.base === timeline
      ? audition.draft
      : panel === "frame" && look?.base === timeline
        ? look.draft
        : timeline);
  const protection = usePictureWindows(
    workspace,
    p.id,
    p.version,
    showEditor && !conflict ? take?.id : undefined,
    viewTimeline,
    pictureWindows,
    !!(effects?.transient || trimming || adjustment || suspended),
    transcript.source,
  );
  const zoomAtPlayhead = () => addZoom(i, time());
  const command = useRef<(e: KeyboardEvent) => void>(() => {});
  command.current = (e) => {
    if (e.isComposing || e.defaultPrevented || e.altKey || blocked || trimming) return;
    const target = e.target;
    if (e.key === "Escape" && drawing) {
      e.preventDefault();
      e.stopPropagation();
      setDrawing(false);
      return;
    }
    if (timelineV2 && e.key === "Escape" && slider.current) {
      e.preventDefault();
      e.stopPropagation();
      endAdjustment();
      return;
    }
    if (
      target instanceof Element &&
      target.closest("input:not(.vse-scrubber), textarea, select, [contenteditable=true]")
    )
      return;
    if (timelineV2 && (gesture.current || adjustment || root.current?.querySelector(".vse-box-editor[data-drag]")))
      return;
    if (e.key === "Escape" && wide) {
      e.preventDefault();
      e.stopPropagation();
      setWide(false);
      return;
    }
    if (e.key === "Escape" && exportOpen) {
      e.preventDefault();
      e.stopPropagation();
      closeExport();
      return;
    }
    if (!showEditor || !clip || !take) return;
    const onTimeline = target instanceof Element && !!target.closest(".vse-surface");
    if (e.metaKey || e.ctrlKey) {
      if (e.key.toLowerCase() === "z") history(e.shiftKey ? "redo" : "undo");
      else if (e.key.toLowerCase() === "b") split();
      else if (e.key.toLowerCase() === "s" && draft && canSave) render("save");
      else return;
    } else if (
      effects &&
      onTimeline &&
      (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "[" || e.key === "]")
    ) {
      const dir = e.key === "ArrowUp" || e.key === "[" ? -1 : 1;
      if (editingSound) {
        const bus = rows[rows.findIndex((r) => r.bus === focusedBus) + dir]?.bus;
        if (bus) {
          // The previous channel may be hidden by a compact layout after this change.
          if (target instanceof Element) target.closest<HTMLElement>(".vse-surface")?.focus({ preventScroll: true });
          open("audio");
          revealSound({ bus, target: bus });
        }
      } else effects.step(dir);
    } else if (effects && onTimeline && e.key === "Escape") {
      if (effects.range || effects.active) {
        selectEffect(undefined);
        effects.clearRange();
        notify("");
      } else return;
    } else if (
      (e.key === "Delete" || e.key === "Backspace") &&
      target instanceof Element &&
      target.closest(".vse-surface")
    ) {
      if (!e.repeat) remove();
    } else if (e.key === " " && !(target instanceof Element && target.closest("button,summary"))) {
      if (!e.repeat) play();
    } else if (e.key === "Home" || e.key === "End") scrub(e.key === "Home" ? 0 : total);
    else if (e.key === "ArrowRight" || e.key === "ArrowLeft")
      scrub(
        e.shiftKey
          ? at() + (e.key === "ArrowRight" ? 1000 : -1000)
          : ((Math.round((at() * timeline.fps) / 1000) + (e.key === "ArrowRight" ? 1 : -1)) * 1000) / timeline.fps,
      );
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  useEffect(() => {
    const listener = (e: KeyboardEvent) => {
      const scope = root.current?.closest(".dlg") ?? root.current;
      if (
        scope &&
        !scope.closest("[hidden]") &&
        (scope.contains(e.target as Node) || (e.target === document.body && !scope.closest(".vs-layer")))
      )
        command.current(e);
    };
    window.addEventListener("keydown", listener, true);
    return () => window.removeEventListener("keydown", listener, true);
  }, []);
  useEffect(() => {
    if (!root.current || !globalThis.ResizeObserver) return;
    const ro = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width && width < 720 && (entries[0]?.contentRect.height ?? 0) < 660) setCollapsed(true);
    });
    ro.observe(root.current);
    return () => ro.disconnect();
  }, []);
  const controls: Panel[] = [
    "frame",
    "clip",
    "zoom",
    ...(take?.camera ? ["camera" as const] : []),
    "caption",
    "audio",
    ...(take?.events ? ["cursor" as const] : []),
    "mask",
  ];
  const shortNames: Partial<Record<Panel, string>> = {
    clip: t("studio.clipTab"),
    mask: t("studio.effect.maskLane"),
  };
  const choose = (target: Panel) => (
    <button
      type="button"
      key={target}
      ref={!collapsed && panel === target ? revealTool : undefined}
      aria-label={labels[target]}
      title={labels[target]}
      aria-pressed={!collapsed && panel === target}
      onClick={() => show(target)}
    >
      <Icon name={icons[target]} />
      <span>{shortNames[target] ?? labels[target]}</span>
    </button>
  );
  return (
    <div className="vse" ref={root} data-effects={timelineV2}>
      <div className="vse-grid" data-clean={wide} data-collapsed={collapsed} data-mode={showEditor ? "edit" : "output"}>
        <div className="vse-header">
          <div className="vse-command" data-draft={draft}>
            {heading}
            <div className="vse-top">
              {showEditor ? (
                <div className="vse-toolset">
                  <Tool
                    label={t("common.undo")}
                    icon="undo"
                    disabled={blocked || !state.past.length}
                    onClick={() => history("undo")}
                  />
                  <Tool
                    label={t("studio.redo")}
                    icon="redo"
                    disabled={blocked || !state.future.length}
                    onClick={() => history("redo")}
                  />
                  <Tool
                    label={labels.options}
                    disabled={conflict}
                    icon="history"
                    active={!collapsed && panel === "options"}
                    onClick={() => show("options")}
                  />
                </div>
              ) : null}
              {outputs && !draft ? (
                <button
                  className="btn sm vse-switch-view"
                  type="button"
                  title={switchView}
                  aria-label={switchView}
                  onClick={() => {
                    setPlaying(false);
                    setShowEditor(!showEditor);
                  }}
                >
                  <Icon name={showEditor ? "read" : "sliders"} cls="sm" />
                  <span>{switchView}</span>
                </button>
              ) : null}
              {showEditor ? (
                <label className="vse-aspect">
                  <select
                    className="input"
                    value={timeline.aspect}
                    aria-label={t("studio.aspect")}
                    disabled={blocked}
                    onChange={(e) => change({ aspect: e.target.value as StudioTimeline["aspect"] })}
                  >
                    {(["source", "16:9", "9:16", "1:1"] as const).map((a) => (
                      <option key={a} value={a}>
                        {a === "source" ? t("studio.source") : a}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              <div className="vse-spacer" />
              {draft ? <small className="vse-unsaved">{t("studio.unsaved")}</small> : null}
              {!studioAudioBlocksAnalysis(p) && exportCheck.problem !== "studio_marker_private" ? (
                <button
                  type="button"
                  className="btn sm vse-agent"
                  aria-label={labels.agent}
                  disabled={conflict}
                  title={labels.agent}
                  onClick={() => show("agent")}
                  aria-pressed={showEditor && !collapsed && panel === "agent"}
                >
                  <Icon name="sparkles" cls="sm" />
                  <span>{labels.agent}</span>
                </button>
              ) : null}
              <button
                type="button"
                className="btn sm vse-save"
                disabled={blocked || !!adjustment || !canSave || p.status === "processing" || !draft}
                onClick={() => render("save")}
              >
                {t("common.save")}
              </button>
              {inspectExport ? (
                <button
                  type="button"
                  ref={exportToggle}
                  className={exportOpen ? "btn sm vse-open-export" : "btn sm primary vse-open-export"}
                  aria-label={exportOpen ? t("studio.backToEdit") : labels.export}
                  title={exportOpen ? t("studio.backToEdit") : labels.export}
                  aria-expanded={exportOpen}
                  disabled={conflict}
                  onClick={() => {
                    if (exportOpen) return closeExport();
                    priorPanel.current = showEditor && !collapsed && panel !== "export" ? panel : null;
                    open("export");
                  }}
                >
                  <Icon name={exportOpen ? "left" : "download"} cls="sm" />
                  {exportOpen ? (
                    <>
                      <span className="vse-return">{t("studio.backToEdit")}</span>
                      <span className="vse-return-short">{t("common.edit")}</span>
                    </>
                  ) : (
                    t("studio.export")
                  )}
                </button>
              ) : (
                <div className="vse-export">
                  {exportAction}
                  <button
                    type="button"
                    ref={exportToggle}
                    className="btn sm primary"
                    onClick={() => show("export")}
                    aria-label={labels.export}
                    aria-expanded={exportOpen}
                    disabled={conflict}
                    title={labels.export}
                  >
                    <Icon name="down" cls="sm" />
                  </button>
                </div>
              )}
            </div>
          </div>
          {notices}
          {processing && timelineV2 ? <small role="status">{t("studio.drafts.busy")}</small> : null}
          {differences ? (
            <div className="vs-row vs-alert" role="alert">
              <span>
                {t("studio.drafts.conflict", {
                  ...differences,
                  previous: initial?.version ?? p.version,
                  current: p.version,
                })}
              </span>
              <button
                type="button"
                className="btn sm"
                onClick={() =>
                  void saveMediaFile({
                    platform: platform ?? {},
                    overlays,
                    t,
                    filename: `${p.id}-draft-v${initial?.version ?? p.version}.json`,
                    blob: new Blob([JSON.stringify(state.present, null, 2)], { type: "application/json" }),
                  })
                }
              >
                {t("studio.drafts.copy")}
              </button>
              <button
                className="btn sm"
                type="button"
                onClick={async () => {
                  if (
                    !(await overlays.confirm({
                      title: t("studio.drafts.reload"),
                      body: t("studio.drafts.warning"),
                      ok: t("studio.drafts.reload"),
                      danger: true,
                    })) ||
                    !alive.current
                  )
                    return;
                  setConflict(false);
                  setPlaying(false);
                  setJson(undefined);
                  selectEffect(undefined);
                  clock.seek(0, 0);
                  baseline.current = p.timeline;
                  dispatch({ reset: p.timeline });
                }}
              >
                {t("studio.drafts.reload")}
              </button>
            </div>
          ) : null}
          {protection.failed ? (
            <div className="vs-row vs-alert" role="status">
              <span>{t("studio.drafts.pictureWindow")}</span>
              {pictureWindows ? (
                <button type="button" className="btn sm" onClick={protection.retry}>
                  {t("common.retry")}
                </button>
              ) : null}
            </div>
          ) : null}
          {notice || (timeline.schemaVersion && !timelineV2) ? (
            <div role="alert" className="vse-effect-notice">
              <span>{notice || t("studio.effect.unsupported")}</span>
              {notice ? <Tool icon="x" label={t("common.close")} onClick={() => notify("")} /> : null}
            </div>
          ) : null}
        </div>
        {conflict ? (
          <div className="vse-conflict" role="status">
            <Icon name="shield" />
            <span>{t("studio.drafts.paused")}</span>
          </div>
        ) : !showEditor && outputs ? (
          <Output workspace={workspace} project={p} suspended={suspended} />
        ) : clip && take && protection.playback ? (
          <>
            <div className="vse-work">
              <div className="vse-tools">
                <Tool
                  label={t("studio.edit.addZoom")}
                  cls="vse-action"
                  disabled={blocked || clip.locked}
                  onClick={zoomAtPlayhead}
                >
                  <Icon name="zoom" />
                  <span>{t("studio.edit.addZoom")}</span>
                </Tool>
                <Tool cls="vse-action" label={t("studio.splitAt")} disabled={blocked || !canSplit} onClick={split}>
                  <SplitIcon />
                  <span>{t("studio.splitAt")}</span>
                </Tool>
                <Tool
                  label={t(
                    (effects?.active && !frozen ? effects.active.effect.locked : clip.locked)
                      ? "studio.edit.unlock"
                      : "studio.lock",
                  )}
                  icon={(effects?.active && !frozen ? effects.active.effect.locked : clip.locked) ? "lock" : "unlock"}
                  disabled={blocked}
                  active={!!(effects?.active && !frozen ? effects.active.effect.locked : clip.locked)}
                  onClick={toggleLock}
                />
                <Tool
                  label={`${t("common.delete")} · ${labels[panel === "audio" ? "audio" : lane]}`}
                  icon="trash"
                  disabled={blocked || !canRemove}
                  onClick={remove}
                />
              </div>
              <div className="vse-player">
                <StudioPreview
                  monitor={monitor}
                  solo={solo}
                  speech={p.speech}
                  pointingHand={pointingHand}
                  events={events}
                  workspace={workspace}
                  take={take}
                  clip={trimming?.clip ?? viewTimeline.clips[i] ?? clip}
                  timeline={protection.playback}
                  pictureWindows={protection.windows}
                  onCrop={
                    drawing && panel === "frame" && !blocked && !trimming && !playing
                      ? (crop) => {
                          commit(framingPatch(timeline, i, { crop }));
                          setDrawing(false);
                        }
                      : undefined
                  }
                  outputStart={spans[i]?.start ?? 0}
                  effects={!blocked && !suspended && !wide && !trimming && !playing ? effects : undefined}
                  maskEditing={
                    !!effects && panel === "mask" && !wide && !blocked && !suspended && !trimming && !playing
                  }
                  panEnd={panEnd}
                  clock={clock}
                  trimTime={trimming?.time}
                  index={i}
                  playing={playing}
                  setPlaying={setPlaying}
                  toggle={play}
                  focus={(!collapsed || !!effects) && panel === "zoom" && !wide && !blocked && !trimming}
                  changeFocus={({ x, y }) => {
                    const zoom = effects?.active?.effect;
                    if (effects && zoom?.kind === "zoom" && !zoom.locked && !frozen) {
                      effects.update({ ...zoom, ...(panEnd ? { toX: x, toY: y } : { x, y }) });
                    } else if (clip.zoom && !effects && !blocked)
                      replace({ zoom: { ...clip.zoom, ...(panEnd ? { toX: x, toY: y } : { x, y }) } });
                  }}
                  moveCamera={({ x, y }) => {
                    if (!blocked && !clip.locked && !transcript.active) {
                      camera({ x, y });
                      open("camera");
                    }
                  }}
                  next={() => {
                    if (i + 1 === clips.length) {
                      setPlaying(false);
                      jump(0);
                    } else jump(i + 1);
                  }}
                  {...transcript.player}
                />
                <div className="vse-transport">
                  <PlaybackTime
                    total={total}
                    pause={() => setPlaying(false)}
                    seek={
                      effects && !blocked && !trimming && !suspended && !transcript.active && !adjustment
                        ? scrub
                        : undefined
                    }
                    clock={transcript.player?.clock ?? clock}
                    read={
                      transcript.read ??
                      (trimming
                        ? () => (spans[i]?.start ?? 0) + (trimming.time - trimming.clip.startMs) / trimming.clip.rate
                        : at)
                    }
                  />
                  <Tool
                    label={t("studio.edit.prev")}
                    onClick={() => {
                      setPlaying(false);
                      transcript.stop();
                      jump(Math.max(0, i - 1));
                    }}
                  >
                    <StepIcon previous />
                  </Tool>
                  <Tool
                    label={t(playing || transcript.active ? "studio.pause" : "studio.play")}
                    icon={playing || transcript.active ? "pause" : "play"}
                    onClick={play}
                    cls="vse-play"
                  />
                  <Tool
                    label={t("studio.edit.next")}
                    disabled={i + 1 >= clips.length}
                    onClick={() => {
                      setPlaying(false);
                      transcript.stop();
                      jump(i + 1);
                    }}
                  >
                    <StepIcon />
                  </Tool>
                  <time>{timecode(transcript.total ?? total, locale)}</time>
                  <div className="vse-expand">
                    <Tool
                      label={t(wide ? "studio.edit.shrink" : "studio.edit.expand")}
                      icon={wide ? "fullscreenExit" : "fullscreen"}
                      onClick={() => setWide(!wide)}
                    />
                  </div>
                </div>
              </div>
              <div className="vse-rail">{controls.map(choose)}</div>
              <aside
                className="vse-inspector"
                ref={inspector}
                aria-label={labels[panel]}
                tabIndex={-1}
                hidden={collapsed}
              >
                <div className="vse-inspector-title">
                  <strong className="ell">{labels[panel]}</strong>
                  {inspectExport && exportOpen ? <div className="vse-confirm-export">{exportAction}</div> : null}
                  {focusedBus && rows.length > 1 ? (
                    <AudioSelector rows={rows} bus={focusedBus} choose={(bus) => revealSound({ bus, target: bus })} />
                  ) : null}
                  {!(inspectExport && exportOpen) ? (
                    <Tool icon="x" label={t("common.close")} onClick={() => setCollapsed(true)} />
                  ) : null}
                </div>
                <fieldset
                  disabled={blocked}
                  className="vse-content"
                  onPointerDownCapture={(event) => {
                    const input = event.target;
                    slider.current =
                      input instanceof HTMLInputElement && input.type === "range"
                        ? { input, start: timeline, ms: time() }
                        : null;
                  }}
                  onChangeCapture={(event) => {
                    adjusting.current = event.target === slider.current?.input;
                  }}
                  onPointerUpCapture={() => endAdjustment(true)}
                  onPointerCancelCapture={() => endAdjustment()}
                  onLostPointerCapture={() => endAdjustment()}
                  onBlurCapture={(event) => {
                    if (event.target === slider.current?.input) endAdjustment();
                  }}
                >
                  <Inspector
                    effects={effects}
                    editClip={editClip}
                    trimClip={trimClip}
                    sound={sound}
                    timelineV2={timelineV2}
                    transcript={{
                      events: events?.events,
                      active: transcript.active,
                      audition: (request) => {
                        setPlaying(false);
                        transcript.audition(request);
                      },
                      commit,
                    }}
                    fps120={fps120}
                    exportCheck={exportCheck}
                    refreshOutput={refreshOutput}
                    pointerEditing={pointerEditing}
                    shortcutDisplay={shortcutDisplay}
                    hasShapes={!!events?.hasShapes}
                    panel={panel}
                    project={p}
                    timeline={timeline}
                    index={i}
                    take={take}
                    clip={clip}
                    change={change}
                    replace={replace}
                    jump={inspectAt}
                    picker={picker}
                    trigger={triggerAnalysis}
                    editOperations={editOperations}
                    agentId={agentId}
                    draft={draft || processing || conflict}
                    instructions={instructions}
                    setInstructions={setInstructions}
                    localWalls={localWalls}
                    setLocalWalls={setLocalWalls}
                    wallInput={wallInput}
                    setWallInput={setWallInput}
                    panEnd={panEnd}
                    setPanEnd={setPanEnd}
                    addZoom={zoomAtPlayhead}
                  />
                  {timelineV2 && panel === "zoom" ? (
                    <ZoomSuggestions
                      workspace={workspace}
                      project={p}
                      timeline={timeline}
                      commit={commit}
                      seek={scrub}
                      audition={audition}
                      onAudition={setAudition}
                    />
                  ) : null}
                  {timelineV2 && panel === "camera" && take.camera ? (
                    <CameraTools
                      key={clip.id}
                      timeline={timeline}
                      index={i}
                      commit={commit}
                      now={time}
                      seek={(ms) => inspectAt(i, ms)}
                    />
                  ) : null}
                  {timelineV2 && panel === "frame" ? (
                    <>
                      <FrameCrop
                        timeline={timeline}
                        index={i}
                        commit={commit}
                        drawing={drawing}
                        toggle={() => {
                          setPlaying(false);
                          setLook(undefined);
                          setDrawing(!drawing);
                        }}
                      />
                      <StudioStyles
                        timeline={timeline}
                        clip={clip}
                        commit={commit}
                        onPreview={(draft) => setLook(draft ? { base: timeline, draft } : undefined)}
                      />
                    </>
                  ) : null}
                  <div className="vse-section" hidden={panel !== "options"}>
                    <Disclosure summary={t("studio.json")} bodyClassName="vs-stack">
                      <label>
                        {t("studio.json")}
                        <textarea
                          className="input"
                          rows={7}
                          value={json ?? rawTimeline}
                          maxLength={1000000}
                          onChange={(e) => {
                            setInvalidJson(false);
                            setPanel("options");
                            setCollapsed(false);
                            setJson(e.target.value);
                          }}
                        />
                      </label>
                      {invalidJson ? <small role="alert">{t("studio.invalid")}</small> : null}
                      <div className="vs-row">
                        <button
                          className="btn"
                          type="button"
                          disabled={json === undefined || busy}
                          onClick={() => {
                            setJson(undefined);
                            setInvalidJson(false);
                          }}
                        >
                          {t("common.cancel")}
                        </button>
                        <button
                          className="btn"
                          type="button"
                          disabled={json === undefined || busy}
                          onClick={() => {
                            if (json === undefined) return;
                            try {
                              const parsed = StudioTimeline.parse(JSON.parse(json));
                              if (!studioTimelineValid(parsed, p.takes)) throw Error();
                              commit(parsed, () => {
                                setShowEditor(true);
                                selectEffect(undefined);
                                jump(0, parsed.clips[0]?.startMs);
                                setJson(undefined);
                                setInvalidJson(false);
                              });
                            } catch {
                              setInvalidJson(true);
                            }
                          }}
                        >
                          {t("common.confirm")}
                        </button>
                      </div>
                    </Disclosure>
                    <div className="vs-row">
                      <label className="vs-inline">
                        {t("studio.version")}
                        <input
                          type="number"
                          className="input"
                          min={1}
                          max={p.version}
                          value={revision}
                          onChange={(e) => setRevision(e.target.valueAsNumber || 1)}
                        />
                      </label>
                      <button
                        type="button"
                        className="btn sm"
                        disabled={restoring || busy || revision < 1 || revision > p.version}
                        onClick={() => {
                          setPlaying(false);
                          restore(true);
                          setRestoreFailed(false);
                          void host.client
                            .studio(workspace, { action: "get", id: p.id, version: revision })
                            .then((result) => {
                              if (!alive.current) return;
                              const old = result.projects[0];
                              if (!old || !studioTimelineValid(old.timeline, p.takes)) throw Error();
                              commit(
                                timeline.schemaVersion === 2 ? studioTimelineV2(old.timeline) : old.timeline,
                                () => {
                                  selectEffect(undefined);
                                  jump(0, old.timeline.clips[0]?.startMs);
                                  setShowEditor(true);
                                },
                              );
                            })
                            .catch(() => setRestoreFailed(true))
                            .finally(() => restore(false));
                        }}
                      >
                        {t("studio.restore")}
                      </button>
                      {restoreFailed ? <small role="alert">{t("studio.restoreFailed")}</small> : null}
                    </div>
                  </div>
                </fieldset>
              </aside>
            </div>
            <EditorTimebar
              audio={rows}
              focusedBus={focusedBus}
              revealSound={(selection) => {
                open("audio");
                revealSound(selection);
              }}
              effects={effects}
              takes={p.takes}
              speech={p.speech}
              captionSource={captionSource}
              active={i}
              panel={panel}
              total={total}
              spans={spans}
              fps={timeline.fps}
              clock={clock}
              readTime={at}
              playing={playing}
              blocked={blocked || suspended || !!adjustment || wide}
              gesture={rulerGesture}
              addZoom={addZoom}
              preview={setPreview}
              trim={(index, next, source) => {
                change({ clips: clips.with(index, next) }, () => jump(index, source));
              }}
              jump={(index, ms, lane) => {
                setPlaying(false);
                jump(index, ms);
                if (lane) {
                  if (
                    (root.current?.clientWidth ?? 0) >= 720 ||
                    lane === "zoom" ||
                    lane === "camera" ||
                    lane === "caption"
                  )
                    open(lane);
                  else setPanel(lane);
                }
              }}
            />
          </>
        ) : (
          <small role="alert">{exportCheck.missing === -1 ? t("studio.invalid") : t("studio.output.missing")}</small>
        )}
      </div>
    </div>
  );
}
