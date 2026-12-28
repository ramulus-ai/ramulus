import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  type Command,
  isBuiltinSkillEnabled,
  probeImageDimensionsFromBytes,
  studioNeedsUpgrade as requiresStudioUpgrade,
  type StudioAsset,
  StudioCameraCommand,
  type StudioCapture,
  StudioCaptureRequest,
  type StudioEditScope,
  type StudioPointerSample,
  type StudioProject,
  type StudioRequest,
  type StudioResult,
  type StudioTake,
  StudioTimeline,
  studioAgentAction,
  studioAudioBlocksAnalysis,
  studioCameraLimits,
  studioCaptureLookup,
  studioCoverPoints,
  studioCursorAllowed,
  studioInputMatches,
  studioInputSource,
  studioMarkerIssue,
  studioMarkerNeedsConfirmation,
  studioMixRegions,
  studioOutputIssue,
  studioOutputPlan,
  studioPictureTimeline,
  studioProtectionReduced,
  studioRequestFits,
  studioTimelineValid,
} from "@ramulus/core";
import { executeCommand } from "../application/commands.ts";
import type { ComputerActor } from "../computer/coordinator.ts";
import { studioInputs } from "../computer/studio-input.ts";
import { checkCommandPolicy } from "../extensions/policy-guard.ts";
import type { HostInstance } from "../host.ts";
import { FileAccessError } from "../workspace/files.ts";
import { describeStudioEdit, originalStudioEdit } from "./agent-edits.ts";
import {
  assignedScope,
  checkAssignedRequest,
  defaultStudioScope,
  studioAssignment,
  studioPrompt,
} from "./agent-handoff.ts";
import { applyStudioZooms, roughCut, roughCutTimeline, suggestStudioZooms, transcribeTake } from "./analysis.ts";
import {
  attachCameraLayout,
  cameraCommand,
  cameraSpace,
  reserveCamera,
  resolveCameraDecision,
} from "./camera-chunks.ts";
import { checkStudioLocks, StudioEditReviews, studioOperation } from "./edit-policy.ts";
import { scanStudioInbox } from "./inbox.ts";
import { attachStudioInputs, selectedTracks, studioInputManifest, withoutShortcuts } from "./input.ts";
import { applyStudioMarkers, hasPrivateStudioMarker, privateMicrophoneCue } from "./markers.ts";
import { cameraVideoDuration, coverPictures, probe, remuxCamera, waveform } from "./media.ts";
import { studioOutputCapabilities } from "./output.ts";
import { readPointer } from "./pointer.ts";
import { pointingHand } from "./pointing-hand.ts";
import { inspectStudio, renderStudio } from "./render.ts";
import { studioRuntime } from "./runtime.ts";
import { interruptionReason, recoverScreen, screenStart } from "./screen-recovery.ts";
import { checkStudioStorageError, issue, mapStudioProjects, STUDIO_MEDIA_PREFIX, StudioStore } from "./store.ts";
import { parseStudioSubtitles } from "./subtitles.ts";

// Inbox imports can intentionally have the same deterministic ID in two workspaces.
const jobKey = (store: StudioStore, id: string) => join(store.directory, id);
// Render diagnostics describe a single delivery. Capture and privacy
// warnings belong to the project and must survive another render.
const deliveryWarnings = new Set([
  "studio_upscaled",
  "cursor_embedded",
  "cursor_unavailable",
  "clicks_unavailable",
  "clicks_limited",
  "camera_overlap",
  "camera_unavailable",
  "camera_cutout_fallback",
  "black_intervals",
  "silent_audio",
  "muted_audio",
  "no_audio_source",
  "unexpected_silence",
  "check_loudness",
  "preview_oversized",
  "preview_failed",
  "captions_external",
  "gif_no_audio",
]);
// A failed or unfinished opt-in scan is retriable locally. It must never
// be mistaken for permission to disclose the project or its click coordinates.
function markerBlock(p: StudioProject) {
  if (p.spokenMarkers && hasPrivateStudioMarker(p.speech, p.takes)) return "studio_marker_private";
  return studioMarkerIssue(p);
}
// A live warning is a projection. Space can change in either direction without a project revision.
function recordingSpace(p: StudioProject, freeBytes: number) {
  return p.status === "recording" && freeBytes < 512 * 1024 * 1024
    ? { ...p, warnings: [...p.warnings, "studio_storage_low"] }
    : p;
}

// Keep an unreadable take eligible for recovery even when earlier takes are editable.
function retryScreen(project: StudioProject) {
  return (
    project.status === "failed" &&
    ["studio_recording_interrupted", "studio_input_interrupted"].includes(project.error ?? "") &&
    !!project.pendingRecording &&
    (project.cameraUpload
      ? project.takes.length < project.cameraUpload.segment
      : project.takes.at(-1)?.screen !== project.pendingRecording)
  );
}

function checkMarkerAccess(p: StudioProject) {
  const blocked = markerBlock(p);
  if (blocked) issue(blocked, blocked === "studio_busy" ? 409 : 403);
}

async function readStudioTracks(
  store: StudioStore,
  takes: StudioTake[],
  timeline: StudioTimeline,
  warnings?: Set<string>,
  signal?: AbortSignal,
) {
  const tracks = new Map<string, StudioPointerSample[]>();
  const referenced = new Set(timeline.clips.map((c) => c.take));
  for (const take of takes) {
    signal?.throwIfAborted();
    if (!take.events || take.cursorEmbedded === true || !referenced.has(take.id)) continue;
    try {
      tracks.set(take.id, await readPointer(await store.asset(take.events)));
    } catch {
      if (!warnings) issue("studio_events_unavailable");
      warnings.add("clicks_unavailable");
    }
  }
  signal?.throwIfAborted();
  return tracks;
}

async function protectedSuggestions(
  store: StudioStore,
  takes: StudioTake[],
  timeline: StudioTimeline,
  tracks: Map<string, StudioPointerSample[]>,
  signal?: AbortSignal,
) {
  let playback = timeline;
  for (const take of takes) {
    if (!tracks.get(take.id)?.length) continue;
    const points = studioCoverPoints(timeline, take.id);
    if (!points.length) continue;
    const screen = await store.asset(take.screen);
    const windows = await coverPictures({ cwd: dirname(screen), signal }, screen, points, take.durationMs);
    playback = studioPictureTimeline(playback, take.id, windows);
  }
  return suggestStudioZooms(playback, tracks);
}

function reason(e: unknown) {
  return e instanceof Error && /^studio_[a-z_]+$/.test(e.message) ? e.message : "studio_processing_failed";
}
function importProbeError(error: unknown): never {
  if (["studio_ffprobe_failed", "studio_invalid_media", "studio_missing_screen"].includes(reason(error))) {
    issue("studio_invalid_media", 400);
  }
  throw error;
}
// FFprobe reports a family of demuxers for Matroska/WebM and QuickTime/MP4.
// Use the declaration only to disambiguate members of the detected family.
function videoPreviewMime(format: Awaited<ReturnType<typeof probe>>["format"], mime: string) {
  const formats = format?.format_name?.split(",");
  if (!formats) return mime;
  if (formats.includes("webm") || formats.includes("matroska")) {
    return formats.includes("webm") && (mime === "video/webm" || !formats.includes("matroska"))
      ? "video/webm"
      : "video/x-matroska";
  }
  if (formats.includes("mp4") || formats.includes("mov")) {
    const brand = format.tags?.major_brand?.trim();
    return brand === "qt" || (!brand && (mime === "video/quicktime" || !formats.includes("mp4")))
      ? "video/quicktime"
      : "video/mp4";
  }
  return formats.includes("ogg") ? "video/ogg" : null;
}

