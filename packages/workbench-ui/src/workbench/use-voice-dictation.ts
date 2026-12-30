// Unified voice dictation hook shared by Workbench Composer, Companion Composer, and Settings › Voice live test.
// Fixes remote STT end-to-end:
// - Pre-warms Host voice status so tapping Mic stays synchronously inside Safari/iOS/mobile user gestures
// - Unlocks AudioContext synchronously before any async call
// - Routes across Local / Owning / Connected Hosts automatically via voice-stt-router
// - Uploads compact binary multipart WAV (zero 33% Base64 bloat) with abortable requests
// - Retains recorded audio on failure for 1-click retry without re-speaking
// - Diagnoses insecure HTTP, missing model/engine, denied mic, and Chrome cloud `network` errors cleanly
// - Offers audio-file upload/capture fallback even when plain HTTP blocks live getUserMedia
import type { VoiceTranscribeResult } from "@ramulus/core";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { formatUserError } from "../errors.ts";
import { useHostStore } from "../host.tsx";
import { useT } from "../i18n.tsx";
import { useShell } from "../shell/context.ts";
import { triggerHaptic } from "../shell/environment.ts";
import {
  closeAudioContextQuietly,
  createPcmEncoder,
  createUnlockedAudioContext,
  LIVE_PCM_QUEUE_BYTES,
  type PcmBlock,
  type RecordedWav,
  startStreamLevelMeter,
  startWavRecorder,
  type WavRecorderHandle,
} from "./audio-wav.ts";
import { startCloudLiveDictation } from "./cloud-live-dictation.ts";
import { type IncrementalDictation, startIncrementalDictation } from "./incremental-dictation.ts";
import { startLiveDictation } from "./live-dictation.ts";
import { joinSpeech } from "./speech-text.ts";
import { useStreamHidden } from "./use-now.ts";
import { stopSpeechIfActive } from "./voice-player.ts";
import {
  invalidateCachedVoiceStatus,
  peekLocalCaptureHint,
  peekVoiceDictationPlan,
  type ResolvedVoicePlan,
  resolveVoiceDictationPlan,
  type VoiceHostCandidate,
} from "./voice-stt-router.ts";

export type VoiceDictationPhase =
  "idle" | "confirming" | "starting" | "listening" | "transcribing" | "review" | "error";

export type VoiceDictationErrorCode =
  | "insecure_context"
  | "no_model"
  | "cloud_not_configured"
  | "browser_unavailable"
  | "no_engine"
  | "mic_denied"
  | "host_offline"
  | "empty_audio"
  | "empty_transcript"
  | "browser_network"
  | "transcribe_failed";

export interface VoiceDictationErrorState {
  code: VoiceDictationErrorCode;
  message: string;
  canRetry: boolean;
  canUploadFile: boolean;
  canOpenSettings: boolean;
  canOpenMicPermission: boolean;
  targetHostKey?: string;
}

export interface VoiceBargeInEvent {
  tsMs: number;
  computerSessionId?: string | undefined;
  reason?: string | undefined;
}

export interface VoiceDictationOptions {
  /** Resets active recording when switching composer target (e.g. switching conversation tabs). */
  targetKey?: string;
  workspaceId?: string | undefined;
  hostId?: string | undefined;
  /** Pin transcription to a specific Host key (e.g. Settings › Voice live mic test). */
  hostKey?: string | undefined;
  disabled?: boolean | undefined;
  /** Whether to pre-warm Host voice status on mount (defaults to true while enabled). */
  prewarm?: boolean | undefined;
  /** Enable real-time streaming WebSocket dictation (`/api/voice/stream`) with automatic offline WAV fallback. */
  streaming?: boolean | undefined;
  /** Optional Live Computer session ID to bind for immediate voice barge-in (`< 100 ms`). */
  computerSessionId?: string | undefined;
  /** Called immediately when Host VAD emits a `barge_in` event on the streaming voice channel. */
  onBargeIn?: ((event: VoiceBargeInEvent) => void) | undefined;
  /** A remote keyboard must show the recognized text before sending input. */
  reviewBeforeInput?: boolean;
  onCommitText: (text: string, meta?: VoiceTranscribeResult | { engine: "os_dictation" }) => void;
}

export interface VoiceDictationController {
  phase: VoiceDictationPhase;
  mode: "host_model" | "host_stream" | "os_dictation" | null;
  targetHostName: string | null;
  targetModelLabel: string | null;
  isRemoteTarget: boolean;
  elapsedMs: number;
  hasMeter?: boolean;
  usesCloud?: boolean;
  confirmation?: string | undefined;
  accept?: () => void;
  meter: ReturnType<typeof createVoiceMeter>;
  interimText: string;
  /** Live speech received while the offline recognizer was still decoding. */
  interimCatchingUp?: boolean;
  isStreaming: boolean;
  bargeInActive: boolean;
  silenceWarning: boolean;
  error: VoiceDictationErrorState | null;
  warmup?: () => void;
  toggle: () => void;
  finish: () => void;
  cancel: () => void;
  retry: () => void;
  dismissError: () => void;
  transcribeFile: (file: File) => void;
}

const WAVE_BAR_COUNT = 15;
const IDLE_LEVELS: readonly number[] = Object.freeze(new Array<number>(WAVE_BAR_COUNT).fill(0));

// Only waveform consumers need a render for each audio block. Keep the editor and draft
// subscriptions out of this high-frequency path.
function createVoiceMeter() {
  let levels = IDLE_LEVELS;
  const listeners = new Set<() => void>();
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    snapshot: () => levels,
    update(value?: number) {
      levels = value === undefined ? IDLE_LEVELS : [...levels.slice(1), value];
      for (const listener of listeners) listener();
    },
  };
}

export function useVoiceLevels({ meter }: VoiceDictationController) {
  return useSyncExternalStore(meter.subscribe, meter.snapshot, () => IDLE_LEVELS);
}

const SILENCE_HINT_AFTER_MS = 4_500;
const STREAM_WS_HANDSHAKE_TIMEOUT_MS = 1_500;
const STREAM_WS_FLUSH_TIMEOUT_MS = 1_500;
const BARGE_IN_INDICATOR_MS = 2_500;

interface StreamSessionHandle {
  ws: WebSocket;
  stopAudio: () => void;
  flushTimer: ReturnType<typeof setTimeout> | null;
  finishing: boolean;
  committedAny: boolean;
  modelId: VoiceTranscribeResult["modelId"];
  language: string;
}

function buildVoiceStreamWsUrl(
  candidate: VoiceHostCandidate,
  opts: { language: string; computerSessionId?: string | undefined },
): string | null {
  if (typeof WebSocket === "undefined") return null;
  if (candidate.client.getRouteKind?.() === "relay") return null;
  const rawBase = candidate.client.baseUrl?.trim() || (typeof window !== "undefined" ? window.location.origin : "");
  if (!rawBase || !/^https?:\/\//i.test(rawBase)) return null;
  try {
    const url = new URL("/api/voice/stream", rawBase);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    url.searchParams.set("sampleRate", "16000");
    if (opts.language && opts.language !== "auto") {
      url.searchParams.set("language", opts.language);
    }
    if (opts.computerSessionId) {
      url.searchParams.set("computerSessionId", opts.computerSessionId);
    }
    return url.toString();
  } catch {
    return null;
  }
}

const TOGGLE_DOUBLE_TAP_GUARD_MS = 550;
const OS_RESTART_DELAY_MS = 120;
const OS_RAPID_END_WINDOW_MS = 3_000;
const OS_RAPID_END_MAX = 5;

interface WakeLockSentinelLike {
  released?: boolean;
  release(): Promise<void>;
}

interface NavigatorWithWakeLock {
  wakeLock?: {
    request(type: "screen"): Promise<WakeLockSentinelLike>;
  };
}

interface OsRecognitionSession {
  active: boolean;
  Ctor: SpeechRecognitionCtor;
  prefLang: string;
  sessionId: number;
  confirmed: string;
  lastInterim: string;
  rapidEnds: number[];
  restartTimer: number | null;
}

const OPEN_OVERLAY_SELECTOR = '.hcard, .pop, .menu, .dlg, .sheet, [role="dialog"], [role="menu"], [aria-modal="true"]';

interface SpeechRecognitionResultLike {
  readonly isFinal?: boolean;
  readonly 0?: { readonly transcript?: string };
}

interface SpeechRecognitionEventLike {
  readonly resultIndex?: number;
  readonly results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionErrorEventLike {
  readonly error?: string;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: SpeechRecognitionEventLike) => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEventLike) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort?(): void;
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

type HostPlan = Extract<ResolvedVoicePlan, { kind: "host_model" }>;

interface CaptureTarget {
  plan: HostPlan;
  verified: Promise<HostPlan | null> | undefined;
}

function recordingTarget(plan: HostPlan) {
  return {
    candidate: plan.candidate,
    language: plan.readiness.language || "auto",
    modelLabel: shortModelName(plan.readiness.usesCloud ? plan.readiness.cloudModel : plan.readiness.activeModel?.id),
  };
}

function incrementalModel({ candidate, readiness, status }: HostPlan) {
  return !readiness.usesCloud &&
    status.incrementalDictation &&
    (!status.livePreviewReady || status.config.livePreview !== false) &&
    readiness.activeModel?.engine === "sherpa_onnx" &&
    candidate.client.getRouteKind?.() !== "relay"
    ? readiness.activeModel
    : null;
}

interface RetainedRecording {
  audio: Blob | RecordedWav;
  mime: string;
  fileName: string;
  language: string;
  candidate: VoiceHostCandidate;
  modelLabel: string | null;
}

function isElectronDesktop(platformKind?: string): boolean {
  if (platformKind === "desktop") return true;
  return typeof navigator !== "undefined" && /\bElectron\b/i.test(navigator.userAgent ?? "");
}

function isInsecureContext(): boolean {
  return typeof window !== "undefined" && window.isSecureContext === false;
}

export function getBrowserSpeechRecognitionCtor(platformKind?: string): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  if (isInsecureContext()) return null;
  // Electron's Chromium lacks Google's private Speech API keys, so webkitSpeechRecognition always fails with `network`.
  if (isElectronDesktop(platformKind)) return null;
  const win = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null;
}