async function imageDimensions(file: string, mime: string, signal?: AbortSignal) {
  const handle = await open(file, "r");
  try {
    const header = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    const dimensions = probeImageDimensionsFromBytes(header.subarray(0, bytesRead), mime);
    if (dimensions || mime !== "image/jpeg" || bytesRead < header.length || header.readUInt16BE() !== 0xffd8)
      return dimensions;
    // JPEG APP segments can precede SOF by megabytes. Seek over their
    // payloads instead of loading the entire photo.
    let offset = 2;
    const marker = Buffer.alloc(9);
    for (;;) {
      signal?.throwIfAborted();
      const read = await handle.read(marker, 0, marker.length, offset);
      if (read.bytesRead < 4 || marker[0] !== 0xff) return null;
      const code = marker.readUInt8(1);
      if (code === 0xda || code === 0xd9) return null;
      if (code === 0xff || code === 1 || (code >= 0xd0 && code <= 0xd7)) {
        offset += code === 0xff ? 1 : 2;
        continue;
      }
      const size = marker.readUInt16BE(2);
      if (size < 2) return null;
      if (code >= 0xc0 && code <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(code) && size >= 7) {
        if (read.bytesRead < 9 || offset + 2 + size > (await handle.stat()).size) return null;
        const width = marker.readUInt16BE(7),
          height = marker.readUInt16BE(5);
        return width && height ? { width, height } : null;
      }
      offset += 2 + size;
    }
  } finally {
    await handle.close();
  }
}
function fresh(workspaceId: string, title?: string): StudioProject {
  const id = `vs-${randomUUID()}`;
  return {
    id,
    title: title || id.slice(0, 11),
    workspaceId,
    version: 0,
    status: "ready",
    updatedAt: Date.now(),
    takes: [],
    markers: [],
    timeline: { fps: 30, aspect: "16:9", backdrop: "lagoon", clips: [] },
    speech: [],
    warnings: [],
  };
}
const all = new WeakMap<HostInstance, StudioService>();
function isOperator(a: ComputerActor) {
  return (
    (a.kind === "local-operator" || a.kind === "browser") &&
    !a.agentPrincipal &&
    !a.companionPrincipal &&
    !a.deviceGrant &&
    !a.liveModel
  );
}
// Operation fingerprints must use the same field order as persisted timelines,
// including for callers that did not pass through HTTP parsing.
function normalizedEdit(input: StudioRequest): StudioRequest {
  if (!("timeline" in input) || !input.timeline) return input;
  const parsed = StudioTimeline.safeParse(input.timeline);
  if (!parsed.success) issue("studio_invalid_timeline", 400);
  return { ...input, timeline: parsed.data };
}
function captureBinding(workspace: string, input: StudioCaptureRequest, actor: ComputerActor) {
  if (!input.operationId) return;
  const request = createHash("sha256")
    .update(JSON.stringify([actor.kind, actor.actorId, workspace, StudioCaptureRequest.parse(input)]))
    .digest("hex");
  return { id: input.operationId, request };
}

function hasPointerEdits(p: StudioProject) {
  return (
    !!p.timeline.cursorEffects ||
    p.timeline.clips.some((c) => c.cursorRaw !== undefined || c.cursorHidden !== undefined)
  );
}

// Older SDKs validate the timeline and its clips strictly. Project reads
// remain compatible, while the stored revision is never rewritten here.
export async function studioResponse(
  result: StudioResult,
  cursorEffects: boolean,
  operator = false,
  fps120 = false,
  timelineV2 = false,
  shortcuts = false,
): Promise<StudioResult> {
  if (!timelineV2) {
    const {
      timelineV2: _v2,
      editOperations: _ops,
      markerReview: _markerReview,
      pictureWindows: _pictures,
      output: _output,
      ...capabilities
    } = result.capabilities;
    result = {
      ...result,
      capabilities,
      projects: result.projects.some((p) => requiresStudioUpgrade(p.timeline))
        ? result.projects.filter((p) => !requiresStudioUpgrade(p.timeline))
        : result.projects,
    };
  }
  if (!operator || !shortcuts) result = withoutShortcuts(result);
  if (!fps120) {
    const { fps120: _supported, ...capabilities } = result.capabilities;
    result = {
      ...result,
      capabilities,
      projects: result.projects.some((p) => p.timeline.fps === 120)
        ? result.projects.map((p) => (p.timeline.fps === 120 ? { ...p, timeline: { ...p.timeline, fps: 60 } } : p))
        : result.projects,
    };
  }
  if (cursorEffects) {
    if (!operator || !result.projects.some((p) => p.takes.some((t) => t.events && t.cursorEmbedded === false)))
      return result;
    const hand = await pointingHand();
    return hand ? { ...result, capabilities: { ...result.capabilities, pointingHand: hand } } : result;
  }
  const { cursorEffects: _supported, ...capabilities } = result.capabilities;
  return {
    ...result,
    capabilities,
    projects: result.projects.map((p) => {
      if (!hasPointerEdits(p)) return p;
      const { cursorEffects: _effects, clips, ...timeline } = p.timeline;
      return {
        ...p,
        timeline: { ...timeline, clips: clips.map(({ cursorHidden: _hidden, cursorRaw: _raw, ...clip }) => clip) },
      };
    }),
  };
}

export function studioFor(host: HostInstance) {
  let service = all.get(host);
  if (!service) {
    service = new StudioService(host);
    all.set(host, service);
  }
  return service;
}

export class StudioService {
  private host: HostInstance;
  private readonly editReviews = new StudioEditReviews();
  private readonly runtime: ReturnType<typeof studioRuntime>;
  constructor(host: HostInstance) {
    this.host = host;
    this.runtime = studioRuntime(host);
  }
  shutdown() {
    return this.runtime.shutdown();
  }
  private async transaction<T>(id: string, fn: () => Promise<T>) {
    if (this.runtime.disposed || this.runtime.busy.has(id)) issue("studio_busy");
    this.runtime.busy.add(id);
    try {
      return await fn();
    } catch (error) {
      checkStudioStorageError(error);
      throw error;
    } finally {
      this.runtime.busy.delete(id);
    }
  }
  private async current(store: StudioStore, id: string) {
    const p = await store.get(id);
    if (this.runtime.busy.has(id)) return p;
    const key = jobKey(store, id);
    if (
      !this.runtime.jobs.has(key) &&
      (p.status === "processing" || (p.progress === "codex" && p.agentId && Date.now() - p.updatedAt > 30000))
    ) {
      // A save can finish while the first read is in flight. Never publish
      // that stale snapshot over the newer revision or a live job.
      return this.transaction(id, async () => {
        const latest = await store.get(id);
        if (latest.version !== p.version || this.runtime.jobs.has(key)) return latest;
        if (latest.status === "processing")
          return store.save({ ...latest, status: "failed", progress: undefined, error: "studio_interrupted" });
        if (latest.progress === "codex" && latest.agentId && Date.now() - latest.updatedAt > 30000) {
          const agent = this.host.repo.agent(latest.agentId);
          if (!agent || agent.archived || ["idle", "failed", "done", "interrupted"].includes(agent.state)) {
            return store.save({
              ...latest,
              progress: undefined,
              warnings: [...latest.warnings, "studio_agent_unavailable"],
            });
          }
        }
        return latest;
      });
    }
    if (p.status === "recording" || retryScreen(p)) {
      const live = this.runtime.recordings.get(key);
      const ownsPath = () =>
        live && !live.recovering && this.host.repo.computerSession(live.session)?.recordingPath === live.dir;
      const interrupted = live && (live.monitor?.interruption || existsSync(join(live.dir, "studio.interrupted")));
      const inputTracks = live?.capture.separateCursor || live?.capture.shortcutHints;
      if (interrupted && ownsPath()) {
        const unknown = inputTracks ? "studio_input_stop_unknown" : "outcome_unknown";
        if (live.interruptDispatched) issue(unknown);
        // The native recorder has stopped accepting samples. Drain it once
        // to seal the playable prefix before inspecting it for recovery.
        await this.transaction(id, async () => {
          live.interruptDispatched = true;
          await this.host.computer
            .record(live.session, { action: "stop", ...(live.monitor && { studioMonitor: live.monitor }) }, live.actor)
            .catch(() => {
              if (ownsPath()) issue(unknown);
            });
          if (!this.host.repo.computerSession(live.session)?.recordingPath)
            await this.host.computer.closeSession(live.session, live.actor);
        });
      }
      if (!ownsPath()) {
        // Keep the in-memory failure until the revision is durable. A full
        // volume can reject both the native marker and the first recovery.
        if (live) {
          clearTimeout(live.controls?.timer);
          live.controls = undefined;
          live.recovering = true;
        }
        // Reattach a finalized take after a Host restart or emergency stop. Never dispatch post-production on recovery.
        const recovered = await this.transaction(id, async () => {
          const disk = await store.get(id);
          if (disk.status !== "recording" && !retryScreen(disk)) return disk;
          const cause =
            live?.monitor?.interruption ??
            (disk.pendingRecording && (await interruptionReason(store, disk.pendingRecording)));
          const inputLost = cause === "input" || (!cause && interrupted && inputTracks);
          if (cause === "microphone" && !disk.warnings.includes("studio_mic_interrupted"))
            disk.warnings.push("studio_mic_interrupted");
          let copyDir: string | undefined;
          if (disk.pendingRecording) {
            let take: StudioTake | undefined;
            try {
              ({ take, copyDir } = await recoverScreen(store, disk, disk.pendingRecording));
              disk.takes.push(take);
              disk.timeline.clips = roughCut(disk.takes, []);
              // A recovered fragment may use a copy. Keep its original binding
              // until the reserved camera segment has a final disposition.
              if (!disk.cameraUpload) disk.pendingRecording = undefined;
            } catch (error) {
              checkStudioStorageError(error);
              // An explicit reopen retries an unreadable source without writing
              // another failed revision or ever attaching to the previous take.
              if (disk.status === "failed") return disk;
            }
            const missing =
              ((cause === "microphone" || live?.capture.microphone) && !take?.mic) ||
              ((cause === "audio" || live?.capture.systemAudio || live?.capture.applicationAudio) && !take?.system);
            if (take && (missing || cause === "microphone" || cause === "audio")) {
              const warning = missing ? "studio_audio_missing" : "audio_duration_mismatch";
              if (!disk.warnings.includes(warning)) disk.warnings.push(warning);
            }
          }
          return store
            .save(
              {
                ...disk,
                status: "failed",
                sessionId: undefined,
                error:
                  inputLost || disk.error === "studio_input_interrupted"
                    ? "studio_input_interrupted"
                    : "studio_recording_interrupted",
              },
              true,
            )
            .catch(async (error) => {
              if (copyDir) await store.discardUnpublishedMedia(disk, copyDir);
              throw error;
            });
        });
        if (live && this.runtime.recordings.get(key) === live) this.runtime.forget(key);
        return recovered;
      }
    }
    // Never let a failed free-space probe break the operator's stop controls.
    return p.status === "recording" ? recordingSpace(p, await store.freeBytes().catch(() => Infinity)) : p;
  }
  private async studioCapabilities(human: boolean, refreshInputs = false) {
    const caps = human ? this.host.computerIpc.helloInfo()?.capabilities : undefined;
    const support = caps?.studioRecording === true;
    let driver = caps;
    if (
      refreshInputs &&
      (caps?.separateCursorTargets !== undefined || caps?.studioCursorEvents || caps?.studioShortcutHints)
    ) {
      const signal = AbortSignal.timeout(2000);
      driver = await Promise.all([
        this.host.computerIpc.hello(signal),
        this.host.computerIpc.permissionsStatus(signal),
      ]).then(
        ([hello, permissions]) =>
          permissions.accessibility &&
          permissions.screen_recording &&
          !permissions.restart_required &&
          !permissions.restartRequired
            ? hello.capabilities
            : { ...hello.capabilities, separateCursorTargets: [], studioShortcutHints: false },
        () => undefined,
      );
    }
    const input = studioInputs(
      driver,
      !!(driver?.studioCursorEvents || driver?.separateCursorTargets || driver?.studioShortcutHints) &&
        !this.host.computer.canRecordStudioInputs(),
    );
    return {
      fps120: true,
      timelineV2: true,
      editOperations: true,
      markerReview: human,
      captureOperations: human,
      captureControlGuard: human,
      pictureWindows: human,
      ...input,
      shortcutDisplay: human && process.platform === "darwin",
      cursorEffects: true,
      recording: !!caps?.targetedRecording,
      microphone: support,
      ...(support && caps?.studioMicrophoneSelection ? { microphoneSelection: true } : {}),
      camera: !!caps?.targetedRecording,
      cameraMp4: !!caps?.targetedRecording,
      cameraChunks: human,
      cameraAbandon: human,
      systemAudio: support && this.host.computer.canRecordStudioSystemAudio(),
      applicationAudio: support && !!caps?.studioApplicationAudio && this.host.computer.canRecordStudioAppAudio(),
      region: support && caps.studioDisplayGeometry === true,
      controlsExclusion: support,
      cameraCutout: !!caps?.targetedRecording && process.platform === "darwin",
    };
  }
  async request(
    workspace: string,
    root: string,
    request: StudioRequest,
    actor: ComputerActor,
    cursorEffects = true,
    fps120 = true,
    timelineV2 = true,
    shortcuts = true,
  ): Promise<StudioResult> {
    const store = new StudioStore(this.host.config.dataDir, workspace, root, this.runtime.assets);
    const input = normalizedEdit(request);
    const agent = actor.agentPrincipal;
    const human = isOperator(actor);
    const readonly = input.action === "list" || input.action === "get" || input.action === "suggest";
    if (
      !human &&
      (actor.kind !== "agent" ||
        actor.companionPrincipal ||
        actor.deviceGrant ||
        actor.liveModel ||
        !agent ||
        agent.workspaceId !== workspace ||
        agent.scopeFence ||
        (!readonly && agent.readOnly))
    )
      issue("studio_forbidden", 403);
    if (!human && !studioAgentAction(input)) issue("studio_forbidden", 403);
    const assignment = agent ? studioAssignment(this.host, agent.agentId) : undefined;
    if (assignment && agent) {
      checkAssignedRequest(assignment, input);
      this.checkAgent(workspace, agent.agentId);
      if (!timelineV2 || !cursorEffects || !fps120) issue("studio_upgrade_required");
    }
    // The camera stops at the operator's click. Permission checks for the
    // next segment and cold encoder discovery must not extend this screen.
    const stopping = input.action === "pause" || input.action === "stop";
    const capabilities = {
      ...(await this.studioCapabilities(
        human && !stopping,
        input.action === "list" ||
          ("capture" in input && !!(input.capture.separateCursor || input.capture.shortcutHints)),
      )),
      output: stopping ? undefined : await studioOutputCapabilities(input.action === "render"),
    };
    if ("capture" in input && input.capture.shortcutHints && (!shortcuts || !capabilities.shortcutHints))
      issue("studio_input_unavailable");
    if (input.action === "scan") {
      return this.transaction(`inbox-${workspace}`, async () => {
        const result = await scanStudioInbox(root, async (files, key) => {
          const projectId =
            "vs-" +
            [key.slice(0, 8), key.slice(8, 12), key.slice(12, 16), key.slice(16, 20), key.slice(20, 32)].join("-");
          if (await store.has(projectId)) return "";
          const item = await this.importMedia(
            store,
            { ...fresh(workspace, files.title || files.screen.slice(-150)), id: projectId },
            { action: "import", ...files },
            actor,
            fps120,
          );
          if (input.autoEdit) {
            await this.enqueue(store, item, actor, "analyze", undefined, undefined, timelineV2);
            await this.runtime.jobs.get(jobKey(store, projectId))?.done;
          }
          return item.id;
        });
        return {
          projects: await mapStudioProjects(result.projects, (id) => store.get(id)),
          capabilities,
          scan: { failed: result.failed, skipped: result.skipped },
        };
      });
    }
    if ("id" in input && this.runtime.starting.has(jobKey(store, input.id))) issue("studio_busy");
    if (input.action === "list") {
      const entries = (await store.list()).filter(
        (p) => !this.runtime.starting.has(jobKey(store, p.id)) && (timelineV2 || !requiresStudioUpgrade(p.timeline)),
      );
      // Only an operator may trigger media recovery or persist interrupted state.
      if (!human)
        return withoutShortcuts({
          projects: entries.filter((p) => p.progress !== "codex" && !markerBlock(p)),
          capabilities,
        });
      const projects = await mapStudioProjects(entries, async (p): Promise<StudioProject> => {
        if (p.status !== "recording" && p.status !== "processing") return p;
        try {
          return await this.current(store, p.id);
        } catch (error) {
          if (!(error instanceof FileAccessError && error.code === "studio_disk_space")) throw error;
          // Only project a failed recovery. A direct open will retry from the
          // original revision with its screen source and camera reservation.
          const key = jobKey(store, p.id);
          const latest = await store.get(p.id);
          const recording = this.runtime.recordings.get(key);
          if (
            latest.version !== p.version ||
            latest.status !== p.status ||
            (recording && !recording.recovering) ||
            this.runtime.jobs.has(key)
          )
            return latest;
          return { ...latest, status: "failed", sessionId: undefined, progress: undefined, error: error.code };
        }
      });
      return {
        projects,
        capabilities,
      };
    }
    if (input.action === "get" && !human && input.version !== undefined) checkMarkerAccess(await store.get(input.id));
    if (input.action === "get") {
      if (input.captureOperation) {
        const lookup = studioCaptureLookup(input.captureOperation);
        const binding = captureBinding(workspace, input.captureOperation, actor);
        if (!human || !binding || lookup?.id !== input.id) issue("studio_forbidden", 403);
        const check = (p: StudioProject) => {
          if (p.lastOperation?.id !== binding.id || p.lastOperation.request !== binding.request)
            issue("studio_version_conflict");
          if (!timelineV2 && requiresStudioUpgrade(p.timeline)) issue("studio_upgrade_required");
        };
        // Check ownership before invoking current(), and again after any concurrent change.
        check(await store.get(input.id));
        const project = await this.current(store, input.id);
        check(project);
        if (project.status === "recording") {
          const live = this.active(store, project, actor);
          if (live.session !== project.sessionId) issue("studio_version_conflict");
          if (
            input.confirmSessionId &&
            (live.session !== input.confirmSessionId || !this.runtime.confirmControls(live))
          )
            issue("studio_version_conflict");
        } else if (input.confirmSessionId) issue("studio_version_conflict");
        const result = { projects: [project], capabilities };
        return shortcuts ? result : withoutShortcuts(result);
      }
      if (input.operation) {
        if (!timelineV2) issue("studio_upgrade_required");
        const current = await store.get(input.id);
        if (!human) checkMarkerAccess(current);
        assignedScope(current, input, actor, assignment);
        const { edit, saved } = await originalStudioEdit(store, current, input.operation, actor);
        if (!human) checkMarkerAccess(saved);
        const result = { projects: [saved], capabilities, edit };
        return human && shortcuts ? result : withoutShortcuts(result);
      }
      if (!timelineV2 && requiresStudioUpgrade((await store.get(input.id)).timeline)) issue("studio_upgrade_required");
      if (agent && input.version !== undefined) assignedScope(await store.get(input.id), input, actor, assignment);
      const p =
        human && input.version === undefined
          ? await this.current(store, input.id)
          : await store.get(input.id, input.version);
      if (input.version === undefined) assignedScope(p, input, actor, assignment);
      if (!timelineV2 && requiresStudioUpgrade(p.timeline)) issue("studio_upgrade_required");
      if (!human) checkMarkerAccess(p);
      const result = { projects: [p], capabilities };
      return human && shortcuts ? result : withoutShortcuts(result);
    }
    if (input.action === "pictureWindows") {
      if (!human || !timelineV2) issue("studio_forbidden", 403);
      const project = await store.get(input.id);
      if (project.version !== input.version) issue("studio_version_conflict");
      const take = project.takes.find((t) => t.id === input.takeId);
      if (!take || input.points.some((ms) => ms > take.durationMs)) issue("studio_invalid_timeline", 400);
      const screen = await store.asset(take.screen);
      const pictureWindows = await coverPictures(
        { cwd: dirname(screen), signal: undefined },
        screen,
        input.points,
        take.durationMs,
      );
      if ((await store.get(input.id)).version !== input.version) issue("studio_version_conflict");
      return { projects: [], capabilities, pictureWindows };
    }
    if (input.action === "suggest" || input.action === "reviewEdit") {
      if (!timelineV2) issue("studio_upgrade_required");
      const p = await store.get(input.id);
      if (input.action === "suggest") checkMarkerAccess(p);
      const scope = assignedScope(p, input, actor, assignment);
      if (p.version !== input.version) issue("studio_version_conflict");
      const timeline = input.timeline ?? p.timeline;
      if (agent && (p.timeline.clips.some((c) => c.showShortcuts) || timeline.clips.some((c) => c.showShortcuts)))
        issue("studio_version_conflict");
      if (!studioTimelineValid(timeline, p.takes)) issue("studio_invalid_timeline", 400);
      if (!studioRequestFits(input)) issue("studio_invalid_timeline", 413);
      if (input.action === "reviewEdit")
        return { projects: [], capabilities, reviewId: this.editReviews.prepare(p, timeline, actor, input.unlock) };
      checkStudioLocks(p.timeline, timeline, false);
      if (p.timeline.schemaVersion === 2 && !timeline.schemaVersion) issue("studio_upgrade_required");
      if (studioProtectionReduced(p.timeline, timeline)) issue("studio_protection_review");
      const tracks = await readStudioTracks(store, p.takes, timeline);
      const suggestions = { version: p.version, ...(await protectedSuggestions(store, p.takes, timeline, tracks)) };
      const allowed = scope?.clipIds;
      if (allowed)
        suggestions.effects = suggestions.effects.filter((effect) =>
          effect.parts.every((part) => allowed.includes(part.clipId)),
        );
      const current = await store.get(p.id);
      checkMarkerAccess(current);
      if (current.version !== p.version) issue("studio_version_conflict");
      return { projects: [], capabilities, suggestions };
    }
    const lookup = "capture" in input ? studioCaptureLookup(input) : undefined;
    const id = "id" in input ? input.id : input.action === "start" ? (lookup?.id ?? "start") : randomUUID();
    let edit: StudioResult["edit"];
    const release = store.holdAssets(input);
    const result = await this.transaction(id, async () => {
      const existing = "id" in input || (!!lookup && (await store.has(id)));
      const p = existing ? await store.get(id) : fresh(workspace, "title" in input ? input.title : undefined);
      if (!existing && lookup) p.id = lookup.id;
      if ("sessionId" in input && input.sessionId && (p.status !== "recording" || input.sessionId !== p.sessionId))
        issue("studio_version_conflict");
      if ((!human && input.action !== "cancel") || input.action === "render") checkMarkerAccess(p);
      const scope = assignedScope(p, input, actor, assignment);
      if (
        !timelineV2 &&
        (requiresStudioUpgrade(p.timeline) ||
          ("timeline" in input && input.timeline && requiresStudioUpgrade(input.timeline)))
      )
        issue("studio_upgrade_required");
      if (
        (input.action === "save" || input.action === "render") &&
        input.operationId &&
        p.lastOperation?.id === input.operationId
      ) {
        if (p.lastOperation.request !== studioOperation(input, actor)?.request) issue("studio_version_conflict");
        if (timelineV2)
          edit = (
            await originalStudioEdit(
              store,
              p,
              { action: input.action, version: input.version, operationId: input.operationId },
              actor,
            )
          ).edit;
        return p;
      }
      if (input.action === "cancel") {
        const job = this.runtime.jobs.get(jobKey(store, p.id));
        if (!job) issue("studio_not_processing");
        if (
          (input.version !== undefined && p.version !== input.version) ||
          (input.operationId && p.lastOperation?.id !== input.operationId)
        )
          issue("studio_version_conflict");
        if (agent && job.ownerAgentId !== agent.agentId) issue("studio_forbidden", 403);
        job.controller.abort();
        await job.done;
        const cancelled = await store.get(p.id);
        if (!human) checkMarkerAccess(cancelled);
        return cancelled;
      }
      if (this.runtime.jobs.has(jobKey(store, p.id))) issue("studio_busy");
      const binding = "capture" in input ? captureBinding(workspace, input, actor) : undefined;
      if (binding && existing && (input.action === "start" || p.lastOperation?.id === binding.id)) {
        if (p.lastOperation?.id !== binding.id || p.lastOperation.request !== binding.request)
          issue("studio_version_conflict");
        // An exact retry is a receipt read, even when the same take still needs
        // its camera. The checkpoint may outlive the native recorder.
        return human && p.status === "recording" ? null : p;
      }
      if (
        p.warnings.includes("studio_camera_pending") &&
        (["resume", "render", "analyze", "reviewMarkers"].includes(input.action) ||
          (p.cameraUpload && input.action === "save"))
      )
        issue("studio_track_missing");
      if ("agentId" in input && input.agentId && input.action !== "stop") this.checkAgent(workspace, input.agentId);
      switch (input.action) {
        case "start":
        case "resume": {
          if (input.action === "resume" && input.version !== undefined && p.version !== input.version)
            issue("studio_version_conflict");
          if (input.action === "resume" && p.status !== "paused") issue("studio_not_paused");
          p.lastOperation = binding;
          if (input.action === "start" && input.agentId) p.agentId = input.agentId;
          const key = jobKey(store, p.id);
          this.runtime.starting.add(key);
          const started = await this.start(store, p, input.capture, actor, capabilities).finally(() =>
            this.runtime.starting.delete(key),
          );
          const session = started.sessionId;
          if (input.guardControls && session) {
            const dir = this.runtime.recordings.get(key)?.dir;
            this.runtime.guardControls(key, p.id, async () => {
              if (dir && this.host.repo.computerSession(session)?.recordingPath === dir)
                await this.host.computer.closeSession(session, actor);
            });
          }
          return started;
        }
        case "mark": {
          const r = this.active(store, p, actor);
          p.markers.push(Math.max(0, Date.now() - r.start));
          return store.save(p);
        }
        case "pause":
        case "stop": {
          if (input.action === "stop" && p.status !== "recording" && p.status !== "paused") return p;
          if (p.status === "recording") await this.finish(store, p, actor);
          else if (input.action === "pause") issue("studio_not_recording");
          const paused = input.action === "pause";
          // Until the opt-in microphone scan finishes, neither a delayed
          // camera upload nor cancellation may expose unreviewed presses.
          if (p.spokenMarkers && !p.speech.length && !p.warnings.includes("studio_marker_review"))
            p.warnings.push("studio_marker_review");
          const saved = await store.save(
            { ...p, status: paused ? "paused" : "ready", markers: [], sessionId: undefined },
            true,
          );
          if (
            input.action === "stop" &&
            input.autoEdit &&
            !studioAudioBlocksAnalysis(saved) &&
            !saved.warnings.includes("studio_camera_pending")
          )
            return this.enqueue(store, saved, actor, "analyze", input.agentId, undefined, timelineV2);
          return saved;
        }
        case "import": {
          const saved = await this.importMedia(store, p, input, actor, fps120);
          return input.agentId
            ? this.enqueue(store, saved, actor, "analyze", input.agentId, undefined, timelineV2)
            : saved;
        }
        case "reviewMarkers": {
          if (!timelineV2) issue("studio_upgrade_required");
          if (input.version !== p.version) issue("studio_version_conflict");
          const reason = markerBlock(p);
          if (reason === "studio_marker_private") issue(reason, 403);
          if (
            p.pendingRecording ||
            p.status === "recording" ||
            p.status === "paused" ||
            !p.takes.length ||
            (reason !== "studio_marker_review" && reason !== "studio_transcription_unavailable")
          )
            issue("studio_not_ready");
          if (studioMarkerNeedsConfirmation(p) && !input.acknowledgeMissingAudio) issue("studio_track_missing");
          return this.enqueue(store, p, actor, "reviewMarkers");
        }
        case "analyze":
        case "save":
        case "render": {
          if (p.status === "recording" || p.status === "paused" || !p.takes.length || retryScreen(p))
            issue("studio_not_ready");
          if ((!human || !shortcuts) && p.timeline.clips.some((c) => c.showShortcuts)) issue("studio_version_conflict");
          if (input.action === "analyze") {
            if ((agent || input.version !== undefined || input.editScope) && input.version !== p.version)
              issue("studio_version_conflict");
            if (input.editScope && (!timelineV2 || !input.agentId)) issue("studio_upgrade_required");
            if (input.editScope?.clipIds?.some((id) => !p.timeline.clips.some((c) => c.id === id)))
              issue("studio_invalid_timeline", 400);
            return this.enqueue(
              store,
              p,
              actor,
              "analyze",
              input.agentId,
              input.instructions,
              timelineV2,
              input.editScope,
            );
          }
          if (p.version !== input.version) issue("studio_version_conflict");
          // A legacy client saw a reduced timeline. Refuse a replacement
          // that would silently reset the effects it could not display.
          if ((!cursorEffects && hasPointerEdits(p)) || (!fps120 && p.timeline.fps === 120))
            issue("studio_version_conflict");
          if ((!human || !shortcuts) && input.timeline.clips.some((c) => c.showShortcuts))
            issue("studio_version_conflict");
          if (input.timeline.clips.some((c) => c.showShortcuts) && !capabilities.shortcutDisplay)
            issue("studio_input_unavailable");
          if (!studioTimelineValid(input.timeline, p.takes)) issue("studio_invalid_timeline", 400);
          if (!studioRequestFits(input)) issue("studio_invalid_timeline", 413);
          if (agent && input.timeline.wallpaper && input.timeline.wallpaper !== p.timeline.wallpaper)
            issue("studio_forbidden", 403);
          if (timelineV2) edit = describeStudioEdit(p, input, scope);
          if (input.action === "render") {
            const first = p.takes.find((take) => take.id === input.timeline.clips[0]?.take);
            if (!first) issue("studio_unknown_take", 400);
            const problem = studioOutputIssue(studioOutputPlan(input.timeline, first), capabilities.output, fps120);
            if (problem) issue(problem, 400);
            // Reject missing sources before replacing a completed revision.
            const referenced = new Set(input.timeline.clips.map((clip) => clip.take));
            for (const take of p.takes) {
              if (referenced.has(take.id)) await store.absolute(take);
            }
          }
          if (input.timeline.wallpaper) await store.asset(input.timeline.wallpaper);
          this.editReviews.validate(p, input, actor);
          if (p.timeline.schemaVersion === 2 && !input.timeline.schemaVersion) issue("studio_upgrade_required");
          if (input.action === "render" && p.warnings.includes("studio_camera_pending")) issue("studio_track_missing");
          if (input.timeline.mix) {
            if (agent) {
              const current = new Set(studioMixRegions(p.timeline.mix).map((r) => r.path));
              if (studioMixRegions(input.timeline.mix).some((r) => !current.has(r.path)))
                issue("studio_forbidden", 403);
            }
            await store.audioFiles(input.timeline.mix);
          }

          const edited = await store.save(
            {
              ...p,
              timeline: input.timeline,
              agentEdit: undefined,
              lastOperation: studioOperation(input, actor),
              warnings: p.warnings.filter((warning) => !deliveryWarnings.has(warning)),
              status: "ready",
              error: undefined,
              progress: undefined,
              outputs: undefined,
            },
            true,
          );
          return input.action === "save" ? edited : this.enqueue(store, edited, actor, "render");
        }
      }
    }).finally(release);
    if (!result) {
      // Reconcile outside the write lock through the normal operator lookup.
      if (!lookup) issue("studio_version_conflict");
      return this.request(workspace, root, lookup, actor, cursorEffects, fps120, timelineV2, shortcuts);
    }
    const response = {
      projects: [result],
      capabilities: stopping
        ? {
            ...(await this.studioCapabilities(human, input.action === "pause")),
            output: await studioOutputCapabilities(),
          }
        : capabilities,
      ...(edit && { edit }),
    };
    return human && shortcuts ? response : withoutShortcuts(response);
  }
  private async importMedia(
    store: StudioStore,
    p: StudioProject,
    input: Extract<StudioRequest, { action: "import" }>,
    actor: ComputerActor,
    fps120: boolean,
  ) {
    const root = store.root;
    const agent = actor.agentPrincipal;
    const paths = { screen: input.screen, mic: input.mic, camera: input.camera, system: input.system };
    if (agent && [...Object.values(paths), input.subtitles].some((path) => path?.startsWith(`${STUDIO_MEDIA_PREFIX}/`)))
      issue("studio_forbidden", 403);
    const screen = await store.asset(paths.screen);
    const { sourceFps, ...media } = await inspectStudio(screen).catch(importProbeError);
    p.timeline.fps = sourceFps === 120 && !fps120 ? 60 : sourceFps;
    const take: StudioTake = { id: "take-1", ...paths, markers: [], ...media };
    const src = await store.absolute(take);
    for (const k of ["mic", "system", "camera"] as const) {
      const path = src[k];
      if (!path) continue;
      const track = await probe({ cwd: root, signal: undefined }, path).catch(importProbeError);
      if (k === "camera" ? !track.video : !track.audio) issue("studio_invalid_media", 400);
      if (k === "camera") take.cameraDurationMs = cameraVideoDuration(track);
    }
    if (src.mic) take.waveform = await waveform({ cwd: root, signal: undefined }, src.mic, take.durationMs);
    p.takes = [take];
    if (input.subtitles) {
      const sub = await store.asset(input.subtitles);
      if ((await stat(sub)).size > 4 * 1024 * 1024) issue("studio_subtitles_too_large", 413);
      try {
        p.speech = parseStudioSubtitles(
          new TextDecoder("utf8", { fatal: true }).decode(await readFile(sub)),
          take.id,
          take.durationMs,
        );
      } catch {
        issue("studio_invalid_subtitles", 400);
      }
    }
    p.timeline.clips = roughCut(p.takes, p.speech);
    p.agentId = input.agentId ?? agent?.agentId;
    const saved = await store.save(p, true);
    return saved;
  }
  private checkAgent(workspace: string, id: string) {
    const a = this.host.repo.agent(id);
    if (
      !a ||
      a.workspaceId !== workspace ||
      a.executor !== "codex" ||
      a.archived ||
      a.nativeSubagent ||
      !isBuiltinSkillEnabled("ramulus-video-studio", a.builtinSkills) ||
      a.permissionMode === "read-only" ||
      a.scopeFence
    )
      issue("studio_agent_unavailable", 403);
  }
  private active(store: StudioStore, p: StudioProject, actor: ComputerActor) {
    const r = this.runtime.recordings.get(jobKey(store, p.id));
    if (!r || r.recovering || r.actor.actorId !== actor.actorId || p.status !== "recording")
      issue("studio_not_recording");
    return r;
  }
  private async start(
    store: StudioStore,
    p: StudioProject,
    capture: StudioCapture,
    actor: ComputerActor,
    inputs: StudioResult["capabilities"],
  ) {
    const computer = this.host.computer;
    if (capture.systemAudio && !computer.canRecordStudioSystemAudio()) issue("studio_system_audio_protected", 409);
    if (capture.cameraChunks && !capture.camera) issue("studio_camera_invalid", 400);
    await mkdir(store.data, { recursive: true, mode: 0o700 });
    const freeBytes = await store.freeBytes();
    if (freeBytes < 256 * 1024 * 1024) issue("studio_disk_space");
    const session = await computer.openSession(
      { workspaceId: p.workspaceId, targetId: capture.targetId, lifecycle: "task", reuse: false },
      actor,
    );
    let started = false;
    let pending: { path: string; rollback: () => Promise<void> } | undefined;
    try {
      const { target } = session;
      const caps = this.host.computerIpc.helloInfo()?.capabilities;
      if (!caps?.targetedRecording) issue("studio_unsupported");
      if (capture.microphoneName && (!capture.microphone || !caps.studioRecording || !caps.studioMicrophoneSelection))
        issue("studio_mic_unavailable", 409);
      if (
        capture.cameraWindowId !== undefined &&
        (!capture.camera || target.kind !== "display" || !caps.studioRecording)
      )
        issue("studio_invalid_target", 400);
      if (
        capture.applicationAudio &&
        (!caps.studioApplicationAudio ||
          target.kind !== "window" ||
          capture.systemAudio ||
          !computer.canRecordStudioAppAudio())
      )
        issue("studio_invalid_target", 400);
      if (capture.cameraCutout && (!capture.camera || process.platform !== "darwin"))
        issue("studio_invalid_target", 400);
      const excluded = [capture.cameraWindowId, capture.notesWindowId, capture.controlsWindowId].filter(
        (id): id is number => id !== undefined,
      );
      if (
        excluded.length &&
        (!caps.studioRecording || target.kind !== "display" || new Set(excluded).size !== excluded.length)
      )
        issue("studio_invalid_target", 400);
      if (
        (capture.microphone || capture.systemAudio || capture.applicationAudio || capture.region) &&
        !caps.studioRecording
      )
        issue("studio_unsupported");
      if (capture.separateCursor || capture.shortcutHints) {
        if (
          !caps.studioRecording ||
          !computer.canRecordStudioInputs(target) ||
          (!capture.inputSource && (target.kind === "display" || !!p.lastOperation)) ||
          (capture.inputSource && !studioInputMatches(capture.inputSource, target)) ||
          (capture.separateCursor && !studioCursorAllowed(inputs, capture.region ? "region" : target.kind)) ||
          (capture.shortcutHints && (!inputs.shortcutHints || target.kind !== "window"))
        )
          issue("studio_input_unavailable");
      }
      const region = capture.region;
      if ((region && target.kind !== "display") || (capture.systemAudio && (target.kind !== "display" || region)))
        issue("studio_invalid_target", 400);
      if (p.status === "paused" && p.regionSource && target.kind === "display" && !region)
        issue("studio_region_changed");
      if (region && !caps.studioDisplayGeometry) issue("studio_unsupported");
      const crop = region
        ? {
            x: Math.ceil(target.bounds.width * region.x),
            y: Math.ceil(target.bounds.height * region.y),
            width:
              Math.floor(target.bounds.width * (region.x + region.width)) - Math.ceil(target.bounds.width * region.x),
            height:
              Math.floor(target.bounds.height * (region.y + region.height)) -
              Math.ceil(target.bounds.height * region.y),
          }
        : undefined;
      if (crop && (crop.width < 2 || crop.height < 2)) issue("studio_invalid_target", 400);
      // Bind legacy resumes to the actual rounded crop. A fresh picker can
      // reselect a region, but cannot turn a previous crop into a whole screen.
      const source = crop
        ? createHash("sha256")
            .update(JSON.stringify([capture.targetId, studioInputSource(target), crop]))
            .digest("hex")
        : undefined;
      if (
        crop &&
        (target.onCurrentSpace === false ||
          (capture.inputSource ? !studioInputMatches(capture.inputSource, target) : !!p.lastOperation) ||
          (p.status === "paused" &&
            p.regionSource !== source &&
            (!capture.inputSource ||
              (p.regionSource && crop.width === target.bounds.width && crop.height === target.bounds.height))))
      )
        issue("studio_region_changed");
      p.regionSource = source;
      const take = `take-${p.takes.length + 1}`;
      const dir = await store.createDir(p.id, `${take}-v2-${randomUUID()}`);
      const pendingRecording = await store.path(join(dir, "recording.mp4"));
      const cameraUpload = capture.cameraChunks
        ? await reserveCamera(store, p, actor, session.id, pendingRecording, capture.cameraCutout === true)
        : undefined;
      const start = Date.now();
      // Recovery may see this as the only committed record of the operator's opt-in.
      // Gate Agent reads and exports before the native recording can be reattached.
      const spokenMarkers = !!(p.spokenMarkers || capture.spokenMarkers);
      const warnings = new Set(p.warnings);
      if (spokenMarkers) warnings.add("studio_marker_review");
      if (capture.camera) warnings.add("studio_camera_pending");
      const prepared = await store.prepareRecording(
        {
          ...p,
          status: "recording",
          timeline: {
            ...p.timeline,
            fps: p.takes.length && p.timeline.fps > capture.fps ? p.timeline.fps : capture.fps,
          },
          captureStartedAt: start,
          pendingRecording,
          cameraUpload,
          ...(spokenMarkers ? { spokenMarkers } : {}),
          warnings: [...warnings],
          sessionId: session.id,
          markers: [],
        },
        selectedTracks(capture),
      );
      pending = { path: join(dir, "recording.mp4"), rollback: prepared.rollback };
      const monitor = {};
      await computer.record(
        session.id,
        {
          action: "start",
          fps: capture.fps,
          quality: "high",
          outputPath: dir,
          // Also identify screen-only Studio takes on targeted-only drivers.
          studioTarget: target,
          studioMonitor: monitor,
          ...(caps.studioRecording
            ? {
                studio: {
                  microphone: capture.microphone,
                  ...(capture.microphoneName ? { microphone_name: capture.microphoneName } : {}),
                  ...(excluded.length ? { excluded_window_ids: excluded } : {}),
                  ...(capture.applicationAudio ? { application_audio: true } : {}),
                  system_audio: capture.systemAudio,
                  hide_cursor: capture.separateCursor ?? false,
                  cursor_events: capture.separateCursor ?? false,
                  ...(capture.shortcutHints ? { shortcut_hints: true } : {}),
                  ...(crop ? { region: crop } : {}),
                },
              }
            : {}),
        },
        actor,
      );
      const remaining = await store.freeBytes().catch(() => freeBytes);
      if (remaining < 128 * 1024 * 1024) issue("studio_disk_space");
      this.runtime.recordings.set(jobKey(store, p.id), {
        dir,
        start,
        capture,
        session: session.id,
        actor,
        take,
        monitor,
      });
      started = true;
      return recordingSpace(prepared.saved, remaining);
    } catch (error) {
      if (capture.microphoneName && error instanceof Error && error.message.includes("studio_mic_unavailable"))
        issue("studio_mic_unavailable", 409);
      throw error;
    } finally {
      if (!started) {
        this.runtime.forget(jobKey(store, p.id));
        await computer.closeSession(session.id, actor);
        // A failed start can still have sealed a useful prefix. Only roll
        // back a confirmed empty take once its writer has closed.
        if (pending) {
          const size = await stat(pending.path).then(
            (f) => f.size,
            (err: NodeJS.ErrnoException) => (err.code === "ENOENT" ? 0 : undefined),
          );
          if (size === 0) await pending.rollback();
        }
      }
    }
  }
  private async finish(store: StudioStore, p: StudioProject, actor: ComputerActor) {
    const r = this.active(store, p, actor);
    const result = await this.host.computer.record(
      r.session,
      { action: "stop", ...(r.monitor && { studioMonitor: r.monitor }) },
      actor,
    );
    this.runtime.forget(jobKey(store, p.id));
    if (!this.host.repo.computerSession(r.session)?.recordingPath)
      await this.host.computer.closeSession(r.session, actor);
    if (result.path !== join(r.dir, "recording.mp4")) issue("studio_missing_screen");
    const media = await inspectStudio(result.path);
    const meta = await studioInputManifest(r.dir);
    const origin = (await screenStart(r.dir, r.start, meta?.screenStartedAtMs)) ?? r.start;
    const take: StudioTake = {
      screenStartedAtMs: origin,
      ...media,
      id: r.take,
      ...(r.capture.cameraCutout ? { cameraCutout: true } : {}),
      screen: await store.path(result.path),
      markers: p.markers.map((ms) => Math.max(0, Math.min(media.durationMs, ms + r.start - origin))),
    };
    const tracks = selectedTracks(r.capture);
    for (const [key, name] of [
      ["system", "system.wav"],
      ["mic", "mic.wav"],
    ] as const) {
      if (!tracks[key]) continue;
      const abs = join(r.dir, name);
      if (existsSync(abs)) take[key] = await store.path(abs);
    }
    await attachStudioInputs(r.dir, store, take, meta, tracks, p);
    if (take.mic)
      take.waveform = await waveform({ cwd: r.dir, signal: undefined }, await store.asset(take.mic), take.durationMs);
    if ((r.capture.microphone && !take.mic) || ((r.capture.applicationAudio || r.capture.systemAudio) && !take.system))
      p.warnings.push("studio_audio_missing");
    if (r.capture.microphone && (await interruptionReason(store, take.screen)) === "microphone")
      p.warnings.push("studio_mic_interrupted");
    p.warnings = [...new Set(p.warnings)];
    if (take.screenStartedAtMs && p.captureStartedAt)
      take.cameraOffsetMs = Math.round(p.captureStartedAt - take.screenStartedAtMs);
    p.pendingRecording = undefined;
    p.captureStartedAt = undefined;
    p.spokenMarkers = !!p.spokenMarkers || r.capture.spokenMarkers === true;
    p.takes.push(take);
    p.timeline.clips = roughCut(p.takes, []);
  }
  async wallpaper(workspace: string, root: string, id: string, blob: ArrayBuffer) {
    const store = new StudioStore(this.host.config.dataDir, workspace, root, this.runtime.assets);
    await store.get(id);
    if (!blob.byteLength || blob.byteLength > 32 * 1024 * 1024) issue("studio_invalid_wallpaper", 400);
    const data = new Uint8Array(blob);
    const match = ["jpeg", "webp", "png"]
      .map((kind) => ({ kind, dimensions: probeImageDimensionsFromBytes(data, `image/${kind}`) }))
      .find(
        (candidate) =>
          candidate.dimensions &&
          candidate.dimensions.width * candidate.dimensions.height <= 48_000_000 &&
          Math.min(candidate.dimensions.width, candidate.dimensions.height) >= 2,
      );
    if (!match?.dimensions) issue("studio_invalid_wallpaper", 400);
    const asset = await store.createAsset({
      name: `wallpaper-${id}.${match.kind}`,
      mime: `image/${match.kind}`,
      size: data.byteLength,
      kind: "image",
      width: match.dimensions.width,
      height: match.dimensions.height,
      bytes: data,
    });
    return { path: asset.path };
  }
  async listAssets(workspace: string, root: string) {
    return new StudioStore(this.host.config.dataDir, workspace, root, this.runtime.assets).listAssets();
  }
  async importAsset(
    workspace: string,
    root: string,
    name: string,
    mime: string,
    blob: ArrayBuffer | AsyncIterable<Uint8Array>,
    signal?: AbortSignal,
  ): Promise<StudioAsset> {
    const store = new StudioStore(this.host.config.dataDir, workspace, root, this.runtime.assets);
    const normalizedMime = mime.split(";")[0]?.trim().toLowerCase() || "application/octet-stream";
    const kind: StudioAsset["kind"] = normalizedMime.startsWith("image/")
      ? "image"
      : normalizedMime.startsWith("video/")
        ? "video"
        : normalizedMime.startsWith("audio/")
          ? "audio"
          : "other";
    return store.createAsset({
      name,
      mime: normalizedMime,
      kind,
      bytes: blob instanceof ArrayBuffer ? new Uint8Array(blob) : blob,
      signal,
      async inspect(file) {
        if (kind === "image") {
          const dimensions = await imageDimensions(file, normalizedMime, signal);
          if (!dimensions || dimensions.width * dimensions.height > 80_000_000) issue("studio_invalid_media", 400);
          return dimensions;
        }
        if (kind === "video" || kind === "audio") {
          const result = await probe({ cwd: store.libraryRoot, signal }, file).catch(importProbeError);
          if (kind === "video" ? !result.video : !result.audio) issue("studio_invalid_media", 400);
          return {
            ...(kind === "video" ? { previewMime: videoPreviewMime(result.format, normalizedMime) } : {}),
            durationMs: result.durationMs,
            ...(result.width ? { width: result.width } : {}),
            ...(result.height ? { height: result.height } : {}),
            hasAudio: !!result.audio,
          };
        }
        return {};
      },
    });
  }
  async deleteAsset(workspace: string, root: string, id: string) {
    return new StudioStore(this.host.config.dataDir, workspace, root, this.runtime.assets).removeAsset(id);
  }
  async cameraChunks(
    workspace: string,
    root: string,
    input: StudioCameraCommand,
    actor: ComputerActor,
    bytes?: ArrayBuffer,
  ) {
    if (!isOperator(actor)) issue("studio_forbidden", 403);
    const parsed = StudioCameraCommand.safeParse(input);
    if (!parsed.success || (input.action === "append") !== !!bytes) issue("studio_camera_invalid", 400);
    const store = new StudioStore(this.host.config.dataDir, workspace, root, this.runtime.assets);
    const key = jobKey(store, input.id);
    const writes = this.runtime.cameraWrites;
    const previous = writes.get(key);
    if (this.runtime.disposed || (previous?.queued ?? 0) >= studioCameraLimits.maxInFlight) issue("studio_busy");
    // Serialize the manifest independently of screen stop/mark. A terminal
    // decision also acquires the normal project revision lock.
    const operation = async () => {
      const command = parsed.data;
      if (command.action === "finalize" && command.mode === "complete") {
        // An old interrupted capture without a proven clock may still keep
        // its confirmed prefix by explicit choice. Never certify it by length.
        const p = await store.get(command.id);
        const take = p.takes.at(-1);
        if (
          p.status === "failed" &&
          p.cameraUpload?.uploadId === command.uploadId &&
          p.cameraUpload.segment === p.takes.length &&
          p.version === command.version &&
          take?.id === command.takeId &&
          take.cameraOffsetMs === undefined
        ) {
          // Preserve upload ownership and session checks on the refusal path.
          await cameraCommand(store, { action: "status", id: command.id, uploadId: command.uploadId }, actor);
          issue("studio_track_missing");
        }
      }
      return cameraCommand(store, command, actor, bytes);
    };
    const result = (previous?.done ?? Promise.resolve()).then(() => {
      if (this.runtime.jobs.has(key)) issue("studio_busy");
      return ["finalize", "cancel", "discard", "abandon"].includes(input.action)
        ? this.transaction(input.id, operation)
        : operation();
    });
    const entry = {
      done: result.then(
        () => {},
        () => {},
      ),
      queued: (previous?.queued ?? 0) + 1,
    };
    writes.set(key, entry);
    try {
      return await result;
    } catch (error) {
      checkStudioStorageError(error);
      throw error;
    } finally {
      const tail = writes.get(key);
      if (tail && --tail.queued === 0) writes.delete(key);
    }
  }
  async camera(
    workspace: string,
    root: string,
    id: string,
    takeId: string,
    blob: ArrayBuffer,
    offsetMs: number,
    timelineV2 = true,
  ) {
    if (!Number.isInteger(offsetMs) || Math.abs(offsetMs) > 120000 || !blob.byteLength)
      issue("studio_camera_invalid", 400);
    const store = new StudioStore(this.host.config.dataDir, workspace, root, this.runtime.assets);
    const project = await this.transaction(id, async () => {
      const p = await store.get(id);
      if (!timelineV2 && requiresStudioUpgrade(p.timeline)) issue("studio_upgrade_required");
      const t = p.takes.at(-1);
      if (
        !t ||
        t.id !== takeId ||
        p.cameraUpload ||
        p.pendingRecording ||
        !["paused", "ready", "failed"].includes(p.status) ||
        !p.warnings.includes("studio_camera_pending") ||
        t.camera
      )
        issue("studio_camera_invalid");
      await cameraSpace(store.data, 2 * blob.byteLength);
      const dir = await store.createDir(id, `camera-${randomUUID()}`);
      try {
        // The binary route carries no filename. MediaRecorder starts an MP4
        // with an ftyp box. Use that hint only to select the remux container.
        const ext = blob.byteLength >= 12 && Buffer.from(blob, 4, 4).toString("latin1") === "ftyp" ? "mp4" : "webm";
        const path = join(dir, `camera.${ext}`);
        await writeFile(path, new Uint8Array(blob), { flag: "wx", mode: 0o600 });
        // Finalize fragmented MP4 or duration-less WebM without re-encoding.
        const final = join(dir, `seekable.${ext}`);
        const job = { cwd: dir, signal: undefined };
        await remuxCamera(job, path, final, p.timeline.fps);
        const track = await probe(job, final);
        if (!track.video) issue("studio_camera_invalid");
        const start = offsetMs + (t.cameraOffsetMs ?? 0);
        const duration = cameraVideoDuration(track);
        if (start >= t.durationMs || start + duration <= 0 || Math.abs(start) > 120000) issue("studio_camera_invalid");
        t.camera = await store.path(final);
        t.cameraOffsetMs = start;
        t.cameraDurationMs = duration;
        if (start + duration < t.durationMs - 80 && !p.warnings.includes("studio_camera_partial"))
          p.warnings.push("studio_camera_partial");
        attachCameraLayout(p, t);
        resolveCameraDecision(p);
        return await store.save(p, true);
      } catch (error) {
        await store.discardUnpublishedMedia(p, dir);
        throw error;
      }
    });
    return {
      projects: [project],
      capabilities: { ...(await this.studioCapabilities(true)), output: await studioOutputCapabilities() },
    };
  }
  // Check the retained microphone sources only. A review never re-cuts a
  // saved dub, reads pointer events, emits transcripts or queues an Agent.
  private async reviewMarkers(store: StudioStore, p: StudioProject, signal: AbortSignal): Promise<StudioProject> {
    const warnings = new Set(
      p.warnings.filter((w) => w !== "studio_marker_review" && w !== "studio_transcription_unavailable"),
    );
    for (const take of p.takes) {
      if (!take.mic) continue;
      signal.throwIfAborted();
      try {
        const lines = await transcribeTake({ ...take, mic: await store.asset(take.mic) }, this.host.voice, signal);
        if (lines.some(privateMicrophoneCue)) {
          warnings.add("studio_marker_private");
          break;
        }
      } catch {
        signal.throwIfAborted();
        warnings.add("studio_transcription_unavailable");
        break;
      }
    }
    return { ...p, status: "review", progress: undefined, outputs: undefined, warnings: [...warnings] };
  }