function isMicPermissionDenied(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const name = "name" in err ? String((err as { name?: unknown }).name ?? "") : "";
  return name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError";
}

function resolveSpeechLang(prefLang?: string | null): string {
  const map: Record<string, string> = {
    zh: "zh-CN",
    en: "en-US",
    ja: "ja-JP",
    ko: "ko-KR",
    es: "es-ES",
    fr: "fr-FR",
    de: "de-DE",
  };
  if (prefLang && prefLang !== "auto") {
    return map[prefLang] ?? prefLang;
  }
  if (typeof document !== "undefined" && document.documentElement.lang) {
    return document.documentElement.lang;
  }
  if (typeof navigator !== "undefined" && navigator.language) {
    return navigator.language;
  }
  return "en-US";
}

function pickRecorderMimeType(): string {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return "audio/webm";
  }
  for (const candidate of ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"]) {
    if (MediaRecorder.isTypeSupported(candidate)) return candidate;
  }
  return "";
}

function shortModelName(modelId: string | null | undefined): string | null {
  if (!modelId) return null;
  if (modelId === "x-asr-160ms") return "X-ASR";
  if (modelId === "qwen3-asr-0.6b") return "Qwen3-ASR";
  if (modelId === "sensevoice-small-int8") return "SenseVoice";
  const slash = modelId.lastIndexOf("/");
  if (slash >= 0 && slash < modelId.length - 1) return modelId.slice(slash + 1);
  return modelId;
}

function stopMediaStream(stream: MediaStream | null | undefined): void {
  if (!stream) return;
  for (const tr of stream.getTracks()) {
    try {
      tr.stop();
    } catch {
      // ignore
    }
  }
}