  private async analyze(
    store: StudioStore,
    p: StudioProject,
    signal: AbortSignal,
    timelineV2: boolean,
    editScope?: StudioEditScope,
  ): Promise<StudioProject> {
    const speech = [...p.speech];
    const warnings = new Set(
      p.warnings.filter((w) => w !== "studio_transcription_unavailable" && w !== "studio_marker_review"),
    );
    const review = (warning: string): StudioProject => ({
      ...p,
      status: "review",
      progress: undefined,
      outputs: undefined,
      warnings: [...warnings.add(warning)],
    });

    // Scan even removed and locked takes. No cuts, captions, pointer reads
    // or partial transcript can escape before the last private cue is ruled out.
    if (p.spokenMarkers && hasPrivateStudioMarker(speech, p.takes)) return review("studio_marker_private");
    const freshTakes = p.takes.filter((take) => !speech.some((s) => s.take === take.id));
    for (const take of freshTakes) {
      signal.throwIfAborted();
      try {
        const source = take.mic
          ? { ...take, mic: await store.asset(take.mic) }
          : { ...take, screen: await store.asset(take.screen) };
        const lines = await transcribeTake(source, this.host.voice, signal);
        if (p.spokenMarkers && hasPrivateStudioMarker(lines, [take])) return review("studio_marker_private");
        speech.push(...lines);
      } catch {
        signal.throwIfAborted();
        if (p.spokenMarkers) return review("studio_transcription_unavailable");
        warnings.add("studio_transcription_unavailable");
      }
    }
    signal.throwIfAborted();
    const cut = editScope ? p.timeline : roughCutTimeline(p.timeline, freshTakes, speech);
    const tracks = await readStudioTracks(store, p.takes, cut, warnings, signal);
    let marked = cut;
    if (p.spokenMarkers) {
      const result = applyStudioMarkers(cut, speech, p.takes, tracks, timelineV2);
      if (result.private) return review("studio_marker_private");
      for (const w of result.warnings) warnings.add(w);
      if (editScope && JSON.stringify(result.timeline) !== JSON.stringify(p.timeline))
        return review("studio_marker_review");
      marked = result.timeline;
    }
    // Retain only counts, never discarded pointer coordinates or text.
    const decisions =
      timelineV2 && !editScope ? await protectedSuggestions(store, p.takes, marked, tracks, signal) : undefined;
    const timeline = editScope ? marked : applyStudioZooms(marked, tracks, timelineV2, decisions);
    checkStudioLocks(marked, timeline, false);
    checkStudioLocks(p.timeline, timeline, false);
    if (studioProtectionReduced(p.timeline, timeline)) issue("studio_protection_review");
    if (!studioTimelineValid(timeline, p.takes)) issue("studio_invalid_timeline", 400);
    if (Buffer.byteLength(JSON.stringify(timeline)) > 4 * 1024 * 1024 - 2048) issue("studio_invalid_timeline", 413);
    return {
      ...p,
      speech,
      timeline,
      ...(decisions
        ? { autoZoom: { baseVersion: p.version, applied: decisions.effects.length, skipped: decisions.skipped } }
        : {}),
      outputs: undefined,
      warnings: [...warnings],
    };
  }