export function formatDictationDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function useVoiceDictation(options: VoiceDictationOptions): VoiceDictationController {
  const {
    targetKey,
    workspaceId,
    hostId,
    hostKey,
    disabled = false,
    prewarm = true,
    streaming = false,
    computerSessionId,
    reviewBeforeInput = false,
    onBargeIn,
    onCommitText,
  } = options;
  const api = useShell();
  const hostStore = useHostStore();
  const t = useT();

  const [phase, setPhase] = useState<VoiceDictationPhase>("idle");
  const [mode, setMode] = useState<"host_model" | "host_stream" | "os_dictation" | null>(null);
  const [targetHostName, setTargetHostName] = useState<string | null>(null);
  const [targetModelLabel, setTargetModelLabel] = useState<string | null>(null);
  const [isRemoteTarget, setIsRemoteTarget] = useState(false);
  const [usesCloud, setUsesCloud] = useState(false);
  const [confirmation, setConfirmation] = useState<string>();
  const pendingAction = useRef<(() => void) | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [meter] = useState(createVoiceMeter);
  const [{ text: interimText, catchingUp: interimCatchingUp }, setInterim] = useState({ text: "", catchingUp: false });
  const setInterimText = useCallback((text: string, catchingUp = false) => {
    setInterim((current) =>
      current.text === text && current.catchingUp === catchingUp ? current : { text, catchingUp },
    );
  }, []);
  const [isStreaming, setIsStreaming] = useState(false);
  const [bargeInActive, setBargeInActive] = useState(false);
  const [silenceWarning, setSilenceWarning] = useState(false);
  const [error, setError] = useState<VoiceDictationErrorState | null>(null);

  const mountedRef = useRef(true);
  const phaseRef = useRef<VoiceDictationPhase>(phase);
  phaseRef.current = phase;
  const interimTextRef = useRef(interimText);
  interimTextRef.current = interimText;
  const onCommitRef = useRef(onCommitText);
  onCommitRef.current = onCommitText;
  const onBargeInRef = useRef(onBargeIn);
  onBargeInRef.current = onBargeIn;
  const computerSessionIdRef = useRef(computerSessionId);
  computerSessionIdRef.current = computerSessionId;

  const sessionSeqRef = useRef(0);
  const streamSessionRef = useRef<StreamSessionHandle | null>(null);
  const bargeInTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wavRecorderRef = useRef<WavRecorderHandle | null>(null);
  const dictationRef = useRef<IncrementalDictation | null>(null);
  const wavMetaRef = useRef<CaptureTarget | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const trackEndedCleanupRef = useRef<(() => void) | null>(null);
  const levelMeterStopRef = useRef<(() => void) | null>(null);
  const speechRecRef = useRef<SpeechRecognitionLike | null>(null);
  const osSessionRef = useRef<OsRecognitionSession | null>(null);
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null);
  const transcribeAbortRef = useRef<AbortController | null>(null);
  const retainedRef = useRef<RetainedRecording | null>(null);
  const startedAtRef = useRef<number>(0);
  const listeningSinceRef = useRef<number>(0);
  const hadVoiceActivityRef = useRef(false);
  const hasRealMeterRef = useRef(false);
  const finishRef = useRef<() => void>(() => {});

  const releaseWakeLock = useCallback(() => {
    const lock = wakeLockRef.current;
    wakeLockRef.current = null;
    if (lock) {
      try {
        void lock.release().catch(() => {});
      } catch {
        // ignore
      }
    }
  }, []);

  const acquireWakeLock = useCallback(() => {
    if (typeof navigator === "undefined") return;
    const wl = (navigator as unknown as NavigatorWithWakeLock).wakeLock;
    if (!wl || typeof wl.request !== "function") return;
    if (wakeLockRef.current && !wakeLockRef.current.released) return;
    void wl
      .request("screen")
      .then((sentinel) => {
        if (!mountedRef.current || phaseRef.current !== "listening") {
          void sentinel.release().catch(() => {});
          return;
        }
        wakeLockRef.current = sentinel;
      })
      .catch(() => {
        // WakeLock is best-effort (unsupported or blocked in background/low-power mode).
      });
  }, []);

  const detachTrackEndedGuard = useCallback(() => {
    const detach = trackEndedCleanupRef.current;
    trackEndedCleanupRef.current = null;
    if (detach) {
      try {
        detach();
      } catch {
        // ignore
      }
    }
  }, []);

  const attachTrackEndedGuard = useCallback(
    (stream: MediaStream, sessionId: number) => {
      detachTrackEndedGuard();
      const tracks = typeof stream.getTracks === "function" ? stream.getTracks() : [];
      const cleanups: Array<() => void> = [];
      for (const tr of tracks) {
        if (typeof tr.addEventListener !== "function") continue;
        const onEnded = () => {
          if (!mountedRef.current || sessionSeqRef.current !== sessionId || phaseRef.current !== "listening") return;
          // Preserve whatever audio was already recorded when OS / Bluetooth / call forces the mic track closed.
          finishRef.current();
        };
        tr.addEventListener("ended", onEnded);
        cleanups.push(() => tr.removeEventListener?.("ended", onEnded));
      }
      if (cleanups.length > 0) {
        trackEndedCleanupRef.current = () => {
          for (const fn of cleanups) {
            try {
              fn();
            } catch {
              // ignore
            }
          }
        };
      }
    },
    [detachTrackEndedGuard],
  );

  const cleanupHardware = useCallback(
    (abortActive: boolean) => {
      releaseWakeLock();
      detachTrackEndedGuard();

      if (bargeInTimerRef.current) {
        clearTimeout(bargeInTimerRef.current);
        bargeInTimerRef.current = null;
      }

      const activeStream = streamSessionRef.current;
      streamSessionRef.current = null;
      if (activeStream) {
        if (activeStream.flushTimer) {
          clearTimeout(activeStream.flushTimer);
          activeStream.flushTimer = null;
        }
        try {
          activeStream.stopAudio();
        } catch {
          // ignore
        }
        try {
          activeStream.ws.onopen = null;
          activeStream.ws.onmessage = null;
          activeStream.ws.onerror = null;
          activeStream.ws.onclose = null;
          if (activeStream.ws.readyState === WebSocket.OPEN || activeStream.ws.readyState === WebSocket.CONNECTING) {
            activeStream.ws.close();
          }
        } catch {
          // ignore
        }
      }

      const osSess = osSessionRef.current;
      osSessionRef.current = null;
      if (osSess) {
        osSess.active = false;
        if (osSess.restartTimer !== null) {
          window.clearTimeout(osSess.restartTimer);
          osSess.restartTimer = null;
        }
      }

      const rec = speechRecRef.current;
      speechRecRef.current = null;
      if (rec) {
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        try {
          if (abortActive && typeof rec.abort === "function") rec.abort();
          else rec.stop();
        } catch {
          // ignore
        }
      }

      const stopMeter = levelMeterStopRef.current;
      levelMeterStopRef.current = null;
      if (stopMeter) {
        try {
          stopMeter();
        } catch {
          // ignore
        }
      }

      dictationRef.current?.cancel();
      dictationRef.current = null;
      const wav = wavRecorderRef.current;
      wavRecorderRef.current = null;
      wavMetaRef.current = null;
      if (wav) {
        try {
          wav.abort();
        } catch {
          // ignore
        }
      }

      const mr = mediaRecorderRef.current;
      mediaRecorderRef.current = null;
      if (mr) {
        if (abortActive) {
          mr.ondataavailable = null;
          mr.onstop = null;
          mr.onerror = null;
        }
        try {
          if (mr.state !== "inactive") mr.stop();
        } catch {
          // ignore
        }
      }

      const stream = mediaStreamRef.current;
      mediaStreamRef.current = null;
      stopMediaStream(stream);

      const abortCtrl = transcribeAbortRef.current;
      transcribeAbortRef.current = null;
      if (abortActive && abortCtrl) {
        try {
          abortCtrl.abort();
        } catch {
          // ignore
        }
      }
    },
    [detachTrackEndedGuard, releaseWakeLock],
  );

  const resetVisuals = useCallback(() => {
    pendingAction.current = null;
    setConfirmation(undefined);
    setUsesCloud(false);
    setTargetHostName(null);
    setTargetModelLabel(null);
    setIsRemoteTarget(false);
    hasRealMeterRef.current = false;
    meter.update();
    setInterimText("");
    setIsStreaming(false);
    setBargeInActive(false);
    setSilenceWarning(false);
  }, [meter, setInterimText]);

  // Pre-warm Host voice status so clicking Mic starts synchronously inside user activation (critical for Safari/iOS/remote).
  const hidden = useStreamHidden(!streaming && (prewarm || phase !== "idle"));
  const warmup = useCallback(() => {
    if (!prewarm || disabled || hidden || phaseRef.current !== "idle") return;
    void resolveVoiceDictationPlan({
      hostStore,
      workspaceId,
      hostId,
      hostKey,
      hasBrowserSpeech: Boolean(getBrowserSpeechRecognitionCtor(api.platform.kind)),
      background: true,
    });
  }, [prewarm, disabled, hidden, hostStore, workspaceId, hostId, hostKey, api.platform.kind]);
  useEffect(() => {
    if (!prewarm || disabled || hidden) return;
    if (!streaming || !computerSessionId) {
      warmup();
      return;
    }
    // Prepare the selected local worker during confirmed Live sharing.
    // No microphone, audio data or transcription request is involved.
    let retired = false;
    void resolveVoiceDictationPlan({
      hostStore,
      workspaceId,
      hostId,
      hostKey,
      hasBrowserSpeech: Boolean(getBrowserSpeechRecognitionCtor(api.platform.kind)),
    })
      .then((plan) => {
        if (
          !retired &&
          plan.kind === "host_model" &&
          !plan.readiness.usesCloud &&
          plan.candidate.local &&
          plan.status.incrementalDictation
        ) {
          return plan.candidate.client.prepareVoiceDictation?.();
        }
      })
      .catch(() => {});
    return () => {
      retired = true;
    };
  }, [
    disabled,
    hidden,
    hostId,
    hostKey,
    hostStore,
    prewarm,
    workspaceId,
    streaming,
    computerSessionId,
    api.platform.kind,
    warmup,
  ]);

  // Retire callbacks synchronously when the visible editor goes away.
  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      sessionSeqRef.current += 1;
      cleanupHardware(true);
    };
  }, [cleanupHardware]);

  // Reset active session when switching composer target tab.
  const prevTargetKeyRef = useRef(targetKey);
  useLayoutEffect(() => {
    const offscreen = !streaming && (disabled || hidden);
    if (prevTargetKeyRef.current === targetKey && (!offscreen || phase === "idle")) return;
    prevTargetKeyRef.current = targetKey;
    sessionSeqRef.current += 1;
    cleanupHardware(true);
    retainedRef.current = null;
    setPhase("idle");
    setMode(null);
    setElapsedMs(0);
    setError(null);
    resetVisuals();
  }, [cleanupHardware, resetVisuals, targetKey, disabled, hidden, phase, streaming]);

  // Tick elapsed timer & silence detection while listening, and keep Screen Wake Lock alive.
  useEffect(() => {
    if (phase !== "listening") {
      releaseWakeLock();
      return;
    }
    acquireWakeLock();
    const onVisibility = () => {
      if (document.visibilityState === "visible" && phaseRef.current === "listening") {
        acquireWakeLock();
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    const id = window.setInterval(() => {
      if (!mountedRef.current) return;
      const elapsed = Math.max(0, Date.now() - startedAtRef.current);
      setElapsedMs(Math.floor(elapsed / 1000) * 1000);
      if (hasRealMeterRef.current && !hadVoiceActivityRef.current && elapsed >= SILENCE_HINT_AFTER_MS) {
        setSilenceWarning(true);
      }
    }, 250);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearInterval(id);
      releaseWakeLock();
    };
  }, [acquireWakeLock, phase, releaseWakeLock]);

  const pushAudioLevel = useCallback(
    (rawLevel: number) => {
      if (!mountedRef.current) return;
      if (rawLevel > 0.045 && !hadVoiceActivityRef.current) {
        hadVoiceActivityRef.current = true;
        setSilenceWarning((prev) => (prev ? false : prev));
      }
      meter.update(rawLevel);
    },
    [meter],
  );

  const failWith = useCallback((errState: VoiceDictationErrorState) => {
    if (!mountedRef.current) return;
    setError(errState);
    setPhase("error");
    setSilenceWarning(false);
  }, []);

  const deliver = useCallback(
    (text: string, meta: Parameters<VoiceDictationOptions["onCommitText"]>[1]) => {
      setPhase("idle");
      setMode(null);
      resetVisuals();
      if (reviewBeforeInput) {
        setInterimText(text);
        setPhase("review");
        pendingAction.current = () => {
          resetVisuals();
          setPhase("idle");
          onCommitRef.current(text, meta);
        };
      } else {
        onCommitRef.current(text, meta);
      }
    },
    [resetVisuals, reviewBeforeInput, setInterimText],
  );

  const submitRecording = useCallback(
    (rec: RetainedRecording, sessionId: number, dictation?: IncrementalDictation | null) => {
      const transcribe = rec.candidate.client.transcribeVoiceAudio;
      if (!transcribe) {
        failWith({
          code: "host_offline",
          message: t("chat.dictateHostOffline"),
          canRetry: false,
          canUploadFile: false,
          canOpenSettings: true,
          canOpenMicPermission: false,
          targetHostKey: rec.candidate.key,
        });
        return;
      }

      retainedRef.current = rec;
      const ctrl = new AbortController();
      transcribeAbortRef.current = ctrl;
      setError(null);
      setSilenceWarning(false);
      setTargetHostName(rec.candidate.label || null);
      setTargetModelLabel(rec.modelLabel);
      setIsRemoteTarget(!rec.candidate.local);
      setMode("host_model");
      setPhase("transcribing");

      const complete = async () => {
        if (dictation) {
          const result = await dictation.finish().catch(() => null);
          dictation.cancel();
          if (dictationRef.current === dictation) dictationRef.current = null;
          ctrl.signal.throwIfAborted();
          if (result) return result;
        }
        return transcribe(
          {
            audioBlob: "toBlob" in rec.audio ? rec.audio.toBlob() : rec.audio,
            mime: rec.mime,
            fileName: rec.fileName,
            ...(rec.language && rec.language !== "auto" ? { language: rec.language } : {}),
          },
          ctrl.signal,
        );
      };
      void complete()
        .then((res) => {
          if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;
          transcribeAbortRef.current = null;
          const text = res?.text?.trim() ?? "";
          if (!text) {
            failWith({
              code: "empty_transcript",
              message: t("chat.dictateEmptyTranscript"),
              canRetry: true,
              canUploadFile: false,
              canOpenSettings: false,
              canOpenMicPermission: false,
              targetHostKey: rec.candidate.key,
            });
            return;
          }
          retainedRef.current = null;
          deliver(text, res);
          triggerHaptic(api.platform, api.ui, "light");
          setElapsedMs(0);
        })
        .catch((err) => {
          if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;
          transcribeAbortRef.current = null;
          if (ctrl.signal.aborted) {
            setPhase("idle");
            setMode(null);
            resetVisuals();
            return;
          }
          // Invalidate cached status on model/engine errors so the next attempt picks fresh state.
          const code = typeof err === "object" && err && "code" in err ? String((err as { code?: unknown }).code) : "";
          if (code === "stt_model_not_installed" || code === "stt_binary_unavailable") {
            invalidateCachedVoiceStatus(rec.candidate.client);
          }
          failWith({
            code: "transcribe_failed",
            message: t("chat.dictateFailed", { message: formatUserError(err, t) }),
            canRetry: true,
            canUploadFile: false,
            canOpenSettings: code === "stt_model_not_installed" || code === "stt_binary_unavailable",
            canOpenMicPermission: false,
            targetHostKey: rec.candidate.key,
          });
        });
    },
    [api.platform, api.ui, deliver, failWith, resetVisuals, t],
  );

  // A short recording can finish before the preference check. The microphone
  // is already released. Neither the upload nor a retry may use the old hint.
  const submitCapture = useCallback(
    async (target: CaptureTarget, audio: Blob | RecordedWav, fileName: string, sessionId: number) => {
      const plan = target.verified ? await target.verified : target.plan;
      if (!plan || !mountedRef.current || sessionSeqRef.current !== sessionId) return;
      submitRecording({ audio, mime: audio.type, fileName, ...recordingTarget(plan) }, sessionId, dictationRef.current);
    },
    [submitRecording],
  );

  const startBrowserRecognition = useCallback(
    (Ctor: SpeechRecognitionCtor, prefLang: string, sessionId: number): boolean => {
      const osSession: OsRecognitionSession = {
        active: true,
        Ctor,
        prefLang,
        sessionId,
        confirmed: "",
        lastInterim: "",
        rapidEnds: [],
        restartTimer: null,
      };
      osSessionRef.current = osSession;

      const launchSegment = (isRestart: boolean): boolean => {
        if (!osSession.active || !mountedRef.current || sessionSeqRef.current !== sessionId) return false;
        try {
          const rec = new Ctor();
          rec.continuous = true;
          rec.interimResults = true;
          rec.lang = resolveSpeechLang(prefLang);
          let committedCount = 0;

          rec.onresult = (ev) => {
            if (!mountedRef.current || sessionSeqRef.current !== sessionId || !osSession.active) return;
            osSession.rapidEnds = [];
            let interim = "";
            const finals: string[] = [];
            const startIdx = Math.min(committedCount, ev.resultIndex ?? 0);
            for (let i = startIdx; i < ev.results.length; i++) {
              const item = ev.results[i];
              const transcript = item?.[0]?.transcript?.trim() ?? "";
              if (!transcript) continue;
              if (item?.isFinal !== false) {
                if (i >= committedCount) {
                  finals.push(transcript);
                  committedCount = i + 1;
                }
              } else {
                interim = joinSpeech(interim, transcript);
              }
            }
            if (finals.length > 0) {
              hadVoiceActivityRef.current = true;
              const phrase = finals.reduce(joinSpeech, "");
              if (computerSessionIdRef.current) onCommitRef.current(phrase, { engine: "os_dictation" });
              else osSession.confirmed = joinSpeech(osSession.confirmed, phrase);
            }
            osSession.lastInterim = interim;
            setInterimText(joinSpeech(osSession.confirmed, interim));
          };

          rec.onerror = (ev) => {
            if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;
            const code = ev.error ?? "";
            // Transient silence / aborted segment errors are normal during pauses; let onend auto-resume cleanly.
            if (!code || code === "aborted" || code === "no-speech") return;
            osSession.active = false;
            speechRecRef.current = null;
            if (code === "not-allowed" || code === "service-not-allowed") {
              failWith({
                code: "mic_denied",
                message: t(api.platform.kind === "web" ? "chat.dictateSiteDenied" : "chat.dictateMicDenied"),
                canRetry: false,
                canUploadFile: false,
                canOpenSettings: false,
                canOpenMicPermission: Boolean(api.platform.systemPermissions),
              });
              return;
            }
            if (code === "network") {
              failWith({
                code: "browser_network",
                message: t("chat.dictateBrowserNetwork"),
                canRetry: false,
                canUploadFile: false,
                canOpenSettings: true,
                canOpenMicPermission: false,
              });
              return;
            }
            failWith({
              code: "transcribe_failed",
              message: t("chat.dictateFailed", { message: code }),
              canRetry: false,
              canUploadFile: false,
              canOpenSettings: false,
              canOpenMicPermission: false,
            });
          };

          rec.onend = () => {
            if (speechRecRef.current !== rec) return;
            speechRecRef.current = null;
            if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;

            // Preserve any uncommitted interim phrase before restarting or ending.
            if (osSession.lastInterim) {
              const trailing = osSession.lastInterim.trim();
              osSession.lastInterim = "";
              if (trailing && !computerSessionIdRef.current) {
                hadVoiceActivityRef.current = true;
                osSession.confirmed = joinSpeech(osSession.confirmed, trailing);
              }
              setInterimText(osSession.confirmed);
            }

            // Browsers (especially Safari/iOS/mobile Chrome) fire `onend` after natural pauses even when
            // `continuous = true`. Keep dictation seamlessly alive until the user explicitly finishes or cancels.
            if (osSession.active && phaseRef.current === "listening") {
              const now = Date.now();
              osSession.rapidEnds = osSession.rapidEnds.filter((ts) => now - ts < OS_RAPID_END_WINDOW_MS);
              osSession.rapidEnds.push(now);
              if (osSession.rapidEnds.length < OS_RAPID_END_MAX) {
                osSession.restartTimer = window.setTimeout(() => {
                  osSession.restartTimer = null;
                  if (osSession.active && mountedRef.current && sessionSeqRef.current === sessionId) {
                    launchSegment(true);
                  }
                }, OS_RESTART_DELAY_MS);
                return;
              }
            }

            osSession.active = false;
            if (osSessionRef.current === osSession) osSessionRef.current = null;
            if (osSession.confirmed) {
              deliver(osSession.confirmed, { engine: "os_dictation" });
              return;
            }
            setPhase("idle");
            setMode(null);
            resetVisuals();
          };

          speechRecRef.current = rec;
          if (!isRestart) {
            startedAtRef.current = Date.now();
            listeningSinceRef.current = Date.now();
            hadVoiceActivityRef.current = false;
            hasRealMeterRef.current = false;
            setError(null);
            setElapsedMs(0);
            setMode("os_dictation");
            setTargetHostName(null);
            setTargetModelLabel(t("voice.mode.os_dictation"));
            setIsRemoteTarget(false);
            setPhase("listening");
          }
          rec.start();
          stopSpeechIfActive();
          if (!isRestart) triggerHaptic(api.platform, api.ui, "selection");
          return true;
        } catch (err) {
          speechRecRef.current = null;
          osSession.active = false;
          if (osSessionRef.current === osSession) osSessionRef.current = null;
          if (mountedRef.current && sessionSeqRef.current === sessionId) {
            if (isRestart && osSession.confirmed) {
              deliver(osSession.confirmed, { engine: "os_dictation" });
            } else if (isRestart) {
              setPhase("idle");
              setMode(null);
              resetVisuals();
            } else {
              failWith({
                code: isMicPermissionDenied(err) ? "mic_denied" : "transcribe_failed",
                message: isMicPermissionDenied(err)
                  ? t(api.platform.kind === "web" ? "chat.dictateSiteDenied" : "chat.dictateMicDenied")
                  : t("chat.dictateFailed", { message: formatUserError(err, t) }),
                canRetry: false,
                canUploadFile: false,
                canOpenSettings: false,
                canOpenMicPermission: isMicPermissionDenied(err) && Boolean(api.platform.systemPermissions),
              });
            }
          }
          return false;
        }
      };

      return launchSegment(false);
    },
    [api.platform, api.ui, deliver, failWith, resetVisuals, setInterimText, t],
  );

  // Ask before an automatic choice sends audio to another service. The
  // second gesture also gives us a fresh audio context on mobile Safari.
  const askToUse = useCallback((message: string, start: () => void) => {
    pendingAction.current = () => {
      setConfirmation(undefined);
      setPhase("starting");
      start();
    };
    setConfirmation(message);
    setPhase("confirming");
  }, []);

  const hostNotice = useCallback(
    (plan: Extract<ResolvedVoicePlan, { kind: "host_model" }>) => {
      if (streaming) return;
      if (plan.readiness.usesCloud && plan.readiness.provider === "auto") {
        return t("chat.dictateAskCloud", { service: plan.readiness.cloudPreset ?? t("voice.cloud.externalMode") });
      }
      if (plan.borrowed && !plan.candidate.local) return t("chat.dictateAskHost", { host: plan.candidate.label });
    },
    [streaming, t],
  );

  const startHostAudioCapture = useCallback(
    async (
      plan: HostPlan,
      preAudioCtx: AudioContext | null,
      sessionId: number,
      verifyLocal?: () => Promise<HostPlan | null>,
    ) => {
      const hasMicApi = typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function";
      if (!hasMicApi) {
        closeAudioContextQuietly(preAudioCtx);
        if (isInsecureContext()) {
          failWith({
            code: "insecure_context",
            message: t("chat.dictateInsecureContext"),
            canRetry: false,
            canUploadFile: true,
            canOpenSettings: false,
            canOpenMicPermission: false,
            targetHostKey: plan.candidate.key,
          });
          return;
        }
        failWith({
          code: "transcribe_failed",
          message: t("chat.dictateNoMicDevice"),
          canRetry: false,
          canUploadFile: true,
          canOpenSettings: false,
          canOpenMicPermission: false,
          targetHostKey: plan.candidate.key,
        });
        return;
      }

      // Overlap model startup with the OS microphone prompt. An expired plan
      // permits local capture only until its destination has been verified.
      const verified = verifyLocal?.();
      const prepare = (target: HostPlan | null) => {
        if (!target || !mountedRef.current || sessionSeqRef.current !== sessionId) return;
        const eligible = streaming
          ? computerSessionIdRef.current && !target.readiness.usesCloud && target.status.incrementalDictation
          : target.candidate.local && incrementalModel(target);
        if (eligible) return target.candidate.client.prepareVoiceDictation?.().catch(() => false);
      };
      const preparing = verified ? verified.then((target) => prepare(target) ?? false) : prepare(plan);
      const { modelLabel, language } = recordingTarget(plan);
      setUsesCloud(plan.readiness.usesCloud);
      setTargetHostName(plan.candidate.label || null);
      setTargetModelLabel(modelLabel);
      setIsRemoteTarget(!plan.candidate.local);
      setMode("host_model");

      let stream: MediaStream;
      try {
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
          });
        } catch (constraintErr) {
          if (isMicPermissionDenied(constraintErr) || !mountedRef.current || sessionSeqRef.current !== sessionId) {
            throw constraintErr;
          }
          stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        }
      } catch (err) {
        closeAudioContextQuietly(preAudioCtx);
        if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;
        // A late preference response must not replace a microphone error.
        if (verified) sessionSeqRef.current += 1;
        const speechCtor = getBrowserSpeechRecognitionCtor(api.platform.kind);
        if (!verifyLocal && plan.readiness.provider === "auto" && speechCtor && !isMicPermissionDenied(err)) {
          const start = () => {
            setUsesCloud(false);
            startBrowserRecognition(speechCtor, language, sessionId);
          };
          if (streaming) start();
          else askToUse(t("chat.dictateAskBrowser"), start);
          return;
        }
        failWith({
          code: isMicPermissionDenied(err) ? "mic_denied" : "transcribe_failed",
          message: isMicPermissionDenied(err)
            ? t(api.platform.kind === "web" ? "chat.dictateSiteDenied" : "chat.dictateMicDenied")
            : t("chat.dictateFailed", { message: formatUserError(err, t) }),
          canRetry: false,
          canUploadFile: false,
          canOpenSettings: false,
          canOpenMicPermission: isMicPermissionDenied(err) && Boolean(api.platform.systemPermissions),
          targetHostKey: plan.candidate.key,
        });
        return;
      }

      if (!mountedRef.current || sessionSeqRef.current !== sessionId) {
        stopMediaStream(stream);
        closeAudioContextQuietly(preAudioCtx);
        return;
      }

      stopSpeechIfActive();
      mediaStreamRef.current = stream;
      startedAtRef.current = Date.now();
      hadVoiceActivityRef.current = false;
      meter.update();
      setElapsedMs(0);
      setSilenceWarning(false);
      setError(null);

      // Over Relay, prefer compressed MediaRecorder (webm/opus, ~10x smaller than raw PCM16 WAV) when available.
      const preferCompressedForRelay =
        plan.candidate.client.getRouteKind?.() === "relay" && typeof MediaRecorder !== "undefined";
      // Prefer direct 16kHz PCM16 WAV capture (zero ffmpeg dependency on Host) on local/LAN/Tailscale when Web Audio is running.
      let ctxForWav = preAudioCtx;
      if (ctxForWav && ctxForWav.state === "suspended" && typeof ctxForWav.resume === "function") {
        // Some browsers leave resume pending without a trusted gesture. Let MediaRecorder
        // take over instead of keeping the microphone in "starting" indefinitely.
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          ctxForWav.resume().catch(() => {}),
          new Promise<void>((resolve) => {
            const inactive = navigator.userActivation?.isActive === false;
            timer = setTimeout(resolve, typeof MediaRecorder !== "undefined" && inactive ? 100 : 500);
          }),
        ]);
        clearTimeout(timer);
        if (!mountedRef.current || sessionSeqRef.current !== sessionId) {
          closeAudioContextQuietly(ctxForWav);
          stopMediaStream(stream);
          return;
        }
      }
      const canUseWav = !preferCompressedForRelay && (!ctxForWav || ctxForWav.state === "running");

      // Optional streaming WebSocket mode (`/api/voice/stream`) for real-time interim text + <100ms voice barge-in.
      // Automatically falls back to offline WAV / MediaRecorder if WS is unavailable or fails handshake.
      // Skip local Sherpa streaming when Cloud STT is active (unless live computer barge-in requires local WS).
      if (streaming && canUseWav && (!plan.readiness.usesCloud || Boolean(computerSessionIdRef.current))) {
        const wsUrl = buildVoiceStreamWsUrl(plan.candidate, {
          language,
          computerSessionId: computerSessionIdRef.current,
        });
        if (wsUrl) {
          const startedStreaming = await new Promise<boolean>((resolve) => {
            let settled = false;
            const live = Boolean(computerSessionIdRef.current);
            const failLiveStream = () => {
              cleanupHardware(true);
              resetVisuals();
              setMode(null);
              const message = t("computer.liveTask.audioFailed");
              api.overlays.toast(message, { kind: "err" });
              failWith({
                code: "transcribe_failed",
                message,
                canRetry: false,
                canUploadFile: false,
                canOpenSettings: false,
                canOpenMicPermission: false,
                targetHostKey: plan.candidate.key,
              });
            };
            const settle = (ok: boolean) => {
              if (settled) return;
              settled = true;
              resolve(ok);
            };
            let ws: WebSocket;
            try {
              ws = new WebSocket(wsUrl);
              ws.binaryType = "arraybuffer";
            } catch {
              settle(false);
              return;
            }
            const openTimer = setTimeout(() => {
              try {
                ws.close();
              } catch {
                // ignore
              }
              settle(false);
            }, STREAM_WS_HANDSHAKE_TIMEOUT_MS);

            ws.onerror = () => {
              clearTimeout(openTimer);
              if (!settled) settle(false);
            };
            ws.onclose = () => {
              clearTimeout(openTimer);
              if (!settled) {
                settle(false);
                return;
              }
              if (streamSessionRef.current?.ws === ws) {
                const handle = streamSessionRef.current;
                if (live && !handle.finishing) {
                  failLiveStream();
                  return;
                }
                streamSessionRef.current = null;
                if (handle.flushTimer) {
                  clearTimeout(handle.flushTimer);
                  handle.flushTimer = null;
                }
                detachTrackEndedGuard();
                handle.stopAudio();
                const stoppedStream = mediaStreamRef.current;
                mediaStreamRef.current = null;
                stopMediaStream(stoppedStream);
                if (mountedRef.current && sessionSeqRef.current === sessionId) {
                  const fallbackInterim = interimTextRef.current.trim();
                  if (!computerSessionIdRef.current && handle.finishing && !handle.committedAny && fallbackInterim) {
                    onCommitRef.current(fallbackInterim, {
                      text: fallbackInterim,
                      language: handle.language !== "auto" ? handle.language : null,
                      durationMs: Math.max(0, Date.now() - startedAtRef.current),
                      engine: "sherpa_onnx",
                      modelId: handle.modelId,
                    });
                  }
                  setPhase("idle");
                  setMode(null);
                  setElapsedMs(0);
                  resetVisuals();
                }
              }
            };
            ws.onopen = () => {
              clearTimeout(openTimer);
              if (settled || !mountedRef.current || sessionSeqRef.current !== sessionId) {
                try {
                  ws.close();
                } catch {
                  // ignore
                }
                settle(false);
                return;
              }

              // Attach Web Audio PCM16 streamer onto the active MediaStream.
              let audioCtx: AudioContext | null = ctxForWav;
              if (!audioCtx && typeof window !== "undefined") {
                const win = window as unknown as {
                  AudioContext?: typeof AudioContext;
                  webkitAudioContext?: typeof AudioContext;
                };
                const Ctor = win.AudioContext ?? win.webkitAudioContext;
                if (Ctor) {
                  try {
                    audioCtx = new Ctor();
                  } catch {
                    audioCtx = null;
                  }
                }
              }

              let sourceNode: MediaStreamAudioSourceNode | null = null;
              let procNode: ScriptProcessorNode | null = null;
              let gainNode: GainNode | null = null;
              let audioStopped = false;
              let lastMeterAt = 0;

              const stopAudio = () => {
                if (audioStopped) return;
                audioStopped = true;
                try {
                  if (procNode) procNode.onaudioprocess = null;
                  procNode?.disconnect();
                  sourceNode?.disconnect();
                  gainNode?.disconnect();
                } catch {
                  // ignore
                }
                if (audioCtx) {
                  const toClose = audioCtx;
                  audioCtx = null;
                  closeAudioContextQuietly(toClose);
                }
              };

              if (
                audioCtx &&
                typeof audioCtx.createMediaStreamSource === "function" &&
                typeof audioCtx.createScriptProcessor === "function"
              ) {
                try {
                  const encode = createPcmEncoder(audioCtx.sampleRate || 48_000);
                  sourceNode = audioCtx.createMediaStreamSource(stream);
                  procNode = audioCtx.createScriptProcessor(live ? 512 : 2048, 1, 1);
                  gainNode = audioCtx.createGain();
                  gainNode.gain.value = 0;
                  procNode.onaudioprocess = (ev) => {
                    if (audioStopped || ws.readyState !== WebSocket.OPEN || streamSessionRef.current?.ws !== ws) return;
                    const input = ev.inputBuffer.getChannelData(0);
                    if (!input || input.length === 0) return;
                    let sumSq = 0;
                    for (let i = 0; i < input.length; i += 1) {
                      const s = input[i] ?? 0;
                      sumSq += s * s;
                    }
                    const rms = Math.sqrt(sumSq / input.length);
                    const lvl = Math.min(1, (rms * 5.2) ** 0.72);
                    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
                    if (now - lastMeterAt >= 50) {
                      lastMeterAt = now;
                      pushAudioLevel(lvl);
                    }
                    const pcm = encode(input);
                    if (!pcm.length) return;
                    if (!live || (ws.bufferedAmount ?? 0) + pcm.length <= LIVE_PCM_QUEUE_BYTES) {
                      try {
                        ws.send(pcm.buffer);
                        return;
                      } catch {
                        if (!live) return;
                      }
                    }
                    // Do not skip a correction or splice a later command onto a partial one.
                    failLiveStream();
                  };
                  sourceNode.connect(procNode);
                  procNode.connect(gainNode);
                  gainNode.connect(audioCtx.destination);
                  hasRealMeterRef.current = true;
                } catch {
                  stopAudio();
                }
              }

              const handle: StreamSessionHandle = {
                ws,
                stopAudio,
                flushTimer: null,
                finishing: false,
                committedAny: false,
                modelId: plan.readiness.activeModel?.id ?? null,
                language,
              };
              streamSessionRef.current = handle;
              if (live && (!procNode || audioStopped)) {
                // A connected socket alone cannot supply continuous microphone input.
                settle(true);
                failLiveStream();
                return;
              }

              ws.onmessage = (ev) => {
                if (!mountedRef.current || sessionSeqRef.current !== sessionId || streamSessionRef.current !== handle)
                  return;
                if (typeof ev.data !== "string") return;
                let msg: Record<string, unknown>;
                try {
                  msg = JSON.parse(ev.data) as Record<string, unknown>;
                } catch {
                  return;
                }
                const kind = typeof msg.type === "string" ? msg.type : "";
                if (kind === "speech_start") {
                  hadVoiceActivityRef.current = true;
                  setSilenceWarning(false);
                } else if (kind === "barge_in") {
                  hadVoiceActivityRef.current = true;
                  setBargeInActive(true);
                  if (bargeInTimerRef.current) clearTimeout(bargeInTimerRef.current);
                  bargeInTimerRef.current = setTimeout(() => {
                    bargeInTimerRef.current = null;
                    if (mountedRef.current) setBargeInActive(false);
                  }, BARGE_IN_INDICATOR_MS);
                  onBargeInRef.current?.({
                    tsMs: typeof msg.tsMs === "number" ? msg.tsMs : Date.now(),
                    computerSessionId:
                      typeof msg.computerSessionId === "string" ? msg.computerSessionId : computerSessionIdRef.current,
                    reason: typeof msg.reason === "string" ? msg.reason : undefined,
                  });
                } else if (kind === "interim") {
                  if (typeof msg.text === "string") {
                    hadVoiceActivityRef.current = true;
                    setInterimText(msg.text, msg.catchingUp === true);
                  }
                } else if (kind === "final") {
                  const committed = typeof msg.text === "string" ? msg.text.trim() : "";
                  setInterimText("");
                  if (committed) {
                    handle.committedAny = true;
                    onCommitRef.current(committed, {
                      text: committed,
                      language: typeof msg.language === "string" ? msg.language : null,
                      durationMs: typeof msg.durationMs === "number" ? msg.durationMs : 0,
                      engine: "sherpa_onnx",
                      modelId: handle.modelId,
                    });
                    triggerHaptic(api.platform, api.ui, "light");
                  }
                  if (handle.finishing && streamSessionRef.current === handle) {
                    streamSessionRef.current = null;
                    if (handle.flushTimer) {
                      clearTimeout(handle.flushTimer);
                      handle.flushTimer = null;
                    }
                    handle.stopAudio();
                    const stoppedStream = mediaStreamRef.current;
                    mediaStreamRef.current = null;
                    stopMediaStream(stoppedStream);
                    try {
                      ws.close();
                    } catch {
                      // ignore
                    }
                    setPhase("idle");
                    setMode(null);
                    setElapsedMs(0);
                    resetVisuals();
                  }
                } else if (kind === "speech_end") {
                  if (bargeInTimerRef.current) clearTimeout(bargeInTimerRef.current);
                  bargeInTimerRef.current = setTimeout(() => {
                    bargeInTimerRef.current = null;
                    if (mountedRef.current) setBargeInActive(false);
                  }, 350);
                } else if (kind === "error" && msg.recoverable === false) {
                  cleanupHardware(true);
                  failWith({
                    code: "transcribe_failed",
                    message: t("chat.dictateFailed", {
                      message: typeof msg.message === "string" ? msg.message : t("err.generic"),
                    }),
                    canRetry: false,
                    canUploadFile: false,
                    canOpenSettings: false,
                    canOpenMicPermission: false,
                    targetHostKey: plan.candidate.key,
                  });
                }
              };

              listeningSinceRef.current = Date.now();
              attachTrackEndedGuard(stream, sessionId);
              setMode("host_stream");
              setIsStreaming(true);
              setPhase("listening");
              triggerHaptic(api.platform, api.ui, "selection");
              settle(true);
            };
          });

          if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;
          if (startedStreaming) return;
        }
      }

      // Only the recorder runs during a local preference refresh. Keep references
      // to its first blocks so a delayed preview still includes the first words.
      let opening: [PcmBlock, number][] | null = verified ? [] : null;
      const wavRec = canUseWav
        ? startWavRecorder(stream, {
            audioContext: ctxForWav,
            onLevel: pushAudioLevel,
            onPcm: (pcm, rms) => {
              if (opening) opening.push([pcm, rms]);
              else dictationRef.current?.append(pcm, rms);
            },
            onMaxDuration: () => finishRef.current(),
          })
        : null;

      if (wavRec) {
        hasRealMeterRef.current = true;
        wavRecorderRef.current = wavRec;
        wavMetaRef.current = { plan, verified };
        listeningSinceRef.current = Date.now();
        attachTrackEndedGuard(stream, sessionId);
        setPhase("listening");
        triggerHaptic(api.platform, api.ui, "selection");

        const current = verified ? await verified : plan;
        if (!current || !mountedRef.current || sessionSeqRef.current !== sessionId || wavRecorderRef.current !== wavRec)
          return;
        const { candidate, readiness, status } = current;
        const model = incrementalModel(current);
        const previewLanguage = readiness.language || "auto";
        if (verified) setTargetModelLabel(shortModelName(readiness.activeModel?.id));
        const show = (text: string) => {
          if (mountedRef.current && sessionSeqRef.current === sessionId && (text || phaseRef.current === "listening"))
            setInterimText(text);
        };
        if (readiness.usesCloud && candidate.client.previewVoiceDictation) {
          const cloudDictation = startCloudLiveDictation({
            client: candidate.client,
            language: previewLanguage,
            provider: readiness.cloudPreset ?? "volcengine",
            model: readiness.cloudModel ?? "cloud",
            show,
          });
          dictationRef.current = cloudDictation;
          if (cloudDictation) setIsStreaming(true);
        } else if (model) {
          const live = status.livePreviewReady && /^(auto|zh|en)(-|$)/i.test(previewLanguage);
          const liveDictation = live
            ? startLiveDictation(candidate.client, previewLanguage, model.id, show, preparing)
            : null;
          dictationRef.current =
            liveDictation ?? startIncrementalDictation(candidate.client, previewLanguage, model.id, show, preparing);
          if (liveDictation) setIsStreaming(true);
        }
        if (opening) {
          for (const [pcm, rms] of opening) dictationRef.current?.append(pcm, rms);
          opening = null;
        }
        return;
      }

      // Close unused AudioContext if WAV path wasn't viable, or reuse a fresh analyser for MediaRecorder.
      if (ctxForWav && ctxForWav.state !== "running") {
        closeAudioContextQuietly(ctxForWav);
        ctxForWav = null;
      }

      if (typeof MediaRecorder === "undefined") {
        stopMediaStream(stream);
        mediaStreamRef.current = null;
        closeAudioContextQuietly(ctxForWav);
        failWith({
          code: "transcribe_failed",
          message: t("chat.dictateNoMicDevice"),
          canRetry: false,
          canUploadFile: true,
          canOpenSettings: false,
          canOpenMicPermission: false,
          targetHostKey: plan.candidate.key,
        });
        return;
      }

      try {
        const preferredMime = pickRecorderMimeType();
        const recorder = preferredMime
          ? new MediaRecorder(stream, { mimeType: preferredMime })
          : new MediaRecorder(stream);
        const chunks: Blob[] = [];
        mediaRecorderRef.current = recorder;

        const stopMeter = startStreamLevelMeter(stream, pushAudioLevel, ctxForWav);
        hasRealMeterRef.current = Boolean(stopMeter);
        levelMeterStopRef.current = stopMeter;

        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) chunks.push(ev.data);
        };
        recorder.onerror = () => {
          if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;
          cleanupHardware(true);
          failWith({
            code: "transcribe_failed",
            message: t("chat.dictateFailed", { message: t("err.generic") }),
            canRetry: false,
            canUploadFile: false,
            canOpenSettings: false,
            canOpenMicPermission: false,
            targetHostKey: plan.candidate.key,
          });
        };
        const target: CaptureTarget = { plan, verified };
        recorder.onstop = () => {
          if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;
          const stoppedStream = mediaStreamRef.current;
          mediaStreamRef.current = null;
          mediaRecorderRef.current = null;
          const meterStop = levelMeterStopRef.current;
          levelMeterStopRef.current = null;
          meterStop?.();
          stopMediaStream(stoppedStream);

          const captured = chunks.slice();
          chunks.length = 0;
          const effectiveMime = recorder.mimeType || preferredMime || "audio/webm";
          const audioBlob = new Blob(captured, { type: effectiveMime });
          if (audioBlob.size === 0) {
            failWith({
              code: "empty_audio",
              message: t("chat.dictateEmptyAudio"),
              canRetry: false,
              canUploadFile: false,
              canOpenSettings: false,
              canOpenMicPermission: false,
              targetHostKey: plan.candidate.key,
            });
            return;
          }
          const ext = effectiveMime.includes("mp4") ? "m4a" : effectiveMime.includes("ogg") ? "ogg" : "webm";
          void submitCapture(target, audioBlob, `dictation.${ext}`, sessionId);
        };

        listeningSinceRef.current = Date.now();
        attachTrackEndedGuard(stream, sessionId);
        setPhase("listening");
        recorder.start(250);
        triggerHaptic(api.platform, api.ui, "selection");
      } catch (err) {
        cleanupHardware(true);
        if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;
        failWith({
          code: "transcribe_failed",
          message: t("chat.dictateFailed", { message: formatUserError(err, t) }),
          canRetry: false,
          canUploadFile: true,
          canOpenSettings: false,
          canOpenMicPermission: false,
          targetHostKey: plan.candidate.key,
        });
      }
    },
    [
      api.overlays,
      askToUse,
      api.platform,
      api.ui,
      attachTrackEndedGuard,
      cleanupHardware,
      detachTrackEndedGuard,
      failWith,
      meter,
      pushAudioLevel,
      resetVisuals,
      setInterimText,
      startBrowserRecognition,
      streaming,
      submitCapture,
      t,
    ],
  );

  const reportUnavailablePlan = useCallback(
    (plan: Extract<ResolvedVoicePlan, { kind: "unavailable" }>) => {
      const hostLabel = plan.primary?.label;
      if (plan.reason === "cloud_not_configured" || plan.reason === "browser_unavailable") {
        failWith({
          code: plan.reason,
          message: t(
            plan.reason === "browser_unavailable" ? "chat.dictateBrowserUnavailable" : "chat.dictateCloudSetup",
          ),
          canRetry: false,
          canOpenSettings: true,
          canUploadFile: false,
          canOpenMicPermission: false,
          ...(plan.primary?.key ? { targetHostKey: plan.primary.key } : {}),
        });
        return;
      }
      if (plan.reason === "host_offline") {
        failWith({
          code: "host_offline",
          message: t("chat.dictateHostOffline"),
          canRetry: false,
          canUploadFile: false,
          canOpenSettings: true,
          canOpenMicPermission: false,
          ...(plan.primary?.key ? { targetHostKey: plan.primary.key } : {}),
        });
        return;
      }
      if (plan.reason === "no_engine") {
        failWith({
          code: "no_engine",
          message: hostLabel ? t("chat.dictateNoEngineHost", { host: hostLabel }) : t("chat.dictateNoEngine"),
          canRetry: false,
          canUploadFile: false,
          canOpenSettings: true,
          canOpenMicPermission: false,
          ...(plan.primary?.key ? { targetHostKey: plan.primary.key } : {}),
        });
        return;
      }
      failWith({
        code: "no_model",
        message: t("chat.dictateUnavailable"),
        canRetry: false,
        canUploadFile: false,
        canOpenSettings: true,
        canOpenMicPermission: false,
        ...(plan.primary?.key ? { targetHostKey: plan.primary.key } : {}),
      });
    },
    [failWith, t],
  );

  const begin = useCallback(() => {
    if (disabled || hidden || (phaseRef.current !== "idle" && phaseRef.current !== "error")) return;

    const sessionId = ++sessionSeqRef.current;
    cleanupHardware(true);
    retainedRef.current = null;
    setError(null);
    setMode(null);
    setElapsedMs(0);
    resetVisuals();

    const hasMicApi = typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getUserMedia === "function";
    const speechCtor = getBrowserSpeechRecognitionCtor(api.platform.kind);

    // If plain HTTP remote browser blocks microphone access, diagnose immediately and offer file upload fallback.
    if (!hasMicApi && isInsecureContext() && !speechCtor) {
      failWith({
        code: "insecure_context",
        message: t("chat.dictateInsecureContext"),
        canRetry: false,
        canUploadFile: true,
        canOpenSettings: false,
        canOpenMicPermission: false,
      });
      return;
    }

    // Unlock AudioContext synchronously inside the click/tap gesture BEFORE any async network or permission await.
    const preAudioCtx = hasMicApi ? createUnlockedAudioContext() : null;

    // Fast path: if Host voice status is already warm in memory, launch synchronously inside the user gesture!
    const scope = {
      hostStore,
      workspaceId,
      hostId,
      hostKey,
      hasBrowserSpeech: Boolean(speechCtor),
    };
    const warmPlan = peekVoiceDictationPlan(scope);

    const startPlan = (plan: ResolvedVoicePlan) => {
      if (!mountedRef.current || sessionSeqRef.current !== sessionId) {
        closeAudioContextQuietly(preAudioCtx);
        return;
      }
      if (plan.kind === "host_model") {
        const notice = hostNotice(plan);
        if (notice) {
          closeAudioContextQuietly(preAudioCtx);
          askToUse(notice, () => void startHostAudioCapture(plan, createUnlockedAudioContext(), sessionId));
        } else {
          setPhase("starting");
          void startHostAudioCapture(plan, preAudioCtx, sessionId);
        }
        return;
      }
      closeAudioContextQuietly(preAudioCtx);
      if (plan.kind === "os_dictation" && speechCtor) {
        const start = () => startBrowserRecognition(speechCtor, plan.language, sessionId);
        if (streaming || plan.status?.config.sttProvider === "os_dictation") start();
        else askToUse(t("chat.dictateAskBrowser"), start);
      } else if (plan.kind === "unavailable") {
        reportUnavailablePlan(plan);
      }
    };

    if (warmPlan && warmPlan.kind !== "unavailable") {
      startPlan(warmPlan);
      return;
    }

    // Cold cache or previously unavailable: re-check live Host(s) so freshly downloaded models work immediately.
    setPhase("starting");
    const refresh = resolveVoiceDictationPlan({ ...scope, force: warmPlan?.kind === "unavailable" });
    const canBuffer = hasMicApi && (preAudioCtx || typeof MediaRecorder !== "undefined");
    const hint = !warmPlan && !streaming && canBuffer ? peekLocalCaptureHint(scope) : null;
    if (!hint) {
      void refresh.then(startPlan);
      return;
    }
    // An earlier offline choice allows local buffering only. A change of
    // destination discards that buffer and requires a new recording.
    void startHostAudioCapture(hint, preAudioCtx, sessionId, async () => {
      const fresh = await refresh;
      if (!mountedRef.current || sessionSeqRef.current !== sessionId) return null;
      if (
        fresh.kind === "host_model" &&
        fresh.candidate.client === hint.candidate.client &&
        fresh.candidate.local &&
        !fresh.readiness.usesCloud &&
        !fresh.borrowed &&
        fresh.readiness.provider !== "cloud_api"
      ) {
        return fresh;
      }
      sessionSeqRef.current += 1;
      cleanupHardware(true);
      resetVisuals();
      setMode(null);
      if (fresh.kind === "unavailable") reportUnavailablePlan(fresh);
      else {
        const notice =
          fresh.kind === "os_dictation"
            ? t("chat.dictateAskBrowser")
            : fresh.readiness.usesCloud
              ? t("chat.dictateAskCloud", { service: fresh.readiness.cloudPreset ?? t("voice.cloud.externalMode") })
              : t("chat.dictateAskHost", { host: fresh.candidate.label });
        askToUse(notice, () => {
          const id = ++sessionSeqRef.current;
          if (fresh.kind === "host_model") void startHostAudioCapture(fresh, createUnlockedAudioContext(), id);
          else if (speechCtor) startBrowserRecognition(speechCtor, fresh.language, id);
        });
      }
      return null;
    });
  }, [
    askToUse,
    hostNotice,
    hidden,
    streaming,
    api.platform.kind,
    cleanupHardware,
    disabled,
    failWith,
    hostId,
    hostKey,
    hostStore,
    reportUnavailablePlan,
    resetVisuals,
    startBrowserRecognition,
    startHostAudioCapture,
    t,
    workspaceId,
  ]);

  const finish = useCallback(() => {
    if (phaseRef.current !== "listening") return;
    const sessionId = sessionSeqRef.current;
    detachTrackEndedGuard();
    releaseWakeLock();

    if (streamSessionRef.current) {
      const handle = streamSessionRef.current;
      handle.finishing = true;
      handle.stopAudio();
      const stoppedStream = mediaStreamRef.current;
      mediaStreamRef.current = null;
      stopMediaStream(stoppedStream);
      setPhase("transcribing");
      try {
        if (handle.ws.readyState === WebSocket.OPEN) {
          handle.ws.send(JSON.stringify({ type: "flush" }));
        }
      } catch {
        // ignore
      }
      handle.flushTimer = setTimeout(() => {
        if (streamSessionRef.current !== handle) return;
        streamSessionRef.current = null;
        handle.flushTimer = null;
        try {
          handle.ws.close();
        } catch {
          // ignore
        }
        if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;
        const pendingInterim = interimTextRef.current.trim();
        if (!computerSessionIdRef.current && !handle.committedAny && pendingInterim) {
          onCommitRef.current(pendingInterim, {
            text: pendingInterim,
            language: handle.language !== "auto" ? handle.language : null,
            durationMs: Math.max(0, Date.now() - startedAtRef.current),
            engine: "sherpa_onnx",
            modelId: handle.modelId,
          });
          triggerHaptic(api.platform, api.ui, "light");
        }
        setPhase("idle");
        setMode(null);
        setElapsedMs(0);
        resetVisuals();
      }, STREAM_WS_FLUSH_TIMEOUT_MS);
      return;
    }

    if (wavRecorderRef.current) {
      const wavRec = wavRecorderRef.current;
      const meta = wavMetaRef.current;
      wavRecorderRef.current = null;
      wavMetaRef.current = null;
      const stoppedStream = mediaStreamRef.current;
      mediaStreamRef.current = null;
      const stats = wavRec.getStats();
      setPhase("transcribing");
      void wavRec
        .stop()
        .then((wav) => {
          stopMediaStream(stoppedStream);
          if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;
          if (wav.size <= 44 || stats.sampleCount === 0 || stats.peakLevel === 0 || !meta) {
            dictationRef.current?.cancel();
            dictationRef.current = null;
            failWith({
              code: "empty_audio",
              message: t("chat.dictateEmptyAudio"),
              canRetry: false,
              canUploadFile: false,
              canOpenSettings: false,
              canOpenMicPermission: false,
              ...(meta?.plan.candidate.key ? { targetHostKey: meta.plan.candidate.key } : {}),
            });
            return;
          }
          return submitCapture(meta, wav, "dictation.wav", sessionId);
        })
        .catch((err) => {
          stopMediaStream(stoppedStream);
          if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;
          failWith({
            code: "transcribe_failed",
            message: t("chat.dictateFailed", { message: formatUserError(err, t) }),
            canRetry: false,
            canUploadFile: false,
            canOpenSettings: false,
            canOpenMicPermission: false,
          });
        });
      return;
    }

    if (mediaRecorderRef.current) {
      const mr = mediaRecorderRef.current;
      try {
        if (mr.state !== "inactive") {
          setPhase("transcribing");
          mr.stop();
          return;
        }
      } catch {
        // fall through to cleanup
      }
    }

    if (osSessionRef.current || speechRecRef.current) {
      const osSess = osSessionRef.current;
      osSessionRef.current = null;
      if (osSess) {
        osSess.active = false;
        if (osSess.restartTimer !== null) {
          window.clearTimeout(osSess.restartTimer);
          osSess.restartTimer = null;
        }
      }
      const rec = speechRecRef.current;
      speechRecRef.current = null;
      if (rec) {
        rec.onresult = null;
        rec.onerror = null;
        rec.onend = null;
        try {
          rec.stop();
        } catch {
          // ignore
        }
      }
      const text = osSess && joinSpeech(osSess.confirmed, osSess.lastInterim.trim());
      if (text && !computerSessionIdRef.current) {
        deliver(text, { engine: "os_dictation" });
      } else if (!computerSessionIdRef.current) {
        failWith({
          code: "empty_transcript",
          message: t("chat.dictateEmptyTranscript"),
          canRetry: false,
          canOpenSettings: false,
          canUploadFile: false,
          canOpenMicPermission: false,
        });
      } else {
        setPhase("idle");
        setMode(null);
        resetVisuals();
      }
      return;
    }

    cleanupHardware(false);
    setPhase("idle");
    setMode(null);
    resetVisuals();
  }, [
    api.platform,
    api.ui,
    cleanupHardware,
    detachTrackEndedGuard,
    deliver,
    failWith,
    releaseWakeLock,
    resetVisuals,
    submitCapture,
    t,
  ]);
  finishRef.current = finish;

  const cancel = useCallback(() => {
    sessionSeqRef.current += 1;
    cleanupHardware(true);
    retainedRef.current = null;
    setError(null);
    setPhase("idle");
    setMode(null);
    setElapsedMs(0);
    resetVisuals();
  }, [cleanupHardware, resetVisuals]);

  const dismissError = useCallback(() => {
    retainedRef.current = null;
    setError(null);
    setPhase("idle");
    setMode(null);
    setElapsedMs(0);
    resetVisuals();
  }, [resetVisuals]);

  const retry = useCallback(() => {
    const saved = retainedRef.current;
    if (!saved) {
      begin();
      return;
    }
    const sessionId = ++sessionSeqRef.current;
    submitRecording(saved, sessionId);
  }, [begin, submitRecording]);

  const toggle = useCallback(() => {
    const cur = phaseRef.current;
    if (cur === "listening") {
      // Prevent accidental rapid double-tap on Mic from immediately stopping a recording that just started.
      if (Date.now() - listeningSinceRef.current < TOGGLE_DOUBLE_TAP_GUARD_MS) return;
      finish();
      return;
    }
    // Ignore impatient re-taps during mic/Host warmup so startup isn't accidentally aborted; explicit Cancel still works.
    if (cur === "starting" || cur === "transcribing" || disabled) return;
    begin();
  }, [begin, disabled, finish]);

  const transcribeFile = useCallback(
    (file: File) => {
      if (disabled || !file || file.size === 0) return;
      const sessionId = ++sessionSeqRef.current;
      cleanupHardware(true);
      setError(null);
      resetVisuals();
      setPhase("starting");

      void resolveVoiceDictationPlan({
        hostStore,
        workspaceId,
        hostId,
        hostKey,
        hasBrowserSpeech: false,
      }).then((plan) => {
        if (!mountedRef.current || sessionSeqRef.current !== sessionId) return;
        if (plan.kind !== "host_model") {
          if (plan.kind === "unavailable") reportUnavailablePlan(plan);
          return;
        }
        const start = () => {
          setUsesCloud(plan.readiness.usesCloud);
          submitRecording(
            {
              audio: file,
              mime: file.type || "audio/wav",
              fileName: file.name || "recording.wav",
              ...recordingTarget(plan),
            },
            sessionId,
          );
        };
        const notice = hostNotice(plan);
        if (notice) askToUse(notice, start);
        else start();
      });
    },
    [
      askToUse,
      hostNotice,
      cleanupHardware,
      disabled,
      hostId,
      hostKey,
      hostStore,
      reportUnavailablePlan,
      resetVisuals,
      submitRecording,
      workspaceId,
    ],
  );

  // Escape cancels active recording/transcription or dismisses inline error banner cleanly,
  // unless an IME composition or foreground overlay (menu, popover, dialog, HoverCard) should consume Escape first.
  useEffect(() => {
    if (phase === "idle") return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || ev.defaultPrevented || ev.isComposing) return;
      if (
        phaseRef.current !== "error" &&
        typeof document !== "undefined" &&
        // The mobile inspector stays mounted offscreen between visits.
        Array.from(document.querySelectorAll(OPEN_OVERLAY_SELECTOR)).some(
          (overlay) => !overlay.closest('[inert], [hidden], [aria-hidden="true"]'),
        )
      ) {
        return;
      }
      ev.preventDefault();
      ev.stopPropagation();
      if (phaseRef.current === "error") dismissError();
      else cancel();
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [cancel, dismissError, phase]);

  return {
    phase,
    mode,
    targetHostName,
    targetModelLabel,
    isRemoteTarget,
    elapsedMs,
    meter,
    interimText,
    interimCatchingUp,
    hasMeter: hasRealMeterRef.current,
    usesCloud,
    confirmation,
    accept: () => {
      const action = pendingAction.current;
      pendingAction.current = null;
      if (!disabled && !hidden) action?.();
    },
    isStreaming,
    bargeInActive,
    silenceWarning,
    error,
    warmup,
    toggle,
    finish,
    cancel,
    retry,
    dismissError,
    transcribeFile,
  };
}