  private async enqueue(
    store: StudioStore,
    p: StudioProject,
    actor: ComputerActor,
    task: "analyze" | "render" | "reviewMarkers",
    agentId?: string,
    instructions?: string,
    timelineV2 = true,
    editScope?: StudioEditScope,
  ) {
    if (task === "analyze" && p.warnings.includes("studio_marker_private")) issue("studio_marker_private", 403);
    if (task === "analyze" && (p.warnings.includes("studio_camera_pending") || studioAudioBlocksAnalysis(p)))
      issue("studio_track_missing");
    // Analysis can create V2 effects asynchronously. The rollback copy must
    // predate the temporary processing state and retain any operation receipt.
    const beforeAnalysis =
      task === "analyze" && timelineV2 && !requiresStudioUpgrade(p.timeline)
        ? await store.readCurrent(p.id)
        : undefined;
    const running = await store.save({
      ...p,
      status: "processing",
      progress: task === "render" ? "queued" : "analyze",
      ...(task !== "render" ? { agentEdit: undefined, lastOperation: undefined } : {}),
      error: undefined,
      ...(agentId ? { agentId } : {}),
    });
    const controller = new AbortController();
    const signal = controller.signal;
    const work = async () => {
      let next = structuredClone(running);
      try {
        if (task !== "render") {
          const analyzed =
            task === "reviewMarkers"
              ? await this.reviewMarkers(store, running, signal)
              : await this.analyze(store, running, signal, timelineV2, editScope);
          if ((await store.get(p.id)).version !== running.version) return;
          signal.throwIfAborted();
          if (analyzed.status === "review") {
            await store.save(analyzed, true);
            return;
          }
          if (agentId) analyzed.agentEdit = { ...(editScope ?? defaultStudioScope), version: analyzed.version + 1 };
          next = await store.save({ ...analyzed, progress: agentId ? "codex" : "render" }, true, beforeAnalysis);
          if ((await store.get(p.id)).version !== next.version) return;
          signal.throwIfAborted();
          if (agentId) {
            this.checkAgent(p.workspaceId, agentId);
            const commandId = `studio-${p.id}-${next.version}`;
            const send: Command = {
              type: "agent.send",
              commandId,
              agentId,
              mode: "queue",
              mentions: [],
              text: studioPrompt(next, commandId, instructions),
            };
            const policy = checkCommandPolicy(this.host.policyProvider, send);
            if (!policy.allowed) issue("studio_agent_unavailable", 403);
            signal.throwIfAborted();
            const receipt = await executeCommand({ ...this.host, authority: { id: actor.actorId } }, send);
            if ((await store.get(p.id)).version !== next.version) return;
            if (receipt.status !== "accepted") issue("studio_agent_unavailable");
            await store.save({ ...next, status: "review", progress: "codex" });
            return;
          }
        }
        const referenced = new Set(next.timeline.clips.map((clip) => clip.take));
        const takes = await Promise.all(next.takes.filter((t) => referenced.has(t.id)).map((t) => store.absolute(t)));
        const outputDir = await store.createDir(p.id, `export-${next.version}-${randomUUID()}`);
        const timeline = next.timeline.wallpaper
          ? { ...next.timeline, wallpaper: await store.asset(next.timeline.wallpaper) }
          : next.timeline;
        const deliveryVersion = next.version + 1;
        const result = await renderStudio({
          takes,
          audioFiles: await store.audioFiles(timeline.mix),
          timeline,
          speech: next.speech,
          outputDir,
          signal,
          projectVersion: next.version,
          deliveryVersion,
          warnings: next.warnings.filter((w) => !deliveryWarnings.has(w)),
          onProgress: async (progress) => {
            signal.throwIfAborted();
            if (next.progress === progress) return;
            if (task === "analyze" && (await store.get(p.id)).version !== next.version)
              issue("studio_version_conflict");
            signal.throwIfAborted();
            next = await store.save({ ...next, progress });
          },
        });
        signal.throwIfAborted();
        const outputs = await Promise.all(
          Object.entries(result.outputs)
            .filter((e): e is [string, string] => !!e[1])
            .map(async ([k, v]) => [k, await store.path(v)] as const),
        );
        const warnings = result.warnings;
        const status = warnings.length || task === "analyze" ? "review" : "complete";
        const master = await store.path(result.outputs.master);
        await writeFile(join(outputDir, "timeline.json"), JSON.stringify(next.timeline, null, 2), { flag: "wx" });
        await writeFile(
          join(outputDir, "copy.md"),
          "# " +
            next.title +
            "\n\n" +
            next.timeline.clips
              .map((c) => c.caption)
              .filter(Boolean)
              .join("\n\n"),
          { flag: "wx" },
        );
        signal.throwIfAborted();
        if ((await store.get(p.id)).version !== next.version) return;
        const delivery = { ...result.actual, version: deliveryVersion };
        await store.save(
          {
            ...next,
            status,
            progress: undefined,
            outputs: { ...Object.fromEntries(outputs), master, delivery },
            warnings,
          },
          true,
        );
      } catch (e) {
        if ((await store.get(p.id)).version !== next.version) return;
        await store.save({
          ...next,
          status: signal.aborted ? "cancelled" : "failed",
          error: signal.aborted ? undefined : reason(e),
          progress: undefined,
        });
      }
    };
    const release = store.holdAssets(running);
    const done = work()
      .catch(() => {
        /* Disk failure leaves a recoverable interrupted state. */
      })
      .finally(() => {
        release();
        this.runtime.jobs.delete(jobKey(store, p.id));
      });
    this.runtime.jobs.set(jobKey(store, p.id), {
      controller,
      done,
      ownerAgentId: actor.agentPrincipal?.agentId ?? null,
    });
    return running;
  }
}
